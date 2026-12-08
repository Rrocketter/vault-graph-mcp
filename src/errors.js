/**
 * Error type shared by every module. Tool handlers turn a VaultError into a
 * structured MCP error result (see tools/respond.js).
 */

/** @type {readonly string[]} */
export const ERROR_CODES = Object.freeze([
  'NOTE_NOT_FOUND',
  'AMBIGUOUS_NOTE',
  'HEADING_NOT_FOUND',
  'INVALID_PATH',
  'PATH_OUTSIDE_VAULT',
  'IGNORED_PATH',
  'FILE_TOO_LARGE',
  'ALREADY_EXISTS',
  'CONFLICT',
  'FRONTMATTER_UNSUPPORTED',
  'INVALID_CURSOR',
  'INVALID_ARGUMENT',
  'EMBEDDINGS_UNAVAILABLE',
  'WRITE_DISABLED',
  'VAULT_NOT_CONFIGURED',
  'IO_ERROR',
  'INTERNAL',
]);

export class VaultError extends Error {
  /**
   * @param {string} code one of ERROR_CODES
   * @param {string} message safe for the client: vault-relative ids only, never absolute paths
   * @param {Record<string, unknown>} [details] JSON-safe extra fields, merged into the error payload
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'VaultError';
    this.code = ERROR_CODES.includes(code) ? code : 'INTERNAL';
    this.details = details && typeof details === 'object' ? details : {};
  }
}

/**
 * Short description of a file system error that never includes a path.
 * @param {unknown} err
 * @returns {string}
 */
export function fsErrorCode(err) {
  const code = err && typeof err === 'object' && 'code' in err ? String(/** @type {any} */ (err).code) : '';
  return code || 'unknown error';
}
