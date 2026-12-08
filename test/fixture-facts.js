// @ts-check
// Expected facts about test/fixtures/vault, copied from SPEC section 17.2.
// No side effects on import (this file is picked up by `node --test`).

/** Short key to note id. */
export const ID = Object.freeze({
  H: 'Home.md',
  AS: 'Projects/Aurora Survey.md',
  TC: 'Projects/Tide Clock.md',
  TCA: 'Projects/Archive/Tide Clock.md',
  MO: 'People/Mira Okafor.md',
  JW: 'People/Jonas Weller.md',
  SA: 'Concepts/Spectral Analysis.md',
  CA: 'Concepts/Calibration.md',
  SN: 'Concepts/Signal Noise.md',
  D1: 'Daily/2031-03-01.md',
  D2: 'Daily/2031-03-02.md',
  GL: 'Reference/Glossary.md',
  NJ: 'Reference/Node.js Notes.md',
  OR: 'Orphan Note.md',
  IA: 'Island/Isolated A.md',
  IB: 'Island/Isolated B.md',
  TM: 'Templates/Meeting Template.md',
});

/** The edge table of 17.2, by key. */
export const EDGE_TABLE = Object.freeze({
  H: ['AS', 'TC', 'MO', 'GL', 'NJ'],
  AS: ['MO', 'SA', 'CA', 'TC'],
  TC: ['CA', 'JW', 'SN'],
  TCA: ['TC', 'GL'],
  MO: ['AS', 'JW'],
  JW: ['MO', 'TC'],
  SA: ['SN', 'CA'],
  CA: ['SN'],
  SN: [],
  D1: ['AS', 'MO'],
  D2: ['D1', 'TC'],
  GL: ['SA', 'CA', 'SN'],
  NJ: ['H'],
  OR: [],
  IA: ['IB'],
  IB: [],
  TM: ['H'],
});

/** In-degree per key, as listed in 17.2. */
export const IN_DEGREE = Object.freeze({
  H: 2, AS: 3, TC: 5, TCA: 0, MO: 4, JW: 2, SA: 2, CA: 4, SN: 4, D1: 1, D2: 0, GL: 2, NJ: 1, OR: 0, IA: 0, IB: 1, TM: 0,
});

const cmp = (/** @type {string} */ a, /** @type {string} */ b) => (a < b ? -1 : a > b ? 1 : 0);

/** All 17 note ids, sorted by code point. */
export const ALL_IDS = Object.freeze(Object.values(ID).slice().sort(cmp));

/** All 31 edges as `[sourceId, targetId]`. */
export const EDGES = Object.freeze(
  Object.entries(EDGE_TABLE).flatMap(([from, tos]) =>
    tos.map((to) => /** @type {[string, string]} */ ([ID[/** @type {keyof typeof ID} */ (from)], ID[/** @type {keyof typeof ID} */ (to)]])),
  ),
);

/** All 31 edges as sorted `"source -> target"` strings. */
export const EDGE_STRINGS = Object.freeze(EDGES.map(([a, b]) => `${a} -> ${b}`).sort(cmp));

/** The only embed edge. */
export const EMBED_EDGE = Object.freeze([ID.AS, ID.CA]);

/**
 * Minimal NoteRecord-like objects that carry the fixture's resolved links, for Graph.build.
 * `withNoise` adds a self link, an attachment link and an unresolved link to every note; none of them is an edge.
 * @param {{ withNoise?: boolean }} [options]
 */
export function fixtureRecords({ withNoise = false } = {}) {
  return Object.entries(EDGE_TABLE).map(([key, tos]) => {
    const id = ID[/** @type {keyof typeof ID} */ (key)];
    const name = id.slice(id.lastIndexOf('/') + 1, -3);
    const links = tos.map((to, i) => {
      const target = ID[/** @type {keyof typeof ID} */ (to)];
      return {
        kind: 'wiki',
        target: target.slice(0, -3),
        heading: null,
        block: null,
        alias: null,
        embed: id === EMBED_EDGE[0] && target === EMBED_EDGE[1],
        line: i + 3,
        to: target,
        status: 'note',
        ambiguous: false,
      };
    });
    if (withNoise) {
      const base = { kind: 'wiki', heading: null, block: null, alias: null, embed: false, ambiguous: false };
      links.push({ ...base, target: '', heading: 'Top', line: 90, to: id, status: 'self' });
      links.push({ ...base, target: 'picture.png', embed: true, line: 91, to: null, status: 'attachment' });
      links.push({ ...base, target: 'Nowhere', line: 92, to: null, status: 'unresolved' });
    }
    return {
      id,
      name,
      folder: id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : '',
      title: name,
      aliases: [],
      tags: [],
      frontmatter: {},
      fmWarnings: [],
      headings: [],
      links,
      chunks: [],
      wordCount: 0,
      size: 0,
      mtimeMs: 0,
      hash: '0000000000000000',
      doc: { tf: {}, len: 0 },
    };
  });
}

/**
 * Reference adjacency built from the edge table, independent of the code under test.
 * @returns {{ out: Map<string, Set<string>>, in: Map<string, Set<string>>, both: Map<string, Set<string>> }}
 */
export function referenceAdjacency() {
  const out = new Map(ALL_IDS.map((id) => [id, new Set()]));
  const inn = new Map(ALL_IDS.map((id) => [id, new Set()]));
  const both = new Map(ALL_IDS.map((id) => [id, new Set()]));
  for (const [a, b] of EDGES) {
    out.get(a).add(b);
    inn.get(b).add(a);
    both.get(a).add(b);
    both.get(b).add(a);
  }
  return { out, in: inn, both };
}

/**
 * Reference BFS as described in SPEC section 9: neighbours in ascending id order,
 * first discovery fixes distance and parent.
 * @param {string} start
 * @param {{ depth?: number, direction?: 'in'|'out'|'both' }} [options]
 * @returns {Array<{ id: string, distance: number, parent: string|null }>}
 */
export function referenceBfs(start, { depth = Infinity, direction = 'both' } = {}) {
  const adjacency = referenceAdjacency()[direction];
  const order = [{ id: start, distance: 0, parent: /** @type {string|null} */ (null) }];
  const seen = new Set([start]);
  for (let i = 0; i < order.length; i++) {
    const node = order[i];
    if (node.distance >= depth) continue;
    for (const next of [...(adjacency.get(node.id) ?? [])].sort(cmp)) {
      if (seen.has(next)) continue;
      seen.add(next);
      order.push({ id: next, distance: node.distance + 1, parent: node.id });
    }
  }
  return order;
}

/**
 * Reference shortest path from the reference BFS.
 * @param {string} from
 * @param {string} to
 * @param {{ directed?: boolean }} [options]
 * @returns {string[]|null}
 */
export function referencePath(from, to, { directed = false } = {}) {
  const order = referenceBfs(from, { direction: directed ? 'out' : 'both' });
  const byId = new Map(order.map((n) => [n.id, n]));
  if (!byId.has(to)) return null;
  const path = [];
  for (let at = /** @type {string|null} */ (to); at !== null; at = byId.get(at).parent) path.unshift(at);
  return path;
}

/**
 * Reference Adamic-Adar per SPEC section 9, computed from the edge table.
 * @param {string} x
 * @returns {Map<string, { aa: number, score: number, shared: string[], linked: 'out'|'in'|'both'|null }>}
 */
export function referenceAdamicAdar(x) {
  const adjacency = referenceAdjacency();
  const neighbours = adjacency.both;
  const candidates = new Set();
  for (const z of neighbours.get(x)) {
    candidates.add(z);
    for (const y of neighbours.get(z)) candidates.add(y);
  }
  candidates.delete(x);
  const result = new Map();
  for (const y of candidates) {
    const shared = [...neighbours.get(x)].filter((z) => neighbours.get(y).has(z)).sort(cmp);
    let aa = 0;
    for (const z of shared) aa += 1 / Math.log(neighbours.get(z).size);
    const outLink = adjacency.out.get(x).has(y);
    const inLink = adjacency.in.get(x).has(y);
    const linked = outLink && inLink ? 'both' : outLink ? 'out' : inLink ? 'in' : null;
    const bonus = linked === 'both' ? 1.5 : linked ? 1.0 : 0;
    result.set(y, { aa, score: aa + bonus, shared, linked });
  }
  return result;
}
