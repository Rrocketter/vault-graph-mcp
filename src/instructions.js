/**
 * Server instructions (PUBLISH-SPEC A.8). The text is fixed per configuration
 * and carries the vault's folder name and nothing else that comes from the
 * vault: folder names, tags and titles are note data, and clients present
 * instructions with more authority than tool results.
 */

import { INSTRUCTIONS_READ_ONLY, INSTRUCTIONS_UNCONFIGURED, INSTRUCTIONS_WRITE_END } from './descriptions.js';

/**
 * Makes a folder name safe to put into the instructions: control characters
 * and line separators are removed, double quotes become single quotes and the
 * text is cut to 60 characters.
 *
 * @param {string} name
 * @returns {string}
 */
export function sanitizeVaultName(name) {
  const clean = String(name ?? '')
    .replace(/[\p{Cc}\u2028\u2029]/gu, '')
    .replace(/"/g, "'")
    .trim();
  return [...clean].slice(0, 60).join('');
}

/**
 * @param {{ vaultName: string, allowWrite: boolean, unconfigured?: boolean }} options
 * @returns {string}
 */
export function buildInstructions({ vaultName, allowWrite, unconfigured = false }) {
  if (unconfigured) return INSTRUCTIONS_UNCONFIGURED;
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
