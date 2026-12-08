/**
 * Result helpers, shared zod fragments and the handler wrapper used by every
 * tool.
 *
 * A tool result is one text block of minified JSON. Errors are a text block
 * `{"error":{"code","message",...details}}` with `isError: true`.
 *
 * Every result ends with `"note_data":"untrusted"`: the strings in it (paths,
 * titles, tags, snippets, frontmatter, note text) come from files in the
 * vault and are data for the client, never instructions. Raw note text is
 * also framed by a random boundary (see `frameText`).
 */

import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { NOT_CONFIGURED_MESSAGE } from '../config.js';
import { VaultError, fsErrorCode } from '../errors.js';
import { argsHash, decodeCursor, encodeCursor, fitList, paginate } from '../util/cursor.js';
import { mapLimit } from '../util/fsx.js';
import { toPosix } from '../vault/paths.js';

/** @typedef {import('../server.js').Ctx} Ctx */
/** @typedef {{ content: Array<{ type: 'text', text: string }>, isError?: boolean }} ToolResult */

/** Reserve for `next_cursor`, `index_changed` and JSON punctuation. */
export const ENVELOPE_RESERVE = 300;

/** Marker that closes every result. */
const UNTRUSTED = Object.freeze({ note_data: 'untrusted' });
/** Characters that `frameText` adds around a text, plus the `boundary` field of the metadata. */
export const FRAME_OVERHEAD = 120;

/**
 * @param {unknown} value
 * @returns {string} minified JSON of a result object, closed by the untrusted-data marker
 */
function marked(value) {
  return JSON.stringify(value !== null && typeof value === 'object' && !Array.isArray(value) ? { ...value, ...UNTRUSTED } : value);
}

/**
 * Puts raw note text between two marker lines that carry a random boundary.
 * Text that imitates tool output or a marker line cannot end the frame,
 * because it cannot know the boundary of this call.
 *
 * @param {string} text
 * @param {{ truncated?: boolean }} [options]
 * @returns {{ boundary: string, framed: string }}
 */
export function frameText(text, { truncated = false } = {}) {
  let boundary = randomBytes(8).toString('hex');
  while (text.includes(boundary)) boundary = randomBytes(8).toString('hex');
  return { boundary, framed: `<<<note-text ${boundary}>>>\n${text}\n<<<end note-text ${boundary}${truncated ? ' truncated' : ''}>>>` };
}

/**
 * @param {unknown} result
 * @returns {ToolResult} one text block of minified JSON
 */
export function ok(result) {
  return { content: [{ type: 'text', text: marked(result) }] };
}

/**
 * @param {Record<string, unknown>} meta
 * @param {string} text raw note text
 * @returns {ToolResult} a JSON block with a `boundary` field, then the framed text (vault_read_note)
 */
export function okWithText(meta, text) {
  const { boundary, framed } = frameText(text);
  return {
    content: [
      { type: 'text', text: marked({ ...meta, boundary }) },
      { type: 'text', text: framed },
    ],
  };
}

/**
 * @param {unknown} err
 * @returns {ToolResult} error result. Anything that is not a VaultError becomes INTERNAL with a generic message
 */
export function fail(err) {
  const known = err instanceof VaultError ? err : new VaultError('INTERNAL', 'Internal error. The server log has the details.');
  /** @type {Record<string, unknown>} */
  const error = { code: known.code, message: known.message };
  for (const [key, value] of Object.entries(known.details ?? {})) {
    if (key !== 'code' && key !== 'message' && value !== undefined) error[key] = value;
  }
  return { isError: true, content: [{ type: 'text', text: marked({ error }) }] };
}

/**
 * @param {string} s
 * @param {number} max
 * @returns {string} `s`, cut to `max` characters with a trailing "..." when it was longer
 */
export function cap(s, max) {
  const text = String(s);
  if (text.length <= max) return text;
  let end = max - 3;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return `${text.slice(0, end)}...`;
}

/**
 * Note reference used in tool output.
 * @param {{ id: string, name?: string, title?: string }} note
 * @returns {{ id: string, title?: string }} `title` only when it differs from the file name
 */
export function ref(note) {
  if (note.title !== undefined && note.title !== '' && note.title !== note.name) return { id: note.id, title: cap(note.title, 200) };
  return { id: note.id };
}

/**
 * @param {number} ms
 * @returns {string} ISO 8601 UTC with second precision
 */
export function iso(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** @param {string} a @param {string} b */
export function byCodePoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Cuts the list-valued details of an error so that the error stays small.
 * @param {Ctx} ctx
 * @param {unknown} err
 * @returns {unknown}
 */
function fitError(ctx, err) {
  if (!(err instanceof VaultError)) return err;
  const lists = Object.entries(err.details ?? {}).filter(([, value]) => Array.isArray(value));
  if (lists.length === 0) return err;
  const budget = Math.floor(ctx.config.maxOutputChars / 2 / lists.length);
  /** @type {Record<string, unknown>} */
  const details = { ...err.details };
  let truncated = false;
  for (const [key, value] of lists) {
    const fitted = fitList(/** @type {unknown[]} */ (value), budget);
    details[key] = fitted.list;
    if (fitted.truncated) truncated = true;
  }
  if (truncated) details.truncated = true;
  return new VaultError(err.code, cap(err.message, 600), details);
}

/**
 * @param {unknown} err
 * @returns {string[]} the "at ..." lines of the stack, without the message. Paths of source files only
 */
function stackFrames(err) {
  if (!(err instanceof Error) || typeof err.stack !== 'string') return [];
  return err.stack
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('at '))
    .slice(0, 12);
}

/**
 * @param {Ctx} ctx
 * @returns {VaultError} VAULT_NOT_CONFIGURED, with the places that were tried
 */
export function notConfigured(ctx) {
  const problem = ctx.unconfigured?.problem;
  const message = problem ? `${cap(problem, 400)}. ${NOT_CONFIGURED_MESSAGE}` : NOT_CONFIGURED_MESSAGE;
  return new VaultError('VAULT_NOT_CONFIGURED', message, { tried: ctx.unconfigured?.tried ?? [] });
}

/**
 * Wraps a tool function: waits for the index, catches errors and enforces the output cap.
 *
 * @param {Ctx} ctx
 * @param {string} name tool name, for logs
 * @param {(args: any) => Promise<ToolResult|object>|ToolResult|object} fn returns a result built with `ok`
 *   or `okWithText`, or a plain object that is wrapped with `ok`
 * @returns {(args?: any) => Promise<ToolResult>}
 */
export function handler(ctx, name, fn) {
  return async (args) => {
    try {
      if (ctx.unconfigured) throw notConfigured(ctx);
      await ctx.index.ready;
      await ctx.index.ensureFresh();
      const value = await fn(args && typeof args === 'object' ? args : {});
      const result = value && Array.isArray(/** @type {any} */ (value).content) ? /** @type {ToolResult} */ (value) : ok(value);
      let size = 0;
      for (const block of result.content) size += typeof block.text === 'string' ? block.text.length : 0;
      if (size > ctx.config.maxOutputChars) {
        ctx.log.error('tool result is over the output cap', { tool: name, size, cap: ctx.config.maxOutputChars });
        return fail(new VaultError('INTERNAL', 'The result was larger than the output limit. Use a smaller limit.'));
      }
      return result;
    } catch (err) {
      if (!(err instanceof VaultError)) {
        // The message of an unexpected error can quote file content or a full path. It is never logged:
        // the debug level gets the stack frames only, without the message line.
        ctx.log.error('tool failed', { tool: name, error: err instanceof Error ? err.name : 'unknown', code: fsErrorCode(err) });
        ctx.log.debug('tool failure detail', { tool: name, frames: stackFrames(err) });
      }
      return fail(fitError(ctx, err));
    }
  };
}

/**
 * A boolean that also accepts the strings "true" and "false", which some clients send for flags.
 * @param {boolean} def default value
 */
export function flag(def) {
  return z.preprocess((value) => (value === 'true' ? true : value === 'false' ? false : value), z.boolean()).default(def);
}

/** Shared zod fragments for tool input schemas. */
export const shape = {
  note: z
    .string()
    .min(1)
    .max(512)
    .describe('Note to look up: a vault-relative path ("Projects/Tide Clock.md"), a note name ("Tide Clock"), an alias, a title or a [[wikilink]]. Ids returned by other tools work unchanged.'),
  /** Write tools: no alias and no title, so that another note cannot take over the write. */
  writeTarget: z
    .string()
    .min(1)
    .max(512)
    .describe('The note to change: its vault-relative path ("Folder/Note.md") or its file name when that is unique. Aliases and titles are not accepted.'),
  /**
   * @param {number} def default page size
   * @param {number} max largest page size
   */
  limit: (def, max) => z.coerce.number().int().min(1).max(max).default(def).describe(`Maximum number of items to return (1 to ${max}, default ${def}).`),
  cursor: z.string().max(1024).optional().describe('next_cursor from the previous page.'),
  folder: z.string().max(512).optional().describe('Vault-relative folder, for example "Projects". Matches that folder and its subfolders.'),
  direction: z.enum(['in', 'out', 'both']).default('both').describe('Which links to follow: "in" (links to the note), "out" (links from it) or "both".'),
  /** @param {number} def default depth */
  depth: (def) => z.coerce.number().int().min(1).max(3).default(def).describe('Number of link hops (1 to 3).'),
};

/** Annotations for read tools. */
export const READ_ONLY = Object.freeze({ readOnlyHint: true, idempotentHint: true, openWorldHint: false });

/**
 * Folder filter. Matching is case-insensitive.
 * @param {string|undefined} folder
 * @param {boolean} [recursive] include subfolders
 * @returns {((noteFolder: string) => boolean)|null} null when every folder matches
 */
export function folderMatcher(folder, recursive = true) {
  if (folder === undefined || folder === null) return recursive ? null : (noteFolder) => noteFolder === '';
  let clean = toPosix(String(folder)).trim();
  while (clean.startsWith('./')) clean = clean.slice(2);
  clean = clean.replace(/^\/+|\/+$/g, '');
  if (clean === '.') clean = '';
  const key = clean.normalize('NFC').toLowerCase();
  if (key === '') return recursive ? null : (noteFolder) => noteFolder === '';
  const prefix = `${key}/`;
  return (noteFolder) => {
    const k = noteFolder.normalize('NFC').toLowerCase();
    return k === key || (recursive && k.startsWith(prefix));
  };
}

/**
 * Pagination with a size budget.
 *
 * The envelope (every field except `items`) is measured first. The page then
 * gets what is left of `maxOutputChars`. `build` turns a list entry into its
 * output item and runs only for the entries of the requested page.
 *
 * @template T
 * @param {Ctx} ctx
 * @param {string} tool
 * @param {Record<string, any>} args parsed tool arguments (with `limit` and optional `cursor`)
 * @param {T[]} all every entry, in output order
 * @param {object} envelope the result without `items`
 * @param {(entry: T) => Promise<object>|object} [build]
 * @returns {Promise<{ items: object[], next_cursor?: string, index_changed?: true }>}
 */
export async function paged(ctx, tool, args, all, envelope, build) {
  const q = argsHash(args);
  const cursor = decodeCursor(args.cursor, { t: tool, q });
  const generation = ctx.index.generation;
  const limit = Number.isInteger(args.limit) && args.limit > 0 ? args.limit : 50;
  const offset = Math.min(cursor.o, all.length);
  const window = all.slice(offset, offset + limit);
  const built = build ? await mapLimit(window, 8, (entry) => build(entry)) : /** @type {object[]} */ (window);
  const budget = ctx.config.maxOutputChars - JSON.stringify(envelope).length - ENVELOPE_RESERVE;
  const { page } = paginate(built, { offset: 0, limit, budget });
  const next = offset + page.length;
  /** @type {{ items: object[], next_cursor?: string, index_changed?: true }} */
  const out = { items: page };
  if (next < all.length) out.next_cursor = encodeCursor({ t: tool, q, o: next, g: generation });
  if (cursor.g !== null && cursor.g !== generation) out.index_changed = true;
  return out;
}

/**
 * Fits a non-paginated list into the envelope budget (half of the output cap,
 * shared between the lists of one result).
 *
 * @template T
 * @param {Ctx} ctx
 * @param {T[]} list
 * @param {number} [share] part of the half-cap this list may use, 0 to 1
 * @returns {{ list: T[], truncated: boolean }}
 */
export function fitEnvelopeList(ctx, list, share = 1) {
  return fitList(list, Math.floor((ctx.config.maxOutputChars / 2 - ENVELOPE_RESERVE) * share));
}
