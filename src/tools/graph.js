/**
 * Graph tools: vault_links, vault_neighbors, vault_subgraph, vault_find_path
 * and vault_graph_report.
 */

import { z } from 'zod';
import { DESCRIPTIONS } from '../descriptions.js';
import { VaultError } from '../errors.js';
import { bfs, hubs, orphans, shortestPath } from '../graph/algorithms.js';
import { paginate } from '../util/cursor.js';
import { noteKey } from '../vault/paths.js';
import { ENVELOPE_RESERVE, READ_ONLY, byCodePoint, cap, fitEnvelopeList, folderMatcher, handler, ok, paged, ref, shape } from './respond.js';

/** @typedef {import('../server.js').Ctx} Ctx */

/**
 * Text of specific lines of a file.
 * @param {string} text
 * @param {number[]} lines 1-based line numbers, ascending
 * @returns {Array<{ line: number, text: string }>}
 */
function pickLines(text, lines) {
  const out = [];
  let line = 1;
  let pos = 0;
  for (const wanted of lines) {
    while (line < wanted) {
      const nl = text.indexOf('\n', pos);
      if (nl === -1) return out;
      pos = nl + 1;
      line++;
    }
    let end = text.indexOf('\n', pos);
    if (end === -1) end = text.length;
    const content = text.slice(pos, Math.min(end, pos + 2000)).replace(/\s+/g, ' ').trim();
    if (content !== '') out.push({ line: wanted, text: cap(content, 200) });
  }
  return out;
}

/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {Ctx} ctx
 */
export function registerGraphTools(server, ctx) {
  const { index } = ctx;

  /**
   * Notes that link to `note`, most links first.
   * @param {import('../vault/index.js').NoteRecord} note
   * @param {boolean} withContext
   */
  function backlinkRows(note, withContext) {
    const id = note.id;
    const rows = [];
    for (const [source, edge] of index.graph.inEdges(id)) {
      const from = index.notes.get(source);
      if (!from) continue;
      /** @type {number[]} */
      const lines = [];
      if (withContext) {
        for (const link of from.links) {
          if (link.to !== id || link.status !== 'note' || lines.includes(link.line)) continue;
          lines.push(link.line);
          if (lines.length === 2) break;
        }
        lines.sort((a, b) => a - b);
      }
      rows.push({ ref: ref(from), count: edge.count, embed: edge.embed, lines });
    }
    rows.sort((a, b) => b.count - a.count || byCodePoint(a.ref.id, b.ref.id));
    return rows;
  }

  /** @param {ReturnType<typeof backlinkRows>[number]} row */
  async function backlinkItem(row) {
    /** @type {Record<string, unknown>} */
    const item = { ...row.ref, count: row.count };
    if (row.embed) item.embed = true;
    if (row.lines.length > 0) {
      try {
        const context = pickLines(await index.readText(row.ref.id), row.lines);
        if (context.length > 0) item.context = context;
      } catch {
        // The source changed on disk. The item is still valid without context.
      }
    }
    return item;
  }

  /**
   * Notes that `note` links to, in the order the links appear.
   * @param {import('../vault/index.js').NoteRecord} note
   */
  function outlinkRows(note) {
    const rows = [];
    for (const [target, edge] of index.graph.outEdges(note.id)) {
      const to = index.notes.get(target);
      if (!to) continue;
      /** @type {Record<string, unknown>} */
      const item = { ...ref(to), count: edge.count };
      if (edge.embed) item.embed = true;
      item.line = edge.line;
      rows.push(item);
    }
    rows.sort((a, b) => /** @type {number} */ (a.line) - /** @type {number} */ (b.line) || byCodePoint(String(a.id), String(b.id)));
    return rows;
  }

  /**
   * Link targets of `note` that match no note.
   * @param {import('../vault/index.js').NoteRecord} note
   * @param {number} [share] part of the half-cap the list may use
   * @returns {{ list: Array<{ target: string, count: number }>, truncated: boolean }|null}
   */
  function unresolvedOf(note, share = 1) {
    /** @type {Map<string, { target: string, count: number }>} */
    const missing = new Map();
    for (const link of note.links) {
      if (link.status !== 'unresolved') continue;
      const key = noteKey(link.target.trim());
      const entry = missing.get(key);
      if (entry) entry.count++;
      else missing.set(key, { target: cap(link.target.trim(), 200), count: 1 });
    }
    if (missing.size === 0) return null;
    const fitted = fitEnvelopeList(ctx, [...missing.values()].slice(0, 50), share);
    return { list: fitted.list, truncated: fitted.truncated || missing.size > 50 };
  }

  server.registerTool(
    'vault_links',
    {
      title: 'Backlinks and outgoing links',
      description: DESCRIPTIONS.vault_links,
      inputSchema: {
        note: shape.note,
        direction: z.enum(['in', 'out', 'both']).default('both').describe('"in": backlinks only. "out": outgoing links only. "both": the first page of each.'),
        context: z.boolean().default(true).describe('Include up to 2 linking lines per backlink.'),
        limit: z.number().int().min(1).max(100).default(20).describe('Maximum number of items per direction (1 to 100, default 20).'),
        cursor: z.string().max(1024).optional().describe('next_cursor from the previous page. Only with direction "in" or "out".'),
      },
      annotations: READ_ONLY,
    },
    handler(ctx, 'vault_links', async (args) => {
      if (args.direction === 'both' && args.cursor) {
        throw new VaultError(
          'INVALID_ARGUMENT',
          'A cursor works with direction "in" or "out" only. To see more items, repeat the call with direction "in" or "out" and without a cursor.',
        );
      }
      const note = index.get(args.note);
      const wantIn = args.direction !== 'out';
      const wantOut = args.direction !== 'in';
      const backRows = wantIn ? backlinkRows(note, args.context) : [];
      const outRows = wantOut ? outlinkRows(note) : [];

      if (args.direction === 'both') {
        const base = { note: ref(note) };
        const budget = Math.floor((ctx.config.maxOutputChars - JSON.stringify(base).length - ENVELOPE_RESERVE) / 2);
        const backItems = await Promise.all(backRows.slice(0, args.limit).map((row) => backlinkItem(row)));
        const backPage = paginate(backItems, { budget }).page;
        const outPage = paginate(outRows.slice(0, args.limit), { budget }).page;
        /** @type {Record<string, unknown>} */
        const backlinks = { total: backRows.length, items: backPage };
        if (backRows.length > backPage.length) backlinks.truncated = true;
        /** @type {Record<string, unknown>} */
        const outlinks = { total: outRows.length, items: outPage };
        if (outRows.length > outPage.length) outlinks.truncated = true;
        const missing = unresolvedOf(note, 0.2);
        if (missing) {
          outlinks.unresolved = missing.list;
          if (missing.truncated) outlinks.truncated = true;
        }
        return ok({ ...base, backlinks, outlinks });
      }

      if (wantIn) {
        const envelope = { note: ref(note), backlinks: { total: backRows.length } };
        const page = await paged(ctx, 'vault_links', args, backRows, envelope, backlinkItem);
        const { items, ...rest } = page;
        return ok({ note: envelope.note, backlinks: { total: backRows.length, items }, ...rest });
      }

      /** @type {Record<string, unknown>} */
      const outlinks = { total: outRows.length };
      if (!args.cursor) {
        const missing = unresolvedOf(note);
        if (missing) {
          outlinks.unresolved = missing.list;
          if (missing.truncated) outlinks.truncated = true;
        }
      }
      const envelope = { note: ref(note), outlinks };
      const page = await paged(ctx, 'vault_links', args, outRows, envelope);
      const { items, ...rest } = page;
      return ok({ note: envelope.note, outlinks: { ...outlinks, items }, ...rest });
    }),
  );

  server.registerTool(
    'vault_neighbors',
    {
      title: 'Neighbors',
      description: DESCRIPTIONS.vault_neighbors,
      inputSchema: {
        note: shape.note,
        depth: shape.depth(2),
        direction: shape.direction,
        limit: shape.limit(25, 200),
        cursor: shape.cursor,
      },
      annotations: READ_ONLY,
    },
    handler(ctx, 'vault_neighbors', async (args) => {
      const note = index.get(args.note);
      const found = bfs(index.graph, note.id, { depth: args.depth, direction: args.direction }).slice(1);
      const rows = found.map((node) => ({ id: node.id, distance: node.distance, degree: index.graph.degree(node.id).total }));
      rows.sort((a, b) => a.distance - b.distance || b.degree - a.degree || byCodePoint(a.id, b.id));
      const items = rows.map((row) => {
        const other = index.notes.get(row.id);
        return { ...(other ? ref(other) : { id: row.id }), distance: row.distance };
      });
      const envelope = { note: ref(note), depth: args.depth, direction: args.direction, total: items.length };
      const page = await paged(ctx, 'vault_neighbors', args, items, envelope);
      return ok({ ...envelope, ...page });
    }),
  );

  server.registerTool(
    'vault_subgraph',
    {
      title: 'Subgraph',
      description: DESCRIPTIONS.vault_subgraph,
      inputSchema: {
        note: shape.note,
        depth: shape.depth(1),
        direction: shape.direction,
        max_nodes: z.number().int().min(1).max(300).default(50).describe('Largest number of nodes to return (1 to 300).'),
      },
      annotations: READ_ONLY,
    },
    handler(ctx, 'vault_subgraph', async (args) => {
      const root = index.get(args.note);
      const graph = index.graph;
      const found = bfs(graph, root.id, { depth: args.depth, direction: args.direction });
      const nodes = found.slice(0, args.max_nodes).map((node) => {
        const note = index.notes.get(node.id);
        return { ...(note ? ref(note) : { id: node.id }), d: node.distance };
      });
      const envelope = { root: root.id, depth: args.depth, direction: args.direction, total_nodes: found.length, truncated: true };
      const budget = ctx.config.maxOutputChars - JSON.stringify(envelope).length - ENVELOPE_RESERVE;
      /**
       * Adjacency map of the first `n` nodes: source id to target ids, restricted to those nodes.
       * @param {number} n
       */
      const build = (n) => {
        const part = nodes.slice(0, n);
        const inside = new Set(part.map((node) => node.id));
        /** @type {Record<string, string[]>} */
        const links = {};
        for (const node of part) {
          const targets = [];
          for (const target of graph.outEdges(node.id).keys()) if (inside.has(target) && target !== node.id) targets.push(target);
          if (targets.length > 0) links[node.id] = targets.sort(byCodePoint);
        }
        return { part, links, size: JSON.stringify(part).length + JSON.stringify(links).length };
      };
      // Largest prefix of nodes that fits, found by bisection (the size grows with the prefix).
      let low = 1;
      let high = nodes.length;
      let best = build(Math.min(1, nodes.length));
      while (low <= high) {
        const mid = (low + high) >> 1;
        const candidate = build(mid);
        if (candidate.size <= budget) {
          best = candidate;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
      return ok({
        root: root.id,
        depth: args.depth,
        direction: args.direction,
        nodes: best.part,
        links: best.links,
        total_nodes: found.length,
        truncated: best.part.length < found.length,
      });
    }),
  );

  server.registerTool(
    'vault_find_path',
    {
      title: 'Path between two notes',
      description: DESCRIPTIONS.vault_find_path,
      inputSchema: {
        from: shape.note,
        to: shape.note,
        directed: z.boolean().default(false).describe('Follow links only in their own direction.'),
        max_hops: z.number().int().min(1).max(20).default(10).describe('Longest path to look for, in hops (1 to 20).'),
      },
      annotations: READ_ONLY,
    },
    handler(ctx, 'vault_find_path', async (args) => {
      const from = index.get(args.from);
      const to = index.get(args.to);
      const graph = index.graph;
      const result = shortestPath(graph, from.id, to.id, { directed: args.directed, maxDepth: args.max_hops });
      if (!result.path) return ok({ found: false, from: ref(from), to: ref(to), reason: result.reason });
      const ids = result.path;
      const refs = ids.map((id) => {
        const note = index.notes.get(id);
        return note ? ref(note) : { id };
      });
      const steps = [];
      for (let i = 0; i < ids.length - 1; i++) {
        const forward = graph.outEdges(ids[i]).has(ids[i + 1]);
        const backward = graph.outEdges(ids[i + 1]).has(ids[i]);
        steps.push(forward && backward ? '<->' : forward ? '->' : '<-');
      }
      const fitted = fitEnvelopeList(ctx, refs, 0.8);
      /** @type {Record<string, unknown>} */
      const out = { found: true, length: ids.length - 1, path: fitted.list, steps: steps.slice(0, Math.max(0, fitted.list.length - 1)) };
      if (fitted.truncated) out.truncated = true;
      return ok(out);
    }),
  );

  server.registerTool(
    'vault_graph_report',
    {
      title: 'Graph report',
      description: DESCRIPTIONS.vault_graph_report,
      inputSchema: {
        kind: z.enum(['hubs', 'orphans', 'no_backlinks', 'no_outlinks', 'unresolved_links']).describe('Which report to produce.'),
        rank_by: z.enum(['total', 'in', 'out']).default('total').describe('Hubs only: rank by all links, incoming links or outgoing links.'),
        folder: z
          .string()
          .max(512)
          .optional()
          .describe('Vault-relative folder. Limits the report to notes in that folder and its subfolders. For unresolved_links it limits the notes that contain the links.'),
        limit: shape.limit(20, 200),
        cursor: shape.cursor,
      },
      annotations: READ_ONLY,
    },
    handler(ctx, 'vault_graph_report', async (args) => {
      const inFolder = folderMatcher(args.folder);
      const filter = inFolder ? (/** @type {string} */ id) => inFolder(index.notes.get(id)?.folder ?? '') : undefined;
      const kind = args.kind;

      if (kind === 'unresolved_links') {
        /** @type {Array<{ key: string, target: string, count: number, sources: string[] }>} */
        const rows = [];
        for (const [key, entry] of index.unresolved) {
          let count = 0;
          /** @type {string[]} */
          const sources = [];
          for (const [source, n] of entry.sources) {
            if (filter && !filter(source)) continue;
            count += n;
            sources.push(source);
          }
          if (sources.length > 0) rows.push({ key, target: entry.target, count, sources: sources.sort() });
        }
        rows.sort((a, b) => b.count - a.count || byCodePoint(a.key, b.key));
        let occurrences = 0;
        for (const row of rows) occurrences += row.count;
        const items = rows.map((row) => {
          /** @type {Record<string, unknown>} */
          const item = { target: cap(row.target, 200), count: row.count, sources: row.sources.slice(0, 5) };
          if (row.sources.length > 5) item.more_sources = row.sources.length - 5;
          return item;
        });
        const envelope = { kind, total: items.length, total_occurrences: occurrences };
        const page = await paged(ctx, 'vault_graph_report', args, items, envelope);
        return ok({ ...envelope, ...page });
      }

      if (kind === 'hubs') {
        const items = hubs(index.graph, { by: args.rank_by, limit: Infinity, filter }).map((row) => {
          const note = index.notes.get(row.id);
          return { ...(note ? ref(note) : { id: row.id }), in: row.in, out: row.out, total: row.total };
        });
        const envelope = { kind, rank_by: args.rank_by, total: items.length };
        const page = await paged(ctx, 'vault_graph_report', args, items, envelope);
        return ok({ ...envelope, ...page });
      }

      const mode = kind === 'orphans' ? 'isolated' : kind;
      const items = orphans(index.graph, /** @type {'isolated'|'no_backlinks'|'no_outlinks'} */ (mode), filter).map((id) => {
        const note = index.notes.get(id);
        return note ? ref(note) : { id };
      });
      const envelope = { kind, total: items.length };
      const page = await paged(ctx, 'vault_graph_report', args, items, envelope);
      return ok({ ...envelope, ...page });
    }),
  );
}
