import { expect, test } from "bun:test";

import { modelName } from "@niwa-labs/harness";

import {
  agyRpcFailure, agyTurnFailure, configOptionsOf, effortOptionOf, extractTurnUsage, mcpServersOf, modelOptionOf, scrubAgyEnv,
} from "../src/index.ts";
import { promptBlocksOf } from "../src/protocol.ts";

test("config options preserve grouped choices and distinguish model families from thought levels", () => {
  const config = [
    { id: "model", category: "model", currentValue: "gemini", options: [{ options: [{ value: "gemini" }] }] },
    { id: "thought_level", currentValue: "low", options: [{ value: "low" }, { value: "high" }] },
    null,
  ];
  expect(configOptionsOf(config)).toHaveLength(2);
  expect(modelOptionOf(config)?.values).toEqual(["gemini"]);
  expect(effortOptionOf(config)?.values).toEqual(["low", "high"]);
});

test("usage carries turn deltas and zero cached writes", () => {
  expect(extractTurnUsage({
    inputTokens: 10, outputTokens: 3, totalTokens: 25, cachedReadTokens: 9, cachedWriteTokens: 0, thoughtTokens: 3,
  }, 1048576, "gemini-low")).toEqual({
    input: 10, output: 3, total: 25, cachedRead: 9, cachedWrite: 0, thought: 3,
    contextWindow: 1048576, model: modelName("gemini-low"), scope: "turn",
  });
  expect(extractTurnUsage({ inputTokens: 10, outputTokens: null })).toBeUndefined();
});

test("ACP sends only official MCP entries and preserves prompt section order", () => {
  expect(mcpServersOf([{ name: "niwa", command: "/bin/example", args: ["arg"], env: { EXAMPLE: "value" } }])).toEqual([
    { name: "niwa", command: "/bin/example", args: ["arg"], env: [{ name: "EXAMPLE", value: "value" }] },
  ]);
  expect(promptBlocksOf([{ text: "" }, { text: "first" }, { text: "second" }], [{ type: "image" }])).toEqual([
    { type: "text", text: "first" }, { type: "text", text: "second" }, { type: "image" },
  ]);
  expect(scrubAgyEnv({ ANTIGRAVITY_ONE: "x", antigravity_two: "y", NIWA_ID: "live" })).toEqual({ NIWA_ID: "live" });
});

test("native errors preserve ACP failure classes", () => {
  const rpc = (error: string, code = -32001) => agyRpcFailure({ ok: false, code, error, dispatch: "refused" });
  expect(rpc("Authentication required", -32000).kind).toBe("auth");
  expect(rpc("Unknown model ID", -32602)).toMatchObject({ kind: "harness", code: "invalid-request" });
  expect(rpc("RESOURCE_EXHAUSTED").kind).toBe("rate-limit");
  expect(rpc("HTTP 503").kind).toBe("overloaded");
  expect(rpc("connection reset").kind).toBe("transient");
  expect(rpc("response exceeded the output token limit").kind).toBe("context-limit");
  expect(agyTurnFailure({ ok: true, result: {} }, "cancelled")).toMatchObject({ code: "cancelled" });
});
