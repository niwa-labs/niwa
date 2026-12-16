---
name: niwa-surface
description: >-
  Read Niwa workspace status (`niwa_glance`, `niwa glance`), enable the Codex TUI `/statusline`
  provider backed by `ui://niwa/statusline/default`, and open canonical `niwa://` targets.
license: MIT
metadata:
  version: "0.9.0"
  category: developer-tools
---

# Niwa in Codex

- **TUI statusline:** Enable `[mcp_servers.niwa]` with `--profile codex` (or run `niwa integrate codex --install`), then select **Niwa** in `/statusline`. It serves validated `application/json` `UiTree` snapshots from `ui://niwa/statusline/default`.
- **On-demand summary:** Call `niwa_glance` or run `niwa glance repo --here` / `niwa progress --here`.
- **Interactive workspace:** Run `niwa tui repo --here` or `niwa open 'niwa://view/repo'`.
- **Actions:** Use `tool_search` and `tool_call` to invoke authorized Niwa actions.
