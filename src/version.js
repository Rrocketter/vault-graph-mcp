/**
 * Version of the server. Kept in its own file with no imports, so that the
 * embed entry (and a bundle made from it) does not need to read package.json
 * at run time. A test checks that it equals the version in package.json.
 */
export const VERSION = '0.2.0';
