import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { canSpawnLocalOllama } from './deployment-env.js';
import { fetchAbortSignal } from './stream-chat.js';

const TIMEOUT_MS = 180_000;
const HEALTH_CACHE_MS = 30_000;
const START_COOLDOWN_MS = 15_000;
const PULL_COOLDOWN_MS = 30_000;

/** Provider default when `OLLAMA_KEEP_ALIVE` is unset — a cold load costs ~4s per question. */
export const OLLAMA_DEFAULT_KEEP_ALIVE_SEC = 1800;
/** `/api/chat` fallback when `OLLAMA_NUM_CTX` is unset. */
export const OLLAMA_DEFAULT_NUM_CTX = 4096;

/**
 * The context window every default call uses. Ask AI budgets must read the same value:
 * Ollama silently drops the head of a prompt longer than `num_ctx`, and a different
 * `num_ctx` for the same model forces a full reload.
 */
export function resolveOllamaNumCtx() {
  return Number(process.env.OLLAMA_NUM_CTX) || OLLAMA_DEFAULT_NUM_CTX;
}

/** Server env for an `ollama serve` we spawn ourselves; explicit user env always wins. */
export function ollamaServeEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  // One user: a chat turn plus one background job. Each slot reserves its own KV cache.
  // A q8_0 KV cache saves a little more memory but measured ~10% slower on Apple Metal.
  if (!env.OLLAMA_NUM_PARALLEL) env.OLLAMA_NUM_PARALLEL = '2';
  if (!env.OLLAMA_FLASH_ATTENTION) env.OLLAMA_FLASH_ATTENTION = '1';
  return env;
}

/** Thrown when the chosen local tag is not installed — UI offers a one-click download. */
export class OllamaModelMissingError extends Error {
  constructor(model) {
    const name = String(model || '').trim() || 'unknown';
    super(`The local model "${name}" is not installed yet. Download it to use Ask AI with this model.`);
    this.name = 'OllamaModelMissingError';
    this.code = 'ollama_model_missing';
    this.model = name;
  }
}

/** Detect Ollama's "model 'x' not found" 404 payloads (and our structured error). */
export function parseOllamaModelMissing(errOrText, fallbackModel = '') {
  if (errOrText && typeof errOrText === 'object') {
    if (errOrText.code === 'ollama_model_missing' && errOrText.model) {
      return { model: String(errOrText.model), code: 'ollama_model_missing' };
    }
  }
  const text = String(errOrText?.message || errOrText || '');
  const m = text.match(/model ['"]([^'"]+)['"] not found/i)
    || text.match(/local model "([^"]+)" is not installed/i);
  if (!m) return null;
  return { model: m[1] || fallbackModel || 'unknown', code: 'ollama_model_missing' };
}

export default class OllamaProvider {
  constructor(_apiKey, model = 'llama3.2:3b') {
    this._baseUrl = (process.env.OLLAMA_HOST || 'http://localhost:11434').replace(/\/$/, '');
    this._model = model;
    this._healthyAt = 0;
    this._lastStartAttempt = 0;
    this._lastPullAttempt = 0;
    this._warmedUp = false;
    this.pullStatus = null;
    this._pullController = null;
    // Seconds to keep model loaded after a request (avoids ~3s reload on each call).
    // Default 300s (5 min) balances speed vs memory. Set OLLAMA_KEEP_ALIVE=0 to unload immediately.
    const envKeepAlive = process.env.OLLAMA_KEEP_ALIVE;
    this._keepAlive = envKeepAlive !== undefined ? Number(envKeepAlive) : OLLAMA_DEFAULT_KEEP_ALIVE_SEC;
  }

  get name() { return 'ollama'; }
  get model() { return this._model; }
  get needsKey() { return false; }

  resetHealthCache() { this._healthyAt = 0; }

  async checkHealth(options = {}) {
    if (Date.now() - this._healthyAt < HEALTH_CACHE_MS) return true;

    const running = await this._isRunning();
    if (!running) {
      await this._tryStart();
      if (!await this._isRunning()) return false;
    }

    const hasModel = await this._hasModel(this._model);
    if (!hasModel) {
      if (!options.forcePull) {
        console.warn(`[Ollama] Model "${this._model}" is not installed — download starts only after you confirm`);
        return false;
      }
      this._tryPull(this._model, { force: true }).catch(e => console.error('[Ollama] Pull error:', e.message));
      // Give it a brief moment — small models on fast connections may finish quickly.
      for (let i = 0; i < 5; i++) {
        await new Promise(r => setTimeout(r, 2000));
        if (await this._hasModel(this._model)) { this._healthyAt = Date.now(); return true; }
        if (this.pullStatus?.status === 'error') return false;
      }
      // Still downloading — return false but pull continues in background.
      return false;
    }

    this._healthyAt = Date.now();
    return true;
  }

  async _ensureModelInstalled() {
    const hasModel = await this._hasModel(this._model);
    if (!hasModel) throw new OllamaModelMissingError(this._model);
  }

  async chat(messages, options = {}) {
    await this._ensureModelInstalled();
    const body = {
      model: this._model,
      messages,
      stream: false,
      keep_alive: options.keepAlive ?? this._keepAlive,
      options: {
        num_ctx: options.numCtx ?? resolveOllamaNumCtx(),
        num_predict: options.maxTokens ?? 2048,
        temperature: options.temperature ?? 0.3,
      },
    };
    // Schema-constrained output: small local models otherwise emit broken or multi-value JSON.
    // (Plain format:'json' lets them pad whitespace until num_predict, so require a schema.)
    if (options.jsonSchema) body.format = options.jsonSchema;

    const res = await this._fetch('/api/chat', 'POST', body, options.timeoutMs ?? TIMEOUT_MS, options.signal);
    const data = await res.json();
    return data?.message?.content?.trim() || data?.response?.trim() || '';
  }

  async *chatStream(messages, options = {}) {
    await this._ensureModelInstalled();
    const { readTextChunks } = await import('./stream-chat.js');
    const body = {
      model: this._model,
      messages,
      stream: true,
      keep_alive: options.keepAlive ?? this._keepAlive,
      options: {
        num_ctx: options.numCtx ?? resolveOllamaNumCtx(),
        temperature: options.temperature ?? 0.3,
        ...(options.maxTokens ? { num_predict: options.maxTokens } : {}),
      },
    };
    const res = await this._fetch('/api/chat', 'POST', body, options.timeoutMs ?? TIMEOUT_MS, options.signal);
    yield* readTextChunks(res.body);
  }

  /**
   * Load the model into memory with the same `num_ctx` real calls use, so the first
   * question does not pay the cold load. Concurrent calls share one in-flight request.
   */
  warmUp() {
    if (this._warmUpPromise) return this._warmUpPromise;
    this._warmUpPromise = (async () => {
      try {
        if (!await this._hasModel(this._model)) return false;
        await this._fetch('/api/chat', 'POST', {
          model: this._model,
          messages: [],
          keep_alive: this._keepAlive,
          options: { num_ctx: resolveOllamaNumCtx() },
        }, 60_000);
        return true;
      } catch {
        return false;
      } finally {
        setTimeout(() => { this._warmUpPromise = null; }, 30_000);
      }
    })();
    return this._warmUpPromise;
  }

  /**
   * Whether the model accepts images (`/api/show` capabilities). Text-only models given
   * an image answer "I don't see an image…", which must never be stored as a caption.
   * Unknown (old Ollama without capabilities) counts as no.
   */
  async supportsVision() {
    if (this._visionPromise) return this._visionPromise;
    this._visionPromise = (async () => {
      try {
        const res = await this._fetch('/api/show', 'POST', { model: this._model }, 5000);
        const data = await res.json();
        return Array.isArray(data?.capabilities) && data.capabilities.includes('vision');
      } catch {
        this._visionPromise = null;
        return false;
      }
    })();
    return this._visionPromise;
  }

  async caption(imageBase64, _mimeType) {
    const body = {
      model: this._model,
      prompt: 'Describe this image in detail for search indexing. Include all visible text, objects, people, locations, activities, and notable details.',
      images: [imageBase64],
      stream: false,
      keep_alive: this._keepAlive,
    };

    const res = await this._fetch('/api/generate', 'POST', body, TIMEOUT_MS);
    const data = await res.json();
    return data?.response?.trim() || '';
  }

  async transcribeAudio(_audioBase64, _mimeType) {
    return '[Audio transcription requires Whisper model — use a cloud provider for audio support]';
  }

  async _isRunning() {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const res = await fetch(`${this._baseUrl}/api/tags`, { signal: controller.signal });
      clearTimeout(timer);
      await res.text().catch(() => {});
      return res.ok;
    } catch {
      return false;
    }
  }

  async _hasModel(name) {
    try {
      const res = await this._fetch('/api/tags', 'GET', null, 5000);
      if (!res.ok) return false;
      const data = await res.json();
      return (data.models || []).some(m =>
        m.name === name || m.name === `${name}:latest` || m.name.startsWith(`${name}:`)
      );
    } catch {
      return false;
    }
  }

  _findOllamaBin() {
    const candidates = [
      '/usr/local/bin/ollama',
      '/opt/homebrew/bin/ollama',
      '/usr/bin/ollama',
    ];
    if (process.platform === 'darwin') {
      candidates.push('/Applications/Ollama.app/Contents/Resources/ollama');
    }
    for (const c of candidates) {
      if (existsSync(c)) return c;
    }
    return null;
  }

  async _tryStart() {
    if (!canSpawnLocalOllama()) return;
    if (Date.now() - this._lastStartAttempt < START_COOLDOWN_MS) return;
    this._lastStartAttempt = Date.now();

    const bin = this._findOllamaBin();
    if (!bin) {
      console.warn('[Ollama] Binary not found — install from https://ollama.com/download or use a cloud LLM provider');
      return;
    }

    console.log('[Ollama] Not running — starting automatically...');
    try {
      const env = ollamaServeEnv();
      const child = spawn(bin, ['serve'], {
        detached: true,
        stdio: 'ignore',
        env,
      });
      child.on('error', (err) => {
        console.error('[Ollama] Auto-start failed:', err.message);
      });
      child.unref();

      for (let i = 0; i < 15; i++) {
        await new Promise(r => setTimeout(r, 1000));
        if (await this._isRunning()) {
          console.log('[Ollama] Server is up');
          return;
        }
      }
      console.warn('[Ollama] Started but not responding after 15s');
    } catch (err) {
      console.error('[Ollama] Auto-start failed:', err.message);
    }
  }

  cancelPull() {
    if (this._pullController) {
      this._pullController.abort();
      this._pullController = null;
    }
    // Allow an immediate retry after the user stops a download.
    this._lastPullAttempt = 0;
    if (this.pullStatus?.status === 'downloading') {
      this.pullStatus = {
        model: this.pullStatus.model,
        status: 'cancelled',
        percent: this.pullStatus.percent || 0,
        detail: 'Download cancelled — you can download again anytime',
      };
    }
  }

  async _tryPull(modelName, { force = false } = {}) {
    if (!force) {
      console.warn(`[Ollama] Refusing to download ${modelName} without user confirmation`);
      return;
    }
    if (this.pullStatus?.status === 'downloading') return;
    if (Date.now() - this._lastPullAttempt < PULL_COOLDOWN_MS) return;
    this._lastPullAttempt = Date.now();

    console.log(`[Ollama] Model "${modelName}" not found — downloading (this may take a few minutes)...`);
    this.pullStatus = { model: modelName, status: 'downloading', percent: 0, detail: 'Starting download...' };

    try {
      this._pullController = new AbortController();
      const timer = setTimeout(() => this._pullController.abort(), 600_000);
      const res = await fetch(`${this._baseUrl}/api/pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: modelName, stream: true }),
        signal: this._pullController.signal,
      });
      clearTimeout(timer);

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        console.error(`[Ollama] Pull failed: ${text.slice(0, 200)}`);
        this.pullStatus = { model: modelName, status: 'error', percent: 0, detail: `Pull failed: ${text.slice(0, 100)}` };
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';

      while (true) {
        if (this.pullStatus?.status === 'cancelled') break;
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });

        const lines = buf.split('\n');
        buf = lines.pop() || '';

        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const evt = JSON.parse(line);
            const pct = (evt.completed && evt.total)
              ? Math.round((evt.completed / evt.total) * 100)
              : this.pullStatus.percent;
            const detail = evt.status || 'Downloading...';
            this.pullStatus = { model: modelName, status: 'downloading', percent: pct, detail };
            if (pct % 10 === 0 && pct > 0 && pct !== this._lastLoggedPct) {
              this._lastLoggedPct = pct;
              console.log(`[Ollama] Pulling "${modelName}": ${pct}% — ${detail}`);
            }
          } catch { /* ignore malformed lines */ }
        }
      }

      if (this.pullStatus?.status === 'cancelled') return;
      console.log(`[Ollama] Pulled "${modelName}" successfully`);
      this.pullStatus = { model: modelName, status: 'done', percent: 100, detail: 'Download complete!' };
      setTimeout(() => { this.pullStatus = null; }, 10_000);
    } catch (err) {
      if (err?.name === 'AbortError' || this.pullStatus?.status === 'cancelled') {
        this.pullStatus = {
          model: modelName,
          status: 'cancelled',
          percent: this.pullStatus?.percent || 0,
          detail: 'Download cancelled',
        };
        return;
      }
      console.error(`[Ollama] Pull failed: ${err.message}`);
      this.pullStatus = { model: modelName, status: 'error', percent: 0, detail: err.message };
    } finally {
      this._pullController = null;
    }
  }

  async _fetch(path, method, body, timeout, externalSignal) {
    const init = { method, signal: fetchAbortSignal(timeout, externalSignal), headers: {} };
    if (body) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(`${this._baseUrl}${path}`, init);
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const missing = parseOllamaModelMissing(`Ollama ${res.status}: ${text}`, this._model);
      if (missing) throw new OllamaModelMissingError(missing.model || this._model);
      throw new Error(`Ollama ${res.status}: ${text.slice(0, 300)}`);
    }
    return res;
  }
}
