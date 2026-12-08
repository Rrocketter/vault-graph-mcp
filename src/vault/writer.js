/**
 * Write operations: create a note, append to a note, update frontmatter.
 *
 * All of them are off unless the server was started with --allow-write.
 * Writes are atomic (temp file, fsync, rename or link) and never delete or
 * rename a note. A replace checks that the file did not change since it was
 * read.
 */

import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import { VaultError, fsErrorCode } from '../errors.js';
import { atomicWrite } from '../util/fsx.js';
import { editFrontmatter, parseFrontmatter } from './frontmatter.js';
import { findSection, listHeadings } from './parser.js';
import { noteKey, resolveForCreate, resolveInVault } from './paths.js';

/** @typedef {import('../server.js').Ctx} Ctx */

/** @param {Ctx} ctx */
function assertWritable(ctx) {
  if (!ctx || !ctx.config || ctx.config.allowWrite !== true) {
    throw new VaultError('WRITE_DISABLED', 'Write tools are disabled. Start the server with --allow-write to enable them.');
  }
}

/** @param {string} text */
function detectEol(text) {
  const i = text.indexOf('\n');
  return i > 0 && text[i - 1] === '\r' ? '\r\n' : '\n';
}

/**
 * @param {string} content
 * @param {string} eol
 * @returns {string} `content` with every line ending turned into `eol`
 */
function withEol(content, eol) {
  return content.replace(/\r\n|\r|\n/g, eol);
}

/**
 * @param {Ctx} ctx
 * @param {string} text
 * @param {string} id
 */
function assertSize(ctx, text, id) {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > ctx.config.maxFileSize) {
    throw new VaultError('FILE_TOO_LARGE', `${id} would be ${bytes} bytes, over the configured limit of ${ctx.config.maxFileSize} bytes`);
  }
  return bytes;
}

/**
 * Read, change, write back. The write is refused when the file changed in
 * between. One retry, then CONFLICT.
 *
 * @template T
 * @param {Ctx} ctx
 * @param {string} id
 * @param {(text: string) => { text: string, extra: T }} change receives the text without BOM
 * @returns {Promise<{ bytes: number, extra: T, changed: boolean }>}
 */
async function replaceNote(ctx, id, change) {
  for (let attempt = 0; ; attempt++) {
    const abs = await resolveInVault(ctx.config, id, ctx.index.ignore);
    let handle;
    let raw;
    let before;
    try {
      const link = await fs.lstat(abs);
      if (link.isSymbolicLink() || !link.isFile()) throw new VaultError('INVALID_PATH', 'Write target is not a regular file');
      handle = await fs.open(abs, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      before = await handle.stat();
      if (!before.isFile()) throw new VaultError('INVALID_PATH', 'Write target is not a regular file');
      if (before.size > ctx.config.maxFileSize) throw new VaultError('FILE_TOO_LARGE', `${id} is larger than the configured limit`);
      raw = (await handle.readFile()).toString('utf8');
    } catch (err) {
      if (err instanceof VaultError) throw err;
      const code = fsErrorCode(err);
      if (code === 'ENOENT') throw new VaultError('NOTE_NOT_FOUND', `Note not found: ${id}`);
      throw new VaultError('IO_ERROR', `Cannot read ${id} (${code})`);
    } finally {
      await handle?.close().catch(() => {});
    }

    const bom = raw.charCodeAt(0) === 0xfeff ? '\ufeff' : '';
    const result = change(bom ? raw.slice(1) : raw);
    const next = bom + result.text;
    if (next === raw) return { bytes: before.size, extra: result.extra, changed: false };
    const bytes = assertSize(ctx, next, id);

    const seen = before;
    try {
      await atomicWrite(abs, next, {
        mode: seen.mode & 0o777,
        beforeCommit: async () => {
          let now;
          try {
            now = await fs.lstat(abs);
          } catch {
            throw new VaultError('CONFLICT', `${id} was removed while it was being edited. Nothing was written.`);
          }
          if (!now.isFile() || now.mtimeMs !== seen.mtimeMs || now.size !== seen.size) {
            throw new VaultError('CONFLICT', `${id} changed on disk while it was being edited. Nothing was written. Read it again and retry.`);
          }
        },
      });
    } catch (err) {
      if (err instanceof VaultError && err.code === 'CONFLICT' && attempt === 0) continue;
      throw err;
    }
    return { bytes, extra: result.extra, changed: true };
  }
}

/**
 * Creates a new note. Fails when a note exists at that path, in any letter case.
 *
 * @param {Ctx} ctx
 * @param {{ path: string, content?: string, frontmatter?: Record<string, unknown> }} input
 * @returns {Promise<{ id: string, bytes: number }>}
 * @throws {VaultError} WRITE_DISABLED, INVALID_PATH, IGNORED_PATH, PATH_OUTSIDE_VAULT, ALREADY_EXISTS, FILE_TOO_LARGE, INVALID_ARGUMENT
 */
export async function createNote(ctx, { path: wanted, content = '', frontmatter }) {
  assertWritable(ctx);
  if (typeof wanted !== 'string') throw new VaultError('INVALID_PATH', 'Path must be a string');
  let text = typeof content === 'string' ? content : '';
  const hasFrontmatter = frontmatter !== undefined && frontmatter !== null && Object.keys(frontmatter).length > 0;
  if (hasFrontmatter) {
    if (/^\ufeff?---[ \t]*(?:\r?\n|$)/.test(text)) {
      throw new VaultError('INVALID_ARGUMENT', 'Pass frontmatter either in "frontmatter" or at the top of "content", not both.');
    }
    text = editFrontmatter(text, { set: frontmatter });
  }
  const bytes = assertSize(ctx, text, wanted.slice(0, 200));

  // Cheap checks first, so that a refused call creates no folders.
  const key = noteKey(wanted.trim().toLowerCase().endsWith('.md') ? wanted.trim() : `${wanted.trim()}.md`);
  for (const id of ctx.index.notes.keys()) {
    if (noteKey(id) === key) throw new VaultError('ALREADY_EXISTS', `A note already exists at ${id}`);
  }

  const target = await resolveForCreate(ctx.config, wanted, ctx.index.ignore);
  await atomicWrite(target.abs, text, { exclusive: true });
  await ctx.index.refresh([target.rel]);
  return { id: target.rel, bytes };
}

/**
 * Appends text to the end of a note, or to the end of one section.
 *
 * @param {Ctx} ctx
 * @param {{ id: string, content: string, heading?: string }} input `id`: note path or unique file name. Aliases and titles are refused
 * @returns {Promise<{ id: string, bytes: number, section: string|null }>}
 * @throws {VaultError} WRITE_DISABLED, NOTE_NOT_FOUND, HEADING_NOT_FOUND, FILE_TOO_LARGE, CONFLICT
 */
export async function appendToNote(ctx, { id: reference, content, heading }) {
  assertWritable(ctx);
  if (typeof content !== 'string' || content === '') throw new VaultError('INVALID_ARGUMENT', 'Content to append is empty');
  const id = ctx.index.get(reference, { strict: true }).id;
  const wantSection = typeof heading === 'string' && heading.trim() !== '';

  const done = await replaceNote(ctx, id, (text) => {
    const eol = detectEol(text);
    const addition = withEol(content, eol);
    const tail = addition.endsWith(eol) ? '' : eol;
    if (!wantSection) {
      const lead = text === '' || text.endsWith('\n') ? '' : eol;
      return { text: text + lead + addition + tail, extra: /** @type {string|null} */ (null) };
    }
    const section = findSection(text, /** @type {string} */ (heading));
    if (!section) {
      throw new VaultError('HEADING_NOT_FOUND', `No heading "${String(heading).trim().slice(0, 100)}" in ${id}. Headings are not created by this tool.`, {
        headings: listHeadings(text)
          .slice(0, 30)
          .map((h) => `${'#'.repeat(h.level)} ${h.text}`.slice(0, 80)),
      });
    }
    // Insert after the last non-blank line of the section. Its trailing blank lines stay after the new text.
    const body = text.slice(section.start, section.end);
    let keep = body.length;
    while (keep > 0 && /\s/.test(body[keep - 1])) keep--;
    const trimmed = body.slice(0, keep);
    const core = text.slice(0, section.start) + trimmed;
    let rest = body.slice(trimmed.length);
    // The line ending that closed the last line is replaced by the one written before the new text.
    if (rest.startsWith('\r\n')) rest = rest.slice(2);
    else if (rest.startsWith('\n')) rest = rest.slice(1);
    return { text: core + eol + addition + tail + rest + text.slice(section.end), extra: section.heading.text };
  });

  if (done.changed) await ctx.index.refresh([id]);
  return { id, bytes: done.bytes, section: done.extra };
}

/**
 * Sets or removes top-level frontmatter keys.
 *
 * @param {Ctx} ctx
 * @param {{ id: string, set?: Record<string, unknown>, remove?: string[] }} input `id`: note path or unique file name. Aliases and titles are refused
 * @returns {Promise<{ id: string, bytes: number, frontmatter: Record<string, unknown>, set: string[], removed: string[] }>}
 * @throws {VaultError} WRITE_DISABLED, NOTE_NOT_FOUND, INVALID_ARGUMENT, FRONTMATTER_UNSUPPORTED, FILE_TOO_LARGE, CONFLICT
 */
export async function updateFrontmatter(ctx, { id: reference, set = {}, remove = [] }) {
  assertWritable(ctx);
  const setKeys = Object.keys(set ?? {});
  const removeKeys = [...new Set(remove ?? [])];
  if (setKeys.length === 0 && removeKeys.length === 0) {
    throw new VaultError('INVALID_ARGUMENT', 'Give at least one key in "set" or "remove".');
  }
  const both = setKeys.filter((key) => removeKeys.includes(key));
  if (both.length > 0) throw new VaultError('INVALID_ARGUMENT', `A key cannot be in both "set" and "remove": ${both.slice(0, 5).join(', ')}`);
  const id = ctx.index.get(reference, { strict: true }).id;

  const done = await replaceNote(ctx, id, (text) => {
    const before = parseFrontmatter(text);
    const next = editFrontmatter(text, { set, remove: removeKeys });
    return {
      text: next,
      extra: { frontmatter: parseFrontmatter(next).data, removed: removeKeys.filter((key) => Object.hasOwn(before.data, key)) },
    };
  });

  if (done.changed) await ctx.index.refresh([id]);
  return { id, bytes: done.bytes, frontmatter: done.extra.frontmatter, set: setKeys, removed: done.extra.removed };
}
