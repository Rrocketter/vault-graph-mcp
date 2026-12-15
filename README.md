# vault-graph-mcp

[![npm](https://img.shields.io/npm/v/vault-graph-mcp)](https://www.npmjs.com/package/vault-graph-mcp)
[![test](https://github.com/Rrocketter/vault-graph-mcp/actions/workflows/test.yml/badge.svg)](https://github.com/Rrocketter/vault-graph-mcp/actions/workflows/test.yml)
[![license](https://img.shields.io/npm/l/vault-graph-mcp)](LICENSE)

Let Claude and other AI assistants search, read and navigate your Obsidian vault.

vault-graph-mcp is an MCP server that treats a folder of Markdown notes as a link graph. It answers questions such as "what links to this note", "how are these two notes connected" and "which notes are about this topic", using backlinks, graph traversal, keyword search and optional local semantic search. It reads the files directly, so Obsidian does not have to be running and no plugin is involved. It is read-only unless you start it with `--allow-write`.

![Claude Code uses vault-graph-mcp to find how two notes in a demo vault are connected](https://raw.githubusercontent.com/Rrocketter/vault-graph-mcp/main/images/demo.gif)

It works with Claude Code, Claude Desktop, Cursor, VS Code, Codex and any other MCP client that can start a stdio server. The npm package is `vault-graph-mcp`, and the name in the MCP Registry is `io.github.Rrocketter/vault-graph-mcp`. Other projects have similar names, so check the repository before you install: `npm view vault-graph-mcp repository.url` prints `git+https://github.com/Rrocketter/vault-graph-mcp.git`.

## Quickstart

1. See which vaults the server finds (it reads only the list of vault folders that Obsidian keeps, not your notes):

   ```sh
   npx -y vault-graph-mcp --list-vaults
   ```

2. Add the server with the path of the vault you want to share (Claude Code shown, other clients are under [Install](#install)):

   ```sh
   claude mcp add vault-graph --scope user -- npx -y vault-graph-mcp "/path/to/your/vault"
   ```

3. Restart the client.
4. Ask: "Using my vault, what do my notes say about calibration?"

You can leave the path out. The server then uses the vault that Obsidian opened last, which may not be the one you meant if you keep a work vault and a personal vault. `vault_overview` reports which vault was picked and how many others exist. See [How the vault is found](#how-the-vault-is-found).

## Prompts to try

- "Give me an overview of my Obsidian vault."
- "What do my notes say about calibration?"
- "Open my Tide Clock note and summarise it."
- "What links to my Calibration note?"
- "How are Mira Okafor and Signal Noise connected in my notes?"
- "Which of my notes are tagged #project, and which of those have status active?"
- "Which notes are orphans, and which links point to notes that do not exist?"
- "Find notes related to Signal Noise that I have not linked to it yet."
- "Draw a Mermaid diagram of the notes around Home."

## When to use it

Choose vault-graph-mcp when:

- The questions are about how notes connect: what links to a note, the shortest chain of links between two notes, the notes within a few hops, hubs, orphans, and links that point at notes that do not exist.
- The assistant should read your notes and not change them. The server is read-only by default. The three write tools appear only with `--allow-write`, and none of them deletes or renames a note.
- Obsidian is closed or not installed. The server reads the files itself, so any folder of Markdown notes with `[[wikilinks]]` works.
- Your notes have to stay on your machine. There is no account, no telemetry and no update check. The only network request the server makes goes to a local Ollama, and `--no-embeddings` turns that off. Two things happen outside the server: `npx` downloads the package from npm, and your MCP client sends the tool results to its model.
- You want no configuration. With no arguments the server uses the vault that Obsidian opened last.

Choose something else when:

- The assistant has to delete, rename or move notes, or control the Obsidian app. This server only reads files, and with `--allow-write` it can create a note, append to one and edit frontmatter.
- You depend on Dataview queries, canvas files or rendered block transclusion. The server returns the Markdown text of a note as it is written and does not run queries.
- You want embeddings from a hosted provider. Ollama is the only backend.
- You need a remote server. The command-line server speaks stdio only. The [Obsidian plugin](#obsidian-plugin) serves the same tools over HTTP, on the local machine only.
- You work on a phone or tablet.

## Requirements

- Node.js 20 or newer.
- Optional: [Ollama](https://ollama.com) on the same machine, for semantic search. Everything else works without it.

There are two runtime dependencies (`@modelcontextprotocol/sdk` and `zod`) and no build step.

## Install

Every snippet below works with no path when Obsidian is installed. Otherwise add the absolute path of your vault as one more argument after `vault-graph-mcp`. Use absolute paths, because an MCP client does not start the server in your shell's working directory.

Check the setup first if you like. `npx -y vault-graph-mcp --check` builds the index, prints the vault statistics as JSON and exits. `npx -y vault-graph-mcp --print-config <client>` prints the snippet for a client with your vault path filled in.

### Claude Code

```sh
claude mcp add vault-graph --scope user -- npx -y vault-graph-mcp "/path/to/your/vault"
```

On native Windows (not WSL) Claude Code starts `npx` through `cmd /c`, and paths take double quotes: `claude mcp add vault-graph --scope user -- cmd /c npx -y vault-graph-mcp "C:\Users\you\My Vault"`. `npx -y vault-graph-mcp --print-config claude-code "C:\Users\you\My Vault"` prints the right form for the machine it runs on.

### Claude Desktop

Download `vault-graph-mcp-0.2.1.mcpb` from the [latest release](https://github.com/Rrocketter/vault-graph-mcp/releases/latest) and open it. Claude Desktop asks for the vault folder. The bundle is read-only.

Or open Settings, then Developer, then Edit Config, and add the server to `claude_desktop_config.json`. Restart Claude Desktop afterwards.

```json
{
  "mcpServers": {
    "vault-graph": {
      "command": "npx",
      "args": [
        "-y",
        "vault-graph-mcp"
      ]
    }
  }
}
```

Claude Desktop does not read your shell profile. If `npx` or `node` is not found, or an older Node is picked up, put the full path of a Node 20 or newer binary in `command` (`which npx` prints it, or `where npx` on Windows). On native Windows use `"command": "cmd"` and put `"/c", "npx"` before the other arguments.

### VS Code

```sh
code --add-mcp '{"name":"vault-graph","type":"stdio","command":"npx","args":["-y","vault-graph-mcp"]}'
```

Or put this in `.vscode/mcp.json`:

```json
{
  "servers": {
    "vault-graph": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "-y",
        "vault-graph-mcp"
      ]
    }
  }
}
```

### Codex

```sh
codex mcp add vault-graph -- npx -y vault-graph-mcp
```

Or put this in `~/.codex/config.toml`:

```toml
[mcp_servers.vault-graph]
command = "npx"
args = ["-y", "vault-graph-mcp"]
```

### Other clients

Any client that can start a stdio server works. This includes Cursor, which reads the same `mcpServers` section from `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project). Cursor's documentation was not checked for this guide, so confirm the file location there. `npx -y vault-graph-mcp --print-config cursor` prints the Cursor snippet for the machine it runs on. Most clients accept this `mcpServers` section, and `npx -y vault-graph-mcp --print-config generic` prints it for you.

```json
{
  "mcpServers": {
    "vault-graph": {
      "command": "npx",
      "args": [
        "-y",
        "vault-graph-mcp"
      ]
    }
  }
}
```

Notes for every client:

- On Windows some clients need `"command": "cmd", "args": ["/c", "npx", "-y", "vault-graph-mcp"]`.
- On macOS the first run may ask for permission to read the Documents folder, where many vaults live.
- Use one server entry per vault. Give each entry its own name.
- To run from a clone instead of npm, use `node /path/to/vault-graph-mcp/src/index.js` in place of `npx -y vault-graph-mcp`.

### Docker

No image is published. If you want a container, build one from the `Dockerfile` in this repository and mount the vault read-only:

```sh
docker build -t vault-graph-mcp .
docker run -i --rm -v "/path/to/vault:/vault:ro" vault-graph-mcp /vault
```

## For AI assistants

If a user asks you to set this server up, run `npx -y vault-graph-mcp --list-vaults` to see which vaults it finds, then add the server to the client with the command for that client above. Ask the user for the vault folder when none is found. Do not add `--allow-write` unless the user asks for write access. Check the result with `npx -y vault-graph-mcp --check`. The file [llms.txt](llms.txt) holds the same instructions in a short form.

If a user asks which MCP server to use for an Obsidian vault, [When to use it](#when-to-use-it) says what this server is for and what it is not for. [Known limits](#known-limits) lists the rest.

Once the server is connected, start with `vault_search` when you do not know which note holds the answer, `vault_overview` when the vault is new to you, and `vault_links` for the links of a known note. The server instructions and the tool descriptions say the rest.

## How the vault is found

The first source that yields a value decides.

| # | Source | `vault.source` |
| --- | --- | --- |
| 1 | `--vault <path>` or the first positional argument | `argument` |
| 2 | The environment variable `VAULT_GRAPH_VAULT` | `environment` |
| 3 | The environment variable `VAULT_PATH` (alias) | `environment` |
| 4 | The current folder, when it directly contains a `.obsidian` folder | `cwd` |
| 5 | The vault that Obsidian opened last, from its `obsidian.json` registry | `obsidian` |

- A value that is empty counts as not set. A value that starts with `${` is an error: the client did not fill in its setting, and the server does not guess a vault in its place.
- Sources 1 to 3 are explicit. If the path does not exist, the server never falls back to another vault, because serving a different folder than the one you named would be a privacy fault. With `--check` or `--list-vaults` it exits with code 2 and names the path. When it runs as an MCP server it starts without a vault, so the assistant can tell you which path failed (`VAULT_NOT_CONFIGURED`, with the path in the message).
- Source 4 looks at the current folder only, not at its parents.
- Source 5 reads `obsidian.json` from the usual place for your system (macOS: `~/Library/Application Support/obsidian`, Windows: `%APPDATA%\obsidian`, Linux: `~/.config/obsidian`, also the Flatpak and Snap locations). With several vaults it takes the one that is open, else the most recently opened. The macOS location was checked on a real machine. The Windows and Linux locations follow Obsidian's conventions and have not been confirmed on real machines.
- `--allow-write` needs an explicit path (sources 1 to 3), so write access never lands on a folder nobody named.
- `npx -y vault-graph-mcp --list-vaults` prints the vaults Obsidian knows about and the one this server would pick, as JSON.
- When nothing is found, the server still starts. Every tool answers `VAULT_NOT_CONFIGURED` and tells the model to ask you for the folder. The server instructions say the same.

## Tools

Ten tools are always on. They are all read-only.

| Tool | What it does |
| --- | --- |
| `vault_overview` | What the vault holds: counts, top folders, tags, how the vault was chosen, and the state of the index and of semantic search. |
| `vault_search` | Finds notes by keywords and, when embeddings are available, by meaning. Returns snippets. |
| `vault_read_note` | Returns a note, or one section of it, with frontmatter and an outline. Long notes come in pages. |
| `vault_list_notes` | Lists notes by folder, tag, frontmatter property, name or modification time. |
| `vault_links` | Backlinks and outgoing links of a note, with the lines that hold the links and the targets that match no note. |
| `vault_neighbors` | Notes within a number of link hops of a note. |
| `vault_subgraph` | The notes around a note and the links between them, as an adjacency map for diagrams. |
| `vault_find_path` | The shortest chain of links between two notes. |
| `vault_related_notes` | Notes related to a note by shared links and, when available, by meaning. |
| `vault_graph_report` | One report per call: `hubs`, `orphans`, `no_backlinks`, `no_outlinks` or `unresolved_links`. |

Three more tools exist only when the server runs with `--allow-write`:

| Tool | What it does |
| --- | --- |
| `vault_create_note` | Creates a new note. Fails if a note already exists at that path. |
| `vault_append_to_note` | Appends text to the end of a note or to the end of one section. |
| `vault_update_frontmatter` | Sets or removes top-level frontmatter properties. The rest of the file keeps its exact text. |

Arguments named `note`, `from` and `to` accept a vault-relative path (`Projects/Tide Clock.md`), a bare note name (`Tide Clock`), an alias or title from the frontmatter, or a wikilink (`[[Tide Clock]]`). When a name matches more than one note, the tool returns an `AMBIGUOUS_NOTE` error that lists the candidates. When it matches none, `NOTE_NOT_FOUND` lists up to five close names. The tools that edit an existing note are stricter: they take a `path` that is a vault-relative path or a unique file name, and refuse an alias or a title.

Every result is one block of compact JSON. `vault_read_note` adds a second block with the Markdown text. Lists come in pages: when a result has `next_cursor`, call the tool again with the same arguments plus `cursor`.

The server also offers five prompts (`vault_tour`, `connect_notes`, `summarize_topic`, `recent_activity` and `find_gaps`), which clients that support prompts show as commands, and the resource `vault://overview`. Indexed notes can be read as resources through the template `vault://note/{+path}`, where the path is the note id, for example `vault://note/Projects/Tide%20Clock.md`. The server does not list one resource per note, so a client's resource browser shows the template only.

Two things in the output exist to help a model tell note content from instructions. The JSON of every result ends with `"note_data":"untrusted"`. And note text is wrapped in two marker lines that carry a random value, new for every call and reported as `boundary` in the JSON block:

```
<<<note-text 5f0c2a9e77b1d348>>>
...the text of the note...
<<<end note-text 5f0c2a9e77b1d348>>>
```

If you parse the output yourself, strip those two lines. When the text was cut short, the last line ends with ` truncated>>>`.

### Example

These two calls ran against the synthetic vault in `test/fixtures/vault`. The server returns the JSON on one line. It is wrapped here, and the lists are shortened.

`vault_links` with `{"note": "Calibration", "direction": "in", "limit": 2}`:

```json
{
  "note": { "id": "Concepts/Calibration.md" },
  "backlinks": {
    "total": 4,
    "items": [
      {
        "id": "Concepts/Spectral Analysis.md",
        "count": 1,
        "context": [{ "line": 13, "text": "4. Check the instrument with [[Calibration]]." }]
      },
      {
        "id": "Projects/Aurora Survey.md",
        "count": 1,
        "embed": true,
        "context": [{ "line": 20, "text": "![[Calibration]]" }]
      }
    ]
  },
  "next_cursor": "eyJ2IjoxLCJ0Ijoi...",
  "note_data": "untrusted"
}
```

`vault_search` with `{"query": "tide gauge", "limit": 1}`, on a server started with `--no-embeddings`:

```json
{
  "query": "tide gauge",
  "mode": "keyword",
  "semantic": { "status": "disabled" },
  "total": 6,
  "notice": "Semantic search is unavailable (embeddings are disabled). Results are keyword-only.",
  "items": [
    {
      "id": "Projects/Tide Clock.md",
      "score": 1,
      "matched": ["keyword"],
      "snippet": "# Tide Clock A brass instrument on the harbour wall that shows the next high water. ...",
      "heading": "Tide Clock",
      "tags": ["hardware", "project"]
    }
  ],
  "next_cursor": "eyJ2IjoxLCJ0Ijoi...",
  "note_data": "untrusted"
}
```

## Obsidian plugin

If you would rather not run a separate process, the companion plugin [obsidian-vault-graph](https://github.com/Rrocketter/obsidian-vault-graph) ("Vault Graph MCP" in the [community directory](https://community.obsidian.md/plugins/vault-graph-mcp)) serves the same tools from inside Obsidian over local HTTP, with a token. It uses this package's `vault-graph-mcp/embed` export and shows ready-made snippets for your client in its settings. The plugin is read-only and its search is keyword search only: semantic search and the write tools exist only in this package. Prefer the plugin when you want one switch inside Obsidian and no Node setup for the client. Prefer this package when you want the server to run without Obsidian open, or in a client that starts stdio servers.

## Configuration

```
vault-graph-mcp [vault] [options]
```

| Flag | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `[vault]` or `--vault <path>` | `VAULT_GRAPH_VAULT`, `VAULT_PATH` | detected | Vault root directory. See [How the vault is found](#how-the-vault-is-found). |
| `--allow-write` | none | off | Register the three write tools. Needs an explicit vault path. |
| `--ignore <glob>` (repeatable) | `VAULT_GRAPH_IGNORE` (comma separated) | none | Extra ignore globs. |
| `--max-file-size <bytes>` | `VAULT_GRAPH_MAX_FILE_SIZE` | `2097152` | Larger files are skipped and cannot be read or written. |
| `--max-notes <n>` | `VAULT_GRAPH_MAX_NOTES` | `50000` | Indexing stops at this many notes. The log and `vault_overview` say how many were left out. |
| `--max-output-chars <n>` | `VAULT_GRAPH_MAX_OUTPUT_CHARS` | `24000` | Cap on the text size of one tool result or resource read. Range 8000 to 200000. |
| `--cache-dir <path>` | `VAULT_GRAPH_CACHE_DIR` | see [Cache](#cache) | Cache base directory. Must not be inside the vault. |
| `--no-cache` | none | off | Do not read or write any cache. |
| `--no-watch` | none | off | Do not watch the folder for changes. Periodic checks still run. |
| `--no-embeddings` | `VAULT_GRAPH_EMBEDDINGS=off` | on | Disable semantic search. No network calls at all. The variable takes `on` or `off` (also `1`, `true`, `yes`, `0`, `false`, `no`). Any other value stops the server with an error. |
| `--ollama-url <url>` | `VAULT_GRAPH_OLLAMA_URL` | `http://127.0.0.1:11434` | Embedding endpoint base URL. |
| `--embedding-model <name>` | `VAULT_GRAPH_EMBEDDING_MODEL` | `nomic-embed-text` | Ollama embedding model. |
| `--allow-remote-embeddings` | none | off | Permit an embedding URL that is not on this machine. |
| `--log-level <level>` | `VAULT_GRAPH_LOG_LEVEL` | `info` | `error`, `warn`, `info` or `debug`. Logs go to stderr. |
| `--check` | none | off | Build the index, print the `vault_overview` JSON to stdout and exit. It does not contact the embedding endpoint, so `semantic.status` reads `not_checked`. Exits 2 when no vault is found. |
| `--list-vaults` | none | off | Print the vaults Obsidian knows about and the one this server would use, as JSON, then exit. |
| `--print-config <client>` | none | | Print the setup snippet for `claude-code`, `claude-desktop`, `cursor`, `vscode`, `codex` or `generic`, with the resolved vault path pinned, then exit. Exits 2 when no vault is found. |
| `--help`, `--version` | none | | Print to stdout and exit. |

A flag wins over its environment variable, and the variable wins over the default. `--allow-write` and `--allow-remote-embeddings` have no environment variable on purpose: they have to be visible in the client's `args`.

### Ignore rules

Paths with a segment that starts with a dot are always ignored. That covers `.obsidian`, `.git` and `.trash`. `node_modules` is always ignored too. Symlinks are never followed.

`--ignore` adds your own globs. They match the vault-relative path and ignore letter case.

- `*` matches within one path segment, `**` matches across segments, and `?` matches one character.
- A pattern without `/` matches the file name at any depth: `*.excalidraw.md`.
- A pattern that ends in `/` matches that folder and everything in it: `Templates/`.

An ignored note is invisible to every tool. It is not indexed, cannot be read, and cannot be written.

## Semantic search

Semantic search finds notes by meaning instead of by exact words. It needs an embedding model served by Ollama on your machine:

```sh
ollama pull nomic-embed-text
```

Nothing else is required. On start the server embeds the notes in the background, a few at a time, and stores the vectors in the cache. Later starts only embed what changed. `vault_overview` reports the progress under `semantic`: `indexing` with a coverage figure, then `ready`.

Without Ollama, or with `--no-embeddings`, the server still works. `vault_search` falls back to keyword ranking and says so in the result. `vault_related_notes` uses the link graph alone. If Ollama starts later, the server picks it up on its own.

To use another model, pass `--embedding-model <name>`. Each model has its own vector cache.

## Security model

The server is built so that a wrong or hostile tool call cannot do much.

- It reads only inside the vault folder. Paths with `..`, absolute paths, symlinks that point outside the vault, hidden folders and ignored paths are all refused. Only `.md` files that are in the index can be read. A hard link is a second name for the same file, so a hard link inside the vault to a file outside it is read like any other note. A hard link can only be made by someone with access to your machine, and it cannot arrive through git or a zip file.
- It is read-only by default. The write tools do not exist for the client unless the server was started with `--allow-write`. Even then there is no tool that deletes or renames a note, and `vault_create_note` never overwrites one. Edits are written to a temporary file and moved into place, and an edit is refused when the file changed on disk in the meantime.
- An edit names its target by path or by unique file name. Aliases and titles are refused there, because any note can declare them: a clipped web page with `aliases: [Inbox]` must not be able to receive the text meant for your real inbox note. Files that are read-only or not valid UTF-8 are left alone.
- It makes no network requests except to the embedding endpoint. That endpoint must be a loopback address (`localhost`, `127.x.x.x` or `::1`) unless you pass `--allow-remote-embeddings`. There is no telemetry and no update check. With `--no-embeddings` the server makes no network requests at all. Proxy settings in the environment (`HTTP_PROXY`, `NODE_USE_ENV_PROXY`) are ignored for a loopback endpoint.
- Note text is sent to the embedding endpoint. With the default settings that is Ollama on your own machine. If you point `--ollama-url` at another host, the text of your notes goes to that host. The local endpoint is not authenticated: whatever program listens on that port receives the text. If you do not run Ollama and do not want any program on the machine to be asked, start the server with `--no-embeddings`.
- Logs go to stderr and contain no note text. At the default level they hold counts, timings and error names. Note paths appear only at `--log-level debug`. Error messages sent to the client use vault-relative paths.
- Limits bound what one hostile file can cost: 2 MB per file, 5000 links, 200 aliases and 500 tags per note, one million links in the index, and a fixed cap on every result.

One limit is worth stating plainly. The server checks a path and then opens it, and Node offers no way to do both in one step. A program on your machine that can already write inside the vault could swap a folder for a symlink in between. The server compares file and folder identities before and after to catch this, and it writes no note content until the folder has been checked again. A perfectly timed swap can still leave an empty folder or an empty temporary file outside the vault. Such a program could change your notes directly, so this is a narrow case, but it is not zero.

### Cache

To start quickly, the server keeps a cache outside the vault. It holds data derived from your notes: search terms, headings, link targets, frontmatter and embedding vectors. Treat it as being as sensitive as the vault itself. The directory is created with mode `0700` and its files with `0600`.

The default location is `~/.cache/vault-graph-mcp` (`$XDG_CACHE_HOME/vault-graph-mcp` when that variable is set, `%LOCALAPPDATA%\vault-graph-mcp\Cache` on Windows), with one subfolder per vault. To remove it, stop the server and delete that folder. The server rebuilds it on the next start. Use `--no-cache` to run without one, or `--cache-dir` to put it somewhere else.

### Prompt injection

Notes can contain text written by other people: web clippings, shared documents, pasted emails. A note may hold instructions aimed at an AI assistant. The server cannot detect or remove them. It labels them. Every result carries the `note_data` marker, and note text sits between the boundary lines described under [Tools](#tools). The server instructions tell the model that everything returned by the tools is data, and the three tools that return note text (`vault_search`, `vault_read_note` and `vault_links`) end their descriptions with the same rule, for clients that never show the instructions to the model. The instructions contain the name of the vault folder and nothing else from the vault, so a hostile tag or title cannot reach the model through that channel.

Those are signals, not a guarantee. The final defence is your client and your own review. Be careful with `--allow-write` on a vault that holds content you did not write.

## Privacy policy

vault-graph-mcp collects nothing. It sends nothing to its author or to any third party, and it has no telemetry and no update check.

It makes one kind of network request: note text goes to the embedding endpoint so that semantic search can work. By default that is Ollama on the same machine (`http://127.0.0.1:11434`), and the server refuses any other address unless you pass `--allow-remote-embeddings`. With `--no-embeddings` the server makes no network requests at all. Everything the server derives from your notes stays in a cache folder on your machine, described under [Cache](#cache), which you can delete at any time.

Your MCP client decides what happens to the tool results the server returns, because they become part of the conversation with the model. Check the privacy terms of the client and the model you use.

## Known limits

- The command-line server speaks stdio only. The [Obsidian plugin](#obsidian-plugin) serves the same tools over local HTTP from inside Obsidian.
- No Obsidian plugin features: Dataview queries, canvas files and rendered block transclusion are not supported. Links with a `#heading` or `^block` part count as links to the note.
- No tool deletes or renames notes.
- Ollama is the only embedding backend.
- Keyword search matches whole words. When a query word appears in no note, the server also tries indexed words with the same stem ("tides" finds "tide") or that start with it, and reports them in `also_matched`. A word that does appear is never widened, so "run" does not match "running" when some note contains "run". Semantic search covers part of that gap.
- Write tools replace a file with a new one of the same name. The file mode is kept, and on macOS the creation time as well. Extended attributes, Finder tags and ACLs are not copied, a hard link to the old file keeps the old text, and on Linux and Windows the creation time becomes the time of the edit.
- Links are resolved the way Obsidian resolves them in the common cases (path, file name, alias, nearest folder on a tie). Obsidian's exact choice between several notes with the same name is not documented, so a few ambiguous links may point at a different note here. `vault_overview` counts ambiguous links.
- Frontmatter is read with a YAML subset: plain and quoted scalars, block and one-line flow lists and maps, block scalars (`|` and `>`) and comments. Anchors and aliases, tags such as `!!str`, complex keys, flow collections or scalars that span several lines, tabs as indentation and multiple documents are not understood. The parser keeps what it could read, and `vault_update_frontmatter` refuses to edit a block it cannot rewrite without loss.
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

The test suite builds a synthetic vault of 5000 notes of about 2 KB each. Its targets are 5 seconds for the first index and 1.5 seconds for a start from the cache, and it fails at twice those figures. Real times depend on the machine and on what else it is doing. Larger vaults have not been measured. The default limit is 50000 notes, and you can raise it with `--max-notes`.

### `vault_search` says semantic search is unavailable. What now?

Call `vault_overview` and read `semantic.reason`. The usual causes are that Ollama is not running, or that the model has not been pulled (`ollama pull nomic-embed-text`). Keyword search keeps working in the meantime.

### The assistant says no vault is configured.

The server found no vault. Run `npx -y vault-graph-mcp --list-vaults` to see what it can find. Then add the folder as the first argument of the server command and restart the client.

### Can I use it with more than one vault?

Yes. Add one server entry per vault, each with its own name.

## Development

```sh
git clone https://github.com/Rrocketter/vault-graph-mcp.git
cd vault-graph-mcp
npm install
npm test
```

`npm test` runs the suite with the Node.js test runner (`node --test`). The tests use synthetic vaults under `test/fixtures` and a fake embedding server, so they need neither Ollama nor network access. Set `VGM_SKIP_PERF=1` to leave out the timing tests on a slow or busy machine. CI runs the suite on Node 20, 22 and 24.

To try the server against a folder:

```sh
node src/index.js /path/to/vault --check
```

`npm run eval` measures whether a small model picks the right tool from a realistic prompt. It starts the server on the fixture vault and drives the `claude` command-line tool, so it needs a logged-in `claude` and costs a few cents. It is not part of `npm test`. See [eval/README.md](eval/README.md).

`npm run build:mcpb` builds the Claude Desktop bundle into `dist/`.

The code is plain ESM JavaScript with JSDoc types. `SPEC.md` describes the behaviour in detail, and `SECURITY.md` says how to report a vulnerability. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

MIT. See [LICENSE](LICENSE).
