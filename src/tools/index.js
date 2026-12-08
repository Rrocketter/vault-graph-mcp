/**
 * Registers every tool on a server.
 */

import { registerGraphTools } from './graph.js';
import { registerNoteTools } from './notes.js';
import { registerSearchTools } from './search.js';
import { registerWriteTools } from './write.js';

/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {import('../server.js').Ctx} ctx
 */
export function registerTools(server, ctx) {
  registerGraphTools(server, ctx);
  registerSearchTools(server, ctx);
  registerNoteTools(server, ctx);
  // Without --allow-write the write tools do not exist for the client at all.
  if (ctx.config.allowWrite === true) registerWriteTools(server, ctx);
}
