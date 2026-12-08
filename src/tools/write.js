/**
 * Write tools: create_note, append_to_note, update_frontmatter. Registered
 * only when the server runs with --allow-write.
 */

import { z } from 'zod';
import { appendToNote, createNote, updateFrontmatter } from '../vault/writer.js';
import { cap, fitEnvelopeList, handler, ok, shape } from './respond.js';

/** @typedef {import('../server.js').Ctx} Ctx */

const ADDITIVE = Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
const REPLACING = Object.freeze({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });

const scalar = z.union([z.string().max(10000), z.number(), z.boolean()]);
const frontmatterValue = z.union([scalar, z.null(), z.array(scalar).max(200)]);
// zod drops a "__proto__" key without a word. A dropped key is a silent partial write, so it is refused.
const frontmatterMap = z.preprocess((value, ctx) => {
  if (value !== null && typeof value === 'object' && Object.hasOwn(value, '__proto__')) {
    ctx.issues.push({ code: 'custom', message: '"__proto__" is not allowed as a property name', input: value });
    return z.NEVER;
  }
  return value;
}, z.record(z.string().min(1).max(200), frontmatterValue));

/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {Ctx} ctx
 */
export function registerWriteTools(server, ctx) {
  server.registerTool(
    'create_note',
    {
      title: 'Create note',
      description:
        'Create a new Markdown note. Fails when a note already exists at that path. Missing folders are created. ' +
        'Existing notes are never overwritten by this tool.',
      inputSchema: {
        path: z.string().min(1).max(512).describe('Vault-relative path of the new note, for example "Projects/New Idea". ".md" is added when missing.'),
        content: z.string().max(1000000).default('').describe('Markdown body of the note.'),
        frontmatter: frontmatterMap.optional().describe('Frontmatter properties: strings, numbers, booleans, null, or lists of those.'),
      },
      annotations: ADDITIVE,
    },
    handler(ctx, 'create_note', async (args) => {
      const done = await createNote(ctx, { path: args.path, content: args.content, frontmatter: args.frontmatter });
      return ok({ id: done.id, created: true, bytes: done.bytes });
    }),
  );

  server.registerTool(
    'append_to_note',
    {
      title: 'Append to note',
      description:
        'Append text to the end of a note, or to the end of one section when "heading" is given. Existing text is never changed. ' +
        'The heading must exist. It is not created. Notes that are read-only or not valid UTF-8 are refused.',
      inputSchema: {
        note: shape.writeTarget,
        content: z.string().min(1).max(1000000).describe('Markdown text to append.'),
        heading: z.string().max(300).optional().describe('Append to the end of the section under this heading.'),
      },
      annotations: ADDITIVE,
    },
    handler(ctx, 'append_to_note', async (args) => {
      const done = await appendToNote(ctx, { id: args.note, content: args.content, heading: args.heading });
      /** @type {Record<string, unknown>} */
      const out = { id: done.id, appended: true, bytes: done.bytes };
      if (done.section !== null) out.section = cap(done.section, 200);
      return ok(out);
    }),
  );

  server.registerTool(
    'update_frontmatter',
    {
      title: 'Update frontmatter',
      description:
        'Set or remove top-level frontmatter properties of a note. Other properties and the note body keep their exact text. ' +
        'Fails without writing when the frontmatter uses YAML this server cannot edit safely. An existing key must be named with the spelling it has in the note.',
      inputSchema: {
        note: shape.writeTarget,
        set: frontmatterMap.optional().describe('Properties to set: strings, numbers, booleans, null, or lists of those.'),
        remove: z.array(z.string().min(1).max(200)).max(100).optional().describe('Property names to remove.'),
      },
      annotations: REPLACING,
    },
    handler(ctx, 'update_frontmatter', async (args) => {
      const done = await updateFrontmatter(ctx, { id: args.note, set: args.set, remove: args.remove });
      /** @type {Record<string, unknown>} */
      const out = { id: done.id, updated: true, set: fitEnvelopeList(ctx, done.set, 0.25).list, removed: fitEnvelopeList(ctx, done.removed, 0.25).list };
      if (JSON.stringify(done.frontmatter).length > 3000) out.frontmatter_truncated = true;
      else out.frontmatter = done.frontmatter;
      return ok(out);
    }),
  );
}
