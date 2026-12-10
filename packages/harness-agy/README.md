# @niwa-labs/harness-agy

Niwa's `agy` kind wraps the installed Antigravity CLI through `agy acp`.
Antigravity runs the agent loop and handles authentication. Sign in through
Antigravity before starting a Niwa session. Niwa identifies itself as
`niwa` in the ACP handshake, selects from the models Antigravity advertises,
and passes session MCP servers through ACP.

```ts
import { agy } from "@niwa-labs/niwa";

const antigravity = agy({ id: "antigravity" });
```

Discovery looks for `agy` on PATH and probes it with `agy --version`. Set
`AGY_BIN` or the installation's `binary` to select an executable. State lives
under `~/.gemini/antigravity-cli` by default. Give the installation an
absolute `home` or set `AGY_HOME` to select another state directory. Niwa
uses its parent as `--gemini-dir` and its basename as `--app-data-dir`.

Session options in the `agy` block are `agent`, `addDirs`, and
`includeDefaultCustomizations`. Isolated context defaults the last option
to false. Antigravity still reads configuration from the Gemini directory,
including `~/.gemini/config/mcp_config.json` with the default home. Select a
home under a separate Gemini directory to isolate that configuration.
Skills use the shared `~/.agents/skills` and project `.agents/skills` roots.

The adapter can start sessions before the first prompt, cold-resume them, send
and steer turns, cancel, and pass image and file attachments. System prompt
appends apply at start and cold resume. Niwa's `ask` workflow uses its
`submit-answer` MCP tool for schema validation.

An outer Niwa box maps `auto` to Antigravity's `accept-edits` so Antigravity
can ask for command approval without nesting its shell sandbox. `box:
"harness"` enables Antigravity's shell sandbox with `--sandbox`.
The box profile declares `listen: { host: "127.0.0.1", port: 0 }` and, on
macOS, `keychainRead: ["gemini"]` for Antigravity's native login. The current
`nono` and `srt` adapters refuse this TCP listener grant because they cannot
restrict the listener to the requested address and port. Use `box: "harness"`
for Antigravity's shell sandbox, or an outer box adapter that supports this
grant. An API-key setup can supply `GEMINI_API_KEY` and omit the Keychain grant
with a box profile override. It still needs the loopback listener.

The reader uses `brain/<id>/.system_generated/logs/transcript_full.jsonl`
and reads titles and working directories from `conversation_summaries.db`
when present. When the full transcript is absent, it reads `transcript.jsonl`
with the field limits already applied by Antigravity. Raw records preserve
the contents of the selected transcript. Live watch and idle attach are
unavailable for this kind.
