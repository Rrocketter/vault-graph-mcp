/**
 * HTTP layer for the embed entry: stateless streamable HTTP with JSON
 * responses, behind nine ordered checks (PUBLISH-SPEC 1.2). It never opens a
 * socket: the caller owns the server and passes each request to `handle`.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { VaultError } from '../errors.js';
import { closeContext, createContext, createServer } from '../server.js';
import { VERSION } from '../version.js';

export const MAX_BODY_BYTES = 1048576;
export const BODY_TIMEOUT_MS = 10000;
const MCP_PATH = '/mcp';

/**
 * @param {string} token
 * @returns {Buffer}
 */
function digest(token) {
  return createHash('sha256').update(token).digest();
}

/**
 * Sends a refusal. Every refusal is JSON, is never cached and carries no CORS header.
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 * @param {Record<string, string>} [headers]
 * @param {() => void} [after]
 */
function refuse(res, status, body, headers = {}, after) {
  if (res.headersSent || res.writableEnded) {
    if (!res.writableEnded) res.end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(text, after);
}

/**
 * Reads the request body with a size and a time limit.
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<{ ok: true, buffer: Buffer } | { ok: false, status: 408 | 413 | 400 }>}
 */
function readBody(req) {
  return new Promise((resolve) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      resolve({ ok: false, status: 413 });
      return;
    }
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    let done = false;
    /** @param {{ ok: true, buffer: Buffer } | { ok: false, status: 408 | 413 | 400 }} value */
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onError);
      resolve(value);
    };
    const timer = setTimeout(() => finish({ ok: false, status: 408 }), BODY_TIMEOUT_MS);
    timer.unref?.();
    /** @param {Buffer} chunk */
    const onData = (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        finish({ ok: false, status: 413 });
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => finish({ ok: true, buffer: Buffer.concat(chunks) });
    const onError = () => finish({ ok: false, status: 400 });
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onError);
  });
}

/**
 * @param {import('../config.js').Config} config
 * @param {{ allowedHosts: string[], allowedOrigins: string[], token: string,
 *   log: import('../log.js').Logger }} options
 */
export function createEndpoint(config, { allowedHosts, allowedOrigins, token, log }) {
  const ctx = createContext(config, { log });
  const tokenDigest = digest(token);
  const hosts = new Set(allowedHosts);
  const origins = new Set(allowedOrigins);
  let closed = false;
  let failure = '';
  let requests = 0;
  let rejected = 0;
  /** @type {number|null} */
  let lastRequestAt = null;
  let built = false;

  const ready = ctx.index.start().then(
    () => {
      built = true;
    },
    (err) => {
      failure = err instanceof VaultError ? err.message : 'The vault could not be indexed.';
      throw err;
    },
  );
  // The caller decides whether to look at the rejection. It must never become an unhandled one.
  ready.catch(() => {});
  ready.then(
    () => ctx.embeddings.attach(ctx.index),
    () => {},
  );

  /**
   * @param {import('node:http').ServerResponse} res
   * @param {number} status
   * @param {unknown} body
   * @param {Record<string, string>} [headers]
   * @param {() => void} [after]
   */
  const reject = (res, status, body, headers, after) => {
    rejected++;
    refuse(res, status, body, headers, after);
  };

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleInner(req, res) {
    // 1. closed
    if (closed) return refuse(res, 503, { error: 'closed' });

    // 2. host
    const rawHost = String(req.headers.host ?? '');
    if (!hosts.has(rawHost.toLowerCase())) return reject(res, 403, { error: 'forbidden_host' });

    // 3. origin
    const origin = req.headers.origin;
    if (origin !== undefined && !origins.has(String(origin))) return reject(res, 403, { error: 'forbidden_origin' });

    // 4. path
    const url = String(req.url ?? '');
    const queryAt = url.indexOf('?');
    const pathname = queryAt === -1 ? url : url.slice(0, queryAt);
    if (pathname !== MCP_PATH) return reject(res, 404, { error: 'not_found' });

    // 5. method
    if (req.method !== 'POST') return reject(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });

    // 6. token
    const auth = String(req.headers.authorization ?? '');
    const match = /^Bearer (.+)$/i.exec(auth);
    const presented = match ? digest(match[1].trim()) : digest('');
    if (!match || !timingSafeEqual(presented, tokenDigest)) {
      return reject(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer realm="vault-graph-mcp"' });
    }

    // 7. content type
    if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type'] ?? ''))) {
      return reject(res, 415, { error: 'unsupported_media_type' });
    }

    // 8. size and time
    const body = await readBody(req);
    if (!body.ok) {
      const error = body.status === 413 ? 'payload_too_large' : body.status === 408 ? 'request_timeout' : 'bad_request';
      return reject(res, body.status, { error }, { Connection: 'close' }, () => req.destroy());
    }

    // 9. JSON
    let parsed;
    try {
      parsed = JSON.parse(body.buffer.toString('utf8'));
    } catch {
      return reject(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
    }

    requests++;
    lastRequestAt = Date.now();

    const server = createServer(ctx);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      enableDnsRebindingProtection: true,
      // The SDK compares the Host header exactly, so it also gets the spelling of this request (already checked above).
      allowedHosts: [...hosts, rawHost],
    });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, parsed);
  }

  return {
    /**
     * @param {import('node:http').IncomingMessage} req
     * @param {import('node:http').ServerResponse} res
     */
    async handle(req, res) {
      try {
        await handleInner(req, res);
      } catch (err) {
        log.error('request failed', { error: err instanceof Error ? err.name : 'unknown' });
        refuse(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
      }
    },
    status() {
      const stats = built && !closed ? ctx.index.notes.size : 0;
      /** @type {Record<string, unknown>} */
      const out = {
        state: closed ? 'closed' : failure ? 'failed' : built ? 'ready' : 'indexing',
        version: VERSION,
        vaultName: config.vaultName,
        notes: stats,
        links: built && !closed ? ctx.index.graph.edgeCount : 0,
        requests,
        rejected,
        lastRequestAt,
      };
      if (failure) out.error = failure;
      return out;
    },
    ready,
    async close() {
      if (closed) return;
      closed = true;
      await closeContext(ctx).catch(() => {});
    },
  };
}
