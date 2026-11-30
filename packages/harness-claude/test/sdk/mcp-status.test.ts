import { expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

import { harnessId, promptFromText } from "@niwa-labs/harness";
import type { LifeEvent } from "@niwa-labs/harness";

import { ClaudeSdkControl } from "../../src/sdk/control.ts";

test("ClaudeSdkControl emits mcp-status events from system/init and enriches via query.mcpServerStatus()", async () => {
  const initMessage = {
    type: "system",
    subtype: "init",
    session_id: "sess-mcp-claude",
    model: "claude-haiku-4-5",
    cwd: "/tmp",
    tools: [],
    mcp_servers: [
      { name: "niwa", status: "connected", source: "sdk" },
      { name: "broken", status: "failed", source: "local" },
    ],
    permissionMode: "default",
    apiKeySource: "none",
    claude_code_version: "2.1.321",
    uuid: "00000000-0000-4000-8000-000000000001",
  } as unknown as SDKMessage;

  const resultMessage = {
    type: "result",
    subtype: "success",
    session_id: "sess-mcp-claude",
    result: "ok",
    is_error: false,
    num_turns: 1,
    duration_ms: 10,
    duration_api_ms: 10,
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
    uuid: "00000000-0000-4000-8000-000000000002",
  } as unknown as SDKMessage;

  const side = new ClaudeSdkControl({
    harness: harnessId("claude-sdk-mcp"),
    query: () => {
      async function* stream(): AsyncGenerator<SDKMessage, void> {
        yield initMessage;
        await Bun.sleep(20);
        yield resultMessage;
      }
      return Object.assign(stream(), {
        interrupt: async () => {},
        close: () => {},
        mcpServerStatus: async () => [
          { name: "niwa", status: "connected" as const, source: "sdk", tools: [{ name: "ping" }, { name: "read" }] },
          { name: "broken", status: "failed" as const, scope: "local", error: "sandbox denied socket" },
        ],
      }) as never;
    },
  });

  try {
    const started = await side.start({ prompt: promptFromText("hello") });
    const mcpEvents: Array<Extract<LifeEvent, { kind: "mcp-status" }>> = [];
    for await (const event of side.life(started.session)) {
      if (event.kind === "mcp-status") mcpEvents.push(event);
      if (event.kind === "turn-ended") break;
    }

    expect(mcpEvents.some((e) => e.server === "niwa" && e.status === "connected")).toBe(true);
    expect(mcpEvents.some((e) => e.server === "broken" && e.status === "failed")).toBe(true);
    expect(mcpEvents.some((e) => e.server === "niwa" && e.toolCount === 2)).toBe(true);
    expect(mcpEvents.some((e) => e.server === "broken" && e.error === "sandbox denied socket")).toBe(true);
  } finally {
    await side.dispose();
  }
});
