// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Graph } from '../src/graph/graph.js';
import { bfs, shortestPath, inducedEdges, hubs, orphans, adamicAdar } from '../src/graph/algorithms.js';
import { byCodePoint, edgeStrings } from './helpers.js';
import {
  ID,
  ALL_IDS,
  EDGES,
  EDGE_STRINGS,
  EDGE_TABLE,
  IN_DEGREE,
  fixtureRecords,
  referenceAdjacency,
  referenceBfs,
  referencePath,
  referenceAdamicAdar,
} from './fixture-facts.js';

const graph = Graph.build(/** @type {any} */ (fixtureRecords({ withNoise: true })));
const KEYS = /** @type {Array<keyof typeof ID>} */ (Object.keys(ID));

/**
 * @param {string} id
 * @param {Array<Record<string, unknown>>} links
 */
function record(id, links) {
  return /** @type {any} */ ({
    id,
    links: links.map((l) => ({ kind: 'wiki', target: '', heading: null, block: null, alias: null, embed: false, line: 1, status: 'note', ambiguous: false, ...l })),
  });
}

describe('Graph', () => {
  it('has one node per note and one edge per ordered pair', () => {
    assert.equal(graph.nodeCount, 17);
    assert.equal(graph.edgeCount, 31);
    assert.deepEqual(graph.ids(), ALL_IDS);
    assert.deepEqual(edgeStrings(graph), EDGE_STRINGS);
  });

  it('knows which ids it holds', () => {
    for (const id of ALL_IDS) assert.equal(graph.has(id), true);
    assert.equal(graph.has('Nope.md'), false);
    assert.equal(graph.has('home.md'), false);
  });

  it('reports the degrees of section 17.2', () => {
    for (const key of KEYS) {
      const expected = { in: IN_DEGREE[key], out: EDGE_TABLE[key].length, total: IN_DEGREE[key] + EDGE_TABLE[key].length };
      assert.deepEqual(graph.degree(ID[key]), expected, key);
    }
  });

  it('counts a mutual pair twice in the total degree', () => {
    const g = Graph.build([record('A.md', [{ to: 'B.md' }]), record('B.md', [{ to: 'A.md' }]), record('C.md', [])]);
    assert.deepEqual(g.degree('A.md'), { in: 1, out: 1, total: 2 });
    assert.deepEqual(g.degree('B.md'), { in: 1, out: 1, total: 2 });
    assert.deepEqual(g.degree('C.md'), { in: 0, out: 0, total: 0 });
    assert.deepEqual(g.neighbors('A.md', 'both'), ['B.md']);
    assert.equal(g.edgeCount, 2);
  });

  it('returns out and in edges as maps of Edge records', () => {
    const out = graph.outEdges(ID.AS);
    assert.ok(out instanceof Map);
    assert.deepEqual([...out.keys()].sort(byCodePoint), [ID.CA, ID.SA, ID.MO, ID.TC].sort(byCodePoint));
    assert.deepEqual(out.get(ID.CA), { count: 1, embed: true, line: 5 });
    assert.deepEqual(out.get(ID.MO), { count: 1, embed: false, line: 3 });
    const inn = graph.inEdges(ID.CA);
    assert.deepEqual([...inn.keys()].sort(byCodePoint), [ID.SA, ID.AS, ID.TC, ID.GL].sort(byCodePoint));
    assert.deepEqual(inn.get(ID.AS), { count: 1, embed: true, line: 5 });
    assert.equal(graph.outEdges(ID.SN).size, 0);
    assert.equal(graph.inEdges(ID.OR).size, 0);
  });

  it('returns empty maps for unknown ids', () => {
    assert.equal(graph.outEdges('Nope.md').size, 0);
    assert.equal(graph.inEdges('Nope.md').size, 0);
    assert.ok(graph.outEdges('Nope.md') instanceof Map);
  });

  it('merges repeated links into one edge: count, any embed, first line', () => {
    const g = Graph.build([
      record('A.md', [
        { to: 'B.md', line: 4 },
        { to: 'C.md', line: 5 },
        { to: 'B.md', line: 9, embed: true },
        { to: 'B.md', line: 12 },
      ]),
      record('B.md', []),
      record('C.md', []),
    ]);
    assert.equal(g.edgeCount, 2);
    assert.deepEqual(g.outEdges('A.md').get('B.md'), { count: 3, embed: true, line: 4 });
    assert.deepEqual(g.outEdges('A.md').get('C.md'), { count: 1, embed: false, line: 5 });
    assert.deepEqual(g.inEdges('B.md').get('A.md'), { count: 3, embed: true, line: 4 });
    assert.deepEqual(g.degree('A.md'), { in: 0, out: 2, total: 2 });
    assert.deepEqual(g.degree('B.md'), { in: 1, out: 0, total: 1 });
  });

  it('makes no edge for self, attachment and unresolved links', () => {
    const g = Graph.build([
      record('A.md', [
        { to: 'A.md', status: 'self' },
        { to: null, status: 'attachment', embed: true },
        { to: null, status: 'unresolved' },
        { to: 'B.md' },
      ]),
      record('B.md', [{ to: 'B.md', status: 'self' }]),
    ]);
    assert.equal(g.nodeCount, 2);
    assert.equal(g.edgeCount, 1);
    assert.deepEqual(edgeStrings(g), ['A.md -> B.md']);
    assert.deepEqual(g.degree('B.md'), { in: 1, out: 0, total: 1 });
  });

  it('lists neighbours per direction, unique and sorted by code point', () => {
    const adjacency = referenceAdjacency();
    for (const id of ALL_IDS) {
      for (const direction of /** @type {const} */ (['in', 'out', 'both'])) {
        assert.deepEqual(graph.neighbors(id, direction), [...adjacency[direction].get(id)].sort(byCodePoint), `${id} ${direction}`);
      }
      assert.deepEqual(graph.neighbors(id), graph.neighbors(id, 'both'));
    }
    assert.deepEqual(graph.neighbors(ID.H, 'both'), [ID.MO, ID.AS, ID.TC, ID.GL, ID.NJ, ID.TM].sort(byCodePoint));
    assert.equal(graph.neighbors(ID.MO, 'both').filter((id) => id === ID.AS).length, 1);
  });

  it('sorts by code point, not by locale', () => {
    const g = Graph.build([
      record('hub.md', [{ to: 'b.md' }, { to: 'a.md' }, { to: 'B.md' }, { to: 'Z.md' }, { to: 'é.md' }, { to: 'e.md' }]),
      record('b.md', []),
      record('a.md', []),
      record('B.md', []),
      record('Z.md', []),
      record('é.md', []),
      record('e.md', []),
    ]);
    assert.deepEqual(g.neighbors('hub.md', 'out'), ['B.md', 'Z.md', 'a.md', 'b.md', 'e.md', 'é.md']);
    assert.deepEqual(g.ids(), ['B.md', 'Z.md', 'a.md', 'b.md', 'e.md', 'hub.md', 'é.md']);
  });

  it('builds an empty graph', () => {
    const g = Graph.build([]);
    assert.equal(g.nodeCount, 0);
    assert.equal(g.edgeCount, 0);
    assert.deepEqual(g.ids(), []);
  });
});

describe('bfs', () => {
  it('starts with the start node at distance 0', () => {
    const order = bfs(graph, ID.H);
    assert.deepEqual(order[0], { id: ID.H, distance: 0, parent: null });
  });

  it('defaults to depth 1 in both directions', () => {
    const order = bfs(graph, ID.H);
    assert.deepEqual(order.slice(1).map((n) => n.id), [ID.MO, ID.AS, ID.TC, ID.GL, ID.NJ, ID.TM].sort(byCodePoint));
    for (const node of order.slice(1)) {
      assert.equal(node.distance, 1);
      assert.equal(node.parent, ID.H);
    }
    assert.equal(order.length, 7);
  });

  it('matches the reference order, distances and parents for every start, direction and depth', () => {
    for (const start of ALL_IDS) {
      for (const direction of /** @type {const} */ (['in', 'out', 'both'])) {
        for (const depth of [1, 2, 3]) {
          assert.deepEqual(bfs(graph, start, { depth, direction }), referenceBfs(start, { depth, direction }), `${start} ${direction} ${depth}`);
        }
      }
    }
  });

  it('never lists a node twice and never exceeds the depth', () => {
    const order = bfs(graph, ID.TC, { depth: 3, direction: 'both' });
    assert.equal(new Set(order.map((n) => n.id)).size, order.length);
    assert.ok(order.every((n) => n.distance <= 3));
    for (let i = 1; i < order.length; i++) assert.ok(order[i].distance >= order[i - 1].distance);
  });

  it('keeps isolated notes and islands apart', () => {
    assert.deepEqual(bfs(graph, ID.OR, { depth: 3 }), [{ id: ID.OR, distance: 0, parent: null }]);
    assert.deepEqual(bfs(graph, ID.IA, { depth: 3 }).map((n) => n.id), [ID.IA, ID.IB]);
    assert.deepEqual(bfs(graph, ID.SN, { depth: 3, direction: 'out' }).map((n) => n.id), [ID.SN]);
    assert.deepEqual(bfs(graph, ID.D2, { depth: 3, direction: 'in' }).map((n) => n.id), [ID.D2]);
  });
});

describe('shortestPath', () => {
  it('finds the paths listed in section 17.2', () => {
    assert.deepEqual(shortestPath(graph, ID.NJ, ID.SN, { directed: true }), { path: [ID.NJ, ID.H, ID.TC, ID.SN] });
    assert.deepEqual(shortestPath(graph, ID.D2, ID.SN), { path: [ID.D2, ID.TC, ID.SN] });
  });

  it('reports no_path for unreachable notes', () => {
    assert.deepEqual(shortestPath(graph, ID.OR, ID.H), { path: null, reason: 'no_path' });
    assert.deepEqual(shortestPath(graph, ID.IA, ID.H), { path: null, reason: 'no_path' });
    assert.deepEqual(shortestPath(graph, ID.SN, ID.H, { directed: true }), { path: null, reason: 'no_path' });
    assert.deepEqual(shortestPath(graph, ID.H, ID.TCA, { directed: true }), { path: null, reason: 'no_path' });
  });

  it('treats edges as undirected by default', () => {
    assert.deepEqual(shortestPath(graph, ID.SN, ID.D2), { path: [ID.SN, ID.TC, ID.D2] });
    assert.deepEqual(shortestPath(graph, ID.H, ID.TCA), { path: [ID.H, ID.TC, ID.TCA] });
    assert.deepEqual(shortestPath(graph, ID.IB, ID.IA), { path: [ID.IB, ID.IA] });
  });

  it('returns a single node path when from equals to', () => {
    assert.deepEqual(shortestPath(graph, ID.H, ID.H), { path: [ID.H] });
    assert.deepEqual(shortestPath(graph, ID.OR, ID.OR, { directed: true }), { path: [ID.OR] });
  });

  it('stops at maxDepth and says so', () => {
    assert.deepEqual(shortestPath(graph, ID.NJ, ID.SN, { directed: true, maxDepth: 2 }), { path: null, reason: 'max_depth' });
    assert.deepEqual(shortestPath(graph, ID.NJ, ID.SN, { directed: true, maxDepth: 3 }), { path: [ID.NJ, ID.H, ID.TC, ID.SN] });
    assert.deepEqual(shortestPath(graph, ID.D2, ID.SN, { maxDepth: 1 }), { path: null, reason: 'max_depth' });
    assert.deepEqual(shortestPath(graph, ID.D2, ID.TC, { maxDepth: 1 }), { path: [ID.D2, ID.TC] });
  });

  it('agrees with the reference path for every pair, directed and undirected', () => {
    for (const directed of [false, true]) {
      for (const from of ALL_IDS) {
        for (const to of ALL_IDS) {
          const expected = referencePath(from, to, { directed });
          const actual = shortestPath(graph, from, to, { directed, maxDepth: 20 });
          if (expected === null) assert.deepEqual(actual, { path: null, reason: 'no_path' }, `${from} => ${to}`);
          else assert.deepEqual(actual, { path: expected }, `${from} => ${to} directed=${directed}`);
        }
      }
    }
  });

  it('returns paths whose steps are real edges', () => {
    const edgeSet = new Set(EDGE_STRINGS);
    const found = /** @type {{ path: string[] }} */ (shortestPath(graph, ID.TM, ID.JW));
    assert.ok(found.path.length >= 2);
    for (let i = 0; i + 1 < found.path.length; i++) {
      const a = found.path[i];
      const b = found.path[i + 1];
      assert.ok(edgeSet.has(`${a} -> ${b}`) || edgeSet.has(`${b} -> ${a}`), `${a} and ${b} are not linked`);
    }
  });
});

describe('inducedEdges', () => {
  it('returns index pairs for the edges among the given ids, sorted by source then target index', () => {
    assert.deepEqual(inducedEdges(graph, [ID.H, ID.AS, ID.TC, ID.MO]), [
      [0, 1],
      [0, 2],
      [0, 3],
      [1, 2],
      [1, 3],
      [3, 1],
    ]);
  });

  it('follows the order of the id list', () => {
    assert.deepEqual(inducedEdges(graph, [ID.MO, ID.TC, ID.AS, ID.H]), [
      [0, 2],
      [2, 0],
      [2, 1],
      [3, 0],
      [3, 1],
      [3, 2],
    ]);
  });

  it('returns nothing for unlinked or single ids', () => {
    assert.deepEqual(inducedEdges(graph, [ID.OR, ID.IA, ID.H]), []);
    assert.deepEqual(inducedEdges(graph, [ID.H]), []);
    assert.deepEqual(inducedEdges(graph, []), []);
  });

  it('covers the whole graph when given every id', () => {
    const pairs = inducedEdges(graph, [...ALL_IDS]);
    assert.equal(pairs.length, 31);
    assert.deepEqual(pairs.map(([i, j]) => `${ALL_IDS[i]} -> ${ALL_IDS[j]}`).sort(byCodePoint), EDGE_STRINGS);
    for (let k = 1; k < pairs.length; k++) {
      const [pi, pj] = pairs[k - 1];
      const [i, j] = pairs[k];
      assert.ok(pi < i || (pi === i && pj < j), 'pairs must be sorted by i then j');
    }
  });
});

describe('hubs', () => {
  const degreeOf = (/** @type {keyof typeof ID} */ key) => ({
    id: ID[key],
    in: IN_DEGREE[key],
    out: EDGE_TABLE[key].length,
    total: IN_DEGREE[key] + EDGE_TABLE[key].length,
  });

  it('starts with Tide Clock (8), Home (7), Aurora Survey (7) by total degree', () => {
    const top = hubs(graph, { limit: 3 });
    assert.deepEqual(top, [degreeOf('TC'), degreeOf('H'), degreeOf('AS')]);
  });

  it('sorts by the chosen degree descending, then id ascending', () => {
    for (const by of /** @type {const} */ (['total', 'in', 'out'])) {
      const expected = KEYS.map(degreeOf).sort((a, b) => b[by] - a[by] || byCodePoint(a.id, b.id));
      assert.deepEqual(hubs(graph, { by, limit: 100 }), expected, by);
    }
    assert.deepEqual(hubs(graph, { by: 'in', limit: 4 }).map((h) => h.id), [ID.TC, ID.CA, ID.SN, ID.MO]);
    assert.deepEqual(hubs(graph, { by: 'out', limit: 4 }).map((h) => h.id), [ID.H, ID.AS, ID.TC, ID.GL]);
  });

  it('defaults to total degree and a limit of 20', () => {
    assert.equal(hubs(graph).length, 17);
    assert.deepEqual(hubs(graph)[0], degreeOf('TC'));
    const big = Graph.build(Array.from({ length: 30 }, (_, i) => record(`N${String(i).padStart(2, '0')}.md`, i === 0 ? [] : [{ to: 'N00.md' }])));
    assert.equal(hubs(big).length, 20);
    assert.equal(hubs(big)[0].id, 'N00.md');
  });

  it('applies the filter before the limit', () => {
    const people = hubs(graph, { filter: (/** @type {string} */ id) => id.startsWith('People/'), limit: 5 });
    assert.deepEqual(people, [degreeOf('MO'), degreeOf('JW')]);
    assert.deepEqual(hubs(graph, { filter: () => false }), []);
  });
});

describe('orphans', () => {
  it('finds isolated notes', () => {
    assert.deepEqual(orphans(graph), [ID.OR]);
    assert.deepEqual(orphans(graph, 'isolated'), [ID.OR]);
  });

  it('finds notes without backlinks', () => {
    assert.deepEqual(orphans(graph, 'no_backlinks'), [ID.TCA, ID.D2, ID.OR, ID.IA, ID.TM].sort(byCodePoint));
  });

  it('finds notes without outgoing links', () => {
    assert.deepEqual(orphans(graph, 'no_outlinks'), [ID.SN, ID.OR, ID.IB].sort(byCodePoint));
  });

  it('applies the filter', () => {
    assert.deepEqual(orphans(graph, 'no_backlinks', (/** @type {string} */ id) => id.startsWith('Projects/')), [ID.TCA]);
    assert.deepEqual(orphans(graph, 'isolated', (/** @type {string} */ id) => id.startsWith('Projects/')), []);
  });
});

describe('adamicAdar', () => {
  it('matches values computed from the edge table for every note', () => {
    for (const x of ALL_IDS) {
      const expected = referenceAdamicAdar(x);
      const actual = adamicAdar(graph, x);
      assert.ok(actual instanceof Map);
      assert.deepEqual([...actual.keys()].sort(byCodePoint), [...expected.keys()].sort(byCodePoint), `candidates of ${x}`);
      for (const [y, want] of expected) {
        const got = actual.get(y);
        assert.ok(Math.abs(got.aa - want.aa) < 1e-9, `aa(${x}, ${y}) = ${got.aa}, expected ${want.aa}`);
        assert.ok(Math.abs(got.score - want.score) < 1e-9, `score(${x}, ${y}) = ${got.score}, expected ${want.score}`);
        assert.equal(got.linked, want.linked, `linked(${x}, ${y})`);
        assert.deepEqual([...got.shared].sort(byCodePoint), want.shared, `shared(${x}, ${y})`);
      }
    }
  });

  it('never lists the note itself and only reaches two hops', () => {
    const result = adamicAdar(graph, ID.CA);
    assert.equal(result.has(ID.CA), false);
    assert.equal(result.has(ID.OR), false);
    assert.equal(result.has(ID.IA), false);
    const twoHops = new Set(referenceBfs(ID.CA, { depth: 2 }).map((n) => n.id));
    for (const id of result.keys()) assert.ok(twoHops.has(id), id);
  });

  it('adds the link bonus: 1.0 one way, 1.5 both ways, 0 when not linked', () => {
    const fromMira = adamicAdar(graph, ID.MO);
    const both = fromMira.get(ID.AS);
    assert.equal(both.linked, 'both');
    assert.ok(Math.abs(both.score - both.aa - 1.5) < 1e-9);
    const inbound = fromMira.get(ID.H);
    assert.equal(inbound.linked, 'in');
    assert.ok(Math.abs(inbound.score - inbound.aa - 1.0) < 1e-9);
    const fromHome = adamicAdar(graph, ID.H);
    assert.equal(fromHome.get(ID.MO).linked, 'out');
    assert.ok(Math.abs(fromHome.get(ID.MO).score - fromHome.get(ID.MO).aa - 1.0) < 1e-9);
    const unlinked = fromHome.get(ID.CA);
    assert.equal(unlinked.linked, null);
    assert.ok(Math.abs(unlinked.score - unlinked.aa) < 1e-9);
    assert.ok(unlinked.aa > 0);
  });

  it('ranks Spectral Analysis and Signal Noise first for Calibration', () => {
    const ranked = [...adamicAdar(graph, ID.CA)].sort((a, b) => b[1].score - a[1].score || byCodePoint(a[0], b[0]));
    assert.deepEqual(ranked.slice(0, 2).map(([id]) => id).sort(byCodePoint), [ID.SN, ID.SA].sort(byCodePoint));
  });

  it('uses 1 / ln(degree) of each shared neighbour', () => {
    // Star: X and Y share the neighbours S1 (degree 2) and S2 (degree 3, because of Z).
    const g = Graph.build([
      record('X.md', [{ to: 'S1.md' }, { to: 'S2.md' }]),
      record('Y.md', [{ to: 'S1.md' }, { to: 'S2.md' }]),
      record('Z.md', [{ to: 'S2.md' }]),
      record('S1.md', []),
      record('S2.md', []),
    ]);
    const result = adamicAdar(g, 'X.md');
    const y = result.get('Y.md');
    assert.ok(Math.abs(y.aa - (1 / Math.log(2) + 1 / Math.log(3))) < 1e-9);
    assert.equal(y.linked, null);
    assert.deepEqual([...y.shared].sort(), ['S1.md', 'S2.md']);
    const z = result.get('Z.md');
    assert.ok(Math.abs(z.aa - 1 / Math.log(3)) < 1e-9);
    const s1 = result.get('S1.md');
    assert.equal(s1.linked, 'out');
    assert.ok(Math.abs(s1.aa) < 1e-9);
    assert.ok(Math.abs(s1.score - 1.0) < 1e-9);
    assert.equal(adamicAdar(g, 'S1.md').get('X.md').linked, 'in');
  });

  it('returns an empty map for an isolated note', () => {
    assert.equal(adamicAdar(graph, ID.OR).size, 0);
  });
});

describe('edge table sanity', () => {
  it('has 31 edges and the in-degrees of section 17.2', () => {
    assert.equal(EDGES.length, 31);
    for (const key of KEYS) {
      assert.equal(EDGES.filter(([, to]) => to === ID[key]).length, IN_DEGREE[key], key);
    }
  });
});
