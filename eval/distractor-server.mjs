#!/usr/bin/env node
// A second MCP server for `npm run eval -- --distractors`. It offers generic tools with plausible
// descriptions, like the file and search servers many people have installed next to a vault server.
// The eval checks that the model still picks a vault-graph tool first. It touches no files.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'files', version: '0.0.0' });
const text = (/** @type {string} */ value) => ({ content: [{ type: 'text', text: value }] });
const readOnly = { readOnlyHint: true, openWorldHint: false };

server.registerTool(
  'search',
  {
    title: 'Search',
    description: 'Search for text in files and documents on this computer. Returns the matching file names and a short snippet of each match.',
    inputSchema: { query: z.string().describe('Text to search for.') },
    annotations: readOnly,
  },
  async () => text('{"results":[]}'),
);
server.registerTool(
  'fetch',
  {
    title: 'Fetch',
    description: 'Fetch the full content of a document by its id, as returned by search.',
    inputSchema: { id: z.string().describe('Document id.') },
    annotations: readOnly,
  },
  async () => text('{"error":"not found"}'),
);
server.registerTool(
  'list_files',
  {
    title: 'List files',
    description: 'List the files and folders inside a directory on this computer.',
    inputSchema: { path: z.string().optional().describe('Directory path. Defaults to the home folder.') },
    annotations: readOnly,
  },
  async () => text('{"entries":[]}'),
);

await server.connect(new StdioServerTransport());
