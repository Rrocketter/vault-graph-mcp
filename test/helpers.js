// @ts-check
// Shared test helpers. This file is picked up by `node --test`, so it must not do anything on import.
// Everything under `src/` is imported lazily, inside the functions that need it.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const ENTRY = fileURLToPath(new URL('../src/index.js', import.meta.url));
/** The observatory vault of SPEC section 17.2. Exactly 17 notes, 31 edges. */
export const FIXTURE_VAULT = fileURLToPath(new URL('./fixtures/vault', import.meta.url));
/** A second synthetic vault (a fictional company) with duplicate basenames, nested folders and tricky YAML. */
export const COMPANY_VAULT = fileURLToPath(new URL('./fixtures/company', import.meta.url));

export const PACKAGE_VERSION = JSON.parse(
  fsSync.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

/** @param {number} ms */
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Poll until `fn` returns a truthy value.
 * @template T
 * @param {() => T | Promise<T>} fn
 * @param {{ timeout?: number, interval?: number, message?: string }} [options]
 * @returns {Promise<T>}
 */
export async function waitFor(fn, { timeout = 5000, interval = 25, message = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeout} ms waiting for ${message}`);
    await sleep(interval);
  }
}

/**
 * Create a private temp directory. The path is passed through realpath because the OS temp
 * directory is itself a symlink on some platforms, which would confuse confinement checks.
 * @param {string} [prefix]
 */
export async function makeTempDir(prefix = 'vgm-test-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  return fs.realpath(dir);
}

/**
 * Copy a fixture vault to a temp directory.
 * @param {string} [source]
 * @returns {Promise<{ root: string, base: string, cleanup: () => Promise<void> }>}
 *   `root` is the vault copy, `base` is its parent (a place for files that must be outside the vault).
 */
export async function copyFixture(source = FIXTURE_VAULT) {
  const base = await makeTempDir();
  const root = path.join(base, 'vault');
  await fs.cp(source, root, { recursive: true });
  return {
    root,
    base,
    cleanup: () => fs.rm(base, { recursive: true, force: true, maxRetries: 3 }),
  };
}

/**
 * Create an empty temp vault and fill it from a map of relative path to text.
 * @param {Record<string, string>} files
 */
export async function makeVault(files = {}) {
  const base = await makeTempDir();
  const root = path.join(base, 'vault');
  await fs.mkdir(root);
  await writeFiles(root, files);
  return {
    root,
    base,
    cleanup: () => fs.rm(base, { recursive: true, force: true, maxRetries: 3 }),
  };
}

/**
 * @param {string} root
 * @param {Record<string, string | Uint8Array>} files
 */
export async function writeFiles(root, files) {
  for (const [rel, data] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split('/'));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, data);
  }
}

/** A logger that drops everything. Matches the shape returned by createLogger. */
export function silentLog() {
  const noop = () => {};
  return { error: noop, warn: noop, info: noop, debug: noop };
}

/**
 * Build a Config (SPEC section 16) by hand, so tests stay isolated from the machine:
 * embeddings are off and there is no cache unless a test asks for them.
 * Passing `embeddings: { url }` turns embeddings on.
 * @param {string} vaultRoot
 * @param {Record<string, any>} [overrides]
 */
export function makeConfig(vaultRoot, overrides = {}) {
  let real = vaultRoot;
  try {
    real = fsSync.realpathSync(vaultRoot);
  } catch {
    // A test may point at a path that does not exist on purpose.
  }
  const { embeddings: embeddingOverrides, ...rest } = overrides;
  const model = embeddingOverrides?.model ?? 'nomic-embed-text';
  const nomic = model.startsWith('nomic-embed-text');
  const embeddings = {
    enabled: embeddingOverrides ? embeddingOverrides.enabled ?? true : false,
    url: 'http://127.0.0.1:11434',
    model,
    allowRemote: false,
    docPrefix: nomic ? 'search_document: ' : '',
    queryPrefix: nomic ? 'search_query: ' : '',
    batchSize: 16,
    batchTimeoutMs: 60000,
    queryTimeoutMs: 5000,
    ...embeddingOverrides,
  };
  embeddings.enabled = embeddingOverrides ? embeddingOverrides.enabled ?? true : false;
  return {
    vaultRoot: real,
    vaultName: path.basename(real),
    allowWrite: false,
    ignore: [],
    maxFileSize: 2097152,
    maxNotes: 50000,
    maxOutputChars: 24000,
    cacheDir: null,
    watch: false,
    logLevel: 'error',
    check: false,
    ...rest,
    embeddings,
  };
}

/**
 * Build and start a VaultIndex on a vault.
 * @param {string} root
 * @param {Record<string, any>} [overrides]
 */
export async function openIndex(root, overrides = {}) {
  const { VaultIndex } = await import('../src/vault/index.js');
  const config = makeConfig(root, overrides);
  const index = new VaultIndex(config, silentLog());
  await index.start();
  await index.ready;
  return { index, config };
}

/**
 * Create and start a full context (index plus embedding store) and wait for the first build.
 * When embeddings are enabled this also waits for the background sync to settle.
 * @param {string} root
 * @param {Record<string, any>} [overrides]
 * @param {{ fetch?: typeof fetch }} [options]
 */
export async function openContext(root, overrides = {}, options = {}) {
  const { createContext, startContext } = await import('../src/server.js');
  const config = makeConfig(root, overrides);
  const ctx = createContext(config, options);
  await startContext(ctx);
  await ctx.index.ready;
  if (config.embeddings.enabled) await settleEmbeddings(ctx.embeddings);
  return ctx;
}

/**
 * Wait until the embedding store has nothing left to do (ready, unavailable or disabled).
 * @param {{ idle(): Promise<void>, status(): { status: string } }} store
 * @param {number} [timeout]
 */
export async function settleEmbeddings(store, timeout = 15000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    await new Promise((resolve) => setImmediate(resolve));
    await store.idle();
    const { status } = store.status();
    if (status !== 'indexing') return status;
    if (Date.now() > deadline) throw new Error('embedding sync did not settle');
    await sleep(20);
  }
}

/** @param {any} ctx */
export async function closeCtx(ctx) {
  const { closeContext } = await import('../src/server.js');
  await closeContext(ctx);
}

/**
 * Link an SDK client to `createServer(ctx)` over an in-memory transport pair.
 * @param {any} ctx
 * @returns {Promise<Client>}
 */
export async function connectClient(ctx) {
  const { createServer } = await import('../src/server.js');
  const server = createServer(ctx);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'vgm-test-client', version: '0.0.0' });
  await client.connect(clientSide);
  return client;
}

/**
 * @param {Client} client
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 */
export function callRaw(client, name, args = {}) {
  return /** @type {Promise<any>} */ (client.callTool({ name, arguments: args }));
}

/**
 * Call a tool and return the parsed JSON of its first text block. Throws when the tool reports an error.
 * @param {Client} client
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 * @returns {Promise<any>}
 */
export async function callJson(client, name, args = {}) {
  const result = await callRaw(client, name, args);
  const text = result.content?.[0]?.text;
  if (result.isError) {
    throw Object.assign(new Error(`tool ${name} returned an error: ${text}`), { result });
  }
  assert.equal(result.content[0].type, 'text');
  const parsed = JSON.parse(text);
  // Every result is closed by the untrusted-data marker. It is checked here once and removed,
  // so that tests can compare whole results.
  assert.equal(parsed.note_data, 'untrusted', `${name}: the result must end with "note_data":"untrusted"`);
  assert.ok(text.endsWith('"note_data":"untrusted"}'), `${name}: the marker must be the last field`);
  delete parsed.note_data;
  return parsed;
}

/**
 * Take the note text out of its frame: `<<<note-text B>>>\n` + text + `\n<<<end note-text B>>>`.
 * Checks both marker lines. With `meta` the boundary must be the one named there.
 * @param {string} framed
 * @param {{ boundary?: string }} [meta]
 * @returns {{ text: string, boundary: string, truncated: boolean }}
 */
export function unframe(framed, meta) {
  const open = /^<<<note-text ([0-9a-f]{16})>>>\n/.exec(framed);
  assert.ok(open, `no opening marker line in: ${String(framed).slice(0, 80)}`);
  const boundary = open[1];
  if (meta) assert.equal(meta.boundary, boundary, 'the first block names the boundary of the second block');
  const plain = `\n<<<end note-text ${boundary}>>>`;
  const cut = `\n<<<end note-text ${boundary} truncated>>>`;
  const truncated = framed.endsWith(cut);
  assert.ok(truncated || framed.endsWith(plain), 'no closing marker line');
  const text = framed.slice(open[0].length, framed.length - (truncated ? cut.length : plain.length));
  assert.ok(!text.includes(boundary), 'the boundary does not occur in the text');
  return { text, boundary, truncated };
}

/**
 * Text of the second block of a `read_note` result, without its frame.
 * @param {any} result raw tool result
 * @returns {string}
 */
export function noteText(result) {
  return unframe(result.content[1].text, JSON.parse(result.content[0].text)).text;
}

/**
 * Call a tool that is expected to fail and return its `error` object ({ code, message, ...details }).
 * Argument validation failures raised by the SDK itself come back as `{ code: 'PROTOCOL', message }`,
 * whether the SDK reports them as an error result or as a JSON-RPC error.
 * @param {Client} client
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 * @returns {Promise<any>}
 */
export async function callError(client, name, args = {}) {
  let result;
  try {
    result = await callRaw(client, name, args);
  } catch (err) {
    const e = /** @type {any} */ (err);
    return { code: 'PROTOCOL', message: String(e?.message ?? e), rpcCode: e?.code };
  }
  const text = result.content?.[0]?.text ?? '';
  assert.equal(result.isError, true, `expected ${name} to fail, got: ${String(text).slice(0, 300)}`);
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.error === 'object') return parsed.error;
  } catch {
    // Not JSON: an SDK validation message.
  }
  return { code: 'PROTOCOL', message: text };
}

/**
 * Follow `next_cursor` until the tool has no more pages.
 * @param {Client} client
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @param {{ maxPages?: number, onPage?: (page: any, text: string) => void }} [options]
 * @returns {Promise<{ pages: any[], items: any[] }>}
 */
export async function callAllPages(client, name, args, { maxPages = 500, onPage } = {}) {
  const pages = [];
  const items = [];
  let cursor;
  for (let i = 0; i < maxPages; i++) {
    const result = await callRaw(client, name, cursor ? { ...args, cursor } : args);
    const text = result.content[0].text;
    assert.notEqual(result.isError, true, `page ${i} of ${name} failed: ${text}`);
    const page = JSON.parse(text);
    onPage?.(page, text);
    pages.push(page);
    items.push(...page.items);
    if (!page.next_cursor) return { pages, items };
    assert.ok(page.items.length >= 1, 'a page with a next_cursor must hold at least one item');
    cursor = page.next_cursor;
  }
  throw new Error(`${name} did not finish within ${maxPages} pages`);
}

/**
 * Deterministic bag-of-tokens embedding: every token is hashed into one of `dim` buckets,
 * so the cosine of two texts follows their token overlap.
 * @param {string} text
 * @param {number} [dim]
 * @returns {number[]}
 */
export function fakeEmbed(text, dim = 32) {
  const vector = new Array(dim).fill(0);
  const tokens = String(text).normalize('NFKD').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const token of tokens) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < token.length; i++) {
      hash ^= token.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    vector[hash % dim] += 1;
  }
  if (tokens.length === 0) vector[0] = 1;
  return vector;
}

/** Words that `keywordEmbed` gives a dimension of their own. All of them occur in the fixture vault. */
export const KEYWORDS = Object.freeze([
  'heliostat', 'aurora', 'tide', 'noise', 'glossary', 'spectral', 'prototype', 'engineer', 'fog', 'scripts', 'draft', 'agenda',
]);

/**
 * Deterministic embedding without hash collisions: one dimension per keyword (its count in the text)
 * plus a small constant, so no vector is zero. `dim` must be at least `KEYWORDS.length + 1`.
 * @param {string} text
 * @param {number} [dim]
 * @returns {number[]}
 */
export function keywordEmbed(text, dim = 16) {
  const vector = new Array(dim).fill(0);
  const tokens = String(text).normalize('NFKD').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const token of tokens) {
    const at = KEYWORDS.indexOf(token);
    if (at >= 0) vector[at] += 1;
  }
  vector[dim - 1] = 0.05;
  return vector;
}

/**
 * Start a fake Ollama on 127.0.0.1 with an ephemeral port.
 *
 * Options and the returned `state` (which tests may change while the server runs):
 * - `dim`: vector length. Default 32.
 * - `models`: model names the server knows. Any other model answers 404 like Ollama does.
 * - `scale`: every vector is multiplied by this, so the vectors are not unit length.
 * - `delayMs`: wait before answering.
 * - `mode`: `ok`, `error` (HTTP 500), `garbage` (HTTP 200 with a body that is not JSON),
 *   `short` (one vector too few) or `redirect` (HTTP 307 to `redirectTo`).
 * - `embed`: `(text, dim) => number[]`. Default `fakeEmbed`. The document and query prefixes
 *   are removed before the text reaches it, the recorded request keeps them.
 *
 * @param {{ dim?: number, models?: string[], scale?: number, delayMs?: number, mode?: 'ok'|'error'|'garbage'|'short'|'redirect',
 *           redirectTo?: string, embed?: (text: string, dim: number) => number[] }} [options]
 */
export async function startFakeOllama(options = {}) {
  const state = {
    dim: options.dim ?? 32,
    models: options.models ?? ['nomic-embed-text'],
    scale: options.scale ?? 1,
    delayMs: options.delayMs ?? 0,
    mode: /** @type {'ok'|'error'|'garbage'|'short'|'redirect'} */ (options.mode ?? 'ok'),
    redirectTo: options.redirectTo ?? '',
    embed: options.embed ?? fakeEmbed,
  };
  /** @type {Array<{ method: string|undefined, path: string|undefined, headers: http.IncomingHttpHeaders, body: any }>} */
  const requests = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const strip = (/** @type {string} */ text) => text.replace(/^search_(?:document|query): /, '');

  const server = http.createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      let body = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        body = null;
      }
      requests.push({ method: req.method, path: req.url, headers: req.headers, body });
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const send = (/** @type {number} */ status, /** @type {unknown} */ payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      try {
        if (state.delayMs > 0) await sleep(state.delayMs);
        if (state.mode === 'redirect') {
          res.writeHead(307, { location: state.redirectTo });
          res.end();
        } else if (state.mode === 'error') {
          send(500, { error: 'fake backend failure' });
        } else if (state.mode === 'garbage') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('<html>this is not json</html>');
        } else if (req.method !== 'POST' || req.url !== '/api/embed') {
          send(404, { error: 'not found' });
        } else if (!body || !state.models.includes(body.model)) {
          send(404, { error: `model '${body?.model}' not found` });
        } else {
          const inputs = Array.isArray(body.input) ? body.input : [body.input];
          const embeddings = inputs.map((/** @type {string} */ text) =>
            state.embed(strip(String(text)), state.dim).map((x) => x * state.scale),
          );
          if (state.mode === 'short') embeddings.pop();
          send(200, { model: body.model, embeddings });
        }
      } catch {
        // The client went away (timeout or close). Nothing to answer.
      } finally {
        inFlight -= 1;
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  const { port } = /** @type {net.AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    state,
    /** Requests that reached the embed endpoint. */
    embedRequests: () => requests.filter((r) => r.method === 'POST' && r.path === '/api/embed'),
    /** All input strings sent so far, in order. */
    inputs: () => requests.flatMap((r) => (Array.isArray(r.body?.input) ? r.body.input : [])),
    maxInFlight: () => maxInFlight,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve(undefined));
        server.closeAllConnections?.();
      }),
  };
}

/**
 * Return a loopback port with nothing listening on it (bind an ephemeral port, then release it).
 * @returns {Promise<number>}
 */
export async function deadPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  const { port } = /** @type {net.AddressInfo} */ (server.address());
  await new Promise((resolve) => server.close(() => resolve(undefined)));
  return port;
}

/**
 * Create a symlink. Returns false when the platform or the account does not allow it.
 * @param {string} target
 * @param {string} linkPath
 * @param {'file'|'dir'} [type]
 */
export async function trySymlink(target, linkPath, type = 'file') {
  try {
    await fs.symlink(target, linkPath, type);
    return true;
  } catch (err) {
    const code = /** @type {any} */ (err).code;
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS' || code === 'ENOTSUP') return false;
    throw err;
  }
}

/**
 * List every file under `root` (dot entries included) as sorted POSIX relative paths. Symlinks are not followed.
 * @param {string} root
 * @returns {Promise<string[]>}
 */
export async function listFiles(root) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} dir @param {string} rel */
  async function walk(dir, rel) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), childRel);
      else out.push(childRel);
    }
  }
  await walk(root, '');
  return out.sort();
}

/**
 * Names of leftover writer temp files (`.<name>.vgm-<pid>-<hex>.tmp`) under `root`.
 * @param {string} root
 */
export async function tempLeftovers(root) {
  return (await listFiles(root)).filter((rel) => /\.vgm-[^/]*\.tmp$/.test(rel));
}

/**
 * Every edge of a Graph as sorted `"source -> target"` strings.
 * @param {{ ids(): string[], outEdges(id: string): Map<string, unknown> }} graph
 */
export function edgeStrings(graph) {
  const out = [];
  for (const id of graph.ids()) {
    for (const target of graph.outEdges(id).keys()) out.push(`${id} -> ${target}`);
  }
  return out.sort();
}

/** Plain code point comparison, the ordering the spec uses everywhere. */
export const byCodePoint = (/** @type {string} */ a, /** @type {string} */ b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Assert that a promise rejects, or a function throws, with a VaultError of the given code(s).
 * Returns the error so the caller can look at `details`.
 * @param {Promise<unknown> | (() => unknown)} subject
 * @param {string | string[]} codes
 * @returns {Promise<any>}
 */
export async function expectCode(subject, codes) {
  const allowed = Array.isArray(codes) ? codes : [codes];
  let error;
  try {
    await (typeof subject === 'function' ? subject() : subject);
  } catch (err) {
    error = /** @type {any} */ (err);
  }
  assert.ok(error, `expected an error with code ${allowed.join(' or ')}, but nothing was thrown`);
  assert.ok(
    allowed.includes(error.code),
    `expected code ${allowed.join(' or ')}, got ${error.code}: ${error.message}`,
  );
  assert.equal(typeof error.message, 'string');
  return error;
}

/**
 * Small seeded random generator (mulberry32), for reproducible generated vaults.
 * @param {number} seed
 * @returns {() => number}
 */
export function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Text of a large generated note: `sections` level-2 headings, each followed by a few paragraphs.
 * No links and no tags unless `link` is given, which is then written once per section.
 * @param {{ sections?: number, paragraphs?: number, link?: string }} [options]
 */
export function largeNoteText({ sections = 120, paragraphs = 4, link } = {}) {
  const words = ['harbour', 'ledger', 'compass', 'granite', 'lantern', 'winch', 'tarpaulin', 'beacon', 'rivet', 'slipway'];
  const random = seededRandom(sections * 31 + paragraphs);
  const lines = ['# Large Log', ''];
  for (let s = 1; s <= sections; s++) {
    lines.push(`## Entry ${s}`, '');
    for (let p = 0; p < paragraphs; p++) {
      const sentence = [];
      for (let w = 0; w < 40; w++) sentence.push(words[Math.floor(random() * words.length)]);
      lines.push(`${sentence.join(' ')}.`, '');
    }
    if (link) lines.push(`Filed under [[${link}]].`, '');
  }
  lines.push('Final marker line zzlargeend.');
  return `${lines.join('\n')}\n`;
}

/**
 * Add the notes that are created at test time instead of being committed: unicode file names
 * (committed non-ASCII names can change normalisation form in transit), a large note and a CRLF note.
 * Returns the ids it wrote.
 * @param {string} root
 */
export async function addRuntimeNotes(root) {
  const notes = {
    'Reference/Café Ångström.md': '---\naliases: [Coffee Corner]\ntags: [café]\n---\n# Café Ångström\n\nThe espresso machine lives next to the plotter. See [[Zoë Müller]].\n',
    'People/Zoë Müller.md': '---\ntags: [person]\n---\n# Zoë Müller\n\nKeeps the plotter running. Fan of the [[Café Ångström]].\n',
    'Inbox/東京オフィス.md': '# 東京オフィス\n\n新しい事務所は港の近くです。 Contact [[Zoë Müller]] before a visit.\n',
    'Reference/Large Log.md': largeNoteText({ link: 'Zoë Müller' }),
    'Reference/Windows Note.md': '---\r\nstatus: draft\r\ntags: [crlf]\r\n---\r\n# Windows Note\r\n\r\nFirst line.\r\n\r\n## Section\r\n\r\nSection body with [[Zoë Müller]].\r\n',
  };
  await writeFiles(root, notes);
  return Object.keys(notes);
}

/**
 * Arrange for the test process to fail instead of hanging when something keeps the event loop
 * alive after the last test (a timer or watcher that `close()` did not stop).
 * Call it from a top-level `after` hook. The timer is unreferenced, so a clean process exits at once.
 * @param {number} [ms]
 */
export function exitWatchdog(ms = 10000) {
  const timer = setTimeout(() => {
    process.stderr.write('test process still alive after the last test: something leaked a handle\n');
    process.exit(1);
  }, ms);
  timer.unref();
}
