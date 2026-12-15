# Records images/demo.gif: Claude Code answers a graph question on the fixture vault.
# Needs vhs (https://github.com/charmbracelet/vhs) and a signed-in Claude Code.
# Run from the repository root: vhs scripts/demo.tape
# The run is live, so the wording of the answer differs between recordings.

Require claude
Require node

Output images/demo.gif

Set Shell zsh
Set FontSize 17
Set Width 1100
Set Height 380
Set Padding 24
Set Theme "Catppuccin Mocha"
Set TypingSpeed 45ms
Set PlaybackSpeed 1.5

Hide
Type "cd test/fixtures/vault" Enter
# The viewer sees a plain `claude -p`. This wrapper supplies what `claude mcp add` would have
# set up: the server from this checkout, pointed at the fixture vault, with its tools allowed.
# `fold` keeps long lines from breaking in the middle of a word.
Type `claude() { command claude --strict-mcp-config --mcp-config '{"mcpServers":{"vault-graph":{"command":"node","args":["../../../src/index.js",".","--no-embeddings"]}}}' --setting-sources project --allowedTools mcp__vault-graph --model sonnet "$@" | fold -s -w 92 }` Enter
Type "clear" Enter
Show

Sleep 1s
Type `claude -p "How is Mira Okafor connected to Calibration in my notes?"`
Sleep 800ms
Enter
Wait@90s
Sleep 6s
