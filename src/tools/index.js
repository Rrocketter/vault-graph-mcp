/**
 * Registers every tool on a server, in the order a client lists them.
 */

import { registerGraphTools } from './graph.js';
import { registerNoteTools } from './notes.js';
import { registerSearchTools } from './search.js';
import { registerWriteTools } from './write.js';

/** Order of `tools/list`: orientation first, then search and reading, then the graph, then writes. */
export const TOOL_ORDER = Object.freeze([
  'vault_overview',
  'vault_search',
  'vault_read_note',
  'vault_list_notes',
  'vault_links',
  'vault_neighbors',
  'vault_subgraph',
  'vault_find_path',
  'vault_related_notes',
  'vault_graph_report',
  'vault_create_note',
  'vault_append_to_note',
  'vault_update_frontmatter',
]);

/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {import('../server.js').Ctx} ctx
 */
export function registerTools(server, ctx) {
  /** @type {Array<[string, any, any]>} */
  const collected = [];
  // Same server, but tools are held back so that they can be registered in a fixed order.
  const ordered = /** @type {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} */ (
    /** @type {unknown} */ ({
      registerTool: (/** @type {string} */ name, /** @type {any} */ definition, /** @type {any} */ callback) => {
        collected.push([name, definition, callback]);
      },
      registerResource: (/** @type {any[]} */ ...args) => /** @type {any} */ (server).registerResource(...args),
    })
  );
  registerGraphTools(ordered, ctx);
  registerSearchTools(ordered, ctx);
  registerNoteTools(ordered, ctx);
  // Without --allow-write the write tools do not exist for the client at all.
  if (ctx.config.allowWrite === true) registerWriteTools(ordered, ctx);
  const rank = (/** @type {string} */ name) => {
    const at = TOOL_ORDER.indexOf(name);
    return at === -1 ? TOOL_ORDER.length : at;
  };
  collected.sort((a, b) => rank(a[0]) - rank(b[0]));
  for (const [name, definition, callback] of collected) server.registerTool(name, definition, callback);
}
