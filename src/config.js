/**
 * CLI and environment parsing, defaults and validation.
 *
 * `parseCli` is pure (no file system access) so it can be tested directly.
 * `loadConfig` adds the checks that need the file system.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { NOT_CONFIGURED_TEXT } from './descriptions.js';
import { TRIED, checkExplicitVault, cleanValue, resolveVault } from './detect.js';
import { VaultError } from './errors.js';
import { isLoopbackHost } from './search/http.js';
import { CLIENT_IDS } from './snippets.js';
import { sha256Hex } from './util/fsx.js';

/**
 * @typedef {Object} Config
 * @property {string} vaultRoot            real absolute path
 * @property {string} vaultName            basename of vaultRoot
 * @property {boolean} allowWrite
 * @property {string[]} ignore
 * @property {number} maxFileSize
 * @property {number} maxNotes
 * @property {number} maxOutputChars
 * @property {string|null} cacheDir        <base>/<vaultHash>, or null with --no-cache
 * @property {boolean} watch
 * @property {{ enabled: boolean, url: string, model: string, allowRemote: boolean,
 *              docPrefix: string, queryPrefix: string, batchSize: number,
 *              batchTimeoutMs: number, queryTimeoutMs: number }} embeddings
 * @property {'error'|'warn'|'info'|'debug'} logLevel
 * @property {boolean} check
 * @property {'argument'|'environment'|'cwd'|'obsidian'} [vaultSource]  how the vault was selected
 * @property {number} [otherVaults]        other vaults in Obsidian's registry (cwd and obsidian sources)
 * @property {{ tried: string[], problem?: string }} [unconfigured]  set when no vault was found: the server answers every tool call with VAULT_NOT_CONFIGURED
 */

export const NOT_CONFIGURED_MESSAGE = NOT_CONFIGURED_TEXT;

export const DEFAULTS = Object.freeze({
  maxFileSize: 2097152,
  maxNotes: 50000,
  maxOutputChars: 24000,
  minOutputChars: 8000,
  maxOutputCharsLimit: 200000,
  ollamaUrl: 'http://127.0.0.1:11434',
  embeddingModel: 'nomic-embed-text',
  logLevel: 'info',
  embeddingBatchSize: 16,
  embeddingBatchTimeoutMs: 60000,
  embeddingQueryTimeoutMs: 5000,
});

const LOG_LEVELS = ['error', 'warn', 'info', 'debug'];

export const HELP_TEXT = `vault-graph-mcp: MCP server for a folder of Markdown notes (Obsidian vault)

Usage:
  vault-graph-mcp [vault] [options]

The vault is the first argument, --vault, VAULT_GRAPH_VAULT or VAULT_PATH. Without
any of them the server uses the current folder when it holds a ".obsidian" folder,
then the vault that Obsidian opened last.

Options:
  --vault <path>             Vault root directory (or first positional argument).
                             Env: VAULT_GRAPH_VAULT (alias: VAULT_PATH)
  --allow-write              Register the write tools (vault_create_note, vault_append_to_note,
                             vault_update_frontmatter). Off by default. Needs an explicit
                             vault path. No env variable.
  --ignore <glob>            Extra ignore glob. Repeatable.
                             Env: VAULT_GRAPH_IGNORE (comma separated)
  --max-file-size <bytes>    Skip larger files. Default ${DEFAULTS.maxFileSize}.
                             Env: VAULT_GRAPH_MAX_FILE_SIZE
  --max-notes <n>            Stop indexing at this many notes. Default ${DEFAULTS.maxNotes}.
                             Env: VAULT_GRAPH_MAX_NOTES
  --max-output-chars <n>     Cap on the text size of one tool result (${DEFAULTS.minOutputChars} to
                             ${DEFAULTS.maxOutputCharsLimit}). Default ${DEFAULTS.maxOutputChars}.
                             Env: VAULT_GRAPH_MAX_OUTPUT_CHARS
  --cache-dir <path>         Cache base directory. Must be outside the vault.
                             Env: VAULT_GRAPH_CACHE_DIR
  --no-cache                 Do not read or write any cache.
  --no-watch                 Do not watch the vault for changes. Stat sweeps still run.
  --no-embeddings            Disable semantic search. No network calls at all.
                             Env: VAULT_GRAPH_EMBEDDINGS=off
  --ollama-url <url>         Embedding endpoint. Default ${DEFAULTS.ollamaUrl}.
                             Env: VAULT_GRAPH_OLLAMA_URL
  --embedding-model <name>   Ollama embedding model. Default ${DEFAULTS.embeddingModel}.
                             Env: VAULT_GRAPH_EMBEDDING_MODEL
  --allow-remote-embeddings  Permit a non-loopback embedding URL. No env variable.
  --log-level <level>        error, warn, info or debug. Logs go to stderr. Default ${DEFAULTS.logLevel}.
                             Env: VAULT_GRAPH_LOG_LEVEL
  --check                    Build the index, print vault statistics as JSON, exit.
  --list-vaults              Print the vaults Obsidian knows about and the one this
                             server would use, as JSON, then exit.
  --print-config <client>    Print the setup snippet for claude-code, claude-desktop, cursor,
                             vscode, codex or generic, with the vault path pinned, then exit.
  -h, --help                 Show this help.
  -v, --version              Show the version.

Exit codes: 0 success, 1 runtime failure, 2 usage or configuration error.
`;

const CLI_OPTIONS = /** @type {const} */ ({
  vault: { type: 'string' },
  'allow-write': { type: 'boolean' },
  ignore: { type: 'string', multiple: true },
  'max-file-size': { type: 'string' },
  'max-notes': { type: 'string' },
  'max-output-chars': { type: 'string' },
  'cache-dir': { type: 'string' },
  'no-cache': { type: 'boolean' },
  'no-watch': { type: 'boolean' },
  'no-embeddings': { type: 'boolean' },
  'ollama-url': { type: 'string' },
  'embedding-model': { type: 'string' },
  'allow-remote-embeddings': { type: 'boolean' },
  'log-level': { type: 'string' },
  check: { type: 'boolean' },
  'list-vaults': { type: 'boolean' },
  'print-config': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
});

/** @param {string} message */
function usage(message) {
  return new VaultError('INVALID_ARGUMENT', message);
}

/**
 * @param {string|undefined} raw
 * @param {string} name
 * @param {number} fallback
 * @returns {number}
 */
function parseCount(raw, name, fallback) {
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d{1,15}$/.test(raw.trim())) throw usage(`${name} must be a whole number, got "${raw}"`);
  return Number(raw.trim());
}

/** @param {unknown} value */
function nonEmpty(value) {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * Parses arguments and environment into plain options. Pure: no file system access.
 *
 * @param {string[]} argv arguments after the script name
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ help: boolean, version: boolean, listVaults: boolean, printConfig: string|undefined, options: {
 *   vault: string|undefined, vaultSource: 'argument'|'environment'|undefined, vaultFrom: string|null, allowWrite: boolean, ignore: string[], maxFileSize: number, maxNotes: number,
 *   maxOutputChars: number, cacheDir: string|undefined, noCache: boolean, noWatch: boolean, noEmbeddings: boolean,
 *   cache: boolean, watch: boolean, embeddings: boolean, ollamaUrl: string, embeddingModel: string,
 *   allowRemoteEmbeddings: boolean, logLevel: 'error'|'warn'|'info'|'debug', check: boolean } }}
 * @throws {VaultError} INVALID_ARGUMENT
 */
export function parseCli(argv, env = {}) {
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], options: CLI_OPTIONS, strict: true, allowPositionals: true });
  } catch (err) {
    const message = err instanceof Error ? err.message.split('\n')[0] : 'invalid arguments';
    throw usage(message);
  }
  const { values, positionals } = parsed;

  if (positionals.length > 1) throw usage(`expected one vault path, got ${positionals.length}`);
  if (positionals.length === 1 && values.vault !== undefined && values.vault !== positionals[0]) {
    throw usage('vault path given twice (positional argument and --vault)');
  }
  /** @type {string|undefined} */
  let vault;
  /** @type {'argument'|'environment'|undefined} */
  let vaultSource;
  /** @type {string|null} */
  let vaultFrom = null;
  for (const [value, source, from] of /** @type {const} */ ([
    [values.vault, 'argument', '--vault'],
    [positionals[0], 'argument', 'the first argument'],
    [env.VAULT_GRAPH_VAULT, 'environment', 'VAULT_GRAPH_VAULT'],
    [env.VAULT_PATH, 'environment', 'VAULT_PATH'],
  ])) {
    if (cleanValue(value) !== undefined) {
      vault = value;
      vaultSource = source;
      vaultFrom = from;
      break;
    }
  }

  const printConfig = nonEmpty(values['print-config']);
  if (printConfig !== undefined && !CLIENT_IDS.includes(/** @type {any} */ (printConfig))) {
    throw usage(`--print-config needs one of: ${CLIENT_IDS.join(', ')}`);
  }

  let ignore = [];
  if (values.ignore && values.ignore.length > 0) ignore = values.ignore;
  else if (nonEmpty(env.VAULT_GRAPH_IGNORE)) ignore = String(env.VAULT_GRAPH_IGNORE).split(',');
  ignore = ignore.map((g) => g.trim()).filter((g) => g !== '');
  for (const glob of ignore) {
    if (glob.length > 1024 || glob.includes('\0')) throw usage('ignore glob is not valid');
  }

  const maxFileSize = parseCount(values['max-file-size'] ?? env.VAULT_GRAPH_MAX_FILE_SIZE, '--max-file-size', DEFAULTS.maxFileSize);
  const maxNotes = parseCount(values['max-notes'] ?? env.VAULT_GRAPH_MAX_NOTES, '--max-notes', DEFAULTS.maxNotes);
  const maxOutputChars = parseCount(
    values['max-output-chars'] ?? env.VAULT_GRAPH_MAX_OUTPUT_CHARS,
    '--max-output-chars',
    DEFAULTS.maxOutputChars,
  );
  if (maxFileSize < 1) throw usage('--max-file-size must be at least 1');
  if (maxNotes < 1) throw usage('--max-notes must be at least 1');
  if (maxOutputChars < DEFAULTS.minOutputChars || maxOutputChars > DEFAULTS.maxOutputCharsLimit) {
    throw usage(`--max-output-chars must be between ${DEFAULTS.minOutputChars} and ${DEFAULTS.maxOutputCharsLimit}`);
  }

  const logLevel = (nonEmpty(values['log-level']) ?? nonEmpty(env.VAULT_GRAPH_LOG_LEVEL) ?? DEFAULTS.logLevel).toLowerCase();
  if (!LOG_LEVELS.includes(logLevel)) throw usage(`--log-level must be one of ${LOG_LEVELS.join(', ')}`);

  const envEmbeddings = (env.VAULT_GRAPH_EMBEDDINGS ?? '').trim().toLowerCase();
  const embeddingsOff = ['off', '0', 'false', 'no'].includes(envEmbeddings);
  if (envEmbeddings !== '' && !embeddingsOff && !['on', '1', 'true', 'yes'].includes(envEmbeddings)) {
    throw usage('VAULT_GRAPH_EMBEDDINGS must be "on" or "off"');
  }
  const noEmbeddings = values['no-embeddings'] === true || embeddingsOff;
  const noCache = values['no-cache'] === true;
  const noWatch = values['no-watch'] === true;

  const embeddingModel = (nonEmpty(values['embedding-model']) ?? nonEmpty(env.VAULT_GRAPH_EMBEDDING_MODEL) ?? DEFAULTS.embeddingModel).trim();
  if (embeddingModel === '' || embeddingModel.length > 200 || /[\0-\x1f]/.test(embeddingModel)) {
    throw usage('--embedding-model is not valid');
  }

  return {
    help: values.help === true,
    version: values.version === true,
    listVaults: values['list-vaults'] === true,
    printConfig,
    options: {
      vault,
      vaultSource,
      vaultFrom,
      allowWrite: values['allow-write'] === true,
      ignore,
      maxFileSize,
      maxNotes,
      maxOutputChars,
      cacheDir: nonEmpty(values['cache-dir']) ?? nonEmpty(env.VAULT_GRAPH_CACHE_DIR),
      noCache,
      noWatch,
      noEmbeddings,
      cache: !noCache,
      watch: !noWatch,
      embeddings: !noEmbeddings,
      ollamaUrl: nonEmpty(values['ollama-url']) ?? nonEmpty(env.VAULT_GRAPH_OLLAMA_URL) ?? DEFAULTS.ollamaUrl,
      embeddingModel,
      allowRemoteEmbeddings: values['allow-remote-embeddings'] === true,
      logLevel: /** @type {'error'|'warn'|'info'|'debug'} */ (logLevel),
      check: values.check === true,
    },
  };
}

/**
 * Validates an embedding endpoint URL. Loopback only unless `allowRemote` is set.
 * Host names are compared as text and never resolved through DNS.
 *
 * @param {string} url
 * @param {boolean} [allowRemote]
 * @returns {URL}
 * @throws {VaultError} INVALID_ARGUMENT
 */
export function checkEmbeddingsUrl(url, allowRemote = false) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    throw usage('embedding URL is not a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw usage('embedding URL must use http or https');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw usage('embedding URL must not contain a user name or password');
  }
  const host = parsed.hostname;
  const loopback = isLoopbackHost(host);
  if (!loopback && !allowRemote) {
    throw usage(
      `embedding URL host "${host}" is not a loopback address. Note text would leave this machine. ` +
        'Pass --allow-remote-embeddings to permit it',
    );
  }
  return parsed;
}

/**
 * @param {string} vaultRoot real absolute vault path
 * @returns {string} 16 hex characters
 */
export function vaultHash(vaultRoot) {
  return sha256Hex(String(vaultRoot), 16);
}

/**
 * @param {Record<string, string|undefined>} env
 * @param {string} [platform]
 * @param {string} [home]
 * @returns {string} cache base directory (the per-vault folder goes below it)
 */
export function defaultCacheBase(env = {}, platform = process.platform, home = os.homedir()) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (nonEmpty(env.XDG_CACHE_HOME)) return p.join(String(env.XDG_CACHE_HOME), 'vault-graph-mcp');
  if (platform === 'win32') {
    const local = nonEmpty(env.LOCALAPPDATA) ?? p.join(home, 'AppData', 'Local');
    return p.join(local, 'vault-graph-mcp', 'Cache');
  }
  return p.join(home, '.cache', 'vault-graph-mcp');
}

/**
 * Document and query prefixes for a model (section 4 of the spec).
 * @param {string} model
 * @returns {{ docPrefix: string, queryPrefix: string }}
 */
export function embeddingPrefixes(model) {
  if (String(model).startsWith('nomic-embed-text')) {
    return { docPrefix: 'search_document: ', queryPrefix: 'search_query: ' };
  }
  return { docPrefix: '', queryPrefix: '' };
}

/**
 * Longest existing ancestor of `abs`, resolved through realpath, with the
 * missing tail appended. Used to compare a not-yet-created cache directory
 * with the vault root.
 * @param {string} abs
 * @returns {Promise<string>}
 */
async function realpathLoose(abs) {
  let current = path.resolve(abs);
  const tail = [];
  for (;;) {
    try {
      const real = await fs.realpath(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(abs);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Turns plain options into a Config: resolves the vault path, validates the
 * values and fills in defaults. Used by `loadConfig` (after the CLI is parsed)
 * and by `src/embed.js` (no argument list).
 *
 * @param {Record<string, any>} options same field names as the `options` of `parseCli`; only `vault` is required
 * @param {Record<string, string|undefined>} [env] used for the default cache location
 * @returns {Promise<Config>}
 * @throws {VaultError} INVALID_ARGUMENT
 */
export async function buildConfig(options, env = {}) {
  if (!options.vault) {
    throw usage('no vault path given. Pass it as the first argument or set VAULT_GRAPH_VAULT');
  }
  const maxOutputChars = options.maxOutputChars ?? DEFAULTS.maxOutputChars;
  if (!Number.isInteger(maxOutputChars) || maxOutputChars < DEFAULTS.minOutputChars || maxOutputChars > DEFAULTS.maxOutputCharsLimit) {
    throw usage(`--max-output-chars must be between ${DEFAULTS.minOutputChars} and ${DEFAULTS.maxOutputCharsLimit}`);
  }

  const vaultRoot = await checkExplicitVault(String(options.vault), options.vaultSource === 'environment' ? options.vaultFrom ?? null : null);

  // The URL is validated even when embeddings are off, so a risky setting never goes unnoticed.
  const url = checkEmbeddingsUrl(options.ollamaUrl ?? DEFAULTS.ollamaUrl, options.allowRemoteEmbeddings === true);

  /** @type {string|null} */
  let cacheDir = null;
  if (options.cache !== false) {
    const base = options.cacheDir ? path.resolve(options.cacheDir) : defaultCacheBase(env);
    const realBase = await realpathLoose(base);
    if (realBase === vaultRoot || realBase.startsWith(vaultRoot + path.sep)) {
      throw usage('cache directory must not be inside the vault');
    }
    cacheDir = path.join(realBase, vaultHash(vaultRoot));
  }

  const model = options.embeddingModel ?? DEFAULTS.embeddingModel;
  const prefixes = embeddingPrefixes(model);
  return {
    vaultRoot,
    vaultName: path.basename(vaultRoot),
    allowWrite: options.allowWrite === true,
    ignore: options.ignore ?? [],
    maxFileSize: options.maxFileSize ?? DEFAULTS.maxFileSize,
    maxNotes: options.maxNotes ?? DEFAULTS.maxNotes,
    maxOutputChars,
    cacheDir,
    watch: options.watch !== false,
    embeddings: {
      enabled: options.embeddings !== false,
      url: url.href.replace(/\/+$/, ''),
      model,
      allowRemote: options.allowRemoteEmbeddings === true,
      docPrefix: prefixes.docPrefix,
      queryPrefix: prefixes.queryPrefix,
      batchSize: DEFAULTS.embeddingBatchSize,
      batchTimeoutMs: DEFAULTS.embeddingBatchTimeoutMs,
      queryTimeoutMs: DEFAULTS.embeddingQueryTimeoutMs,
    },
    logLevel: options.logLevel ?? DEFAULTS.logLevel,
    check: options.check === true,
    vaultSource: options.vaultSource ?? 'argument',
    otherVaults: options.otherVaults ?? 0,
  };
}

/**
 * Config of a server that found no vault. It has no index and no embeddings.
 * @param {Record<string, any>} options
 * @param {string} [problem] why the vault the owner named could not be used
 * @returns {Config}
 */
function unconfiguredConfig(options, problem) {
  return {
    vaultRoot: '',
    vaultName: '',
    allowWrite: false,
    ignore: [],
    maxFileSize: options.maxFileSize ?? DEFAULTS.maxFileSize,
    maxNotes: options.maxNotes ?? DEFAULTS.maxNotes,
    maxOutputChars: options.maxOutputChars ?? DEFAULTS.maxOutputChars,
    cacheDir: null,
    watch: false,
    embeddings: {
      enabled: false,
      url: DEFAULTS.ollamaUrl,
      model: DEFAULTS.embeddingModel,
      allowRemote: false,
      docPrefix: '',
      queryPrefix: '',
      batchSize: DEFAULTS.embeddingBatchSize,
      batchTimeoutMs: DEFAULTS.embeddingBatchTimeoutMs,
      queryTimeoutMs: DEFAULTS.embeddingQueryTimeoutMs,
    },
    logLevel: options.logLevel ?? DEFAULTS.logLevel,
    check: false,
    unconfigured: { tried: [...TRIED], ...(problem ? { problem } : {}) },
  };
}

/**
 * Full configuration: parses the arguments, finds the vault, validates and fills in defaults.
 *
 * @param {string[]} argv
 * @param {Record<string, string|undefined>} [env]
 * @param {{ cwd?: string, platform?: string, home?: string }} [where] working directory, platform and home
 *   directory used to find the vault. They default to the real ones. Tests pass their own.
 * @returns {Promise<Config>} a config with `unconfigured` set when no vault was found and the server may start anyway
 * @throws {VaultError} INVALID_ARGUMENT, also when no vault was found and `--check` or `--allow-write` is set
 */
export async function loadConfig(argv, env = {}, where = {}) {
  const { options } = parseCli(argv, env);
  /** @type {Awaited<ReturnType<typeof resolveVault>>} */
  let resolved;
  try {
    resolved = await resolveVault(options, env, where.cwd ?? process.cwd(), where.platform ?? process.platform, where.home ?? os.homedir());
  } catch (err) {
    // A path the owner named is wrong. A server that exits shows the client only "disconnected".
    // Starting without a vault lets the model tell the user which path failed.
    if (!(err instanceof VaultError) || options.check || options.allowWrite) throw err;
    return unconfiguredConfig(options, err.message);
  }
  if (!resolved) {
    if (options.check || options.allowWrite) throw usage(NOT_CONFIGURED_MESSAGE);
    return unconfiguredConfig(options);
  }
  if (options.allowWrite && resolved.source !== 'argument' && resolved.source !== 'environment') {
    throw usage('--allow-write needs an explicit vault path');
  }
  return buildConfig(
    { ...options, vault: resolved.path, vaultSource: resolved.source, vaultFrom: resolved.from, otherVaults: resolved.otherVaults },
    env,
  );
}
