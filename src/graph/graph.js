/**
 * Directed link graph. Nodes are note ids. There is one edge per ordered
 * pair of notes, with the number of link occurrences behind it.
 */

/** @typedef {{ count: number, embed: boolean, line: number }} Edge */

/** @type {ReadonlyMap<string, Edge>} */
const EMPTY = new Map();

export class Graph {
  constructor() {
    /** @type {Map<string, Map<string, Edge>>} */
    this.out = new Map();
    /** @type {Map<string, Map<string, Edge>>} */
    this.in = new Map();
    this.edgeCount = 0;
    /** @type {string[]|null} */
    this.sortedIds = null;
  }

  /**
   * @param {Iterable<{ id: string, links: Array<{ to: string|null, status: string, embed: boolean, line: number }> }>} notes
   * @returns {Graph}
   */
  static build(notes) {
    const graph = new Graph();
    const list = Array.isArray(notes) ? notes : [...notes];
    for (const note of list) {
      graph.out.set(note.id, new Map());
      graph.in.set(note.id, new Map());
    }
    for (const note of list) {
      const outgoing = /** @type {Map<string, Edge>} */ (graph.out.get(note.id));
      for (const link of note.links ?? []) {
        if (link.status !== 'note' || !link.to || link.to === note.id) continue;
        const incoming = graph.in.get(link.to);
        if (!incoming) continue;
        const edge = outgoing.get(link.to);
        if (edge) {
          edge.count++;
          if (link.embed) edge.embed = true;
          if (link.line < edge.line) edge.line = link.line;
        } else {
          const created = { count: 1, embed: link.embed === true, line: link.line };
          outgoing.set(link.to, created);
          incoming.set(note.id, created);
          graph.edgeCount++;
        }
      }
    }
    return graph;
  }

  /** @returns {number} */
  get nodeCount() {
    return this.out.size;
  }

  /** @param {string} id @returns {boolean} */
  has(id) {
    return this.out.has(id);
  }

  /** @returns {string[]} all node ids, sorted */
  ids() {
    if (!this.sortedIds) this.sortedIds = [...this.out.keys()].sort();
    return this.sortedIds;
  }

  /** @param {string} id @returns {Map<string, Edge>} edges that leave `id`, keyed by target */
  outEdges(id) {
    return this.out.get(id) ?? /** @type {Map<string, Edge>} */ (EMPTY);
  }

  /** @param {string} id @returns {Map<string, Edge>} edges that enter `id`, keyed by source */
  inEdges(id) {
    return this.in.get(id) ?? /** @type {Map<string, Edge>} */ (EMPTY);
  }

  /**
   * @param {string} id
   * @param {'in'|'out'|'both'} [direction]
   * @returns {string[]} unique neighbour ids, sorted
   */
  neighbors(id, direction = 'both') {
    if (direction === 'out') return [...this.outEdges(id).keys()].sort();
    if (direction === 'in') return [...this.inEdges(id).keys()].sort();
    const set = new Set(this.outEdges(id).keys());
    for (const source of this.inEdges(id).keys()) set.add(source);
    return [...set].sort();
  }

  /**
   * @param {string} id
   * @returns {{ in: number, out: number, total: number }} edge counts. A mutual pair counts twice in `total`
   */
  degree(id) {
    const inDegree = this.inEdges(id).size;
    const outDegree = this.outEdges(id).size;
    return { in: inDegree, out: outDegree, total: inDegree + outDegree };
  }
}
