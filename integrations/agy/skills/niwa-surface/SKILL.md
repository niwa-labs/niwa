---
name: niwa-surface
description: >-
  Read concise Niwa workspace briefs (`niwa_open`), terminal snapshots (`niwa glance`), and open
  canonical `niwa://` links in Cockpit or `niwa tui` from Antigravity. Activate when the user asks
  for workspace status, pending decisions, PR/CI readiness, active runs, or wants to view a Niwa
  object.
license: MIT
metadata:
  version: "0.8.0"
  category: developer-tools
---

# Niwa in Antigravity

- **Read-only visual brief (AGY Desktop):** Call `niwa_open` with `{ view: "repo" | "home" | "inbox" | "ops" | "morning" | "ship" | "missions" | "progress" }` or `{ target: "niwa://..." }` (never pass both). The embedded card is strictly read-only — use normal Niwa actions (`tool_search` / `tool_call`) or open full Cockpit for interactive actions.
- **Companion TUI (AGY CLI):** Open `niwa tui repo --here --compact` in a neighboring tmux pane or terminal tab in the same project directory (pass `--session <id>` to pin a specific session).
- **One-shot snapshots:** Run `niwa glance repo --here`, `niwa progress --here` (auto-compact for agents; `--human` for ASCII tree), or `niwa open 'niwa://view/repo' --pane`.
- **Lean context:** Call Niwa on demand when status or coordination is needed; do not echo full tool outputs back into prompts.
