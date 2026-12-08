// @ts-check
// Performance targets of SPEC section 15 on a generated vault, with a 2x margin.
// Set VGM_SKIP_PERF=1 to skip this file, for example on a slow or shared machine.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { VaultIndex } from '../src/vault/index.js';
import { callRaw, closeCtx, connectClient, exitWatchdog, makeConfig, makeTempDir, openContext, seededRandom, silentLog } from './helpers.js';

after(() => exitWatchdog());

const SKIP = process.env.VGM_SKIP_PERF === '1' ? 'VGM_SKIP_PERF=1' : false;
const NOTES = 5000;
const FOLDERS = 50;
const MARGIN = 2;
const TARGET = { coldBuildMs: 5000, warmStartMs: 1500, refreshMs: 100, sweepMs: 150, graphToolMs: 30, searchMs: 50 };

const SYLLABLES = ['ka', 'lo', 'mi', 'ren', 'tu', 'vas', 'el', 'dor', 'fin', 'gal', 'hex', 'jun', 'pra', 'quo', 'sil', 'tam', 'ur', 'wen', 'yor', 'zet'];

/**
 * A fixed vocabulary of invented words.
 * @param {() => number} random
 * @param {number} size
 */
function vocabulary(random, size) {
  const words = new Set();
  while (words.size < size) {
    let word = '';
    const parts = 2 + Math.floor(random() * 3);
    for (let i = 0; i < parts; i++) word += SYLLABLES[Math.floor(random() * SYLLABLES.length)];
    words.add(word);
  }
  return [...words];
}

/**
 * Write `count` notes of about 2 KB with about 8 links each. The same seed gives the same vault.
 * @param {string} root
 * @param {number} count
 * @param {number} seed
 * @returns {Promise<string[]>} note ids
 */
async function generateVault(root, count, seed) {
  const random = seededRandom(seed);
  const words = vocabulary(random, 2500);
  const pick = () => words[Math.floor(random() * words.length)];
  const pad = (/** @type {number} */ n, /** @type {number} */ width) => String(n).padStart(width, '0');
  const names = Array.from({ length: count }, (_, i) => `Note ${pad(i, 4)} ${pick()} ${pick()}`);
  const ids = names.map((name, i) => `Area ${pad(i % FOLDERS, 2)}/${name}.md`);
  for (let f = 0; f < FOLDERS; f++) await fs.mkdir(path.join(root, `Area ${pad(f, 2)}`), { recursive: true });

  /** @type {Array<Promise<void>>} */
  let batch = [];
  for (let i = 0; i < count; i++) {
    const lines = ['---', `tags: [area/${pad(i % FOLDERS, 2)}, ${pick()}]`, `status: ${['open', 'active', 'done'][i % 3]}`, `rank: ${i}`, '---', `# ${names[i]}`, ''];
    for (let section = 0; section < 4; section++) {
      lines.push(`## ${pick()} ${pick()}`, '');
      for (let paragraph = 0; paragraph < 2; paragraph++) {
        const sentence = [];
        for (let w = 0; w < 28; w++) sentence.push(pick());
        const target = names[Math.floor(random() * count)];
        sentence.splice(Math.floor(random() * sentence.length), 0, random() < 0.2 ? `[[${target}|${pick()}]]` : `[[${target}]]`);
        lines.push(`${sentence.join(' ')}.`, '');
      }
    }
    if (i % 10 === 0) lines.push(`Loose end: [[Unwritten ${pick()} ${pad(i % 400, 3)}]] #${pick()}`, '');
    batch.push(fs.writeFile(path.join(root, ids[i]), lines.join('\n')));
    if (batch.length === 200) {
      await Promise.all(batch);
      batch = [];
    }
  }
  await Promise.all(batch);
  return ids;
}

/**
 * @param {number} runs
 * @param {() => Promise<unknown>|unknown} fn
 * @returns {Promise<number>} best time in milliseconds
 */
async function best(runs, fn) {
  let fastest = Infinity;
  for (let i = 0; i < runs; i++) {
    const started = performance.now();
    await fn();
    fastest = Math.min(fastest, performance.now() - started);
  }
  return fastest;
}

describe('performance on a 5000 note vault', { skip: SKIP }, () => {
  /** @type {string} */
  let base;
  /** @type {string} */
  let root;
  /** @type {string} */
  let cacheDir;
  /** @type {string[]} */
  let ids;
  /** @type {{ notes: number, edges: number, unresolved: number }} */
  let coldFacts;

  before(async () => {
    base = await makeTempDir('vgm-perf-');
    root = path.join(base, 'vault');
    cacheDir = path.join(base, 'cache');
    await fs.mkdir(root);
    ids = await generateVault(root, NOTES, 20310301);
  });
  after(async () => {
    if (base) await fs.rm(base, { recursive: true, force: true, maxRetries: 3 });
  });

  it('generates the same vault for the same seed', async () => {
    const other = await makeTempDir('vgm-perf-seed-');
    try {
      const again = await generateVault(other, 60, 20310301);
      const third = await makeTempDir('vgm-perf-seed-');
      try {
        const once = await generateVault(third, 60, 20310301);
        assert.deepEqual(again, once);
        for (const id of again.slice(0, 10)) {
          assert.equal(await fs.readFile(path.join(other, id), 'utf8'), await fs.readFile(path.join(third, id), 'utf8'), id);
        }
      } finally {
        await fs.rm(third, { recursive: true, force: true });
      }
    } finally {
      await fs.rm(other, { recursive: true, force: true });
    }
    const sample = await fs.readFile(path.join(root, ids[123]), 'utf8');
    assert.ok(sample.length > 1500 && sample.length < 3500, `note size ${sample.length}`);
    assert.equal((sample.match(/\[\[/g) ?? []).length, 8);
  });

  /**
   * Time one index start. Other test files run at the same time and compete for the processor,
   * so a slow attempt is repeated: the target holds when one of three attempts meets it.
   * @param {Record<string, any>} overrides
   * @param {number} limitMs
   * @param {(index: VaultIndex) => void} check
   * @returns {Promise<number>} the best time in milliseconds
   */
  async function timeStart(overrides, limitMs, check) {
    let fastest = Infinity;
    for (let attempt = 0; attempt < 3 && fastest >= limitMs; attempt++) {
      const index = new VaultIndex(makeConfig(root, overrides), silentLog());
      const started = performance.now();
      await index.start();
      await index.ready;
      fastest = Math.min(fastest, performance.now() - started);
      try {
        check(index);
      } finally {
        await index.close();
      }
    }
    return fastest;
  }

  it(`builds cold in under ${(TARGET.coldBuildMs * MARGIN) / 1000} s`, async (t) => {
    const elapsed = await timeStart({ cacheDir: null }, TARGET.coldBuildMs * MARGIN, (index) => {
      const stats = index.stats();
      assert.equal(stats.vault.notes, NOTES);
      assert.equal(stats.index.from_cache, 0);
      assert.ok(stats.links.edges > NOTES * 6, `edges: ${stats.links.edges}`);
      assert.ok(stats.links.unresolved_targets > 100);
      coldFacts = { notes: stats.vault.notes, edges: stats.links.edges, unresolved: stats.links.unresolved_targets };
    });
    t.diagnostic(`cold build: ${Math.round(elapsed)} ms (target ${TARGET.coldBuildMs} ms, limit ${TARGET.coldBuildMs * MARGIN} ms)`);
    assert.ok(elapsed < TARGET.coldBuildMs * MARGIN, `cold build took ${Math.round(elapsed)} ms`);
  });

  it(`starts warm from the cache in under ${(TARGET.warmStartMs * MARGIN) / 1000} s`, async (t) => {
    assert.ok(coldFacts, 'the cold build ran first');
    // This start writes the cache. It is not timed.
    const writer = new VaultIndex(makeConfig(root, { cacheDir }), silentLog());
    await writer.start();
    await writer.ready;
    await writer.close();
    const elapsed = await timeStart({ cacheDir }, TARGET.warmStartMs * MARGIN, (index) => {
      const stats = index.stats();
      assert.equal(stats.index.from_cache, NOTES, 'every note comes from the cache');
      assert.deepEqual({ notes: stats.vault.notes, edges: stats.links.edges, unresolved: stats.links.unresolved_targets }, coldFacts, 'the warm index equals the cold one');
    });
    t.diagnostic(`warm start: ${Math.round(elapsed)} ms (target ${TARGET.warmStartMs} ms, limit ${TARGET.warmStartMs * MARGIN} ms)`);
    assert.ok(elapsed < TARGET.warmStartMs * MARGIN, `warm start took ${Math.round(elapsed)} ms`);
  });

  it('refreshes one file, sweeps, and answers tools within the targets', async (t) => {
    const ctx = await openContext(root, { cacheDir, maxOutputChars: 24000 });
    const client = await connectClient(ctx);
    try {
      assert.equal(ctx.index.notes.size, NOTES);
      const target = ids[2500];
      const original = await fs.readFile(path.join(root, target), 'utf8');

      let round = 0;
      const refresh = await best(5, async () => {
        round += 1;
        await fs.writeFile(path.join(root, target), `${original}\nEdit ${round}: now see [[${path.posix.basename(ids[round], '.md')}]].\n`);
        const change = await ctx.index.refresh([target]);
        assert.deepEqual(change.modified, [target]);
      });
      t.diagnostic(`refresh of one file: ${refresh.toFixed(1)} ms (target ${TARGET.refreshMs} ms)`);
      assert.ok(refresh < TARGET.refreshMs * MARGIN, `refresh of one file took ${refresh.toFixed(1)} ms`);
      await fs.writeFile(path.join(root, target), original);
      await ctx.index.refresh([target]);

      const generation = ctx.index.generation;
      const sweep = await best(5, async () => {
        const change = await ctx.index.sweep();
        assert.deepEqual([change.added, change.modified, change.removed], [[], [], []], 'nothing changed');
      });
      assert.equal(ctx.index.generation, generation, 'a sweep without changes does not bump the generation');
      t.diagnostic(`sweep without changes: ${sweep.toFixed(1)} ms (target ${TARGET.sweepMs} ms)`);
      assert.ok(sweep < TARGET.sweepMs * MARGIN, `sweep without changes took ${sweep.toFixed(1)} ms`);

      const hub = /** @type {any} */ (JSON.parse((await callRaw(client, 'vault_graph_report', { kind: 'hubs', limit: 1 })).content[0].text)).items[0].id;
      /** @type {Array<[string, Record<string, unknown>]>} */
      const graphCalls = [
        ['vault_links', { note: hub, direction: 'in' }],
        ['vault_links', { note: hub, direction: 'out' }],
        ['vault_links', { note: hub }],
        ['vault_neighbors', { note: hub, depth: 2, limit: 200 }],
        ['vault_find_path', { from: ids[10], to: ids[4990] }],
        ['vault_subgraph', { note: hub, depth: 2 }],
        ['vault_graph_report', { kind: 'no_backlinks' }],
        ['vault_graph_report', { kind: 'unresolved_links' }],
        ['vault_graph_report', { kind: 'hubs', limit: 100 }],
        ['vault_list_notes', { tag: 'area/07' }],
        ['vault_list_notes', { property: 'rank', property_op: 'gte', property_value: '4000' }],
        ['vault_list_notes', { folder: 'Area 03', sort: 'size' }],
        ['vault_related_notes', { note: hub }],
        ['vault_overview', {}],
      ];
      let slowest = 0;
      for (const [tool, args] of graphCalls) {
        const elapsed = await best(5, async () => {
          const result = await callRaw(client, tool, args);
          assert.notEqual(result.isError, true, `${tool}: ${result.content[0].text.slice(0, 200)}`);
          assert.ok(result.content[0].text.length <= 24000);
        });
        slowest = Math.max(slowest, elapsed);
        assert.ok(elapsed < TARGET.graphToolMs * MARGIN, `${tool} took ${elapsed.toFixed(1)} ms`);
      }
      t.diagnostic(`slowest graph or note tool: ${slowest.toFixed(1)} ms (target ${TARGET.graphToolMs} ms)`);

      const query = path.posix.basename(ids[321], '.md').split(' ').slice(2).join(' ');
      await callRaw(client, 'vault_search', { query: 'warm up the keyword index' });
      const search = await best(5, async () => {
        const result = await callRaw(client, 'vault_search', { query, mode: 'keyword' });
        assert.notEqual(result.isError, true);
        assert.ok(JSON.parse(result.content[0].text).total >= 1);
      });
      t.diagnostic(`BM25 search: ${search.toFixed(1)} ms (target ${TARGET.searchMs} ms)`);
      assert.ok(search < TARGET.searchMs * MARGIN, `BM25 search took ${search.toFixed(1)} ms`);
    } finally {
      await client.close();
      await closeCtx(ctx);
    }
  });
});
