/**
 * Small glob matcher for ignore rules. `fs.glob` and `path.matchesGlob` are
 * not available on Node 20.0, so this module has its own.
 *
 * Supported: `*` (within one segment), `**` (across segments), `?` (one
 * character that is not `/`). Everything else is literal.
 */

/** @param {string} s */
function escapeRegExp(s) {
  return s.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
}

/**
 * Compiles one glob into an anchored, case-insensitive RegExp that is tested
 * against a vault-relative POSIX path.
 *
 * - A pattern with no `/` matches the basename at any depth.
 * - A pattern ending in `/` matches that directory and everything in it.
 *
 * @param {string} glob
 * @returns {RegExp}
 */
export function globToRegExp(glob) {
  let pattern = String(glob).normalize('NFC').replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (pattern.startsWith('./')) pattern = pattern.slice(2);
  let anchored = false;
  if (pattern.startsWith('/')) {
    pattern = pattern.slice(1);
    anchored = true;
  }
  if (pattern.endsWith('/')) pattern += '**';
  const basenameOnly = !anchored && !pattern.includes('/');

  let source = '';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '*') {
      let j = i;
      while (pattern[j] === '*') j++;
      const stars = j - i;
      if (stars >= 2) {
        const atSegmentStart = i === 0 || pattern[i - 1] === '/';
        if (atSegmentStart && pattern[j] === '/') {
          // "**/" also matches zero directories.
          source += '(?:.*/)?';
          j++;
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
      i = j;
    } else if (ch === '?') {
      source += '[^/]';
      i++;
    } else {
      source += escapeRegExp(ch);
      i++;
    }
  }
  return new RegExp(`^${basenameOnly ? '(?:.*/)?' : ''}${source}$`, 'iu');
}

/**
 * Built-in rule: a segment that starts with `.` or equals `node_modules`.
 * @param {string} segment
 */
function builtinIgnored(segment) {
  return segment.startsWith('.') || segment === 'node_modules';
}

/**
 * Builds the ignore predicate used by the scanner, the watcher, reads and
 * writes. A path is ignored when the path itself or any ancestor folder
 * matches a rule, so the answer does not depend on how the caller got there.
 *
 * @param {string[]} [globs] user globs
 * @returns {(rel: string, isDir: boolean) => boolean}
 */
export function createIgnore(globs = []) {
  const patterns = [];
  for (const glob of globs) {
    if (typeof glob !== 'string' || glob.trim() === '') continue;
    patterns.push(globToRegExp(glob.trim()));
  }

  /** @param {string} p @param {boolean} dir */
  const matchesUser = (p, dir) => {
    for (const re of patterns) {
      if (re.test(p)) return true;
      if (dir && re.test(`${p}/`)) return true;
    }
    return false;
  };

  return (rel, isDir = false) => {
    const clean = String(rel).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (clean === '') return false;
    const segments = clean.split('/');
    for (const segment of segments) {
      if (builtinIgnored(segment)) return true;
    }
    if (patterns.length === 0) return false;
    const normalized = clean.normalize('NFC');
    const parts = normalized.split('/');
    let prefix = '';
    for (let i = 0; i < parts.length; i++) {
      prefix = i === 0 ? parts[0] : `${prefix}/${parts[i]}`;
      const dir = i < parts.length - 1 ? true : isDir;
      if (matchesUser(prefix, dir)) return true;
    }
    return false;
  };
}
