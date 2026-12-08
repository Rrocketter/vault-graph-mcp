/**
 * Optional semantic layer: an Ollama client, a content-addressed vector
 * store and a background sync loop.
 *
 * Nothing here blocks startup or a tool call. When the backend is missing
 * the store reports `unavailable` and retries later with a growing delay.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { checkEmbeddingsUrl } from '../config.js';
import { silentLogger } from '../log.js';
import { atomicWrite, sha256Hex } from '../util/fsx.js';
import { ensureCacheDir, trustedCacheFile } from '../vault/cache.js';
import { chunkText } from './chunk.js';
import { directFetch, isLoopbackHost } from './http.js';

/**
 * @typedef {{ status: 'ready'|'indexing'|'unavailable'|'disabled', model?: string, coverage?: number, reason?: string }} SemanticStatus
 */

const STORE_SCHEMA = 1;
const SAVE_EVERY = 200;
const RETRY_FIRST_MS = 30_000;
const RETRY_MAX_MS = 600_000;
const QUERY_CACHE_SIZE = 32;

class EmbedFailure extends Error {
  /** @param {string} reason short text that is safe to show to the client */
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * Scales a vector to unit length in place.
 * @param {Float32Array} v
 * @returns {Float32Array}
 */
function normalize(v) {
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
  const norm = Math.sqrt(sum);
  if (norm > 0 && Number.isFinite(norm)) for (let i = 0; i < v.length; i++) v[i] /= norm;
  return v;
}

/**
 * @param {Float32Array} a
 * @param {Float32Array} b
 */
function dot(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

/** @param {{ id: string, score: number }} x @param {{ id: string, score: number }} y */
function byScore(x, y) {
  return y.score - x.score || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
}

export class EmbeddingStore {
  /**
   * @param {import('../config.js').Config} config
   * @param {import('../log.js').Logger} [log]
   * @param {{ fetch?: typeof globalThis.fetch }} [options] `fetch`: replaces the HTTP client (tests)
   */
  constructor(config, log = silentLogger, { fetch } = {}) {
    this.config = config;
    this.log = log ?? silentLogger;
    /** @type {(url: string, init: any) => Promise<{ status: number, ok: boolean, json(): Promise<any> }>} */
    this.fetch = fetch ?? globalThis.fetch;
    const settings = config.embeddings ?? /** @type {any} */ ({});
    this.enabled = settings.enabled === true;
    this.model = String(settings.model ?? '');
    this.docPrefix = String(settings.docPrefix ?? '');
    this.queryPrefix = String(settings.queryPrefix ?? '');
    this.batchSize = Math.max(1, Number(settings.batchSize) || 16);
    this.batchTimeoutMs = Number(settings.batchTimeoutMs) || 60_000;
    this.queryTimeoutMs = Number(settings.queryTimeoutMs) || 5_000;
    this.endpoint = '';
    this.host = '';
    /** @type {string|null} set when the URL is not allowed. Nothing is ever sent then */
    this.blocked = null;
    if (this.enabled) {
      try {
        const url = checkEmbeddingsUrl(String(settings.url ?? ''), settings.allowRemote === true);
        this.host = url.host;
        this.endpoint = new URL('api/embed', url.href.endsWith('/') ? url.href : `${url.href}/`).href;
        if (isLoopbackHost(url.hostname)) {
          // A loopback request must never go through a proxy from the environment.
          if (!fetch) this.fetch = directFetch;
        } else if (url.protocol === 'http:') {
          this.log.warn('embedding requests go to a remote host over plain http: note text is sent unencrypted', { host: this.host });
        }
      } catch {
        this.blocked = 'embedding URL is not allowed';
      }
    }

    /** @type {Map<string, Float32Array>} chunk hash -> unit vector */
    this.vectors = new Map();
    this.dim = 0;
    /** @type {import('../vault/index.js').VaultIndex|null} */
    this.index = null;
    /** @type {(() => void)|null} */
    this.onChange = null;
    /** @type {Promise<void>|null} */
    this.running = null;
    this.rerun = false;
    this.closed = false;
    /** @type {{ reason: string, retryAt: number, delay: number }|null} */
    this.failure = null;
    /** @type {string|null} */
    this.lastQueryError = null;
    /** @type {NodeJS.Timeout|null} */
    this.retryTimer = null;
    /** @type {Set<AbortController>} */
    this.inflight = new Set();
    /** Bumped whenever vectors or the index change. */
    this.version = 0;
    /** Number of vectors stored by the sync loop so far. */
    this.stored = 0;
    /** @type {{ version: number, chunks: number, embedded: number }|null} */
    this.countCache = null;
    /** @type {{ version: number, vectors: Map<string, Float32Array> }|null} */
    this.noteVectorCache = null;
    /** @type {Map<string, Float32Array>} */
    this.queryCache = new Map();
    this.dirty = false;
    this.unsaved = 0;
    /** @type {Promise<void>} serialises cache writes */
    this.saving = Promise.resolve();
  }

  /** @returns {{ json: string, f32: string }|null} */
  cachePaths() {
    if (!this.config.cacheDir) return null;
    const slug = `${this.model.replace(/[^A-Za-z0-9._-]/g, '_')}-${sha256Hex(`${this.model}\n${this.docPrefix}`, 8)}`;
    const dir = path.join(this.config.cacheDir, 'embeddings');
    return { json: path.join(dir, `${slug}.json`), f32: path.join(dir, `${slug}.f32`) };
  }

  /**
   * Reads the vector cache.
   * @returns {Promise<void>} never throws
   */
  async load() {
    if (!this.enabled) return;
    const paths = this.cachePaths();
    if (!paths) return;
    try {
      if (!(await trustedCacheFile(paths.json)) || !(await trustedCacheFile(paths.f32))) return;
      const meta = JSON.parse(await fs.readFile(paths.json, 'utf8'));
      if (!meta || meta.schema !== STORE_SCHEMA || meta.model !== this.model || meta.docPrefix !== this.docPrefix) return;
      const { dim, count, hashes } = meta;
      if (!Number.isInteger(dim) || dim <= 0 || dim > 16384 || !Number.isInteger(count) || count < 0) return;
      if (!Array.isArray(hashes) || hashes.length !== count) return;
      const bytes = await fs.readFile(paths.f32);
      if (bytes.length !== count * dim * 4) return;
      const all = new Float32Array(count * dim);
      new Uint8Array(all.buffer).set(bytes);
      for (let i = 0; i < count; i++) {
        if (typeof hashes[i] !== 'string') continue;
        if (!this.vectors.has(hashes[i])) this.vectors.set(hashes[i], all.subarray(i * dim, (i + 1) * dim));
      }
      this.dim = dim;
      this.version++;
      this.log.debug('embedding cache loaded', { vectors: this.vectors.size, dim });
    } catch {
      // No cache, or a damaged one. Both are fine.
    }
  }

  /**
   * Connects the store to an index: syncs now and after every change.
   * Returns immediately. The work runs in the background.
   * @param {import('../vault/index.js').VaultIndex} index
   */
  attach(index) {
    if (this.index && this.onChange) this.index.off('change', this.onChange);
    this.index = index;
    this.version++;
    if (!this.enabled || this.closed) return;
    this.onChange = () => {
      this.version++;
      this.kick();
    };
    index.on('change', this.onChange);
    this.kick();
  }

  /** Starts the sync loop unless it is already running. */
  kick() {
    if (!this.enabled || this.closed || this.blocked || !this.index) return;
    if (this.running) {
      this.rerun = true;
      return;
    }
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.running = this.syncLoop()
      .catch((err) => {
        this.log.warn('embedding sync stopped', { message: err instanceof Error ? err.name : 'unknown' });
      })
      .finally(() => {
        this.running = null;
        if (this.rerun && !this.closed) {
          this.rerun = false;
          if (!this.failure) this.kick();
        }
      });
  }

  /**
   * @returns {Promise<void>} resolves when the queue is empty or the backend is unavailable
   */
  async idle() {
    while (this.running) await this.running;
  }

  /** @returns {Array<{ id: string, chunk: number, hash: string }>} chunks without a vector, one per hash */
  collectMissing() {
    /** @type {Array<{ id: string, chunk: number, hash: string }>} */
    const missing = [];
    if (!this.index) return missing;
    const seen = new Set();
    const ids = [...this.index.notes.keys()].sort();
    for (const id of ids) {
      const note = this.index.notes.get(id);
      if (!note) continue;
      for (let i = 0; i < note.chunks.length; i++) {
        const hash = note.chunks[i].hash;
        if (this.vectors.has(hash) || seen.has(hash)) continue;
        seen.add(hash);
        missing.push({ id, chunk: i, hash });
      }
    }
    return missing;
  }

  /** @returns {boolean} true when the store holds a vector that no note refers to any more */
  hasUnreferenced() {
    if (!this.index || this.index.generation === 0 || this.vectors.size === 0) return false;
    const referenced = new Set();
    for (const note of this.index.notes.values()) for (const chunk of note.chunks) referenced.add(chunk.hash);
    for (const hash of this.vectors.keys()) if (!referenced.has(hash)) return true;
    return false;
  }

  /** @returns {Promise<void>} */
  async syncLoop() {
    for (;;) {
      if (this.closed || !this.index) return;
      this.rerun = false;
      const missing = this.collectMissing();
      if (missing.length === 0) {
        this.failure = null;
        // A save also drops the vectors of deleted notes, so they do not stay on disk.
        if (this.dirty || this.hasUnreferenced()) await this.save();
        return;
      }
      // Counted, not read from the map size: a change of dimension clears the map first.
      const before = this.stored;
      const ok = await this.embedMissing(missing);
      if (!ok) return;
      if (this.stored === before) {
        // Nothing could be embedded (files changed under us). A later change event tries again.
        if (this.dirty) await this.save();
        return;
      }
    }
  }

  /**
   * @param {Array<{ id: string, chunk: number, hash: string }>} missing
   * @returns {Promise<boolean>} false when the backend failed
   */
  async embedMissing(missing) {
    const index = this.index;
    if (!index) return false;
    /** @type {Array<{ hash: string, text: string }>} */
    let batch = [];
    /** @type {string|null} */
    let textId = null;
    /** @type {string|null} */
    let text = null;
    /** @type {Set<string>} */
    const stale = new Set();
    for (const item of missing) {
      if (this.closed) return false;
      if (this.vectors.has(item.hash)) continue;
      if (textId !== item.id) {
        textId = item.id;
        try {
          text = index.notes.has(item.id) ? await index.readText(item.id) : null;
        } catch {
          text = null;
        }
      }
      if (text === null) continue;
      const note = index.notes.get(item.id);
      const chunk = note?.chunks[item.chunk];
      if (!note || !chunk || chunk.hash !== item.hash) continue;
      const embedded = chunkText(text, note, chunk);
      if (sha256Hex(embedded, 24) !== item.hash) {
        // The file changed after it was indexed.
        stale.add(item.id);
        continue;
      }
      batch.push({ hash: item.hash, text: embedded });
      if (batch.length >= this.batchSize) {
        if (!(await this.flushBatch(batch))) return false;
        batch = [];
      }
    }
    if (batch.length > 0 && !(await this.flushBatch(batch))) return false;
    if (stale.size > 0 && !this.closed) index.refresh([...stale]).catch(() => {});
    return true;
  }

  /**
   * @param {Array<{ hash: string, text: string }>} batch
   * @returns {Promise<boolean>}
   */
  async flushBatch(batch) {
    let vectors;
    try {
      vectors = await this.request(batch.map((b) => this.docPrefix + b.text), this.batchTimeoutMs);
    } catch (err) {
      if (!this.closed) this.fail(err instanceof EmbedFailure ? err.reason : 'embedding request failed');
      return false;
    }
    const dim = vectors[0].length;
    if (this.dim !== 0 && dim !== this.dim) {
      this.log.warn('embedding dimension changed, clearing stored vectors', { from: this.dim, to: dim });
      this.vectors.clear();
      this.queryCache.clear();
    }
    this.dim = dim;
    for (let i = 0; i < batch.length; i++) this.vectors.set(batch[i].hash, normalize(vectors[i]));
    this.stored += batch.length;
    this.version++;
    this.dirty = true;
    this.unsaved += batch.length;
    this.failure = null;
    this.lastQueryError = null;
    if (this.unsaved >= SAVE_EVERY) await this.save();
    return true;
  }

  /**
   * One request to the embedding endpoint.
   * @param {string[]} input
   * @param {number} timeoutMs
   * @returns {Promise<Float32Array[]>} one vector per input, not yet normalised
   * @throws {EmbedFailure}
   */
  async request(input, timeoutMs) {
    if (this.blocked || !this.endpoint) throw new EmbedFailure(this.blocked ?? 'embedding URL is not set');
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();
    this.inflight.add(controller);
    try {
      let response;
      try {
        response = await this.fetch(this.endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: this.model, input, truncate: true }),
          redirect: 'error',
          signal: controller.signal,
        });
      } catch (err) {
        if (timedOut) throw new EmbedFailure(`Ollama at ${this.host} did not answer within ${Math.round(timeoutMs / 1000)} s`);
        const detail = `${/** @type {any} */ (err)?.message ?? ''} ${/** @type {any} */ (err)?.cause?.message ?? ''}`;
        if (/redirect/i.test(detail)) throw new EmbedFailure('the embedding endpoint answered with a redirect, which is refused');
        throw new EmbedFailure(`cannot connect to Ollama at ${this.host}`);
      }
      if (response.status >= 300 && response.status < 400) {
        throw new EmbedFailure('the embedding endpoint answered with a redirect, which is refused');
      }
      if (!response.ok) {
        let message = '';
        try {
          const body = await response.json();
          message = typeof body?.error === 'string' ? body.error : '';
        } catch {
          // No JSON body.
        }
        if (response.status === 404 && /not found/i.test(message) && /model/i.test(message)) {
          throw new EmbedFailure(`model not found, run: ollama pull ${this.model}`);
        }
        throw new EmbedFailure(`Ollama returned HTTP ${response.status}`);
      }
      let data;
      try {
        data = await response.json();
      } catch {
        if (timedOut) throw new EmbedFailure(`Ollama at ${this.host} did not answer within ${Math.round(timeoutMs / 1000)} s`);
        throw new EmbedFailure('unexpected response from the embedding endpoint');
      }
      const rows = data?.embeddings;
      if (!Array.isArray(rows) || rows.length !== input.length) throw new EmbedFailure('unexpected response from the embedding endpoint');
      const dim = Array.isArray(rows[0]) ? rows[0].length : 0;
      if (dim <= 0 || dim > 16384) throw new EmbedFailure('unexpected response from the embedding endpoint');
      const out = [];
      for (const row of rows) {
        if (!Array.isArray(row) || row.length !== dim) throw new EmbedFailure('unexpected response from the embedding endpoint');
        const vector = new Float32Array(dim);
        for (let i = 0; i < dim; i++) {
          const x = row[i];
          if (typeof x !== 'number' || !Number.isFinite(x)) throw new EmbedFailure('unexpected response from the embedding endpoint');
          vector[i] = x;
        }
        out.push(vector);
      }
      return out;
    } finally {
      clearTimeout(timer);
      this.inflight.delete(controller);
    }
  }

  /** @param {string} reason */
  fail(reason) {
    const delay = this.failure ? Math.min(this.failure.delay * 2, RETRY_MAX_MS) : RETRY_FIRST_MS;
    if (!this.failure || this.failure.reason !== reason) this.log.warn('semantic search unavailable', { reason });
    this.failure = { reason, retryAt: Date.now() + delay, delay };
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.kick();
    }, delay);
    this.retryTimer.unref?.();
  }

  /** Retries in the background when the retry time of a failure has passed. */
  maybeRetry() {
    if (this.failure && !this.running && Date.now() >= this.failure.retryAt) this.kick();
  }

  /** @returns {{ chunks: number, embedded: number }} */
  counts() {
    if (this.countCache && this.countCache.version === this.version) {
      return { chunks: this.countCache.chunks, embedded: this.countCache.embedded };
    }
    let chunks = 0;
    let embedded = 0;
    if (this.index) {
      for (const note of this.index.notes.values()) {
        for (const chunk of note.chunks) {
          chunks++;
          if (this.vectors.has(chunk.hash)) embedded++;
        }
      }
    }
    this.countCache = { version: this.version, chunks, embedded };
    return { chunks, embedded };
  }

  /** @returns {SemanticStatus} */
  status() {
    if (!this.enabled) return { status: 'disabled' };
    const { chunks, embedded } = this.counts();
    const coverage = chunks === 0 ? (this.index ? 1 : 0) : Math.floor((embedded / chunks) * 100) / 100;
    if (this.blocked) return { status: 'unavailable', model: this.model, coverage, reason: this.blocked };
    if (this.failure) return { status: 'unavailable', model: this.model, coverage, reason: this.failure.reason };
    if (!this.index || embedded < chunks) return { status: 'indexing', model: this.model, coverage };
    return { status: 'ready', model: this.model, coverage };
  }

  /**
   * Embeds a search query.
   * @param {string} text
   * @returns {Promise<Float32Array|null>} unit vector, or null on any failure. Never throws
   */
  async embedQuery(text) {
    try {
      if (!this.enabled || this.blocked || this.closed) return null;
      if (this.failure) {
        // The backend is known to be down. Do not make the caller wait for another timeout.
        this.maybeRetry();
        this.lastQueryError = this.failure.reason;
        return null;
      }
      const key = String(text);
      const cached = this.queryCache.get(key);
      if (cached) return cached;
      const [vector] = await this.request([this.queryPrefix + key], this.queryTimeoutMs);
      if (this.dim !== 0 && vector.length !== this.dim) {
        this.lastQueryError = 'query vector has a different dimension than the stored vectors';
        return null;
      }
      normalize(vector);
      this.queryCache.set(key, vector);
      if (this.queryCache.size > QUERY_CACHE_SIZE) this.queryCache.delete(this.queryCache.keys().next().value);
      this.lastQueryError = null;
      return vector;
    } catch (err) {
      this.lastQueryError = err instanceof EmbedFailure ? err.reason : 'query embedding failed';
      return null;
    }
  }

  /**
   * Scores every embedded chunk against a query vector.
   * @param {Float32Array} vector
   * @param {{ limit?: number, filter?: (id: string) => boolean }} [options]
   * @returns {Array<{ id: string, score: number, chunk: number }>} best chunk per note, best first
   */
  search(vector, { limit = 100, filter } = {}) {
    /** @type {Array<{ id: string, score: number, chunk: number }>} */
    const hits = [];
    if (!this.index || !vector || this.vectors.size === 0 || vector.length !== this.dim) return hits;
    for (const note of this.index.notes.values()) {
      if (filter && !filter(note.id)) continue;
      let best = -Infinity;
      let bestChunk = -1;
      for (let i = 0; i < note.chunks.length; i++) {
        const v = this.vectors.get(note.chunks[i].hash);
        if (!v) continue;
        const score = dot(vector, v);
        if (score > best) {
          best = score;
          bestChunk = i;
        }
      }
      if (bestChunk !== -1) hits.push({ id: note.id, score: best, chunk: bestChunk });
    }
    hits.sort(byScore);
    return hits.length > limit ? hits.slice(0, limit) : hits;
  }

  /** @returns {Map<string, Float32Array>} unit-length mean of the chunk vectors of every note */
  noteVectors() {
    if (this.noteVectorCache && this.noteVectorCache.version === this.version) return this.noteVectorCache.vectors;
    /** @type {Map<string, Float32Array>} */
    const vectors = new Map();
    if (this.index && this.dim > 0) {
      for (const note of this.index.notes.values()) {
        /** @type {Float32Array|null} */
        let sum = null;
        for (const chunk of note.chunks) {
          const v = this.vectors.get(chunk.hash);
          if (!v) continue;
          if (!sum) sum = new Float32Array(this.dim);
          for (let i = 0; i < v.length; i++) sum[i] += v[i];
        }
        if (sum) vectors.set(note.id, normalize(sum));
      }
    }
    this.noteVectorCache = { version: this.version, vectors };
    return vectors;
  }

  /**
   * Notes whose mean vector is closest to the mean vector of `id`.
   * @param {string} id
   * @param {{ limit?: number, filter?: (id: string) => boolean }} [options]
   * @returns {Array<{ id: string, score: number }>} empty when the note has no vector
   */
  similar(id, { limit = 50, filter } = {}) {
    const vectors = this.noteVectors();
    const own = vectors.get(id);
    /** @type {Array<{ id: string, score: number }>} */
    const hits = [];
    if (!own) return hits;
    for (const [other, v] of vectors) {
      if (other === id) continue;
      if (filter && !filter(other)) continue;
      hits.push({ id: other, score: dot(own, v) });
    }
    hits.sort(byScore);
    return hits.length > limit ? hits.slice(0, limit) : hits;
  }

  /**
   * Writes the vector cache. Vectors that no note refers to any more are dropped.
   * @returns {Promise<void>} never throws
   */
  save() {
    const run = this.saving.then(() => this.saveNow());
    this.saving = run.catch(() => {});
    return this.saving;
  }

  /** @returns {Promise<void>} */
  async saveNow() {
    const paths = this.cachePaths();
    this.unsaved = 0;
    if (!paths || !this.enabled) {
      this.dirty = false;
      return;
    }
    try {
      if (this.index && this.index.generation > 0) {
        const referenced = new Set();
        for (const note of this.index.notes.values()) for (const chunk of note.chunks) referenced.add(chunk.hash);
        let dropped = false;
        for (const hash of [...this.vectors.keys()]) {
          if (!referenced.has(hash)) {
            this.vectors.delete(hash);
            dropped = true;
          }
        }
        if (dropped) this.version++;
      }
      const hashes = [];
      const dim = this.dim;
      const rows = [];
      for (const [hash, vector] of this.vectors) {
        if (vector.length !== dim) continue;
        hashes.push(hash);
        rows.push(vector);
      }
      const all = new Float32Array(rows.length * dim);
      for (let i = 0; i < rows.length; i++) all.set(rows[i], i * dim);
      await ensureCacheDir(/** @type {string} */ (this.config.cacheDir));
      await ensureCacheDir(path.dirname(paths.json));
      this.dirty = false;
      await atomicWrite(paths.f32, new Uint8Array(all.buffer), { mode: 0o600 });
      const meta = { schema: STORE_SCHEMA, model: this.model, docPrefix: this.docPrefix, dim, count: hashes.length, hashes };
      await atomicWrite(paths.json, JSON.stringify(meta), { mode: 0o600 });
    } catch (err) {
      this.dirty = true;
      this.log.warn('embedding cache could not be saved', { code: /** @type {any} */ (err)?.code ?? 'unknown' });
    }
  }

  /**
   * Stops the sync loop and saves the cache.
   * @returns {Promise<void>}
   */
  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.index && this.onChange) this.index.off('change', this.onChange);
    this.onChange = null;
    for (const controller of this.inflight) controller.abort();
    try {
      while (this.running) await this.running;
    } catch {
      // The loop reports its own errors.
    }
    if (this.dirty) await this.save();
    await this.saving;
  }
}
