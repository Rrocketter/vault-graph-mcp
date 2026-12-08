/**
 * VaultIndex: the in-memory index of a vault. It owns the note records, the
 * link resolver, the graph, the unresolved-link table and the BM25 index, and
 * keeps them in step with the files.
 *
 * File reads are asynchronous. Applying a set of changes is synchronous, so a
 * tool handler never sees a half-updated index.
 */

import { EventEmitter } from 'node:events';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { VaultError, fsErrorCode } from '../errors.js';
import { Graph } from '../graph/graph.js';
import { silentLogger } from '../log.js';
import { Bm25Index, buildDoc } from '../search/bm25.js';
import { chunkNote } from '../search/chunk.js';
import { mapLimit, readCapped, sha256Hex } from '../util/fsx.js';
import { createIgnore } from '../util/glob.js';
import { loadIndexCache, saveIndexCache } from './cache.js';
import { MAX_LINKS_PER_NOTE, parseNote } from './parser.js';
import { assertSameFile, isInside, normalizeRel, noteKey, realRoot, resolveInVault, toPosix } from './paths.js';
import { LinkResolver } from './resolver.js';
import { scanVault } from './scanner.js';
import { startWatcher } from './watcher.js';

/** @typedef {import('./parser.js').Heading} Heading */
/** @typedef {import('./parser.js').RawLink} RawLink */
/** @typedef {RawLink & { to: string|null, status: 'note'|'self'|'attachment'|'unresolved', ambiguous: boolean }} Link */
/** @typedef {import('../search/chunk.js').Chunk} Chunk */
/**
 * @typedef {Object} NoteRecord
 * @property {string} id
 * @property {string} name
 * @property {string} folder
 * @property {string} title
 * @property {string[]} aliases
 * @property {string[]} tags
 * @property {Record<string, unknown>} frontmatter
 * @property {string[]} fmWarnings
 * @property {Heading[]} headings
 * @property {Link[]} links
 * @property {number} linksDropped links of this note that are over a limit and not indexed
 * @property {Chunk[]} chunks
 * @property {number} wordCount
 * @property {number} size
 * @property {number} mtimeMs
 * @property {string} hash
 * @property {{ tf: Record<string, number>, len: number }} doc
 */
/** @typedef {{ generation: number, added: string[], modified: string[], removed: string[] }} ChangeSet */

const READ_CONCURRENCY = 32;
const SWEEP_AGE_UNWATCHED_MS = 10_000;
const SWEEP_AGE_WATCHED_MS = 300_000;
const CACHE_SAVE_DELAY_MS = 5_000;
const BINARY_SNIFF_BYTES = 8192;
/** Links kept in the whole index. Each one costs memory in the note, the graph and the unresolved table. */
export const MAX_LINKS_TOTAL = 1_000_000;

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number} `value` when it is a whole number of at least 0
 */
function limitOf(value, fallback) {
  return Number.isInteger(value) && /** @type {number} */ (value) >= 0 ? /** @type {number} */ (value) : fallback;
}

/** @param {number} ms */
function isoSeconds(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * @param {Map<string, number>} counts
 * @param {number} max
 * @returns {Array<[string, number]>} count descending, then name
 */
function topCounts(counts, max) {
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).slice(0, max);
}

export class VaultIndex extends EventEmitter {
  /**
   * @param {import('../config.js').Config} config
   * @param {import('../log.js').Logger} [log]
   */
  constructor(config, log = silentLogger) {
    super();
    this.config = config;
    this.log = log ?? silentLogger;
    /** Starts at 0. The first build sets 1. */
    this.generation = 0;
    /** @type {Map<string, NoteRecord>} */
    this.notes = new Map();
    /** @type {Set<string>} vault-relative paths of non-Markdown files */
    this.attachments = new Set();
    this.graph = Graph.build([]);
    this.resolver = new LinkResolver([], new Set());
    this.bm25 = new Bm25Index();
    /** @type {Map<string, { target: string, count: number, sources: Map<string, number> }>} */
    this.unresolved = new Map();
    /** @type {(rel: string, isDir: boolean) => boolean} */
    this.ignore = createIgnore(config.ignore ?? []);
    this.watching = false;
    // Fixed limits. The two config keys exist for tests and are not command line options.
    const anyConfig = /** @type {any} */ (config);
    this.limits = {
      linksPerNote: limitOf(anyConfig.maxLinksPerNote, MAX_LINKS_PER_NOTE),
      linksTotal: limitOf(anyConfig.maxLinksTotal, MAX_LINKS_TOTAL),
    };
    /** Number of links held by all note records. */
    this.linkTotal = 0;
    /** The over-limit count that was last written to the log. */
    this.warnedOverLimit = 0;

    /** @type {() => void} */
    this.resolveReady = () => {};
    /** @type {(err: unknown) => void} */
    this.rejectReady = () => {};
    /** @type {Promise<void>} resolves after the first build, rejects with IO_ERROR when it fails */
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    // Handled here so that a failed first build never becomes an unhandled rejection.
    this.ready.catch(() => {});

    /** @type {Promise<unknown>} serialises refresh and sweep */
    this.chain = Promise.resolve();
    /** @type {Promise<void>|null} */
    this.started = null;
    /** @type {{ readonly active: boolean, close(): void }|null} */
    this.watcher = null;
    this.closed = false;
    this.built = false;
    this.lastSweepAt = 0;
    /** @type {Promise<void>|null} */
    this.freshening = null;
    /** @type {NodeJS.Timeout|null} */
    this.cacheTimer = null;
    this.cacheDirty = false;
    /** @type {Map<string, { size: number, mtimeMs: number }>} files that could not be read as text */
    this.unreadable = new Map();
    this.meta = {
      indexedAt: 0,
      buildMs: 0,
      fromCache: 0,
      skipped: { ignored: 0, symlinks: 0, tooLarge: 0, overLimit: 0 },
    };
  }

  /**
   * Builds the index, then starts the watcher. Idempotent. Settles `ready`.
   * The returned promise rejects when the build fails, and is safe to ignore.
   * @returns {Promise<void>}
   */
  start() {
    if (this.started) return this.started;
    this.started = (async () => {
      const startedAt = Date.now();
      try {
        const root = await realRoot(this.config);
        let stat;
        try {
          stat = await fs.stat(root);
        } catch (err) {
          throw new VaultError('IO_ERROR', `Cannot read the vault folder (${fsErrorCode(err)})`);
        }
        if (!stat.isDirectory()) throw new VaultError('IO_ERROR', 'The vault path is not a folder');

        const cache = this.config.cacheDir ? await loadIndexCache(this.config) : null;
        await this.enqueue(() => this.syncAll(cache));
        this.meta.buildMs = Date.now() - startedAt;
        this.cacheDirty = !(cache && this.meta.fromCache === this.notes.size && cache.size === this.notes.size);
        if (this.cacheDirty) this.scheduleCacheSave();
        this.built = true;
        this.log.info('index built', {
          notes: this.notes.size,
          edges: this.graph.edgeCount,
          from_cache: this.meta.fromCache,
          ms: this.meta.buildMs,
        });
      } catch (err) {
        const failure =
          err instanceof VaultError && err.code === 'IO_ERROR' ? err : new VaultError('IO_ERROR', 'The vault could not be indexed');
        this.log.error('index build failed', { code: /** @type {any} */ (err)?.code ?? 'unknown' });
        this.rejectReady(failure);
        throw failure;
      }
      if (this.config.watch && !this.config.check && !this.closed) this.startWatching();
      this.resolveReady();
    })();
    this.started.catch(() => {});
    return this.started;
  }

  startWatching() {
    const watcher = startWatcher(
      this.config,
      this.ignore,
      (rels) => {
        this.refresh(rels).catch((err) => this.log.warn('refresh failed', { code: err?.code ?? 'unknown' }));
      },
      {
        onError: (err) => {
          this.watching = false;
          this.log.warn('file watcher stopped, falling back to periodic sweeps', { code: /** @type {any} */ (err)?.code ?? 'unknown' });
        },
      },
    );
    this.watcher = watcher;
    this.watching = watcher.active;
  }

  /**
   * Runs `fn` after every earlier refresh or sweep has finished.
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  enqueue(fn) {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => {});
    return run;
  }

  /**
   * Safe read of one note file: confined to the vault, size limited, no
   * symlink followed on the last path segment, and the opened file is
   * compared with the checked path.
   *
   * @param {string} id
   * @returns {Promise<{ text: string, size: number, mtimeMs: number, hash: string }>}
   */
  async readFile(id) {
    const abs = await resolveInVault(this.config, id, this.ignore);
    let handle;
    try {
      handle = await fs.open(abs, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    } catch (err) {
      const code = fsErrorCode(err);
      if (code === 'ENOENT') throw new VaultError('NOTE_NOT_FOUND', `Note not found: ${id}`);
      if (code === 'ELOOP' || code === 'EMLINK') throw new VaultError('PATH_OUTSIDE_VAULT', 'Symbolic links are not followed');
      throw new VaultError('IO_ERROR', `Cannot read ${id} (${code})`);
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new VaultError('INVALID_PATH', 'Path is not a regular file');
      if (stat.size > this.config.maxFileSize) {
        throw new VaultError('FILE_TOO_LARGE', `${id} is larger than the configured limit of ${this.config.maxFileSize} bytes`);
      }
      // The file that was opened must be the one the checked path names (no folder swapped in between).
      await assertSameFile(abs, stat, id);
      const bytes = await readCapped(handle, this.config.maxFileSize, stat.size);
      if (bytes.length > this.config.maxFileSize) {
        throw new VaultError('FILE_TOO_LARGE', `${id} is larger than the configured limit of ${this.config.maxFileSize} bytes`);
      }
      if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) throw new VaultError('IO_ERROR', `${id} is not a text file`);
      let text = bytes.toString('utf8');
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      return { text, size: stat.size, mtimeMs: stat.mtimeMs, hash: sha256Hex(bytes, 16) };
    } catch (err) {
      if (err instanceof VaultError) throw err;
      throw new VaultError('IO_ERROR', `Cannot read ${id} (${fsErrorCode(err)})`);
    } finally {
      await handle.close().catch(() => {});
    }
  }

  /**
   * Reads and parses one note.
   * @param {string} id
   * @param {{ size: number, mtimeMs: number }} [seen] what the scan saw, remembered when the file is unreadable
   * @returns {Promise<NoteRecord | 'missing' | null>} null when the file cannot be indexed
   */
  async load(id, seen) {
    let file;
    try {
      file = await this.readFile(id);
    } catch (err) {
      const code = err instanceof VaultError ? err.code : 'IO_ERROR';
      // A path that moved during the read is looked at again by the next refresh or sweep.
      if (code === 'NOTE_NOT_FOUND' || (err instanceof VaultError && err.details.moved === true)) return 'missing';
      if (seen) this.unreadable.set(id, { size: seen.size, mtimeMs: seen.mtimeMs });
      this.log.debug('file skipped', { id, code });
      return null;
    }
    this.unreadable.delete(id);
    const parsed = parseNote(file.text, id, { maxLinks: this.limits.linksPerNote });
    const doc = buildDoc(parsed.fields);
    const chunks = chunkNote(file.text, parsed);
    return {
      id,
      name: parsed.name,
      folder: parsed.folder,
      title: parsed.title,
      aliases: parsed.aliases,
      tags: parsed.tags,
      frontmatter: parsed.frontmatter,
      fmWarnings: parsed.fmWarnings,
      headings: parsed.headings,
      // One fixed literal: every link object gets the same hidden class, which keeps the relink loops fast.
      links: parsed.links.map((link) => ({
        kind: link.kind,
        target: link.target,
        heading: link.heading,
        block: link.block,
        alias: link.alias,
        embed: link.embed,
        line: link.line,
        to: null,
        status: /** @type {const} */ ('unresolved'),
        ambiguous: false,
      })),
      linksDropped: parsed.linksDropped,
      chunks,
      wordCount: parsed.wordCount,
      size: file.size,
      mtimeMs: file.mtimeMs,
      hash: file.hash,
      doc,
    };
  }

  /**
   * Full scan: compares every file with the index and applies the difference.
   * @param {Map<string, NoteRecord>|null} cache records from the disk cache, used on the first build
   * @returns {Promise<ChangeSet>}
   */
  async syncAll(cache) {
    const scan = await scanVault(this.config, this.ignore);
    /** @type {NoteRecord[]} */
    const upserts = [];
    /** @type {Array<{ id: string, size: number, mtimeMs: number }>} */
    const toRead = [];
    const seen = new Set();
    let fromCache = 0;
    for (const file of scan.files) {
      seen.add(file.id);
      const existing = this.notes.get(file.id);
      if (existing) {
        if (existing.size !== file.size || existing.mtimeMs !== file.mtimeMs) toRead.push(file);
        continue;
      }
      const cached = cache?.get(file.id);
      if (cached && cached.size === file.size && cached.mtimeMs === file.mtimeMs) {
        upserts.push(cached);
        fromCache++;
        continue;
      }
      const bad = this.unreadable.get(file.id);
      if (bad && bad.size === file.size && bad.mtimeMs === file.mtimeMs) continue;
      toRead.push(file);
    }
    for (const id of [...this.unreadable.keys()]) if (!seen.has(id)) this.unreadable.delete(id);

    /** @type {Set<string>} */
    const removals = new Set();
    for (const id of this.notes.keys()) if (!seen.has(id)) removals.add(id);

    const loaded = await mapLimit(toRead, READ_CONCURRENCY, (file) => this.load(file.id, file));
    for (let i = 0; i < loaded.length; i++) {
      const record = loaded[i];
      if (record && record !== 'missing') upserts.push(record);
      else if (this.notes.has(toRead[i].id)) removals.add(toRead[i].id);
    }

    this.meta.skipped = scan.skipped;
    if (scan.skipped.overLimit > 0 && scan.skipped.overLimit !== this.warnedOverLimit) {
      this.log.warn('note limit reached, the rest of the vault is not indexed', { limit: this.config.maxNotes, skipped: scan.skipped.overLimit });
    }
    this.warnedOverLimit = scan.skipped.overLimit;
    if (cache) this.meta.fromCache = fromCache;
    this.lastSweepAt = Date.now();
    return this.apply({ upserts, removals, attachments: scan.attachments });
  }

  /**
   * Refreshes specific paths (files or folders). Calls are serialised.
   * @param {string[]} rels vault-relative paths
   * @returns {Promise<ChangeSet>}
   */
  refresh(rels) {
    return this.enqueue(() => this.refreshNow(Array.isArray(rels) ? rels : [rels]));
  }

  /**
   * @param {string[]} rels
   * @returns {Promise<ChangeSet>}
   */
  async refreshNow(rels) {
    const root = await realRoot(this.config);
    /** @type {string[]} */
    const cleaned = [];
    for (const rel of rels) {
      const posix = toPosix(String(rel ?? '')).replace(/^\/+|\/+$/g, '');
      if (posix === '' || posix === '.') return this.syncAll(null);
      try {
        cleaned.push(normalizeRel(posix));
      } catch {
        // Not a path inside the vault.
      }
    }

    /** @type {NoteRecord[]} */
    const upserts = [];
    /** @type {Set<string>} */
    const removals = new Set();
    /** @type {Set<string>} */
    const attachAdd = new Set();
    /** @type {Set<string>} exact attachment paths to drop */
    const attachRemove = new Set();
    /** @type {string[]} attachment path prefixes to drop (with trailing slash) */
    const attachRemovePrefix = [];
    /** @type {Array<{ id: string, size: number, mtimeMs: number }>} */
    const toRead = [];
    let pendingNew = 0;

    /** @param {string} prefix path with a trailing slash */
    const dropUnder = (prefix) => {
      for (const id of this.notes.keys()) if (id.startsWith(prefix)) removals.add(id);
      attachRemovePrefix.push(prefix);
    };
    /** @type {Set<string>|null} every folder that holds a known note or attachment, built on first use */
    let knownFolders = null;
    /** @param {string} rel */
    const isKnownFolder = (rel) => {
      if (!knownFolders) {
        knownFolders = new Set();
        const addAncestors = (/** @type {string} */ p) => {
          let slash = p.lastIndexOf('/');
          while (slash !== -1) {
            const folder = p.slice(0, slash);
            if (/** @type {Set<string>} */ (knownFolders).has(folder)) break;
            /** @type {Set<string>} */ (knownFolders).add(folder);
            slash = folder.lastIndexOf('/');
          }
        };
        for (const id of this.notes.keys()) addAncestors(id);
        for (const attachment of this.attachments) addAncestors(attachment);
      }
      return knownFolders.has(rel);
    };
    /** @type {Map<string, string>|null} lower-case path of every known attachment, built on first use */
    let attachmentsByLower = null;
    /**
     * Adds an attachment. A known attachment whose path differs only in letter case is looked at again.
     * @param {string} rel
     */
    const addAttachment = (rel) => {
      attachAdd.add(rel);
      if (this.attachments.has(rel)) return;
      if (!attachmentsByLower) {
        attachmentsByLower = new Map();
        for (const known of this.attachments) attachmentsByLower.set(known.toLowerCase(), known);
      }
      const twin = attachmentsByLower.get(rel.toLowerCase());
      if (twin !== undefined && twin !== rel) enqueue(twin);
    };
    /** Paths to look at. Grows while it is walked: canonical spellings and same-name notes are added. */
    const queue = [...new Set(cleaned)];
    const queued = new Set(queue);
    /** @param {string} rel */
    const enqueue = (rel) => {
      if (queued.has(rel)) return;
      queued.add(rel);
      queue.push(rel);
    };
    /** @param {{ id: string, size: number, mtimeMs: number }} file */
    const consider = (file) => {
      const existing = this.notes.get(file.id);
      if (existing) {
        if (existing.size !== file.size || existing.mtimeMs !== file.mtimeMs) toRead.push(file);
        return;
      }
      // A known note whose path differs only in letter case may be this file under its old
      // name (a case-only rename on a case-insensitive file system). Look at it again.
      for (const twin of this.resolver.byPath.get(noteKey(file.id)) ?? []) {
        if (twin !== file.id && this.notes.has(twin)) enqueue(twin);
      }
      if (this.notes.size + pendingNew >= this.config.maxNotes) {
        this.meta.skipped = { ...this.meta.skipped, overLimit: this.meta.skipped.overLimit + 1 };
        return;
      }
      pendingNew++;
      toRead.push(file);
    };

    for (let next = 0; next < queue.length; next++) {
      const rel = queue[next];
      const abs = path.join(root, ...rel.split('/'));
      let stat = null;
      try {
        stat = await fs.lstat(abs);
      } catch {
        stat = null;
      }
      if (stat && !stat.isSymbolicLink()) {
        // On a case-insensitive file system the old spelling of a renamed file still answers.
        // The index uses the spelling on disk, as the scanner does.
        /** @type {string|null} */
        let canonical = null;
        try {
          const real = await fs.realpath(abs);
          if (real !== root && isInside(root, real)) canonical = toPosix(path.relative(root, real));
        } catch {
          canonical = null;
        }
        if (canonical !== rel) {
          stat = null;
          if (canonical !== null) enqueue(canonical);
        }
      }
      if (!stat || stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
        if (this.notes.has(rel)) removals.add(rel);
        this.unreadable.delete(rel);
        attachRemove.add(rel);
        dropUnder(`${rel}/`);
        continue;
      }
      if (stat.isDirectory()) {
        // A folder took the place of a file with this name.
        if (this.notes.has(rel)) removals.add(rel);
        this.unreadable.delete(rel);
        attachRemove.add(rel);
        if (this.ignore(rel, true)) continue;
        let scan;
        try {
          scan = await scanVault(this.config, this.ignore, rel);
        } catch {
          dropUnder(`${rel}/`);
          continue;
        }
        const seen = new Set(scan.files.map((f) => f.id));
        for (const id of this.notes.keys()) if (id.startsWith(`${rel}/`) && !seen.has(id)) removals.add(id);
        attachRemovePrefix.push(`${rel}/`);
        for (const attachment of scan.attachments) addAttachment(attachment);
        for (const file of scan.files) consider(file);
        continue;
      }
      // A file took the place of a folder with this name.
      if (isKnownFolder(rel)) dropUnder(`${rel}/`);
      if (this.ignore(rel, false)) continue;
      if (!rel.toLowerCase().endsWith('.md')) {
        if (this.notes.has(rel)) removals.add(rel);
        addAttachment(rel);
        continue;
      }
      if (stat.size > this.config.maxFileSize) {
        if (this.notes.has(rel)) removals.add(rel);
        continue;
      }
      consider({ id: rel, size: stat.size, mtimeMs: stat.mtimeMs });
    }

    const loaded = await mapLimit(toRead, READ_CONCURRENCY, (file) => this.load(file.id, file));
    for (let i = 0; i < loaded.length; i++) {
      const record = loaded[i];
      if (record && record !== 'missing') upserts.push(record);
      else if (this.notes.has(toRead[i].id)) removals.add(toRead[i].id);
    }

    /** @type {Set<string>} */
    const attachments = new Set();
    for (const attachment of this.attachments) {
      if (attachRemove.has(attachment)) continue;
      if (attachRemovePrefix.some((prefix) => attachment.startsWith(prefix))) continue;
      attachments.add(attachment);
    }
    for (const attachment of attachAdd) attachments.add(attachment);
    return this.apply({ upserts, removals, attachments });
  }

  /**
   * Apply phase. Synchronous on purpose.
   * @param {{ upserts: NoteRecord[], removals: Set<string>, attachments: Set<string> }} changes
   * @returns {ChangeSet}
   */
  apply({ upserts, removals, attachments }) {
    /** @type {string[]} */
    const added = [];
    /** @type {string[]} */
    const modified = [];
    /** @type {string[]} */
    const removed = [];
    let touched = false;

    const incoming = new Set(upserts.map((r) => r.id));
    for (const id of removals) {
      if (incoming.has(id)) continue;
      const gone = this.notes.get(id);
      if (gone && this.notes.delete(id)) {
        this.linkTotal -= gone.links.length;
        this.bm25.remove(id);
        removed.push(id);
      }
    }
    for (const record of upserts) {
      const old = this.notes.get(record.id);
      if (old && old.hash === record.hash) {
        // Same content: only the file times moved.
        if (old.mtimeMs !== record.mtimeMs || old.size !== record.size) touched = true;
        old.mtimeMs = record.mtimeMs;
        old.size = record.size;
        continue;
      }
      if (old) this.linkTotal -= old.links.length;
      // Links over the total limit are dropped from the note that comes last.
      const room = Math.max(0, this.limits.linksTotal - this.linkTotal);
      if (record.links.length > room) {
        record.linksDropped = (record.linksDropped ?? 0) + record.links.length - room;
        record.links.length = room;
      }
      this.linkTotal += record.links.length;
      this.notes.set(record.id, record);
      this.bm25.add(record.id, record.doc);
      (old ? modified : added).push(record.id);
    }

    let attachmentsChanged = attachments.size !== this.attachments.size;
    if (!attachmentsChanged) {
      for (const attachment of attachments) {
        if (!this.attachments.has(attachment)) {
          attachmentsChanged = true;
          break;
        }
      }
    }
    if (attachmentsChanged) this.attachments = attachments;

    const first = this.generation === 0;
    const changed = added.length > 0 || modified.length > 0 || removed.length > 0 || attachmentsChanged;
    if (changed || first) {
      this.relink();
      this.generation++;
      this.meta.indexedAt = Date.now();
    }
    if (changed || touched) {
      this.cacheDirty = true;
      if (this.built) this.scheduleCacheSave();
    }
    added.sort();
    modified.sort();
    removed.sort();
    const changeSet = { generation: this.generation, added, modified, removed };
    if (changed || first) {
      try {
        this.emit('change', changeSet);
      } catch (err) {
        this.log.warn('change listener failed', { message: err instanceof Error ? err.name : 'unknown' });
      }
    }
    return changeSet;
  }

  /** Full rebuild of the resolver, the resolved link fields, the unresolved table and the graph. */
  relink() {
    const ids = [...this.notes.keys()].sort();
    const resolver = new LinkResolver(this.notes.values(), this.attachments);
    /** @type {Map<string, { target: string, count: number, sources: Map<string, number> }>} */
    const unresolved = new Map();
    /** @type {NoteRecord[]} */
    const ordered = [];
    for (const id of ids) {
      const note = /** @type {NoteRecord} */ (this.notes.get(id));
      ordered.push(note);
      for (const link of note.links) {
        const resolved = resolver.resolveLink(link, id);
        link.to = resolved.to;
        link.status = resolved.status;
        link.ambiguous = resolved.ambiguous;
        if (resolved.status !== 'unresolved') continue;
        const target = link.target.trim();
        const key = noteKey(target);
        let entry = unresolved.get(key);
        if (!entry) {
          entry = { target, count: 0, sources: new Map() };
          unresolved.set(key, entry);
        }
        entry.count++;
        entry.sources.set(id, (entry.sources.get(id) ?? 0) + 1);
      }
    }
    this.resolver = resolver;
    this.unresolved = unresolved;
    this.graph = Graph.build(ordered);
  }

  /**
   * Scans and stats the whole vault and refreshes whatever differs.
   * @returns {Promise<ChangeSet>}
   */
  sweep() {
    return this.enqueue(() => this.syncAll(null));
  }

  /**
   * Runs a sweep when the last one is too old: 10 seconds without a watcher,
   * 300 seconds with one.
   * @returns {Promise<void>}
   */
  async ensureFresh() {
    if (!this.built || this.closed) return;
    const maxAge = this.watching ? SWEEP_AGE_WATCHED_MS : SWEEP_AGE_UNWATCHED_MS;
    if (Date.now() - this.lastSweepAt < maxAge) return;
    if (!this.freshening) {
      this.freshening = this.sweep()
        .then(() => {})
        .finally(() => {
          this.freshening = null;
        });
    }
    await this.freshening;
  }

  /**
   * @param {string} ref path, bare name, alias, title or `[[wikilink]]`
   * @param {{ strict?: boolean }} [options] `strict`: a path or a unique file name only (write tools)
   * @returns {NoteRecord}
   * @throws {VaultError} NOTE_NOT_FOUND, AMBIGUOUS_NOTE, INVALID_PATH
   */
  get(ref, options) {
    let id;
    try {
      id = this.resolver.resolveRef(ref, options);
    } catch (err) {
      throw err instanceof VaultError && err.code === 'NOTE_NOT_FOUND' ? this.withSuggestions(err, ref) : err;
    }
    const note = this.notes.get(id);
    if (!note) throw this.withSuggestions(new VaultError('NOTE_NOT_FOUND', `No note matches "${String(ref).slice(0, 120)}".`, { suggestions: [] }), ref);
    return note;
  }

  /**
   * Turns the plain ids of a NOTE_NOT_FOUND error into `{ id, title? }` entries (at most 5) and tells the
   * caller what to do next.
   *
   * @param {VaultError} err
   * @param {string} ref
   * @returns {VaultError}
   */
  withSuggestions(err, ref) {
    const ids = Array.isArray(err.details?.suggestions) ? /** @type {string[]} */ (err.details.suggestions) : [];
    const suggestions = ids.slice(0, 5).map((id) => {
      const note = this.notes.get(id);
      return note && note.title !== '' && note.title !== note.name ? { id, title: note.title.slice(0, 200) } : { id };
    });
    // The message of a refused alias or title (write tools) already says what to do.
    const plain = /^No note matches /.test(err.message);
    const shown = String(ref).slice(0, 120);
    const message = plain
      ? `No note matches "${shown}". ${suggestions.length > 0 ? 'Retry with one of "suggestions", or find the note with vault_search.' : 'Find the note with vault_search.'}`
      : err.message;
    return new VaultError('NOTE_NOT_FOUND', message, { ...err.details, suggestions });
  }

  /**
   * Text of an indexed note, read from disk. Ids that are not in the index
   * are refused, even when a file exists at that path.
   *
   * @param {string} id
   * @returns {Promise<string>} BOM stripped
   * @throws {VaultError} NOTE_NOT_FOUND, FILE_TOO_LARGE, PATH_OUTSIDE_VAULT
   */
  async readText(id) {
    if (typeof id !== 'string' || !this.notes.has(id)) {
      throw new VaultError('NOTE_NOT_FOUND', `Note not found: ${String(id).slice(0, 200)}`);
    }
    const file = await this.readFile(id);
    return file.text;
  }

  /**
   * @returns {{ vault: object, links: object, tags: object, frontmatter_keys: object[], index: object }}
   *   the "vault", "links", "tags", "frontmatter_keys" and "index" parts of vault_overview
   */
  stats() {
    let bytes = 0;
    let words = 0;
    let ambiguous = 0;
    let occurrences = 0;
    let linksOverLimit = 0;
    /** @type {Set<string>} */
    const folders = new Set();
    /** @type {Map<string, number>} */
    const tagCounts = new Map();
    /** @type {Map<string, number>} */
    const keyCounts = new Map();
    for (const note of this.notes.values()) {
      bytes += note.size;
      words += note.wordCount;
      let folder = note.folder;
      while (folder !== '' && !folders.has(folder)) {
        folders.add(folder);
        const slash = folder.lastIndexOf('/');
        folder = slash === -1 ? '' : folder.slice(0, slash);
      }
      for (const tag of note.tags) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      for (const key of Object.keys(note.frontmatter)) keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
      linksOverLimit += note.linksDropped ?? 0;
      for (const link of note.links) {
        if (link.status === 'note') occurrences++;
        if (link.ambiguous) ambiguous++;
      }
    }
    let unresolvedOccurrences = 0;
    for (const entry of this.unresolved.values()) unresolvedOccurrences += entry.count;
    let isolated = 0;
    for (const id of this.notes.keys()) if (this.graph.degree(id).total === 0) isolated++;

    return {
      vault: { name: this.config.vaultName, notes: this.notes.size, folders: folders.size, bytes, words },
      links: {
        edges: this.graph.edgeCount,
        occurrences,
        unresolved_targets: this.unresolved.size,
        unresolved_occurrences: unresolvedOccurrences,
        ambiguous,
        isolated_notes: isolated,
      },
      tags: { unique: tagCounts.size, top: topCounts(tagCounts, 20).map(([tag, count]) => ({ tag, count })) },
      frontmatter_keys: topCounts(keyCounts, 20).map(([key, count]) => ({ key, count })),
      index: {
        generation: this.generation,
        indexed_at: isoSeconds(this.meta.indexedAt || Date.now()),
        build_ms: this.meta.buildMs,
        from_cache: this.meta.fromCache,
        watching: this.watching,
        skipped: {
          ignored: this.meta.skipped.ignored,
          symlinks: this.meta.skipped.symlinks,
          too_large: this.meta.skipped.tooLarge,
          unreadable: this.unreadable.size,
          over_limit: this.meta.skipped.overLimit,
          links_over_limit: linksOverLimit,
        },
      },
    };
  }

  scheduleCacheSave() {
    if (!this.config.cacheDir || this.closed || this.cacheTimer) return;
    this.cacheTimer = setTimeout(() => {
      this.cacheTimer = null;
      this.flushCache().catch(() => {});
    }, CACHE_SAVE_DELAY_MS);
    this.cacheTimer.unref?.();
  }

  /** @returns {Promise<void>} */
  async flushCache() {
    if (!this.config.cacheDir || !this.cacheDirty || !this.built) return;
    this.cacheDirty = false;
    const saved = await saveIndexCache(this.config, this.notes.values(), this.log);
    if (!saved) this.cacheDirty = true;
  }

  /**
   * Stops the watcher and flushes the cache.
   * @returns {Promise<void>}
   */
  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.watcher) this.watcher.close();
    this.watcher = null;
    this.watching = false;
    if (this.cacheTimer) clearTimeout(this.cacheTimer);
    this.cacheTimer = null;
    try {
      if (this.started) await this.started.catch(() => {});
      await this.chain;
    } catch {
      // Nothing left to wait for.
    }
    await this.flushCache();
    this.removeAllListeners();
  }
}
