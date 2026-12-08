#!/usr/bin/env node
/**
 * CLI entry: parses arguments, then either prints something and exits, or
 * runs the MCP server on stdio. stdout carries JSON-RPC only in server mode.
 */

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { HELP_TEXT, loadConfig, parseCli } from './config.js';
import { VaultError, fsErrorCode } from './errors.js';
import { VERSION, closeContext, createContext, createServer, startContext } from './server.js';
import { buildVaultStats } from './tools/notes.js';

/**
 * Writes to stdout and waits until the text is flushed.
 * @param {string} text
 * @returns {Promise<void>}
 */
function writeOut(text) {
  return new Promise((resolve) => {
    process.stdout.write(text, () => resolve());
  });
}

/**
 * @param {unknown} err
 * @returns {number} exit code 2
 */
function usageError(err) {
  const message = err instanceof VaultError ? err.message : 'invalid arguments';
  process.stderr.write(`vault-graph-mcp: ${message}\nRun "vault-graph-mcp --help" for usage.\n`);
  return 2;
}

/**
 * `--check`: build the index, print the statistics, exit.
 * @param {import('./config.js').Config} config
 * @returns {Promise<number>}
 */
async function runCheck(config) {
  const ctx = createContext(config);
  try {
    await ctx.index.start();
    // The vector cache is read for the coverage figure. No request is made in this mode.
    await ctx.embeddings.load();
    ctx.embeddings.index = ctx.index;
    ctx.embeddings.version++;
    const stats = buildVaultStats(ctx);
    // No request is made in this mode, so the state of the embedding backend is not known.
    if (stats.semantic.status === 'indexing') stats.semantic.status = 'not_checked';
    await writeOut(`${JSON.stringify(stats)}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`vault-graph-mcp: ${err instanceof VaultError ? err.message : 'the vault could not be indexed'}\n`);
    return 1;
  } finally {
    await closeContext(ctx).catch(() => {});
  }
}

/**
 * Server mode. Resolves with the exit code when the client goes away or a signal arrives.
 * @param {import('./config.js').Config} config
 * @returns {Promise<number>}
 */
function runServer(config) {
  const ctx = createContext(config);
  const server = createServer(ctx);
  const transport = new StdioServerTransport();

  return new Promise((resolve) => {
    /** @type {Promise<void>|null} */
    let closing = null;
    /** @param {number} code */
    const stop = (code) => {
      if (!closing) {
        closing = (async () => {
          ctx.log.info('shutting down');
          try {
            await closeContext(ctx);
          } catch {
            // Shutdown continues.
          }
          try {
            await server.close();
          } catch {
            // Already closed.
          }
          resolve(code);
        })();
      }
    };
    process.once('SIGINT', () => stop(0));
    process.once('SIGTERM', () => stop(0));
    process.stdin.once('end', () => stop(0));
    process.stdin.once('close', () => stop(0));
    process.on('unhandledRejection', (reason) => {
      // The message of a file system error holds an absolute path, so only the kind of error is logged.
      ctx.log.error('unhandled rejection', { error: reason instanceof Error ? reason.name : 'unknown', code: fsErrorCode(reason) });
    });

    server
      .connect(transport)
      .then(() => {
        ctx.log.info('server started', {
          version: ctx.version,
          writes: config.allowWrite,
          embeddings: config.embeddings.enabled,
          watch: config.watch,
        });
        server.server.onclose = () => stop(0);
        return startContext(ctx);
      })
      .catch((err) => {
        ctx.log.error('server could not start', { error: err instanceof Error ? err.name : 'unknown', code: fsErrorCode(err) });
        stop(1);
      });
  });
}

/**
 * @param {string[]} [argv] arguments after the script name
 * @param {Record<string, string|undefined>} [env]
 * @returns {Promise<number>} exit code: 0 success, 1 runtime failure, 2 usage or configuration error
 */
export async function main(argv = process.argv.slice(2), env = process.env) {
  let parsed;
  try {
    parsed = parseCli(argv, env);
  } catch (err) {
    return usageError(err);
  }
  if (parsed.help) {
    await writeOut(HELP_TEXT);
    return 0;
  }
  if (parsed.version) {
    await writeOut(`${VERSION}\n`);
    return 0;
  }
  let config;
  try {
    config = await loadConfig(argv, env);
  } catch (err) {
    return usageError(err);
  }
  if (config.check) return runCheck(config);
  return runServer(config);
}

let isEntry = false;
try {
  isEntry = typeof process.argv[1] === 'string' && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
} catch {
  isEntry = false;
}
if (isEntry) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`vault-graph-mcp: fatal: ${err instanceof VaultError ? err.message : err instanceof Error ? `${err.name} (${fsErrorCode(err)})` : 'unknown error'}\n`);
      process.exit(1);
    },
  );
}
