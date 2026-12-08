/**
 * Client configuration snippets. One place for the texts that the README,
 * `--print-config` and the Obsidian plugin show, so they cannot drift apart.
 *
 * Syntax checked against the public documentation of each client on
 * 2026-12-08: Claude Code (`claude mcp add --help`), VS Code (mcp.json
 * reference and `code --help`), Codex (config.toml reference). The Cursor
 * form (`mcpServers` with `command`/`args` and with `url`/`headers`) is the
 * documented convention but its page could not be fetched that day.
 */

/** @typedef {'claude-code'|'claude-desktop'|'cursor'|'vscode'|'codex'|'generic'} ClientId */
/** @typedef {{ client: ClientId, label: string, language: 'shell'|'json'|'toml', target: string, text: string }} ClientSnippet */

export const CLIENT_IDS = /** @type {const} */ (['claude-code', 'claude-desktop', 'cursor', 'vscode', 'codex', 'generic']);

const LABELS = {
  'claude-code': 'Claude Code',
  'claude-desktop': 'Claude Desktop',
  cursor: 'Cursor',
  vscode: 'VS Code',
  codex: 'Codex',
  generic: 'Other clients',
};

const DEFAULT_NAME = 'vault-graph';
const PACKAGE = 'vault-graph-mcp';

/**
 * Quotes a word for a POSIX shell. Plain words stay as they are.
 * @param {string} text
 * @returns {string}
 */
export function shellQuote(text) {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** @param {string} text TOML basic string, quoted */
function tomlString(text) {
  // A JSON string is a valid TOML basic string, but TOML has no \u007f short form issue: escape DEL too.
  return JSON.stringify(text).replace(/\x7f/g, '\\u007F');
}

/** @param {ClientId} client */
function checkClient(client) {
  if (!Object.hasOwn(LABELS, client)) throw new TypeError(`unknown client "${String(client)}"`);
}

/**
 * @param {string|undefined} name
 * @returns {string}
 */
function serverName(name) {
  const value = name === undefined || name === '' ? DEFAULT_NAME : name;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new TypeError('server name must be 1 to 64 letters, digits, "_" or "-"');
  return value;
}

/**
 * Snippet that starts the stdio server with npx.
 *
 * @param {ClientId} client
 * @param {{ vaultPath?: string, name?: string }} [options] with `vaultPath` the path is pinned in the snippet
 * @returns {ClientSnippet}
 */
export function stdioSnippet(client, options = {}) {
  checkClient(client);
  const name = serverName(options.name);
  const vaultPath = options.vaultPath !== undefined && options.vaultPath !== '' ? options.vaultPath : undefined;
  const args = ['-y', PACKAGE, ...(vaultPath ? [vaultPath] : [])];
  const label = LABELS[client];

  if (client === 'claude-code') {
    return { client, label, language: 'shell', target: 'Run in a terminal', text: `claude mcp add ${name} --scope user -- npx ${args.map(shellQuote).join(' ')}` };
  }
  if (client === 'codex') {
    return { client, label, language: 'shell', target: 'Run in a terminal', text: `codex mcp add ${name} -- npx ${args.map(shellQuote).join(' ')}` };
  }
  if (client === 'vscode') {
    const json = JSON.stringify({ name, type: 'stdio', command: 'npx', args });
    return { client, label, language: 'shell', target: 'Run in a terminal', text: `code --add-mcp ${shellQuote(json)}` };
  }
  const text = JSON.stringify({ mcpServers: { [name]: { command: 'npx', args } } }, null, 2);
  const target =
    client === 'claude-desktop'
      ? 'Settings, Developer, Edit Config (claude_desktop_config.json)'
      : client === 'cursor'
        ? '~/.cursor/mcp.json (all projects) or .cursor/mcp.json (one project)'
        : 'The mcpServers section of the client configuration';
  return { client, label, language: 'json', target, text };
}

/**
 * Alternative file form for VS Code (`.vscode/mcp.json`, key "servers").
 * @param {{ vaultPath?: string, name?: string }} [options]
 * @returns {ClientSnippet}
 */
export function vscodeFileSnippet(options = {}) {
  const name = serverName(options.name);
  const args = ['-y', PACKAGE, ...(options.vaultPath ? [options.vaultPath] : [])];
  return {
    client: 'vscode',
    label: LABELS.vscode,
    language: 'json',
    target: '.vscode/mcp.json',
    text: JSON.stringify({ servers: { [name]: { type: 'stdio', command: 'npx', args } } }, null, 2),
  };
}

/**
 * Alternative file form for Codex (`~/.codex/config.toml`).
 * @param {{ vaultPath?: string, name?: string }} [options]
 * @returns {ClientSnippet}
 */
export function codexFileSnippet(options = {}) {
  const name = serverName(options.name);
  const args = ['-y', PACKAGE, ...(options.vaultPath ? [options.vaultPath] : [])];
  return {
    client: 'codex',
    label: LABELS.codex,
    language: 'toml',
    target: '~/.codex/config.toml',
    text: `[mcp_servers.${name}]\ncommand = "npx"\nargs = [${args.map(tomlString).join(', ')}]`,
  };
}

/**
 * Snippet that connects a client to a running HTTP endpoint.
 *
 * @param {ClientId} client
 * @param {{ url: string, token: string, name?: string }} options
 * @returns {ClientSnippet|null} null when the client cannot take an HTTP server from its configuration (claude-desktop)
 */
export function httpSnippet(client, options) {
  checkClient(client);
  const name = serverName(options?.name);
  const { url, token } = options ?? {};
  if (typeof url !== 'string' || url === '' || typeof token !== 'string' || token === '') {
    throw new TypeError('url and token are required');
  }
  const label = LABELS[client];
  const header = `Bearer ${token}`;
  switch (client) {
    case 'claude-desktop':
      return null;
    case 'claude-code':
      return {
        client,
        label,
        language: 'shell',
        target: 'Run in a terminal',
        text: `claude mcp add --transport http ${name} ${shellQuote(url)} --header ${shellQuote(`Authorization: ${header}`)}`,
      };
    case 'cursor':
      return {
        client,
        label,
        language: 'json',
        target: '~/.cursor/mcp.json (all projects) or .cursor/mcp.json (one project)',
        text: JSON.stringify({ mcpServers: { [name]: { url, headers: { Authorization: header } } } }, null, 2),
      };
    case 'vscode':
      return {
        client,
        label,
        language: 'json',
        target: '.vscode/mcp.json',
        text: JSON.stringify({ servers: { [name]: { type: 'http', url, headers: { Authorization: header } } } }, null, 2),
      };
    case 'codex':
      return {
        client,
        label,
        language: 'toml',
        target: '~/.codex/config.toml',
        text: `[mcp_servers.${name}]\nurl = ${tomlString(url)}\nhttp_headers = { "Authorization" = ${tomlString(header)} }`,
      };
    default:
      return {
        client,
        label,
        language: 'json',
        target: 'The mcpServers section of a client that accepts HTTP servers',
        text: JSON.stringify({ mcpServers: { [name]: { type: 'http', url, headers: { Authorization: header } } } }, null, 2),
      };
  }
}
