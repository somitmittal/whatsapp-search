import { embeddableText, embeddingSourceHash } from './embedding-text.js';
import { encodeTexts, MINILM_MODEL_ID } from './minilm-encoder.js';
import { packF32, unpackF32, topKByCosine } from './vector-math.js';
import config from '../config.js';
import { getCurrentTenantId } from '../storage/tenant-context.js';

/** Same default batch as media indexing (`processPending(12)`). */
const DEFAULT_BATCH = 12;

export default class EmbeddingIndexService {
  constructor({
    db,
    encode = encodeTexts,
    modelId = MINILM_MODEL_ID,
    getPriorityChatJid = null,
    isWaLive = null,
    shouldDefer = null,
  }) {
    this._db = db;
    this._encode = encode;
    this._modelId = modelId;
    this._getPriorityChatJid = typeof getPriorityChatJid === 'function' ? getPriorityChatJid : null;
    this._isWaLive = typeof isWaLive === 'function' ? isWaLive : null;
    this._shouldDefer = typeof shouldDefer === 'function' ? shouldDefer : null;
    this._scheduled = null;
    this._running = false;
    this._preemptRequested = false;
    this._unavailable = false;
    this._vectorCache = new Map();
    this._writeVersion = 0;
    this._queries = new Map();
    this._rankings = new Map();
  }

  scheduleProcess(delay = 100) {
    if (this._scheduled) return;
    this._scheduled = setTimeout(() => {
      this._scheduled = null;
      this.processPending(DEFAULT_BATCH, { drain: true }).catch((e) => console.warn('[Embeddings]', e.message));
    }, delay);
    this._scheduled.unref?.();
  }

  notePriorityChange() {
    this._preemptRequested = this._running;
  }

  /** True while an embedding batch is in flight — drives the sidebar sync indicator. */
  isBusy() {
    return this._running;
  }

  async processPending(limit = DEFAULT_BATCH, { drain = false } = {}) {
    if (this._shouldDefer?.()) return 0;
    if (this._unavailable) return 0;
    if (this._running) {
      this._preemptRequested = true;
      return 0;
    }
    this._running = true;
    let done = 0;
    let more = false;
    try {
      const prio = this._getPriorityChatJid?.() ?? null;
      const waLive = this._isWaLive ? this._isWaLive() !== false : true;
      const recentCutoffTs = Math.floor(Date.now() / 1000)
        - (config.liveRecentWindowDays * 24 * 60 * 60);
      const sourceScopes = waLive ? ['live', 'imported'] : ['imported', 'live'];
      let jobs = this._db.getPendingEmbeddingJobs(limit, prio, this._modelId, {
        waLive,
        sourceScope: sourceScopes[0],
        recentCutoffTs,
      });
      if (jobs.length === 0) {
        jobs = this._db.getPendingEmbeddingJobs(limit, prio, this._modelId, {
          waLive,
          sourceScope: sourceScopes[1],
          recentCutoffTs,
        });
      }
      if (!jobs.length) return 0;
      const texts = jobs.map(embeddableText);
      const unique = [...new Set(texts.filter(Boolean))];
      const vectors = unique.length ? await this._encode(unique) : [];
      if (vectors?.length !== unique.length) {
        throw new Error(`encoder returned ${vectors?.length ?? 0} vectors for ${unique.length} texts`);
      }
      if (this._shouldDefer?.()) return 0;
      const byText = new Map(unique.map((text, i) => [text, vectors[i]]));
      const batch = jobs.map((job, i) => {
        const vector = byText.get(texts[i]);
        return {
          job, messageRowid: job.id, model: this._modelId, dim: vector?.length ?? 0,
          vector: vector ? packF32(vector) : Buffer.alloc(0),
          sourceHash: embeddingSourceHash(texts[i]),
        };
      });
      // Finish the already encoded batch. Priority is re-read before the next one.
      if (this._db.saveEmbeddingBatch) {
        done = this._db.saveEmbeddingBatch(batch);
      } else {
        for (const row of batch) {
          this._db.upsertMessageEmbedding(row);
          if (row.dim) done++;
        }
      }
      more = drain || this._preemptRequested;
    } catch (err) {
      const msg = err?.message || String(err);
      if (/Cannot find package|Cannot find module|Failed to fetch|network/i.test(msg)) {
        this._unavailable = true;
        console.warn('[Embeddings] Encoder unavailable — semantic search disabled until restart:', msg);
      } else {
        console.warn('[Embeddings]', msg);
      }
    } finally {
      this._preemptRequested = false;
      this._running = false;
    }
    if (done > 0) {
      this._writeVersion += 1;
      console.log(`[Embeddings] Indexed ${done} message(s)`);
    }
    if (more) this.scheduleProcess(25);
    return done;
  }

  /**
   * @param {string} query
   * @param {string|null} chatJid
   * @param {number} k
   * @returns {Promise<Array<{ id: number, score: number }>>}
   */
  async searchSimilar(query, chatJid = null, k = 30) {
    const q = String(query || '').trim();
    if (!q || this._unavailable) return [];
    // Most workspaces start with only FTS. Avoid even loading the model
    // until the requested scope has semantic candidates.
    if (!this._cachedVectors(chatJid).length) return [];
    const queryKey = JSON.stringify([getCurrentTenantId(), q]);
    let pending = this._queries.get(queryKey);
    if (!pending) {
      pending = Promise.resolve().then(() => this._encode([q])).then(rows => rows?.[0]);
      if (this._queries.size >= 64) this._queries.delete(this._queries.keys().next().value);
      this._queries.set(queryKey, pending);
    }
    let qvec;
    try {
      qvec = await pending;
    } catch (err) {
      this._queries.delete(queryKey);
      console.warn('[Embeddings] query encode:', err.message);
      return [];
    }
    if (!qvec?.length) {
      this._queries.delete(queryKey);
      return [];
    }
    // A background batch or edit can commit while the query is encoding.
    const rows = this._cachedVectors(chatJid);
    const key = JSON.stringify([queryKey, this._scopeKey(chatJid), k]);
    let results = this._rankings.get(key);
    if (!results) {
      results = topKByCosine(qvec, rows, k);
      if (this._rankings.size >= 64) this._rankings.delete(this._rankings.keys().next().value);
      this._rankings.set(key, results);
    }
    return results.map(row => ({ ...row }));
  }

  _scopeKey(chatJid) {
    const scope = chatJid ? this._db.getLinkedJids?.(chatJid) ?? [chatJid] : null;
    return JSON.stringify([getCurrentTenantId(), scope]);
  }

  _loadVectors(chatJid = null) {
    const rows = [];
    for (const row of this._db.iterateMessageEmbeddings(this._modelId, chatJid)) {
      const vector = unpackF32(row.vector);
      if (vector) rows.push({ id: row.messageRowid, vector });
    }
    return rows;
  }

  /** Vectors stay unpacked in memory until the next embedding write. Caches scoped & archive-wide. */
  _cachedVectors(chatJid = null) {
    const version = this._db.embeddingRevision?.() ?? this._writeVersion;
    if (this._revision !== version) {
      this._revision = version;
      this._vectorCache.clear();
      this._rankings.clear();
    }
    const key = this._scopeKey(chatJid);
    const hit = this._vectorCache.get(key);
    if (hit) return hit;
    const rows = this._loadVectors(chatJid);
    if (this._vectorCache.size >= 16) this._vectorCache.delete(this._vectorCache.keys().next().value);
    this._vectorCache.set(key, rows);
    return rows;
  }

  /** Backward-compatible helper for whole-archive cached vectors. */
  _cachedAllVectors() {
    return this._cachedVectors(null);
  }
}
