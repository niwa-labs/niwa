---
name: niwa-surface
description: >-
  Check workspace status, pending decisions, CI/PR blockers, and open canonical `niwa://` targets
  from Claude Code using Niwa CLI or MCP.
license: MIT
metadata:
  version: "0.8.0"
  category: developer-tools
---

# Niwa in Claude Code

- **Quick status & progress:** Run `niwa glance repo --here`, `niwa progress --here`, or `niwa glance inbox` (auto-compact in agent/piped mode; pass `--human` for rich ASCII).
- **Interactive terminal UI:** Run `niwa tui repo --here` in a side pane or separate terminal.
- **Open in Cockpit:** Run `niwa open 'niwa://view/repo'` (add `--print` to print the URL/URI without launching a browser).
- **MCP:** Use `tool_search` and `tool_call` to discover and invoke authorized Niwa actions.
- **StatusLine:** Configure `niwa statusline claude` via `niwa integrate claude --install` (pass `--wrap '<existing cmd>'` if you already have a statusLine command).
