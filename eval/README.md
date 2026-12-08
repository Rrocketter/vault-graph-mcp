# Tool-selection eval

This eval measures whether a small model picks the right vault-graph tool from a realistic prompt. Run it after you change a tool description or the server instructions.

It is opt-in. It needs a logged-in `claude` command-line tool and costs a few cents per run, so it is not part of `npm test` or CI.

```sh
npm run eval
npm run eval -- --cases search-topic,backlinks --repeat 3
npm run eval -- --distractors
```

## What it does

1. Starts `src/index.js` on `test/fixtures/vault` under the server name `vault-graph`, with a strict MCP configuration, in an empty temporary folder.
2. Runs each prompt in `eval/cases.json` through `claude -p` with a small model (`claude-haiku-5-5`, or `$EVAL_MODEL`, or `--model`). The built-in tools are switched off, so the model cannot answer by reading the fixture files.
3. Reads the stream of events, collects the tool calls and scores them against the case.
4. Prints a table, writes `eval/results/<timestamp>.json` (ignored by git) and exits with code 1 when a threshold is missed.

The runs use `--setting-sources project,local`, so the user's own settings and CLAUDE.md do not load and cannot name a vault.

## Cases

`eval/cases.json` holds `{id, tier, prompt, expect}`. `expect` is one of:

- `{"first": [names]}`: the first call is one of the names.
- `{"any": [names]}`: some call is one of the names.
- `{"all": [[names], [names]]}`: every group has a matching call.
- `{"none": true}`: no call at all.

An optional `args` object must be a subset of the arguments of the matching call. Strings compare without letter case and without a leading `#`.

Tiers are `core` (every one must pass), `extended` and `negative` (the model should not call a tool).

With `--distractors` the cases `search-topic`, `search-explicit`, `backlinks` and `overview` run again with a second server (`eval/distractor-server.mjs`) that offers generic `search`, `fetch` and `list_files` tools. The first call must go to a vault-graph tool.

## Thresholds

- Every core case passes.
- At least 85 percent of all cases pass.
- No call names a tool that does not exist.
- At most 10 percent of tool results are errors.
- At most 3 calls per case on average.

A failing case is fixed in the description or the instructions, never by loosening the case. If two tools are confused again and again, rewrite their "not for" sentences first, and merge the tools second.
