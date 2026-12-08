/**
 * Write tools: vault_create_note, vault_append_to_note, vault_update_frontmatter. Registered
 * only when the server runs with --allow-write.
 */

import { z } from 'zod';
import { DESCRIPTIONS } from '../descriptions.js';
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
    'vault_create_note',
    {
      title: 'Create note',
      description: DESCRIPTIONS.vault_create_note,
      inputSchema: {
        path: z.string().min(1).max(512).describe('Vault-relative path of the new note, for example "Projects/New Idea". ".md" is added when missing.'),
        content: z.string().max(1000000).default('').describe('Markdown body of the note.'),
        frontmatter: frontmatterMap.optional().describe('Frontmatter properties: strings, numbers, booleans, null, or lists of those.'),
      },
      annotations: ADDITIVE,
    },
    handler(ctx, 'vault_create_note', async (args) => {
      const done = await createNote(ctx, { path: args.path, content: args.content, frontmatter: args.frontmatter });
      return ok({ id: done.id, created: true, bytes: done.bytes });
    }),
  );

  server.registerTool(
    'vault_append_to_note',
    {
      title: 'Append to note',
      description: DESCRIPTIONS.vault_append_to_note,
      inputSchema: {
        path: shape.writeTarget,
        content: z.string().min(1).max(1000000).describe('Markdown text to append.'),
        heading: z.string().max(300).optional().describe('Append to the end of the section under this heading.'),
      },
      annotations: ADDITIVE,
    },
    handler(ctx, 'vault_append_to_note', async (args) => {
      const done = await appendToNote(ctx, { id: args.path, content: args.content, heading: args.heading });
      /** @type {Record<string, unknown>} */
      const out = { id: done.id, appended: true, bytes: done.bytes };
      if (done.section !== null) out.section = cap(done.section, 200);
      return ok(out);
    }),
  );

  server.registerTool(
    'vault_update_frontmatter',
    {
      title: 'Update frontmatter',
      description: DESCRIPTIONS.vault_update_frontmatter,
      inputSchema: {
        path: shape.writeTarget,
        set: frontmatterMap.optional().describe('Properties to set: strings, numbers, booleans, null, or lists of those.'),
        remove: z.array(z.string().min(1).max(200)).max(100).optional().describe('Property names to remove.'),
      },
      annotations: REPLACING,
    },
    handler(ctx, 'vault_update_frontmatter', async (args) => {
      const done = await updateFrontmatter(ctx, { id: args.path, set: args.set, remove: args.remove });
      /** @type {Record<string, unknown>} */
      const out = { id: done.id, updated: true, set: fitEnvelopeList(ctx, done.set, 0.25).list, removed: fitEnvelopeList(ctx, done.removed, 0.25).list };
      if (JSON.stringify(done.frontmatter).length > 3000) out.frontmatter_truncated = true;
      else out.frontmatter = done.frontmatter;
      return ok(out);
    }),
  );
}
