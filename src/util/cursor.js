/**
 * Opaque pagination cursors and size-budgeted list trimming.
 *
 * A cursor is base64url of `{ v, t, q, o, g }`: version, tool name, argument
 * hash, offset and index generation.
 */

import { VaultError } from '../errors.js';
import { sha256Hex } from './fsx.js';

const CURSOR_VERSION = 1;

/**
 * JSON with object keys sorted at every level and undefined values dropped.
 * @param {unknown} value
 * @returns {string}
 */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    const out = JSON.stringify(value);
    return out === undefined ? 'null' : out;
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const key of keys) {
    const v = /** @type {Record<string, unknown>} */ (value)[key];
    if (v === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
  }
  return `{${parts.join(',')}}`;
}

/**
 * Hash that binds a cursor to the arguments of the call that produced it.
 * `cursor` and `limit` are ignored, and key order does not matter.
 *
 * @param {Record<string, unknown>} [args]
 * @returns {string} 8 hex characters
 */
export function argsHash(args = {}) {
  /** @type {Record<string, unknown>} */
  const rest = {};
  for (const key of Object.keys(args ?? {})) {
    if (key === 'cursor' || key === 'limit') continue;
    rest[key] = /** @type {Record<string, unknown>} */ (args)[key];
  }
  return sha256Hex(canonicalJson(rest), 8);
}

/**
 * @param {{ t: string, q: string, o: number, g: number }} parts
 * @returns {string}
 */
export function encodeCursor({ t, q, o, g }) {
  return Buffer.from(JSON.stringify({ v: CURSOR_VERSION, t, q, o, g }), 'utf8').toString('base64url');
}

/**
 * @param {string|undefined|null} cursor
 * @param {{ t: string, q: string }} expected tool name and argument hash of the current call
 * @returns {{ o: number, g: number|null }}
 * @throws {VaultError} INVALID_CURSOR
 */
export function decodeCursor(cursor, { t, q }) {
  if (cursor === undefined || cursor === null || cursor === '') return { o: 0, g: null };
  const bad = (why) => new VaultError('INVALID_CURSOR', `Invalid cursor: ${why}. Call the tool again without a cursor.`);
  if (typeof cursor !== 'string' || cursor.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw bad('not a cursor string');
  let data;
  try {
    data = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw bad('it cannot be decoded');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.v !== CURSOR_VERSION) throw bad('unknown format');
  if (data.t !== t) throw bad('it belongs to a different tool');
  if (data.q !== q) throw bad('it belongs to a call with different arguments');
  if (!Number.isSafeInteger(data.o) || data.o < 0) throw bad('bad offset');
  const g = Number.isSafeInteger(data.g) ? data.g : null;
  return { o: data.o, g };
}

/** @param {unknown} item */
function defaultMeasure(item) {
  return JSON.stringify(item).length + 1;
}

/**
 * Takes items from `offset` until `limit` items are taken or the serialised
 * size would pass `budget`. Always returns at least one item when one exists.
 *
 * @template T
 * @param {T[]} items
 * @param {{ offset?: number, limit?: number, budget?: number, measure?: (item: T) => number }} [options]
 * @returns {{ page: T[], nextOffset: number|null }}
 */
export function paginate(items, { offset = 0, limit = Infinity, budget = Infinity, measure = defaultMeasure } = {}) {
  const page = [];
  let used = 0;
  let i = Math.max(0, offset);
  while (i < items.length && page.length < limit) {
    const size = measure(items[i]);
    if (page.length > 0 && used + size > budget) break;
    page.push(items[i]);
    used += size;
    i++;
  }
  return { page, nextOffset: i < items.length ? i : null };
}

/**
 * Keeps the longest prefix of `items` whose serialised size fits `budget`.
 *
 * @template T
 * @param {T[]} items
 * @param {number} budget
 * @param {(item: T) => number} [measure]
 * @returns {{ list: T[], truncated: boolean }}
 */
export function fitList(items, budget, measure = defaultMeasure) {
  let used = 2; // the brackets
  let n = 0;
  while (n < items.length) {
    const size = measure(items[n]);
    if (used + size > budget) break;
    used += size;
    n++;
  }
  if (n === items.length) return { list: items, truncated: false };
  return { list: items.slice(0, n), truncated: true };
}
