# @niwa-labs/harness-grok

Grok Build (`grok`) adapter for Niwa over native **Agent Client Protocol v1** (`grok agent --no-leader stdio`), with a read-only transcript reader over `$GROK_HOME/sessions/`.

## Installation detection

- Binary: `grok` on `PATH`, overridden by `GROK_BIN`.
- Home: `$GROK_HOME`, defaulting to `~/.grok`.
- Compatibility is verified through the ACP `initialize` handshake (`protocolVersion: 1`, `sessionCapabilities.resume`, `sessionCapabilities.close`).

```ts
import { grok, HarnessInstanceRegistry } from "@niwa-labs/niwa";

const harnesses = new HarnessInstanceRegistry();
harnesses.register(grok({ id: "grok" }));
```

## Capabilities

| Ability | State | Notes |
|---|---|---|
| `control.start` | admitted | `session/new` with `_meta.{yoloMode, autoMode, modelId, reasoningEffort, rules}` |
| `control.resume` | admitted | warm reattach or cold `session/resume` (preserves `model`, `mode`, `effort`) |
| `control.send` | admitted | `session/prompt`, queued when a turn is active |
| `control.interrupt` | admitted | `session/cancel` |
| `control.ask` / `structuredOutput` | admitted | native `_meta.outputSchema` + `_meta.structuredOutput`, validated with Zod |
| `control.launch.model` | admitted | `grok-4.6`, `grok-4.5`, or any model advertised by `configOptions` |
| `control.launch.effort` | admitted | `minimal`, `low`, `medium`, `high`, `xhigh` (validated per active model) |
| `control.launch.modes` | `ask`, `auto`, `full` | mapped to `_meta.{yoloMode, autoMode}` and `session/request_permission` |
| `control.tools` | unsupported | `niwa-only` and `{ allow }` are refused fail-closed before launch |
| `reading.list`, `reading.read` | admitted | reads `$GROK_HOME/sessions/<encoded-cwd>/<id>/{summary.json,updates.jsonl}` |
| `reading.watch`, `insert` | unsupported | not declared |

### Context channels

- `turnContext`: `true`
- `emptyStart`: `true`
- `systemAppend`: `{ start: true, coldResume: false }` — `_meta.rules` appends to Grok's built-in system prompt at `session/new` only; passing `systemAppend` on `resume` is refused with `Unsupported`.

### Confinement & sandbox profile

- Grok's built-in shell sandbox (`GROK_SANDBOX`) is optional (`inner: "os-optional"`, `scope: "shell-only"`):
  - Inside Niwa's outer box (`nono`), Niwa pins `GROK_SANDBOX=off` to avoid nested Seatbelt failures.
  - In `box: "harness"` mode, Niwa pins `GROK_SANDBOX=workspace`.
- The `nono` profile grants read/execute to the `grok` binary, read/write to `$GROK_HOME`, and network access to `cli-chat-proxy.grok.com`, `api.x.ai`, `auth.x.ai`, `accounts.x.ai`, and `grok.com`.
