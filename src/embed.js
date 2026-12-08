/**
 * Embed entry (`vault-graph-mcp/embed`): the engine as an HTTP endpoint that a
 * host application (the Obsidian plugin) mounts on its own socket. It is
 * read-only, uses no cache directory, does not talk to Ollama and opens no
 * socket. Everything it imports can be bundled to CommonJS: no import.meta,
 * no top-level await, no reads of package.json.
 */

import fs from 'node:fs/promises';
import { buildConfig } from './config.js';
import { VaultError } from './errors.js';
import { createEndpoint } from './http/endpoint.js';
import { silentLogger } from './log.js';
import { VERSION } from './version.js';

export { VERSION };
export { stdioSnippet, httpSnippet } from './snippets.js';

export const DEFAULT_PORT = 27823;

const TOKEN_RE = /^[A-Za-z0-9_-]{32,256}$/;
const LEVELS = ['error', 'warn', 'info', 'debug'];

/** @param {string} message */
function invalid(message) {
  return new VaultError('INVALID_ARGUMENT', message);
}

/**
 * @param {import('./embed.d.ts').VaultEndpointOptions} options
 * @returns {Promise<import('./embed.d.ts').VaultEndpoint>}
 */
export async function createVaultEndpoint(options) {
  if (options === null || typeof options !== 'object') throw invalid('options are required');
  const { vaultPath, token, allowedHosts, allowedOrigins = [], ignore = [], maxOutputChars, watch = true, log } = options;
  if (typeof vaultPath !== 'string' || vaultPath === '') throw invalid('vaultPath is required');
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw invalid('token must be 32 to 256 characters from A-Z, a-z, 0-9, "_" and "-"');
  if (!Array.isArray(allowedHosts) || allowedHosts.length === 0 || allowedHosts.some((h) => typeof h !== 'string' || h === '')) {
    throw invalid('allowedHosts needs at least one host');
  }
  if (!Array.isArray(allowedOrigins) || allowedOrigins.some((o) => typeof o !== 'string')) throw invalid('allowedOrigins must be a list of strings');
  if (!Array.isArray(ignore) || ignore.some((g) => typeof g !== 'string' || g.length > 1024 || g.includes('\0'))) throw invalid('ignore must be a list of globs');
  if (log !== undefined && typeof log !== 'function') throw invalid('log must be a function');
  try {
    const stat = await fs.stat(vaultPath);
    if (!stat.isDirectory()) throw invalid('vaultPath is not a directory');
    await fs.access(vaultPath, 4);
  } catch (err) {
    if (err instanceof VaultError) throw err;
    throw invalid('vaultPath is not a readable directory');
  }

  // Read-only, no cache, no embeddings. The options cannot change that.
  const config = await buildConfig({
    vault: vaultPath,
    allowWrite: false,
    ignore: ignore.map((g) => g.trim()).filter((g) => g !== ''),
    maxOutputChars,
    cache: false,
    watch: watch !== false,
    embeddings: false,
  });

  const emit = typeof log === 'function' ? log : null;
  const logger = emit
    ? Object.fromEntries(
        LEVELS.map((level) => [
          level,
          (/** @type {string} */ message, /** @type {unknown} */ fields) => {
            try {
              emit(/** @type {any} */ (level), message, fields && typeof fields === 'object' ? /** @type {Record<string, unknown>} */ (fields) : undefined);
            } catch {
              // A broken log callback must not take the endpoint down.
            }
          },
        ]),
      )
    : silentLogger;

  return /** @type {any} */ (
    createEndpoint(config, {
      allowedHosts: allowedHosts.map((h) => h.toLowerCase()),
      allowedOrigins,
      token,
      log: /** @type {any} */ (logger),
    })
  );
}
