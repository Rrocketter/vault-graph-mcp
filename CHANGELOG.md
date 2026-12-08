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
