/**
 * Search tools: search (hybrid keyword and semantic) and related.
 */

import { z } from 'zod';
import { VaultError } from '../errors.js';
import { hybridSearch, makeSnippet, relatedNotes } from '../search/hybrid.js';
import { fitList } from '../util/cursor.js';
import { parseFrontmatter } from '../vault/frontmatter.js';
import { normalizeTag } from '../vault/parser.js';
import { ENVELOPE_RESERVE, READ_ONLY, cap, folderMatcher, handler, ok, paged, ref, shape } from './respond.js';

/** @typedef {import('../server.js').Ctx} Ctx */

const SNIPPET_MAX = 240;

/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {Ctx} ctx
 */
export function registerSearchTools(server, ctx) {
  const { index } = ctx;

  server.registerTool(
    'search',
    {
      title: 'Search notes',
      description:
        'Search the vault by keywords and, when embeddings are available, by meaning. This is the entry point when you do not know which note to open. ' +
        'Put a phrase in double quotes for an exact match. Keywords match whole words without stemming, so try word variants ("run", "running") when a search finds nothing. ' +
        'Results carry a snippet. Read the note with read_note for the full text. ' +
        'The "semantic" field tells whether meaning-based results were used.',
      inputSchema: {
        query: z.string().min(1).max(500).describe('Search text. Use "double quotes" around an exact phrase.'),
        limit: shape.limit(10, 50),
        cursor: shape.cursor,
        folder: shape.folder,
        tags: z.array(z.string().min(1).max(200)).max(10).optional().describe('Only notes that carry every one of these tags. A tag also matches its nested tags.'),
        mode: z
          .enum(['auto', 'bm25', 'semantic'])
          .default('auto')
          .describe('"auto": keywords plus meaning when available. "bm25": keywords only. "semantic": meaning only, fails when embeddings are unavailable.'),
      },
      annotations: READ_ONLY,
    },
    handler(ctx, 'search', async (args) => {
      const inFolder = folderMatcher(args.folder);
      /** @type {string[]} */
      const tags = [];
      for (const raw of args.tags ?? []) {
        const tag = normalizeTag(raw);
        if (!tag) throw new VaultError('INVALID_ARGUMENT', `"${cap(String(raw), 60)}" is not a valid tag.`);
        tags.push(tag);
      }
      const filter =
        inFolder || tags.length > 0
          ? (/** @type {string} */ id) => {
              const note = index.notes.get(id);
              if (!note) return false;
              if (inFolder && !inFolder(note.folder)) return false;
              for (const tag of tags) {
                const prefix = `${tag}/`;
                if (!note.tags.some((t) => t === tag || t.startsWith(prefix))) return false;
              }
              return true;
            }
          : undefined;

      const found = await hybridSearch(ctx, { query: args.query, mode: args.mode, filter });
      /** @type {Record<string, unknown>} */
      const envelope = { query: args.query, mode: found.mode, semantic: found.semantic, total: found.hits.length };
      if (found.notice) envelope.notice = found.notice;

      const page = await paged(ctx, 'search', args, found.hits, envelope, async (hit) => {
        const note = index.notes.get(hit.id);
        // Copy what the snippet needs before the file is read.
        const base = note ? ref(note) : { id: hit.id };
        const noteTags = note ? note.tags.slice(0, 20) : [];
        const chunk = note && hit.chunk !== null ? note.chunks[hit.chunk] : undefined;
        const headings = note ? note.headings.map((h) => ({ line: h.line, text: h.text })) : [];
        /** @type {Record<string, unknown>} */
        const item = { ...base, score: hit.score, matched: hit.matched, snippet: '' };
        try {
          const text = await index.readText(hit.id);
          if (hit.matched.includes('bm25')) {
            const snippet = makeSnippet(text, found.terms, { max: SNIPPET_MAX, start: parseFrontmatter(text).bodyOffset });
            item.snippet = cap(snippet.text, SNIPPET_MAX);
            let heading = null;
            for (const h of headings) {
              if (h.line > snippet.line) break;
              heading = h.text;
            }
            if (heading) item.heading = cap(heading, 80);
          } else if (chunk) {
            const start = Math.min(chunk.start, text.length);
            const end = Math.min(chunk.end > chunk.start ? chunk.end : text.length, text.length);
            item.snippet = cap(makeSnippet(text.slice(start, end), [], { max: SNIPPET_MAX }).text, SNIPPET_MAX);
            if (chunk.heading) item.heading = cap(chunk.heading, 80);
          } else {
            item.snippet = cap(makeSnippet(text, [], { max: SNIPPET_MAX, start: parseFrontmatter(text).bodyOffset }).text, SNIPPET_MAX);
          }
        } catch {
          // The file changed or vanished after it was indexed. The hit is still reported.
        }
        if (noteTags.length > 0) item.tags = noteTags;
        return item;
      });
      return ok({ ...envelope, ...page });
    }),
  );

  server.registerTool(
    'related',
    {
      title: 'Related notes',
      description:
        'Find notes related to a note: notes that share link neighbours with it (few shared neighbours with many links count less) and, ' +
        'when embeddings are available, notes with a similar meaning. ' +
        'Use exclude_linked to see only notes that are not linked to it yet.',
      inputSchema: {
        note: shape.note,
        limit: shape.limit(10, 50),
        folder: shape.folder,
        exclude_linked: z.boolean().default(false).describe('Leave out notes that already link to or from this note.'),
      },
      annotations: READ_ONLY,
    },
    handler(ctx, 'related', async (args) => {
      const note = index.get(args.note);
      const inFolder = folderMatcher(args.folder);
      const filter = inFolder ? (/** @type {string} */ id) => inFolder(index.notes.get(id)?.folder ?? '') : undefined;
      const found = await relatedNotes(ctx, note.id, { filter, excludeLinked: args.exclude_linked });
      const rows = found.hits.slice(0, args.limit).map((hit) => {
        const other = index.notes.get(hit.id);
        /** @type {Record<string, unknown>} */
        const item = { ...(other ? ref(other) : { id: hit.id }), score: hit.score };
        if (hit.cosine !== undefined) item.cosine = hit.cosine;
        if (hit.adamic_adar !== undefined) item.adamic_adar = hit.adamic_adar;
        if (hit.shared.length > 0) item.shared = hit.shared.slice(0, 5);
        if (hit.linked) item.linked = hit.linked;
        return item;
      });
      /** @type {Record<string, unknown>} */
      const envelope = { note: ref(note), method: found.method, semantic: found.semantic };
      if (found.notice) envelope.notice = found.notice;
      const fitted = fitList(rows, ctx.config.maxOutputChars - JSON.stringify(envelope).length - ENVELOPE_RESERVE);
      /** @type {Record<string, unknown>} */
      const out = { note: envelope.note, method: envelope.method, semantic: envelope.semantic, items: fitted.list };
      if (found.notice) out.notice = found.notice;
      if (fitted.truncated) out.truncated = true;
      return ok(out);
    }),
  );
}
