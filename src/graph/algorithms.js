/**
 * Graph algorithms. All of them expand neighbours in ascending id order, so
 * results are deterministic.
 */

/** @typedef {import('./graph.js').Graph} Graph */

/** @param {string} a @param {string} b */
function byCodePoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Breadth-first search.
 *
 * @param {Graph} graph
 * @param {string} start
 * @param {{ depth?: number, direction?: 'in'|'out'|'both' }} [options]
 * @returns {Array<{ id: string, distance: number, parent: string|null }>} in BFS order, start first
 */
export function bfs(graph, start, { depth = 1, direction = 'both' } = {}) {
  if (!graph.has(start)) return [];
  const out = [{ id: start, distance: 0, parent: /** @type {string|null} */ (null) }];
  const seen = new Set([start]);
  for (let i = 0; i < out.length; i++) {
    const node = out[i];
    if (node.distance >= depth) continue;
    for (const next of graph.neighbors(node.id, direction)) {
      if (seen.has(next)) continue;
      seen.add(next);
      out.push({ id: next, distance: node.distance + 1, parent: node.id });
    }
  }
  return out;
}

/**
 * Shortest chain of links between two notes.
 *
 * @param {Graph} graph
 * @param {string} from
 * @param {string} to
 * @param {{ directed?: boolean, maxDepth?: number }} [options]
 * @returns {{ path: string[] } | { path: null, reason: 'no_path'|'max_depth' }}
 *   `max_depth` means the search stopped at the depth limit with nodes still unexplored
 */
export function shortestPath(graph, from, to, { directed = false, maxDepth = 10 } = {}) {
  if (!graph.has(from) || !graph.has(to)) return { path: null, reason: 'no_path' };
  if (from === to) return { path: [from] };
  const direction = directed ? 'out' : 'both';
  /** @type {Map<string, string|null>} */
  const parent = new Map([[from, null]]);
  let frontier = [from];
  for (let distance = 0; distance < maxDepth && frontier.length > 0; distance++) {
    /** @type {string[]} */
    const next = [];
    for (const id of frontier) {
      for (const neighbor of graph.neighbors(id, direction)) {
        if (parent.has(neighbor)) continue;
        parent.set(neighbor, id);
        if (neighbor === to) {
          const path = [to];
          let at = id;
          while (at !== null && at !== undefined) {
            path.push(at);
            at = /** @type {string} */ (parent.get(at));
          }
          return { path: path.reverse() };
        }
        next.push(neighbor);
      }
    }
    frontier = next;
  }
  // The limit was hit when the last frontier still has unvisited neighbours.
  for (const id of frontier) {
    for (const neighbor of graph.neighbors(id, direction)) {
      if (!parent.has(neighbor)) return { path: null, reason: 'max_depth' };
    }
  }
  return { path: null, reason: 'no_path' };
}

/**
 * Directed edges among a list of nodes, as index pairs.
 *
 * @param {Graph} graph
 * @param {string[]} ids
 * @returns {Array<[number, number]>} `[i, j]` means `ids[i]` links to `ids[j]`. Sorted by `i`, then `j`
 */
export function inducedEdges(graph, ids) {
  const index = new Map(ids.map((id, i) => [id, i]));
  /** @type {Array<[number, number]>} */
  const edges = [];
  for (let i = 0; i < ids.length; i++) {
    /** @type {number[]} */
    const targets = [];
    for (const target of graph.outEdges(ids[i]).keys()) {
      const j = index.get(target);
      if (j !== undefined) targets.push(j);
    }
    targets.sort((a, b) => a - b);
    for (const j of targets) edges.push([i, j]);
  }
  return edges;
}

/**
 * Most connected notes.
 *
 * @param {Graph} graph
 * @param {{ by?: 'total'|'in'|'out', limit?: number, filter?: (id: string) => boolean }} [options]
 * @returns {Array<{ id: string, in: number, out: number, total: number }>} chosen degree descending, then id
 */
export function hubs(graph, { by = 'total', limit = 20, filter } = {}) {
  const rows = [];
  for (const id of graph.ids()) {
    if (filter && !filter(id)) continue;
    rows.push({ id, ...graph.degree(id) });
  }
  rows.sort((a, b) => b[by] - a[by] || byCodePoint(a.id, b.id));
  return rows.slice(0, limit);
}

/**
 * Notes without links.
 *
 * @param {Graph} graph
 * @param {'isolated'|'no_backlinks'|'no_outlinks'} [mode]
 * @param {(id: string) => boolean} [filter]
 * @returns {string[]} sorted ids
 */
export function orphans(graph, mode = 'isolated', filter) {
  const out = [];
  for (const id of graph.ids()) {
    if (filter && !filter(id)) continue;
    const degree = graph.degree(id);
    if (mode === 'no_backlinks' ? degree.in === 0 : mode === 'no_outlinks' ? degree.out === 0 : degree.total === 0) out.push(id);
  }
  return out;
}

/**
 * Adamic-Adar scores of every note within two undirected hops of `id`.
 * `score` adds a bonus for a direct link: 1.0 one way, 1.5 both ways.
 *
 * @param {Graph} graph
 * @param {string} id
 * @returns {Map<string, { aa: number, score: number, shared: string[], linked: 'out'|'in'|'both'|null }>}
 */
export function adamicAdar(graph, id) {
  /** @type {Map<string, { aa: number, score: number, shared: string[], linked: 'out'|'in'|'both'|null }>} */
  const result = new Map();
  if (!graph.has(id)) return result;
  const own = graph.neighbors(id, 'both');
  for (const z of own) {
    const around = graph.neighbors(z, 'both');
    const weight = around.length > 1 ? 1 / Math.log(around.length) : 0;
    for (const y of around) {
      if (y === id) continue;
      let entry = result.get(y);
      if (!entry) {
        entry = { aa: 0, score: 0, shared: [], linked: null };
        result.set(y, entry);
      }
      entry.aa += weight;
      entry.shared.push(z);
    }
  }
  const outgoing = graph.outEdges(id);
  const incoming = graph.inEdges(id);
  for (const y of own) {
    let entry = result.get(y);
    if (!entry) {
      entry = { aa: 0, score: 0, shared: [], linked: null };
      result.set(y, entry);
    }
    const isOut = outgoing.has(y);
    const isIn = incoming.has(y);
    entry.linked = isOut && isIn ? 'both' : isOut ? 'out' : 'in';
  }
  for (const entry of result.values()) {
    entry.shared.sort();
    entry.score = entry.aa + (entry.linked === 'both' ? 1.5 : entry.linked ? 1.0 : 0);
  }
  return result;
}
