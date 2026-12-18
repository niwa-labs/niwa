# Niwa for Antigravity (AGY)

- **AGY Desktop:** Load this plugin (or run `niwa integrate agy --install`) to connect `niwa mcp --profile gui`. `niwa_open` exposes strictly read-only `global` and `aux_pane` visual brief cards (`ui://niwa/brief/<buildHash>`) with links to open the full interactive Cockpit.
- **AGY CLI:** Run `niwa tui repo --here --compact` in a side tmux pane or terminal tab alongside `agy`. Without tmux, use `niwa glance repo --here`, `niwa glance inbox --watch`, or `niwa open niwa://view/repo --pane`.

## Status line

`niwa statusline agy` prints one compact, zero-Zod line of live Niwa activity progress across workflow and dev runs, Swarm missions, pstack/review runs, plans, and active sessions. It defaults to a 78-column budget, global scope, and the `progress` view, and exits 0 with no output when the host is offline or nothing is active so the widget hides cleanly.

```sh
niwa statusline agy
# Deploy service [████░░] 4/6 · 2w
```

Every active item carrying progress is ranked uniformly (a dev run, standalone Swarm mission, workflow or review run, plan, or session). Bounded work renders a compact bar with counts (`label [████░░] 2/4`, plus `· Nw` when a worker count fits); unbounded session work shows a concise estimate or round counter such as `~12/20r` or `14r`. Labels use the activity title, never a generic status word or raw id, cap at 28 columns, and internal supervisor/child rows are suppressed so one unit of work renders once. Additional active activities appear as a `+N` badge.

## Adaptive multiline layout

`niwa statusline agy --multiline` prints 0 to 2 rows bounded to 100 columns by default (or `stdin.terminal_width` / `--width`, up to 400; wider 110–120 column terminals let bars and sub-bars breathe cleanly) and hides completely when nothing is active. Multiline titles stay crisp at 22 columns max, and single-line titles cap at 28 columns:

- **1 standalone activity:** `⚡ Build service [⣿⣤⣀⣀⣀⣀] 18c` — a Kimi-style 7-level Braille tool-call bar instead of a dead `0/6` bar while workers run. Running bars cap at 85% until the activity is done.
- **1 swarm/workflow with nested children:** the run line carries a proportional phase-segmented `━` bar with `done/total`, worker and call counts, and the second line lists compact child cells with sub-bars and `✓`/`✗`/`◷` marks (overflow collapses to `+N`). Children without tool calls or rounds show a mark without a misleading full bar.
- **2+ active activities (with or without a pinned current session):** strictly two lines. The summary line aggregates every active top-level activity with one phase-segmented bar and `(✓ ▶ ◷)` counts (adding `!k` in yellow and `✗k` in red for attention or failures). When the current session matched from Antigravity stdin (`conversationId`/`sessionId` or `cwd`) is distinct and the whole tail fits, it is appended inline as `│ Session [<braille>] <N>c`; tight widths omit the tail instead of clipping it. The second line focuses the primary activity with its children and `+M` overflow.

Antigravity status-line stdin JSON is read with a bounded 250 ms timeout and forwarded to `--wrap`. With `--multiline --wrap '<cmd>'`, the wrapped command's output keeps **all** of its lines intact above the 0–2 Niwa rows; when Niwa is idle, offline, or times out the wrapped output is still emitted unchanged with exit 0. Use `--row <summary|active|session>` to emit a single row for a one-line custom widget; `--row session` renders the pinned session as a standalone row even when the inline tail is omitted for width.

### As a standalone widget

Embed the output in any custom powerline widget that runs an external command (`exec`) and renders its stdout verbatim. Keep the default 78-column width so the line fits inside an 80-character widget without truncation. The command prints nothing when the host is offline, idle, or filtered out, so the widget hides cleanly even when `--wrap` is set.

For tmux status bars, zsh prompts, or starship prompts use the dedicated `niwa statusline tmux`, `niwa statusline zsh`, or `niwa statusline starship` kinds instead: those prompts re-expand percent, dollar, backtick, and hash characters, while `agy` output is only terminal-escape sanitized for custom `exec` widgets.

### Custom powerline `exec` widget

Put `niwa statusline agy` in an `exec` segment that renders stdout verbatim and hides on empty output. Illustrative custom powerline segment configuration (validate field names against your powerline version):

```json
{
  "segments": [
    { "type": "cwd", "style": "powerline" },
    {
      "type": "exec",
      "command": "niwa statusline agy --color",
      "shell": "sh",
      "maxWidth": 78,
      "hideOnEmpty": true,
      "foreground": "#8be9fd",
      "background": "#282a36",
      "prefix": " ",
      "suffix": " "
    }
  ]
}
```

For tmux, zsh, or starship prompts, install the format-specific statusline instead:

```sh
niwa statusline tmux
niwa statusline zsh
niwa statusline starship
```

### Flags

| Flag | Behavior |
| --- | --- |
| `--wrap '<cmd>'` | Run an existing status-line command and place its output before the Niwa segment. |
| `--width N` | Override the visible column budget (default 78). |
| `--view <name>` | Read a different surface view (default `progress`). |
| `--focus <id>` | Focus one activity by id, including nested workflow steps and child sessions. |
| `--mission <id>` | Alias of `--focus` for a Swarm mission id. |
| `--here` | Scope to the current working directory instead of global. |
| `--global` | Explicit global scope (the default). |
| `--ascii` | Use an ASCII `[####--]` bar instead of Unicode `█░` blocks. |
| `--color` | Emit standard SGR ANSI styling terminated with a reset; also enabled by `FORCE_COLOR`. |
| `--multiline` | Emit the adaptive 0-2 line layout, keeping wrapped output line-for-line above it. |
| `--row <row>` | Emit one standalone row only: `summary`, `active`, or `session`. |

When an owner token is available, the status line requests owner-audience labels so the local terminal shows the real project and mission names. Without it, the request stays on the redacted `publicLine` audience.
