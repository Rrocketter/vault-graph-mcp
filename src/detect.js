/**
 * Finds the vault when the owner did not name one.
 *
 * Order: --vault or the first argument, VAULT_GRAPH_VAULT, VAULT_PATH, the
 * working directory when it directly holds a ".obsidian" folder, then the
 * vault registry that Obsidian keeps in "obsidian.json". The platform, the
 * environment, the home directory and the working directory are parameters, so
 * every platform can be tested on one machine.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { VaultError } from './errors.js';

/** Registry files larger than this are ignored. */
const MAX_REGISTRY_BYTES = 1048576;

/** The sources in the order they are tried. Reported with VAULT_NOT_CONFIGURED. */
export const TRIED = Object.freeze(['argument', 'VAULT_GRAPH_VAULT', 'VAULT_PATH', 'cwd', 'obsidian.json']);

/**
 * @typedef {{ path: string, name: string, open: boolean, ts: number }} RegistryEntry
 * @typedef {'argument'|'environment'|'cwd'|'obsidian'} VaultSource
 * @typedef {{ path: string, source: VaultSource, from: string|null, otherVaults: number }} ResolvedVault
 */

/**
 * A value that is empty, only white space, or an unexpanded "${...}" placeholder counts as not set.
 * @param {unknown} value
 * @returns {string|undefined}
 */
export function cleanValue(value) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (text === '' || text.startsWith('${')) return undefined;
  return value;
}

/**
 * Candidate locations of Obsidian's vault registry.
 *
 * @param {string} platform process.platform value
 * @param {Record<string, string|undefined>} env
 * @param {string} home
 * @returns {string[]}
 */
export function registryFiles(platform, env, home) {
  if (platform === 'darwin') {
    return [path.posix.join(home, 'Library', 'Application Support', 'obsidian', 'obsidian.json')];
  }
  if (platform === 'win32') {
    const w = path.win32;
    const base = cleanValue(env.APPDATA) ?? w.join(home, 'AppData', 'Roaming');
    return [w.join(base, 'obsidian', 'obsidian.json')];
  }
  const p = path.posix;
  const config = cleanValue(env.XDG_CONFIG_HOME) ?? p.join(home, '.config');
  return [
    p.join(config, 'obsidian', 'obsidian.json'),
    p.join(home, '.var', 'app', 'md.obsidian.Obsidian', 'config', 'obsidian', 'obsidian.json'),
    p.join(home, 'snap', 'obsidian', 'current', '.config', 'obsidian', 'obsidian.json'),
  ];
}

/**
 * Reads every registry file that exists and merges the vaults they list.
 * A file that is too large, unreadable or not valid JSON is skipped. An entry
 * counts when its path is absolute and names an existing directory.
 *
 * @param {string[]} files
 * @param {{ debug?: (message: string, fields?: unknown) => void }} [log]
 * @returns {Promise<RegistryEntry[]>} de-duplicated by real path
 */
export async function readRegistry(files, log = {}) {
  /** @type {Map<string, RegistryEntry>} */
  const byReal = new Map();
  for (const file of files) {
    let data;
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile()) continue;
      if (stat.size > MAX_REGISTRY_BYTES) {
        log.debug?.('registry file skipped', { reason: 'too large' });
        continue;
      }
      data = JSON.parse(await fs.readFile(file, 'utf8'));
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String(/** @type {any} */ (err).code) : 'invalid';
      if (code !== 'ENOENT') log.debug?.('registry file skipped', { reason: code === 'invalid' ? 'not valid JSON' : code });
      continue;
    }
    const vaults = data && typeof data === 'object' ? data.vaults : null;
    if (!vaults || typeof vaults !== 'object' || Array.isArray(vaults)) continue;
    for (const raw of Object.values(vaults)) {
      if (!raw || typeof raw !== 'object') continue;
      const entry = /** @type {Record<string, unknown>} */ (raw);
      if (typeof entry.path !== 'string' || !path.isAbsolute(entry.path)) continue;
      try {
        const real = await fs.realpath(entry.path);
        if (!(await fs.stat(real)).isDirectory()) continue;
        const ts = typeof entry.ts === 'number' && Number.isFinite(entry.ts) ? entry.ts : 0;
        const open = entry.open === true;
        const existing = byReal.get(real);
        if (existing) {
          existing.open = existing.open || open;
          existing.ts = Math.max(existing.ts, ts);
        } else {
          byReal.set(real, { path: real, name: path.basename(real), open, ts });
        }
      } catch {
        // The folder is gone. The entry does not count.
      }
    }
  }
  return [...byReal.values()];
}

/**
 * One vault: the only one, else the only open one, else the most recently
 * opened (among the open ones when several are open). Ties go to the path that
 * sorts first by code point.
 *
 * @param {RegistryEntry[]} entries
 * @returns {RegistryEntry|null}
 */
export function selectVault(entries) {
  if (entries.length === 0) return null;
  if (entries.length === 1) return entries[0];
  const open = entries.filter((e) => e.open);
  if (open.length === 1) return open[0];
  const pool = open.length > 1 ? open : entries;
  return [...pool].sort((a, b) => b.ts - a.ts || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))[0];
}

/**
 * @param {string} dir
 * @returns {Promise<boolean>} true when the directory directly holds a ".obsidian" folder
 */
async function hasObsidianFolder(dir) {
  try {
    return (await fs.stat(path.join(dir, '.obsidian'))).isDirectory();
  } catch {
    return false;
  }
}

/**
 * @param {string} dir
 * @returns {Promise<string>}
 */
async function realOrSame(dir) {
  try {
    return await fs.realpath(dir);
  } catch {
    return dir;
  }
}

/**
 * Checks a path that the owner named. It never falls back to detection.
 * @param {string} vault
 * @param {string|null} from where the value came from, for example "VAULT_PATH"
 * @returns {Promise<string>} real path
 * @throws {VaultError} INVALID_ARGUMENT
 */
export async function checkExplicitVault(vault, from) {
  // The path is the owner's own input. Naming it lets them spot a typo.
  const shown = [...String(vault).replace(/[\p{Cc}\u2028\u2029]/gu, '')].slice(0, 200).join('');
  const label = from ? `vault path from ${from} ("${shown}")` : `vault path "${shown}"`;
  try {
    const real = await fs.realpath(path.resolve(vault));
    if (!(await fs.stat(real)).isDirectory()) throw new VaultError('INVALID_ARGUMENT', `${label} does not exist or is not a directory`);
    return real;
  } catch (err) {
    if (err instanceof VaultError) throw err;
    throw new VaultError('INVALID_ARGUMENT', `${label} does not exist or is not a directory`);
  }
}

/**
 * @param {unknown} value
 * @returns {boolean} true for an unexpanded "${...}" placeholder, which a client leaves when it does not fill in a setting
 */
function isPlaceholder(value) {
  return typeof value === 'string' && value.trim().startsWith('${');
}

/**
 * Resolves the vault. The first source that yields a value decides.
 *
 * @param {{ vault?: string, vaultSource?: 'argument'|'environment', vaultFrom?: string|null }} options explicit value from the command line or the environment, as parsed
 * @param {Record<string, string|undefined>} env
 * @param {string} cwd
 * @param {string} platform
 * @param {string} home
 * @param {{ debug?: (message: string, fields?: unknown) => void }} [log]
 * @returns {Promise<ResolvedVault|null>} null when nothing is found
 * @throws {VaultError} INVALID_ARGUMENT when an explicit path is not a directory
 */
export async function resolveVault(options, env, cwd, platform, home, log = {}) {
  /** @type {Array<[string, string, 'argument'|'environment']>} */
  const explicit = [];
  const sources = /** @type {Array<[unknown, string, 'argument'|'environment']>} */ ([
    [options?.vault, options?.vaultFrom ?? 'the command line', options?.vaultSource ?? 'argument'],
    [env.VAULT_GRAPH_VAULT, 'VAULT_GRAPH_VAULT', 'environment'],
    [env.VAULT_PATH, 'VAULT_PATH', 'environment'],
  ]);
  for (const [raw, from, source] of sources) {
    // A placeholder that was never filled in is a configuration fault. Falling back to the
    // last-opened vault would show the model a vault the owner did not choose.
    if (isPlaceholder(raw)) {
      throw new VaultError('INVALID_ARGUMENT', `vault path from ${from} is an unexpanded placeholder: the MCP client did not fill in the vault setting`);
    }
    const value = cleanValue(raw);
    if (value !== undefined) {
      // The first source with a value decides. Later sources are not looked at.
      explicit.push([value, from, source]);
      break;
    }
  }
  if (explicit.length > 0) {
    const [value, from, source] = explicit[0];
    const real = await checkExplicitVault(value, source === 'argument' ? null : from);
    return { path: real, source, from, otherVaults: 0 };
  }

  const registry = async () => readRegistry(registryFiles(platform, env, home), log);

  if (cwd && (await hasObsidianFolder(cwd))) {
    const real = await realOrSame(cwd);
    const others = (await registry()).filter((e) => e.path !== real).length;
    return { path: real, source: 'cwd', from: null, otherVaults: others };
  }

  const entries = await registry();
  const chosen = selectVault(entries);
  if (!chosen) return null;
  return { path: chosen.path, source: 'obsidian', from: null, otherVaults: entries.length - 1 };
}
