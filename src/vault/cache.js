/**
 * Index cache: parsed note records, so that the next start only reads the
 * files that changed. The cache lives outside the vault and is as sensitive
 * as the vault itself. Any problem with it is ignored.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { CHUNK } from '../search/chunk.js';
import { TOKENIZER_VERSION } from '../search/tokenize.js';
import { atomicWrite, sha256Hex } from '../util/fsx.js';

/** @typedef {import('./index.js').NoteRecord} NoteRecord */

/** Bump whenever the parser, the tokenizer or the record shape changes what a cached record holds. */
export const CACHE_SCHEMA = 2;
const INDEX_FILE = 'index.json';

/**
 * Hash of everything that changes how a note is parsed. A cache written with
 * a different hash is not reused.
 *
 * @param {{ maxFileSize: number, ignore?: string[] }} config
 * @returns {string} 16 hex characters
 */
export function indexConfigHash(config) {
  return sha256Hex(
    JSON.stringify({
      schema: CACHE_SCHEMA,
      tokenizer: TOKENIZER_VERSION,
      chunk: CHUNK,
      maxFileSize: config.maxFileSize,
      ignore: [...(config.ignore ?? [])].sort(),
    }),
    16,
  );
}

/**
 * Creates the cache directory with owner-only permissions.
 * @param {string} dir
 */
export async function ensureCacheDir(dir) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await fs.chmod(dir, 0o700);
  } catch {
    // Not supported everywhere.
  }
}

/**
 * A cache file is used only when it is a regular file that belongs to this
 * user and that no other user can write. Where the platform has no user ids
 * (Windows) only the file type is checked.
 *
 * @param {string} file
 * @returns {Promise<boolean>}
 */
export async function trustedCacheFile(file) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile()) return false;
    if (typeof process.getuid !== 'function') return true;
    return stat.uid === process.getuid() && (stat.mode & 0o022) === 0;
  } catch {
    return false;
  }
}

/** @param {unknown} v */
function isStringArray(v) {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

/**
 * @param {any} r
 * @returns {boolean} true when `r` has the shape of a cached note record
 */
function validRecord(r) {
  return (
    r !== null &&
    typeof r === 'object' &&
    typeof r.id === 'string' &&
    typeof r.name === 'string' &&
    typeof r.folder === 'string' &&
    typeof r.title === 'string' &&
    isStringArray(r.aliases) &&
    isStringArray(r.tags) &&
    r.frontmatter !== null &&
    typeof r.frontmatter === 'object' &&
    !Array.isArray(r.frontmatter) &&
    isStringArray(r.fmWarnings) &&
    Array.isArray(r.headings) &&
    r.headings.every((h) => h && typeof h === 'object' && typeof h.text === 'string' && Number.isFinite(h.level) && Number.isFinite(h.line)) &&
    Array.isArray(r.links) &&
    r.links.every((l) => l && typeof l === 'object' && typeof l.target === 'string' && Number.isFinite(l.line)) &&
    Array.isArray(r.chunks) &&
    r.chunks.every(
      (c) => c && typeof c.hash === 'string' && Number.isFinite(c.start) && Number.isFinite(c.end) && (c.heading === null || typeof c.heading === 'string'),
    ) &&
    Number.isFinite(r.wordCount) &&
    Number.isFinite(r.size) &&
    Number.isFinite(r.mtimeMs) &&
    typeof r.hash === 'string' &&
    r.doc !== null &&
    typeof r.doc === 'object' &&
    r.doc.tf !== null &&
    typeof r.doc.tf === 'object' &&
    Number.isFinite(r.doc.len)
  );
}

/**
 * @param {{ cacheDir: string|null, maxFileSize: number, ignore?: string[] }} config
 * @returns {Promise<Map<string, NoteRecord> | null>} null when there is no usable cache. Never throws
 */
export async function loadIndexCache(config) {
  if (!config.cacheDir) return null;
  try {
    const file = path.join(config.cacheDir, INDEX_FILE);
    if (!(await trustedCacheFile(file))) return null;
    const raw = await fs.readFile(file, 'utf8');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || data.schema !== CACHE_SCHEMA) return null;
    if (data.configHash !== indexConfigHash(config) || !Array.isArray(data.notes)) return null;
    /** @type {Map<string, NoteRecord>} */
    const notes = new Map();
    for (const record of data.notes) {
      if (!validRecord(record)) continue;
      if (!Number.isFinite(record.linksDropped) || record.linksDropped < 0) record.linksDropped = 0;
      // Rebuilt as one fixed literal, the same shape the index creates for a parsed note.
      record.links = record.links.map((/** @type {any} */ link) => ({
        kind: link.kind === 'md' ? 'md' : 'wiki',
        target: link.target,
        heading: typeof link.heading === 'string' ? link.heading : null,
        block: typeof link.block === 'string' ? link.block : null,
        alias: typeof link.alias === 'string' ? link.alias : null,
        embed: link.embed === true,
        line: link.line,
        to: null,
        status: 'unresolved',
        ambiguous: false,
      }));
      notes.set(record.id, record);
    }
    return notes;
  } catch {
    return null;
  }
}

/**
 * @param {{ cacheDir: string|null, maxFileSize: number, ignore?: string[] }} config
 * @param {Iterable<NoteRecord>} notes
 * @param {{ warn(msg: string, extra?: unknown): void }} [log]
 * @returns {Promise<boolean>} true when the cache was written. Never throws
 */
export async function saveIndexCache(config, notes, log) {
  if (!config.cacheDir) return false;
  try {
    await ensureCacheDir(config.cacheDir);
    const records = [];
    for (const note of notes) {
      records.push({
        ...note,
        // Resolved link fields depend on the other notes and are recomputed on load.
        links: note.links.map(({ kind, target, heading, block, alias, embed, line }) => ({ kind, target, heading, block, alias, embed, line })),
      });
    }
    const payload = JSON.stringify({ schema: CACHE_SCHEMA, configHash: indexConfigHash(config), savedAt: Date.now(), notes: records });
    await atomicWrite(path.join(config.cacheDir, INDEX_FILE), payload, { mode: 0o600 });
    return true;
  } catch (err) {
    log?.warn('index cache could not be saved', { code: /** @type {any} */ (err)?.code ?? 'unknown' });
    return false;
  }
}
