/**
 * Context and server assembly. `createContext` only constructs objects.
 * `startContext` starts the index build and the embedding sync without
 * waiting for either.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { buildInstructions } from './instructions.js';
import { createLogger } from './log.js';
import { registerPrompts } from './prompts.js';
import { EmbeddingStore } from './search/embeddings.js';
import { registerTools } from './tools/index.js';
import { VaultIndex } from './vault/index.js';
import { VERSION } from './version.js';

/** @typedef {import('./config.js').Config} Config */
/** @typedef {import('./log.js').Logger} Logger */
/**
 * @typedef {Object} Ctx
 * @property {Config} config
 * @property {Logger} log
 * @property {VaultIndex} index          null in unconfigured mode, where every tool call answers VAULT_NOT_CONFIGURED
 * @property {EmbeddingStore} embeddings null in unconfigured mode
 * @property {string} version
 * @property {{ tried: string[], problem?: string }} [unconfigured]
 */

export { VERSION };

/**
 * Builds the context. Constructs only: nothing is read, watched or fetched yet.
 *
 * @param {Config} config
 * @param {{ fetch?: typeof globalThis.fetch, log?: Logger }} [options]
 * @returns {Ctx}
 */
export function createContext(config, { fetch, log } = {}) {
  const logger = log ?? createLogger(config.logLevel);
  if (config.unconfigured) {
    return /** @type {Ctx} */ ({ config, log: logger, index: null, embeddings: null, version: VERSION, unconfigured: config.unconfigured });
  }
  const index = new VaultIndex(config, logger);
  const embeddings = new EmbeddingStore(config, logger, fetch ? { fetch } : {});
  return { config, log: logger, index, embeddings, version: VERSION };
}

/**
 * Starts the index build without waiting for it, loads the embedding cache,
 * and attaches the embedding store once the first build is done. Callers that
 * need the index await `ctx.index.ready`.
 *
 * @param {Ctx} ctx
 * @returns {Promise<void>}
 */
export async function startContext(ctx) {
  if (ctx.unconfigured) return;
  ctx.index.start().catch(() => {});
  await ctx.embeddings.load();
  ctx.index.ready.then(
    () => ctx.embeddings.attach(ctx.index),
    () => {},
  );
}

/**
 * @param {Ctx} ctx
 * @returns {McpServer} server with instructions and all tools registered
 */
export function createServer(ctx) {
  const instructions = buildInstructions({
    vaultName: ctx.config.vaultName,
    allowWrite: ctx.config.allowWrite === true,
    unconfigured: ctx.unconfigured !== undefined,
    problem: ctx.unconfigured?.problem,
  });
  const server = new McpServer({ name: 'vault-graph-mcp', version: ctx.version }, { instructions });
  // The SDK adds "$schema" and an "execution" block to every tool. Both are optional and their defaults
  // are what a client assumes when they are missing, but together they cost about 800 characters of
  // every session, so they are dropped from the tool list (budget: 16000 characters).
  const lowLevel = server.server;
  const setHandler = lowLevel.setRequestHandler.bind(lowLevel);
  /** @type {any} */ (lowLevel).setRequestHandler = (/** @type {any} */ schema, /** @type {any} */ handler) =>
    setHandler(
      schema,
      schema === ListToolsRequestSchema
        ? async (/** @type {any} */ ...args) => {
            const result = await handler(...args);
            return {
              ...result,
              tools: result.tools.map((/** @type {any} */ tool) => {
                const { execution: _execution, ...rest } = tool;
                if (rest.inputSchema && typeof rest.inputSchema === 'object') {
                  const { $schema: _schema, ...schema } = rest.inputSchema;
                  rest.inputSchema = schema;
                }
                return rest;
              }),
            };
          }
        : handler,
    );
  registerTools(server, ctx);
  registerPrompts(server, ctx);
  delete (/** @type {any} */ (lowLevel).setRequestHandler);
  return server;
}

/**
 * Stops background work and saves the caches.
 * @param {Ctx} ctx
 * @returns {Promise<void>}
 */
export async function closeContext(ctx) {
  if (ctx.unconfigured) return;
  try {
    await ctx.embeddings.close();
  } finally {
    await ctx.index.close();
  }
}
