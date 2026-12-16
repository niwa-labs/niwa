# @niwa-labs/harness-ncode

The `ncode` harness kind: the owner's fork of MiniMax Code, driven over its
Agent Client Protocol dialect (`ncode acp`) and read from its per-session
durable SQLite history, legacy durable database, journals and ledgers.

## Ncode with Niwa tools only

Use an Ncode executable that lists `--no-builtin-tools` and
`--session-mcp-only` in `ncode acp --help`.

To select a separate local build in `host.ts`, register it like any other Ncode
installation. The binary can be an installed launcher or the distribution's
executable `dist/cli.js`. Standard MiniMax API and OAuth endpoints are allowed
by default; set `net` to add extra hosts or `boxProfile.net` to replace them for
a custom provider host.

```ts
import { ncode } from "@niwa-labs/niwa";

harnesses.register(ncode({
  id: "ncode-review",
  profile: "review",
  control: { binary: "/absolute/path/to/ncode/dist/cli.js" },
  boxProfile: { net: ["agent.example.org"] },
}));
```

Start the session with `tools: "niwa-only"` and the Niwa actions it may see.
Niwa passes both switches at start and on cold resume. Ncode uses the MCP
servers supplied for that session and disables its built-in tools. Choose
`tools: "all"` to launch with the usual Ncode tool set.

## Ncode with an exact tool set

Start the session with `tools: { allow: ["read", "bash"] }` to keep only these
built-in tools of Ncode; `tools: { allow: [] }` keeps none. The list travels to
Ncode as `_meta["minimax-code/toolPolicy"]` on `session/new`. Ncode refuses a
name outside its catalog before the session exists. Niwa then reads the
session's listing back through `mcode/session/tools` (`toolsOf` on the control
side): a build that kept a tool the list does not name fails the start.

The list holds for the whole life of the session. A cold resume sends the
session's own list again, and Ncode keeps the narrower of the stored and the
sent list, so a new process cannot widen it. A resume that names another mode
is refused with `Unsupported`. Under an exact list the session reaches only the
MCP servers Niwa supplied for it.

The tool set does not depend on the box. A session in a box and a session
started with `box: false` are bound the same way. An older Ncode build that does
not advertise `mcode/session/tools` is refused with `Unsupported` when a session
asks for a list.

## Profiles and history

Every Ncode profile lives on the same sibling level under `NCODE_HOME` (default `~/.ncode`):
`<NCODE_HOME>/profiles/<profile>`, with the default profile at `<NCODE_HOME>/profiles/default`.
Launches always pass explicit `--profile <name|default>` along with `NCODE_DISABLE_TELEMETRY=1`,
`NCODE_SERVER_MODE=off`, and `NCODE_HOME` when configured. Sandbox confinement grants only the
active profile directory, never the parent root or sibling profiles. `NcodeReading` reads
per-session durable SQLite databases (`durable-history/sessions/<id>/`) first, falling back to
the legacy shared durable store, `messages.jsonl`, and `ledger.jsonl`.

## Tests

Run offline tests with `bun test packages/harness-ncode`.
Run live permission tests with `NIWA_LIVE=1 bun test packages/harness-ncode/test/live`.
