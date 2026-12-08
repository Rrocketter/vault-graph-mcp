/**
 * A small POST client for loopback endpoints.
 *
 * `fetch` can be told through the environment to send every request to a
 * proxy (`NODE_USE_ENV_PROXY=1` with `HTTP_PROXY`, Node 24 and later). A
 * request to `127.0.0.1` would then leave the machine although its URL passed
 * the loopback check. This client talks to the socket itself, with an agent
 * of its own that has no proxy settings, so a loopback request stays local.
 */

import http from 'node:http';
import https from 'node:https';

/** Largest response body that is read. A batch of 16 vectors of 16384 numbers is far below it. */
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/**
 * @param {string} hostname as returned by `URL.hostname`
 * @returns {boolean}
 */
export function isLoopbackHost(hostname) {
  return hostname === 'localhost' || hostname === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

// `proxyEnv: {}` states "no proxy" for Node versions whose agents can read proxy settings. Older versions ignore it.
const AGENT_OPTIONS = /** @type {any} */ ({ keepAlive: false, proxyEnv: {} });
/** @type {http.Agent|null} */
let httpAgent = null;
/** @type {https.Agent|null} */
let httpsAgent = null;

/**
 * Sends one request straight to the host of `url`. Redirects are not followed:
 * the 3xx response is returned as it is.
 *
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string, string>, body?: string, signal?: AbortSignal }} [init]
 * @returns {Promise<{ status: number, ok: boolean, json(): Promise<any> }>} the part of a fetch response that the embedding client uses
 */
export function directFetch(url, { method = 'GET', headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const secure = target.protocol === 'https:';
    if (secure) httpsAgent ??= new https.Agent(AGENT_OPTIONS);
    else httpAgent ??= new http.Agent(AGENT_OPTIONS);
    const payload = body === undefined ? null : Buffer.from(body, 'utf8');
    const request = (secure ? https : http).request(
      target,
      {
        method,
        agent: secure ? /** @type {https.Agent} */ (httpsAgent) : /** @type {http.Agent} */ (httpAgent),
        headers: payload ? { ...headers, 'content-length': String(payload.length) } : headers,
        signal,
      },
      (response) => {
        /** @type {Buffer[]} */
        const chunks = [];
        let size = 0;
        response.on('data', (/** @type {Buffer} */ chunk) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            request.destroy(new Error('response is too large'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => {
          const status = response.statusCode ?? 0;
          const text = Buffer.concat(chunks, size).toString('utf8');
          resolve({ status, ok: status >= 200 && status < 300, json: async () => JSON.parse(text) });
        });
      },
    );
    request.on('error', reject);
    request.end(payload ?? undefined);
  });
}
