// Type declarations for "vault-graph-mcp/embed". This file is the contract with the Obsidian plugin.
import type { IncomingMessage, ServerResponse } from 'node:http';

/** Version of the engine, equal to the package version. */
export declare const VERSION: string;
/** First port the plugin tries. */
export declare const DEFAULT_PORT: 27823;

export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

export interface VaultEndpointOptions {
  /** Absolute path of the vault folder. */
  vaultPath: string;
  /** Bearer token. 32 to 256 characters from [A-Za-z0-9_-]. */
  token: string;
  /** Exact Host header values that are accepted, lower case, for example ["127.0.0.1:27823", "localhost:27823"]. At least one. */
  allowedHosts: string[];
  /** Exact Origin header values that are accepted. Default: none, so every request that carries an Origin header is refused. */
  allowedOrigins?: string[];
  /** Extra ignore globs, same syntax as --ignore. */
  ignore?: string[];
  /** Same meaning and range as --max-output-chars. Default 24000. */
  maxOutputChars?: number;
  /** Watch the folder for changes. Default true. */
  watch?: boolean;
  /** Receives log lines. Default: nothing is logged. Fields hold counts and vault-relative ids, never note text or absolute paths. */
  log?: (level: LogLevel, message: string, fields?: Record<string, unknown>) => void;
}

export interface VaultEndpointStatus {
  state: 'indexing' | 'ready' | 'failed' | 'closed';
  version: string;
  vaultName: string;
  /** 0 until the first build is done. */
  notes: number;
  links: number;
  /** Requests that passed every check and reached MCP handling. */
  requests: number;
  /** Requests refused before MCP handling (host, origin, path, method, token, size). */
  rejected: number;
  /** Epoch milliseconds of the last accepted request. */
  lastRequestAt: number | null;
  /** Set when state is "failed". Safe to show: no absolute paths. */
  error?: string;
}

export interface VaultEndpoint {
  /** Handles one HTTP request. Never throws and always ends the response. */
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  status(): VaultEndpointStatus;
  /** Resolves after the first index build. Rejects when it fails. */
  ready: Promise<void>;
  /** Stops the watcher, drops the index and makes handle() answer 503. Idempotent. */
  close(): Promise<void>;
}

/**
 * Validates the options and starts the index build without waiting for it.
 * Rejects with an Error whose `code` is "INVALID_ARGUMENT" when the vault path is not a readable
 * directory, the token is malformed or allowedHosts is empty.
 * The endpoint is read-only, uses no cache directory, makes no network request and opens no socket.
 */
export declare function createVaultEndpoint(options: VaultEndpointOptions): Promise<VaultEndpoint>;

export type ClientId = 'claude-code' | 'claude-desktop' | 'cursor' | 'vscode' | 'codex' | 'generic';

export interface ClientSnippet {
  client: ClientId;
  /** Display name, for example "Claude Code". */
  label: string;
  language: 'shell' | 'json' | 'toml';
  /** Where the text goes, for example "Run in a terminal" or "~/.cursor/mcp.json". */
  target: string;
  text: string;
}

/** Snippet that starts the stdio server with npx. With vaultPath the path is pinned in the snippet. */
export declare function stdioSnippet(client: ClientId, options?: { vaultPath?: string; name?: string }): ClientSnippet;
/** Snippet that connects a client to a running HTTP endpoint. null when that client cannot take one from its configuration (claude-desktop). */
export declare function httpSnippet(client: ClientId, options: { url: string; token: string; name?: string }): ClientSnippet | null;
