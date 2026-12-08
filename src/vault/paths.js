/**
 * Path normalisation and vault confinement. Every file access in the server
 * goes through `resolveInVault` (existing notes) or `resolveForCreate` (new
 * notes).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { VaultError, fsErrorCode } from '../errors.js';

const NON_ASCII_RE = /[^\x00-\x7f]/;

/**
 * @param {string} p
 * @returns {string} the path with backslashes turned into forward slashes
 */
export function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

/**
 * Comparison form of a note path or name: NFC, lower case, forward slashes,
 * one trailing `.md` removed.
 * @param {string} s
 * @returns {string}
 */
export function noteKey(s) {
  let key = String(s);
  // normalize() is slow and most names are plain ASCII.
  if (NON_ASCII_RE.test(key)) key = key.normalize('NFC');
  key = key.toLowerCase();
  if (key.includes('\\')) key = key.replace(/\\/g, '/');
  return key.endsWith('.md') ? key.slice(0, -3) : key;
}

/**
 * Normalises a vault-relative path given by a caller. Collapses `.` and empty
 * segments. Refuses absolute paths, `..` segments and NUL characters.
 *
 * @param {string} input
 * @returns {string} vault-relative POSIX path
 * @throws {VaultError} INVALID_PATH
 */
export function normalizeRel(input) {
  if (typeof input !== 'string') throw new VaultError('INVALID_PATH', 'Path must be a string');
  if (input.length > 4096) throw new VaultError('INVALID_PATH', 'Path is too long');
  if (input.includes('\0')) throw new VaultError('INVALID_PATH', 'Path contains a NUL character');
  const posix = toPosix(input.trim());
  if (posix === '') throw new VaultError('INVALID_PATH', 'Path is empty');
  if (posix.startsWith('/') || /^[a-zA-Z]:\//.test(posix)) {
    throw new VaultError('INVALID_PATH', 'Path must be relative to the vault root');
  }
  const out = [];
  for (const segment of posix.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') throw new VaultError('INVALID_PATH', 'Path must not contain ".." segments');
    out.push(segment);
  }
  if (out.length === 0) throw new VaultError('INVALID_PATH', 'Path is empty');
  return out.join('/');
}

/**
 * @param {string} rootReal real path of the vault root
 * @param {string} absReal real path to test
 * @returns {boolean} true when `absReal` is the root or lies below it
 */
export function isInside(rootReal, absReal) {
  if (absReal === rootReal) return true;
  const prefix = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
  return absReal.startsWith(prefix);
}

/** @type {WeakMap<object, Promise<string>>} */
const rootCache = new WeakMap();

/**
 * Real path of the vault root, resolved once per config object. `loadConfig`
 * already stores a real path. This also covers configs built by hand.
 * @param {{ vaultRoot: string }} config
 * @returns {Promise<string>}
 */
export function realRoot(config) {
  let pending = rootCache.get(config);
  if (!pending) {
    pending = fs.realpath(config.vaultRoot).catch(() => path.resolve(config.vaultRoot));
    rootCache.set(config, pending);
  }
  return pending;
}

/**
 * @param {string} root real vault root
 * @param {string} abs real path inside the root
 * @returns {string} vault-relative POSIX path
 */
function relOf(root, abs) {
  return toPosix(path.relative(root, abs));
}

/**
 * Resolves the path of an existing note for reading or replacing.
 *
 * @param {{ vaultRoot: string, maxFileSize: number }} config
 * @param {string} rel vault-relative path of a Markdown file
 * @param {(rel: string, isDir: boolean) => boolean} ignore
 * @returns {Promise<string>} real absolute path of an existing regular `.md` file
 * @throws {VaultError} INVALID_PATH, IGNORED_PATH, NOTE_NOT_FOUND, PATH_OUTSIDE_VAULT, FILE_TOO_LARGE
 */
export async function resolveInVault(config, rel, ignore) {
  const clean = normalizeRel(rel);
  if (!clean.toLowerCase().endsWith('.md')) throw new VaultError('INVALID_PATH', 'Only Markdown (.md) files can be accessed');
  if (ignore && ignore(clean, false)) throw new VaultError('IGNORED_PATH', 'That path is excluded by an ignore rule');

  const root = await realRoot(config);
  const joined = path.join(root, ...clean.split('/'));
  if (!isInside(root, joined)) throw new VaultError('PATH_OUTSIDE_VAULT', 'Path is outside the vault');

  let real;
  try {
    real = await fs.realpath(joined);
  } catch (err) {
    const code = fsErrorCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new VaultError('NOTE_NOT_FOUND', `Note not found: ${clean}`);
    throw new VaultError('IO_ERROR', `Cannot access ${clean} (${code})`);
  }
  if (!isInside(root, real) || real === root) throw new VaultError('PATH_OUTSIDE_VAULT', 'Path resolves to a location outside the vault');

  // A link inside the vault may point at an ignored location.
  const realRel = relOf(root, real);
  if (realRel !== clean) {
    if (!realRel.toLowerCase().endsWith('.md')) throw new VaultError('INVALID_PATH', 'Only Markdown (.md) files can be accessed');
    if (ignore && ignore(realRel, false)) throw new VaultError('IGNORED_PATH', 'That path is excluded by an ignore rule');
  }

  let stat;
  try {
    stat = await fs.stat(real);
  } catch (err) {
    throw new VaultError('IO_ERROR', `Cannot access ${clean} (${fsErrorCode(err)})`);
  }
  if (!stat.isFile()) throw new VaultError('INVALID_PATH', 'Path is not a regular file');
  if (stat.size > config.maxFileSize) {
    throw new VaultError('FILE_TOO_LARGE', `${clean} is larger than the configured limit of ${config.maxFileSize} bytes`);
  }
  return real;
}

// Characters that Obsidian and common file systems do not accept in note names.
const FORBIDDEN_CHARS = /[<>:"|?*#^[\]\\\u0000-\u001f\u007f]/;

/**
 * Validates the path of a note that is about to be created, creates missing
 * parent folders and returns where to write.
 *
 * @param {{ vaultRoot: string }} config
 * @param {string} rel vault-relative path. `.md` is appended when missing
 * @param {(rel: string, isDir: boolean) => boolean} ignore
 * @returns {Promise<{ rel: string, abs: string }>}
 * @throws {VaultError} INVALID_PATH, IGNORED_PATH, PATH_OUTSIDE_VAULT, ALREADY_EXISTS, IO_ERROR
 */
export async function resolveForCreate(config, rel, ignore) {
  if (typeof rel !== 'string') throw new VaultError('INVALID_PATH', 'Path must be a string');
  let wanted = rel.trim();
  if (wanted === '') throw new VaultError('INVALID_PATH', 'Path is empty');
  if (wanted.length > 4096) throw new VaultError('INVALID_PATH', 'Path is too long');
  if (wanted.startsWith('/') || wanted.startsWith('\\') || /^[a-zA-Z]:[\\/]/.test(wanted)) {
    throw new VaultError('INVALID_PATH', 'Path must be relative to the vault root');
  }
  if (!wanted.toLowerCase().endsWith('.md')) wanted += '.md';

  const segments = wanted.split('/');
  for (const segment of segments) {
    if (segment === '') throw new VaultError('INVALID_PATH', 'Path has an empty segment');
    if (segment === '.' || segment === '..') throw new VaultError('INVALID_PATH', 'Path must not contain "." or ".." segments');
    if (segment.startsWith('.')) throw new VaultError('INVALID_PATH', 'Path segments must not start with a dot');
    if (FORBIDDEN_CHARS.test(segment)) {
      throw new VaultError('INVALID_PATH', 'Path contains a character that is not allowed in note names: < > : " | ? * # ^ [ ] \\ or a control character');
    }
    if (segment !== segment.trim()) throw new VaultError('INVALID_PATH', 'Path segments must not start or end with a space');
    if (Buffer.byteLength(segment, 'utf8') > 255) throw new VaultError('INVALID_PATH', 'A path segment is longer than 255 bytes');
  }
  const clean = segments.join('/');
  if (ignore && ignore(clean, false)) throw new VaultError('IGNORED_PATH', 'That path is excluded by an ignore rule');

  const root = await realRoot(config);
  const parentSegments = segments.slice(0, -1);
  const fileName = segments[segments.length - 1];

  // Nearest existing ancestor must be a real directory inside the vault.
  let existing = root;
  for (let depth = 0; depth < parentSegments.length; depth++) {
    const candidate = path.join(existing, parentSegments[depth]);
    let stat;
    try {
      stat = await fs.stat(candidate);
    } catch (err) {
      const code = fsErrorCode(err);
      if (code === 'ENOENT') break;
      throw new VaultError('IO_ERROR', `Cannot access the parent folder (${code})`);
    }
    if (!stat.isDirectory()) throw new VaultError('INVALID_PATH', 'A parent of that path is not a folder');
    existing = candidate;
  }
  await assertInside(root, existing, ignore);

  const parent = path.join(root, ...parentSegments);
  try {
    await fs.mkdir(parent, { recursive: true });
  } catch (err) {
    throw new VaultError('IO_ERROR', `Cannot create the parent folder (${fsErrorCode(err)})`);
  }
  const parentReal = await assertInside(root, parent, ignore);

  const abs = path.join(parentReal, fileName);
  try {
    await fs.lstat(abs);
    throw new VaultError('ALREADY_EXISTS', `A file already exists at ${clean}`);
  } catch (err) {
    if (err instanceof VaultError) throw err;
    if (fsErrorCode(err) !== 'ENOENT') throw new VaultError('IO_ERROR', `Cannot access ${clean} (${fsErrorCode(err)})`);
  }

  // Case-insensitive collision on a case-sensitive file system.
  try {
    const wantedKey = noteKey(fileName);
    for (const name of await fs.readdir(parentReal)) {
      if (noteKey(name) === wantedKey && name.toLowerCase().endsWith('.md')) {
        throw new VaultError('ALREADY_EXISTS', `A note with the same name already exists: ${[...parentSegments, name].join('/')}`);
      }
    }
  } catch (err) {
    if (err instanceof VaultError) throw err;
    throw new VaultError('IO_ERROR', `Cannot read the parent folder (${fsErrorCode(err)})`);
  }

  return { rel: clean, abs };
}

/**
 * @param {string} root real vault root
 * @param {string} dir directory to check
 * @param {(rel: string, isDir: boolean) => boolean} ignore
 * @returns {Promise<string>} real path of `dir`
 */
async function assertInside(root, dir, ignore) {
  let real;
  try {
    real = await fs.realpath(dir);
  } catch (err) {
    throw new VaultError('IO_ERROR', `Cannot access the parent folder (${fsErrorCode(err)})`);
  }
  if (!isInside(root, real)) throw new VaultError('PATH_OUTSIDE_VAULT', 'Path resolves to a location outside the vault');
  const realRel = relOf(root, real);
  if (realRel !== '' && ignore && ignore(realRel, true)) throw new VaultError('IGNORED_PATH', 'That path is excluded by an ignore rule');
  return real;
}
