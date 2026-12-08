// @ts-check
// Calls an agent is likely to make: loose argument types, words with another ending, a wrong vault path.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { Bm25Index, buildDoc, stem } from '../src/search/bm25.js';
import { closeContext, createContext, createServer, startContext } from '../src/server.js';
import { callError, callJson, closeCtx, connectClient, exitWatchdog, makeTempDir, makeVault, openContext, silentLog } from './helpers.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

after(() => exitWatchdog());

describe('stem and variants', () => {
  it('relates plural and verb endings', () => {
    assert.equal(stem('tides'), stem('tide'));
    assert.equal(stem('heliostats'), stem('heliostat'));
    assert.equal(stem('studies'), stem('study'));
    assert.equal(stem('running'), stem('run'));
    assert.notEqual(stem('tidal'), stem('tide'));
    assert.equal(stem('bus'), 'bus');
  });

  it('widens only a term that no note contains', () => {
    const index = new Bm25Index();
    index.add('a.md', buildDoc({ name: 'a', body: 'the tide clock and a heliostat' }));
    index.add('b.md', buildDoc({ name: 'b', body: 'tides come and go' }));
    assert.deepEqual(index.variants('tide'), [], 'an indexed term is left alone');
    assert.deepEqual(index.variants('tides'), [], 'tides is indexed by b.md');
    assert.deepEqual(index.variants('heliostats'), ['heliostat']);
    assert.deepEqual(index.variants('heliost'), ['heliostat'], 'prefix of a longer word');
    assert.deepEqual(index.variants('zzzz'), []);
    assert.deepEqual(index.variants('he'), [], 'too short');
    index.remove('a.md');
    assert.deepEqual(index.variants('heliostats'), [], 'the vocabulary follows the index');
  });
});

describe('agent input', () => {
  /** @type {any} */
  let ctx;
  /** @type {Client} */
  let client;
  /** @type {{ root: string, cleanup: () => Promise<void> }} */
  let vault;
  before(async () => {
    vault = await makeVault({
      'Tide Clock.md': '---\npriority: 2\ndone: true\ntags: [project]\n---\n# Tide Clock\nA heliostat tracks the sun.\n',
      'Other.md': '---\npriority: 3\n---\nNothing here.\n',
    });
    ctx = await openContext(vault.root);
    client = await connectClient(ctx);
  });
  after(async () => {
    await client.close();
    await closeCtx(ctx);
    await vault.cleanup();
  });

  it('search finds a word with another ending and says so', async () => {
    const found = await callJson(client, 'vault_search', { query: 'heliostats', mode: 'keyword' });
    assert.equal(found.total, 1);
    assert.deepEqual(found.also_matched, { heliostats: ['heliostat'] });
    assert.equal(found.hint, undefined);
  });

  it('search gives a hint when nothing matches', async () => {
    const none = await callJson(client, 'vault_search', { query: 'qqqqzzzz', mode: 'keyword' });
    assert.equal(none.total, 0);
    assert.match(none.hint, /singular or a stem/);
  });

  it('accepts a number or a boolean as property_value', async () => {
    const two = await callJson(client, 'vault_list_notes', { property: 'priority', property_value: 2 });
    assert.deepEqual(two.items.map((/** @type {any} */ i) => i.id), ['Tide Clock.md']);
    const yes = await callJson(client, 'vault_list_notes', { property: 'done', property_value: true });
    assert.deepEqual(yes.items.map((/** @type {any} */ i) => i.id), ['Tide Clock.md']);
  });

  it('accepts one tag as a string and numbers as text', async () => {
    const found = await callJson(client, 'vault_search', { query: 'heliostat', tags: 'project', limit: '5', mode: 'keyword' });
    assert.equal(found.total, 1);
    const listed = await callJson(client, 'vault_list_notes', { limit: '1' });
    assert.equal(listed.items.length, 1);
  });

  it('accepts "true" and "false" for a flag', async () => {
    const links = await callJson(client, 'vault_links', { note: 'Tide Clock', context: 'false' });
    assert.ok(links);
    const bad = await callError(client, 'vault_links', { note: 'Tide Clock', context: 'maybe' });
    assert.equal(bad.code, 'PROTOCOL');
  });
});

describe('a wrong vault path', () => {
  it('starts without a vault and names the path in the error and the instructions', async () => {
    const base = await makeTempDir('vgm-wrongpath-');
    const missing = path.join(base, 'Typo Vault');
    try {
      const config = await loadConfig([missing], {}, { cwd: base, platform: 'darwin', home: base });
      assert.ok(config.unconfigured?.problem?.includes('Typo Vault'));
      const ctx = createContext(config, { log: silentLog() });
      await startContext(ctx);
      const server = createServer(ctx);
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.connect(b);
      const client = new Client({ name: 'wrongpath-test', version: '0.0.0' });
      await client.connect(a);
      assert.match(String(client.getInstructions()), /Problem: vault path ".*Typo Vault" does not exist/);
      const error = await callError(client, 'vault_overview', {});
      assert.equal(error.code, 'VAULT_NOT_CONFIGURED');
      assert.match(error.message, /Typo Vault/);
      await client.close();
      await closeContext(ctx);
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });
});
