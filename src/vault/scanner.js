/**
 * Directory walk. Deterministic order (names ascending, files before
 * folders), no symlinks followed, bounded depth.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { VaultError, fsErrorCode } from '../errors.js';
import { mapLimit } from '../util/fsx.js';
import { realRoot } from './paths.js';

/** @typedef {{ id: string, size: number, mtimeMs: number }} FileEntry */

const MAX_DEPTH = 64;
const STAT_CONCURRENCY = 32;

/** @param {string} a @param {string} b */
function byName(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Walks the vault, or one subtree of it.
 *
 * @param {{ vaultRoot: string, maxFileSize: number, maxNotes: number }} config
 * @param {(rel: string, isDir: boolean) => boolean} ignore
 * @param {string} [subdir] vault-relative folder to scan. '' scans everything
 * @returns {Promise<{ files: FileEntry[], attachments: Set<string>,
 *                     skipped: { ignored: number, symlinks: number, tooLarge: number, overLimit: number } }>}
 *   `files` are the notes, `attachments` the vault-relative paths of all other files
 * @throws {VaultError} IO_ERROR when the starting folder cannot be read
 */
export async function scanVault(config, ignore, subdir = '') {
  const root = await realRoot(config);
  /** @type {FileEntry[]} */
  const files = [];
  /** @type {Set<string>} */
  const attachments = new Set();
  const skipped = { ignored: 0, symlinks: 0, tooLarge: 0, overLimit: 0 };
  const maxNotes = Number.isFinite(config.maxNotes) ? config.maxNotes : Infinity;
  const start = String(subdir).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');

  /**
   * @param {string} rel '' for the root
   * @param {number} depth
   * @param {boolean} top
   */
  const walk = async (rel, depth, top) => {
    const abs = rel === '' ? root : path.join(root, ...rel.split('/'));
    let entries;
    try {
      entries = await fs.readdir(abs, { withFileTypes: true });
    } catch (err) {
      if (top) throw new VaultError('IO_ERROR', `Cannot read the vault folder (${fsErrorCode(err)})`);
      skipped.ignored++;
      return;
    }
    entries.sort((a, b) => byName(a.name, b.name));

    /** @type {Array<{ rel: string, name: string }>} */
    const fileEntries = [];
    /** @type {string[]} */
    const dirs = [];
    for (const entry of entries) {
      const name = entry.name;
      // A backslash cannot be told apart from a separator once ids are POSIX paths.
      if (name.includes('\\') || name.includes('\0')) {
        skipped.ignored++;
        continue;
      }
      const childRel = rel === '' ? name : `${rel}/${name}`;
      if (entry.isSymbolicLink()) {
        if (ignore(childRel, false)) skipped.ignored++;
        else skipped.symlinks++;
        continue;
      }
      if (entry.isDirectory()) {
        if (ignore(childRel, true)) skipped.ignored++;
        else dirs.push(childRel);
        continue;
      }
      if (ignore(childRel, false)) {
        skipped.ignored++;
        continue;
      }
      fileEntries.push({ rel: childRel, name });
    }

    const stats = await mapLimit(fileEntries, STAT_CONCURRENCY, async (entry) => {
      try {
        return await fs.lstat(path.join(abs, entry.name));
      } catch {
        return null;
      }
    });
    for (let i = 0; i < fileEntries.length; i++) {
      const stat = stats[i];
      const entry = fileEntries[i];
      if (!stat) continue;
      if (stat.isSymbolicLink()) {
        skipped.symlinks++;
        continue;
      }
      if (stat.isDirectory()) {
        // The directory entry type was unknown. Treat it as a folder.
        if (ignore(entry.rel, true)) skipped.ignored++;
        else dirs.push(entry.rel);
        continue;
      }
      if (!stat.isFile()) continue;
      if (!entry.name.toLowerCase().endsWith('.md')) {
        attachments.add(entry.rel);
        continue;
      }
      if (stat.size > config.maxFileSize) {
        skipped.tooLarge++;
        continue;
      }
      if (files.length >= maxNotes) {
        skipped.overLimit++;
        continue;
      }
      files.push({ id: entry.rel, size: stat.size, mtimeMs: stat.mtimeMs });
    }

    if (depth >= MAX_DEPTH) {
      skipped.ignored += dirs.length;
      return;
    }
    dirs.sort(byName);
    for (const dir of dirs) await walk(dir, depth + 1, false);
  };

  if (start !== '' && ignore(start, true)) return { files, attachments, skipped };
  await walk(start, start === '' ? 0 : start.split('/').length, true);
  return { files, attachments, skipped };
}
