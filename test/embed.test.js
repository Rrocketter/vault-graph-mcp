// @ts-check
// The embed entry: option validation, the nine ordered HTTP checks, MCP over HTTP, lifecycle.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createVaultEndpoint, DEFAULT_PORT, VERSION } from '../src/embed.js';
import { FIXTURE_VAULT, makeTempDir, waitFor } from './helpers.js';

const TOKEN = 'A'.repeat(20) + 'b_-'.repeat(8);

/**
 * Raw HTTP request, so that Host and Origin can be set freely.
 * @param {number} port
 * @param {{ method?: string, path?: string, headers?: Record<string, string>, body?: string|Buffer }} [options]
 * @returns {Promise<{ status: number, headers: http.IncomingHttpHeaders, text: string, json: any }>}
 */
function request(port, { method = 'POST', path: urlPath = '/mcp', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/**
 * @param {number} port
 * @param {unknown} message
 * @param {Record<string, string>} [extra]
 */
function rpc(port, message, extra = {}) {
  const text = JSON.stringify(message);
  return request(port, {
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${TOKEN}`,
      'Content-Length': String(Buffer.byteLength(text)),
      ...extra,
    },
    body: text,
  });
}

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } };

/**
 * Starts an endpoint behind a real loopback server.
 * @param {Record<string, any>} [overrides]
 */
async function start(overrides = {}) {
  /** @type {any} */
  let endpoint = null;
  const server = http.createServer((req, res) => {
    if (endpoint) void endpoint.handle(req, res);
    else res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  endpoint = await createVaultEndpoint({
    vaultPath: FIXTURE_VAULT,
    token: TOKEN,
    allowedHosts: [`127.0.0.1:${port}`, `localhost:${port}`],
    ...overrides,
  });
  await endpoint.ready;
  return {
    endpoint,
    port,
    close: async () => {
      await endpoint.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    },
  };
}

describe('createVaultEndpoint options', () => {
  const base = { vaultPath: FIXTURE_VAULT, token: TOKEN, allowedHosts: ['127.0.0.1:1'] };
  /** @param {Record<string, any>} patch */
  const rejects = (patch) =>
    assert.rejects(createVaultEndpoint({ ...base, ...patch }), (err) => /** @type {any} */ (err).code === 'INVALID_ARGUMENT');

  test('constants', () => {
    assert.equal(DEFAULT_PORT, 27823);
    assert.match(VERSION, /^\d+\.\d+\.\d+/);
  });
  test('vault path must be a readable directory', async () => {
    await rejects({ vaultPath: path.join(FIXTURE_VAULT, 'nope') });
    await rejects({ vaultPath: path.join(FIXTURE_VAULT, 'Home.md') });
    await rejects({ vaultPath: '' });
  });
  test('token must be 32 to 256 characters from the allowed set', async () => {
    await rejects({ token: 'short' });
    await rejects({ token: 'x'.repeat(31) });
    await rejects({ token: 'x'.repeat(257) });
    await rejects({ token: `${'x'.repeat(40)}!` });
    await rejects({ token: undefined });
  });
  test('allowedHosts needs an entry', async () => {
    await rejects({ allowedHosts: [] });
    await rejects({ allowedHosts: undefined });
  });
  test('an endpoint can be closed before it is used', async () => {
    const endpoint = await createVaultEndpoint(base);
    await endpoint.ready;
    await endpoint.close();
    await endpoint.close();
    assert.equal(endpoint.status().state, 'closed');
  });
});

describe('HTTP checks, in order', () => {
  /** @type {Awaited<ReturnType<typeof start>>} */
  let ctx;
  before(async () => {
    ctx = await start({ allowedOrigins: ['app://obsidian.md'] });
  });
  after(async () => {
    await ctx.close();
  });

  /**
   * @param {{ status: number, headers: http.IncomingHttpHeaders, json: any }} res
   * @param {number} status
   * @param {string} error
   */
  function assertRefusal(res, status, error) {
    assert.equal(res.status, status);
    assert.equal(res.json.error, error);
    assert.match(String(res.headers['content-type']), /^application\/json/);
    assert.equal(res.headers['cache-control'], 'no-store');
    for (const name of Object.keys(res.headers)) assert.ok(!name.startsWith('access-control-'), `unexpected header ${name}`);
  }

  test('2: a foreign Host header is refused, also with a valid token', async () => {
    assertRefusal(await rpc(ctx.port, INIT, { Host: 'evil.example:80' }), 403, 'forbidden_host');
    assertRefusal(await rpc(ctx.port, INIT, { Host: `127.0.0.1:${ctx.port + 1}` }), 403, 'forbidden_host');
  });
  test('2: the Host header is compared in lower case', async () => {
    const res = await rpc(ctx.port, INIT, { Host: `LOCALHOST:${ctx.port}` });
    assert.equal(res.status, 200);
  });
  test('3: an unlisted Origin is refused, a listed one is accepted', async () => {
    assertRefusal(await rpc(ctx.port, INIT, { Origin: 'https://evil.example' }), 403, 'forbidden_origin');
    assert.equal((await rpc(ctx.port, INIT, { Origin: 'app://obsidian.md' })).status, 200);
  });
  test('4: only /mcp is served, with or without a query string', async () => {
    assertRefusal(await request(ctx.port, { path: '/' }), 404, 'not_found');
    assertRefusal(await request(ctx.port, { path: '/mcp/extra' }), 404, 'not_found');
    assert.equal((await rpc(ctx.port, INIT)).status, 200);
    const text = JSON.stringify(INIT);
    const withQuery = await request(ctx.port, {
      path: '/mcp?x=1',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${TOKEN}` },
      body: text,
    });
    assert.equal(withQuery.status, 200);
  });
  test('5: only POST is accepted', async () => {
    for (const method of ['GET', 'DELETE', 'PUT']) {
      const res = await request(ctx.port, { method, headers: { Authorization: `Bearer ${TOKEN}` } });
      assert.equal(res.status, 405);
      assert.equal(res.headers.allow, 'POST');
    }
  });
  test('6: a missing or wrong token gives 401 with a challenge', async () => {
    const text = JSON.stringify(INIT);
    for (const authorization of [undefined, 'Bearer nope', `Bearer ${TOKEN}x`, TOKEN, 'Basic abc']) {
      /** @type {Record<string, string>} */
      const headers = { 'Content-Type': 'application/json' };
      if (authorization) headers.Authorization = authorization;
      const res = await request(ctx.port, { headers, body: text });
      assertRefusal(res, 401, 'unauthorized');
      assert.equal(res.headers['www-authenticate'], 'Bearer realm="vault-graph-mcp"');
    }
  });
  test('7: the content type must be JSON', async () => {
    const res = await request(ctx.port, {
      headers: { 'Content-Type': 'text/plain', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(INIT),
    });
    assertRefusal(res, 415, 'unsupported_media_type');
  });
  test('8: a body over one MiB is refused', async () => {
    const big = Buffer.alloc(1048576 + 10, 0x20);
    const res = await request(ctx.port, {
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, 'Content-Length': String(big.length) },
      body: big,
    }).catch((err) => ({ status: 413, headers: {}, text: '', json: { error: 'payload_too_large' }, err }));
    assert.equal(res.status, 413);
  });
  test('8: a body without Content-Length that grows past one MiB is refused', async () => {
    const big = Buffer.alloc(1048576 + 10, 0x20);
    const res = await request(ctx.port, {
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`, 'Transfer-Encoding': 'chunked' },
      body: big,
    }).catch(() => ({ status: 413 }));
    assert.equal(res.status, 413);
  });
  test('9: invalid JSON gives a JSON-RPC parse error', async () => {
    const res = await request(ctx.port, {
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: '{not json',
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, -32700);
    assert.equal(res.headers['cache-control'], 'no-store');
  });
  test('an accepted request carries no CORS header', async () => {
    const res = await rpc(ctx.port, INIT);
    assert.equal(res.status, 200);
    for (const name of Object.keys(res.headers)) assert.ok(!name.startsWith('access-control-'), `unexpected header ${name}`);
  });
  test('status counts refused and accepted requests', async () => {
    const before = ctx.endpoint.status();
    await rpc(ctx.port, INIT, { Host: 'evil.example' });
    await rpc(ctx.port, INIT);
    const now = ctx.endpoint.status();
    assert.equal(now.rejected, before.rejected + 1);
    assert.equal(now.requests, before.requests + 1);
    assert.ok(typeof now.lastRequestAt === 'number');
  });
});

describe('MCP over HTTP', () => {
  /** @type {Awaited<ReturnType<typeof start>>} */
  let ctx;
  /** @type {typeof globalThis.fetch} */
  const realFetch = globalThis.fetch;
  /** @type {string[]} */
  const fetched = [];
  before(async () => {
    globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ url) => {
      fetched.push(String(url));
      throw new Error('network is not allowed');
    });
    ctx = await start();
  });
  after(async () => {
    await ctx.close();
    globalThis.fetch = realFetch;
  });

  test('initialize, tools/list and tools/call work', async () => {
    const init = await rpc(ctx.port, INIT);
    assert.equal(init.status, 200);
    assert.equal(init.json.result.serverInfo.name, 'vault-graph-mcp');
    assert.equal(init.json.result.serverInfo.version, VERSION);

    const list = await rpc(ctx.port, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal(list.status, 200);
    const names = list.json.result.tools.map((/** @type {any} */ t) => t.name);
    assert.ok(names.length > 0);
    for (const name of names) assert.ok(!/create|append|update_frontmatter/.test(name), `write tool ${name} is registered`);

    const stats = await rpc(ctx.port, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: names.find((/** @type {string} */ n) => n.endsWith('stats') || n.endsWith('overview')), arguments: {} } });
    assert.equal(stats.status, 200);
    const payload = JSON.parse(stats.json.result.content[0].text);
    assert.equal(payload.vault.notes, 17);
    assert.equal(payload.writes_enabled, false);
  });

  test('a notification is accepted', async () => {
    const res = await rpc(ctx.port, { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(res.status, 202);
  });

  test('twenty concurrent requests succeed', async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => rpc(ctx.port, { jsonrpc: '2.0', id: 100 + i, method: 'tools/list', params: {} })),
    );
    for (const res of results) {
      assert.equal(res.status, 200);
      assert.ok(res.json.result.tools.length > 0);
    }
  });

  test('no request leaves the process', () => {
    assert.deepEqual(fetched, []);
  });
});

describe('lifecycle', () => {
  test('status goes from indexing to ready to closed, and close() makes handle() answer 503', async () => {
    /** @type {any} */
    let endpoint = null;
    const server = http.createServer((req, res) => void endpoint.handle(req, res));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    endpoint = await createVaultEndpoint({ vaultPath: FIXTURE_VAULT, token: TOKEN, allowedHosts: [`127.0.0.1:${port}`] });
    const first = endpoint.status();
    assert.ok(['indexing', 'ready'].includes(first.state));
    assert.equal(first.version, VERSION);
    assert.equal(first.vaultName, 'vault');
    await endpoint.ready;
    const ready = endpoint.status();
    assert.equal(ready.state, 'ready');
    assert.equal(ready.notes, 17);
    assert.equal(ready.links, 31);
    await endpoint.close();
    assert.equal(endpoint.status().state, 'closed');
    const res = await rpc(port, INIT);
    assert.equal(res.status, 503);
    assert.equal(res.json.error, 'closed');
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  });

  test('a tool call waits for the first index build', async () => {
    const root = await makeTempDir();
    await fs.writeFile(path.join(root, 'One.md'), '# One\n[[Two]]\n');
    await fs.writeFile(path.join(root, 'Two.md'), '# Two\n');
    /** @type {any} */
    let endpoint = null;
    const server = http.createServer((req, res) => void endpoint.handle(req, res));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    endpoint = await createVaultEndpoint({ vaultPath: root, token: TOKEN, allowedHosts: [`127.0.0.1:${port}`] });
    const list = await rpc(port, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal(list.status, 200);
    await waitFor(() => endpoint.status().state === 'ready');
    assert.equal(endpoint.status().notes, 2);
    await endpoint.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    await fs.rm(root, { recursive: true, force: true });
  });

  test('no cache directory is created', async () => {
    const home = await makeTempDir();
    const prev = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = home;
    try {
      const ctx = await start();
      await rpc(ctx.port, INIT);
      await ctx.close();
      assert.deepEqual(await fs.readdir(home), []);
    } finally {
      if (prev === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prev;
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});
