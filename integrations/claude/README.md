# Niwa for Claude Code

## StatusLine

Add to `~/.claude/settings.json` (or run `niwa integrate claude --install`):

```json
{
  "statusLine": {
    "type": "command",
    "command": "niwa statusline claude"
  }
}
```

If you already have a custom `statusLine`, chain it safely without overwriting:

```sh
niwa integrate claude --install --wrap '<your existing statusLine command>'
```

## Hooks

`hooks/hooks.json` registers:
- `SessionStart` (`niwa hook claude session-start`): injects a concise read-only brief (<= 1 KiB) when the host is up.
- `UserPromptSubmit` (`niwa hook claude prompt-submit`): **disabled by default** (`hook.promptSubmit: false` in `host.ts`); emits deduplicated deltas only if you explicitly enable it.

When the Niwa host is offline or times out, both `statusline` and `hook` exit `0` cleanly with empty valid output.
