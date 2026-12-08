/**
 * Frontmatter: a parser for the YAML subset that note properties use, and a
 * line-based editor that changes top-level keys without touching the bytes of
 * anything else.
 *
 * The parser never throws. For a construct outside the subset it keeps what
 * it could read, records a warning and marks the block as not editable.
 */

import { VaultError } from '../errors.js';

/**
 * @typedef {{ data: Record<string, unknown>, present: boolean, bodyOffset: number, bodyLine: number,
 *             warnings: string[], editable: boolean }} FrontmatterResult
 */

const MAX_WARNINGS = 20;
const OPEN_RE = /^---[ \t]*$/;
const CLOSE_RE = /^(?:---|\.\.\.)[ \t]*$/;
const NUMBER_RE = /^[-+]?(?:(?:0|[1-9][0-9]*)(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][-+]?[0-9]+)?$/;
const INTEGER_RE = /^[-+]?[0-9]+$/;

/**
 * Finds the frontmatter block and splits it into lines.
 * @param {string} text
 * @returns {null | { lines: Array<{ raw: string, eol: string }>, openEnd: number, closeStart: number,
 *                    bodyOffset: number, bodyLine: number }}
 */
function locateBlock(text) {
  const start = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let lineEnd = text.indexOf('\n', start);
  if (lineEnd === -1) return null;
  let first = text.slice(start, lineEnd);
  if (first.endsWith('\r')) first = first.slice(0, -1);
  if (!OPEN_RE.test(first)) return null;

  const openEnd = lineEnd + 1;
  const lines = [];
  let pos = openEnd;
  let lineNo = 2;
  while (pos <= text.length) {
    lineEnd = text.indexOf('\n', pos);
    const last = lineEnd === -1;
    const end = last ? text.length : lineEnd;
    let raw = text.slice(pos, end);
    let eol = last ? '' : '\n';
    if (raw.endsWith('\r')) {
      raw = raw.slice(0, -1);
      eol = `\r${eol}`;
    }
    if (CLOSE_RE.test(raw)) {
      return { lines, openEnd, closeStart: pos, bodyOffset: last ? text.length : lineEnd + 1, bodyLine: lineNo + 1 };
    }
    if (last) return null;
    lines.push({ raw, eol });
    pos = lineEnd + 1;
    lineNo++;
  }
  return null;
}

/** @param {string} text */
function isSeqLine(text) {
  return text === '-' || text.startsWith('- ');
}

/**
 * Reads a quoted scalar that starts at `start`.
 * @param {string} s
 * @param {number} start index of the opening quote
 * @returns {null | { value: string, end: number, badEscape: boolean }} null when the quote is not closed
 */
function parseQuoted(s, start) {
  const quote = s[start];
  let out = '';
  let i = start + 1;
  let badEscape = false;
  if (quote === "'") {
    while (i < s.length) {
      const ch = s[i];
      if (ch === "'") {
        if (s[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        return { value: out, end: i + 1, badEscape };
      }
      out += ch;
      i++;
    }
    return null;
  }
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"') return { value: out, end: i + 1, badEscape };
    if (ch === '\\') {
      const next = s[i + 1];
      if (next === undefined) return null;
      if (next === 'n') out += '\n';
      else if (next === 't') out += '\t';
      else if (next === 'r') out += '\r';
      else if (next === '\\' || next === '"' || next === '/') out += next;
      else if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) {
        out += String.fromCharCode(parseInt(s.slice(i + 2, i + 6), 16));
        i += 6;
        continue;
      } else {
        badEscape = true;
        out += `\\${next}`;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return null;
}

/**
 * Splits `key: rest` at the first colon that is followed by white space or
 * the end of the line.
 * @param {string} text line content without indentation, right-trimmed
 * @returns {null | { key: string, rest: string }}
 */
function splitKey(text) {
  if (text === '') return null;
  const first = text[0];
  if (first === '"' || first === "'") {
    const quoted = parseQuoted(text, 0);
    if (!quoted) return null;
    const after = text.slice(quoted.end);
    if (after[0] !== ':') return null;
    if (after.length > 1 && after[1] !== ' ' && after[1] !== '\t') return null;
    return { key: quoted.value, rest: after.slice(1).trim() };
  }
  if (first === '#' || first === '[' || first === '{') return null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === ':') {
      const next = text[i + 1];
      if (next === undefined || next === ' ' || next === '\t') {
        const key = text.slice(0, i).trimEnd();
        if (key === '') return null;
        return { key, rest: text.slice(i + 1).trim() };
      }
    } else if (ch === '#' && i > 0 && (text[i - 1] === ' ' || text[i - 1] === '\t')) {
      return null;
    }
  }
  return null;
}

/**
 * Types a plain scalar: null, boolean, number or string.
 * @param {string} text
 * @returns {unknown}
 */
function typePlain(text) {
  if (text === '' || text === '~' || text === 'null' || text === 'Null' || text === 'NULL') return null;
  if (text === 'true' || text === 'True' || text === 'TRUE') return true;
  if (text === 'false' || text === 'False' || text === 'FALSE') return false;
  if (NUMBER_RE.test(text)) {
    const n = Number(text);
    if (Number.isFinite(n)) {
      if (INTEGER_RE.test(text)) {
        // Keep long ids and zero-padded codes as written.
        if (!Number.isSafeInteger(n)) return text;
        if (/^[-+]?0[0-9]/.test(text)) return text;
      }
      return n;
    }
  }
  return text;
}

/** @param {string} rest */
function stripPlainComment(rest) {
  for (let i = 1; i < rest.length; i++) {
    if (rest[i] === '#' && (rest[i - 1] === ' ' || rest[i - 1] === '\t')) return rest.slice(0, i).trimEnd();
  }
  return rest;
}

/** @param {string} rest text after a value on the same line */
function onlyComment(rest) {
  const t = rest.trim();
  return t === '' || t.startsWith('#');
}

/**
 * Sets a key as an own data property, including names such as `__proto__`.
 * @param {Record<string, unknown>} obj
 * @param {string} key
 * @param {unknown} value
 */
function setKey(obj, key, value) {
  Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
}

/**
 * One-line flow collection: `[a, "b, c", 3]` or `{a: 1, b: x}`, one level deep.
 * @param {string} s text that starts with `[` or `{`
 * @returns {{ ok: true, value: unknown, end: number, badEscape: boolean } | { ok: false, reason: 'unterminated'|'nested'|'malformed' }}
 */
function parseFlowText(s) {
  const isSeq = s[0] === '[';
  const close = isSeq ? ']' : '}';
  /** @type {unknown[]} */
  const list = [];
  /** @type {Record<string, unknown>} */
  const map = {};
  let badEscape = false;
  let i = 1;

  /** @param {string} stops @returns {{ value: unknown, text: string|null }|null} */
  const readScalar = (stops) => {
    while (s[i] === ' ' || s[i] === '\t') i++;
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const quoted = parseQuoted(s, i);
      if (!quoted) return null;
      if (quoted.badEscape) badEscape = true;
      i = quoted.end;
      return { value: quoted.value, text: null };
    }
    const from = i;
    while (i < s.length && !stops.includes(s[i])) i++;
    const text = s.slice(from, i).trim();
    return { value: typePlain(text), text };
  };

  for (;;) {
    while (s[i] === ' ' || s[i] === '\t') i++;
    if (i >= s.length) return { ok: false, reason: 'unterminated' };
    if (s[i] === close) return { ok: true, value: isSeq ? list : map, end: i + 1, badEscape };
    if (s[i] === ',') {
      i++;
      continue;
    }
    if (s[i] === '[' || s[i] === '{') return { ok: false, reason: 'nested' };

    if (isSeq) {
      const item = readScalar(`,${close}`);
      if (!item) return { ok: false, reason: 'unterminated' };
      list.push(item.value);
    } else {
      // Key: quoted, or plain text up to a colon.
      let key;
      while (s[i] === ' ' || s[i] === '\t') i++;
      if (s[i] === '"' || s[i] === "'") {
        const quoted = parseQuoted(s, i);
        if (!quoted) return { ok: false, reason: 'unterminated' };
        if (quoted.badEscape) badEscape = true;
        key = quoted.value;
        i = quoted.end;
      } else {
        const from = i;
        while (i < s.length && s[i] !== ',' && s[i] !== close) {
          if (s[i] === ':' && (s[i + 1] === ' ' || s[i + 1] === '\t' || s[i + 1] === ',' || s[i + 1] === close || s[i + 1] === undefined)) break;
          i++;
        }
        key = s.slice(from, i).trim();
      }
      while (s[i] === ' ' || s[i] === '\t') i++;
      if (key === '') return { ok: false, reason: 'malformed' };
      if (s[i] === ':') {
        i++;
        while (s[i] === ' ' || s[i] === '\t') i++;
        if (s[i] === '[' || s[i] === '{') return { ok: false, reason: 'nested' };
        const value = readScalar(`,${close}`);
        if (!value) return { ok: false, reason: 'unterminated' };
        setKey(map, key, value.value);
      } else {
        setKey(map, key, null);
      }
    }

    while (s[i] === ' ' || s[i] === '\t') i++;
    if (i >= s.length) return { ok: false, reason: 'unterminated' };
    if (s[i] !== ',' && s[i] !== close) return { ok: false, reason: 'malformed' };
  }
}

class YamlSubsetParser {
  /**
   * @param {Array<{ raw: string }>} rawLines
   */
  constructor(rawLines) {
    /** @type {string[]} */
    this.warnings = [];
    this.editable = true;
    this.pos = 0;
    this.lines = rawLines.map(({ raw }, n) => {
      let i = 0;
      while (raw[i] === ' ') i++;
      let tab = false;
      if (raw[i] === '\t') {
        tab = true;
        while (raw[i] === ' ' || raw[i] === '\t') i++;
      }
      const text = raw.slice(i).trimEnd();
      const blank = text === '' || text[0] === '#';
      if (tab && !blank) this.unsupported(`line ${n + 2}: tab used for indentation`);
      return { n: n + 2, indent: i, text, raw, blank };
    });
  }

  /** @param {string} message */
  unsupported(message) {
    this.editable = false;
    if (this.warnings.length < MAX_WARNINGS && !this.warnings.includes(message)) this.warnings.push(message);
  }

  peek() {
    while (this.pos < this.lines.length && this.lines[this.pos].blank) this.pos++;
    return this.lines[this.pos];
  }

  /** @returns {Record<string, unknown>} */
  parseDocument() {
    /** @type {Record<string, unknown>} */
    const data = {};
    let guard = 0;
    while (this.peek() && guard++ < 100000) {
      const line = this.peek();
      if (line.indent > 0) this.unsupported(`line ${line.n}: indented top-level key`);
      if (isSeqLine(line.text)) {
        this.unsupported(`line ${line.n}: top level is a list, not key: value pairs`);
        this.pos++;
        continue;
      }
      const before = this.pos;
      const part = this.parseMapping(line.indent);
      for (const key of Object.keys(part)) setKey(data, key, part[key]);
      if (this.pos === before) this.pos++;
      else if (this.peek()) this.unsupported(`line ${this.peek().n}: inconsistent indentation`);
    }
    return data;
  }

  /**
   * @param {number} indent
   * @returns {Record<string, unknown>}
   */
  parseMapping(indent) {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (;;) {
      const line = this.peek();
      if (!line || line.indent < indent) break;
      if (line.indent > indent) {
        this.unsupported(`line ${line.n}: unexpected indentation`);
        this.pos++;
        continue;
      }
      if (line.text === '?' || line.text.startsWith('? ')) {
        this.unsupported(`line ${line.n}: complex keys are not supported`);
        this.pos++;
        this.skipDeeper(indent);
        continue;
      }
      if (isSeqLine(line.text)) {
        this.unsupported(`line ${line.n}: list item without a key`);
        this.pos++;
        this.skipDeeper(indent);
        continue;
      }
      const kv = splitKey(line.text);
      if (!kv) {
        this.unsupported(`line ${line.n}: not a key: value pair`);
        this.pos++;
        continue;
      }
      this.pos++;
      setKey(out, kv.key, this.parseValue(kv.rest, indent, true, line.n));
    }
    return out;
  }

  /** Skips lines indented deeper than `indent`. @param {number} indent */
  skipDeeper(indent) {
    while (this.pos < this.lines.length) {
      const line = this.lines[this.pos];
      if (!line.blank && line.indent <= indent) break;
      this.pos++;
    }
  }

  /**
   * Collects the text of the following deeper lines.
   * @param {number} indent
   * @returns {string[]}
   */
  takeDeeper(indent) {
    const parts = [];
    while (this.pos < this.lines.length) {
      const line = this.lines[this.pos];
      if (line.blank) {
        // A blank line belongs to the value only when deeper content follows.
        let j = this.pos;
        while (j < this.lines.length && this.lines[j].blank) j++;
        if (j >= this.lines.length || this.lines[j].indent <= indent) break;
        this.pos = j;
        continue;
      }
      if (line.indent <= indent) break;
      parts.push(line.text);
      this.pos++;
    }
    return parts;
  }

  /**
   * Value of a key or list item. `rest` is the text after the colon or dash.
   * `this.pos` already points at the next line.
   *
   * @param {string} rest
   * @param {number} indent indent of the key or of the dash
   * @param {boolean} sameIndentSeq a list may start at the same indent (true for mapping values)
   * @param {number} lineNo
   * @returns {unknown}
   */
  parseValue(rest, indent, sameIndentSeq, lineNo) {
    if (rest === '' || rest[0] === '#') {
      const next = this.peek();
      if (next && next.indent > indent) return this.parseNode(next.indent);
      if (sameIndentSeq && next && next.indent === indent && isSeqLine(next.text)) return this.parseSequence(indent);
      return null;
    }
    const first = rest[0];

    if (first === '|' || first === '>') return this.parseBlockScalar(rest, indent, lineNo);

    if (first === '[' || first === '{') {
      const flow = parseFlowText(rest);
      if (flow.ok && onlyComment(rest.slice(flow.end))) {
        if (flow.badEscape) this.unsupported(`line ${lineNo}: unsupported escape sequence`);
        this.rejectContinuation(indent, lineNo);
        return flow.value;
      }
      if (!flow.ok && flow.reason === 'unterminated') {
        this.unsupported(`line ${lineNo}: multi-line flow collection`);
        const parts = [rest, ...this.takeDeeper(indent)];
        // The closing bracket of a multi-line flow collection often sits at the key's indent.
        const closer = this.lines[this.pos];
        if (closer && !closer.blank && closer.indent === indent && /^[\]}]/.test(closer.text)) {
          parts.push(closer.text);
          this.pos++;
        }
        return parts.join(' ');
      }
      this.unsupported(`line ${lineNo}: nested or malformed flow collection`);
      return [rest, ...this.takeDeeper(indent)].join(' ');
    }

    if (first === '"' || first === "'") {
      const quoted = parseQuoted(rest, 0);
      if (quoted && onlyComment(rest.slice(quoted.end))) {
        if (quoted.badEscape) this.unsupported(`line ${lineNo}: unsupported escape sequence`);
        this.rejectContinuation(indent, lineNo);
        return quoted.value;
      }
      this.unsupported(`line ${lineNo}: ${quoted ? 'text after a quoted scalar' : 'multi-line quoted scalar'}`);
      return [rest, ...this.takeDeeper(indent)].join(' ');
    }

    if (first === '&' || first === '*' || first === '!') {
      this.unsupported(`line ${lineNo}: anchors, aliases and tags are not supported`);
      return [rest, ...this.takeDeeper(indent)].join(' ');
    }

    const text = stripPlainComment(rest);
    const next = this.peek();
    if (next && next.indent > indent) {
      this.unsupported(`line ${lineNo}: multi-line plain scalar`);
      return [text, ...this.takeDeeper(indent)].join(' ');
    }
    return typePlain(text);
  }

  /**
   * A one-line value must not be followed by deeper lines.
   * @param {number} indent
   * @param {number} lineNo
   */
  rejectContinuation(indent, lineNo) {
    const next = this.peek();
    if (next && next.indent > indent) {
      this.unsupported(`line ${lineNo}: unexpected continuation lines`);
      this.skipDeeper(indent);
    }
  }

  /**
   * A value that starts on the line after its key.
   * @param {number} indent
   * @returns {unknown}
   */
  parseNode(indent) {
    const line = this.peek();
    if (!line) return null;
    if (isSeqLine(line.text)) return this.parseSequence(line.indent);
    if (splitKey(line.text)) return this.parseMapping(line.indent);
    this.unsupported(`line ${line.n}: value on a separate line`);
    return this.takeDeeper(indent - 1).join(' ');
  }

  /**
   * @param {number} indent
   * @returns {unknown[]}
   */
  parseSequence(indent) {
    /** @type {unknown[]} */
    const out = [];
    for (;;) {
      const line = this.peek();
      if (!line || line.indent < indent) break;
      if (line.indent > indent) {
        this.unsupported(`line ${line.n}: unexpected indentation`);
        this.pos++;
        continue;
      }
      if (!isSeqLine(line.text)) break;
      const after = line.text.slice(1);
      const itemText = after.trimStart();
      const column = indent + 1 + (after.length - itemText.length);

      if (itemText === '' || itemText[0] === '#') {
        this.pos++;
        const next = this.peek();
        out.push(next && next.indent > indent ? this.parseNode(next.indent) : null);
        continue;
      }
      if (isSeqLine(itemText)) {
        this.lines[this.pos] = { ...line, indent: column, text: itemText };
        out.push(this.parseSequence(column));
        continue;
      }
      if (itemText[0] !== '[' && itemText[0] !== '{' && splitKey(itemText)) {
        this.lines[this.pos] = { ...line, indent: column, text: itemText };
        out.push(this.parseMapping(column));
        continue;
      }
      this.pos++;
      out.push(this.parseValue(itemText, indent, false, line.n));
    }
    return out;
  }

  /**
   * Block scalar: `|` or `>` with optional chomping (`-`, `+`) and indentation digit.
   * @param {string} rest
   * @param {number} indent
   * @param {number} lineNo
   * @returns {string}
   */
  parseBlockScalar(rest, indent, lineNo) {
    const header = /^([|>])(?:([+-])([1-9])?|([1-9])([+-])?)?[ \t]*(?:#.*)?$/.exec(rest);
    if (!header) {
      this.unsupported(`line ${lineNo}: unsupported block scalar header`);
      return [rest, ...this.takeDeeper(indent)].join(' ');
    }
    const folded = header[1] === '>';
    const chomp = header[2] ?? header[5] ?? '';
    const digit = header[3] ?? header[4];

    /** @type {string[]} */
    const raws = [];
    while (this.pos < this.lines.length) {
      const line = this.lines[this.pos];
      const empty = line.raw.trim() === '';
      if (!empty && line.indent <= indent) break;
      raws.push(line.raw);
      this.pos++;
    }
    let blockIndent = digit ? indent + Number(digit) : -1;
    if (blockIndent < 0) {
      for (const raw of raws) {
        if (raw.trim() === '') continue;
        blockIndent = raw.length - raw.trimStart().length;
        break;
      }
    }
    const content = raws.map((raw) => {
      if (raw.trim() === '') return raw.length > blockIndent && blockIndent >= 0 ? raw.slice(blockIndent).trimEnd() : '';
      const lead = raw.length - raw.trimStart().length;
      return raw.slice(Math.min(lead, Math.max(blockIndent, 0)));
    });
    let trailing = 0;
    while (content.length > 0 && content[content.length - 1] === '') {
      content.pop();
      trailing++;
    }

    let text = '';
    if (!folded) {
      text = content.join('\n');
    } else {
      let pendingEmpty = 0;
      let previous = null;
      for (const line of content) {
        if (line === '') {
          pendingEmpty++;
          continue;
        }
        if (previous === null) text = line;
        else if (pendingEmpty > 0) text += '\n'.repeat(pendingEmpty) + line;
        else if (/^[ \t]/.test(line) || /^[ \t]/.test(previous)) text += `\n${line}`;
        else text += ` ${line}`;
        previous = line;
        pendingEmpty = 0;
      }
    }

    if (chomp === '-') return text;
    if (chomp === '+') return text === '' ? '\n'.repeat(trailing) : `${text}\n${'\n'.repeat(trailing)}`;
    return text === '' ? '' : `${text}\n`;
  }
}

/**
 * Parses the frontmatter block of a note.
 *
 * @param {string} text full file text (a leading BOM is tolerated)
 * @returns {FrontmatterResult} `bodyOffset` is the offset of the first body character,
 *   `bodyLine` the 1-based line of the first body line
 */
export function parseFrontmatter(text) {
  /** @type {FrontmatterResult} */
  const none = { data: {}, present: false, bodyOffset: 0, bodyLine: 1, warnings: [], editable: true };
  if (typeof text !== 'string' || text.length < 4) return none;
  let block;
  try {
    block = locateBlock(text);
  } catch {
    return none;
  }
  if (!block) return none;
  try {
    const parser = new YamlSubsetParser(block.lines);
    const data = parser.parseDocument();
    return {
      data,
      present: true,
      bodyOffset: block.bodyOffset,
      bodyLine: block.bodyLine,
      warnings: parser.warnings,
      editable: parser.editable,
    };
  } catch {
    return {
      data: {},
      present: true,
      bodyOffset: block.bodyOffset,
      bodyLine: block.bodyLine,
      warnings: ['frontmatter could not be parsed'],
      editable: false,
    };
  }
}

// ---------------------------------------------------------------------------
// Editing

// Scalars that other YAML readers (YAML 1.1 and the 1.2 core schema) read as a number, where
// this reader keeps a string: zero-padded, hex, octal, binary, underscores, base 60, infinity, NaN.
const FOREIGN_NUMBER_RE =
  /^(?:[-+]?[0-9][0-9_]*(?:\.[0-9_]*)?(?:[eE][-+]?[0-9]+)?|[-+]?\.[0-9_]+(?:[eE][-+]?[0-9]+)?|[-+]?0[xX][0-9a-fA-F_]+|[-+]?0[oO][0-7_]+|[-+]?0[bB][01_]+|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+(?:\.[0-9_]*)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;

/** @param {string} s */
function plainSafe(s) {
  if (s === '' || s !== s.trim()) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\u0085\u2028\u2029\ufeff]/.test(s)) return false;
  if (s.includes(': ') || s.includes(' #') || s.endsWith(':')) return false;
  if (/^[-?:,[\]{}#&*!|>'"%@`]/.test(s)) return false;
  if (typePlain(s) !== s) return false;
  if (NUMBER_RE.test(s) || FOREIGN_NUMBER_RE.test(s)) return false;
  if (/^(?:yes|no|on|off|y|n|true|false|null)$/i.test(s) || s === '=' || s === '<<') return false;
  if (s === '...' || s.startsWith('---')) return false;
  return true;
}

/** @param {string} s */
function doubleQuote(s) {
  let out = '"';
  for (const ch of s) {
    const code = ch.charCodeAt(0);
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\r') out += '\\r';
    else if (ch.length === 1 && (code < 0x20 || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029 || code === 0xfeff)) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    } else out += ch;
  }
  return `${out}"`;
}

/** @param {unknown} value */
function serializeScalar(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return doubleQuote(String(value));
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) return value.toExponential();
    return String(value);
  }
  const s = String(value);
  return plainSafe(s) ? s : doubleQuote(s);
}

/** @param {string} key */
function serializeKey(key) {
  return /^[A-Za-z0-9_][A-Za-z0-9_ ./-]*$/.test(key) && key === key.trim() && !key.includes(' #') ? key : doubleQuote(key);
}

/**
 * @param {string} key
 * @param {unknown} value
 * @param {string} eol
 * @returns {string} one or more complete lines
 */
function serializeEntry(key, value, eol) {
  const k = serializeKey(key);
  if (value === null || value === undefined) return `${k}:${eol}`;
  if (Array.isArray(value)) {
    if (value.length === 0) return `${k}: []${eol}`;
    let out = `${k}:${eol}`;
    for (const item of value) {
      if (item !== null && typeof item === 'object') {
        throw new VaultError('INVALID_ARGUMENT', `Frontmatter list "${key}" may only hold strings, numbers and booleans`);
      }
      out += `  - ${item === null ? 'null' : serializeScalar(item)}${eol}`;
    }
    return out;
  }
  if (typeof value === 'object') {
    throw new VaultError('INVALID_ARGUMENT', `Frontmatter value for "${key}" must be a string, number, boolean, null or a list of those`);
  }
  return `${k}: ${serializeScalar(value)}${eol}`;
}

/**
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
function deepEqual(a, b) {
  if (a === b) return true;
  if (a === undefined || b === undefined) return (a ?? null) === (b ?? null);
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  const ka = Object.keys(a);
  const kb = Object.keys(/** @type {object} */ (b));
  if (ka.length !== kb.length) return false;
  for (const key of ka) {
    if (!Object.hasOwn(/** @type {object} */ (b), key)) return false;
    if (!deepEqual(/** @type {any} */ (a)[key], /** @type {any} */ (b)[key])) return false;
  }
  return true;
}

/** @param {string} text */
function detectEol(text) {
  const i = text.indexOf('\n');
  return i > 0 && text[i - 1] === '\r' ? '\r\n' : '\n';
}

/**
 * Line spans of the top-level keys of a frontmatter block.
 * @param {Array<{ raw: string, eol: string }>} lines
 * @returns {Array<{ key: string, from: number, to: number }>}
 * @throws {VaultError} FRONTMATTER_UNSUPPORTED
 */
function locateSpans(lines) {
  const spans = [];
  const isFree = (raw) => {
    const t = raw.trim();
    return t === '' || t[0] === '#';
  };
  let i = 0;
  while (i < lines.length) {
    const raw = lines[i].raw;
    if (isFree(raw)) {
      i++;
      continue;
    }
    if (raw[0] === ' ' || raw[0] === '\t') {
      throw new VaultError('FRONTMATTER_UNSUPPORTED', `Frontmatter line ${i + 2} is indented but belongs to no key`);
    }
    const kv = splitKey(raw.trimEnd());
    if (!kv) {
      throw new VaultError('FRONTMATTER_UNSUPPORTED', `Frontmatter line ${i + 2} is not a "key: value" line`);
    }
    const hasInline = kv.rest !== '' && kv.rest[0] !== '#';
    let end = i + 1;
    let j = i + 1;
    while (j < lines.length) {
      const next = lines[j].raw;
      if (isFree(next)) {
        j++;
        continue;
      }
      if (next[0] === ' ' || next[0] === '\t' || (!hasInline && isSeqLine(next.trimEnd()))) {
        j++;
        end = j;
        continue;
      }
      break;
    }
    spans.push({ key: kv.key, from: i, to: end });
    i = end;
  }
  return spans;
}

/**
 * Sets and removes top-level frontmatter keys. Untouched lines keep their
 * bytes. The edit is verified by parsing the result before it is returned.
 *
 * @param {string} text full file text
 * @param {{ set?: Record<string, unknown>, remove?: string[] }} [changes]
 * @returns {string} new full file text
 * @throws {VaultError} FRONTMATTER_UNSUPPORTED, INVALID_ARGUMENT, INTERNAL
 */
export function editFrontmatter(text, { set = {}, remove = [] } = {}) {
  const setKeys = Object.keys(set ?? {});
  const removeKeys = [...new Set(remove ?? [])].filter((k) => !setKeys.includes(k));
  for (const key of [...setKeys, ...removeKeys]) {
    if (typeof key !== 'string' || key.trim() === '' || /[\r\n\0]/.test(key) || key.length > 200) {
      throw new VaultError('INVALID_ARGUMENT', 'Frontmatter keys must be non-empty single-line strings');
    }
  }

  const before = parseFrontmatter(text);
  const eol = detectEol(text);
  let result;

  if (!before.present) {
    if (setKeys.length === 0) return text;
    const bom = text.charCodeAt(0) === 0xfeff ? '\ufeff' : '';
    let block = `---${eol}`;
    for (const key of setKeys) block += serializeEntry(key, set[key], eol);
    block += `---${eol}`;
    result = bom + block + text.slice(bom.length);
  } else {
    if (!before.editable) {
      throw new VaultError(
        'FRONTMATTER_UNSUPPORTED',
        'This frontmatter uses YAML that cannot be edited safely. Edit it by hand.',
        { reasons: before.warnings.slice(0, 5) },
      );
    }
    const block = locateBlock(text);
    if (!block) throw new VaultError('INTERNAL', 'Frontmatter block could not be located');
    const spans = locateSpans(block.lines);
    const targeted = new Set([...setKeys, ...removeKeys]);
    // Readers treat "Tags" and "tags" as one property. A second key that differs only in letter
    // case would shadow the first one, so the caller has to use the spelling that is in the file.
    const present = new Set(spans.map((span) => span.key));
    for (const key of targeted) {
      if (present.has(key)) continue;
      const other = spans.find((span) => span.key.toLowerCase() === key.toLowerCase());
      if (other) {
        throw new VaultError('INVALID_ARGUMENT', `The frontmatter has the key "${other.key}". Use that spelling instead of "${key}".`);
      }
    }
    const seen = new Set();
    for (const span of spans) {
      if (!targeted.has(span.key)) continue;
      if (seen.has(span.key)) {
        throw new VaultError('FRONTMATTER_UNSUPPORTED', `Frontmatter key "${span.key}" occurs more than once. Edit it by hand.`);
      }
      seen.add(span.key);
    }

    const spanAt = new Map(spans.map((span) => [span.from, span]));
    const written = new Set();
    let out = '';
    let i = 0;
    while (i < block.lines.length) {
      const span = spanAt.get(i);
      if (!span) {
        out += block.lines[i].raw + block.lines[i].eol;
        i++;
        continue;
      }
      if (setKeys.includes(span.key)) {
        out += serializeEntry(span.key, set[span.key], eol);
        written.add(span.key);
      } else if (!removeKeys.includes(span.key)) {
        for (let j = span.from; j < span.to; j++) out += block.lines[j].raw + block.lines[j].eol;
      }
      i = span.to;
    }
    for (const key of setKeys) {
      if (!written.has(key)) out += serializeEntry(key, set[key], eol);
    }
    result = text.slice(0, block.openEnd) + out + text.slice(block.closeStart);
  }

  // Verify by parsing the result. Nothing is returned unless it reads back as intended.
  const after = parseFrontmatter(result);
  const fail = (why) => new VaultError('INTERNAL', `Frontmatter edit could not be verified (${why}). Nothing was written.`);
  if (!after.present) throw fail('block missing');
  for (const key of setKeys) {
    if (!Object.hasOwn(after.data, key) || !deepEqual(after.data[key], set[key])) throw fail(`key "${key}" did not round-trip`);
  }
  for (const key of removeKeys) {
    if (Object.hasOwn(after.data, key)) throw fail(`key "${key}" is still present`);
  }
  for (const key of Object.keys(before.data)) {
    if (setKeys.includes(key) || removeKeys.includes(key)) continue;
    if (!Object.hasOwn(after.data, key) || !deepEqual(after.data[key], before.data[key])) throw fail(`key "${key}" changed`);
  }
  for (const key of Object.keys(after.data)) {
    if (!setKeys.includes(key) && !Object.hasOwn(before.data, key)) throw fail(`unexpected key "${key}"`);
  }
  if (result.slice(after.bodyOffset) !== text.slice(before.present ? before.bodyOffset : (text.charCodeAt(0) === 0xfeff ? 1 : 0))) {
    throw fail('body changed');
  }
  return result;
}
