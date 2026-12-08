# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - Unreleased

First version.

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
