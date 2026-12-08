# vault-graph-mcp

An MCP server that lets an AI assistant work with a folder of Markdown notes as a link graph. It answers questions such as "what links to this note", "how are these two notes connected" and "which notes are about this topic", using backlinks, graph traversal, keyword search and optional local semantic search. It reads the files directly, so Obsidian does not have to be running and no plugin is involved.

The server is read-only unless you start it with `--allow-write`.

## Requirements

- Node.js 20 or newer.
- Optional: [Ollama](https://ollama.com) on the same machine, for semantic search. Everything else works without it.

There are two runtime dependencies (`@modelcontextprotocol/sdk` and `zod`) and no build step.

## Install and run

Run it with `npx`, giving the vault folder as the first argument:

```sh
npx -y vault-graph-mcp /path/to/vault
```

The server speaks MCP over stdio, so you normally do not start it by hand. Your MCP client starts it. To check that a vault indexes correctly before you wire it into a client, use `--check`. It builds the index, prints the statistics as JSON and exits:

```sh
npx -y vault-graph-mcp /path/to/vault --check
```

To run from a clone of this repository instead, replace `npx -y vault-graph-mcp` with `node /path/to/vault-graph-mcp/src/index.js` in every example below. Run `npm install` in the clone first.

### Claude Code

```sh
claude mcp add vault-graph -- npx -y vault-graph-mcp /path/to/vault
```

### Claude Desktop

Open Settings, then Developer, then Edit Config, and add the server to `claude_desktop_config.json`. Restart Claude Desktop afterwards.

```json
{
  "mcpServers": {
    "vault-graph": {
      "command": "npx",
      "args": ["-y", "vault-graph-mcp", "/path/to/vault"]
    }
  }
}
```

### Other MCP clients

Any client that can start a stdio server works. Most of them accept the same `mcpServers` JSON shown above. The command is `npx`, and the arguments are `-y`, `vault-graph-mcp`, the vault path, then any flags:

```json
{
  "mcpServers": {
    "vault-graph": {
      "command": "npx",
      "args": ["-y", "vault-graph-mcp", "/path/to/vault", "--ignore", "Templates/", "--no-embeddings"]
    }
  }
}
```

Use one server entry per vault.

## Configuration

```
vault-graph-mcp [vault] [options]
```

| Flag | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `[vault]` or `--vault <path>` | `VAULT_GRAPH_VAULT` | required | Vault root directory. |
| `--allow-write` | none | off | Register the three write tools. |
| `--ignore <glob>` (repeatable) | `VAULT_GRAPH_IGNORE` (comma separated) | none | Extra ignore globs. |
| `--max-file-size <bytes>` | `VAULT_GRAPH_MAX_FILE_SIZE` | `2097152` | Larger files are skipped and cannot be read or written. |
| `--max-notes <n>` | `VAULT_GRAPH_MAX_NOTES` | `50000` | Indexing stops at this many notes and logs a warning. |
| `--max-output-chars <n>` | `VAULT_GRAPH_MAX_OUTPUT_CHARS` | `24000` | Cap on the text size of one tool result. Range 8000 to 200000. |
| `--cache-dir <path>` | `VAULT_GRAPH_CACHE_DIR` | see [Cache](#cache) | Cache base directory. Must not be inside the vault. |
| `--no-cache` | none | off | Do not read or write any cache. |
| `--no-watch` | none | off | Do not watch the folder for changes. Periodic checks still run. |
| `--no-embeddings` | `VAULT_GRAPH_EMBEDDINGS=off` | on | Disable semantic search. No network calls at all. |
| `--ollama-url <url>` | `VAULT_GRAPH_OLLAMA_URL` | `http://127.0.0.1:11434` | Embedding endpoint base URL. |
| `--embedding-model <name>` | `VAULT_GRAPH_EMBEDDING_MODEL` | `nomic-embed-text` | Ollama embedding model. |
| `--allow-remote-embeddings` | none | off | Permit an embedding URL that is not on this machine. |
| `--log-level <level>` | `VAULT_GRAPH_LOG_LEVEL` | `info` | `error`, `warn`, `info` or `debug`. Logs go to stderr. |
| `--check` | none | off | Build the index, print the `vault_stats` JSON to stdout and exit. |
| `--help`, `--version` | none | | Print to stdout and exit. |

A flag wins over its environment variable, and the variable wins over the default. `--allow-write` and `--allow-remote-embeddings` have no environment variable on purpose: they have to be visible in the client's `args`.

### Ignore rules

Paths with a segment that starts with a dot are always ignored. That covers `.obsidian`, `.git` and `.trash`. `node_modules` is always ignored too. Symlinks are never followed.

`--ignore` adds your own globs. They match the vault-relative path and ignore letter case.

- `*` matches within one path segment, `**` matches across segments, and `?` matches one character.
- A pattern without `/` matches the file name at any depth: `*.excalidraw.md`.
- A pattern that ends in `/` matches that folder and everything in it: `Templates/`.

An ignored note is invisible to every tool. It is not indexed, cannot be read, and cannot be written.

## Tools

Arguments named `note`, `from` and `to` accept a vault-relative path (`Projects/Tide Clock.md`), a bare note name (`Tide Clock`), an alias or title from the frontmatter, or a wikilink (`[[Tide Clock]]`). When a name matches more than one note, the tool returns an `AMBIGUOUS_NOTE` error that lists the candidates.

Every result is compact JSON. Lists come in pages: when a result has `next_cursor`, call the tool again with the same arguments plus `cursor`.

| Tool | What it does |
| --- | --- |
| `search` | Finds notes by keywords and, when embeddings are available, by meaning. Returns snippets. |
| `read_note` | Returns a note, or one section of it, with frontmatter and an outline. Long notes come in pages. |
| `list_notes` | Lists notes, filtered by folder, tag, name or modification time. |
| `vault_stats` | Counts and health of the vault and the index, top tags, and the state of semantic search. |
| `backlinks` | Notes that link to a note, with the lines that hold the link. |
| `outlinks` | Notes a note links to, plus its link targets that match no note. |
| `neighbors` | Notes within a number of link hops of a note. |
| `shortest_path` | The shortest chain of links between two notes. |
| `subgraph` | A compact node and edge list around a note. |
| `hubs` | The most connected notes. |
| `orphans` | Notes with no links, no backlinks or no outgoing links. |
| `unresolved_links` | Link targets that match no note, with the notes that mention them. |
| `related` | Notes related to a note by shared links and, when available, by meaning. |
| `tag_notes` | Notes that carry a tag, nested tags included. |
| `notes_by_frontmatter` | Notes whose frontmatter property matches a value or exists. |

Three more tools exist only when the server runs with `--allow-write`:

| Tool | What it does |
| --- | --- |
| `create_note` | Creates a new note. Fails if a note already exists at that path. |
| `append_to_note` | Appends text to the end of a note or to the end of one section. |
| `update_frontmatter` | Sets or removes top-level frontmatter properties. The rest of the file keeps its exact text. |

Indexed notes are also available as MCP resources at `vault://note/{path}`.

## Semantic search

Semantic search finds notes by meaning instead of by exact words. It needs an embedding model served by Ollama on your machine:

```sh
ollama pull nomic-embed-text
```

Nothing else is required. On start the server embeds the notes in the background, a few at a time, and stores the vectors in the cache. Later starts only embed what changed. `vault_stats` reports the progress under `semantic`: `indexing` with a coverage figure, then `ready`.

Without Ollama, or with `--no-embeddings`, the server still works. `search` falls back to keyword ranking (BM25) and says so in the result. `related` uses the link graph alone. If Ollama starts later, the server picks it up on its own.

To use another model, pass `--embedding-model <name>`. Each model has its own vector cache.

## Security model

The server is built so that a wrong or hostile tool call cannot do much.

- It reads only inside the vault folder. Paths with `..`, absolute paths, symlinks that point outside the vault, hidden folders and ignored paths are all refused. Only `.md` files that are in the index can be read.
- It is read-only by default. The write tools do not exist for the client unless the server was started with `--allow-write`. Even then there is no tool that deletes or renames a note, and `create_note` never overwrites one. Edits are written to a temporary file and moved into place, and an edit is refused when the file changed on disk in the meantime.
- It makes no network requests except to the embedding endpoint. That endpoint must be a loopback address (`localhost`, `127.x.x.x` or `::1`) unless you pass `--allow-remote-embeddings`. There is no telemetry and no update check. With `--no-embeddings` the server makes no network requests at all.
- Note text is sent to the embedding endpoint. With the default settings that is Ollama on your own machine. If you point `--ollama-url` at another host, the text of your notes goes to that host.
- Logs go to stderr and contain no note text. Error messages use vault-relative paths.

### Cache

To start quickly, the server keeps a cache outside the vault. It holds data derived from your notes: search terms, headings, link targets, frontmatter and embedding vectors. Treat it as being as sensitive as the vault itself. The directory is created with mode `0700` and its files with `0600`.

The default location is `~/.cache/vault-graph-mcp` (`$XDG_CACHE_HOME/vault-graph-mcp` when that variable is set, `%LOCALAPPDATA%\vault-graph-mcp\Cache` on Windows), with one subfolder per vault. To remove it, stop the server and delete that folder. The server rebuilds it on the next start. Use `--no-cache` to run without one, or `--cache-dir` to put it somewhere else.

### Prompt injection

Notes can contain text written by other people: web clippings, shared documents, pasted emails. A note may hold instructions aimed at an AI assistant. The server cannot detect or remove them. It tells the client to treat everything a tool returns as data, but the final defence is your client and your own review. Be careful with `--allow-write` on a vault that holds content you did not write.

## Known limits

- Stdio transport only. There is no HTTP mode.
- No Obsidian plugin features: Dataview queries, canvas files and rendered block transclusion are not supported. Links with a `#heading` or `^block` part count as links to the note.
- No tool deletes or renames notes.
- Ollama is the only embedding backend.
- Search does no stemming. "run" does not match "running". Semantic search covers part of that gap.
- Frontmatter is read with a YAML subset: plain and quoted scalars, block and one-line flow lists and maps, block scalars (`|` and `>`) and comments. Anchors and aliases, tags such as `!!str`, complex keys, flow collections or scalars that span several lines, tabs as indentation and multiple documents are not understood. The parser keeps what it could read, and `update_frontmatter` refuses to edit a block it cannot rewrite without loss.
- Only ATX headings (`# Heading`) are recognised. Setext headings (underlined with `===` or `---`) are treated as plain text.
- Developed and tested on macOS. Linux and Windows are supported in the code paths but have seen less testing.

## FAQ

### Does Obsidian have to be open?

No. The server reads the Markdown files directly. Any folder of `.md` files with `[[wikilinks]]` or Markdown links works, whether or not Obsidian ever opened it.

### Will it change my notes?

Not unless you start it with `--allow-write`. Without that flag the server has no code path that a client can call to write into the vault.

### How fresh is the index?

The server watches the folder and picks up a saved change within about a second. As a backstop it also compares file sizes and modification times before a tool call when the last full check is old. With `--no-watch` that check runs at most every 10 seconds.

### How large a vault can it handle?

A synthetic vault of 5000 notes indexes in under two seconds on an Apple Silicon laptop, and starts in about a third of a second once the cache exists. The default limit is 50000 notes.

### `search` says semantic search is unavailable. What now?

Call `vault_stats` and read `semantic.reason`. The usual causes are that Ollama is not running, or that the model has not been pulled (`ollama pull nomic-embed-text`). Keyword search keeps working in the meantime.

### Can I use it with more than one vault?

Yes. Add one server entry per vault, each with its own name.

## Development

```sh
git clone <repository-url>
cd vault-graph-mcp
npm install
npm test
```

`npm test` runs the suite with the Node.js test runner (`node --test`). The tests use synthetic vaults under `test/fixtures` and a fake embedding server, so they need neither Ollama nor network access.

To try the server against a folder:

```sh
node src/index.js /path/to/vault --check
```

The code is plain ESM JavaScript with JSDoc types. `SPEC.md` describes the behaviour in detail.

## License

MIT. See [LICENSE](LICENSE).
