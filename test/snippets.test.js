// @ts-check
// Client snippets: every client, with and without a vault path, with awkward characters in the path.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { CLIENT_IDS, codexFileSnippet, httpSnippet, shellQuote, stdioSnippet, vscodeFileSnippet, windowsQuote } from '../src/snippets.js';

const TRICKY = `/Users/o'brien/My "Notes" \\ vault $HOME`;

describe('stdioSnippet', () => {
  test('without a path, every client gets npx -y vault-graph-mcp', () => {
    for (const client of CLIENT_IDS) {
      const snippet = stdioSnippet(client);
      assert.equal(snippet.client, client);
      assert.ok(snippet.label.length > 0 && snippet.target.length > 0);
      assert.ok(snippet.text.includes('vault-graph-mcp'), client);
      assert.ok(!snippet.text.includes('undefined'));
    }
    assert.equal(stdioSnippet('claude-code').text, 'claude mcp add vault-graph --scope user -- npx -y vault-graph-mcp');
    assert.equal(stdioSnippet('codex').text, 'codex mcp add vault-graph -- npx -y vault-graph-mcp');
    assert.equal(
      stdioSnippet('vscode').text,
      `code --add-mcp '{"name":"vault-graph","type":"stdio","command":"npx","args":["-y","vault-graph-mcp"]}'`,
    );
  });

  test('JSON snippets parse and carry the path as the last argument', () => {
    for (const client of ['claude-desktop', 'cursor', 'generic']) {
      const snippet = stdioSnippet(/** @type {any} */ (client), { vaultPath: TRICKY });
      assert.equal(snippet.language, 'json');
      const parsed = JSON.parse(snippet.text);
      assert.deepEqual(parsed.mcpServers['vault-graph'], { command: 'npx', args: ['-y', 'vault-graph-mcp', TRICKY] });
    }
  });

  test('shell snippets quote a path with spaces, quotes and dollar signs', () => {
    assert.equal(shellQuote('/a/b-c_d.e'), '/a/b-c_d.e');
    assert.equal(shellQuote("it's"), `'it'\\''s'`);
    const code = stdioSnippet('claude-code', { vaultPath: '/my vault/notes' }).text;
    assert.ok(code.endsWith(`vault-graph-mcp '/my vault/notes'`));
    const tricky = stdioSnippet('codex', { vaultPath: TRICKY }).text;
    assert.ok(tricky.includes(`'/Users/o'\\''brien/My "Notes" \\ vault $HOME'`));
    // The VS Code form is one JSON document inside one single-quoted word.
    const vs = stdioSnippet('vscode', { vaultPath: TRICKY }).text;
    assert.ok(vs.startsWith(`code --add-mcp '`) && vs.endsWith(`'`));
  });

  test('file forms for VS Code and Codex', () => {
    const vs = JSON.parse(vscodeFileSnippet({ vaultPath: TRICKY }).text);
    assert.deepEqual(vs.servers['vault-graph'].args, ['-y', 'vault-graph-mcp', TRICKY]);
    assert.equal(vs.servers['vault-graph'].type, 'stdio');
    const toml = codexFileSnippet({ vaultPath: TRICKY }).text;
    assert.ok(toml.startsWith('[mcp_servers.vault-graph]\ncommand = "npx"\nargs = ["-y", "vault-graph-mcp", '));
    assert.ok(toml.includes(JSON.stringify(TRICKY)));
  });

  test('a custom name is used, an invalid one or an unknown client throws', () => {
    assert.ok(stdioSnippet('claude-code', { name: 'notes' }).text.startsWith('claude mcp add notes '));
    assert.throws(() => stdioSnippet('claude-code', { name: 'bad name; rm' }), TypeError);
    assert.throws(() => stdioSnippet(/** @type {any} */ ('emacs')), TypeError);
  });
});

describe('httpSnippet', () => {
  const options = { url: 'http://127.0.0.1:27823/mcp', token: 'T'.repeat(43) };

  test('claude-desktop has no HTTP form', () => {
    assert.equal(httpSnippet('claude-desktop', options), null);
  });

  test('every other client carries the URL and the bearer token', () => {
    for (const client of CLIENT_IDS) {
      if (client === 'claude-desktop') continue;
      const snippet = httpSnippet(client, options);
      assert.ok(snippet, client);
      assert.ok(snippet.text.includes(options.url), client);
      assert.ok(snippet.text.includes(`Bearer ${options.token}`), client);
    }
  });

  test('forms', () => {
    assert.equal(
      httpSnippet('claude-code', options)?.text,
      `claude mcp add --transport http vault-graph http://127.0.0.1:27823/mcp --header 'Authorization: Bearer ${options.token}'`,
    );
    assert.deepEqual(JSON.parse(/** @type {any} */ (httpSnippet('cursor', options)).text), {
      mcpServers: { 'vault-graph': { url: options.url, headers: { Authorization: `Bearer ${options.token}` } } },
    });
    assert.deepEqual(JSON.parse(/** @type {any} */ (httpSnippet('vscode', options)).text), {
      servers: { 'vault-graph': { type: 'http', url: options.url, headers: { Authorization: `Bearer ${options.token}` } } },
    });
    assert.equal(
      httpSnippet('codex', options)?.text,
      `[mcp_servers.vault-graph]\nurl = "${options.url}"\nhttp_headers = { "Authorization" = "Bearer ${options.token}" }`,
    );
  });

  test('url and token are required', () => {
    assert.throws(() => httpSnippet('cursor', /** @type {any} */ ({ url: '', token: 'x' })), TypeError);
    assert.throws(() => httpSnippet('cursor', /** @type {any} */ ({ url: 'http://x' })), TypeError);
  });
});

describe('README snippets', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const llms = readFileSync(new URL('../llms.txt', import.meta.url), 'utf8');

  test('the install section holds the exact output of stdioSnippet for every client', () => {
    for (const client of CLIENT_IDS) {
      const { text } = stdioSnippet(client);
      assert.ok(readme.includes(text), `README is missing the ${client} snippet`);
    }
  });

  test('the VS Code and Codex file forms in the README equal the functions', () => {
    assert.ok(readme.includes(/** @type {any} */ (vscodeFileSnippet()).text));
    assert.ok(readme.includes(/** @type {any} */ (codexFileSnippet()).text));
  });

  test('every command in llms.txt that adds the server is one the README shows', () => {
    for (const line of llms.split('\n')) {
      const match = /`((?:claude|codex) mcp add [^`]+|code --add-mcp [^`]+)`/.exec(line);
      if (match) assert.ok(readme.includes(match[1]), match[1]);
    }
  });
});

describe('native Windows snippets', () => {
  const vaultPath = 'C:\\Users\\Me\\My Vault';
  test('quote with double quotes and start npx through cmd /c', () => {
    assert.equal(
      stdioSnippet('claude-code', { vaultPath, platform: 'win32' }).text,
      'claude mcp add vault-graph --scope user -- cmd /c npx -y vault-graph-mcp "C:\\Users\\Me\\My Vault"',
    );
    assert.equal(
      stdioSnippet('codex', { vaultPath, platform: 'win32' }).text,
      'codex mcp add vault-graph -- cmd /c npx -y vault-graph-mcp "C:\\Users\\Me\\My Vault"',
    );
    const desktop = JSON.parse(stdioSnippet('claude-desktop', { vaultPath, platform: 'win32' }).text);
    assert.deepEqual(desktop.mcpServers['vault-graph'], { command: 'cmd', args: ['/c', 'npx', '-y', 'vault-graph-mcp', vaultPath] });
  });
  test('give VS Code the file form, because cmd.exe drops the quotes of the JSON argument', () => {
    const vscode = stdioSnippet('vscode', { vaultPath, platform: 'win32' });
    assert.equal(vscode.language, 'json');
    assert.deepEqual(JSON.parse(vscode.text).servers['vault-graph'].args.slice(0, 3), ['/c', 'npx', '-y']);
  });
  test('escape a quote and a trailing backslash', () => {
    assert.equal(windowsQuote('a"b c'), '"a\\"b c"');
    assert.equal(windowsQuote('C:\\My Vault\\'), '"C:\\My Vault\\\\"');
    assert.equal(windowsQuote('C:\\plain\\path'), 'C:\\plain\\path');
  });
  test('use double quotes for the HTTP header', () => {
    const text = httpSnippet('claude-code', { url: 'http://127.0.0.1:27823/mcp', token: 'abc', platform: 'win32' })?.text;
    assert.equal(text, 'claude mcp add --transport http vault-graph http://127.0.0.1:27823/mcp --header "Authorization: Bearer abc"');
  });
  test('leave the POSIX form alone on macOS and Linux', () => {
    assert.match(stdioSnippet('claude-code', { vaultPath, platform: 'darwin' }).text, / -- npx -y vault-graph-mcp 'C:\\Users\\Me\\My Vault'$/);
  });
});
