# @niwa-labs/harness-mcode

The `mcode` harness kind: the published `@minimax-ai/code` CLI, driven over the
Agent Client Protocol (`mcode acp`) and read from its session journals, ledgers,
and durable history.

For the owner's fork (`ncode`), see `@niwa-labs/harness-ncode`.

## Usage

```ts
import { mcode } from "@niwa-labs/niwa";

harnesses.register(mcode({
  id: "mcode",
  model: "minimax/MiniMax-M3.1-Flash",
  boxProfile: { net: ["agent.minimax.io"] },
}));
```

Upstream MCode takes the default tool set (`tools: "all"`) and supports
`--append-system-prompt`, `mcode/session/steer`, `mcode/session/delegation/*`,
and 0.8.0 thinking efforts (`default`, `off`, `minimal`, `low`, `medium`,
`high`, `xhigh`, `max`, `ultra`).

## Tests

Run offline adapter tests with `bun test packages/harness-mcode`.
