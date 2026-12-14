# Niwa for Codex

## TUI Statusline & MCP

Install into `~/.codex/config.toml` with:

```sh
niwa integrate codex --install
```

This registers `[mcp_servers.niwa]` running `niwa mcp --profile codex`, exposing `niwa_glance` with `_meta["openai/ui"]` statusline entrypoint `ui://niwa/statusline/default` returning strictly validated `application/json` `UiTree` JSON.

Select **Niwa** in Codex TUI via `/statusline`. For Codex Desktop / IDE clients that render MCP Apps, use `--profile all` (or `--profile gui`) to also expose the strictly read-only `niwa_open` visual brief card.
