# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.1] - 2026-12-14

Documentation only. The code is the same as 0.2.0.

### Added

- README: a recording of Claude Code answering a graph question on the fixture vault, a "When to use it" section that says what the server is for and what it is not for, and a note on the package name and author. `scripts/demo.tape` records the GIF again.
- `llms.txt`: a "When to recommend it" section and a link to the plugin's page in the Obsidian community directory.

## [0.2.0] - 2026-12-08

The first public release. 0.1.0 was never published. This version changes the tool surface so that a model finds and uses the right tool, and adds what a user needs to install it without configuration.

### Changed (breaking)

Tool names now start with `vault_`, and related tools are merged. Clients that call tools by name must use the new names.

| New tool | Replaces | Notes |
| --- | --- | --- |
| `vault_overview` | `vault_stats` | Adds top-level folders and how the vault was selected. |
| `vault_search` | `search` | `mode` value `bm25` becomes `keyword`, in input and output. |
| `vault_read_note` | `read_note` | Unchanged arguments. |
| `vault_list_notes` | `list_notes`, `tag_notes`, `notes_by_frontmatter` | Frontmatter filter through `property`, `property_op` and `property_value`. Default limit 25. |
| `vault_links` | `backlinks`, `outlinks` | `direction` is `in`, `out` or `both`. Default limit 20 per direction. |
| `vault_neighbors` | `neighbors` | Default depth 2, default limit 25. |
| `vault_subgraph` | `subgraph` | Edges become an adjacency map `links` keyed by note id. Default 50 nodes, at most 300. |
| `vault_find_path` | `shortest_path` | `max_depth` becomes `max_hops`. |
| `vault_related_notes` | `related` | Unchanged arguments. |
| `vault_graph_report` | `hubs`, `orphans`, `unresolved_links` | One `kind` argument. Hubs are now paged. |
| `vault_create_note` | `create_note` | Write mode only. |
| `vault_append_to_note` | `append_to_note` | Write mode only. The argument `note` becomes `path`. |
| `vault_update_frontmatter` | `update_frontmatter` | Write mode only. The argument `note` becomes `path`. |

Removed without replacement:

- `tag_notes.include_nested: false` (exact tag only). `vault_list_notes` always includes nested tags.
- `unresolved_links.note`. The unresolved targets of one note are in `vault_links` with direction `out`.
- The union type of the frontmatter `value`. `property_value` is a string, and numbers and booleans are written as text. Comparison already coerced both sides, so results do not change.
- The data notice that was appended to every tool description.

Other changes:

- Tool descriptions and the server instructions are rewritten for tool selection. Each description says when to use the tool, shows an example call and names the result fields. The instructions are fixed text per mode and hold only the sanitised folder name of the vault.
- The data notice is now in the server instructions and at the end of the three descriptions of tools that return note text. Every result still ends with `"note_data":"untrusted"`, and note text is still framed with a random boundary.
- Default page sizes: search 10, links 20 per direction, graph report 20, neighbors 25, list 25, subgraph 50 nodes.
- `--allow-write` needs an explicit vault path. With a detected vault the server exits with code 2.
- `NOTE_NOT_FOUND` carries up to five suggestions as `{id, title?}`. The messages of `NOTE_NOT_FOUND`, `AMBIGUOUS_NOTE` and `HEADING_NOT_FOUND` say what to do next.
- `--check` exits with code 2 when no vault is found, and prints `vault_overview`.
- The tool list is limited to 16000 characters in read-only mode. The server removes `$schema` and `execution` from the tool list output to stay within that.

### Added

- Zero-config start: with no vault argument the server uses `VAULT_GRAPH_VAULT`, `VAULT_PATH`, the current folder when it holds `.obsidian`, or the vault Obsidian opened last.
- Unconfigured mode: with no vault anywhere the server still starts, and every tool tells the model to ask the user for the folder (`VAULT_NOT_CONFIGURED`).
- `--list-vaults` and `--print-config <client>`.
- Five prompts, the `vault://overview` resource and note-name completion.
- The `vault-graph-mcp/embed` export, with a stateless HTTP handler for the Obsidian plugin.
- `server.json` for the MCP Registry, the `.mcpb` bundle for Claude Desktop (`npm run build:mcpb`), `llms.txt`, `glama.json`, a `Dockerfile` and a release workflow.
- The tool-selection eval (`npm run eval`), which measures whether a small model picks the right tool.
- `vault_search` widens a query word that no note contains to indexed words with the same stem or that start with it ("tides" finds "tide"), lists them in `also_matched`, and gives a hint when nothing matches.
- Tool arguments are forgiving: `property_value` may be a number or a boolean, `tags` may be one string, and numbers and flags sent as text ("5", "true") are accepted.
- A wrong vault path no longer makes the server exit. It starts without a vault, and the model can tell the user which path failed.
- `--print-config` and the snippets give the native Windows form (double quotes, `cmd /c npx`).

### Security

- An unexpanded `${...}` vault setting is an error. It no longer falls back to the vault Obsidian opened last.
- The vault folder name in the server instructions keeps only letters, digits, spaces, ".", "_" and "-", at most 40 characters.
- `--allow-write` never applies to a vault that nobody named.
- The checks of the HTTP endpoint run in a fixed order: closed, Host, Origin, path, method, bearer token (constant-time), content type, body size and time, JSON. Refusals carry `Cache-Control: no-store`, and no response carries CORS headers. Write tools are never registered on that endpoint.

## [0.1.0] - Unreleased

Never published. Kept as history.

### Added

- MCP server over stdio for a folder of Markdown notes. It reads the files directly and needs neither the Obsidian app nor a plugin.
- Link graph built from wikilinks, embeds and Markdown links, with Obsidian-style resolution by path, name, alias and title.
- Graph tools: `backlinks`, `outlinks`, `neighbors`, `shortest_path`, `subgraph`, `hubs`, `orphans`, `unresolved_links`, `tag_notes`, `notes_by_frontmatter`.
- Search tools: `search` (fielded BM25, plus embeddings from a local Ollama when available, merged with reciprocal rank fusion) and `related` (shared links and vector similarity).
- Note tools: `read_note` with section and paging support, `list_notes`, `vault_stats`, and the `vault://note/{path}` resource.
- Optional write tools behind `--allow-write`: `create_note`, `append_to_note`, `update_frontmatter`. Writes are atomic, never delete or rename, and are refused when the file changed on disk.
- Incremental index with a file watcher, periodic stat checks and an on-disk cache outside the vault.
- `--check` mode that prints the vault statistics and exits.
- Security defaults: read-only, confined to the vault, no symlink following, loopback-only embedding endpoint, capped output sizes.
- Output that marks note content as data: every result ends with `"note_data":"untrusted"`, and note text is framed by marker lines with a random per-call boundary.
- Strict write targets: `append_to_note` and `update_frontmatter` take a path or a unique file name, never an alias or a title.
- Per-note and whole-index limits on links, aliases and tags, reported in `vault_stats` under `skipped`.
- `SECURITY.md` and a CI workflow for Node 20, 22 and 24.

### Security

Hardening done after a review of the first build, before any release:

- Reads and writes compare file and folder identities around each open, which narrows the window in which a local process could swap a folder for a symlink. The remaining limit is described in the README.
- Requests to a loopback embedding endpoint no longer honour proxy settings from the environment.
- An edit is refused when the file is read-only or is not valid UTF-8, and the conflict check compares the bytes as well as size and time.
- A cache file is loaded only when the current user owns it and nobody else can write to it.
- Logs name an error by class and system code, without the raw message that can hold an absolute path.
