/**
 * Server instructions. The text is fixed per configuration
 * and carries the vault's folder name and nothing else that comes from the
 * vault: folder names, tags and titles are note data, and clients present
 * instructions with more authority than tool results.
 */

import { INSTRUCTIONS_READ_ONLY, INSTRUCTIONS_UNCONFIGURED, INSTRUCTIONS_WRITE_END } from './descriptions.js';

/**
 * Makes a folder name safe to put into the instructions: only letters, digits,
 * spaces, ".", "_" and "-" are kept, and the text is cut to 40 characters.
 *
 * @param {string} name
 * @returns {string}
 */
export function sanitizeVaultName(name) {
  // A folder name can come from a downloaded archive, and clients trust instructions more than tool
  // results. Only letters, digits, spaces and a few marks are kept, and the name is short.
  const clean = String(name ?? '')
    .replace(/[^\p{L}\p{N} ._-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return [...clean].slice(0, 40).join('');
}

/**
 * @param {string} problem
 * @returns {string} one line of at most 400 characters
 */
function sanitizeProblem(problem) {
  return [...String(problem).replace(/[\p{Cc}\u2028\u2029]/gu, ' ').trim()].slice(0, 400).join('');
}

/**
 * @param {{ vaultName: string, allowWrite: boolean, unconfigured?: boolean, problem?: string }} options
 *   `problem`: why the vault the owner named could not be used (unconfigured mode only)
 * @returns {string}
 */
export function buildInstructions({ vaultName, allowWrite, unconfigured = false, problem }) {
  if (unconfigured) {
    return problem ? `${INSTRUCTIONS_UNCONFIGURED} Problem: ${sanitizeProblem(problem)}` : INSTRUCTIONS_UNCONFIGURED;
  }
  const name = sanitizeVaultName(vaultName);
  // The name goes in through a function, so "$&" and similar in a folder name stay plain text.
  let text = INSTRUCTIONS_READ_ONLY.replace('{name}', () => name);
  if (allowWrite) {
    const at = text.lastIndexOf('\n\n');
    text = text.slice(0, at + 2) + INSTRUCTIONS_WRITE_END;
    text = text.replace('gives read access to', 'gives read and write access to');
  }
  return text;
}
