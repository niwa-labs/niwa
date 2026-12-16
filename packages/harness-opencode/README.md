# OpenCode for Niwa

Register an OpenCode installation in the Niwa host composition.

```ts
import { HarnessInstanceRegistry, opencodeKind } from "@niwa-labs/niwa";

const harnesses = new HarnessInstanceRegistry();
harnesses.register(opencodeKind.bind({
  id: "opencode-local",
  control: { binary: "/absolute/path/to/opencode" },
}));
```

Pass `harnesses` to `defaultComposition` to expose session control and local SQLite history.
`control.binary` (or `OPENCODE_BIN`) selects the `opencode` executable; otherwise `opencode` is
resolved from `PATH`. The optional `model` field on the binding takes a `providerId/modelId`.

Controlled sessions launch the external `opencode` binary via native Agent Client Protocol v1 over
stdio (`opencode acp --cwd <cwd>`), one child process per live session. Model and reasoning effort
are configured through ACP `session/set_config_option`, MCP servers are attached via ACP
`mcpServers`, and permission prompts are bridged through `session/request_permission`.

The local history reader (`OpenCodeReading`) opens the installation's `opencode.db` SQLite database
read-only without starting OpenCode, including committed WAL rows.

## Use your own provider in host.ts

This composition selects a model through a local OpenAI-compatible gateway.
Set the gateway URL and the model ID it serves.

```ts
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultComposition, HarnessInstanceRegistry, opencodeKind } from "@niwa-labs/niwa";

const home = process.env.NIWA_HOME ?? join(homedir(), ".niwa");
const gateway = new URL("http://127.0.0.1:10081/v1");
const modelId = "glm-5.3-flash";
const harnesses = new HarnessInstanceRegistry();

harnesses.register(opencodeKind.bind({
  id: "opencode-local",
  model: `gateway/${modelId}`,
  boxProfile: { net: [gateway.hostname] },
  control: {
    env: {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        providers: {
          gateway: {
            name: "Local gateway",
            package: "@ai-sdk/openai-compatible",
            settings: { baseURL: gateway.href },
            models: { [modelId]: { name: modelId, limit: { context: 200000, output: 8192 } } },
          },
        },
      }),
    },
  },
}));

export default defaultComposition({ home, harnesses });
```

## Operating limits

- Supported working modes are `auto` (the default) and `full`. Strict `ask` mode is refused because
  OpenCode can honor saved project approvals before emitting an ACP permission request.
- Provide a persistent installation home ending in `opencode`. If you select a database via
  `control.env.OPENCODE_DB`, choose a file inside that home.
- Capabilities that `opencode acp` cannot enforce fail-closed — `tools: "niwa-only"`,
  `tools: { allow }`, `disabledTools`, native `structuredOutput`, and native `systemAppend` — are
  declared unsupported and refused before launch. Questions are asked through Niwa's
  `submit-answer` action.
- OpenCode has no built-in OS sandbox; run it inside Niwa's outer box for filesystem and network
  isolation.

## Verification

Run the offline adapter tests with `bun test packages/harness-opencode`.
The opt-in live tests use a configured local OpenCode binary (`NIWA_LIVE=1 bun test packages/harness-opencode/test/live`).
