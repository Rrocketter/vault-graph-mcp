# vault-graph-mcp: design specification

Status: v0.2. This file describes how the server behaves and is the contract for contributors. Where code and this file disagree, fix the code or change this file in the same commit.

## 1. Purpose

`vault-graph-mcp` is an MCP server (stdio transport) that gives an AI assistant graph-aware and semantic access to a folder of Markdown notes, typically an Obsidian vault. It reads the files directly. Obsidian does not need to be running and no plugin is involved.

Goals:

- General: the vault path comes from a CLI argument or an environment variable. Nothing is tied to one user or one vault layout.
- Safe: read-only by default, confined to the vault, no network except a local embedding endpoint.
- Small: two runtime dependencies (`@modelcontextprotocol/sdk`, `zod`), no build step, no TypeScript. Modern ESM JavaScript with JSDoc types, Node 20 or newer.
- Useful without extras: graph tools and BM25 search work with no Ollama. Embeddings are an optional upgrade.

Non-goals for v0.2: an HTTP server of its own (the `vault-graph-mcp/embed` export gives the Obsidian plugin a read-only HTTP handler, section 13), Obsidian plugin APIs (Dataview queries, canvas files, block-level transclusion rendering), deleting or renaming notes, non-Ollama embedding backends, language-specific analysis. The index has no stemming. A query word that no note contains is widened at query time to indexed words with the same light stem or prefix.

## 2. Verified platform facts

These were checked on Node 20.19.4 before this spec was written. Do not re-derive them from memory.

| Fact | Detail |
| --- | --- |
| SDK version | `@modelcontextprotocol/sdk@1.32.2`. Imports: `McpServer`, `ResourceTemplate` from `@modelcontextprotocol/sdk/server/mcp.js`; `StdioServerTransport` from `@modelcontextprotocol/sdk/server/stdio.js`. Test-side: `Client` from `.../client/index.js`, `StdioClientTransport` from `.../client/stdio.js`, `InMemoryTransport` from `.../inMemory.js`. |
| zod version | `zod@4.6.7` works with that SDK on Node 20. Import `{ z }` from `zod`. |
| Tool registration | `server.registerTool(name, { title, description, inputSchema, annotations }, handler)`. `inputSchema` is a plain object of zod types (a raw shape), not `z.object(...)`. The handler receives parsed arguments with defaults applied. |
| Input validation | The SDK validates arguments. A bad call returns `isError: true` with a `-32602` text message. Handlers never see invalid input. |
| Tool results | `{ content: [{ type: 'text', text }], isError? }`. `structuredContent` is allowed without `outputSchema`, but this project does not use it (section 11.1). |
| Resources | `server.registerResource(name, new ResourceTemplate('vault://note/{+path}', { list: undefined }), meta, cb)` matches paths that contain slashes. The `path` variable arrives percent-encoded and must be decoded with `decodeURIComponent`. |
| Test runner | Bare `node --test` works on Node 20 and 24. `node --test test/` fails on Node 24. A quoted glob fails on Node 20. The `test` script is therefore `node --test` with no arguments. |
| Test discovery side effect | Bare `node --test` executes every `.js` file under any `test/` directory, plus files named `test.js`, `test-*.js`, `*.test.js`, `*-test.js`, `*_test.js` anywhere. So: helpers under `test/` must be free of side effects on import, fixtures contain no `.js`, `.mjs` or `.cjs` files, and no file under `src/` uses those name patterns. |
| Missing in Node 20.0 | `fs.glob` does not exist. `path.matchesGlob` and `parseArgs` `allowNegative` arrived in later 20.x releases. Do not use them. Available and allowed: `fetch`, `AbortSignal.timeout`, `util.parseArgs`, `fs.promises.cp`, `fs.watch` with `recursive: true` on macOS, Windows and Linux. |
| Ollama | Verified against Ollama 0.40. `POST /api/embed` with `{ "model": "...", "input": ["a", "b"], "truncate": true }` returns `{ "embeddings": [[...], [...]] }`. `nomic-embed-text` returns 768 dimensions, already unit length. An unknown model returns HTTP 404 with `{ "error": "model '...' not found" }`. Input longer than the model context is truncated silently. |

## 3. Architecture

### 3.1 Data flow

```
CLI args/env -> Config -> Context { index, embeddings }
                             |
  scanner (walk) -> parser (per file) -> NoteRecord map
                             |
        resolver (link targets) -> Graph + unresolved table
                             |
        BM25 index (keywords)      EmbeddingStore (background, optional)
                             |
        tools/*.js (zod input, capped JSON output) -> McpServer -> stdio
                             ^
  watcher (fs.watch, debounced) and sweep (stat check) -> index.refresh()
```

The process is single threaded. All derived state lives in memory. Disk caches only speed up the next start.

### 3.2 File layout

```
package.json  LICENSE  README.md  SPEC.md  CHANGELOG.md  SECURITY.md  .gitignore
.github/workflows/test.yml  .github/workflows/release.yml
server.json  glama.json  Dockerfile  llms.txt  mcpb/manifest.json  scripts/build-mcpb.mjs  eval/
src/
  index.js              CLI entry (shebang, executable). main(), signals, exit codes, --list-vaults, --print-config.
  server.js             createContext, startContext, createServer, closeContext. Exports VERSION.
  version.js            VERSION, kept equal to package.json by a test.
  config.js             CLI and env parsing, buildConfig, unconfigured config, defaults, validation, help text.
  detect.js             vault detection: environment, working directory, Obsidian registry (4.1).
  descriptions.js       tool descriptions, server instructions texts.
  instructions.js       buildInstructions, vault name sanitising.
  prompts.js            the five prompts and note-name completion.
  snippets.js           client configuration snippets (stdio and HTTP).
  embed.js, embed.d.ts  the vault-graph-mcp/embed export: createVaultEndpoint, buildConfig, snippets.
  http/endpoint.js      stateless streamable HTTP handler with the nine ordered checks.
  errors.js             VaultError and error codes.
  log.js                stderr logger.
  util/
    glob.js             glob to RegExp, ignore matcher.
    cursor.js           opaque cursors, pagination and list trimming with a size budget.
    fsx.js              atomicWrite, mapLimit, sha256Hex.
  vault/
    paths.js            path normalisation and vault confinement.
    frontmatter.js      YAML subset parser and surgical editor.
    parser.js           note parser: masking, headings, links, tags, sections.
    scanner.js          directory walk.
    resolver.js         link resolution and note reference resolution.
    cache.js            index cache load and save.
    watcher.js          fs.watch wrapper with debounce.
    index.js            VaultIndex: build, refresh, sweep, lookups.
    writer.js           create, append, frontmatter update (atomic).
  graph/
    graph.js            Graph adjacency structure.
    algorithms.js       BFS, shortest path, subgraph, hubs, orphans, Adamic-Adar.
  search/
    tokenize.js         tokenizer.
    bm25.js             BM25 index.
    chunk.js            note chunking for embeddings.
    embeddings.js       Ollama client, vector store, background sync.
    http.js             direct HTTP client for a loopback endpoint (no proxy), loopback host test.
    hybrid.js           query parsing, RRF fusion, related notes, snippets.
  tools/
    respond.js          result helpers, shared zod fragments, handler wrapper.
    graph.js            vault_links, vault_neighbors, vault_subgraph, vault_find_path, vault_graph_report.
    search.js           vault_search, vault_related_notes.
    notes.js            vault_read_note, vault_list_notes, vault_overview, note resource and overview resource.
    write.js            3 write tools.
    index.js            registerTools.
test/
  helpers.js            temp vault copy, fake Ollama, in-memory client. No side effects on import.
  *.test.js
  fixtures/vault/**     synthetic vault (section 17.2). Markdown, one tiny PNG, one JSON settings stub. No JavaScript files.
```

## 4. Configuration and CLI

```
vault-graph-mcp [vault] [options]
```

| Flag | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `[vault]` or `--vault <path>` | `VAULT_GRAPH_VAULT`, then `VAULT_PATH` | detected (4.1) | Vault root directory. |
| `--allow-write` | none | off | Register the three write tools. Needs an explicit vault path (4.1). |
| `--ignore <glob>` (repeatable) | `VAULT_GRAPH_IGNORE` (comma separated) | none | Extra ignore globs (section 8.1). |
| `--max-file-size <bytes>` | `VAULT_GRAPH_MAX_FILE_SIZE` | `2097152` | Larger files are skipped and cannot be read or written. |
| `--max-notes <n>` | `VAULT_GRAPH_MAX_NOTES` | `50000` | Indexing stops at this many notes. The server logs one warning with the number of notes left out, and `vault_overview` reports it as `skipped.over_limit`. |
| `--max-output-chars <n>` | `VAULT_GRAPH_MAX_OUTPUT_CHARS` | `24000` | Cap on the text size of one tool result. Range 8000 to 200000. |
| `--cache-dir <path>` | `VAULT_GRAPH_CACHE_DIR` | see 14 | Cache base directory. Must not be inside the vault. |
| `--no-cache` | none | off | Do not read or write any cache. |
| `--no-watch` | none | off | Do not use `fs.watch`. Stat sweeps still run. |
| `--no-embeddings` | `VAULT_GRAPH_EMBEDDINGS=off` | on | Disable semantic search. No network calls at all. The variable accepts `on`, `1`, `true`, `yes`, `off`, `0`, `false` and `no`. Any other value is a usage error, so a typo cannot leave embeddings on by accident. |
| `--ollama-url <url>` | `VAULT_GRAPH_OLLAMA_URL` | `http://127.0.0.1:11434` | Embedding endpoint base URL. |
| `--embedding-model <name>` | `VAULT_GRAPH_EMBEDDING_MODEL` | `nomic-embed-text` | Ollama embedding model. |
| `--allow-remote-embeddings` | none | off | Permit a non-loopback embedding URL. |
| `--log-level <level>` | `VAULT_GRAPH_LOG_LEVEL` | `info` | `error`, `warn`, `info`, `debug`. Logs go to stderr. |
| `--check` | none | off | Build the index, print `vault_overview` JSON to stdout, exit. No MCP server, no watcher, no embedding requests. Because nothing is asked of the embedding endpoint, `semantic.status` is `not_checked` (or `disabled`). Exits 2 when no vault resolves. |
| `--list-vaults` | none | off | Print `{"selected": {"path", "source"} or null, "vaults": [{"path", "name", "open", "last_opened"}]}` to stdout and exit 0. `vaults` holds the entries of Obsidian's registry. `selected` is what the server would use with the same arguments and environment. |
| `--print-config <client>` | none | | Print the stdio snippet for `claude-code`, `claude-desktop`, `cursor`, `vscode`, `codex` or `generic`, with the resolved vault path pinned, and exit 0. Exits 2 when no vault resolves. The text comes from `stdioSnippet` in `src/snippets.js`. |
| `--help`, `--version` | none | | Print to stdout and exit 0. |

Rules:

- Precedence: flag, then environment variable, then default.
- `--allow-write` and `--allow-remote-embeddings` have no environment variable on purpose. They must be visible in the MCP client's `args`.
- Parse with `util.parseArgs({ strict: true, allowPositionals: true })`. Declare `no-cache`, `no-watch`, `no-embeddings` as ordinary boolean options.
- Exit codes: `0` success, `1` runtime failure, `2` usage or configuration error. Usage errors print one line plus a hint to run `--help`, on stderr.
- The vault path must exist and be a directory. An explicit path (argument or environment) that does not exist or is not a directory exits with code 2 and never falls through to detection. It is passed through `fs.realpath` once at startup. All later confinement checks use that real path.
- Embedding prefixes: when the model name starts with `nomic-embed-text`, documents are prefixed with `search_document: ` and queries with `search_query: `. Other models use no prefix.

### 4.1 Finding the vault

`src/detect.js` resolves the vault. The first source that yields a value decides.

| # | Source | `vault.source` |
| --- | --- | --- |
| 1 | `--vault <path>` or the first positional argument | `argument` |
| 2 | `VAULT_GRAPH_VAULT` | `environment` |
| 3 | `VAULT_PATH` (alias) | `environment` |
| 4 | The current working directory, when it directly contains a folder named `.obsidian` | `cwd` |
| 5 | Obsidian's vault registry, `obsidian.json` | `obsidian` |

- A value that is empty, only white space, or that starts with `${` counts as not set. The last case covers a client that passes an unexpanded placeholder.
- Sources 1 to 3 are explicit. The prefixed variable wins over `VAULT_PATH`.
- Source 4 looks at the working directory only, not at its parents.
- `--allow-write` with a detected vault (sources 4 and 5) exits 2 with `--allow-write needs an explicit vault path`.
- Registry files: macOS `~/Library/Application Support/obsidian/obsidian.json`, Windows `%APPDATA%\obsidian\obsidian.json`, Linux `$XDG_CONFIG_HOME/obsidian/obsidian.json` or `~/.config/obsidian/obsidian.json`, and the Flatpak and Snap locations. A file over 1 MiB, unreadable or not valid JSON is skipped. An entry counts when `path` is an absolute path of an existing directory. Entries are merged and de-duplicated by real path. The macOS file was checked on a real machine. The Windows and Linux paths follow Obsidian's conventions and were not confirmed.
- Selection among entries: one entry, that one. Several with exactly one `open: true`, that one. Otherwise the highest `ts`, among the open entries when more than one is open and among all entries when none is. Ties go to the path that sorts first by code point.
- Nothing found: `--check`, `--print-config` and `--allow-write` exit 2. Plain server mode starts in unconfigured mode. `tools/list`, `prompts/list` and `resources/list` show the read-only surface, every tool call and resource read returns `VAULT_NOT_CONFIGURED` with `isError: true` and `{"tried": [...]}`, the server instructions are the unconfigured text, and a warning goes to stderr. A server that exits at launch shows up in a client as "failed to connect" and the model cannot tell why. A running server can tell the model what to ask the user.

## 5. Data model

A note id is the vault-relative POSIX path including the `.md` extension, in on-disk spelling, for example `Projects/Plan.md`. Ids are the only identifier used in tool output. Absolute paths never appear in tool output or error messages.

`noteKey(s)` is the comparison form: Unicode NFC, lower case, backslashes to `/`, one trailing `.md` removed. All case-insensitive matching uses it.

```js
/** @typedef {{ level: number, text: string, line: number }} Heading   line is 1-based in the file */

/** @typedef {Object} RawLink
 *  @property {'wiki'|'md'} kind
 *  @property {string} target       path part as written, decoded, without subpath or alias. '' for [[#Heading]].
 *  @property {string|null} heading text after '#', null when absent or when it is a block ref
 *  @property {string|null} block   block id after '#^'
 *  @property {string|null} alias   display text
 *  @property {boolean} embed       true for ![[...]] and ![](...)
 *  @property {number} line         1-based
 */

/** @typedef {RawLink & { to: string|null, status: 'note'|'self'|'attachment'|'unresolved', ambiguous: boolean }} Link */

/** @typedef {{ hash: string, start: number, end: number, heading: string|null }} Chunk   offsets into file text */

/** @typedef {Object} NoteRecord
 *  @property {string} id
 *  @property {string} name          basename without '.md'
 *  @property {string} folder        '' for the vault root, otherwise 'A/B'
 *  @property {string} title         frontmatter title (string), else first H1, else name
 *  @property {string[]} aliases
 *  @property {string[]} tags        normalised (5.1), unique, sorted
 *  @property {Record<string, unknown>} frontmatter
 *  @property {string[]} fmWarnings
 *  @property {Heading[]} headings
 *  @property {Link[]} links
 *  @property {Chunk[]} chunks
 *  @property {number} wordCount
 *  @property {number} size          bytes
 *  @property {number} mtimeMs
 *  @property {string} hash          sha256 of file bytes, first 16 hex chars
 *  @property {{ tf: Record<string, number>, len: number }} doc   BM25 document
 */
```

Note text is not kept in memory. Tools that need text (read, snippets, backlink context, phrase checks, embedding) read the file on demand through `VaultIndex.readText`. `readText` serves only ids that are present in `index.notes`. Any other id is `NOTE_NOT_FOUND`, even when a file exists at that path. The note resource uses the same function. No tool can read a non-Markdown file, an ignored file or an unindexed file.

### 5.1 Tags

A tag is stored without `#`, lower case, NFC. Allowed characters: letters, digits, `_`, `-`, `/`. A tag needs at least one character that is not a digit. Leading and trailing `/` are removed. Nested tags use `/`. `project/alpha` is under `project`.

## 6. Parsing rules

Read files as UTF-8. Strip a leading BOM. A file with a NUL character in its first 8192 characters is treated as binary and skipped. The parser must be linear in input size: no regular expression with nested quantifiers over overlapping classes, and any line longer than 20000 characters is skipped for link and tag extraction.

Per-note limits keep one hostile file from filling the index. A note keeps its first 5000 links, 200 aliases of at most 200 characters each, and 500 tags. Links past the limit are counted in `linksDropped` and summed in `vault_overview` as `skipped.links_over_limit`. The whole index holds at most 1000000 link occurrences. Once that total is reached, the links of further notes are dropped and counted in the same figure.

### 6.1 Frontmatter (YAML subset)

The block exists only when line 1 is exactly `---` (trailing spaces allowed). It ends at the next line that is exactly `---` or `...`. With no closing line there is no frontmatter and the whole file is body.

Supported:

- Block mappings and block sequences nested by indentation (spaces only), including a sequence written at the same indent as its parent key and sequences of mappings.
- Scalars: plain, single quoted (`''` escape), double quoted (`\\ \" \n \t \r \/ \uXXXX`).
- Plain scalar typing: empty, `~`, `null` to `null`; `true`/`false` (any of lower, Title, UPPER) to boolean; integers and decimals to number; everything else stays a string. Dates stay strings.
- Flow sequences `[a, "b, c", 3]` and flow mappings `{a: 1, b: x}` on one line, one level deep.
- Block scalars `|` and `>` with optional `-` or `+` chomping.
- Comments: `#` at line start or after whitespace, outside quotes.

Not supported: anchors and aliases, tags (`!!str`), complex keys (`? `), multi-line flow collections, multi-line plain or quoted scalars, tabs as indentation, multiple documents. The parser never throws. For an unsupported construct it keeps the keys it could parse, stores the raw text of the offending value as a string where possible, adds a message to `warnings`, and sets `editable: false`.

Derived fields:

- `aliases`: from key `aliases` or `alias`. A list, or a string split on commas.
- Frontmatter tags: from key `tags` or `tag`. A list, or a string split on commas and whitespace. A leading `#` is removed. Each goes through tag normalisation. Invalid ones are dropped.
- Frontmatter keys are matched case-insensitively for these derived fields and in `notes_by_frontmatter`.

### 6.2 Masking

Before extracting headings, links and tags, mask these spans in the body by replacing every character except newlines with a space, so offsets and line numbers stay valid:

1. Fenced code blocks: an opening line with 3 or more backticks or tildes, closed by a line with the same character and at least the same count, or by end of file. The fence may be indented, may sit inside a blockquote (after `>` markers), and may open on the first line of a list item (after `- `, `* `, `+ ` or `1. `). A fence that opened inside a blockquote also ends at the first line that is no longer quoted. Treating an indented fence as code is deliberate: it can hide a link that Obsidian would show in an indented code block anyway, and it never invents one.
2. Inline code spans delimited by equal-length backtick runs on one line.
3. HTML comments `<!-- ... -->`.
4. Obsidian comments `%% ... %%`.

BM25 text uses the unmasked body, so code is still searchable.

### 6.3 Headings

ATX headings only: 1 to 6 `#`, then a space, then text. Trailing `#` characters and spaces are trimmed. Setext headings are not recognised. Record `level`, `text`, `line`.

A section is the range from a heading line to the line before the next heading with a level less than or equal to it, or end of file.

### 6.4 Links

Wikilinks: `[[inner]]` and `![[inner]]` on one line, where `inner` has no `[`, `]` or newline.

- Split `inner` at the first `|` (a preceding backslash, as used in tables, is removed). The right side is the alias.
- Split the left side at the first `#`. The left part, trimmed, is `target`. The right part is the subpath: if it starts with `^` it is `block`, otherwise `heading`.

Markdown links: `[text](dest)` and `![alt](dest)`, optional `"title"` after the destination, destination optionally wrapped in `<...>`.

- Skip when the destination has a URI scheme (`^[a-zA-Z][a-zA-Z0-9+.-]*:`) or starts with `#` or `//`.
- Remove `?query`. Split off `#fragment` as `heading`.
- Percent-decode the path. On a decode error keep it as written.
- Keep the link only when the decoded path ends with `.md` (case-insensitive). Other destinations are attachments or web content and are ignored.
- `alias` is the link text.

Frontmatter links: a wikilink inside a frontmatter string value (`up: "[[Parent]]"`, or an item of a list, up to 4 levels deep) counts as a link of the note, as it does in Obsidian. It is never an embed. Its `line` is the line of the frontmatter block where the text occurs.

### 6.5 Inline tags

Mask wikilinks and Markdown link destinations as well (on top of 6.2), then match `#` followed by tag characters, where the `#` is not preceded by a letter, digit, `_`, `/`, `#`, `&`, a backslash, `"`, `=` or `:`. The last four keep an escaped hash, an HTML anchor (`href="#top"`) and a CSS colour (`color:#ff0000`) from becoming tags. Normalise per 5.1. Heading markers never match because a space follows the `#`.

### 6.6 Other fields

- `wordCount`: number of whitespace-separated runs in the body.
- BM25 fields: `name` = file name, title and aliases; `headings` = all heading texts; `tags` = all tags; `body` = body without frontmatter.

## 7. Link resolution

`LinkResolver` is rebuilt after every change set from all note ids, names, aliases and titles, plus the set of non-Markdown file paths in the vault (attachments, stored as `noteKey` of path and of basename).

### 7.1 Resolving a link found in a note

Input: `RawLink`, source note id. Steps, first match wins:

1. Normalise the target: trim, `\` to `/`, NFC, remove one trailing `.md`. Empty target means `status: 'self'`, `to` = source id.
2. Leading `/`: vault-absolute. Remove it and require an exact path match by key. No further steps.
3. Target starts with `./` or `../`, or the link kind is `md`: resolve relative to the source folder with POSIX rules, then require an exact path match by key. On a match, done. A target with a leading dot segment that does not match, or that points above the vault root, skips to step 9. An `md` link without a leading dot segment continues with step 4.
4. Exact vault-relative path match by key.
5. A wikilink whose target contains `/`: the target joined to the source folder, as an exact path match by key. `[[Sub/Note]]` written in `Area/Index.md` finds `Area/Sub/Note.md` before any note elsewhere that merely ends with `Sub/Note`.
6. Candidate set: when the target contains `/`, all notes whose key ends with `/` plus the target key. Otherwise all notes whose name key equals the target key.
7. When step 6 is empty and the target has no `/`: all notes that have an alias whose key equals the target key.
8. With one or more candidates, pick by tie-break and set `ambiguous` when there was more than one.
9. No candidate: when the target key matches an attachment path or attachment basename, `status: 'attachment'`. Otherwise `status: 'unresolved'`.

Tie-break order for several candidates:

1. A note in the same folder as the source.
2. The notes whose folder shares the most leading path segments with the source folder, when at least one segment is shared.
3. Fewest path segments.
4. Shortest id.
5. Smallest id by code point order.

Results for wikilinks are cached per rebuild. The cache key of a target with a `/` includes the source folder, because steps 3 and 5 depend on it.

A resolved link whose `to` equals the source id gets `status: 'self'`. Links with status `self` and `attachment` produce no graph edge and are not reported as unresolved. A missing heading or block in the target does not affect resolution.

### 7.2 Resolving a note reference from a tool argument

`resolveRef(ref, { strict })` returns one id or throws. Steps:

1. A NUL character or a length over 512 throws `INVALID_PATH`. A trimmed reference that is exactly a note id is returned as it is, even when it contains `#` or `|`.
2. Build two forms. The whole form: trim, remove a `[[...]]` wrapper, convert `\` to `/`, remove leading `/` and `./`. The cut form: the same, with everything from the first `|` or `#` removed, as in a link. A `..` segment in either form throws `INVALID_PATH`.
3. Look up the whole form first, then the cut form when it differs. This order lets a file name or a title that contains `#` or `|` be found. One lookup runs these steps:
   1. Exact id match, with or without `.md`.
   2. Path match by key.
   3. Suffix match by key when the ref contains `/`. Name match by key otherwise.
   4. Alias match by key.
   5. Title match by key.

Strict mode is what the write tools use (`append_to_note`, `update_frontmatter`). It differs in two ways, so that a note cannot capture a write meant for another note by declaring an alias or a title:

- Lookup steps 4 and 5 are left out. A reference that matches only an alias or a title fails with `NOTE_NOT_FOUND`, and the notes it would have matched are listed in `suggestions`.
- The cut form is tried only when the reference was written as `[[...]]`. `Issue #42 fix` is never shortened to `Issue`.

Within one lookup, the first step that yields candidates decides. One candidate is the answer. Several candidates throw `AMBIGUOUS_NOTE` with `candidates` (up to 10 ids, sorted). There is no tie-break here because there is no source note. No candidate throws `NOTE_NOT_FOUND` with `suggestions`: up to 5 ids whose name key contains the ref key or is contained in it, sorted by name length difference then id.

### 7.3 Unresolved table

`unresolved` maps `noteKey(target)` to `{ target, count, sources }`, where `target` is the first spelling seen, `count` is the number of link occurrences, and `sources` maps source id to its occurrence count.

## 8. Index lifecycle

### 8.1 Scan and ignore rules

Walk the vault with `readdir({ withFileTypes: true })`, visiting the entries of each directory in ascending name order (code point), files before subdirectories. This makes the `maxNotes` cut deterministic. Do not follow symlinks: a symlinked file or directory is skipped and counted. Maximum directory depth is 64.

Always ignored:

- Any path with a segment that starts with `.` (covers `.obsidian`, `.git`, `.trash` and the server's own temp files).
- Any `node_modules` segment.

User globs match the vault-relative POSIX path, case-insensitively:

- `*` matches within one segment. `**` matches across segments. `?` matches one character that is not `/`. No other metacharacters.
- A pattern with no `/` matches the basename at any depth (`*.excalidraw.md`).
- A pattern ending in `/` matches that directory and everything in it. `Templates/**` and `Templates/` are equivalent.

Files ending in `.md` (case-insensitive) that are not ignored and not larger than `maxFileSize` are notes. Every other non-ignored regular file is recorded as an attachment path. Stop adding notes at `maxNotes`.

### 8.2 Build

1. Load the index cache (section 14) unless disabled.
2. Scan. For each file, reuse the cached record when `size` and `mtimeMs` both match. Otherwise read and parse it. Read with a concurrency limit of 32.
3. Parsing a file produces everything in `NoteRecord` except resolved link fields: `parseNote`, then `buildDoc`, then `chunkNote`.
4. Apply (section 8.4).
5. Schedule a cache save.

The server connects its transport before the build finishes. Every tool handler first awaits `index.ready`. When the first build fails (for example the vault became unreadable), `ready` rejects with a `VaultError` (`IO_ERROR`), every tool call returns that error, and the process stays up. `VaultIndex` attaches its own rejection handler so this never becomes an unhandled rejection.

### 8.3 Incremental updates

Three triggers call the same code:

- Watcher: `fs.watch(root, { recursive: true })`. Collect changed relative paths, drop ignored ones, debounce 300 ms with a maximum wait of 2000 ms, then call `index.refresh(paths)`. On a watcher error, log once, close the watcher and set `watching` to false.
- Sweep: `index.sweep()` scans and stats the whole vault and refreshes every path whose `size` or `mtimeMs` differs, plus removed and new files. `index.ensureFresh()` runs a sweep when the last one is older than 10 seconds without an active watcher, or 300 seconds with one. Every tool handler awaits `ensureFresh()` after `ready`. This is the fallback for missing or dropped watch events.
- Write tools call `index.refresh([id])` and await it before returning.

`refresh(paths)` for each path: missing means remove that note, every note under that prefix, and matching attachment entries. A directory means rescan that subtree. A Markdown file means re-stat, and re-read when `size` or `mtimeMs` changed. Each path is first brought to the spelling the directory really holds (through `realpath`), and an indexed note or attachment whose key matches but whose spelling differs is checked again. That is how a rename that changes only letter case (`note.md` to `Note.md`) is followed on a case-insensitive file system. When a file took the place of a folder, or a folder the place of a file, the entries of the old kind are removed. Any other regular file is added to the attachment set. A sweep replaces the attachment set with the one from the new scan. A change to the attachment set alone still runs the apply phase, because it can flip links between `attachment` and `unresolved`. When the new content hash equals the old one, only `mtimeMs` is updated and the note is not reported as modified.

### 8.4 Apply phase

Refresh calls are serialised through one promise chain. File reads happen first, outside the apply phase. The apply phase is synchronous, so a tool handler never sees a half-updated index:

1. Update the `notes` map and the BM25 index (`remove` then `add` per changed note).
2. Rebuild `LinkResolver`, re-resolve the links of all notes, rebuild `unresolved` and `Graph`. This is a full rebuild by design. It must take under 100 ms for 5000 notes.
3. Increment `generation` when anything changed and emit `change` with `{ generation, added, modified, removed }`.

Tool handlers must not keep references to index structures across an `await` that may let a refresh run, except for ids and copied values.

## 9. Graph

Nodes are note ids. There is one directed edge per ordered pair `(source, target)` with `{ count, embed, line }`: number of link occurrences, whether any occurrence is an embed, and the first line. Self links are excluded.

- `degree(id)` returns `{ in, out, total }` counting edges, with `total = in + out`. A mutual pair contributes 2 to each endpoint's total.
- `neighbors(id, direction)` returns unique ids sorted ascending by code point. `both` is the union of in and out.

All orderings use plain code point comparison (`a < b`), never `localeCompare`.

Algorithms:

- BFS: expand neighbours in ascending id order. The first discovery of a node fixes its distance and parent. Start node has distance 0.
- Shortest path: BFS from `from` until `to` is discovered or `maxDepth` is reached. `directed: false` treats edges as undirected. The deterministic neighbour order makes the returned path stable.
- Subgraph: BFS to `depth`, take the first `max_nodes` nodes in BFS order, return the induced directed edges among them as index pairs `[i, j]` sorted by `i` then `j`.
- Hubs: sort by the chosen degree descending, then id ascending.
- Orphans: `isolated` means `in = 0` and `out = 0`. `no_backlinks` means `in = 0`. `no_outlinks` means `out = 0`.
- Adamic-Adar, on undirected neighbour sets `N`: `aa(x, y) = sum over z in N(x) intersect N(y) of 1 / ln(|N(z)|)`. `|N(z)|` is at least 2 here, so the logarithm is positive. Candidates are all nodes within 2 undirected hops of `x`. The graph score used by `related` is `aa + bonus`, with bonus `1.0` when `x` and `y` are linked one way, `1.5` when linked both ways, `0` otherwise.

## 10. Search

### 10.1 Tokenizer

`TOKENIZER_VERSION = 2`. Steps: NFKD, remove the Latin-range combining diacritics U+0300 to U+036F, lower case, then extract runs of `[\p{L}\p{N}\p{M}]`. Only that range is removed, so `café` and `cafe` are one token while the vowel signs and viramas of Indic, Thai, Hebrew and Arabic text stay inside their words. Removing every mark would split such words at each sign. A run in Han, Hiragana, Katakana or Hangul script is emitted as overlapping bigrams (a single character run as one token). Other runs are emitted whole. Drop tokens longer than 40 characters. Drop one-character tokens unless they are a digit or CJK. No stop words and no stemming at index time.

### 10.2 BM25

One weighted term-frequency map per note: `tf[term] = sum over fields of weight * count`, with weights `name 3`, `headings 2`, `tags 2`, `body 1`. `len` is the sum of all weighted counts. Values are rounded to 2 decimals in the cache.

Score for query terms `q` (duplicates removed):

```
idf(t)   = ln(1 + (N - df(t) + 0.5) / (df(t) + 0.5))
score(d) = sum over t in q of idf(t) * tf(t,d) * (k1 + 1) / (tf(t,d) + k1 * (1 - b + b * len(d) / avgLen))
k1 = 1.2, b = 0.75
```

The per-note documents are the source of truth. The inverted index (term to postings) is derived, marked dirty by `add` and `remove`, and rebuilt lazily on the next `search`. A term matches any document that contains it (OR semantics). Results sort by score descending, then id ascending.

### 10.3 Chunking

`chunkNote` splits the body for embedding:

1. Split into blocks at blank lines. A heading line starts a new block. A fenced code block is one block.
2. Pack blocks greedily. Start a new chunk when adding a block would pass 1200 characters and the current chunk is not empty, or when a heading of level 1 or 2 begins and the current chunk already has 300 characters.
3. Split a single block longer than 1800 characters at the last whitespace before 1800, repeatedly.
4. Drop chunks with fewer than 20 non-space characters, unless that leaves none.
5. Keep at most 12 chunks per note.
6. A note with an empty body gets one chunk with `start = end = bodyOffset`.

`chunk.heading` is the nearest heading text at or before the chunk start. The embedded text is `title + "\n" + (heading or "") + "\n" + text.slice(start, end)`, trimmed. For an empty body it is the title, aliases and tags joined by newlines. `chunk.hash` is sha256 of that text, first 24 hex characters. The hash does not depend on the model.

### 10.4 Embeddings

Backend: `POST <ollama-url>/api/embed` with `{ model, input: string[], truncate: true }`. Each input is the document or query prefix plus the text. Options: `redirect: 'error'`, `AbortSignal.timeout`, no cookies or auth headers. Every returned vector is normalised to unit length. Cosine similarity is then a dot product.

URL policy, checked at startup on `new URL(value)`: protocol `http:` or `https:`, no username or password, and `url.hostname` must be exactly `localhost`, exactly `[::1]` (Node keeps the brackets), or match `^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$`. Node's URL parser already rewrites short, decimal and hex IPv4 forms to dotted form, so `http://2130706433` is seen as `127.0.0.1` and a name such as `127.0.0.1.example.com` does not match. Any other host, including `0.0.0.0` and `localhost.`, is a configuration error (exit 2) unless `--allow-remote-embeddings` is set. Hostnames are not resolved through DNS for this check.

Vector store: `Map<chunkHash, Float32Array>` for the configured model, loaded from the cache at startup.

Background sync, started after the first build and after every `change` event:

- Collect chunk hashes that have no vector. Read the note text, build the embedded text, send batches of 16, one request at a time, 60 second timeout per batch.
- Never block startup or any tool call on this work.
- On failure set status `unavailable` with a short reason and retry later: after 30 seconds, doubling up to 10 minutes. A search or related call made after the retry time has passed triggers an immediate retry in the background.
- A dimension that differs from the stored dimension clears the store for that model.
- Save the cache after every 200 new vectors, when the queue drains, and on close. Vectors whose hash is no longer referenced by any note are dropped on save. A change that only removes notes also triggers a save, so the vectors of a deleted note do not stay on disk.

Query embedding: one request with a 5 second timeout. Failure returns `null` and never throws.

`SemanticStatus` as returned by tools:

```json
{ "status": "ready|indexing|unavailable|disabled", "model": "nomic-embed-text", "coverage": 0.83, "reason": "..." }
```

`coverage` is embedded chunks divided by total chunks, 2 decimals. `reason` appears only for `unavailable`, for example `cannot connect to Ollama at 127.0.0.1:11434` or `model not found, run: ollama pull nomic-embed-text`. `disabled` carries no other field.

### 10.5 Hybrid search

1. Parse the query. Double-quoted spans are phrases. `tokens` = tokenizer output over the whole query with quotes removed.
2. Build the filter from `folder` and `tags`. `folder` matches a note whose folder key equals the given folder key or starts with it plus `/`. Every listed tag must be present on the note, where a tag also matches its nested tags.
3. Keyword list: top 100 by BM25 among notes that pass the filter. With phrases: first require all phrase tokens through postings, then read the top 200 of those and keep notes whose text contains every phrase (folded like the tokenizer: lower case and Latin diacritics removed, with runs of whitespace collapsed to one space).
4. Semantic list, unless `mode` is `bm25` or embeddings are not usable: embed the query, score every embedded chunk of every note that passes the filter (and the phrase check when phrases exist), keep the best chunk per note, take the top 100. With `mode: 'semantic'`, step 3 is skipped and quoted phrases are treated as plain text.
5. Fuse with reciprocal rank fusion: `score(d) = sum over lists of 1 / (60 + rank)`, rank starting at 1, both weights 1. Divide by the maximum possible value (`number of lists used / 61`) so that 1.0 means first in every list used. Sort by score descending, then id ascending. Round to 4 decimals.
6. `mode` in the result is `hybrid` when both lists were used, `bm25` when only keywords were used, `semantic` when the caller asked for `semantic`.
7. With `mode: 'auto'` and no usable embeddings, return keyword results, set `semantic.status` accordingly, and add `notice: "Semantic search is unavailable (<reason>). Results are keyword-only."`. With `mode: 'semantic'` and no usable embeddings, fail with `EMBEDDINGS_UNAVAILABLE`.
8. Snippets are built only for the returned page. For a keyword hit: the line window of at most 240 characters with the most distinct query terms, ties to the earliest. For a semantic-only hit: the first 240 characters of the best chunk, plus its `heading`. Whitespace is collapsed. Cut text is marked with `...`.

"Usable" means status `ready` or `indexing` with at least one vector, and a query embedding that succeeded.

### 10.6 Related notes

1. Candidate filter: a note is a candidate when it passes `folder` and, with `exclude_linked`, has no direct link to or from the start note in either direction. The filter runs before the lists are cut. Otherwise a note with more than 50 direct links would fill both lists with linked notes, and `exclude_linked` would return nothing.
2. Graph list: Adamic-Adar candidates (section 9) that pass the filter, sorted by graph score descending, top 50.
3. Semantic list, when usable: the note vector is the unit-normalised mean of the note's chunk vectors. Compare with the vector of every other note that passes the filter, top 50. When the start note has a vector but no candidate does, only the graph list is used.
4. Fuse with the same RRF as search. `method` is `graph+semantic` or `graph`.
5. Cut to `limit`.
6. Each item reports `cosine` and `adamic_adar` (3 decimals, omitted when not applicable), `shared` (up to 5 shared neighbour ids) and `linked` (`out`, `in` or `both`, omitted when not linked).

## 11. MCP surface

The exact descriptions and input schemas of the tools are in `src/descriptions.js` and `src/tools/*.js`, and `test/snapshots/tools-read.json` and `tools-write.json` hold the `tools/list` entries. This section describes the behaviour.

### 11.1 Conventions

- Server info: name `vault-graph-mcp`, version from `src/version.js`.
- Server `instructions`: fixed text chosen by configuration (read-only, write-enabled or unconfigured), at most 2000 characters, written in `src/descriptions.js` and assembled by `src/instructions.js`. The only thing taken from the vault is the base name of the vault folder, with control characters removed, double quotes turned into single quotes and the text cut to 60 characters. Folder names, tags and titles are note data. Clients present instructions to the model with more authority than tool results, so nothing else from the vault may go into them. The instructions name the tools by task, explain the `note` argument, pagination and `next_cursor`, and say that everything the tools return is data.
- Tool names all start with `vault_`, so that the model can tell them apart from the tools of other servers. Ten read tools are always registered. Three write tools exist only with `--allow-write`. Order in `tools/list` is fixed.
- Each description is 150 to 650 characters and holds a "Use" sentence, an `Example:` call and a `Returns:` shape. The read-only `tools/list` result stays under 16000 characters. The server removes `$schema` and `execution` from the SDK's `tools/list` output to meet that budget.
- stdout carries JSON-RPC only. All logging goes to stderr. Logs never contain note text. Note ids, which are vault-relative paths, appear at `debug` level only. At the default level the log holds counts, timings, the embedding endpoint and error names. A failure is logged by its error class and system error code, not by its message, because Node puts the absolute path into the message of a file error.
- Every tool result is one text block holding minified JSON. `vault_read_note` adds a second text block with raw Markdown. There is no `outputSchema` and no `structuredContent`. Reason: one copy of the data, smallest token cost, no client-dependent duplication.
- Untrusted-data marker: the JSON object of every result, errors included, ends with the member `"note_data":"untrusted"`. Titles, snippets, tags, headings and frontmatter values inside that object come from note files. The three tools that return note text (`vault_search`, `vault_read_note`, `vault_links`) end their descriptions with a sentence that says so. The server instructions carry the full rule.
- Note text frame: wherever the server returns the text of a note (block 2 of `vault_read_note`, and the note resource) the text sits between two marker lines, `<<<note-text B>>>` and `<<<end note-text B>>>`, where `B` is 16 random hex characters drawn for that one call. `vault_read_note` reports `B` as `boundary` in block 1. A note cannot know the boundary in advance, so a fake end line or a fake JSON block inside a note stays visibly inside the frame. When the text was cut, the end line is `<<<end note-text B truncated>>>`. The frame and the `boundary` field count against `maxOutputChars` (120 characters are reserved for them).
- Errors: `isError: true` and one text block `{"error":{"code":"...","message":"...", ...details},"note_data":"untrusted"}`. Codes: `NOTE_NOT_FOUND`, `AMBIGUOUS_NOTE`, `HEADING_NOT_FOUND`, `INVALID_PATH`, `PATH_OUTSIDE_VAULT`, `IGNORED_PATH`, `FILE_TOO_LARGE`, `ALREADY_EXISTS`, `CONFLICT`, `FRONTMATTER_UNSUPPORTED`, `INVALID_CURSOR`, `INVALID_ARGUMENT`, `EMBEDDINGS_UNAVAILABLE`, `WRITE_DISABLED`, `VAULT_NOT_CONFIGURED`, `IO_ERROR`, `INTERNAL`. An unexpected exception becomes `INTERNAL` with a generic message. The real error goes to stderr. Messages tell the model what to do next: `NOTE_NOT_FOUND` carries up to five `suggestions` of the form `{id, title?}` and the message says to retry with one of them or to use `vault_search`. `AMBIGUOUS_NOTE` says to call again with one of the `candidates`. `HEADING_NOT_FOUND` says to use one of the `headings`.
- Suggestions come from `LinkResolver.suggest`: candidates are file names, aliases and titles, compared NFC, lower case and without `.md`. Order: exact match of another kind, the query is a prefix, the query is a substring, the query holds a whole name or all its words appear, then Damerau-Levenshtein distance of at most `max(2, floor(length / 4))`. Inside a group the name closest in length comes first, then the id. One pass over the notes.
- Note reference in output, called `Ref` below: `{ "id": "A/B.md" }`, plus `"title"` only when the title differs from the file name without extension.
- Timestamps are ISO 8601 UTC with second precision, for example `2031-03-02T10:00:00Z`.
- Optional fields are omitted when empty. No `null` placeholders.
- Annotations: read tools use `{ readOnlyHint: true, idempotentHint: true, openWorldHint: false }`. Write tools are listed in section 12.

### 11.2 Pagination and size cap

A cursor is base64url of the JSON `{ "v": 1, "t": tool, "q": argsHash, "o": offset, "g": generation }`. `argsHash` is the first 8 hex characters of sha256 over the canonical JSON of the arguments without `cursor` and `limit`. A cursor that does not decode, or whose `t` or `q` does not match the call, fails with `INVALID_CURSOR`. A cursor from an older generation is still honoured by offset, and the result carries `"index_changed": true`.

Size budget. Every handler builds its result in this order, so that the total always fits `maxOutputChars`:

1. Build the envelope: every field except the paginated `items` array (or, for `vault_read_note`, the text block).
2. Cut each non-paginated list in the envelope with `fitList` so the envelope stays under half of `maxOutputChars`. Lists are cut from the end. When anything was cut, the result carries `truncated: true`. This applies to `outlinks.unresolved`, `similar_tags`, `vault_find_path` `path` and `steps`, the top lists of `vault_overview`, and the `candidates`, `suggestions` and `headings` lists in errors.
3. Give `paginate` the budget `maxOutputChars - envelope size - 300` (300 covers `next_cursor` and JSON punctuation).

`paginate` adds items from `offset` until `limit` items are taken or the serialised size would pass the budget. It always returns at least one item when one exists. `next_cursor` is present exactly when more items remain. `total` is the full count before pagination.

Tools without a cursor (`vault_related_notes`, `vault_subgraph`, and `vault_links` with direction `both`) apply `fitList` to their main list with the same budget and set `truncated: true` when items were dropped. With `both`, the two sections share the budget evenly.

String caps inside items: `title` 200 characters, unresolved `target` 200, `snippet` 240, context lines 200, at most 20 `tags` per item, outline entries 80.

The handler wrapper checks the final text length as a last guard. A result over `maxOutputChars` at that point is a bug: the wrapper returns an `INTERNAL` error and logs the tool name and size.

### 11.3 Shared arguments

| Name | Schema | Meaning |
| --- | --- | --- |
| `note`, `from`, `to` | string, 1 to 512 chars | Note reference (section 7.2). |
| `limit` | integer, per-tool default and maximum | Page size. |
| `cursor` | string, up to 1024 chars, optional | `next_cursor` from the previous page. |
| `folder` | string, up to 512 chars, optional | Vault-relative folder. Matches that folder and its subfolders. |
| `direction` | `in`, `out`, `both`. Default `both` | Link direction. |
| `depth` | integer 1 to 3 | Number of hops. |

### 11.4 Graph tools

**vault_links**: backlinks and outgoing links of a note.
Input: `note`, `direction` (`in`, `out`, `both`. Default `both`), `context` (boolean, default true), `limit` (20 per direction, max 100), `cursor`.
Output: `{ note: Ref, backlinks?: { total, items: [{ id, title?, count, embed?: true, context?: [{ line, text }] }], truncated? }, outlinks?: { total, items: [{ id, title?, count, embed?: true, line }], unresolved?: [{ target, count }], truncated? }, next_cursor? }`.
Order of backlinks: `count` descending, then id. Order of outlinks: first `line` ascending, then id. `context` holds up to 2 linking lines per source, each trimmed to 200 characters. `unresolved` lists at most 50 targets and appears on the first page only. With `in` or `out` the result has one section and pages with a top-level `next_cursor`. With `both` each section holds its first `limit` items, a section with more carries `truncated: true`, there is no cursor, and a `cursor` argument fails with `INVALID_ARGUMENT` and advice to use direction `in` or `out`.

**vault_neighbors**: notes within `depth` hops.
Input: `note`, `depth` (default 2), `direction`, `limit` (25, max 200), `cursor`.
Output: `{ note: Ref, depth, direction, total, items: [{ id, title?, distance }], next_cursor? }`.
Order: `distance` ascending, then total degree descending, then id. The start note is not listed.

**vault_find_path**: shortest chain of links between two notes.
Input: `from`, `to`, `directed` (boolean, default false), `max_hops` (integer 1 to 20, default 10).
Output when found: `{ found: true, length, path: [Ref, ...], steps: ["->" | "<-" | "<->", ...] }`. `steps[i]` describes the link between `path[i]` and `path[i+1]`. `from` equal to `to` gives `length: 0` and one path entry.
Output when not found: `{ found: false, from: Ref, to: Ref, reason: "no_path" | "max_depth" }`. `max_depth` means the search stopped at the hop limit with nodes still unexplored.

**vault_graph_report**: structural reports.
Input: `kind` (`hubs`, `orphans`, `no_backlinks`, `no_outlinks`, `unresolved_links`), `rank_by` (`total`, `in`, `out`. Hubs only. Default `total`), `folder`, `limit` (20, max 200), `cursor`.
Output: `{ kind, total, items, next_cursor? }`. Hubs: `rank_by` and items `{ id, title?, in, out, total }`. The orphan kinds: items are Refs ordered by id. `unresolved_links`: `total_occurrences` and items `{ target, count, sources: [id, ...], more_sources?: n }`, ordered by `count` descending then target key, with at most 5 sorted `sources`. With `folder`, `unresolved_links` counts only the sources in that folder.

**vault_subgraph**: notes around a note and the links between them.
Input: `note`, `depth` (default 1), `direction`, `max_nodes` (integer 1 to 300, default 50).
Output: `{ root: id, depth, direction, nodes: [{ id, title?, d }], links: { "<source id>": ["<target id>", ...] }, total_nodes, truncated }`.
`nodes[0]` is the root. `d` is the BFS distance. `links` holds the edges between the returned nodes only, so every id in it is in `nodes`. Sources without an outgoing edge inside the set are left out. `total_nodes` is the BFS count before the cut. When the output would pass the size budget, drop nodes from the end until it fits and set `truncated: true`.

### 11.5 Search tools

**vault_search**: hybrid keyword and semantic search.
Input: `query` (string, 1 to 500 chars), `limit` (10, max 50), `cursor`, `folder`, `tags` (array of up to 10 strings, optional), `mode` (`auto`, `keyword`, `semantic`. Default `auto`).
Output: `{ query, mode, semantic: SemanticStatus, total, items: [{ id, title?, score, matched: ["keyword" | "semantic", ...], snippet, heading?, tags? }], next_cursor?, notice? }`.
`total` is the size of the fused candidate pool (at most 200), not a count of all matching notes. `mode` reports `keyword`, `semantic` or `hybrid`.

**vault_related_notes**: notes related to a note by meaning and by link structure.
Input: `note`, `limit` (10, max 50), `folder`, `exclude_linked` (boolean, default false).
Output: `{ note: Ref, method, semantic: SemanticStatus, items: [{ id, title?, score, cosine?, adamic_adar?, shared?: [id, ...], linked?: "out" | "in" | "both" }], notice? }`. No cursor.

### 11.6 Note tools

**vault_read_note**: read a note or one section.
Input: `note`, `heading` (string, up to 300 chars, optional, leading `#` characters allowed), `max_chars` (integer 500 to 200000, default 20000), `cursor`, `include_frontmatter` (boolean, default true).
Output block 1 (JSON): `{ id, title?, tags?, frontmatter?, outline?: ["## Heading", ...], section?: "Heading", modified, total_chars, offset, returned_chars, next_cursor?, boundary }`.
Output block 2: the Markdown text inside the note text frame (11.1). `returned_chars` counts the text without the frame.
Rules: the text is the body without the frontmatter block, or the section when `heading` is given. A heading matches by trimmed, case-insensitive text. The first match wins. No match fails with `HEADING_NOT_FOUND` and `headings` (up to 30). `frontmatter` and `outline` (up to 30 entries) appear on the first page only. A serialised `frontmatter` over 3000 characters is replaced by `frontmatter_truncated: true`. The meta block is built first. The text budget is then `min(max_chars, maxOutputChars - meta size - 300 - 120)`, so `max_chars` is an upper limit and a page can be shorter than asked. When that leaves less than 1000 characters, drop `outline`, then `frontmatter` (setting `frontmatter_truncated: true`), and recompute. Text is cut at the last line break before the budget when one exists. `offset` and `total_chars` count characters of the body or section text.

**vault_list_notes**: list notes with filters.
Input: `folder`, `recursive` (boolean, default true), `tag` (with or without `#`, nested tags included), `name_contains` (string, up to 200 chars), `property`, `property_op` (`eq`, `ne`, `contains`, `exists`, `missing`, `gt`, `gte`, `lt`, `lte`. Default `eq` with a value, `exists` without), `property_value` (string, up to 1000 chars), `modified_after`, `modified_before` (ISO 8601 date or date-time strings; a date without a time means that whole day in the server's time zone, so `modified_before` then includes the day, and a calendar date that does not exist, such as `2031-02-30`, is rejected), `sort` (`path`, `name`, `modified`, `size`. Default `path`), `order` (`asc`, `desc`. Default `asc` for `path` and `name`, `desc` otherwise), `limit` (25, max 200), `cursor`.
Output: `{ total, tag?, property?, property_op?, property_value?, items: [{ id, title?, modified, size, tags?, value? }], similar_tags?, next_cursor? }`. Ties break by id. All filters combine with AND. An unparseable date fails with `INVALID_ARGUMENT`. `name_contains` tests the name key and the title key. `similar_tags` (up to 10 tags containing the given text) appears only when a `tag` filter matched nothing. `value` is the compact form of the property value.
Property matching: keys case-insensitive, dot paths for nested keys. Strings compare case-insensitively after trimming. A number or boolean equals its string form. For a list value, `eq` and `contains` match when any element matches, `ne` when none does. `contains` is a substring test. Ordering operators compare numerically when both sides are numbers, otherwise as strings (ISO dates then order correctly). `property_op` or `property_value` without `property` fails with `INVALID_ARGUMENT`, and so does an operator other than `exists` and `missing` without a value.

**vault_overview**: counts and health of the vault and the index.
Input: none.
Output:

```json
{
  "vault": { "name": "<root folder name>", "notes": 0, "folders": 0, "bytes": 0, "words": 0, "source": "argument", "other_vaults": 0 },
  "folders": [{ "folder": "Projects", "notes": 0 }],
  "links": { "edges": 0, "occurrences": 0, "unresolved_targets": 0, "unresolved_occurrences": 0, "ambiguous": 0, "isolated_notes": 0 },
  "tags": { "unique": 0, "top": [{ "tag": "x", "count": 0 }] },
  "frontmatter_keys": [{ "key": "x", "count": 0 }],
  "index": { "generation": 0, "indexed_at": "...", "build_ms": 0, "from_cache": 0, "watching": true,
             "skipped": { "ignored": 0, "symlinks": 0, "too_large": 0, "unreadable": 0, "over_limit": 0, "links_over_limit": 0 } },
  "semantic": { "status": "ready", "model": "...", "coverage": 1, "chunks": 0, "embedded": 0 },
  "writes_enabled": false,
  "version": "0.2.0"
}
```

`vault.source` is how the vault was chosen (4.1). `vault.other_vaults` is the number of other vaults in Obsidian's registry and is present only when the source is `cwd` or `obsidian` and the number is above zero. `folders` lists up to 20 top-level folders, most notes first, with the vault root as `"/"`, and notes below a subfolder count under their top-level folder. `tags.top` and `frontmatter_keys` list the 20 most frequent, count descending then name. The vault's absolute path is not reported.

### 11.7 Resources and prompts

Resources:

- `vault://overview`: fixed and listable, MIME type `application/json`, title "Vault overview", the same payload as `vault_overview` plus `note_data`.
- `vault://note/{+path}`: a resource template, MIME type `text/markdown`. `resources/list` does not list one entry per note: a client has to build the URI from a note id. It returns the raw file text of the note with that id, through the same safe read path, inside the note text frame (11.1). The whole result keeps to `maxOutputChars`, and a cut is reported in the end line of the frame. The `path` argument completes with up to 20 note ids that start with the typed text.

Prompts: five, registered in `src/prompts.js`. Each returns one user message built from fixed text and the arguments the user typed, and contains no vault data: `vault_tour`, `connect_notes` (`from`, `to`), `summarize_topic` (`topic`), `recent_activity` (optional `since`) and `find_gaps`. `from` and `to` complete with note names.

## 12. Write tools

Registered only when `--allow-write` is set. Without the flag they do not appear in `tools/list`. The functions in `writer.js` also check `config.allowWrite` and throw `WRITE_DISABLED`.

Shared rules:

- The server never deletes or renames a note. The only files it removes are its own temp files.
- Temp files live in the target's directory and are named `.<basename>.vgm-<pid>-<random hex>.tmp`. The leading dot keeps them out of the index and the watcher.
- Target of an edit: `vault_append_to_note` and `vault_update_frontmatter` resolve `path` in strict mode (7.2). Only a path or a unique file name is accepted.
- Replace: read the file, compute the new text, write the temp file with the original file mode, `fsync`, then check that the target is still the same regular file (device and inode) whose `mtimeMs`, `size` and bytes match what was read, then `rename`. A mismatch retries once from the read, then fails with `CONFLICT`. The byte comparison catches an edit that keeps the size and lands within one timestamp tick.
- A replace is refused with `IO_ERROR` when the file has no owner write permission (a note the user marked read-only stays untouched) and when its bytes are not valid UTF-8 (rewriting it would turn each bad byte into U+FFFD). A leading BOM is kept.
- Folder identity: the device and inode of the target's folder are recorded when the path is resolved. They are checked again before the temp file is created, before any data is written to it, and before the rename or link. A mismatch is `CONFLICT`. See the limit on this in section 13.
- A replace is a new file under the old name. The file mode is kept. On macOS the creation time is carried over as well (the temp file's modification time is set to the old creation time and then to now, which is how that system lets a process lower a creation time). Extended attributes, ACLs and Finder tags are not copied, and a hard link to the old file keeps the old content. On other systems the creation time becomes the time of the edit.
- Create: write and `fsync` the temp file, then `fs.link(temp, target)`, which fails atomically when the target exists (`ALREADY_EXISTS`), then remove the temp file. When `link` fails with `EPERM`, `ENOTSUP`, `ENOSYS` or `EXDEV`, fall back to `fs.open(target, 'wx')` and write directly.
- The result must not be larger than `maxFileSize` (`FILE_TOO_LARGE`).
- Text is written as UTF-8. Existing line endings are kept: when the file uses CRLF, inserted text uses CRLF.
- After a successful write, `await index.refresh([id])`.

**vault_create_note**: create a new note. Fails if it exists.
Input: `path` (string, 1 to 512 chars; `.md` is appended when missing), `content` (string, up to 1000000 chars), `frontmatter` (optional map of key to string, number, boolean, null, or a list of strings, numbers and booleans).
Output: `{ id, created: true, bytes }`.
Annotations: `{ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }`.
When `frontmatter` is given, the file starts with a generated block (same serialisation as `vault_update_frontmatter`) followed by `content`. Passing `frontmatter` together with a `content` that already starts with a `---` line fails with `INVALID_ARGUMENT`.
Path rules (`resolveForCreate`): relative only; no empty, `.` or `..` segment; no segment starting with `.`; none of the characters `< > : " | ? * # ^ [ ]`, backslash or control characters in any segment; each segment at most 255 UTF-8 bytes; not matched by an ignore rule; no existing note with the same key (case-insensitive collision is `ALREADY_EXISTS`). Missing parent folders are created one level at a time. Before that, the nearest existing ancestor is passed through `realpath` and must be inside the vault. After each `mkdir`, `realpath` of the new folder must equal its expected path, and a folder made in the same call is removed again when that check fails. Folder names that already exist are used with the spelling they have on disk.

**vault_append_to_note**: append text to the end of a note or of one section.
Input: `path`, `content` (string, 1 to 1000000 chars), `heading` (optional).
Output: `{ id, appended: true, bytes, section?: "Heading" }`.
Annotations: same as `vault_create_note`.
Rules: without `heading`, the new file is the old text, one line ending if the old text does not end with one, then `content`, then one line ending if `content` does not end with one. With `heading`, the insert point is the end of that section after removing the section's trailing blank lines; the inserted text is a line ending, `content`, and a line ending; the removed blank lines are put back after it. A missing heading fails with `HEADING_NOT_FOUND`. It is not created.

**vault_update_frontmatter**: set or remove top-level frontmatter keys.
Input: `path`, `set` (optional map, same value types as `vault_create_note.frontmatter`), `remove` (optional array of keys). At least one of the two must be non-empty, and a key may not be in both (`INVALID_ARGUMENT`).
Output: `{ id, updated: true, set: [keys], removed: [keys], frontmatter }`.
Annotations: `{ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }`.
Rules (`editFrontmatter`), all on raw lines so that untouched keys keep their bytes:

1. No frontmatter block: create one at the top of the file with the `set` keys.
2. Locate the line span of each top-level key: the key line plus the following lines that are indented, or that are blank or comment lines followed by an indented line, or that start with `- ` at column 0 when the key line has no inline value.
3. `set` on an existing key replaces its span. A new key is appended before the closing `---`. `remove` deletes the span. Removing a missing key is not an error.
4. Serialisation: strings are written plain when they are safe (no leading or trailing space, no `: `, ` #`, leading indicator character, and not readable as null, boolean or number), otherwise double quoted. "Readable as a number" is judged by what other YAML readers do, not only by this parser: `02134`, `0x1F`, `0o17`, `.inf`, `.NaN`, `1_000`, `1:30`, `=` and `<<` are quoted too, so a postcode keeps its leading zero when Obsidian or another tool reads the file. Lists are written as block sequences, one `  - item` per line. `null` is written as an empty value.
5. Top-level blank lines and comment lines that belong to no span are allowed. They are kept in place and never moved.
6. Refuse with `FRONTMATTER_UNSUPPORTED` when the block has `editable: false`, when a top-level line is neither a key line, a span line, a blank line nor a comment line, or when a targeted key occurs twice. Refuse with `INVALID_ARGUMENT` when a key in `set` or `remove` differs from an existing key only in letter case (`tags` against `Tags`). Obsidian reads property names without regard to case, so a second spelling would shadow the first. The message names the spelling to use. A `__proto__` key in `set` or in `vault_create_note.frontmatter` is rejected by the input schema instead of being dropped.
7. Verify before writing: parse the edited text and require that each `set` key now has the requested value, each removed key is gone, and every other key has a value deeply equal to its old value. A failed check is an `INTERNAL` error and nothing is written.

## 13. Security model

Threats considered: a model that sends hostile or mistaken arguments, a vault that contains hostile files (symlinks, huge or malformed files, injected instructions), and accidental data exposure through the network, the cache or logs.

| Control | Rule |
| --- | --- |
| Confinement | The vault root is resolved with `realpath` once. Every file access goes through `resolveInVault` or `resolveForCreate`: normalise, reject `..`, require a `.md` extension, join under the root, `realpath`, require the result to be the root or below it (`root + path.sep` prefix), require a regular file. A failure is `PATH_OUTSIDE_VAULT` or `INVALID_PATH`. |
| Folder swaps | Node has no `openat`, so a path is checked first and opened afterwards. A local process that can already write in the vault could swap a folder for a symlink between the two. The server narrows that gap instead of claiming to close it. A read compares the device and inode of the opened file with a fresh `realpath` of the path and refuses on a mismatch, which removes the read leak in practice. A write checks the identity of the target folder three times (section 12) and writes no data before the second check. What can remain after a perfectly timed swap is an empty folder or an empty temp file outside the vault, never note content. The attacker in this case can already write to the vault directly. |
| Read surface | Reads are limited to indexed notes: `readText` and the note resource refuse any id that is not in `index.notes`. |
| Symlinks | The scanner never follows symlinks, so linked content is not indexed. Explicit reads resolve through `realpath` and reject anything that lands outside the vault. Write targets must not be symlinks (`lstat`). Reads open with `O_NOFOLLOW` where the platform has it. |
| Hidden and ignored paths | Dot segments and ignore globs apply to the scanner, the watcher, reads and writes alike (`IGNORED_PATH`). `.obsidian` settings are never read. |
| Size limits | `maxFileSize` for reads and writes, enforced while reading (a file that grows after `stat` is cut off at the limit, not loaded whole). `maxNotes` for the index. Per note: 5000 links, 200 aliases, 500 tags. 1000000 link occurrences in total. Directory depth 64, line length 20000 for extraction, `maxOutputChars` for every tool result and for the note resource, bounded `limit`, `depth`, `max_nodes` and string lengths in every schema. Embedding responses are capped in size. |
| Regex safety | No user-supplied regular expressions. Globs compile to linear patterns. Parser patterns avoid nested quantifiers. |
| Writes | Off by default, flag only. No delete, no rename, no overwrite of whole files by `vault_create_note`. Atomic replace with a conflict check. `vault_update_frontmatter` refuses what it cannot edit without loss. An edit names its target by path or unique file name, never by alias or title, so text in one note cannot redirect a write to another. Read-only files and files that are not valid UTF-8 are not rewritten. |
| Network | The only outbound requests go to the configured embedding URL. Loopback only unless `--allow-remote-embeddings`. `redirect: 'error'`. `--no-embeddings` removes all network use. No telemetry, no update checks. Requests to a loopback address use a direct `node:http` client with its own agent, so `HTTP_PROXY` and `NODE_USE_ENV_PROXY` cannot route note text through a proxy. A remote endpoint over plain `http` logs a warning. The loopback endpoint is not authenticated: any local process that listens on that port receives note text, which is the trust the user already places in a local Ollama. |
| Cache | Outside the vault. Directory mode `0700`, files `0600`. It holds derived note data (terms, headings, link targets, frontmatter, vectors), so it is as sensitive as the vault. The README says so and says how to delete it. A cache file is loaded only when it is a regular file owned by the current user with no write permission for group or others (POSIX), and its records are validated field by field. Anything else is ignored and rebuilt. |
| Logs and errors | stderr only. No note text. Note ids appear at `debug` level only. Log lines for failures carry the error class and system error code, not the raw message. Error messages use vault-relative ids, never absolute paths. A message may quote text that the caller sent in an argument (a note reference, a heading, a tag, a path for a new note), cut to a bounded length. That is the caller's own text. The server never adds a path of its own. |
| Prompt injection | Note text is untrusted data. The server cannot neutralise it. It marks it: every result ends with `"note_data":"untrusted"`, note text is framed by per-call boundary lines (11.1), and the server instructions and the README state that tool output must be treated as data. The three tools that return note text end their descriptions with the same rule. The instructions carry only the vault folder name from the vault, so a hostile tag or title cannot reach the model through that channel. These are signals to the model, not a guarantee. |
| Vault choice | An explicit path that does not exist exits 2 and never falls through to detection. `--allow-write` needs an explicit path, so write access never lands on a folder nobody named. A detected vault is read-only. The working directory counts only when it directly holds `.obsidian`. |
| HTTP endpoint | `vault-graph-mcp/embed` serves the read tools over stateless streamable HTTP for the Obsidian plugin. Nine checks run in a fixed order: closed (503), Host (403), Origin (403), path `/mcp` (404), method POST (405), bearer token (401, compared as SHA-256 digests with `timingSafeEqual`), content type (415), body size at most 1 MiB and read within 10 seconds (413, 408), and JSON (400). Every refusal carries `Cache-Control: no-store`. No response carries CORS headers. Write tools are never registered there. |
| Dependencies | Two runtime dependencies. No install scripts. No dynamic code evaluation. |

## 14. Cache format

Location: `<base>/<vaultHash>/`, where `vaultHash` is the first 16 hex characters of sha256 over the real vault path. Default `<base>`: `$XDG_CACHE_HOME/vault-graph-mcp` when set, else `%LOCALAPPDATA%\vault-graph-mcp\Cache` on Windows, else `~/.cache/vault-graph-mcp`. A cache directory inside the vault is a configuration error.

All files are written with `atomicWrite` (temp file in the same directory, `fsync`, `rename`). A missing, unreadable or mismatching cache is ignored without an error. A cache problem never stops the server.

`index.json`:

```json
{
  "schema": 2,
  "configHash": "<sha256 hex, 16 chars, over: schema, TOKENIZER_VERSION, chunking constants, maxFileSize, sorted ignore globs>",
  "savedAt": 1900000000000,
  "notes": [ { "...": "NoteRecord fields except links[].to, links[].status, links[].ambiguous" } ]
}
```

Resolved link fields are recomputed on load. The cache is reused only when `schema` and `configHash` match and the file passes the ownership check in section 13. Saves are debounced 5 seconds after a change and forced on close.

`embeddings/<slug>.json` and `embeddings/<slug>.f32`, where `slug` is the model name with characters outside `[A-Za-z0-9._-]` replaced by `_`, then `-`, then the first 8 hex characters of sha256 over model name and document prefix:

```json
{ "schema": 1, "model": "nomic-embed-text", "docPrefix": "search_document: ", "dim": 768, "count": 2, "hashes": ["<24 hex>", "<24 hex>"] }
```

The `.f32` file is `count * dim` little-endian float32 values. Row `i` belongs to `hashes[i]`. The pair is discarded when the byte length does not equal `count * dim * 4`.

## 15. Performance targets

Measured on a synthetic vault of 5000 notes averaging 2 KB with about 8 links each, on a recent laptop.

| Operation | Target |
| --- | --- |
| Cold build, no cache, no embeddings | under 5 s |
| Warm start with a valid cache | under 1.5 s |
| Refresh of one changed file, excluding debounce | under 100 ms |
| Sweep with no changes | under 150 ms |
| Any graph tool | under 30 ms |
| BM25 search | under 50 ms, plus up to 200 ms once after an index change |
| Hybrid search | BM25 time plus query embedding plus under 60 ms |
| Resident memory, fully embedded | under 500 MB |

## 16. Module interfaces

Every export listed here must exist with this signature. Modules may have extra private helpers. JSDoc types are required on exported functions.

Modules added in 0.2.0:

```js
// ---- src/version.js
export const VERSION;                           // equals package.json version, checked by a test

// ---- src/detect.js
export const TRIED;                             // ['argument', 'VAULT_GRAPH_VAULT', 'VAULT_PATH', 'cwd', 'obsidian.json']
export function cleanValue(value)               // -> string | undefined. Empty, blank and "${...}" values are undefined
export function registryFiles(platform, env, home)   // -> string[] candidate obsidian.json paths
export async function readRegistry(files, log)       // -> entries [{ path, name, open, ts }]
export function selectVault(entries)                 // -> entry | null (4.1 selection rules)
export async function checkExplicitVault(vault, from) // throws a usage error that names the source
export async function resolveVault(options, env, cwd, platform, home, log) // -> { path, source, otherVaults } | null

// ---- src/instructions.js
export function sanitizeVaultName(name)         // -> string. No control characters, no double quotes, at most 60 characters
export function buildInstructions({ vaultName, allowWrite, unconfigured })  // -> string, fixed text (11.1)

// ---- src/prompts.js
export function registerPrompts(server, ctx)    // the five prompts
export function noteNameCompleter(ctx)          // -> (value) => up to 20 note names

// ---- src/snippets.js
export const CLIENT_IDS;                        // ['claude-code', 'claude-desktop', 'cursor', 'vscode', 'codex', 'generic']
export function stdioSnippet(client, { vaultPath, name })   // -> { client, label, language, target, text }
export function httpSnippet(client, { url, token, name })   // -> the same shape, or null for a client with no HTTP form
export function vscodeFileSnippet(options), codexFileSnippet(options)

// ---- src/http/endpoint.js
export const MAX_BODY_BYTES, BODY_TIMEOUT_MS;
export function createEndpoint(config, { allowedHosts, allowedOrigins, token, log }) // -> { handle(req, res), status(), ready, close() }

// ---- src/embed.js  (package export "vault-graph-mcp/embed")
export { VERSION, stdioSnippet, httpSnippet };
export const DEFAULT_PORT;                      // 27823
export async function createVaultEndpoint(options)  // validates options, builds the config, returns { handle, status, ready, close }

// ---- src/vault/resolver.js (additions)
LinkResolver.suggest(ref, max = 5)              // -> string[] ids, ordered as in 11.1
export function editDistance(a, b, limit)       // Damerau-Levenshtein, cut off above `limit`

// ---- src/tools/index.js
export const TOOL_ORDER;                        // the 13 tool names in listing order; the first 10 are the read tools
```

```js
// ---- src/errors.js
export const ERROR_CODES;                       // frozen string[] of the codes in 11.1
export class VaultError extends Error {
  constructor(code, message, details = {})      // .code: string, .details: object (JSON-safe, no absolute paths)
}

// ---- src/log.js
export function createLogger(level = 'info', stream = process.stderr)
// -> { error(msg, extra?), warn(msg, extra?), info(msg, extra?), debug(msg, extra?) }
// Line format: "[vault-graph-mcp] <level> <msg> <extra as JSON>"

// ---- src/config.js
/** @typedef {Object} Config
 *  @property {string} vaultRoot            real absolute path
 *  @property {string} vaultName            basename of vaultRoot
 *  @property {boolean} allowWrite
 *  @property {string[]} ignore
 *  @property {number} maxFileSize
 *  @property {number} maxNotes
 *  @property {number} maxOutputChars
 *  @property {string|null} cacheDir        <base>/<vaultHash>, or null with --no-cache
 *  @property {boolean} watch
 *  @property {{ enabled: boolean, url: string, model: string, allowRemote: boolean,
 *               docPrefix: string, queryPrefix: string, batchSize: number,
 *               batchTimeoutMs: number, queryTimeoutMs: number }} embeddings
 *  @property {'error'|'warn'|'info'|'debug'} logLevel
 *  @property {boolean} check
 */
export const DEFAULTS;
export const HELP_TEXT;
export function parseCli(argv, env)             // pure. -> { help, version, options }. Throws VaultError INVALID_ARGUMENT
export async function loadConfig(argv, env, where) // -> Promise<Config>. Validates, resolves the vault (4.1), realpaths it. `where` = { cwd, platform, home } for tests. Throws INVALID_ARGUMENT. Returns a config with `unconfigured` set when nothing resolves and no flag needs a vault.
export async function buildConfig(options, env)  // -> Promise<Config>. The part of loadConfig that turns plain options into a Config. Used by src/embed.js.
export function checkEmbeddingsUrl(url, allowRemote)   // -> URL. Throws INVALID_ARGUMENT
export function vaultHash(vaultRoot)            // -> 16 hex chars
export function defaultCacheBase(env, platform = process.platform, home = os.homedir())   // -> string

// ---- src/util/glob.js
export function globToRegExp(glob)              // -> RegExp, case-insensitive, anchored
export function createIgnore(globs)             // -> (rel: string, isDir: boolean) => boolean. Includes the built-in rules of 8.1

// ---- src/util/cursor.js
export function argsHash(args)                  // -> 8 hex chars. Ignores `cursor` and `limit`. Key order independent
export function encodeCursor({ t, q, o, g })    // -> string
export function decodeCursor(cursor, { t, q })  // -> { o: number, g: number|null }. undefined cursor -> { o: 0, g: null }. Throws INVALID_CURSOR
export function paginate(items, { offset, limit, budget, measure })
// -> { page: T[], nextOffset: number|null }. measure defaults to item => JSON.stringify(item).length + 1
export function fitList(items, budget, measure)  // -> { list: T[], truncated: boolean }. Keeps the longest prefix that fits

// ---- src/util/fsx.js
export function sha256Hex(data, length = 64)    // data: string | Uint8Array
export async function mapLimit(items, limit, fn)   // -> Promise<R[]>, input order kept
export async function readCapped(handle, max, sizeHint = 0)   // -> Promise<Buffer> of at most max + 1 bytes, however much the file grows
export async function atomicWrite(absPath, data, { mode, exclusive = false, beforeCommit, parent, birthtime } = {})
// exclusive: create-only (section 12). beforeCommit: async () => void, runs after the temp file is written and synced and
// before rename or link; when it throws, the temp file is removed and the error is rethrown (used for the conflict check).
// parent: { dev, ino } of the target folder, checked before the temp file is made, before data is written and before the commit.
// birthtime: creation time to carry over (macOS only).
// Throws VaultError ALREADY_EXISTS, CONFLICT or IO_ERROR

// ---- src/vault/paths.js
export function toPosix(p)
export function noteKey(s)
export function normalizeRel(input)             // -> vault-relative POSIX path. Throws INVALID_PATH
export function isInside(rootReal, absReal)     // -> boolean
export async function resolveInVault(config, rel, ignore)        // -> Promise<string> real absolute path of an existing regular .md file
export async function resolveForCreate(config, rel, ignore)      // -> Promise<{ rel: string, abs: string, parent: { dev, ino } }>. Creates parent folders
export async function assertSameFile(abs, opened, id)            // opened: stat of an open handle. Throws PATH_OUTSIDE_VAULT when the path now names another file

// ---- src/vault/frontmatter.js
/** @typedef {{ data: Record<string, unknown>, present: boolean, bodyOffset: number, bodyLine: number,
 *              warnings: string[], editable: boolean }} FrontmatterResult */
export function parseFrontmatter(text)          // -> FrontmatterResult. Never throws. bodyLine is the 1-based line of the first body line
export function editFrontmatter(text, { set = {}, remove = [] })   // -> new full file text. Throws FRONTMATTER_UNSUPPORTED, INTERNAL

// ---- src/vault/parser.js
/** @typedef {Omit<NoteRecord, 'links'|'chunks'|'size'|'mtimeMs'|'hash'|'doc'> & {
 *    links: RawLink[], bodyOffset: number,
 *    fields: { name: string, headings: string, tags: string, body: string } }} ParsedNote */
export function maskNonProse(text)              // -> same-length string (6.2)
export function normalizeTag(raw)               // -> string | null
export function parseNote(text, id, options)    // -> ParsedNote (with linksDropped). Never throws. options.maxLinks: per-note link limit
export function findSection(text, heading)      // -> { start, end, heading: Heading } | null. Offsets into text

// ---- src/vault/scanner.js
/** @typedef {{ id: string, size: number, mtimeMs: number }} FileEntry */
export async function scanVault(config, ignore, subdir = '')
// -> Promise<{ files: FileEntry[], attachments: Set<string>,
//              skipped: { ignored: number, symlinks: number, tooLarge: number, overLimit: number } }>

// ---- src/vault/resolver.js
export class LinkResolver {
  constructor(notes, attachments)               // notes: Iterable<{ id, name, folder, aliases, title }>, attachments: Set<string>
  resolveLink(link, sourceId)                   // -> { to: string|null, status, ambiguous: boolean }
  resolveRef(ref, { strict = false } = {})      // -> id. strict: path or unique file name only (7.2). Throws NOTE_NOT_FOUND, AMBIGUOUS_NOTE, INVALID_PATH
  suggest(ref, max = 5)                         // -> string[]
}

// ---- src/vault/cache.js
export function indexConfigHash(config)         // -> 16 hex chars
export async function loadIndexCache(config)    // -> Promise<Map<string, NoteRecord> | null>. Never throws
export async function saveIndexCache(config, notes)   // notes: Iterable<NoteRecord>. Never throws, logs on failure

// ---- src/vault/watcher.js
export function startWatcher(config, ignore, onPaths, { debounceMs = 300, maxWaitMs = 2000, onError } = {})
// onPaths(rels: string[]). -> { active: boolean, close(): void }. Never throws; active is false when fs.watch failed

// ---- src/vault/index.js
/** @typedef {{ generation: number, added: string[], modified: string[], removed: string[] }} ChangeSet */
export class VaultIndex extends EventEmitter {  // emits 'change' with a ChangeSet
  constructor(config, log)
  ready;                                        // Promise<void>, resolves after the first build
  generation;                                   // number, starts at 0, first build sets 1
  notes;                                        // Map<string, NoteRecord>
  graph;                                        // Graph
  resolver;                                     // LinkResolver
  bm25;                                         // Bm25Index
  unresolved;                                   // Map<string, { target: string, count: number, sources: Map<string, number> }>
  ignore;                                       // (rel, isDir) => boolean
  watching;                                     // boolean
  start()                                       // -> Promise<void>. Build, then start the watcher. Idempotent. Resolves `ready`
  refresh(rels)                                 // -> Promise<ChangeSet>
  sweep()                                       // -> Promise<ChangeSet>
  ensureFresh()                                 // -> Promise<void>
  get(ref, options)                             // -> NoteRecord. options as for resolveRef. Throws like resolveRef
  readText(id)                                  // -> Promise<string>. Only ids in `notes`. Safe read, BOM stripped. Throws NOTE_NOT_FOUND, FILE_TOO_LARGE, PATH_OUTSIDE_VAULT
  stats()                                       // -> the "vault", "links", "tags", "frontmatter_keys", "index" parts of vault_overview
  close()                                       // -> Promise<void>. Stops the watcher, flushes the cache
}

// ---- src/vault/writer.js   (ctx: Ctx; all throw WRITE_DISABLED when !ctx.config.allowWrite)
export async function createNote(ctx, { path, content, frontmatter })   // -> { id, bytes }
export async function appendToNote(ctx, { id, content, heading })       // -> { id, bytes, section: string|null }
export async function updateFrontmatter(ctx, { id, set, remove })       // -> { id, bytes, frontmatter }

// ---- src/graph/graph.js
/** @typedef {{ count: number, embed: boolean, line: number }} Edge */
export class Graph {
  static build(notes)                           // notes: Iterable<NoteRecord> -> Graph
  nodeCount; edgeCount;
  has(id)                                       // -> boolean
  ids()                                         // -> string[] sorted
  outEdges(id)                                  // -> Map<string, Edge>   (empty map for unknown ids)
  inEdges(id)                                   // -> Map<string, Edge>
  neighbors(id, direction = 'both')             // -> string[] unique, sorted
  degree(id)                                    // -> { in, out, total }
}

// ---- src/graph/algorithms.js
export function bfs(graph, start, { depth = 1, direction = 'both' } = {})
// -> Array<{ id, distance, parent: string|null }> in BFS order, start first
export function shortestPath(graph, from, to, { directed = false, maxDepth = 10 } = {})
// -> { path: string[] } | { path: null, reason: 'no_path'|'max_depth' }
export function inducedEdges(graph, ids)        // -> Array<[number, number]> sorted
export function hubs(graph, { by = 'total', limit = 20, filter } = {})   // -> Array<{ id, in, out, total }>
export function orphans(graph, mode = 'isolated', filter)                // -> string[] sorted
export function adamicAdar(graph, id)
// -> Map<string, { aa: number, score: number, shared: string[], linked: 'out'|'in'|'both'|null }>

// ---- src/search/tokenize.js
export const TOKENIZER_VERSION;                 // 2
export function tokenize(text)                  // -> string[]

// ---- src/search/bm25.js
export const FIELD_WEIGHTS;                     // { name: 3, headings: 2, tags: 2, body: 1 }
export function buildDoc(fields)                // fields: { name, headings, tags, body } -> { tf: Record<string, number>, len: number }
export class Bm25Index {
  constructor({ k1 = 1.2, b = 0.75 } = {})
  size;                                         // number of documents
  add(id, doc)                                  // replaces a document with the same id
  remove(id)                                    // -> boolean
  df(term)                                      // -> number
  search(tokens, { limit = 100, filter, requireAll } = {})
  // tokens: string[]; filter: (id) => boolean; requireAll: string[] of terms every hit must contain
  // -> Array<{ id, score }>
}

// ---- src/search/chunk.js
export const CHUNK;                             // { target: 1200, max: 1800, minHeadingSplit: 300, minChars: 20, maxPerNote: 12 }
export function chunkNote(text, parsed)         // parsed: ParsedNote -> Chunk[]
export function chunkText(text, note, chunk)    // note: { title, aliases, tags } -> the embedded text (10.3)

// ---- src/search/embeddings.js
/** @typedef {{ status: 'ready'|'indexing'|'unavailable'|'disabled'|'not_checked', model?: string, coverage?: number, reason?: string }} SemanticStatus */
export class EmbeddingStore {
  constructor(config, log, { fetch = globalThis.fetch } = {})
  load()                                        // -> Promise<void>. Reads the cache. Never throws
  attach(index)                                 // starts background sync now and on every 'change'. Returns immediately
  idle()                                        // -> Promise<void>. Resolves when the queue is empty or the backend is unavailable
  status()                                      // -> SemanticStatus
  counts()                                      // -> { chunks: number, embedded: number }
  embedQuery(text)                              // -> Promise<Float32Array|null>. Never throws
  search(vector, { limit = 100, filter } = {})  // -> Array<{ id, score, chunk: number }> best chunk per note
  similar(id, { limit = 50, filter } = {})      // -> Array<{ id, score }>. Empty when the note has no vector
  close()                                       // -> Promise<void>. Stops sync, saves the cache
}

// ---- src/search/hybrid.js
export function parseQuery(query)               // -> { tokens: string[], phrases: string[] }
export function rrf(lists, k = 60)              // lists: string[][] (ids, best first) -> Array<{ id, score, ranks: (number|null)[] }> normalised, sorted
export function makeSnippet(text, terms, { max = 240, start = 0 } = {})   // -> { text: string, line: number }
// Best window for `terms` at or after offset `start`. With no terms: the first `max` characters from `start`
export async function hybridSearch(ctx, { query, mode = 'auto', filter })
// -> Promise<{ mode: 'hybrid'|'bm25'|'semantic', semantic: SemanticStatus, terms: string[],
//              hits: Array<{ id, score, matched: string[], chunk: number|null }> }>. Throws EMBEDDINGS_UNAVAILABLE
export async function relatedNotes(ctx, id, { filter, excludeLinked = false })
// -> Promise<{ method: 'graph+semantic'|'graph', semantic: SemanticStatus,
//              hits: Array<{ id, score, cosine?: number, adamic_adar?: number, shared: string[], linked: string|null }> }>

// ---- src/tools/respond.js
export function ok(result)                      // -> { content: [{ type: 'text', text }] }, text = minified JSON closed by the note_data marker (11.1)
export function frameText(text, { truncated })  // -> { boundary, framed }
export function okWithText(meta, text)          // -> two text blocks (vault_read_note): meta with `boundary`, then the framed text
export function fail(err)                       // -> { isError: true, content: [...] }. Maps non-VaultError to INTERNAL
export function ref(note)                       // -> { id } or { id, title }
export function handler(ctx, name, fn)
// -> async (args) => result. Awaits ctx.index.ready and ensureFresh(), calls fn(args), catches errors, enforces maxOutputChars
export const shape;                             // zod fragments: note, limit(def, max), cursor, folder, direction, depth
export const READ_ONLY;                         // annotations for read tools

// ---- src/tools/graph.js | search.js | notes.js | write.js
export function registerGraphTools(server, ctx)
export function registerSearchTools(server, ctx)
export function registerNoteTools(server, ctx)  // also registers the note resource
export function registerWriteTools(server, ctx)

// ---- src/tools/index.js
export function registerTools(server, ctx)      // write tools only when ctx.config.allowWrite

// ---- src/server.js
/** @typedef {{ config: Config, log: Logger, index: VaultIndex, embeddings: EmbeddingStore, version: string }} Ctx */
export function createContext(config, { fetch } = {})   // -> Ctx. Constructs only. Does not start anything
export async function startContext(ctx)
// Calls ctx.index.start() without awaiting the build, awaits ctx.embeddings.load(), and attaches the embedding store
// once ctx.index.ready resolves. Resolves as soon as this is scheduled. Callers that need the index await ctx.index.ready
export function createServer(ctx)               // -> McpServer with instructions and all tools registered
export async function closeContext(ctx)         // embeddings.close(), index.close()

// ---- src/index.js
export async function main(argv = process.argv.slice(2), env = process.env)   // -> Promise<number> exit code
```

`src/index.js` runs `main` only when it is the entry file: compare `fs.realpathSync(process.argv[1])` with `fileURLToPath(import.meta.url)`. In server mode it connects `StdioServerTransport`, starts the context without waiting for the build, and shuts down cleanly (close the context, exit 0) on `SIGINT`, `SIGTERM` and when stdin closes.

## 17. Test plan

Runner: `node:test` and `node:assert/strict`, started with `npm test` (`node --test`). No test may touch the network except a fake HTTP server on `127.0.0.1` with an ephemeral port. No test may read or write anything outside the repository and the OS temp directory. A developer machine may have a real Ollama on the default port and a real cache directory, so isolation is explicit: `makeConfig` defaults to embeddings disabled and `cacheDir: null`; a test that needs embeddings passes the fake server URL; a test that needs a cache passes a temp directory; every spawned CLI process gets `--no-embeddings` (or the fake URL) and `--no-cache` (or a temp `--cache-dir`), plus `HOME` and `XDG_CACHE_HOME` pointed at a temp directory. Tests that change files copy the fixture vault to a temp directory first (`fs.cp`), and remove only that temp copy afterwards.

### 17.1 Test files

| File | Covers |
| --- | --- |
| `frontmatter.test.js` | Scalars and typing, quotes and escapes, flow and block collections, same-indent sequences, block scalars, comments, CRLF, missing closing line, unsupported constructs set `editable: false` and never throw. `editFrontmatter`: add, replace, remove, create block, byte-for-byte preservation of untouched lines, refusal cases, verification step. |
| `parser.test.js` | Masking (fences, inline code, both comment kinds), headings, every wikilink form (`alias`, `#heading`, `#^block`, embed, `\|` in tables, `[[#Heading]]`), Markdown links (encoded, angle brackets, titles, external and non-md skipped), tags (inline, nested, digits only rejected, inside URLs and links rejected, frontmatter forms), title fallback order, `findSection`, long-line guard. |
| `glob.test.js` | `*`, `**`, `?`, basename patterns, directory patterns, built-in dot rule, case-insensitivity. |
| `paths.test.js` | `normalizeRel` rejections, `isInside` prefix edge case (`/vault` versus `/vault-other`), symlinked file and directory pointing outside the vault (created at test time, skipped on platforms without symlink permission), ignored paths, size limit, `resolveForCreate` character and ancestor rules. |
| `resolver.test.js` | Every step of 7.1 and 7.2 including tie-breaks, aliases, attachments, self links, ambiguity errors with candidates, suggestions. |
| `index.test.js` | Build on the fixture: counts and edges match 17.2 exactly. Cache round trip (second build reads zero files), cache invalidation on `configHash` change, corrupt cache ignored. `refresh` for add, modify, delete, folder delete, rename. Unchanged hash does not bump the generation. `sweep` detects changes without a watcher. Ignore globs. `maxNotes`. |
| `watcher.test.js` | One end-to-end case: write a file, wait (poll up to 5 s) for the `change` event. Debounce merges a burst into one call. Temp files and dot paths produce no call. |
| `graph.test.js` | Degrees, neighbours, BFS order, shortest path cases, induced edges, hubs order, the three orphan modes, Adamic-Adar against values computed in the test from the edge table. |
| `bm25.test.js` | Tokenizer (case, diacritics, CJK bigrams, length limits). Field weighting ranks a title hit above a body hit. Add, replace, remove. `filter` and `requireAll`. Deterministic tie order. |
| `embeddings.test.js` | Fake Ollama server: batching, prefixes for the nomic model, normalisation, cache round trip, content-addressed reuse after rename, model-missing and connection-refused statuses, recovery after the backend comes back, `redirect` refusal, URL policy (`checkEmbeddingsUrl`), `--no-embeddings` makes zero requests. |
| `hybrid.test.js` | `rrf` maths, phrase queries, folder and tag filters, `auto` falls back to BM25 with a notice, `semantic` mode errors when unavailable, snippet windows, `related` with and without vectors, `exclude_linked`. |
| `tools.test.js` | In-process client over `InMemoryTransport`. Each tool: happy path against the fixture, pagination across pages with a small `limit` and a small `maxOutputChars`, cursor misuse, error shape, `tools/list` hides write tools by default, annotations, the note resource. |
| `write.test.js` | Create (including nested folders, exists, case collision, bad characters, traversal, ignored path, size limit), append (end and section, CRLF), frontmatter update (all rules of section 12), conflict detection, no temp file left behind, index is fresh after each write, write functions throw `WRITE_DISABLED` without the flag. |
| `cli.test.js` | Spawns `src/index.js`: `--help`, `--version`, `--list-vaults`, `--print-config`, unconfigured start, `--check` and `--allow-write` without a vault exit 2, non-loopback URL exits 2, `--check` prints stats JSON, one full stdio session (`initialize`, `tools/list`, one `tools/call`), and stdout contains only JSON-RPC lines. |
| `detect.test.js` | Registry paths per platform with injected environment and home. Parsing of good, empty, oversized and broken files. Selection rules. Resolution order. Empty and `${...}` values. An explicit bad path exits 2 and never falls through. `--allow-write` with a detected vault exits 2. |
| `unconfigured.test.js` | The server starts with no vault, lists ten tools, and answers every tool call and resource read with `VAULT_NOT_CONFIGURED`. |
| `surface.test.js` | Snapshots of `tools/list` in `test/snapshots`, the `vault_` prefix, description length and content rules, field descriptions, annotations, the 16000 character budget, the instructions in three modes and hostile folder names. |
| `suggest.test.js` | `NOTE_NOT_FOUND` suggestions and the new messages of `AMBIGUOUS_NOTE` and `HEADING_NOT_FOUND`. |
| `prompts.test.js` | The five prompts, `vault://overview`, argument completion. |
| `embed.test.js` | The nine checks of the HTTP endpoint, no CORS headers, `initialize`, `tools/list` and `tools/call` over HTTP, write tools absent, status and close. |
| `snippets.test.js` | Client snippets with and without a path, awkward characters, and the README against the functions. |
| `meta.test.js` | Version, name and tool agreement between `package.json`, `server.json`, `mcpb/manifest.json`, `llms.txt`, the Dockerfile and the release workflow. The tarball file list. No `import.meta` under `src/embed.js`. |
| `perf.test.js` | Generates 5000 notes with a seeded generator in a temp directory and asserts the cold build and warm start targets of section 15 with a 2x margin. Skipped when `VGM_SKIP_PERF=1`. |

`test/helpers.js` exports: `copyFixture()` (returns a temp vault path and a cleanup function), `makeConfig(vaultRoot, overrides)`, `startFakeOllama(options)` (returns `{ url, requests, close }`), `fakeEmbed(text, dim = 32)` (bag-of-tokens hashing vector, so cosine follows token overlap), `connectClient(ctx)` (returns an SDK `Client` linked to `createServer(ctx)`), `callJson(client, name, args)`.

### 17.2 Fixture vault

`test/fixtures/vault/` is a synthetic vault about a fictional observatory. All names are invented. It must contain exactly these notes and produce exactly these edges under the default configuration. `index.test.js` asserts the full edge list. In the table below, `\|` is Markdown table escaping: write a plain `|` in the fixture files. Body text around the links is free, as long as it adds no further links or tags.

| Key | Id | Frontmatter and tags | Outgoing links as written |
| --- | --- | --- | --- |
| H | `Home.md` | none | `[[Aurora Survey]]`, `[[Projects/Tide Clock]]`, `[[Mira]]`, `[[Glossary\|the glossary]]`, `[[Node.js Notes]]`, `[[Missing Page]]` |
| AS | `Projects/Aurora Survey.md` | `tags: [project, astronomy]`, `status: active`, `priority: 2`, `started: 2031-02-10`; inline `#project/aurora` | `[[Mira Okafor\|Mira]]`, `[[Spectral Analysis#Method]]`, `![[Calibration]]`, `[[Tide Clock]]`, `![[diagram.png]]`, `[[Unwritten Idea]]`; inside a code fence: `[[Not A Link]]` and `#notatag` |
| TC | `Projects/Tide Clock.md` | tags as a block list (`project`, `hardware`), `status: active`, `priority: 1` | `[[Calibration]]`, `[[Jonas Weller]]`, `[noise](../Concepts/Signal%20Noise.md)`, `[[#Design]]` |
| TCA | `Projects/Archive/Tide Clock.md` | `tags: archived`, `status: archived` | `[[Projects/Tide Clock]]`, `[[Glossary]]` |
| MO | `People/Mira Okafor.md` | `aliases: [Mira, "M. Okafor"]`, `tags: [person]`, `role: astronomer` | `[[Aurora Survey]]`, `[[Jonas Weller]]` |
| JW | `People/Jonas Weller.md` | `tags: [person]`, `role: engineer` | `[[Mira Okafor]]`, `[[tide clock]]` |
| SA | `Concepts/Spectral Analysis.md` | `tags: [concept, astronomy]`; has a `## Method` heading | `[[Signal Noise]]`, `[[Calibration]]`, `[[Missing Page]]` |
| CA | `Concepts/Calibration.md` | `tags: [concept]`; body contains the word `heliostat`, which appears in no other note, and the word `calibration` at least 3 times | `[[Signal Noise]]` |
| SN | `Concepts/Signal Noise.md` | `tags: [concept]` | none |
| D1 | `Daily/2031-03-01.md` | inline `#log`, `#project/aurora` | `[[Aurora Survey]]`, `[[Mira]]` |
| D2 | `Daily/2031-03-02.md` | inline `#log` | `[[2031-03-01]]`, `[[Tide Clock]]`, `[[Unwritten Idea]]` |
| GL | `Reference/Glossary.md` | `tags: [reference]` | `[[Spectral Analysis]]`, `[[Calibration]]`, `[[Signal Noise]]` |
| NJ | `Reference/Node.js Notes.md` | inline `#reference` and `#Reference` | `[Home](/Home.md)` |
| OR | `Orphan Note.md` | none | none |
| IA | `Island/Isolated A.md` | none | `[[Isolated B]]` |
| IB | `Island/Isolated B.md` | none | none |
| TM | `Templates/Meeting Template.md` | none | `[[Home]]` |

Other fixture files: `attachments/diagram.png` (a few bytes), `.obsidian/app.json` (`{}`), `.trash/Deleted.md` and `.hidden/Secret.md` (each with a link to `[[Home]]`, to prove they are ignored). The `TC` note has a `## Design` heading.

Expected edges (31):

```
H   -> AS, TC, MO, GL, NJ
AS  -> MO, SA, CA (embed), TC
TC  -> CA, JW, SN
TCA -> TC, GL
MO  -> AS, JW
JW  -> MO, TC
SA  -> SN, CA
CA  -> SN
D1  -> AS, MO
D2  -> D1, TC
GL  -> SA, CA, SN
NJ  -> H
IA  -> IB
TM  -> H
```

Expected facts:

- 17 notes. 31 edges. Ambiguous links: 3 (`[[Tide Clock]]` in AS resolves to TC by same folder; `[[tide clock]]` in JW and `[[Tide Clock]]` in D2 resolve to TC by fewest segments).
- Unresolved: `Missing Page` (count 2, sources H and SA) and `Unwritten Idea` (count 2, sources AS and D2), in that order.
- Not edges: `[[#Design]]` (self), `![[diagram.png]]` (attachment), the links inside the code fence.
- In-degree: H 2, AS 3, TC 5, TCA 0, MO 4, JW 2, SA 2, CA 4, SN 4, D1 1, D2 0, GL 2, NJ 1, OR 0, IA 0, IB 1, TM 0. Out-degree is the row length above.
- `hubs(by: total)` starts TC (8), `Home.md` (7), `Projects/Aurora Survey.md` (7).
- `orphans(isolated)`: OR only. `orphans(no_backlinks)`: TCA, D2, OR, IA, TM.
- `vault_find_path(NJ, SN, directed: true)`: NJ, H, TC, SN. `vault_find_path(D2, SN)`: D2, TC, SN. `vault_find_path(OR, H)` and `vault_find_path(IA, H)`: not found, `no_path`. `shortest_path(SN, H, directed: true)`: not found.
- `neighbors(H, depth 1, both)`: 6 notes (AS, TC, MO, GL, NJ, TM).
- Tags: `project` with nested gives AS, TC, D1; without nested gives AS, TC. `log`: D1, D2. `concept`: SA, CA, SN. `person`: MO, JW. `reference`: GL, NJ.
- Frontmatter: `status eq active` gives AS, TC. `status exists` gives AS, TC, TCA. `priority gte 2` gives AS.
- Search: `heliostat` returns CA first. `calibration` returns CA first (title weight). The fixture author keeps this true: outside CA, the word `calibration` appears only inside the link targets listed above, never in other body text, headings or titles.
- `related(CA)` in graph-only mode: the top two are SA and SN in either order.
- With `--ignore 'Templates/**'`: 16 notes, 30 edges, H has in-degree 1.

## 18. Build stages and ownership

Each stage ends with `npm test` green and one commit. Files in one stage can be built in parallel by different people because they only depend on the interfaces in section 16.

| Stage | Files | Tests |
| --- | --- | --- |
| 1. Foundations | `errors.js`, `log.js`, `config.js`, `util/*`, `vault/paths.js`, `vault/frontmatter.js`, `vault/parser.js`, `search/tokenize.js`, fixture vault, `test/helpers.js` | frontmatter, parser, glob, paths |
| 2. Index and graph | `vault/scanner.js`, `vault/resolver.js`, `vault/cache.js`, `vault/watcher.js`, `vault/index.js`, `graph/*`, `search/bm25.js`, `search/chunk.js` | resolver, index, watcher, graph, bm25 |
| 3. Semantic | `search/embeddings.js`, `search/hybrid.js` | embeddings, hybrid |
| 4. Server | `tools/respond.js`, `tools/graph.js`, `tools/search.js`, `tools/notes.js`, `tools/index.js`, `server.js`, `index.js` | tools, cli |
| 5. Writes | `vault/writer.js`, `tools/write.js` | write |
| 6. Release | `README.md`, perf test, security review against section 13 | perf |

## 19. README requirements

The README, in order: title and one sentence, a three-line quickstart, prompts to try, requirements, install per client (the snippets equal the output of `stdioSnippet`, and a test compares them), a block for AI assistants, how the vault is found (4.1), the tool tables and an example, the Obsidian plugin, the flag table from section 4, ignore rules, semantic search, the security model (including the write flag, the cache location and how to delete it, and that note text reaches the embedding endpoint), a privacy policy, known limits (section 1 non-goals, YAML subset, no setext headings), the FAQ, and development and test commands. Examples use placeholder paths such as `/path/to/vault` and invented note names only.

## 20. Repository rules

- Runtime dependencies are limited to `@modelcontextprotocol/sdk` and `zod`. No dev dependencies. No TypeScript, no bundler.
- Nothing from a real vault goes into the repository: no note names, people, paths or text in code, tests, fixtures, docs or commit messages.
- No machine-specific absolute paths in committed files.
