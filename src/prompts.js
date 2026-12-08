/**
 * Prompts (PUBLISH-SPEC A.10). They show up as slash commands in clients that
 * support prompts and document the intended use. Each returns one user
 * message built from fixed text and the user's own arguments, never from vault data.
 */

import { z } from 'zod';
import { completable } from '@modelcontextprotocol/sdk/server/completable.js';

/** @param {string} text */
function userMessage(text) {
  return { messages: [{ role: /** @type {const} */ ('user'), content: { type: /** @type {const} */ ('text'), text } }] };
}

/**
 * Up to 20 note names that start with the typed text.
 * @param {import('./server.js').Ctx} ctx
 * @returns {(value: string) => string[]}
 */
export function noteNameCompleter(ctx) {
  return (value) => {
    if (ctx.unconfigured || !ctx.index) return [];
    const typed = String(value ?? '').normalize('NFC').toLowerCase();
    /** @type {string[]} */
    const found = [];
    for (const note of ctx.index.notes.values()) {
      if (note.name.normalize('NFC').toLowerCase().startsWith(typed)) found.push(note.name);
    }
    return [...new Set(found)].sort().slice(0, 20);
  };
}

/**
 * @param {import('@modelcontextprotocol/sdk/server/mcp.js').McpServer} server
 * @param {import('./server.js').Ctx} ctx
 */
export function registerPrompts(server, ctx) {
  const complete = noteNameCompleter(ctx);

  server.registerPrompt(
    'vault_tour',
    { title: 'Tour of my vault', description: 'Overview of the vault: what it is about, how it is organised and which notes are central.' },
    () =>
      userMessage(
        'Give me a tour of my Obsidian vault. Call vault_overview, then vault_graph_report with kind "hubs". Tell me what the vault is about, how it is organised and which notes are central. Name the notes you mention.',
      ),
  );

  server.registerPrompt(
    'connect_notes',
    {
      title: 'How are two notes connected',
      description: 'Explain how two notes are connected, through the shortest chain of links.',
      argsSchema: {
        from: completable(z.string().min(1).max(512).describe('First note: a path, a name, an alias or a title.'), complete),
        to: completable(z.string().min(1).max(512).describe('Second note: a path, a name, an alias or a title.'), complete),
      },
    },
    ({ from, to }) =>
      userMessage(
        `How are "${from}" and "${to}" connected in my vault? Use vault_find_path. If there is no path, use vault_related_notes on both. Read the notes on the path where needed and explain the connection in plain words.`,
      ),
  );

  server.registerPrompt(
    'summarize_topic',
    {
      title: 'What do my notes say about a topic',
      description: 'Summarise what the notes say about a topic, naming the note behind each point.',
      argsSchema: { topic: z.string().min(1).max(500).describe('The topic, person, project or meeting.') },
    },
    ({ topic }) =>
      userMessage(
        `What do my notes say about "${topic}"? Use vault_search, read the best three to five notes with vault_read_note, and write a summary that names the note behind each point.`,
      ),
  );

  server.registerPrompt(
    'recent_activity',
    {
      title: 'What I worked on recently',
      description: 'Summarise the notes changed recently, by theme.',
      argsSchema: { since: z.string().max(40).optional().describe('ISO date, for example 2031-03-01. Default: the last 7 days.') },
    },
    ({ since }) => {
      const when =
        since && since.trim() !== ''
          ? `since ${since.trim()}`
          : 'in the last 7 days. Work out the date seven days ago from today for modified_after';
      return userMessage(
        `What have I been working on in my vault ${when}? Use vault_list_notes with modified_after and sort "modified", read the most relevant notes and summarise them by theme.`,
      );
    },
  );

  server.registerPrompt(
    'find_gaps',
    { title: 'Find gaps in my vault', description: 'Find notes worth writing and notes worth linking.' },
    () =>
      userMessage(
        'Find gaps in my vault. Use vault_graph_report with kind "unresolved_links" and with kind "orphans". List the notes worth writing and the notes worth linking, most valuable first.',
      ),
  );
}
