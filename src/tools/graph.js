/**
 * Graph tools: backlinks, outlinks, neighbors, shortest_path, orphans,
 * unresolved_links, hubs, subgraph, tag_notes, notes_by_frontmatter.
 */

import { z } from 'zod';
import { VaultError } from '../errors.js';
import { bfs, hubs, inducedEdges, orphans, shortestPath } from '../graph/algorithms.js';
import { fitList } from '../util/cursor.js';
import { normalizeTag } from '../vault/parser.js';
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
 * Value at a dot path, with case-insensitive keys.
 * @param {Record<string, unknown>} data
 * @param {string} key
 * @returns {unknown} undefined when the key is missing
 */
function frontmatterGet(data, key) {
  /** @param {unknown} obj @param {string} name */
  const pick = (obj, name) => {
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
    const record = /** @type {Record<string, unknown>} */ (obj);
    if (Object.hasOwn(record, name)) return record[name];
    const lower = name.toLowerCase();
    for (const k of Object.keys(record)) if (k.toLowerCase() === lower) return record[k];
    return undefined;
  };
  const whole = pick(data, key);
  if (whole !== undefined || !key.includes('.')) return whole;
  /** @type {unknown} */
  let current = data;
  for (const part of key.split('.')) {
    current = pick(current, part);
    if (current === undefined) return undefined;
  }
  return current;
}

/** @param {unknown} v */
function asNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(v.trim())) return Number(v.trim());
  return null;
}

/** @param {unknown} v */
function asText(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v).toLowerCase();
  return String(v).trim().toLowerCase();
}

/**
 * @param {unknown} actual one scalar from the note
 * @param {string} op
 * @param {string|number|boolean} wanted
 */
function compareScalar(actual, op, wanted) {
  if (op === 'eq') return asText(actual) === asText(wanted);
  if (op === 'contains') return asText(actual).includes(asText(wanted));
  const a = asNumber(actual);
  const b = asNumber(wanted);
  let order;
  if (a !== null && b !== null) order = a < b ? -1 : a > b ? 1 : 0;
  else order = byCodePoint(asText(actual), asText(wanted));
  if (op === 'gt') return order > 0;
  if (op === 'gte') return order >= 0;
  if (op === 'lt') return order < 0;
  return order <= 0;
}

/**
 * @param {unknown} actual
 * @param {string} op
 * @param {string|number|boolean|undefined} wanted
 */
function frontmatterMatch(actual, op, wanted) {
  if (op === 'exists') return actual !== undefined;
  if (op === 'missing') return actual === undefined;
  if (actual === undefined || wanted === undefined) return false;
  const values = Array.isArray(actual) ? actual : [actual];
  if (op === 'ne') return !values.some((v) => compareScalar(v, 'eq', wanted));
  return values.some((v) => compareScalar(v, op, wanted));
}

/**
 * Keeps a frontmatter value small enough for a list item.
 * @param {unknown} value
 * @returns {unknown}
 */
function compactValue(value) {
  if (typeof value === 'string') return cap(value, 200);
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const out = [];
    let used = 0;
    for (const item of value.slice(0, 20)) {
      const small = typeof item === 'string' ? cap(item, 200) : item !== null && typeof item === 'object' ? cap(JSON.stringify(item), 200) : item;
      used += JSON.stringify(small).length + 1;
      if (used > 800) break;
      out.push(small);
    }
    return out;
  }
  return cap(JSON.stringify(value), 200);
}

/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {Ctx} ctx
 */
export function registerGraphTools(server, ctx) {
  const { index } = ctx;

  server.registerTool(
    'backlinks',
    {
      title: 'Backlinks',
      description:
        'List the notes that link to a note, most links first. Each item can include the lines that hold the link. ' +
        'Use this to see where a note is referenced.',
      inputSchema: {
        note: shape.note,
        limit: shape.limit(25, 100),
        cursor: shape.cursor,
        context: z.boolean().default(true).describe('Include up to 2 linking lines per source note.'),
      },
      annotations: READ_ONLY,
    },
    handler(ctx, 'backlinks', async (args) => {
      const note = index.get(args.note);
      const id = note.id;
      const rows = [];
      for (const [source, edge] of index.graph.inEdges(id)) {
        const from = index.notes.get(source);
        if (!from) continue;
        /** @type {number[]} */
        const lines = [];
        if (args.context) {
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
      const envelope = { note: ref(note), total: rows.length };
      const page = await paged(ctx, 'backlinks', args, rows, envelope, async (row) => {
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
      });
      return ok({ ...envelope, ...page });
    }),
  );

  server.registerTool(
    'outlinks',
    {
      title: 'Outgoing links',
      description:
        'List the notes a note links to, in the order the links appear. The first page also lists link targets that match no note.',
      inputSchema: { note: shape.note, limit: shape.limit(50, 200), cursor: shape.cursor },
      annotations: READ_ONLY,
    },
    handler(ctx, 'outlinks', async (args) => {
      const note = index.get(args.note);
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
      /** @type {Record<string, unknown>} */
      const envelope = { note: ref(note), total: rows.length };
      if (!args.cursor) {
        /** @type {Map<string, { target: string, count: number }>} */
        const missing = new Map();
        for (const link of note.links) {
          if (link.status !== 'unresolved') continue;
          const key = noteKey(link.target.trim());
          const entry = missing.get(key);
          if (entry) entry.count++;
          else missing.set(key, { target: cap(link.target.trim(), 200), count: 1 });
        }
        if (missing.size > 0) {
          const fitted = fitEnvelopeList(ctx, [...missing.values()].slice(0, 50));
          envelope.unresolved = fitted.list;
          if (fitted.truncated || missing.size > 50) envelope.truncated = true;
        }
      }
      const page = await paged(ctx, 'outlinks', args, rows, envelope);
      return ok({ ...envelope, ...page });
    }),
  );

  server.registerTool(
    'neighbors',
    {
      title: 'Neighbors',
      description: 'List the notes within a number of link hops of a note, nearest first. The note itself is not listed.',
      inputSchema: {
        note: shape.note,
        depth: shape.depth,
        direction: shape.direction,
        limit: shape.limit(50, 200),
        cursor: shape.cursor,
      },
      annotations: READ_ONLY,
    },
    handler(ctx, 'neighbors', async (args) => {
      const note = index.get(args.note);
      const found = bfs(index.graph, note.id, { depth: args.depth, direction: args.direction }).slice(1);
      const rows = found.map((node) => ({ id: node.id, distance: node.distance, degree: index.graph.degree(node.id).total }));
      rows.sort((a, b) => a.distance - b.distance || b.degree - a.degree || byCodePoint(a.id, b.id));
      const items = rows.map((row) => {
        const other = index.notes.get(row.id);
        return { ...(other ? ref(other) : { id: row.id }), distance: row.distance };
      });
      const envelope = { note: ref(note), depth: args.depth, direction: args.direction, total: items.length };
      const page = await paged(ctx, 'neighbors', args, items, envelope);
      return ok({ ...envelope, ...page });
    }),
  );

  server.registerTool(
    'shortest_path',
    {
      title: 'Shortest path',
      description:
        'Find the shortest chain of links between two notes. By default links count in both directions. ' +
        'steps[i] tells how path[i] and path[i+1] are linked: "->", "<-" or "<->".',
      inputSchema: {
        from: shape.note,
        to: shape.note,
        directed: z.boolean().default(false).describe('Follow links only in their own direction.'),
        max_depth: z.number().int().min(1).max(20).default(10).describe('Longest path to look for, in hops (1 to 20).'),
      },
      annotations: READ_ONLY,
    },
    handler(ctx, 'shortest_path', async (args) => {
      const from = index.get(args.from);
      const to = index.get(args.to);
      const graph = index.graph;
      const result = shortestPath(graph, from.id, to.id, { directed: args.directed, maxDepth: args.max_depth });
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
    'orphans',
    {
      title: 'Orphan notes',
      description:
        'List notes without links. Mode "isolated": no links in or out. "no_backlinks": nothing links to the note. "no_outlinks": the note links to nothing.',
      inputSchema: {
        mode: z.enum(['isolated', 'no_backlinks', 'no_outlinks']).default('isolated').describe('Which kind of orphan to list.'),
        folder: shape.folder,
        limit: shape.limit(50, 200),
        cursor: shape.cursor,
      },
      annotations: READ_ONLY,
    },
    handler(ctx, 'orphans', async (args) => {
      const inFolder = folderMatcher(args.folder);
      const filter = inFolder ? (/** @type {string} */ id) => inFolder(index.notes.get(id)?.folder ?? '') : undefined;
      const items = orphans(index.graph, args.mode, filter).map((id) => {
        const note = index.notes.get(id);
        return note ? ref(note) : { id };
      });
      const envelope = { mode: args.mode, total: items.length };
      const page = await paged(ctx, 'orphans', args, items, envelope);
      return ok({ ...envelope, ...page });
    }),
  );

  server.registerTool(
    'unresolved_links',
    {
      title: 'Unresolved links',
      description:
        'List link targets that match no note, most used first, with the notes that contain them. ' +
        'Use this to find notes that are referenced but not written yet. Pass "note" to look at one note only.',
      inputSchema: {
        note: shape.note.optional().describe('Only links written in this note. Accepts a vault-relative path, a bare note name, an alias, a title or a [[wikilink]].'),
        limit: shape.limit(50, 200),
        cursor: shape.cursor,
      },
      annotations: READ_ONLY,
    },
    handler(ctx, 'unresolved_links', async (args) => {
      /** @type {Array<{ key: string, target: string, count: number, sources: string[] }>} */
      const rows = [];
      if (args.note !== undefined) {
        const note = index.get(args.note);
        /** @type {Map<string, { key: string, target: string, count: number, sources: string[] }>} */
        const byKey = new Map();
        for (const link of note.links) {
          if (link.status !== 'unresolved') continue;
          const key = noteKey(link.target.trim());
          const entry = byKey.get(key);
          if (entry) entry.count++;
          else byKey.set(key, { key, target: link.target.trim(), count: 1, sources: [note.id] });
        }
        rows.push(...byKey.values());
      } else {
        for (const [key, entry] of index.unresolved) {
          rows.push({ key, target: entry.target, count: entry.count, sources: [...entry.sources.keys()].sort() });
        }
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
      const envelope = { total_targets: items.length, total_occurrences: occurrences };
      const page = await paged(ctx, 'unresolved_links', args, items, envelope);
      return ok({ ...envelope, ...page });
    }),
  );

  server.registerTool(
    'hubs',
    {
      title: 'Hub notes',
      description: 'List the most connected notes, by total links, incoming links ("in") or outgoing links ("out").',
      inputSchema: {
        by: z.enum(['total', 'in', 'out']).default('total').describe('Which link count to rank by.'),
        limit: shape.limit(20, 100),
        folder: shape.folder,
      },
      annotations: READ_ONLY,
    },
    handler(ctx, 'hubs', async (args) => {
      const inFolder = folderMatcher(args.folder);
      const filter = inFolder ? (/** @type {string} */ id) => inFolder(index.notes.get(id)?.folder ?? '') : undefined;
      const rows = hubs(index.graph, { by: args.by, limit: args.limit, filter }).map((row) => {
        const note = index.notes.get(row.id);
        return { ...(note ? ref(note) : { id: row.id }), in: row.in, out: row.out, total: row.total };
      });
      const fitted = fitList(rows, ctx.config.maxOutputChars - ENVELOPE_RESERVE);
      /** @type {Record<string, unknown>} */
      const out = { by: args.by, items: fitted.list };
      if (fitted.truncated) out.truncated = true;
      return ok(out);
    }),
  );

  server.registerTool(
    'subgraph',
    {
      title: 'Subgraph',
      description:
        'Return a compact node and edge list around a note. nodes[0] is the root and "d" is the distance from it. ' +
        'An edge [i, j] means nodes[i] links to nodes[j].',
      inputSchema: {
        note: shape.note,
        depth: shape.depth,
        direction: shape.direction,
        max_nodes: z.number().int().min(1).max(500).default(100).describe('Largest number of nodes to return (1 to 500).'),
      },
      annotations: READ_ONLY,
    },
    handler(ctx, 'subgraph', async (args) => {
      const root = index.get(args.note);
      const graph = index.graph;
      const found = bfs(graph, root.id, { depth: args.depth, direction: args.direction });
      const nodes = found.slice(0, args.max_nodes).map((node) => {
        const note = index.notes.get(node.id);
        return { ...(note ? ref(note) : { id: node.id }), d: node.distance };
      });
      const envelope = { root: root.id, depth: args.depth, direction: args.direction, total_nodes: found.length, truncated: true };
      const budget = ctx.config.maxOutputChars - JSON.stringify(envelope).length - ENVELOPE_RESERVE;
      /** @param {number} n */
      const build = (n) => {
        const part = nodes.slice(0, n);
        const edges = inducedEdges(graph, part.map((node) => node.id));
        return { part, edges, size: JSON.stringify(part).length + JSON.stringify(edges).length };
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
        edges: best.edges,
        total_nodes: found.length,
        truncated: best.part.length < found.length,
      });
    }),
  );

  server.registerTool(
    'tag_notes',
    {
      title: 'Notes by tag',
      description:
        'List the notes that carry a tag, from frontmatter or inline #tags. Nested tags are included by default: "project" also matches "project/alpha".',
      inputSchema: {
        tag: z.string().min(1).max(200).describe('Tag, with or without the leading #.'),
        include_nested: z.boolean().default(true).describe('Also match nested tags such as tag/child.'),
        limit: shape.limit(50, 200),
        cursor: shape.cursor,
      },
      annotations: READ_ONLY,
    },
    handler(ctx, 'tag_notes', async (args) => {
      const tag = normalizeTag(args.tag);
      if (!tag) throw new VaultError('INVALID_ARGUMENT', 'That is not a valid tag. Tags hold letters, digits, "_", "-" and "/", and are not numbers.');
      const prefix = `${tag}/`;
      const rows = [];
      for (const note of index.notes.values()) {
        if (note.tags.some((t) => t === tag || (args.include_nested && t.startsWith(prefix)))) {
          rows.push({ ...ref(note), tags: note.tags.slice(0, 20) });
        }
      }
      rows.sort((a, b) => byCodePoint(a.id, b.id));
      /** @type {Record<string, unknown>} */
      const envelope = { tag, total: rows.length };
      if (rows.length === 0) {
        /** @type {Map<string, number>} */
        const counts = new Map();
        for (const note of index.notes.values()) {
          for (const t of note.tags) if (t.includes(tag)) counts.set(t, (counts.get(t) ?? 0) + 1);
        }
        const similar = [...counts.entries()]
          .sort((a, b) => b[1] - a[1] || byCodePoint(a[0], b[0]))
          .slice(0, 10)
          .map(([t]) => t);
        if (similar.length > 0) {
          const fitted = fitEnvelopeList(ctx, similar);
          envelope.similar_tags = fitted.list;
          if (fitted.truncated) envelope.truncated = true;
        }
      }
      const page = await paged(ctx, 'tag_notes', args, rows, envelope);
      return ok({ ...envelope, ...page });
    }),
  );

  server.registerTool(
    'notes_by_frontmatter',
    {
      title: 'Notes by frontmatter',
      description:
        'List the notes whose frontmatter property matches. Keys are case-insensitive and may be a dot path. ' +
        'Without a value the tool lists the notes that have the key. Operators: eq and ne (equal or not equal, without regard to letter case, among the notes that have the key; ' +
        'a list is equal when one of its items is), contains (part of a text value or of a list item), exists and missing (the key is there or not), ' +
        'gt, gte, lt and lte (numbers by value, everything else in text order, which sorts ISO dates correctly).',
      inputSchema: {
        key: z.string().min(1).max(200).describe('Frontmatter key. Use a dot path for nested keys, for example "project.status".'),
        value: z.union([z.string().max(1000), z.number(), z.boolean()]).optional().describe('Value to compare with.'),
        op: z
          .enum(['eq', 'ne', 'contains', 'exists', 'missing', 'gt', 'gte', 'lt', 'lte'])
          .optional()
          .describe('Comparison. Default "eq" with a value, "exists" without.'),
        limit: shape.limit(50, 200),
        cursor: shape.cursor,
      },
      annotations: READ_ONLY,
    },
    handler(ctx, 'notes_by_frontmatter', async (args) => {
      const op = args.op ?? (args.value === undefined ? 'exists' : 'eq');
      if (op !== 'exists' && op !== 'missing' && args.value === undefined) {
        throw new VaultError('INVALID_ARGUMENT', `Operator "${op}" needs a value.`);
      }
      const key = args.key.trim();
      const rows = [];
      for (const note of index.notes.values()) {
        const actual = frontmatterGet(note.frontmatter, key);
        if (!frontmatterMatch(actual, op, args.value)) continue;
        /** @type {Record<string, unknown>} */
        const item = { ...ref(note) };
        if (actual !== undefined && actual !== null) item.value = compactValue(actual);
        rows.push(item);
      }
      rows.sort((a, b) => byCodePoint(String(a.id), String(b.id)));
      /** @type {Record<string, unknown>} */
      const envelope = { key: cap(key, 200), op };
      if (args.value !== undefined && op !== 'exists' && op !== 'missing') envelope.value = typeof args.value === 'string' ? cap(args.value, 200) : args.value;
      envelope.total = rows.length;
      const page = await paged(ctx, 'notes_by_frontmatter', args, rows, envelope);
      return ok({ ...envelope, ...page });
    }),
  );
}
