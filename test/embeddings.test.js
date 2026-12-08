// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { checkEmbeddingsUrl, loadConfig } from '../src/config.js';
import { EmbeddingStore } from '../src/search/embeddings.js';
import { chunkText } from '../src/search/chunk.js';
import { VaultIndex } from '../src/vault/index.js';
import {
  FIXTURE_VAULT,
  copyFixture,
  deadPort,
  exitWatchdog,
  expectCode,
  fakeEmbed,
  keywordEmbed,
  makeConfig,
  makeTempDir,
  makeVault,
  settleEmbeddings,
  silentLog,
  sleep,
  startFakeOllama,
  writeFiles,
} from './helpers.js';
import { ALL_IDS, ID } from './fixture-facts.js';

after(() => exitWatchdog());

/**
 * Open an index and an embedding store on a vault and wait until the background sync settles.
 * @param {string} root
 * @param {Record<string, any>} overrides
 * @param {{ fetch?: typeof fetch, settle?: boolean }} [options]
 */
async function openStore(root, overrides, { fetch: fetchImpl, settle = true } = {}) {
  const config = makeConfig(root, overrides);
  const index = new VaultIndex(config, silentLog());
  await index.start();
  await index.ready;
  const store = new EmbeddingStore(config, silentLog(), fetchImpl ? { fetch: fetchImpl } : {});
  await store.load();
  store.attach(index);
  if (settle) await settleEmbeddings(store);
  return {
    config,
    index,
    store,
    close: async () => {
      await store.close();
      await index.close();
    },
  };
}

/** @param {VaultIndex} index */
const totalChunks = (index) => [...index.notes.values()].reduce((sum, note) => sum + note.chunks.length, 0);
/** @param {ArrayLike<number>} v */
const norm = (v) => Math.sqrt(Array.from(v).reduce((sum, x) => sum + x * x, 0));

describe('EmbeddingStore: background sync against a fake Ollama', () => {
  it('embeds every chunk and reports ready with full coverage', async () => {
    const ollama = await startFakeOllama();
    const env = await openStore(FIXTURE_VAULT, { embeddings: { url: ollama.url } });
    try {
      const chunks = totalChunks(env.index);
      assert.ok(chunks >= 17);
      assert.deepEqual(env.store.status(), { status: 'ready', model: 'nomic-embed-text', coverage: 1 });
      assert.deepEqual(env.store.counts(), { chunks, embedded: chunks });
      assert.equal(ollama.inputs().length, chunks, 'each chunk is sent exactly once');
    } finally {
      await env.close();
      await ollama.close();
    }
  });

  it('sends batches of at most 16 inputs, one request at a time, in the documented shape', async () => {
    const ollama = await startFakeOllama({ delayMs: 15 });
    const env = await openStore(FIXTURE_VAULT, { embeddings: { url: ollama.url } });
    try {
      const requests = ollama.requests;
      assert.ok(requests.length >= 2, 'more than 16 chunks need more than one request');
      assert.equal(ollama.maxInFlight(), 1);
      for (const request of requests) {
        assert.equal(request.method, 'POST');
        assert.equal(request.path, '/api/embed');
        assert.equal(request.body.model, 'nomic-embed-text');
        assert.equal(request.body.truncate, true);
        assert.ok(Array.isArray(request.body.input));
        assert.ok(request.body.input.length >= 1 && request.body.input.length <= 16);
        for (const input of request.body.input) assert.equal(typeof input, 'string');
        assert.equal(request.headers.authorization, undefined);
        assert.equal(request.headers.cookie, undefined);
        assert.match(String(request.headers['content-type']), /application\/json/);
      }
      assert.ok(requests.slice(0, -1).every((r) => r.body.input.length === 16), 'batches are full except the last');
    } finally {
      await env.close();
      await ollama.close();
    }
  });

  it('honours a smaller batch size from the configuration', async () => {
    const ollama = await startFakeOllama();
    const env = await openStore(FIXTURE_VAULT, { embeddings: { url: ollama.url, batchSize: 5 } });
    try {
      assert.ok(ollama.requests.every((r) => r.body.input.length <= 5));
      assert.equal(ollama.requests.length, Math.ceil(totalChunks(env.index) / 5));
    } finally {
      await env.close();
      await ollama.close();
    }
  });

  it('prefixes documents and queries for the nomic model', async () => {
    const ollama = await startFakeOllama();
    const env = await openStore(FIXTURE_VAULT, { embeddings: { url: ollama.url } });
    try {
      for (const input of ollama.inputs()) assert.ok(input.startsWith('search_document: '), input.slice(0, 40));
      const before = ollama.requests.length;
      const vector = await env.store.embedQuery('where is the heliostat');
      assert.ok(vector instanceof Float32Array);
      assert.equal(ollama.requests.length, before + 1);
      assert.deepEqual(ollama.requests[before].body.input, ['search_query: where is the heliostat']);
      assert.equal(ollama.requests[before].body.truncate, true);
    } finally {
      await env.close();
      await ollama.close();
    }
  });

  it('sends no prefix for other models', async () => {
    const ollama = await startFakeOllama({ models: ['plain-embed'] });
    const env = await openStore(FIXTURE_VAULT, { embeddings: { url: ollama.url, model: 'plain-embed' } });
    try {
      assert.deepEqual(env.store.status(), { status: 'ready', model: 'plain-embed', coverage: 1 });
      for (const input of ollama.inputs()) assert.ok(!input.startsWith('search_'), input.slice(0, 40));
      for (const request of ollama.requests) assert.equal(request.body.model, 'plain-embed');
      const before = ollama.requests.length;
      await env.store.embedQuery('plain question');
      assert.deepEqual(ollama.requests[before].body.input, ['plain question']);
    } finally {
      await env.close();
      await ollama.close();
    }
  });

  it('embeds the chunk text: title, heading and body, never the frontmatter', async () => {
    const ollama = await startFakeOllama();
    const env = await openStore(FIXTURE_VAULT, { embeddings: { url: ollama.url } });
    try {
      const inputs = ollama.inputs();
      const expected = [];
      for (const id of ALL_IDS) {
        const note = env.index.notes.get(id);
        const text = await env.index.readText(id);
        for (const chunk of note.chunks) expected.push(`search_document: ${chunkText(text, note, chunk)}`);
      }
      assert.deepEqual([...inputs].sort(), expected.sort());
      assert.ok(inputs.some((input) => input.includes('heliostat')));
      assert.ok(!inputs.some((input) => input.includes('tags: [concept]') || input.includes('role: astronomer')));
      assert.ok(!inputs.some((input) => input.includes('zyxsecretword')), 'ignored notes are never sent');
    } finally {
      await env.close();
      await ollama.close();
    }
  });

  it('normalises every vector to unit length', async () => {
    const ollama = await startFakeOllama({ scale: 7, embed: keywordEmbed, dim: 16 });
    const env = await openStore(FIXTURE_VAULT, { embeddings: { url: ollama.url } });
    try {
      const query = await env.store.embedQuery('heliostat');
      assert.ok(query instanceof Float32Array);
      assert.equal(query.length, 16);
      assert.ok(Math.abs(norm(query) - 1) < 1e-4, `query norm ${norm(query)}`);

      const note = env.index.notes.get(ID.CA);
      const same = await env.store.embedQuery(chunkText(await env.index.readText(ID.CA), note, note.chunks[0]));
      const hits = env.store.search(/** @type {Float32Array} */ (same), { limit: 3 });
      assert.equal(hits[0].id, ID.CA);
      assert.ok(Math.abs(hits[0].score - 1) < 1e-4, `identical text must have cosine 1, got ${hits[0].score}`);
      for (const hit of env.store.search(/** @type {Float32Array} */ (query))) assert.ok(hit.score <= 1 + 1e-4 && hit.score >= -1 - 1e-4);
    } finally {
      await env.close();
      await ollama.close();
    }
  });

  it('does not block: attach returns at once and the status is indexing until the queue drains', async () => {
    const ollama = await startFakeOllama({ delayMs: 120 });
    const config = makeConfig(FIXTURE_VAULT, { embeddings: { url: ollama.url } });
    const index = new VaultIndex(config, silentLog());
    await index.start();
    await index.ready;
    const store = new EmbeddingStore(config, silentLog());
    try {
      await store.load();
      const started = Date.now();
      store.attach(index);
      assert.ok(Date.now() - started < 100, 'attach must not wait for the backend');
      const early = store.status();
      assert.equal(early.status, 'indexing');
      assert.equal(early.model, 'nomic-embed-text');
      assert.ok(/** @type {number} */ (early.coverage) < 1);
      assert.equal(store.counts().embedded, 0);
      assert.equal(index.get('Home').id, ID.H, 'the index stays usable while embedding runs');
      await settleEmbeddings(store);
      assert.equal(store.status().status, 'ready');
    } finally {
      await store.close();
      await index.close();
      await ollama.close();
    }
  });

  it('stops syncing on close', async () => {
    const ollama = await startFakeOllama({ delayMs: 150 });
    const env = await openStore(FIXTURE_VAULT, { embeddings: { url: ollama.url, batchSize: 2 } }, { settle: false });
    await sleep(200);
    await env.close();
    const seen = ollama.requests.length;
    assert.ok(seen < Math.ceil(totalChunks(env.index) / 2), 'close interrupted the queue');
    await sleep(500);
    assert.ok(ollama.requests.length <= seen + 1, 'no new batches after close');
    await ollama.close();
  });
});

describe('EmbeddingStore: search and similar', () => {
  /** @type {Awaited<ReturnType<typeof startFakeOllama>>} */
  let ollama;
  /** @type {Awaited<ReturnType<typeof openStore>>} */
  let env;
  const setup = async () => {
    if (env) return;
    ollama = await startFakeOllama({ embed: keywordEmbed, dim: 16 });
    env = await openStore(FIXTURE_VAULT, { embeddings: { url: ollama.url } });
  };
  after(async () => {
    await env?.close();
    await ollama?.close();
  });

  it('returns the best chunk per note, sorted by score', async () => {
    await setup();
    const vector = /** @type {Float32Array} */ (await env.store.embedQuery('heliostat'));
    const hits = env.store.search(vector);
    assert.equal(hits[0].id, ID.CA);
    assert.ok(hits[0].score > 0.5);
    assert.ok(hits[0].score > hits[1].score + 0.3, 'only one note mentions the query word');
    assert.equal(new Set(hits.map((h) => h.id)).size, hits.length, 'one hit per note');
    assert.equal(hits.length, 17);
    for (let i = 1; i < hits.length; i++) assert.ok(hits[i - 1].score >= hits[i].score);
    for (const hit of hits) {
      assert.ok(env.index.notes.has(hit.id));
      assert.ok(Number.isInteger(hit.chunk) && hit.chunk >= 0 && hit.chunk < env.index.notes.get(hit.id).chunks.length);
      assert.equal(typeof hit.score, 'number');
    }
  });

  it('finds other notes by their own words', async () => {
    await setup();
    for (const [word, id] of /** @type {Array<[string, string]>} */ ([['fog', ID.D2], ['scripts', ID.NJ], ['agenda', ID.TM], ['prototype', ID.TCA]])) {
      const vector = /** @type {Float32Array} */ (await env.store.embedQuery(word));
      assert.equal(env.store.search(vector, { limit: 1 })[0].id, id, word);
    }
  });

  it('applies limit and filter', async () => {
    await setup();
    const vector = /** @type {Float32Array} */ (await env.store.embedQuery('heliostat'));
    assert.equal(env.store.search(vector, { limit: 3 }).length, 3);
    const filtered = env.store.search(vector, { filter: (/** @type {string} */ id) => id !== ID.CA && id.startsWith('Concepts/') });
    assert.deepEqual(filtered.map((h) => h.id).sort(), [ID.SN, ID.SA].sort());
    assert.deepEqual(env.store.search(vector, { filter: () => false }), []);
  });

  it('lists similar notes without the note itself', async () => {
    await setup();
    const similar = env.store.similar(ID.SN);
    assert.ok(similar.length >= 1 && similar.length <= 50);
    assert.ok(!similar.some((hit) => hit.id === ID.SN));
    assert.equal(new Set(similar.map((h) => h.id)).size, similar.length);
    for (let i = 1; i < similar.length; i++) assert.ok(similar[i - 1].score >= similar[i].score);
    const noiseNotes = [ID.TC, ID.CA, ID.SA, ID.GL];
    assert.ok(noiseNotes.includes(similar[0].id), `the closest note shares the word noise, got ${similar[0].id}`);
    assert.equal(env.store.similar(ID.SN, { limit: 2 }).length, 2);
    const onlyPeople = env.store.similar(ID.SN, { filter: (/** @type {string} */ id) => id.startsWith('People/') });
    assert.deepEqual(onlyPeople.map((h) => h.id).sort(), [ID.JW, ID.MO].sort());
  });

  it('returns nothing for a note without a vector', async () => {
    await setup();
    assert.deepEqual(env.store.similar('Not A Note.md'), []);
    assert.deepEqual(env.store.similar('.hidden/Secret.md'), []);
  });
});

describe('EmbeddingStore: cache', () => {
  it('round-trips: a second start makes no embedding request', async () => {
    const vault = await copyFixture();
    const cacheDir = path.join(vault.base, 'cache');
    const ollama = await startFakeOllama({ embed: keywordEmbed, dim: 16 });
    try {
      const first = await openStore(vault.root, { cacheDir, embeddings: { url: ollama.url } });
      const chunks = totalChunks(first.index);
      await first.close();
      const sent = ollama.requests.length;
      assert.ok(sent >= 2);

      const dir = path.join(cacheDir, 'embeddings');
      const names = (await fs.readdir(dir)).sort();
      assert.equal(names.length, 2);
      assert.match(names[0], /^nomic-embed-text-[0-9a-f]{8}\.f32$/);
      assert.match(names[1], /^nomic-embed-text-[0-9a-f]{8}\.json$/);
      assert.equal(names[0].replace('.f32', ''), names[1].replace('.json', ''));
      const meta = JSON.parse(await fs.readFile(path.join(dir, names[1]), 'utf8'));
      assert.equal(meta.schema, 1);
      assert.equal(meta.model, 'nomic-embed-text');
      assert.equal(meta.docPrefix, 'search_document: ');
      assert.equal(meta.dim, 16);
      assert.equal(meta.count, chunks);
      assert.equal(meta.hashes.length, chunks);
      for (const hash of meta.hashes) assert.match(hash, /^[0-9a-f]{24}$/);
      assert.equal((await fs.stat(path.join(dir, names[0]))).size, chunks * 16 * 4);
      if (process.platform !== 'win32') {
        for (const name of names) assert.equal((await fs.stat(path.join(dir, name))).mode & 0o777, 0o600, name);
      }

      const second = await openStore(vault.root, { cacheDir, embeddings: { url: ollama.url } });
      try {
        assert.equal(ollama.requests.length, sent, 'everything came from the cache');
        assert.deepEqual(second.store.status(), { status: 'ready', model: 'nomic-embed-text', coverage: 1 });
        assert.deepEqual(second.store.counts(), { chunks, embedded: chunks });
        const vector = /** @type {Float32Array} */ (await second.store.embedQuery('heliostat'));
        assert.equal(second.store.search(vector, { limit: 1 })[0].id, ID.CA, 'cached vectors are usable');
      } finally {
        await second.close();
      }
    } finally {
      await ollama.close();
      await vault.cleanup();
    }
  });

  it('reuses vectors by content after a rename', async () => {
    const vault = await copyFixture();
    const ollama = await startFakeOllama();
    const env = await openStore(vault.root, { embeddings: { url: ollama.url } });
    try {
      const sent = ollama.requests.length;
      const renamed = 'Concepts/Noise Floor.md';
      await fs.rename(path.join(vault.root, ID.SN), path.join(vault.root, renamed));
      const change = await env.index.refresh([ID.SN, renamed]);
      assert.deepEqual(change.added, [renamed]);
      await settleEmbeddings(env.store);
      assert.equal(ollama.requests.length, sent, 'the renamed note has the same chunk hashes');
      assert.equal(env.store.status().status, 'ready');
      assert.equal(env.store.status().coverage, 1);
      assert.ok(env.store.similar(renamed).length > 0, 'the vector is found under the new id');
      assert.deepEqual(env.store.similar(ID.SN), []);
    } finally {
      await env.close();
      await ollama.close();
      await vault.cleanup();
    }
  });

  it('embeds only new chunks after an edit and after a new note', async () => {
    const vault = await copyFixture();
    const ollama = await startFakeOllama();
    const env = await openStore(vault.root, { embeddings: { url: ollama.url } });
    try {
      const before = ollama.inputs().length;
      await fs.writeFile(path.join(vault.root, ID.OR), 'This page now talks about a zeppelin hangar.\n');
      await env.index.refresh([ID.OR]);
      await settleEmbeddings(env.store);
      const afterEdit = ollama.inputs().slice(before);
      assert.equal(afterEdit.length, 1);
      assert.ok(afterEdit[0].includes('zeppelin hangar'));

      await writeFiles(vault.root, { 'Fresh.md': '# Fresh\n\nA brand new note about a xylophone.\n' });
      await env.index.refresh(['Fresh.md']);
      await settleEmbeddings(env.store);
      const afterAdd = ollama.inputs().slice(before + 1);
      assert.equal(afterAdd.length, 1);
      assert.ok(afterAdd[0].includes('xylophone'));
      assert.equal(env.store.status().coverage, 1);
      assert.deepEqual(env.store.counts(), { chunks: totalChunks(env.index), embedded: totalChunks(env.index) });
    } finally {
      await env.close();
      await ollama.close();
      await vault.cleanup();
    }
  });

  it('drops vectors that no note references when it saves', async () => {
    const vault = await copyFixture();
    const cacheDir = path.join(vault.base, 'cache');
    const ollama = await startFakeOllama();
    const env = await openStore(vault.root, { cacheDir, embeddings: { url: ollama.url } });
    try {
      const removedChunks = env.index.notes.get(ID.AS).chunks.length;
      const before = totalChunks(env.index);
      await fs.rm(path.join(vault.root, ID.AS));
      await env.index.refresh([ID.AS]);
      await settleEmbeddings(env.store);
      assert.deepEqual(env.store.counts(), { chunks: before - removedChunks, embedded: before - removedChunks });
      // A new vector makes sure that a save happens, whatever the store does when nothing was added.
      await writeFiles(vault.root, { 'Replacement.md': 'A short replacement note about a windmill.\n' });
      await env.index.refresh(['Replacement.md']);
      await settleEmbeddings(env.store);
      const expected = before - removedChunks + 1;
      assert.deepEqual(env.store.counts(), { chunks: expected, embedded: expected });
      await env.close();
      const dir = path.join(cacheDir, 'embeddings');
      const names = await fs.readdir(dir);
      const meta = JSON.parse(await fs.readFile(path.join(dir, /** @type {string} */ (names.find((name) => name.endsWith('.json')))), 'utf8'));
      assert.equal(meta.count, expected, 'vectors of the removed note are gone from the cache');
      assert.equal(meta.hashes.length, expected);
      const referenced = new Set([...env.index.notes.values()].flatMap((note) => note.chunks.map((chunk) => chunk.hash)));
      for (const hash of meta.hashes) assert.ok(referenced.has(hash), 'only referenced hashes are saved');
      const f32 = /** @type {string} */ (names.find((name) => name.endsWith('.f32')));
      assert.equal((await fs.stat(path.join(dir, f32))).size, expected * meta.dim * 4);
    } finally {
      await env.close().catch(() => {});
      await ollama.close();
      await vault.cleanup();
    }
  });

  it('saves after a delete alone, so the vectors of a deleted note do not stay in the cache', async () => {
    const vault = await copyFixture();
    const cacheDir = path.join(vault.base, 'cache');
    const ollama = await startFakeOllama();
    const env = await openStore(vault.root, { cacheDir, embeddings: { url: ollama.url } });
    try {
      const dir = path.join(cacheDir, 'embeddings');
      const readMeta = async () => {
        const names = await fs.readdir(dir);
        return JSON.parse(await fs.readFile(path.join(dir, /** @type {string} */ (names.find((name) => name.endsWith('.json')))), 'utf8'));
      };
      const before = totalChunks(env.index);
      assert.equal((await readMeta()).count, before);
      const removed = env.index.notes.get(ID.AS).chunks.map((/** @type {{ hash: string }} */ chunk) => chunk.hash);
      const requests = ollama.requests.length;
      await fs.rm(path.join(vault.root, ID.AS));
      await env.index.refresh([ID.AS]);
      await settleEmbeddings(env.store);
      const meta = await readMeta();
      assert.equal(meta.count, before - removed.length, 'the cache was saved without the deleted note');
      for (const hash of removed) assert.ok(!meta.hashes.includes(hash));
      assert.equal(ollama.requests.length, requests, 'a delete needs no embedding request');
      assert.equal(env.store.status().status, 'ready');
    } finally {
      await env.close().catch(() => {});
      await ollama.close();
      await vault.cleanup();
    }
  });

  it('discards a damaged cache pair and embeds again', async () => {
    const vault = await copyFixture();
    const cacheDir = path.join(vault.base, 'cache');
    const ollama = await startFakeOllama();
    try {
      await (await openStore(vault.root, { cacheDir, embeddings: { url: ollama.url } })).close();
      const dir = path.join(cacheDir, 'embeddings');
      const names = await fs.readdir(dir);
      const f32 = path.join(dir, /** @type {string} */ (names.find((n) => n.endsWith('.f32'))));
      const json = path.join(dir, /** @type {string} */ (names.find((n) => n.endsWith('.json'))));
      const goodJson = await fs.readFile(json, 'utf8');
      const goodF32 = await fs.readFile(f32);

      const damage = [
        async () => fs.writeFile(f32, goodF32.subarray(0, goodF32.length - 4)),
        async () => fs.writeFile(json, 'not json at all'),
        async () => fs.writeFile(json, JSON.stringify({ ...JSON.parse(goodJson), schema: 99 })),
        async () => fs.writeFile(json, JSON.stringify({ ...JSON.parse(goodJson), count: 1 })),
        async () => fs.rm(f32),
      ];
      for (const [i, apply] of damage.entries()) {
        await fs.writeFile(json, goodJson);
        await fs.writeFile(f32, goodF32);
        await apply();
        const sent = ollama.inputs().length;
        const env = await openStore(vault.root, { cacheDir, embeddings: { url: ollama.url } });
        try {
          assert.equal(env.store.status().status, 'ready', `damage ${i}`);
          assert.equal(ollama.inputs().length - sent, totalChunks(env.index), `damage ${i}: everything is embedded again`);
        } finally {
          await env.close();
        }
      }
    } finally {
      await ollama.close();
      await vault.cleanup();
    }
  });

  it('keeps one cache per model', async () => {
    const vault = await copyFixture();
    const cacheDir = path.join(vault.base, 'cache');
    const ollama = await startFakeOllama({ models: ['nomic-embed-text', 'org/other:latest'] });
    try {
      await (await openStore(vault.root, { cacheDir, embeddings: { url: ollama.url } })).close();
      const sent = ollama.requests.length;
      await (await openStore(vault.root, { cacheDir, embeddings: { url: ollama.url, model: 'org/other:latest' } })).close();
      assert.ok(ollama.requests.length > sent, 'another model does not reuse the vectors');
      const names = (await fs.readdir(path.join(cacheDir, 'embeddings'))).sort();
      assert.equal(names.length, 4);
      assert.ok(names.some((name) => /^org_other_latest-[0-9a-f]{8}\.json$/.test(name)), names.join(', '));
      for (const name of names) assert.match(name, /^[A-Za-z0-9._-]+$/);
      const again = ollama.requests.length;
      await (await openStore(vault.root, { cacheDir, embeddings: { url: ollama.url } })).close();
      assert.equal(ollama.requests.length, again, 'the first model still has its cache');
    } finally {
      await ollama.close();
      await vault.cleanup();
    }
  });

  it('clears the store when the backend answers with another vector dimension', async () => {
    const vault = await copyFixture();
    const cacheDir = path.join(vault.base, 'cache');
    const wide = await startFakeOllama({ dim: 16, embed: keywordEmbed });
    const narrow = await startFakeOllama({ dim: 8 });
    try {
      const first = await openStore(vault.root, { cacheDir, embeddings: { url: wide.url } });
      const before = totalChunks(first.index);
      await first.close();

      // Same model name, but the backend now returns 8 numbers per vector. One new note forces a request.
      await writeFiles(vault.root, { 'Dimension Change.md': 'A note that arrives after the model was rebuilt.\n' });
      const second = await openStore(vault.root, { cacheDir, embeddings: { url: narrow.url } });
      try {
        const chunks = totalChunks(second.index);
        assert.equal(chunks, before + 1);
        assert.deepEqual(second.store.status(), { status: 'ready', model: 'nomic-embed-text', coverage: 1 });
        assert.deepEqual(second.store.counts(), { chunks, embedded: chunks });
        assert.equal(new Set(narrow.inputs()).size, chunks, 'every chunk was embedded again with the new dimension');
        const query = /** @type {Float32Array} */ (await second.store.embedQuery('dimension change'));
        assert.equal(query.length, 8);
        const hits = second.store.search(query);
        assert.equal(hits.length, 18, 'vectors of the old dimension are gone, so every note is comparable');
        for (const hit of hits) assert.ok(Number.isFinite(hit.score));
      } finally {
        await second.close();
      }
      const dir = path.join(cacheDir, 'embeddings');
      const names = await fs.readdir(dir);
      const meta = JSON.parse(await fs.readFile(path.join(dir, /** @type {string} */ (names.find((name) => name.endsWith('.json')))), 'utf8'));
      assert.equal(meta.dim, 8);
      assert.equal(meta.count, before + 1);
      assert.equal((await fs.stat(path.join(dir, /** @type {string} */ (names.find((name) => name.endsWith('.f32')))))).size, (before + 1) * 8 * 4);
    } finally {
      await wide.close();
      await narrow.close();
      await vault.cleanup();
    }
  });

  it('finishes the sync when a dimension change stores as many vectors as it clears', async () => {
    /** @type {Record<string, string>} */
    const files = {};
    for (let i = 0; i < 16; i++) files[`Old ${i}.md`] = `Old note number ${i} about topic ${i}.\n`;
    const vault = await makeVault(files);
    const cacheDir = path.join(vault.base, 'cache');
    const wide = await startFakeOllama({ dim: 32 });
    const narrow = await startFakeOllama({ dim: 16 });
    try {
      const first = await openStore(vault.root, { cacheDir, embeddings: { url: wide.url } });
      assert.deepEqual(first.store.counts(), { chunks: 16, embedded: 16 });
      await first.close();
      /** @type {Record<string, string>} */
      const more = {};
      for (let i = 0; i < 16; i++) more[`New ${i}.md`] = `New note number ${i} about subject ${i}.\n`;
      await writeFiles(vault.root, more);
      const second = await openStore(vault.root, { cacheDir, embeddings: { url: narrow.url } });
      try {
        assert.deepEqual(second.store.status(), { status: 'ready', model: 'nomic-embed-text', coverage: 1 });
        assert.deepEqual(second.store.counts(), { chunks: 32, embedded: 32 });
      } finally {
        await second.close();
      }
    } finally {
      await wide.close();
      await narrow.close();
      await vault.cleanup();
    }
  });

  it('works without a cache directory', async () => {
    const ollama = await startFakeOllama();
    const env = await openStore(FIXTURE_VAULT, { cacheDir: null, embeddings: { url: ollama.url } });
    try {
      assert.equal(env.store.status().status, 'ready');
    } finally {
      await env.close();
      await ollama.close();
    }
  });
});

describe('EmbeddingStore: degraded backends', () => {
  it('reports unavailable when nothing listens on the port, and never throws', async () => {
    const port = await deadPort();
    const started = Date.now();
    const env = await openStore(FIXTURE_VAULT, { embeddings: { url: `http://127.0.0.1:${port}` } });
    try {
      const status = env.store.status();
      assert.equal(status.status, 'unavailable');
      assert.equal(status.model, 'nomic-embed-text');
      assert.equal(status.coverage, 0);
      assert.equal(typeof status.reason, 'string');
      assert.ok(/** @type {string} */ (status.reason).length > 0 && /** @type {string} */ (status.reason).length < 300);
      assert.equal(env.store.counts().embedded, 0);
      assert.equal(await env.store.embedQuery('anything'), null);
      assert.deepEqual(env.store.search(new Float32Array(32)), []);
      assert.deepEqual(env.store.similar(ID.CA), []);
      await env.store.idle();
      assert.ok(Date.now() - started < 10000, 'a dead port fails fast');
      assert.equal(env.index.notes.size, 17, 'the index is unaffected');
    } finally {
      await env.close();
    }
  });

  it('reports unavailable with a reason when the model is missing', async () => {
    const ollama = await startFakeOllama({ models: ['some-other-model'] });
    const env = await openStore(FIXTURE_VAULT, { embeddings: { url: ollama.url } });
    try {
      const status = env.store.status();
      assert.equal(status.status, 'unavailable');
      assert.equal(status.coverage, 0);
      assert.match(/** @type {string} */ (status.reason), /nomic-embed-text/, 'the reason names the model to pull');
      assert.equal(await env.store.embedQuery('anything'), null);
      assert.ok(ollama.requests.length >= 1);
    } finally {
      await env.close();
      await ollama.close();
    }
  });

  for (const mode of /** @type {const} */ (['error', 'garbage', 'short'])) {
    it(`reports unavailable when the backend answers with mode "${mode}"`, async () => {
      const ollama = await startFakeOllama({ mode });
      const env = await openStore(FIXTURE_VAULT, { embeddings: { url: ollama.url } });
      try {
        assert.equal(env.store.status().status, 'unavailable');
        assert.equal(typeof env.store.status().reason, 'string');
        assert.ok(env.store.counts().embedded < env.store.counts().chunks);
        const query = await env.store.embedQuery('anything');
        assert.ok(query === null || query instanceof Float32Array);
      } finally {
        await env.close();
        await ollama.close();
      }
    });
  }

  it('refuses to follow a redirect', async () => {
    const target = await startFakeOllama();
    const ollama = await startFakeOllama({ mode: 'redirect', redirectTo: `${target.url}/api/embed` });
    const env = await openStore(FIXTURE_VAULT, { embeddings: { url: ollama.url } });
    try {
      assert.equal(env.store.status().status, 'unavailable');
      assert.equal(await env.store.embedQuery('anything'), null);
      assert.ok(ollama.requests.length >= 1);
      assert.equal(target.requests.length, 0, 'the redirect target is never contacted');
    } finally {
      await env.close();
      await ollama.close();
      await target.close();
    }
  });

  it('gives up on a slow batch after the batch timeout', async () => {
    const ollama = await startFakeOllama({ delayMs: 3000 });
    const started = Date.now();
    const env = await openStore(FIXTURE_VAULT, { embeddings: { url: ollama.url, batchTimeoutMs: 250 } });
    try {
      assert.equal(env.store.status().status, 'unavailable');
      assert.ok(Date.now() - started < 2500, `gave up after ${Date.now() - started} ms`);
    } finally {
      await env.close();
      await ollama.close();
    }
  });

  it('returns null for a slow query after the query timeout', async () => {
    const ollama = await startFakeOllama();
    const env = await openStore(FIXTURE_VAULT, { embeddings: { url: ollama.url, queryTimeoutMs: 250 } });
    try {
      assert.equal(env.store.status().status, 'ready');
      ollama.state.delayMs = 3000;
      const started = Date.now();
      assert.equal(await env.store.embedQuery('slow question'), null);
      assert.ok(Date.now() - started < 2500, `gave up after ${Date.now() - started} ms`);
      ollama.state.delayMs = 0;
    } finally {
      await env.close();
      await ollama.close();
    }
  });

  it('recovers after the backend comes back, on the next index change', async () => {
    const vault = await copyFixture();
    const ollama = await startFakeOllama({ mode: 'error' });
    const env = await openStore(vault.root, { embeddings: { url: ollama.url } });
    try {
      assert.equal(env.store.status().status, 'unavailable');
      ollama.state.mode = 'ok';
      await writeFiles(vault.root, { 'Wake Up.md': 'A change that restarts the background sync.\n' });
      await env.index.refresh(['Wake Up.md']);
      await settleEmbeddings(env.store);
      const status = env.store.status();
      assert.equal(status.status, 'ready');
      assert.equal(status.coverage, 1);
      assert.equal(status.reason, undefined);
      assert.ok((await env.store.embedQuery('awake')) instanceof Float32Array);
    } finally {
      await env.close();
      await ollama.close();
      await vault.cleanup();
    }
  });

  /**
   * An index and a store whose backend is a function, with the clock under test control.
   * Returns null when this Node version cannot mock the clock.
   * @param {import('node:test').TestContext} t
   * @param {Array<'setTimeout'|'Date'>} apis
   */
  async function withMockedClock(t, apis) {
    const backend = { failing: true, calls: 0 };
    const fetchImpl = /** @type {typeof fetch} */ (async (_url, init) => {
      backend.calls += 1;
      if (backend.failing) throw new TypeError('fetch failed');
      const body = JSON.parse(String(init?.body));
      const embeddings = body.input.map((/** @type {string} */ text) => fakeEmbed(text, 8));
      return new Response(JSON.stringify({ embeddings }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const config = makeConfig(FIXTURE_VAULT, { embeddings: { url: 'http://127.0.0.1:9' } });
    const index = new VaultIndex(config, silentLog());
    await index.start();
    await index.ready;
    const store = new EmbeddingStore(config, silentLog(), { fetch: fetchImpl });
    await store.load();
    try {
      t.mock.timers.enable({ apis, now: Date.now() });
    } catch {
      await store.close();
      await index.close();
      return null;
    }
    const close = async () => {
      t.mock.timers.reset();
      await store.close();
      await index.close();
    };
    return { backend, index, store, close };
  }

  it('retries by itself after 30 seconds, then after 60', { timeout: 20000 }, async (t) => {
    const env = await withMockedClock(t, ['setTimeout', 'Date']);
    if (!env) return t.skip('this Node version cannot mock timers and the clock');
    try {
      env.store.attach(env.index);
      await env.store.idle();
      assert.equal(env.store.status().status, 'unavailable');
      const afterFirstFailure = env.backend.calls;
      assert.ok(afterFirstFailure >= 1);

      t.mock.timers.tick(29000);
      await env.store.idle();
      assert.equal(env.backend.calls, afterFirstFailure, 'no retry before 30 seconds');
      t.mock.timers.tick(1500);
      await env.store.idle();
      assert.equal(env.backend.calls, afterFirstFailure + 1, 'one retry after 30 seconds');
      assert.equal(env.store.status().status, 'unavailable');

      t.mock.timers.tick(45000);
      await env.store.idle();
      assert.equal(env.backend.calls, afterFirstFailure + 1, 'the second wait is longer than 45 seconds');
      env.backend.failing = false;
      t.mock.timers.tick(16000);
      await env.store.idle();
      assert.ok(env.backend.calls > afterFirstFailure + 1, 'the next retry comes after 60 seconds');
      assert.deepEqual(env.store.status(), { status: 'ready', model: 'nomic-embed-text', coverage: 1 });
    } finally {
      await env.close();
    }
  });

  it('retries at once when a query arrives after the retry time has passed', { timeout: 20000 }, async (t) => {
    const env = await withMockedClock(t, ['Date']);
    if (!env) return t.skip('this Node version cannot mock the clock');
    try {
      env.store.attach(env.index);
      await env.store.idle();
      assert.equal(env.store.status().status, 'unavailable');
      const failed = env.backend.calls;
      env.backend.failing = false;

      assert.equal(await env.store.embedQuery('too early'), null, 'a known failure is answered at once');
      await env.store.idle();
      assert.equal(env.store.status().status, 'unavailable', 'no retry before the retry time');
      assert.ok(env.backend.calls <= failed + 1);

      t.mock.timers.tick(31000);
      await env.store.embedQuery('after the retry time');
      await env.store.idle();
      assert.equal(env.store.status().status, 'ready', 'the query started a background retry');
      assert.equal(env.store.status().coverage, 1);
      assert.ok((await env.store.embedQuery('now it works')) instanceof Float32Array);
    } finally {
      await env.close();
    }
  });

  it('keeps earlier vectors when the backend fails later', async () => {
    const vault = await copyFixture();
    const ollama = await startFakeOllama({ embed: keywordEmbed, dim: 16 });
    const env = await openStore(vault.root, { embeddings: { url: ollama.url } });
    try {
      assert.equal(env.store.status().status, 'ready');
      ollama.state.mode = 'error';
      await writeFiles(vault.root, { 'Later.md': 'Written while the backend is down.\n' });
      await env.index.refresh(['Later.md']);
      await settleEmbeddings(env.store);
      const status = env.store.status();
      assert.equal(status.status, 'unavailable');
      assert.ok(/** @type {number} */ (status.coverage) > 0.9 && /** @type {number} */ (status.coverage) < 1);
      assert.ok(env.store.similar(ID.SN).length > 0, 'vectors from before the failure still work');
    } finally {
      await env.close();
      await ollama.close();
      await vault.cleanup();
    }
  });
});

describe('EmbeddingStore: disabled', () => {
  it('makes no request at all and reports disabled', async () => {
    const ollama = await startFakeOllama();
    const env = await openStore(FIXTURE_VAULT, { embeddings: { url: ollama.url, enabled: false } });
    try {
      assert.deepEqual(env.store.status(), { status: 'disabled' });
      assert.equal(await env.store.embedQuery('anything'), null);
      assert.deepEqual(env.store.search(new Float32Array(32)), []);
      assert.deepEqual(env.store.similar(ID.CA), []);
      assert.equal(env.store.counts().embedded, 0);
      await env.store.idle();
      await sleep(100);
      assert.equal(ollama.requests.length, 0);
    } finally {
      await env.close();
      await ollama.close();
    }
  });

  it('never calls fetch when disabled, and writes no embedding cache', async () => {
    const base = await makeTempDir();
    let calls = 0;
    const spy = /** @type {typeof fetch} */ (async () => {
      calls += 1;
      throw new Error('fetch must not be called');
    });
    const env = await openStore(FIXTURE_VAULT, { cacheDir: path.join(base, 'cache'), embeddings: { enabled: false } }, { fetch: spy });
    try {
      await env.store.embedQuery('anything');
      await env.store.idle();
    } finally {
      await env.close();
    }
    assert.equal(calls, 0);
    const written = await fs.readdir(path.join(base, 'cache', 'embeddings')).catch(() => []);
    assert.deepEqual(written, []);
    await fs.rm(base, { recursive: true, force: true });
  });
});

describe('EmbeddingStore: request options', () => {
  it('uses the injected fetch with redirect "error", a timeout signal and no credentials', async () => {
    /** @type {Array<{ url: string, init: any }>} */
    const seen = [];
    const spy = /** @type {typeof fetch} */ (async (input, init) => {
      seen.push({ url: String(input), init });
      const body = JSON.parse(String(init?.body));
      const embeddings = body.input.map((/** @type {string} */ text) => fakeEmbed(text, 8));
      return new Response(JSON.stringify({ embeddings }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const env = await openStore(FIXTURE_VAULT, { embeddings: { url: 'http://127.0.0.1:9' } }, { fetch: spy });
    try {
      assert.equal(env.store.status().status, 'ready');
      await env.store.embedQuery('question');
      assert.ok(seen.length >= 3);
      for (const { url, init } of seen) {
        assert.equal(url, 'http://127.0.0.1:9/api/embed');
        assert.equal(init.method, 'POST');
        assert.equal(init.redirect, 'error');
        assert.ok(init.signal instanceof AbortSignal);
        assert.notEqual(init.credentials, 'include');
        const headers = new Headers(init.headers);
        assert.equal(headers.get('authorization'), null);
        assert.equal(headers.get('cookie'), null);
        const body = JSON.parse(init.body);
        assert.deepEqual(Object.keys(body).sort(), ['input', 'model', 'truncate']);
      }
    } finally {
      await env.close();
    }
  });

  it('joins the endpoint path onto a base URL with a trailing slash', async () => {
    const ollama = await startFakeOllama();
    const env = await openStore(FIXTURE_VAULT, { embeddings: { url: `${ollama.url}/` } });
    try {
      assert.equal(env.store.status().status, 'ready');
      assert.ok(ollama.requests.every((r) => r.path === '/api/embed'));
    } finally {
      await env.close();
      await ollama.close();
    }
  });
});

describe('checkEmbeddingsUrl', () => {
  const loopback = [
    'http://127.0.0.1:11434',
    'http://127.0.0.1',
    'https://127.0.0.1:8443',
    'http://localhost:11434',
    'https://localhost',
    'http://LOCALHOST:11434',
    'http://[::1]:11434',
    'http://127.1.2.3:11434',
    'http://127.255.255.254',
    'http://2130706433:11434',
    'http://0x7f.0.0.1:11434',
    'http://127.1:11434',
    'http://127.0.0.1:11434/some/base/',
  ];
  const remote = [
    'http://example.com:11434',
    'https://example.com',
    'http://0.0.0.0:11434',
    'http://localhost.:11434',
    'http://localhost.example.com',
    'http://127.0.0.1.example.com:11434',
    'http://127.0.0.1.nip.io',
    'http://192.168.1.10:11434',
    'http://10.0.0.5:11434',
    'http://169.254.169.254',
    'http://128.0.0.1',
    'http://[::ffff:127.0.0.1]:11434',
    'http://[::]:11434',
    'http://[fe80::1]:11434',
    'http://mylocalhost:11434',
  ];
  const always = [
    'ftp://127.0.0.1',
    'file:///etc/passwd',
    'ws://localhost:11434',
    'javascript:alert(1)',
    'http://user:secret@127.0.0.1:11434',
    'http://user@localhost:11434',
    'not a url',
    '',
    '//127.0.0.1:11434',
    '127.0.0.1:11434',
  ];

  it('accepts loopback URLs and returns a URL object', () => {
    for (const value of loopback) {
      const url = checkEmbeddingsUrl(value, false);
      assert.ok(url instanceof URL, value);
      assert.ok(['http:', 'https:'].includes(url.protocol), value);
    }
    assert.equal(checkEmbeddingsUrl('http://2130706433:11434', false).hostname, '127.0.0.1');
  });

  it('rejects every other host unless remote embeddings are allowed', async () => {
    for (const value of remote) {
      await expectCode(() => checkEmbeddingsUrl(value, false), 'INVALID_ARGUMENT');
      assert.ok(checkEmbeddingsUrl(value, true) instanceof URL, value);
    }
  });

  it('rejects other protocols, credentials and malformed URLs even when remote is allowed', async () => {
    for (const value of always) {
      await expectCode(() => checkEmbeddingsUrl(value, false), 'INVALID_ARGUMENT');
      await expectCode(() => checkEmbeddingsUrl(value, true), 'INVALID_ARGUMENT');
    }
    await expectCode(() => checkEmbeddingsUrl('http://user:secret@example.com', true), 'INVALID_ARGUMENT');
  });

  it('is enforced by loadConfig', async () => {
    const env = { HOME: await makeTempDir() };
    try {
      await expectCode(loadConfig([FIXTURE_VAULT, '--no-cache', '--ollama-url', 'http://example.com:11434'], env), 'INVALID_ARGUMENT');
      await expectCode(loadConfig([FIXTURE_VAULT, '--no-cache'], { ...env, VAULT_GRAPH_OLLAMA_URL: 'http://192.168.1.10:11434' }), 'INVALID_ARGUMENT');
      await expectCode(loadConfig([FIXTURE_VAULT, '--no-cache', '--ollama-url', 'http://0.0.0.0:11434'], env), 'INVALID_ARGUMENT');
      const allowed = await loadConfig([FIXTURE_VAULT, '--no-cache', '--ollama-url', 'http://example.com:11434', '--allow-remote-embeddings'], env);
      assert.equal(allowed.embeddings.allowRemote, true);
      assert.equal(allowed.embeddings.enabled, true);
      const local = await loadConfig([FIXTURE_VAULT, '--no-cache', '--ollama-url', 'http://localhost:9999'], env);
      assert.equal(new URL(local.embeddings.url).port, '9999');
      assert.equal(local.embeddings.allowRemote, false);
    } finally {
      await fs.rm(env.HOME, { recursive: true, force: true });
    }
  });
});
