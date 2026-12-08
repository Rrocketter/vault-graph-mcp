/**
 * File system helpers: hashing, bounded concurrency and atomic writes.
 */

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { VaultError, fsErrorCode } from '../errors.js';

/**
 * @param {string|Uint8Array} data
 * @param {number} [length] number of hex characters to keep
 * @returns {string}
 */
export function sha256Hex(data, length = 64) {
  return createHash('sha256').update(data).digest('hex').slice(0, length);
}

/**
 * Runs `fn` over `items` with at most `limit` calls in flight. Results keep
 * the input order. The first rejection rejects the whole call.
 *
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>|R} fn
 * @returns {Promise<R[]>}
 */
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = [];
  const width = Math.max(1, Math.min(limit, items.length));
  for (let w = 0; w < width; w++) {
    workers.push(
      (async () => {
        for (;;) {
          const i = next++;
          if (i >= items.length) return;
          results[i] = await fn(items[i], i);
        }
      })(),
    );
  }
  await Promise.all(workers);
  return results;
}

/**
 * Temp file name next to the target. The leading dot keeps it out of the
 * index and the watcher.
 * @param {string} absPath
 */
function tempPathFor(absPath) {
  let base = path.basename(absPath);
  // Keep the temp name under the usual 255 byte limit for long note names.
  while (Buffer.byteLength(base) > 180) base = base.slice(0, Math.max(1, Math.floor(base.length * 0.8)));
  const suffix = `.vgm-${process.pid}-${randomBytes(6).toString('hex')}.tmp`;
  return path.join(path.dirname(absPath), `.${base}${suffix}`);
}

/** @param {string} p */
async function removeQuietly(p) {
  try {
    await fs.unlink(p);
  } catch {
    // Already gone.
  }
}

/**
 * Writes `data` to a temp file in the target directory, syncs it, then moves
 * it into place.
 *
 * - Default: `rename` over the target (atomic replace).
 * - `exclusive`: create-only. Uses `link`, which fails when the target
 *   exists, and falls back to an exclusive open where hard links are not
 *   supported.
 * - `beforeCommit` runs after the temp file is written and synced and before
 *   the rename or link. When it throws, the temp file is removed and the
 *   error is rethrown unchanged.
 *
 * @param {string} absPath
 * @param {string|Uint8Array} data
 * @param {{ mode?: number, exclusive?: boolean, beforeCommit?: () => Promise<void>|void }} [options]
 * @returns {Promise<void>}
 * @throws {VaultError} ALREADY_EXISTS or IO_ERROR
 */
export async function atomicWrite(absPath, data, { mode, exclusive = false, beforeCommit } = {}) {
  const temp = tempPathFor(absPath);
  let created = false;
  /** @type {{ error: unknown }|null} */
  let hookFailure = null;
  try {
    const handle = await fs.open(temp, 'wx', mode === undefined ? 0o666 : mode);
    created = true;
    try {
      if (mode !== undefined) {
        try {
          await handle.chmod(mode);
        } catch {
          // Not supported on every file system. The open mode still applies.
        }
      }
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }

    if (beforeCommit) {
      try {
        await beforeCommit();
      } catch (err) {
        hookFailure = { error: err };
        throw err;
      }
    }

    if (!exclusive) {
      await fs.rename(temp, absPath);
      created = false;
      return;
    }

    try {
      await fs.link(temp, absPath);
    } catch (err) {
      const code = fsErrorCode(err);
      if (code === 'EEXIST') throw new VaultError('ALREADY_EXISTS', 'A file already exists at that path');
      if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV'].includes(code)) throw err;
      // No hard links here: exclusive open, then write directly.
      let direct;
      try {
        direct = await fs.open(absPath, 'wx', mode === undefined ? 0o666 : mode);
      } catch (openErr) {
        if (fsErrorCode(openErr) === 'EEXIST') throw new VaultError('ALREADY_EXISTS', 'A file already exists at that path');
        throw openErr;
      }
      try {
        await direct.writeFile(data);
        await direct.sync();
      } finally {
        await direct.close();
      }
    }
  } catch (err) {
    if (err instanceof VaultError) throw err;
    if (hookFailure && hookFailure.error === err) throw err;
    throw new VaultError('IO_ERROR', `Write failed (${fsErrorCode(err)})`);
  } finally {
    if (created) await removeQuietly(temp);
  }
}
