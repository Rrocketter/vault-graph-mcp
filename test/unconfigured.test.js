// @ts-check
// A server that found no vault still starts, lists its tools and explains how to fix the setup.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig } from '../src/config.js';
import { buildInstructions } from '../src/instructions.js';
import { closeContext, createContext, createServer, startContext } from '../src/server.js';
import { TOOL_ORDER } from '../src/tools/index.js';
import { exitWatchdog, makeTempDir, silentLog } from './helpers.js';

after(() => exitWatchdog());

const MESSAGE = /^No Obsidian vault is configured and none was found on this machine\. Ask the user for the folder that holds their notes\./;

describe('unconfigured server', () => {
  /** @type {string} */
  let base;
  /** @type {import('../src/server.js').Ctx} */
  let ctx;
  /** @type {Client} */
  let client;
  before(async () => {
    base = await makeTempDir('vgm-unconf-');
    const home = path.join(base, 'home');
    const cwd = path.join(base, 'cwd');
    await fs.mkdir(home);
    await fs.mkdir(cwd);
    const config = await loadConfig([], {}, { cwd, platform: 'darwin', home });
    assert.ok(config.unconfigured);
    ctx = createContext(config, { log: silentLog() });
    await startContext(ctx);
    const server = createServer(ctx);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    client = new Client({ name: 'unconfigured-test', version: '0.0.0' });
    await client.connect(a);
  });
  after(async () => {
    await client.close();
    await closeContext(ctx);
    await fs.rm(base, { recursive: true, force: true });
  });

  it('has no index and no embedding store', () => {
    assert.equal(ctx.index, null);
    assert.equal(ctx.embeddings, null);
  });

  it('lists the ten read tools, the prompts and the overview resource', async () => {
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name), TOOL_ORDER.slice(0, 10));
    assert.equal((await client.listPrompts()).prompts.length, 5);
    assert.deepEqual((await client.listResources()).resources.map((r) => r.uri), ['vault://overview']);
  });

  it('gives the unconfigured instructions', () => {
    const text = String(client.getInstructions());
    assert.equal(text, buildInstructions({ vaultName: '', allowWrite: false, unconfigured: true }));
    assert.match(text, /no vault is configured yet/);
    assert.match(text, /npx -y vault-graph-mcp "\/path\/to\/vault"/);
  });

  it('answers every tool call with VAULT_NOT_CONFIGURED and isError', async () => {
    const calls = {
      vault_overview: {},
      vault_search: { query: 'x' },
      vault_read_note: { note: 'A' },
      vault_list_notes: {},
      vault_links: { note: 'A' },
      vault_neighbors: { note: 'A' },
      vault_subgraph: { note: 'A' },
      vault_find_path: { from: 'A', to: 'B' },
      vault_related_notes: { note: 'A' },
      vault_graph_report: { kind: 'hubs' },
    };
    for (const [name, args] of Object.entries(calls)) {
      const result = /** @type {any} */ (await client.callTool({ name, arguments: args }));
      assert.equal(result.isError, true, name);
      const parsed = JSON.parse(result.content[0].text);
      assert.equal(parsed.error.code, 'VAULT_NOT_CONFIGURED', name);
      assert.match(parsed.error.message, MESSAGE, name);
      assert.deepEqual(parsed.error.tried, ['argument', 'VAULT_GRAPH_VAULT', 'VAULT_PATH', 'cwd', 'obsidian.json'], name);
    }
  });

  it('refuses resource reads with the same message', async () => {
    for (const uri of ['vault://overview', 'vault://note/Home.md']) {
      await assert.rejects(client.readResource({ uri }), (/** @type {any} */ err) => MESSAGE.test(String(err.message).replace(/^MCP error -?\d+: /, '')), uri);
    }
  });

  it('prompts still work, because they hold no vault data', async () => {
    const result = await client.getPrompt({ name: 'vault_tour' });
    assert.equal(result.messages.length, 1);
  });
});
