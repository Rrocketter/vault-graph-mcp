/**
 * Minimal leveled logger. Everything goes to stderr because stdout carries
 * JSON-RPC. Callers pass counts and ids only, never note text.
 */

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };

/**
 * @typedef {{ error(msg: string, extra?: unknown): void, warn(msg: string, extra?: unknown): void,
 *             info(msg: string, extra?: unknown): void, debug(msg: string, extra?: unknown): void }} Logger
 */

/**
 * @param {'error'|'warn'|'info'|'debug'} [level]
 * @param {{ write(chunk: string): unknown }} [stream]
 * @returns {Logger}
 */
export function createLogger(level = 'info', stream = process.stderr) {
  const threshold = Object.hasOwn(LEVELS, level) ? LEVELS[level] : LEVELS.info;
  /** @param {keyof typeof LEVELS} name */
  const make = (name) => (msg, extra) => {
    if (LEVELS[name] > threshold) return;
    let line = `[vault-graph-mcp] ${name} ${msg}`;
    if (extra !== undefined) {
      try {
        line += ` ${JSON.stringify(extra)}`;
      } catch {
        line += ' {"unserializable":true}';
      }
    }
    try {
      stream.write(`${line}\n`);
    } catch {
      // A broken stderr must never take the server down.
    }
  };
  return { error: make('error'), warn: make('warn'), info: make('info'), debug: make('debug') };
}

/** Logger that drops everything. @type {Logger} */
export const silentLogger = { error() {}, warn() {}, info() {}, debug() {} };
