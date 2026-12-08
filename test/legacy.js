// @ts-check
// Test helper, not a test. The first version of the server had 18 tools with other names and shapes.
// Most of the engine tests were written against them. These wrappers take the old tool names and
// arguments, call the current tools and give the result back in the old shape, so that the checks on
// ranking, counts and context lines still apply to the new tools. Tests for the new surface itself
// (names, defaults, merged tools, adjacency map) call the new tools directly.
//
// The picked-up-by-node-test rule applies: nothing happens on import.

import { callError as plainError, callJson as plainJson, callRaw as plainRaw } from './helpers.js';

/** @typedef {import('@modelcontextprotocol/sdk/client/index.js').Client} Client */

/**
 * @param {string} name old or new tool name
 * @param {Record<string, any>} args
 * @returns {[string, Record<string, any>]}
 */
export function mapRequest(name, args) {
  switch (name) {
    case 'search':
      return ['vault_search', args.mode === 'bm25' ? { ...args, mode: 'keyword' } : args];
    case 'read_note':
      return ['vault_read_note', args];
    case 'list_notes':
      return ['vault_list_notes', { limit: 50, ...args }];
    case 'neighbors':
      return ['vault_neighbors', { depth: 1, limit: 50, ...args }];
    case 'related':
      return ['vault_related_notes', args];
    case 'vault_stats':
      return ['vault_overview', args];
    case 'backlinks':
      return ['vault_links', { limit: 25, ...args, direction: 'in' }];
    case 'outlinks':
      return ['vault_links', { limit: 50, ...args, direction: 'out' }];
    case 'shortest_path': {
      const { max_depth: maxDepth, ...rest } = args;
      return ['vault_find_path', maxDepth === undefined ? rest : { ...rest, max_hops: maxDepth }];
    }
    case 'subgraph':
      return ['vault_subgraph', { depth: 1, max_nodes: 100, ...args, ...(args.max_nodes > 300 ? { max_nodes: 300 } : {}) }];
    case 'orphans': {
      const { mode = 'isolated', ...rest } = args;
      return ['vault_graph_report', { limit: 50, ...rest, kind: mode === 'isolated' ? 'orphans' : mode }];
    }
    case 'unresolved_links':
      return ['vault_graph_report', { limit: 50, ...args, kind: 'unresolved_links' }];
    case 'hubs': {
      const { by, ...rest } = args;
      return ['vault_graph_report', { ...rest, kind: 'hubs', ...(by ? { rank_by: by } : {}) }];
    }
    case 'tag_notes': {
      const { include_nested: _nested, ...rest } = args;
      return ['vault_list_notes', { limit: 50, ...rest }];
    }
    case 'notes_by_frontmatter': {
      const { key, value, op, ...rest } = args;
      return [
        'vault_list_notes',
        { limit: 50, ...rest, property: key, ...(op !== undefined ? { property_op: op } : {}), ...(value !== undefined ? { property_value: String(value) } : {}) },
      ];
    }
    case 'create_note':
      return ['vault_create_note', args];
    case 'append_to_note': {
      const { note, ...rest } = args;
      return ['vault_append_to_note', { ...rest, path: note }];
    }
    case 'update_frontmatter': {
      const { note, ...rest } = args;
      return ['vault_update_frontmatter', { ...rest, path: note }];
    }
    default:
      return [name, args];
  }
}

/**
 * @param {string} name old tool name
 * @param {Record<string, any>} args old arguments
 * @param {any} r parsed new result, without the marker
 * @returns {any} result in the old shape
 */
export function mapResult(name, args, r) {
  const paging = { ...(r.next_cursor ? { next_cursor: r.next_cursor } : {}), ...(r.index_changed ? { index_changed: true } : {}) };
  switch (name) {
    case 'search': {
      const mode = r.mode === 'keyword' ? 'bm25' : r.mode;
      return { ...r, mode, items: r.items.map((/** @type {any} */ i) => ({ ...i, matched: i.matched.map((/** @type {string} */ m) => (m === 'keyword' ? 'bm25' : m)) })) };
    }
    case 'backlinks':
      return { note: r.note, total: r.backlinks.total, items: r.backlinks.items, ...paging };
    case 'outlinks': {
      const { items, total, ...extra } = r.outlinks;
      return { note: r.note, total, ...extra, items, ...paging };
    }
    case 'orphans':
      return { mode: args.mode ?? 'isolated', total: r.total, items: r.items, ...paging };
    case 'unresolved_links':
      return { total_targets: r.total, total_occurrences: r.total_occurrences, items: r.items, ...paging };
    case 'hubs':
      return { by: args.by ?? 'total', items: r.items, ...paging };
    case 'subgraph': {
      const at = new Map(r.nodes.map((/** @type {any} */ n, /** @type {number} */ i) => [n.id, i]));
      /** @type {Array<[number, number]>} */
      const edges = [];
      for (const [source, targets] of Object.entries(r.links)) {
        for (const target of /** @type {string[]} */ (targets)) edges.push([/** @type {number} */ (at.get(source)), /** @type {number} */ (at.get(target))]);
      }
      edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const { links: _links, ...rest } = r;
      return { ...rest, edges };
    }
    case 'tag_notes': {
      const { tag, total, similar_tags: similar, truncated, items, ...rest } = r;
      return { tag, total, ...(similar ? { similar_tags: similar } : {}), ...(truncated ? { truncated } : {}), items: items.map((/** @type {any} */ i) => ({ id: i.id, ...(i.title ? { title: i.title } : {}), tags: i.tags ?? [] })), ...rest };
    }
    case 'notes_by_frontmatter': {
      const { property, property_op: op, property_value: value, total, items, ...rest } = r;
      return { key: property, op, ...(value !== undefined ? { value } : {}), total, items: items.map((/** @type {any} */ i) => ({ id: i.id, ...(i.title ? { title: i.title } : {}), ...(i.value !== undefined ? { value: i.value } : {}) })), ...rest };
    }
    default:
      return r;
  }
}

/**
 * @param {Client} client
 * @param {string} name
 * @param {Record<string, any>} [args]
 */
export async function callJson(client, name, args = {}) {
  const [newName, newArgs] = mapRequest(name, args);
  return mapResult(name, args, await plainJson(client, newName, newArgs));
}

/**
 * @param {Client} client
 * @param {string} name
 * @param {Record<string, any>} [args]
 */
export function callRaw(client, name, args = {}) {
  const [newName, newArgs] = mapRequest(name, args);
  return plainRaw(client, newName, newArgs);
}

/**
 * @param {Client} client
 * @param {string} name
 * @param {Record<string, any>} [args]
 */
export function callError(client, name, args = {}) {
  const [newName, newArgs] = mapRequest(name, args);
  return plainError(client, newName, newArgs);
}

/**
 * Follows next_cursor, with the old names and the old result shape.
 * @param {Client} client
 * @param {string} name
 * @param {Record<string, any>} args
 * @param {{ maxPages?: number, onPage?: (page: any, text: string) => void }} [options]
 */
export async function callAllPages(client, name, args, { maxPages = 500, onPage } = {}) {
  const [newName, newArgs] = mapRequest(name, args);
  const pages = [];
  const items = [];
  /** @type {string|undefined} */
  let cursor;
  for (let i = 0; i < maxPages; i++) {
    const result = await plainRaw(client, newName, cursor ? { ...newArgs, cursor } : newArgs);
    const text = result.content[0].text;
    if (result.isError) throw new Error(`page ${i} of ${name} failed: ${text}`);
    const raw = JSON.parse(text);
    delete raw.note_data;
    const page = mapResult(name, args, raw);
    onPage?.(page, text);
    pages.push(page);
    items.push(...page.items);
    if (!page.next_cursor) return { pages, items };
    cursor = page.next_cursor;
  }
  throw new Error(`${name} did not finish within ${maxPages} pages`);
}

