# Security policy

## Supported versions

The project is at version 0.2. Fixes go into the latest release only.

## Reporting a vulnerability

Please report a vulnerability in private. Do not open a public issue for it.

Use the "Report a vulnerability" button on the Security tab of this repository (GitHub private vulnerability reporting). If that button is not there, open an issue that asks for a private contact and says nothing about the problem itself.

A useful report says which version or commit you tested, what an attacker has to control (a tool argument, a file in the vault, a local process, the embedding endpoint), and the steps or a small script that shows the effect. Use an invented vault. Do not send your own notes.

Once a fix is released, the changelog names the issue and, if you wish, credits you.

## What counts

The security model is described in the README and in section 13 of `SPEC.md`. In short, these are bugs in this project:

- A tool call or resource read that returns or changes a file outside the vault, a file under a hidden or ignored path, or a file that is not an indexed note.
- A write of any kind when the server runs without `--allow-write`, or a delete, a rename or an overwrite of a whole file through `vault_create_note` when it runs with the flag.
- A network request to anything other than the configured embedding endpoint, or to a non-loopback address without `--allow-remote-embeddings`.
- Note text, or an absolute path of the machine, in the logs or in an error message.
- A file in the vault that makes the server crash, hang, or use memory or time without bound.
- `--allow-write` taking effect on a vault that was not named explicitly (detected from the working directory or from Obsidian's registry).
- The local HTTP handler of the `vault-graph-mcp/embed` export answering a request that has no valid bearer token, comes from a foreign `Host` or `Origin`, or sends CORS headers, and a write tool being reachable through it.
- Text from a note, a tag or a title appearing in the server instructions. They may hold the vault folder name and nothing else from the vault.

These are known limits, not vulnerabilities. Both are described in the README:

- Notes can contain text that tries to instruct the model (prompt injection). The server marks note content as data, frames note text, and says so in its instructions and in the descriptions of the tools that return note text, but it cannot stop a model from following what it reads.
- A local process that can already write inside the vault can time a folder swap so that an empty folder or an empty temporary file appears outside the vault. No note content crosses the boundary.
