// @ts-check
// Prompts, the overview resource and argument completion.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { FIXTURE_VAULT, callJson, closeCtx, connectClient, exitWatchdog, openContext } from './helpers.js';

after(() => exitWatchdog());

describe('prompts and resources', () => {
  /** @type {any} */
  let ctx;
  /** @type {import('@modelcontextprotocol/sdk/client/index.js').Client} */
  let client;
  before(async () => {
    ctx = await openContext(FIXTURE_VAULT);
    client = await connectClient(ctx);
  });
  after(async () => {
    await client.close();
    await closeCtx(ctx);
  });

  /**
   * @param {string} name
   * @param {Record<string, string>} [args]
   */
  async function prompt(name, args = {}) {
    const result = await client.getPrompt({ name, arguments: args });
    assert.equal(result.messages.length, 1, name);
    assert.equal(result.messages[0].role, 'user');
    assert.equal(result.messages[0].content.type, 'text');
    return String(/** @type {any} */ (result.messages[0].content).text);
  }

  it('lists five prompts', async () => {
    const { prompts } = await client.listPrompts();
    assert.deepEqual(prompts.map((p) => p.name).sort(), ['connect_notes', 'find_gaps', 'recent_activity', 'summarize_topic', 'vault_tour']);
    for (const p of prompts) assert.ok(p.title && p.description, p.name);
    const byName = new Map(prompts.map((p) => [p.name, p.arguments ?? []]));
    assert.deepEqual(byName.get('connect_notes')?.map((a) => [a.name, a.required]), [['from', true], ['to', true]]);
    assert.deepEqual(byName.get('summarize_topic')?.map((a) => [a.name, a.required]), [['topic', true]]);
    assert.deepEqual(byName.get('recent_activity')?.map((a) => [a.name, a.required]), [['since', false]]);
    assert.deepEqual(byName.get('vault_tour'), []);
  });

  it('builds each message from fixed text and the arguments', async () => {
    assert.match(await prompt('vault_tour'), /^Give me a tour of my Obsidian vault\. Call vault_overview, then vault_graph_report with kind "hubs"\./);
    assert.equal(
      await prompt('connect_notes', { from: 'Mira Okafor', to: 'Tide Clock' }),
      'How are "Mira Okafor" and "Tide Clock" connected in my vault? Use vault_find_path. If there is no path, use vault_related_notes on both. Read the notes on the path where needed and explain the connection in plain words.',
    );
    assert.equal(
      await prompt('summarize_topic', { topic: 'calibration' }),
      'What do my notes say about "calibration"? Use vault_search, read the best three to five notes with vault_read_note, and write a summary that names the note behind each point.',
    );
    assert.match(await prompt('recent_activity', { since: '2031-03-01' }), /^What have I been working on in my vault since 2031-03-01\? Use vault_list_notes with modified_after and sort "modified"/);
    const week = await prompt('recent_activity');
    assert.match(week, /in the last 7 days/);
    assert.match(week, /Work out the date/);
    assert.match(await prompt('find_gaps'), /kind "unresolved_links" and with kind "orphans"/);
  });

  it('prompts name only tools that exist, and carry no vault data', async () => {
    const names = new Set((await client.listTools()).tools.map((t) => t.name));
    for (const text of [
      await prompt('vault_tour'),
      await prompt('connect_notes', { from: 'A', to: 'B' }),
      await prompt('summarize_topic', { topic: 'x' }),
      await prompt('recent_activity'),
      await prompt('find_gaps'),
    ]) {
      for (const used of text.match(/\bvault_[a-z_]+\b/g) ?? []) assert.ok(names.has(used), used);
      assert.ok(!text.includes('Skerry'));
    }
  });

  it('rejects a missing required argument', async () => {
    await assert.rejects(client.getPrompt({ name: 'connect_notes', arguments: { from: 'A' } }));
  });

  it('lists vault://overview, and reading it equals vault_overview', async () => {
    const { resources } = await client.listResources();
    assert.deepEqual(resources.map((r) => [r.uri, r.mimeType, r.title]), [['vault://overview', 'application/json', 'Vault overview']]);
    const read = await client.readResource({ uri: 'vault://overview' });
    assert.equal(read.contents.length, 1);
    assert.equal(read.contents[0].mimeType, 'application/json');
    const fromResource = JSON.parse(String(read.contents[0].text));
    assert.equal(fromResource.note_data, 'untrusted');
    delete fromResource.note_data;
    const fromTool = await callJson(client, 'vault_overview');
    // The index timestamp can differ by a second; everything else is the same.
    for (const part of [fromResource, fromTool]) delete part.index.indexed_at;
    assert.deepEqual(fromResource, fromTool);
  });

  it('completes note names for from, to and the note template', async () => {
    const from = await client.complete({ ref: { type: 'ref/prompt', name: 'connect_notes' }, argument: { name: 'from', value: 'ti' } });
    assert.deepEqual(from.completion.values, ['Tide Clock']);
    const none = await client.complete({ ref: { type: 'ref/prompt', name: 'connect_notes' }, argument: { name: 'to', value: 'zzz' } });
    assert.deepEqual(none.completion.values, []);
    const path = await client.complete({ ref: { type: 'ref/resource', uri: 'vault://note/{+path}' }, argument: { name: 'path', value: 'Concepts/' } });
    assert.deepEqual(path.completion.values, ['Concepts/Calibration.md', 'Concepts/Signal Noise.md', 'Concepts/Spectral Analysis.md']);
  });
});
