/**
 * fs.watch wrapper: collects changed paths, drops ignored ones and reports
 * them in debounced batches.
 */

import fs from 'node:fs';
import { toPosix } from './paths.js';

/**
 * @param {{ vaultRoot: string }} config
 * @param {(rel: string, isDir: boolean) => boolean} ignore
 * @param {(rels: string[]) => void} onPaths receives vault-relative POSIX paths. '' means "rescan everything"
 * @param {{ debounceMs?: number, maxWaitMs?: number, onError?: (err: unknown) => void }} [options]
 * @returns {{ readonly active: boolean, close(): void }} never throws. `active` is false when fs.watch failed
 */
export function startWatcher(config, ignore, onPaths, { debounceMs = 300, maxWaitMs = 2000, onError } = {}) {
  /** @type {Set<string>} */
  let pending = new Set();
  /** @type {NodeJS.Timeout|null} */
  let timer = null;
  let firstAt = 0;
  let active = false;
  /** @type {fs.FSWatcher|null} */
  let watcher = null;

  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    firstAt = 0;
    if (pending.size === 0) return;
    const rels = [...pending].sort();
    pending = new Set();
    try {
      onPaths(rels);
    } catch {
      // The receiver handles its own errors.
    }
  };

  const schedule = () => {
    const now = Date.now();
    if (firstAt === 0) firstAt = now;
    if (timer) clearTimeout(timer);
    const wait = Math.max(0, Math.min(debounceMs, firstAt + maxWaitMs - now));
    timer = setTimeout(flush, wait);
    timer.unref?.();
  };

  const close = () => {
    active = false;
    if (timer) clearTimeout(timer);
    timer = null;
    pending = new Set();
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // Already closed.
      }
      watcher = null;
    }
  };

  /** @param {unknown} err */
  const fail = (err) => {
    const wasActive = active;
    close();
    if (wasActive || err) {
      try {
        onError?.(err);
      } catch {
        // Ignore.
      }
    }
  };

  try {
    watcher = fs.watch(config.vaultRoot, { recursive: true, persistent: false }, (_event, filename) => {
      if (!active) return;
      if (filename === null || filename === undefined) {
        pending.add('');
        schedule();
        return;
      }
      const rel = toPosix(String(filename)).replace(/^\/+|\/+$/g, '');
      if (rel === '' || ignore(rel, false) || ignore(rel, true)) return;
      pending.add(rel);
      schedule();
    });
    watcher.on('error', fail);
    active = true;
  } catch (err) {
    fail(err);
  }

  return {
    get active() {
      return active;
    },
    close,
  };
}
