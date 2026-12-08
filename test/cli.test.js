// @ts-check
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { DEFAULTS, HELP_TEXT, parseCli, loadConfig, vaultHash, defaultCacheBase } from '../src/config.js';
import { registryFiles } from '../src/detect.js';
import {
  COMPANY_VAULT,
  ENTRY,
  FIXTURE_VAULT,
  PACKAGE_VERSION,
  copyFixture,
  deadPort,
  exitWatchdog,
  expectCode,
  listFiles,
  makeTempDir,
  startFakeOllama,
  trySymlink,
  waitFor,
  noteText,
  unframe,
} from './helpers.js';
import { ALL_IDS, ID } from './fixture-facts.js';

after(() => exitWatchdog());

const FLAGS = [
  '--vault',
  '--allow-write',
  '--ignore',
  '--max-file-size',
  '--max-notes',
  '--max-output-chars',
  '--cache-dir',
  '--no-cache',
  '--no-watch',
  '--no-embeddings',
  '--ollama-url',
  '--embedding-model',
  '--allow-remote-embeddings',
  '--log-level',
  '--check',
  '--list-vaults',
  '--print-config',
  '--help',
  '--version',
];
const ENV_VARS = [
  'VAULT_GRAPH_VAULT',
  'VAULT_PATH',
  'VAULT_GRAPH_IGNORE',
  'VAULT_GRAPH_MAX_FILE_SIZE',
  'VAULT_GRAPH_MAX_NOTES',
  'VAULT_GRAPH_MAX_OUTPUT_CHARS',
  'VAULT_GRAPH_CACHE_DIR',
  'VAULT_GRAPH_EMBEDDINGS',
  'VAULT_GRAPH_OLLAMA_URL',
  'VAULT_GRAPH_EMBEDDING_MODEL',
  'VAULT_GRAPH_LOG_LEVEL',
];

/** One temp directory serves as HOME and cache home of every spawned process in this file. */
/** @type {string} */
let sandbox;
before(async () => {
  sandbox = await makeTempDir('vgm-cli-');
  await fs.mkdir(path.join(sandbox, 'home'));
  await fs.mkdir(path.join(sandbox, 'xdg'));
});
after(async () => {
  await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 3 });
});

/**
 * Environment of a spawned server: nothing from the developer's shell except what Node needs to start.
 * @param {Record<string, string>} [extra]
 * @returns {Record<string, string>}
 */
function childEnv(extra = {}) {
  /** @type {Record<string, string>} */
  const env = { HOME: path.join(sandbox, 'home'), USERPROFILE: path.join(sandbox, 'home'), XDG_CACHE_HOME: path.join(sandbox, 'xdg') };
  for (const key of ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR']) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}

/**
 * Run the CLI to completion with stdin closed.
 * @param {string[]} args
 * @param {{ env?: Record<string, string>, timeout?: number }} [options]
 * @returns {Promise<{ code: number|null, signal: string|null, stdout: string, stderr: string }>}
 */
function run(args, { env = {}, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ENTRY, ...args], { env: childEnv(env), stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI did not exit within ${timeout} ms: ${args.join(' ')}\nstderr: ${stderr.slice(0, 500)}`));
    }, timeout);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    child.stdin.end();
  });
}

/**
 * A raw JSON-RPC session over the stdio of a spawned server. No SDK on the client side,
 * so the test sees exactly what is on the wire.
 * @param {string[]} args
 * @param {{ env?: Record<string, string> }} [options]
 */
function startSession(args, { env = {} } = {}) {
  const child = spawn(process.execPath, [ENTRY, ...args], { env: childEnv(env), stdio: ['pipe', 'pipe', 'pipe'] });
  /** @type {string[]} */
  const lines = [];
  /** @type {any[]} */
  const messages = [];
  let stderr = '';
  let pending = '';
  let nextId = 1;
  /** @type {{ code: number|null, signal: string|null }|null} */
  let exited = null;
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    pending += chunk;
    let at;
    while ((at = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, at);
      pending = pending.slice(at + 1);
      lines.push(line);
      try {
        messages.push(JSON.parse(line));
      } catch {
        messages.push({ unparsed: line });
      }
    }
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
  const closed = new Promise((resolve) => child.on('close', (code, signal) => resolve((exited = { code, signal }))));
  child.on('error', () => {});
  child.stdin.on('error', () => {});

  /** @param {unknown} message */
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);

  /**
   * @param {string} method
   * @param {unknown} [params]
   * @returns {Promise<any>} the whole response message
   */
  const request = async (method, params) => {
    const id = nextId++;
    send(params === undefined ? { jsonrpc: '2.0', id, method } : { jsonrpc: '2.0', id, method, params });
    return waitFor(() => messages.find((message) => message.id === id && ('result' in message || 'error' in message)), {
      timeout: 15000,
      message: `the response to ${method} (stderr: ${stderr.slice(-300)})`,
    });
  };

  return {
    child,
    lines,
    messages,
    send,
    request,
    stderr: () => stderr,
    partial: () => pending,
    exited: () => exited,
    closed,
    initialize: async () => {
      const response = await request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'vgm-raw-test-client', version: '0.0.0' },
      });
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      return response;
    },
    /**
     * @param {string} name
     * @param {Record<string, unknown>} [args]
     */
    call: async (name, args = {}) => {
      const response = await request('tools/call', { name, arguments: args });
      assert.ok(response.result, `tools/call ${name} returned a protocol error: ${JSON.stringify(response.error)}`);
      return response.result;
    },
    /** Close stdin and wait for the exit. Kills the process when it does not leave in time. */
    end: async (timeout = 8000) => {
      if (!exited) child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
      const result = await closed;
      clearTimeout(timer);
      return /** @type {{ code: number|null, signal: string|null }} */ (result);
    },
    kill: async () => {
      if (!exited) child.kill('SIGKILL');
      await closed;
    },
  };
}

/** @param {any} result a tools/call result */
const parsed = (result) => JSON.parse(result.content[0].text);

describe('configuration', () => {
  /** @type {Record<string, string>} */
  let env;
  before(() => {
    env = { HOME: path.join(sandbox, 'home'), XDG_CACHE_HOME: path.join(sandbox, 'xdg') };
  });

  it('documents every flag and environment variable in the help text', () => {
    for (const flag of FLAGS) assert.ok(HELP_TEXT.includes(flag), flag);
    for (const name of ENV_VARS) assert.ok(HELP_TEXT.includes(name), name);
    assert.ok(HELP_TEXT.includes('vault-graph-mcp'));
    assert.ok(!HELP_TEXT.includes('VAULT_GRAPH_ALLOW_WRITE'), 'the write switch has no environment variable');
  });

  it('exposes the documented defaults', () => {
    assert.equal(DEFAULTS.maxFileSize, 2097152);
    assert.equal(DEFAULTS.maxNotes, 50000);
    assert.equal(DEFAULTS.maxOutputChars, 24000);
    assert.ok(Object.isFrozen(DEFAULTS) || typeof DEFAULTS === 'object');
  });

  it('parses flags without touching the file system', () => {
    assert.equal(parseCli(['--help'], {}).help, true);
    assert.equal(parseCli(['--version'], {}).version, true);
    const plain = parseCli(['/no/such/vault'], {});
    assert.equal(plain.help, false);
    assert.equal(plain.version, false);
    assert.equal(typeof plain.options, 'object');
    for (const argv of [['--nope'], ['/a', '--max-notes'], ['/a', '--check=yes'], ['/a', '-x']]) {
      assert.throws(() => parseCli(argv, {}), (/** @type {any} */ err) => err.code === 'INVALID_ARGUMENT', argv.join(' '));
    }
  });

  it('loads the defaults for a vault path', async () => {
    const config = await loadConfig([FIXTURE_VAULT], env);
    const real = await fs.realpath(FIXTURE_VAULT);
    assert.equal(config.vaultRoot, real);
    assert.equal(config.vaultName, 'vault');
    assert.equal(config.allowWrite, false);
    assert.deepEqual(config.ignore, []);
    assert.equal(config.maxFileSize, 2097152);
    assert.equal(config.maxNotes, 50000);
    assert.equal(config.maxOutputChars, 24000);
    assert.equal(config.watch, true);
    assert.equal(config.logLevel, 'info');
    assert.equal(config.check, false);
    assert.equal(config.cacheDir, path.join(env.XDG_CACHE_HOME, 'vault-graph-mcp', vaultHash(real)));
    assert.equal(config.embeddings.enabled, true);
    assert.equal(new URL(config.embeddings.url).href, 'http://127.0.0.1:11434/');
    assert.equal(config.embeddings.model, 'nomic-embed-text');
    assert.equal(config.embeddings.allowRemote, false);
    assert.equal(config.embeddings.docPrefix, 'search_document: ');
    assert.equal(config.embeddings.queryPrefix, 'search_query: ');
    assert.equal(config.embeddings.batchSize, 16);
    assert.ok(config.embeddings.batchTimeoutMs > 0 && config.embeddings.queryTimeoutMs > 0);
  });

  it('applies every flag', async () => {
    const cache = path.join(sandbox, 'flag-cache');
    const config = await loadConfig(
      [
        '--vault', FIXTURE_VAULT,
        '--allow-write',
        '--ignore', 'Templates/**',
        '--ignore', '*.draft.md',
        '--max-file-size', '4096',
        '--max-notes', '123',
        '--max-output-chars', '9000',
        '--cache-dir', cache,
        '--no-watch',
        '--ollama-url', 'http://localhost:4321',
        '--embedding-model', 'other-embed',
        '--log-level', 'debug',
        '--check',
      ],
      env,
    );
    assert.equal(config.allowWrite, true);
    assert.deepEqual(config.ignore, ['Templates/**', '*.draft.md']);
    assert.equal(config.maxFileSize, 4096);
    assert.equal(config.maxNotes, 123);
    assert.equal(config.maxOutputChars, 9000);
    assert.equal(config.cacheDir, path.join(cache, vaultHash(config.vaultRoot)));
    assert.equal(config.watch, false);
    assert.equal(new URL(config.embeddings.url).port, '4321');
    assert.equal(config.embeddings.model, 'other-embed');
    assert.equal(config.embeddings.docPrefix, '');
    assert.equal(config.embeddings.queryPrefix, '');
    assert.equal(config.logLevel, 'debug');
    assert.equal(config.check, true);

    const off = await loadConfig([FIXTURE_VAULT, '--no-cache', '--no-embeddings'], env);
    assert.equal(off.cacheDir, null);
    assert.equal(off.embeddings.enabled, false);
    const tagged = await loadConfig([FIXTURE_VAULT, '--embedding-model', 'nomic-embed-text:v1.5'], env);
    assert.equal(tagged.embeddings.docPrefix, 'search_document: ');
  });

  it('reads environment variables, and lets flags win', async () => {
    const cache = path.join(sandbox, 'env-cache');
    const fromEnv = await loadConfig([], {
      ...env,
      VAULT_GRAPH_VAULT: FIXTURE_VAULT,
      VAULT_GRAPH_IGNORE: 'Templates/**, Island/** ,,*.tmp.md',
      VAULT_GRAPH_MAX_FILE_SIZE: '5000',
      VAULT_GRAPH_MAX_NOTES: '77',
      VAULT_GRAPH_MAX_OUTPUT_CHARS: '10000',
      VAULT_GRAPH_CACHE_DIR: cache,
      VAULT_GRAPH_EMBEDDINGS: 'off',
      VAULT_GRAPH_OLLAMA_URL: 'http://127.0.0.1:5555',
      VAULT_GRAPH_EMBEDDING_MODEL: 'env-model',
      VAULT_GRAPH_LOG_LEVEL: 'warn',
    });
    assert.equal(fromEnv.vaultName, 'vault');
    assert.deepEqual(fromEnv.ignore, ['Templates/**', 'Island/**', '*.tmp.md']);
    assert.equal(fromEnv.maxFileSize, 5000);
    assert.equal(fromEnv.maxNotes, 77);
    assert.equal(fromEnv.maxOutputChars, 10000);
    assert.equal(fromEnv.cacheDir, path.join(cache, vaultHash(fromEnv.vaultRoot)));
    assert.equal(fromEnv.embeddings.enabled, false);
    assert.equal(new URL(fromEnv.embeddings.url).port, '5555');
    assert.equal(fromEnv.embeddings.model, 'env-model');
    assert.equal(fromEnv.logLevel, 'warn');
    assert.equal(fromEnv.allowWrite, false);

    const mixed = await loadConfig([COMPANY_VAULT, '--max-notes', '5', '--log-level', 'error', '--embedding-model', 'flag-model'], {
      ...env,
      VAULT_GRAPH_VAULT: FIXTURE_VAULT,
      VAULT_GRAPH_MAX_NOTES: '77',
      VAULT_GRAPH_LOG_LEVEL: 'debug',
      VAULT_GRAPH_EMBEDDING_MODEL: 'env-model',
    });
    assert.equal(mixed.vaultName, 'company');
    assert.equal(mixed.maxNotes, 5);
    assert.equal(mixed.logLevel, 'error');
    assert.equal(mixed.embeddings.model, 'flag-model');
  });

  it('has no environment switch for writes or remote embeddings', async () => {
    const config = await loadConfig([FIXTURE_VAULT], {
      ...env,
      VAULT_GRAPH_ALLOW_WRITE: '1',
      VAULT_GRAPH_WRITE: 'true',
      VAULT_GRAPH_ALLOW_REMOTE_EMBEDDINGS: '1',
    });
    assert.equal(config.allowWrite, false);
    assert.equal(config.embeddings.allowRemote, false);
    await expectCode(loadConfig([FIXTURE_VAULT], { ...env, VAULT_GRAPH_ALLOW_REMOTE_EMBEDDINGS: '1', VAULT_GRAPH_OLLAMA_URL: 'http://example.com' }), 'INVALID_ARGUMENT');
  });

  it('rejects bad values with INVALID_ARGUMENT', async () => {
    const file = path.join(FIXTURE_VAULT, 'Home.md');
    /** @type {string[][]} */
    const bad = [
      ['/no/such/vault/anywhere', '--check'],
      [file, '--check'],
      [FIXTURE_VAULT, COMPANY_VAULT],
      [FIXTURE_VAULT, '--max-output-chars', '7999'],
      [FIXTURE_VAULT, '--max-output-chars', '200001'],
      [FIXTURE_VAULT, '--max-output-chars', 'many'],
      [FIXTURE_VAULT, '--max-file-size', '0'],
      [FIXTURE_VAULT, '--max-file-size', '-5'],
      [FIXTURE_VAULT, '--max-file-size', '1.5'],
      [FIXTURE_VAULT, '--max-file-size', '10kb'],
      [FIXTURE_VAULT, '--max-notes', '0'],
      [FIXTURE_VAULT, '--max-notes', 'abc'],
      [FIXTURE_VAULT, '--log-level', 'loud'],
      [FIXTURE_VAULT, '--cache-dir', path.join(FIXTURE_VAULT, 'cache')],
      [FIXTURE_VAULT, '--cache-dir', FIXTURE_VAULT],
      [FIXTURE_VAULT, '--cache-dir', path.join(FIXTURE_VAULT, 'Projects', '..', '.cache')],
      [FIXTURE_VAULT, '--ollama-url', 'not a url'],
      [FIXTURE_VAULT, '--ollama-url', 'ftp://127.0.0.1'],
      [FIXTURE_VAULT, '--ollama-url', 'http://example.com:11434'],
      [FIXTURE_VAULT, '--unknown-flag'],
    ];
    for (const argv of bad) {
      const error = await expectCode(loadConfig(argv, env), 'INVALID_ARGUMENT');
      assert.ok(error.message.length > 0 && error.message.length < 400, argv.join(' '));
    }
    // Without --check a wrong vault path does not stop the server: it starts without a vault and says why.
    const missing = await loadConfig(['/no/such/vault/anywhere'], env);
    assert.match(missing.unconfigured?.problem ?? '', /^vault path "\/no\/such\/vault\/anywhere" does not exist or is not a directory$/);
    const placeholder = await loadConfig([], { ...env, VAULT_GRAPH_VAULT: '${user_config.vault_path}' });
    assert.match(placeholder.unconfigured?.problem ?? '', /unexpanded placeholder/);
    await expectCode(loadConfig([FIXTURE_VAULT], { ...env, VAULT_GRAPH_MAX_NOTES: 'lots' }), 'INVALID_ARGUMENT');
    await expectCode(loadConfig([FIXTURE_VAULT], { ...env, VAULT_GRAPH_LOG_LEVEL: 'loud' }), 'INVALID_ARGUMENT');
    await expectCode(loadConfig([FIXTURE_VAULT], { ...env, VAULT_GRAPH_CACHE_DIR: path.join(FIXTURE_VAULT, 'c') }), 'INVALID_ARGUMENT');
  });

  it('resolves a symlinked vault path to the real directory', async (t) => {
    const link = path.join(sandbox, 'vault-link');
    if (!(await trySymlink(FIXTURE_VAULT, link, 'dir'))) return t.skip('symlinks are not permitted here');
    const config = await loadConfig([link], env);
    assert.equal(config.vaultRoot, await fs.realpath(FIXTURE_VAULT));
    assert.equal(config.vaultName, 'vault');
    assert.equal(config.cacheDir, (await loadConfig([FIXTURE_VAULT], env)).cacheDir, 'one cache per real vault');
    await expectCode(loadConfig([link, '--cache-dir', path.join(link, 'cache')], env), 'INVALID_ARGUMENT');
  });

  it('rejects an unknown value of VAULT_GRAPH_EMBEDDINGS', async () => {
    const bad = await run([FIXTURE_VAULT, '--check', '--no-cache'], { env: { VAULT_GRAPH_EMBEDDINGS: 'disabled' } });
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /VAULT_GRAPH_EMBEDDINGS must be "on" or "off"/);
    assert.equal(bad.stdout, '');
    for (const value of ['off', 'OFF', '0', 'no', 'false']) {
      assert.equal(parseCli([FIXTURE_VAULT], { VAULT_GRAPH_EMBEDDINGS: value }).options.embeddings, false, value);
    }
    for (const value of ['on', '1', 'yes', 'TRUE', '', '  ']) {
      assert.equal(parseCli([FIXTURE_VAULT], { VAULT_GRAPH_EMBEDDINGS: value }).options.embeddings, true, JSON.stringify(value));
    }
  });

  it('--check reports the semantic state as not checked, because it sends no request', async () => {
    const port = await deadPort();
    const result = await run([FIXTURE_VAULT, '--check', '--no-cache', '--ollama-url', `http://127.0.0.1:${port}`]);
    assert.equal(result.code, 0, result.stderr);
    const stats = JSON.parse(result.stdout);
    assert.equal(stats.semantic.status, 'not_checked');
    assert.equal(stats.semantic.coverage, 0);
  });

  it('derives the cache location from the vault path and the platform', () => {
    const real = '/srv/notes/vault';
    assert.equal(vaultHash(real), createHash('sha256').update(real).digest('hex').slice(0, 16));
    assert.match(vaultHash(real), /^[0-9a-f]{16}$/);
    assert.notEqual(vaultHash(real), vaultHash(`${real}2`));
    assert.equal(defaultCacheBase({ XDG_CACHE_HOME: '/x/cache' }, 'linux', '/home/u'), path.posix.join('/x/cache', 'vault-graph-mcp'));
    assert.equal(defaultCacheBase({}, 'linux', '/home/u'), path.posix.join('/home/u', '.cache', 'vault-graph-mcp'));
    assert.equal(defaultCacheBase({}, 'darwin', '/Users/u'), path.posix.join('/Users/u', '.cache', 'vault-graph-mcp'));
    assert.equal(defaultCacheBase({ XDG_CACHE_HOME: '' }, 'linux', '/home/u'), path.posix.join('/home/u', '.cache', 'vault-graph-mcp'));
    const windows = defaultCacheBase({ LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, 'win32', 'C:\\Users\\u');
    assert.ok(windows.startsWith('C:\\Users\\u\\AppData\\Local'));
    assert.match(windows, /vault-graph-mcp[\\/]Cache$/);
    assert.equal(defaultCacheBase({ XDG_CACHE_HOME: 'D:\\cache', LOCALAPPDATA: 'C:\\L' }, 'win32', 'C:\\Users\\u').startsWith('D:\\cache'), true);
  });
});

describe('command line', () => {
  it('prints help to stdout and exits 0', async () => {
    const result = await run(['--help']);
    assert.equal(result.code, 0);
    assert.equal(result.stderr, '');
    for (const flag of FLAGS) assert.ok(result.stdout.includes(flag), flag);
    assert.ok(result.stdout.includes('vault-graph-mcp'));
    const withVault = await run([FIXTURE_VAULT, '--help']);
    assert.equal(withVault.code, 0);
    assert.equal(withVault.stdout, result.stdout);
  });

  it('prints the version to stdout and exits 0', async () => {
    const result = await run(['--version']);
    assert.equal(result.code, 0);
    assert.equal(result.stdout.trim(), PACKAGE_VERSION);
    assert.equal(result.stderr, '');
  });

  it('exits 2 with one line and a hint for usage and configuration errors', async () => {
    /** @type {Array<[string, string[], Record<string, string>?]>} */
    const cases = [
      ['check with no vault', ['--check']],
      ['write with no vault', ['--allow-write']],
      ['vault does not exist', [path.join(sandbox, 'no-such-vault'), '--check']],
      ['vault is a file', [path.join(FIXTURE_VAULT, 'Home.md'), '--check']],
      ['unexpanded placeholder', ['--check'], { VAULT_GRAPH_VAULT: '${user_config.vault_path}' }],
      ['unknown flag', [FIXTURE_VAULT, '--frobnicate']],
      ['missing flag value', [FIXTURE_VAULT, '--max-notes']],
      ['non-loopback embeddings URL', [FIXTURE_VAULT, '--ollama-url', 'http://example.com:11434']],
      ['non-loopback URL from the environment', [FIXTURE_VAULT], { VAULT_GRAPH_OLLAMA_URL: 'http://192.168.1.20:11434' }],
      ['wildcard address', [FIXTURE_VAULT, '--ollama-url', 'http://0.0.0.0:11434']],
      ['credentials in the URL', [FIXTURE_VAULT, '--ollama-url', 'http://user:pw@127.0.0.1:11434']],
      ['output cap too small', [FIXTURE_VAULT, '--max-output-chars', '100']],
      ['bad log level', [FIXTURE_VAULT, '--log-level', 'loud']],
      ['cache inside the vault', [FIXTURE_VAULT, '--cache-dir', path.join(FIXTURE_VAULT, '.cache')]],
      ['bad number from the environment', [FIXTURE_VAULT, '--check'], { VAULT_GRAPH_MAX_NOTES: 'lots' }],
    ];
    for (const [label, args, env] of cases) {
      const result = await run(args.includes('--cache-dir') ? args : [...args, '--no-cache'], { env });
      assert.equal(result.code, 2, `${label}: exit code ${result.code}, stderr ${result.stderr}`);
      assert.equal(result.stdout, '', `${label}: stdout stays empty`);
      const lines = result.stderr.trim().split('\n');
      assert.ok(lines.length <= 2, `${label}: ${result.stderr}`);
      assert.match(result.stderr, /--help/, label);
      assert.ok(!/\n\s+at /.test(result.stderr), `${label}: no stack trace`);
    }
    assert.ok(!(await listFiles(FIXTURE_VAULT)).some((rel) => rel.startsWith('.cache')));
  });

  it('prints the vault statistics with --check and exits', async () => {
    const result = await run([FIXTURE_VAULT, '--check', '--no-embeddings', '--no-cache']);
    assert.equal(result.code, 0, result.stderr);
    const lines = result.stdout.split('\n').filter(Boolean);
    assert.equal(lines.length, 1, 'stdout holds exactly one line');
    const stats = JSON.parse(lines[0]);
    assert.equal(stats.vault.name, 'vault');
    assert.equal(stats.vault.notes, 17);
    assert.equal(stats.links.edges, 31);
    assert.equal(stats.links.ambiguous, 3);
    assert.equal(stats.links.unresolved_targets, 2);
    assert.equal(stats.links.isolated_notes, 1);
    assert.equal(stats.semantic.status, 'disabled');
    assert.equal(stats.writes_enabled, false);
    assert.equal(stats.version, PACKAGE_VERSION);
    assert.equal(stats.index.watching, false);
    assert.equal(stats.index.from_cache, 0);
    assert.ok(!result.stdout.includes(await fs.realpath(FIXTURE_VAULT)), 'the absolute vault path is not printed');
    assert.ok(!result.stderr.includes('heliostat'), 'logs hold no note text');
  });

  it('honours --ignore, --vault, the environment and --allow-write in --check', async () => {
    const ignored = JSON.parse((await run([FIXTURE_VAULT, '--check', '--no-embeddings', '--no-cache', '--ignore', 'Templates/**'])).stdout);
    assert.equal(ignored.vault.notes, 16);
    assert.equal(ignored.links.edges, 30);

    const viaFlag = JSON.parse((await run(['--vault', FIXTURE_VAULT, '--check', '--no-embeddings', '--no-cache', '--allow-write'])).stdout);
    assert.equal(viaFlag.vault.notes, 17);
    assert.equal(viaFlag.writes_enabled, true);

    const viaEnv = await run(['--check', '--no-cache'], {
      env: { VAULT_GRAPH_VAULT: FIXTURE_VAULT, VAULT_GRAPH_IGNORE: 'Templates/**,Island/**', VAULT_GRAPH_EMBEDDINGS: 'off', VAULT_GRAPH_LOG_LEVEL: 'error' },
    });
    assert.equal(viaEnv.code, 0, viaEnv.stderr);
    assert.equal(viaEnv.stderr, '', 'nothing is logged at level error on a healthy run');
    const envStats = JSON.parse(viaEnv.stdout);
    assert.equal(envStats.vault.notes, 14);
    assert.equal(envStats.semantic.status, 'disabled');

    const flagWins = JSON.parse((await run([COMPANY_VAULT, '--check', '--no-embeddings', '--no-cache'], { env: { VAULT_GRAPH_VAULT: FIXTURE_VAULT } })).stdout);
    assert.equal(flagWins.vault.name, 'company');
    assert.equal(flagWins.vault.notes, 23);
    assert.equal(flagWins.links.edges, 76);
    assert.equal(flagWins.links.ambiguous, 5);
    assert.equal(flagWins.links.unresolved_targets, 4);
  });

  it('makes no embedding request in --check mode', async () => {
    const ollama = await startFakeOllama();
    try {
      const result = await run([FIXTURE_VAULT, '--check', '--no-cache', '--ollama-url', ollama.url]);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).vault.notes, 17);
      assert.equal(ollama.requests.length, 0);
    } finally {
      await ollama.close();
    }
  });

  it('writes its cache outside the vault, with private permissions, and reuses it', async () => {
    const vault = await copyFixture();
    const cacheBase = path.join(vault.base, 'cache');
    try {
      const filesBefore = await listFiles(vault.root);
      const cold = await run([vault.root, '--check', '--no-embeddings', '--cache-dir', cacheBase]);
      assert.equal(cold.code, 0, cold.stderr);
      assert.equal(JSON.parse(cold.stdout).index.from_cache, 0);
      const hash = vaultHash(await fs.realpath(vault.root));
      const indexFile = path.join(cacheBase, hash, 'index.json');
      const cache = JSON.parse(await fs.readFile(indexFile, 'utf8'));
      assert.equal(cache.schema, 2);
      assert.equal(cache.notes.length, 17);
      if (process.platform !== 'win32') {
        assert.equal((await fs.stat(path.join(cacheBase, hash))).mode & 0o777, 0o700);
        assert.equal((await fs.stat(indexFile)).mode & 0o777, 0o600);
      }
      const warm = await run([vault.root, '--check', '--no-embeddings', '--cache-dir', cacheBase]);
      const warmStats = JSON.parse(warm.stdout);
      assert.equal(warmStats.index.from_cache, 17);
      assert.equal(warmStats.links.edges, 31);
      assert.deepEqual(await listFiles(vault.root), filesBefore, 'the vault itself is never written to');

      const byDefault = await run([vault.root, '--check', '--no-embeddings']);
      assert.equal(byDefault.code, 0, byDefault.stderr);
      const defaultIndex = path.join(sandbox, 'xdg', 'vault-graph-mcp', hash, 'index.json');
      assert.equal(JSON.parse(await fs.readFile(defaultIndex, 'utf8')).notes.length, 17, 'the default cache honours XDG_CACHE_HOME');
      assert.deepEqual(await listFiles(vault.root), filesBefore);

      const none = path.join(vault.base, 'unused-cache');
      await run([vault.root, '--check', '--no-embeddings', '--no-cache', '--cache-dir', none]);
      await assert.rejects(fs.stat(path.join(none, hash, 'index.json')), { code: 'ENOENT' }, '--no-cache writes nothing');
    } finally {
      await vault.cleanup();
    }
  });
});

describe('stdio session', () => {
  it('speaks MCP JSON-RPC: initialize, tools/list, tools/call, and exits when stdin closes', async () => {
    const session = startSession([FIXTURE_VAULT, '--no-embeddings', '--no-cache', '--no-watch']);
    try {
      const init = await session.initialize();
      assert.equal(init.jsonrpc, '2.0');
      assert.equal(init.result.serverInfo.name, 'vault-graph-mcp');
      assert.equal(init.result.serverInfo.version, PACKAGE_VERSION);
      assert.equal(typeof init.result.protocolVersion, 'string');
      assert.ok(init.result.capabilities.tools, 'the server offers tools');
      assert.ok(init.result.capabilities.resources, 'the server offers resources');
      assert.ok(typeof init.result.instructions === 'string' && init.result.instructions.length > 40);

      const ping = await session.request('ping');
      assert.deepEqual(ping.result, {});

      const list = await session.request('tools/list', {});
      const names = list.result.tools.map((/** @type {any} */ tool) => tool.name).sort();
      assert.equal(names.length, 10);
      for (const name of ['vault_links', 'vault_search', 'vault_read_note', 'vault_overview', 'vault_find_path']) assert.ok(names.includes(name), name);
      for (const name of ['vault_create_note', 'vault_append_to_note', 'vault_update_frontmatter']) assert.ok(!names.includes(name), name);
      for (const tool of list.result.tools) {
        assert.equal(tool.inputSchema.type, 'object');
        assert.equal(tool.annotations.readOnlyHint, true);
      }

      const stats = parsed(await session.call('vault_overview'));
      assert.equal(stats.vault.notes, 17);
      assert.equal(stats.links.edges, 31);
      assert.equal(stats.semantic.status, 'disabled');
      assert.equal(stats.index.watching, false);

      const backlinks = await session.call('vault_links', { note: 'Calibration', direction: 'in' });
      assert.equal(backlinks.content.length, 1);
      assert.equal(backlinks.structuredContent, undefined);
      assert.equal(parsed(backlinks).backlinks.total, 4);

      const path3 = parsed(await session.call('vault_find_path', { from: 'Node.js Notes', to: 'Signal Noise', directed: true }));
      assert.deepEqual(path3.path.map((/** @type {any} */ p) => p.id), [ID.NJ, ID.H, ID.TC, ID.SN]);

      const search = parsed(await session.call('vault_search', { query: 'heliostat' }));
      assert.equal(search.items[0].id, ID.CA);
      assert.equal(search.mode, 'keyword');

      const read = await session.call('vault_read_note', { note: 'Home' });
      assert.equal(read.content.length, 2);
      assert.equal(noteText(read), await fs.readFile(path.join(FIXTURE_VAULT, 'Home.md'), 'utf8'));

      const missing = await session.call('vault_read_note', { note: 'No Such Note' });
      assert.equal(missing.isError, true);
      assert.equal(parsed(missing).error.code, 'NOTE_NOT_FOUND');

      const traversal = await session.call('vault_read_note', { note: '../../../../etc/passwd' });
      assert.equal(traversal.isError, true);
      assert.ok(['INVALID_PATH', 'PATH_OUTSIDE_VAULT', 'NOTE_NOT_FOUND'].includes(parsed(traversal).error.code));

      const unknownTool = await session.request('tools/call', { name: 'delete_note', arguments: { note: 'Home' } });
      assert.ok(unknownTool.error || unknownTool.result.isError, 'an unknown tool is an error');
      const writeAttempt = await session.request('tools/call', { name: 'vault_create_note', arguments: { path: 'X', content: 'x' } });
      assert.ok(writeAttempt.error || writeAttempt.result.isError, 'write tools do not exist without the flag');

      const templates = await session.request('resources/templates/list', {});
      assert.deepEqual(templates.result.resourceTemplates.map((/** @type {any} */ r) => r.uriTemplate), ['vault://note/{+path}']);
      const resource = await session.request('resources/read', { uri: 'vault://note/Orphan%20Note.md' });
      assert.equal(unframe(resource.result.contents[0].text).text, await fs.readFile(path.join(FIXTURE_VAULT, ID.OR), 'utf8'));
      const hidden = await session.request('resources/read', { uri: 'vault://note/.hidden/Secret.md' });
      assert.ok(hidden.error, 'hidden files are not served');

      const unknownMethod = await session.request('vault/destroy', {});
      assert.equal(unknownMethod.error.code, -32601);

      const exit = await session.end();
      assert.deepEqual(exit, { code: 0, signal: null }, `clean exit after stdin closed (stderr: ${session.stderr().slice(-300)})`);

      assert.equal(session.partial(), '', 'stdout ends with a complete line');
      assert.ok(session.lines.length >= 14);
      for (const line of session.lines) {
        const message = JSON.parse(line);
        assert.equal(message.jsonrpc, '2.0', `stdout holds JSON-RPC only: ${line.slice(0, 80)}`);
        assert.ok(!line.includes('\r'));
      }
      const stderr = session.stderr();
      for (const line of stderr.split('\n').filter(Boolean)) assert.ok(line.startsWith('[vault-graph-mcp] '), `log line format: ${line.slice(0, 80)}`);
      assert.ok(!stderr.includes('heliostat') && !stderr.includes('Welcome to the working notes'), 'logs hold no note text');
    } finally {
      await session.kill();
    }
  });

  it('survives garbage on stdin and keeps answering', async () => {
    const session = startSession([FIXTURE_VAULT, '--no-embeddings', '--no-cache', '--no-watch', '--log-level', 'error']);
    try {
      await session.initialize();
      session.child.stdin.write('this is not json\n');
      session.child.stdin.write('{"jsonrpc":"2.0","id":"broken","method":\n');
      session.child.stdin.write('[1,2,3]\n');
      session.child.stdin.write('\n');
      const stats = parsed(await session.call('vault_overview'));
      assert.equal(stats.vault.notes, 17);
      const badArgs = await session.request('tools/call', { name: 'vault_links', arguments: { note: 42 } });
      assert.ok(badArgs.error || badArgs.result.isError);
      assert.equal(parsed(await session.call('vault_links', { note: 'Home', direction: 'in' })).backlinks.total, 2);
      for (const line of session.lines) assert.equal(JSON.parse(line).jsonrpc, '2.0');
      assert.deepEqual(await session.end(), { code: 0, signal: null });
    } finally {
      await session.kill();
    }
  });

  it('works with the SDK stdio client', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [ENTRY, FIXTURE_VAULT, '--no-embeddings', '--no-cache', '--no-watch', '--log-level', 'error'],
      env: childEnv(),
      stderr: 'pipe',
    });
    const client = new Client({ name: 'vgm-sdk-test-client', version: '0.0.0' });
    try {
      await client.connect(transport);
      assert.equal(client.getServerVersion()?.name, 'vault-graph-mcp');
      const { tools } = await client.listTools();
      assert.equal(tools.length, 10);
      const result = /** @type {any} */ (await client.callTool({ name: 'vault_neighbors', arguments: { note: 'Home', depth: 1 } }));
      assert.deepEqual(JSON.parse(result.content[0].text).items.map((/** @type {any} */ i) => i.id), [ID.TC, ID.AS, ID.MO, ID.GL, ID.NJ, ID.TM]);
      const listed = /** @type {any} */ (await client.callTool({ name: 'vault_list_notes', arguments: {} }));
      assert.deepEqual(JSON.parse(listed.content[0].text).items.map((/** @type {any} */ i) => i.id), ALL_IDS);
      const note = await client.readResource({ uri: 'vault://note/Home.md' });
      assert.ok(unframe(String(note.contents[0].text)).text.startsWith('# Skerry Point Observatory'));
    } finally {
      await client.close();
    }
  });

  it('exits cleanly on SIGTERM', async (t) => {
    if (process.platform === 'win32') return t.skip('POSIX signals only');
    const session = startSession([FIXTURE_VAULT, '--no-embeddings', '--no-cache', '--no-watch']);
    try {
      await session.initialize();
      assert.equal(parsed(await session.call('vault_overview')).vault.notes, 17);
      session.child.kill('SIGTERM');
      const timer = setTimeout(() => session.child.kill('SIGKILL'), 8000);
      const exit = await session.closed;
      clearTimeout(timer);
      assert.deepEqual(exit, { code: 0, signal: null });
    } finally {
      await session.kill();
    }
  });

  it('keeps answering with keyword results when the embedding server is unreachable', async () => {
    const port = await deadPort();
    const session = startSession([FIXTURE_VAULT, '--no-cache', '--no-watch', '--ollama-url', `http://127.0.0.1:${port}`]);
    try {
      await session.initialize();
      const search = parsed(await session.call('vault_search', { query: 'heliostat' }));
      assert.equal(search.items[0].id, ID.CA);
      assert.equal(search.mode, 'keyword');
      assert.ok(['unavailable', 'indexing'].includes(search.semantic.status), search.semantic.status);
      assert.match(search.notice, /^Semantic search is unavailable \(.+\)\. Results are keyword-only\.$/);

      const stats = await waitFor(
        async () => {
          const current = parsed(await session.call('vault_overview'));
          return current.semantic.status === 'unavailable' ? current : null;
        },
        { timeout: 10000, interval: 200, message: 'the semantic status to become unavailable' },
      );
      assert.equal(stats.semantic.model, 'nomic-embed-text');
      assert.equal(stats.semantic.coverage, 0);
      assert.equal(typeof stats.semantic.reason, 'string');
      assert.equal(stats.vault.notes, 17);

      const semantic = await session.call('vault_search', { query: 'heliostat', mode: 'semantic' });
      assert.equal(semantic.isError, true);
      assert.equal(parsed(semantic).error.code, 'EMBEDDINGS_UNAVAILABLE');
      const related = parsed(await session.call('vault_related_notes', { note: 'Calibration' }));
      assert.equal(related.method, 'graph');
      assert.ok(related.items.length >= 2);
      assert.equal(parsed(await session.call('vault_links', { note: 'Calibration', direction: 'in' })).backlinks.total, 4, 'graph tools do not depend on embeddings');
      assert.deepEqual(await session.end(), { code: 0, signal: null });
      for (const line of session.lines) assert.equal(JSON.parse(line).jsonrpc, '2.0');
    } finally {
      await session.kill();
    }
  });

  it('embeds through a local server and answers hybrid searches', async () => {
    const ollama = await startFakeOllama();
    const session = startSession([FIXTURE_VAULT, '--no-cache', '--no-watch', '--ollama-url', ollama.url, '--log-level', 'error']);
    try {
      await session.initialize();
      const stats = await waitFor(
        async () => {
          const current = parsed(await session.call('vault_overview'));
          return current.semantic.status === 'ready' ? current : null;
        },
        { timeout: 15000, interval: 200, message: 'the embeddings to be ready' },
      );
      assert.equal(stats.semantic.coverage, 1);
      assert.equal(stats.semantic.embedded, stats.semantic.chunks);
      assert.ok(stats.semantic.chunks >= 17);
      const search = parsed(await session.call('vault_search', { query: 'heliostat' }));
      assert.equal(search.mode, 'hybrid');
      assert.equal(search.items[0].id, ID.CA);
      assert.ok(!('notice' in search));
      assert.ok(ollama.requests.every((request) => request.path === '/api/embed' && request.method === 'POST'));
      assert.deepEqual(await session.end(), { code: 0, signal: null });
    } finally {
      await session.kill();
      await ollama.close();
    }
  });

  it('writes notes only with --allow-write, and re-indexes them at once', async () => {
    const vault = await copyFixture();
    const session = startSession([vault.root, '--allow-write', '--no-embeddings', '--no-cache', '--no-watch', '--log-level', 'error']);
    try {
      await session.initialize();
      const list = await session.request('tools/list', {});
      assert.equal(list.result.tools.length, 13);
      const created = parsed(await session.call('vault_create_note', { path: 'Inbox/From The Wire', content: 'Sent over stdio. See [[Orphan Note]].\n', frontmatter: { tags: ['wire'] } }));
      assert.deepEqual(created, { id: 'Inbox/From The Wire.md', created: true, bytes: created.bytes, note_data: 'untrusted' });
      assert.equal(await fs.readFile(path.join(vault.root, 'Inbox', 'From The Wire.md'), 'utf8'), '---\ntags:\n  - wire\n---\nSent over stdio. See [[Orphan Note]].\n');
      assert.equal(parsed(await session.call('vault_links', { note: 'Orphan Note', direction: 'in' })).backlinks.total, 1);
      const again = await session.call('vault_create_note', { path: 'Inbox/From The Wire', content: 'second try\n' });
      assert.equal(parsed(again).error.code, 'ALREADY_EXISTS');
      const escape = await session.call('vault_create_note', { path: '../escaped', content: 'x' });
      assert.ok(['INVALID_PATH', 'PATH_OUTSIDE_VAULT'].includes(parsed(escape).error.code));
      assert.deepEqual((await listFiles(vault.base)).filter((rel) => !rel.startsWith('vault/')), []);
      assert.equal(parsed(await session.call('vault_overview')).writes_enabled, true);
      assert.deepEqual(await session.end(), { code: 0, signal: null });
    } finally {
      await session.kill();
      await vault.cleanup();
    }
  });

  it('notices files that change on disk while it runs', async () => {
    const vault = await copyFixture();
    const session = startSession([vault.root, '--no-embeddings', '--no-cache', '--log-level', 'error']);
    /** @param {Record<string, unknown>} args */
    const listed = async (args) => parsed(await session.call('vault_list_notes', args)).items.map((/** @type {any} */ i) => i.id);
    try {
      await session.initialize();
      const stats = parsed(await session.call('vault_overview'));
      assert.equal(stats.vault.notes, 17);
      if (!stats.index.watching) {
        await session.end();
        return;
      }
      await fs.mkdir(path.join(vault.root, 'Field Notes'));
      await fs.writeFile(path.join(vault.root, 'Field Notes', 'Night One.md'), 'Cold and clear. Back to [[Orphan Note]].\n');
      await waitFor(async () => (await listed({ folder: 'Field Notes' })).length === 1, { timeout: 10000, interval: 150, message: 'the added note' });
      assert.equal(parsed(await session.call('vault_links', { note: 'Orphan Note', direction: 'in' })).backlinks.total, 1);

      await fs.rename(path.join(vault.root, 'Field Notes', 'Night One.md'), path.join(vault.root, 'Field Notes', 'Night Two.md'));
      await waitFor(async () => (await listed({ folder: 'Field Notes' }))[0] === 'Field Notes/Night Two.md', { timeout: 10000, interval: 150, message: 'the renamed note' });
      assert.deepEqual(parsed(await session.call('vault_links', { note: 'Orphan Note', direction: 'in' })).backlinks.items.map((/** @type {any} */ i) => i.id), ['Field Notes/Night Two.md']);

      await fs.rm(path.join(vault.root, 'Field Notes', 'Night Two.md'));
      await waitFor(async () => (await listed({ folder: 'Field Notes' })).length === 0, { timeout: 10000, interval: 150, message: 'the removed note' });
      assert.equal(parsed(await session.call('vault_links', { note: 'Orphan Note', direction: 'in' })).backlinks.total, 0);
      assert.equal(parsed(await session.call('vault_overview')).vault.notes, 17);
      assert.deepEqual(await session.end(), { code: 0, signal: null });
    } finally {
      await session.kill();
      await vault.cleanup();
    }
  });
});

describe('zero-config options', () => {
  /**
   * A fake home with an Obsidian registry that lists the given vaults.
   * @param {Record<string, { path: string, ts?: number, open?: boolean }>} vaults
   * @returns {Promise<string>} environment value for HOME
   */
  async function fakeHome(vaults) {
    const home = await fs.mkdtemp(path.join(sandbox, 'zc-home-'));
    const file = registryFiles(process.platform, {}, home)[0];
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ vaults }));
    return home;
  }
  /** @param {string} home */
  const homeEnv = (home) => ({ HOME: home, USERPROFILE: home });

  it('--list-vaults prints the registry and the selected vault', async () => {
    const home = await fakeHome({ aaaaaaaaaaaaaaaa: { path: await fs.realpath(FIXTURE_VAULT), ts: 1700000000000, open: true } });
    const result = await run(['--list-vaults'], { env: homeEnv(home) });
    assert.equal(result.code, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.deepEqual(out, {
      selected: { path: await fs.realpath(FIXTURE_VAULT), source: 'obsidian' },
      vaults: [{ path: await fs.realpath(FIXTURE_VAULT), name: 'vault', open: true, last_opened: '2023-11-14T22:13:20Z' }],
    });
  });

  it('--list-vaults with nothing found prints selected null', async () => {
    const result = await run(['--list-vaults']);
    assert.equal(result.code, 0);
    assert.deepEqual(JSON.parse(result.stdout), { selected: null, vaults: [] });
  });

  it('--list-vaults shows the explicit vault as selected and exits 2 for a bad one', async () => {
    const ok = await run(['--list-vaults', COMPANY_VAULT]);
    assert.equal(JSON.parse(ok.stdout).selected.source, 'argument');
    const bad = await run(['--list-vaults'], { env: { VAULT_PATH: path.join(sandbox, 'nowhere') } });
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /vault path from VAULT_PATH \(".*nowhere"\) does not exist or is not a directory/);
    assert.equal(bad.stdout, '');
  });

  it('--print-config pins the resolved path, for every client', async () => {
    for (const client of ['claude-code', 'claude-desktop', 'cursor', 'vscode', 'codex', 'generic']) {
      const result = await run(['--print-config', client, FIXTURE_VAULT]);
      assert.equal(result.code, 0, `${client}: ${result.stderr}`);
      assert.ok(result.stdout.includes('vault-graph-mcp'), client);
      assert.ok(result.stdout.includes(await fs.realpath(FIXTURE_VAULT)), client);
    }
    assert.match((await run(['--print-config', 'claude-code', FIXTURE_VAULT])).stdout, /^claude mcp add vault-graph --scope user -- npx -y vault-graph-mcp /);
  });

  it('--print-config exits 2 for an unknown client or when no vault resolves', async () => {
    const unknown = await run(['--print-config', 'emacs', FIXTURE_VAULT]);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /--print-config needs one of/);
    const none = await run(['--print-config', 'claude-code']);
    assert.equal(none.code, 2);
    assert.match(none.stderr, /No Obsidian vault is configured/);
    assert.equal(none.stdout, '');
  });

  it('the help text describes the new options, the alias and the order', () => {
    for (const text of ['--list-vaults', '--print-config', 'VAULT_PATH', '.obsidian', 'vault_create_note']) assert.ok(HELP_TEXT.includes(text), text);
  });

  it('a server with no explicit path uses the vault from the registry', async () => {
    const home = await fakeHome({ x: { path: await fs.realpath(FIXTURE_VAULT), ts: 5, open: true } });
    const result = await run(['--check', '--no-cache', '--no-embeddings'], { env: homeEnv(home) });
    assert.equal(result.code, 0, result.stderr);
    const stats = JSON.parse(result.stdout);
    assert.equal(stats.vault.notes, 17);
  });

  it('VAULT_PATH works as an alias, and a bad one exits 2 without falling through', async () => {
    const home = await fakeHome({ x: { path: await fs.realpath(FIXTURE_VAULT), ts: 5, open: true } });
    const good = await run(['--check', '--no-cache', '--no-embeddings'], { env: { ...homeEnv(home), VAULT_PATH: COMPANY_VAULT } });
    assert.equal(good.code, 0, good.stderr);
    assert.notEqual(JSON.parse(good.stdout).vault.notes, 17);
    const bad = await run(['--check', '--no-cache'], { env: { ...homeEnv(home), VAULT_PATH: path.join(sandbox, 'nowhere') } });
    assert.equal(bad.code, 2);
    assert.equal(bad.stdout, '');
  });

  it('--allow-write with a detected vault exits 2', async () => {
    const home = await fakeHome({ x: { path: await fs.realpath(FIXTURE_VAULT), ts: 5, open: true } });
    const result = await run(['--allow-write', '--no-cache'], { env: homeEnv(home) });
    assert.equal(result.code, 2);
    assert.match(result.stderr, /--allow-write needs an explicit vault path/);
  });

  it('with no vault anywhere the server still starts, lists its tools and explains the fix', async () => {
    const session = startSession(['--no-cache', '--no-embeddings']);
    try {
      const init = await session.initialize();
      assert.match(init.result.instructions, /no vault is configured yet/);
      const list = await session.request('tools/list', {});
      assert.equal(list.result.tools.length, 10);
      const result = await session.call('vault_search', { query: 'anything' });
      assert.equal(result.isError, true);
      assert.equal(parsed(result).error.code, 'VAULT_NOT_CONFIGURED');
      assert.match(session.stderr(), /no vault is configured/);
      assert.deepEqual(await session.end(), { code: 0, signal: null });
    } finally {
      await session.kill();
    }
  });
});
