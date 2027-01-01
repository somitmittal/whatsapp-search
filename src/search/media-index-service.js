import { createRequire } from 'module';
import { readFile } from 'node:fs/promises';
import { getCurrentTenantId } from '../storage/tenant-context.js';
import { basename, extname } from 'path';
import { createHash } from 'node:crypto';
import config from '../config.js';
import { defaultPaddleOcr } from '../ocr/paddle-ocr.js';

const require = createRequire(import.meta.url);
/** Stored text per document (~10k tokens): enough for Ask AI to summarise a typical guide or invoice. */
export const DOCUMENT_INDEX_CHARS = 40_000;
/** Lazy-load pdf-parse (CommonJS) for PDF text extraction — searchable without vision LLM.
 * Caps parsing to the first `maxPages` (default 20) to prevent event-loop freezing on massive documents.
 */
function parsePdf(buffer, maxPages = 20) {
  const fn = require('pdf-parse');
  return fn(buffer, { max: maxPages });
}

function guessMimeForFile(mediaType, filePath) {
  const ext = extname(filePath || '').toLowerCase();
  if (mediaType === 'audio') {
    if (ext === '.mp3' || ext === '.mpeg') return 'audio/mpeg';
    if (ext === '.wav') return 'audio/wav';
    if (ext === '.m4a') return 'audio/mp4';
    return 'audio/ogg';
  }
  if (mediaType === 'sticker' || ext === '.webp') return 'image/webp';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.mp4') return 'video/mp4';
  if (ext === '.pdf') return 'application/pdf';
  return 'image/jpeg';
}

/** Replies a model gives when it never received or cannot read the image. */
export const NO_IMAGE_REPLY_RE = /don'?t see an image|do not see an image|no image (?:provided|attached)|haven'?t provided (?:the|an|any) image|provide the (?:image )?url|upload the image|paste (?:the url|it here)|describe this image|assist you in describing|need more information about the image|i'?m (?:happy|glad) to help you with your (?:question|request)|as a text-based|(?:can ?not|can'?t|unable to) (?:see|view|access|process) (?:images|the image|image)/i;

export function isUnsupportedProviderOutput(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  if (t.startsWith('[') && /not supported|not available|use .* for media/i.test(t)) return true;
  return NO_IMAGE_REPLY_RE.test(t);
}

/** Caption only with models that can see images; providers without the probe are trusted. */
async function canCaptionImages(provider) {
  if (!provider || typeof provider.caption !== 'function') return false;
  if (typeof provider.supportsVision !== 'function') return true;
  return provider.supportsVision();
}

/**
 * Searchable text when vision/transcription APIs are unavailable or return nothing.
 * Uses WhatsApp caption, non-placeholder message text, filename, and media type.
 */
export function buildFallbackMediaIndex(job) {
  const fn = basename(job.mediaPath || '');
  const cap = String(job.mediaCaption || '').trim();
  const rawText = String(job.text || '').trim();
  const txt = rawText && !/^\[[\w\s]+\]$/.test(rawText) ? rawText : '';
  const type = job.mediaType ? String(job.mediaType) : '';
  const parts = [cap, txt, fn].filter(Boolean);
  let s = parts.join(' ').trim();
  if (!s && fn) s = `${type ? `${type} ` : ''}${fn}`.trim();
  if (!s && type) s = `[${type}]`;
  return s.slice(0, 8000);
}

/** Providers where raw video bytes work with the same multimodal endpoint as images. */
function providerSupportsInlineVideoCaption(provider) {
  return provider?.name === 'gemini';
}

/**
 * Background caption + transcription + PDF text extraction so FTS / fuzzy search can find
 * images, video, audio, stickers, and documents (PDF body + filenames).
 */
export default class MediaIndexService {
  constructor({ db, getProvider, getPriorityChatJid = null, isWaLive = null, shouldDefer = null, onIndexed = null }) {
    this._db = db;
    this._onIndexed = onIndexed;
    this._inFlight = new Map();
    this._ocrInFlight = new Map();
    this._getProvider = getProvider;
    /** @type {(() => string|null)|null} */
    this._getPriorityChatJid = typeof getPriorityChatJid === 'function' ? getPriorityChatJid : null;
    /** @type {(() => boolean)|null} */
    this._isWaLive = typeof isWaLive === 'function' ? isWaLive : null;
    /** Heavy vision/transcription waits until message (thread) indexing has caught up. */
    this._shouldDefer = typeof shouldDefer === 'function' ? shouldDefer : null;
    this._loggedDefer = false;
    /** Set from WebServer when `/api/settings` updates the search LLM (same as SmartSearch). */
    this._overrideProvider = null;
    this._scheduled = null;
    this._running = false;
    /** Exit current batch early so the next run picks jobs for the user’s priority chat first. */
    this._preemptRequested = false;
  }

  /** True while a captioning batch is in flight — drives the sidebar sync indicator. */
  isBusy() {
    return this._running;
  }

  /** Call when the user picks a priority chat (same as thread-summary priority). */
  notePriorityChange() {
    this._preemptRequested = this._running;
  }

  setProvider(provider) {
    this._overrideProvider = provider || null;
  }

  _activeProvider() {
    return this._overrideProvider ?? this._getProvider?.() ?? null;
  }

  /** Expose local-model download state without leaking provider mutation APIs. */
  getPullStatus() {
    return this._activeProvider()?.pullStatus ?? null;
  }

  cancelPull() {
    this._activeProvider()?.cancelPull?.();
  }

  // Coalesce bursts without postponing indexing indefinitely during a sync.
  scheduleProcess(delay = 100, skipFailed = false) {
    if (this._scheduled) return;
    this._scheduled = setTimeout(() => {
      this._scheduled = null;
      this.processPending(12, { drain: true, skipFailed }).catch((e) => console.warn('[MediaIndex]', e.message));
    }, delay);
    this._scheduled.unref?.();
  }

  async processPending(limit = 12, { drain = false, skipFailed = false } = {}) {
    if (this._shouldDefer?.()) {
      if (!this._loggedDefer) {
        this._loggedDefer = true;
        console.log('[MediaIndex] Waiting until message indexing finishes before captioning media');
      }
      return 0;
    }
    this._loggedDefer = false;

    if (this._running) {
      this._preemptRequested = true;
      return 0;
    }

    this._running = true;
    let done = 0;
    let hasJobs = false;
    let brokeEarly = false;
    let deferred = false;
    try {
      const prio = this._getPriorityChatJid?.() ?? null;
      const waLive = this._isWaLive ? this._isWaLive() !== false : true;
      const recentCutoffTs = Math.floor(Date.now() / 1000)
        - (config.liveRecentWindowDays * 24 * 60 * 60);
      const sourceScopes = waLive ? ['live', 'imported'] : ['imported', 'live'];
      let jobs = this._db.getPendingMediaIndexJobs(limit, prio, {
        waLive,
        sourceScope: sourceScopes[0], skipFailed,
        recentCutoffTs,
      });
      // A batch belongs to exactly one source queue. Only inspect the secondary source
      // after the primary queue has no pending work.
      if (jobs.length === 0) {
        jobs = this._db.getPendingMediaIndexJobs(limit, prio, {
          waLive,
          sourceScope: sourceScopes[1], skipFailed,
          recentCutoffTs,
        });
      }
      hasJobs = jobs.length > 0;
      for (const job of jobs) {
        if (this._preemptRequested || this._shouldDefer?.()) {
          brokeEarly = true;
          deferred = Boolean(this._shouldDefer?.()) && !this._preemptRequested;
          break;
        }
        const ok = await this._indexOne(job);
        if (ok) done += 1;
      }
    } finally {
      this._preemptRequested = false;
      this._running = false;
    }
    if (done > 0) {
      console.log(`[MediaIndex] Indexed ${done} media item(s)`);
    }
    // Failed paths are retried by the slow poll, never in a tight drain loop.
    if (!deferred && (brokeEarly || (drain && hasJobs))) {
      this.scheduleProcess(25, true);
    }
    return done;
  }

  /**
   * Just-In-Time (JIT) on-demand OCR indexing for a specific chat during search retrieval.
   * Extracts text from candidate unindexed media rows on-the-fly in milliseconds.
   */
  async indexChatMediaOnDemand(chatJid, { limit = 6, sender = null, mediaType = null } = {}) {
    if (!chatJid || typeof this._db.getUnindexedMediaForChat !== 'function') return 0;
    const candidates = this._db.getUnindexedMediaForChat(chatJid, limit, { sender, mediaType });
    if (!candidates.length) return 0;
    let indexed = 0;
    const CONCURRENCY = 3;
    for (let i = 0; i < candidates.length; i += CONCURRENCY) {
      const chunk = candidates.slice(i, i + CONCURRENCY);
      const results = await Promise.all(chunk.map(async (job) => {
        try {
          const ok = await this._indexOne(job, { fastOnly: true });
          return ok ? 1 : 0;
        } catch (err) {
          console.warn(`[MediaIndex:JIT] ${job.messageId}:`, err.message);
          return 0;
        }
      }));
      indexed += results.reduce((acc, v) => acc + v, 0);
    }
    if (indexed > 0) {
      console.log(`[MediaIndex:JIT] Indexed ${indexed} candidate media item(s) on-demand for ${chatJid}`);
    }
    return indexed;
  }

  /** Index one message right now (text extraction / OCR only — no LLM), e.g. a document a question names. */
  async indexMessageNow(job) {
    try {
      return await this._indexOne(job, { fastOnly: true });
    } catch (err) {
      console.warn(`[MediaIndex:JIT] ${job?.messageId}:`, err.message);
      return false;
    }
  }

  /** Fast-path OCR/doc extraction on most recent unindexed media across all chats for unscoped media queries. */
  async indexRecentMediaOnDemand({ limit = 20, sender = null, mediaType = null } = {}) {
    if (typeof this._db.getUnindexedMediaGlobal !== 'function') return 0;
    const candidates = this._db.getUnindexedMediaGlobal(limit, { sender, mediaType });
    if (!candidates.length) return 0;
    let indexed = 0;
    const CONCURRENCY = 5;
    for (let i = 0; i < candidates.length; i += CONCURRENCY) {
      const chunk = candidates.slice(i, i + CONCURRENCY);
      const results = await Promise.all(chunk.map(async (job) => {
        try {
          const ok = await this._indexOne(job, { fastOnly: true });
          return ok ? 1 : 0;
        } catch (err) {
          console.warn(`[MediaIndex:JIT:Global] ${job.messageId}:`, err.message);
          return 0;
        }
      }));
      indexed += results.reduce((acc, v) => acc + v, 0);
    }
    if (indexed > 0) {
      console.log(`[MediaIndex:JIT] Indexed ${indexed} recent media item(s) on-demand globally`);
    }
    return indexed;
  }

  /**
   * PDF and non-PDF docs: extract text where possible; always include basename + caption for FTS.
   */
  async _indexDocument(messageId, mediaPath, buffer, mediaCaption = '') {
    const fn = basename(mediaPath || '');
    const ext = extname(mediaPath || '').toLowerCase();
    const sha256 = buffer?.length ? createHash('sha256').update(buffer).digest('hex') : null;
    const cached = sha256 && typeof this._db.getCachedMediaContent === 'function'
      ? this._db.getCachedMediaContent(sha256)
      : null;

    let body = '';
    let ocrText = '';

    if (cached) {
      body = cached.transcript || '';
      ocrText = cached.ocrText || '';
    } else {
      if (ext === '.pdf' && buffer?.length) {
        try {
          const data = await parsePdf(buffer);
          body = String(data?.text || '').replace(/\s+/g, ' ').trim();
        } catch (e) {
          console.warn(`[MediaIndex] PDF parse ${messageId}:`, e.message);
        }
      }
      if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext) || (ext === '.pdf' && (!body || body.length < 50))) {
        try {
          ocrText = await this._ocr(sha256, mediaPath, buffer);
        } catch (e) {
          console.warn(`[MediaIndex] Document OCR ${messageId}:`, e.message);
        }
      }
      if (sha256 && (body || ocrText) && typeof this._db.saveCachedMediaContent === 'function') {
        this._db.saveCachedMediaContent(sha256, { ocrText, transcript: body, mediaType: 'document' });
      }
    }

    const cap = String(mediaCaption || '').trim();
    const combined = [cap, fn, body, ocrText].filter(Boolean).join('\n').trim().slice(0, DOCUMENT_INDEX_CHARS);
    return this._db.updateMediaIndexResult?.(messageId, {
      text: combined || fn || cap || '', status: 'indexed', expectedPath: mediaPath,
    }) !== 0;
  }

  async _indexOne(job, { fastOnly = false } = {}) {
    // Concurrent tool calls share one extraction. A JIT lookup must never
    // start a provider call, so keep the two modes separate.
    const key = JSON.stringify([getCurrentTenantId(), job.messageId, job.mediaPath, fastOnly]);
    if (this._inFlight.has(key)) return this._inFlight.get(key);
    const task = this._extract(job, fastOnly);
    this._inFlight.set(key, task);
    try {
      const ok = await task;
      if (ok) this._onIndexed?.();
      return ok;
    } finally {
      this._inFlight.delete(key);
    }
  }

  async _ocr(sha256, mediaPath, buffer) {
    if (!sha256) return '';
    const key = JSON.stringify([getCurrentTenantId(), sha256]);
    if (this._ocrInFlight.has(key)) return this._ocrInFlight.get(key);
    const task = defaultPaddleOcr.extractText(mediaPath, buffer);
    this._ocrInFlight.set(key, task);
    try {
      return await task;
    } finally {
      this._ocrInFlight.delete(key);
    }
  }

  async _extract(job, fastOnly) {
    const provider = this._activeProvider();
    const { messageId, mediaType, mediaPath } = job;
    const fallback = buildFallbackMediaIndex(job);

    if (!messageId || !mediaPath) {
      this._db.updateMediaIndexResult?.(messageId, { status: 'failed', error: 'Media file is missing.' });
      return false;
    }

    // Keep the previous FTS text and vector available until the replacement
    // is ready. A crash during extraction leaves this row eligible for retry.
    let buffer;
    try {
      buffer = await readFile(mediaPath);
    } catch (e) {
      console.warn(`[MediaIndex] read ${mediaPath}:`, e.message);
      if (fallback) {
        return this._db.updateMediaIndexResult?.(messageId, {
          text: fallback, status: 'failed', error: `Could not read media file: ${e.message}`, expectedPath: mediaPath,
        }) !== 0;
      }
      this._db.updateMediaIndexResult?.(messageId, { status: 'failed', error: e.message, expectedPath: mediaPath });
      return false;
    }

    if (mediaType === 'document') {
      return this._indexDocument(messageId, mediaPath, buffer, job.mediaCaption);
    }

    // SHA-256 Deduplication check (instant 0.1ms cache hit on forwarded media)
    const sha256 = buffer?.length ? createHash('sha256').update(buffer).digest('hex') : null;
    const cached = sha256 && typeof this._db.getCachedMediaContent === 'function'
      ? this._db.getCachedMediaContent(sha256)
      : null;

    let ocrText = '';
    let aiText = '';

    if (cached) {
      ocrText = cached.ocrText || '';
      aiText = isUnsupportedProviderOutput(cached.transcript) ? '' : String(cached.transcript).trim();
    } else {
      if (mediaType === 'image' || mediaType === 'sticker') {
        try {
          ocrText = await this._ocr(sha256, mediaPath, buffer);
        } catch (ocrErr) {
          console.warn(`[MediaIndex] OCR ${messageId}:`, ocrErr.message);
        }
      }

      const mime = guessMimeForFile(mediaType, mediaPath);

      if (!fastOnly) {
        try {
          if (mediaType === 'audio') {
            if (provider && typeof provider.transcribeAudio === 'function') {
              aiText = await provider.transcribeAudio(buffer.toString('base64'), mime);
            }
          } else if (mediaType === 'video') {
            if (providerSupportsInlineVideoCaption(provider) && typeof provider.caption === 'function') {
              aiText = await provider.caption(buffer.toString('base64'), mime);
            }
          } else if ((mediaType === 'image' || mediaType === 'sticker') && await canCaptionImages(provider)) {
            aiText = await provider.caption(buffer.toString('base64'), mime);
          }
        } catch (e) {
          console.warn(`[MediaIndex] LLM ${messageId}:`, e.message);
        }
      }

      const unsupported = isUnsupportedProviderOutput(aiText);
      if (unsupported) {
        aiText = '';
      } else {
        aiText = String(aiText || '').trim();
      }

      // Cache extracted text by SHA-256 hash for instant reuse
      if (sha256 && (ocrText || aiText) && typeof this._db.saveCachedMediaContent === 'function') {
        this._db.saveCachedMediaContent(sha256, { ocrText, transcript: aiText, mediaType });
      }
    }

    const unsupported = isUnsupportedProviderOutput(aiText);
    const parts = [ocrText, aiText, fallback].filter(Boolean);
    const finalText = parts.join('\n').trim().slice(0, 12000);

    const hasIndexedContent = Boolean(ocrText || aiText);
    if (!finalText) {
      this._db.updateMediaIndexResult?.(messageId, {
        expectedPath: mediaPath,
        status: unsupported ? 'unsupported' : 'failed',
        error: unsupported ? `Provider ${provider?.name || 'none'} does not support ${mediaType} indexing.` : 'No indexable content returned.',
      });
      return false;
    }

    const status = hasIndexedContent ? 'indexed' : (unsupported ? 'unsupported' : 'indexed');
    return this._db.updateMediaIndexResult?.(messageId, {
      expectedPath: mediaPath,
      text: finalText,
      status,
      error: (!hasIndexedContent && unsupported) ? `Only filename/caption metadata is searchable; ${provider?.name || 'current provider'} does not support ${mediaType} indexing.` : null,
    }) !== 0;
  }
}
