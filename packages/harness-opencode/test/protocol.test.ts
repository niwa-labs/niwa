// Unit tests for OpenCode ACP protocol helpers, failure classification, and permission mapping.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { optionOfFlavor } from "@niwa-labs/core";
import { modelName } from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import { opencodeRpcFailure, opencodeTurnFailure } from "../src/failure.ts";
import { CANCELLED, opencodePermissionEnv, permissionAsk, policyOutcome } from "../src/permission.ts";
import {
  OpenCodeIncompatible,
  OpenCodeRequestFailed,
  configOptionsOf,
  effortOptionOf,
  extractTurnUsage,
  mcpServersOf,
  modelOptionOf,
  openOpenCode,
  promptBlocksOf,
} from "../src/protocol.ts";

const FAKE_ACP = fileURLToPath(new URL("./fixtures/fake-opencode-acp.ts", import.meta.url));
let work = "";

beforeEach(async () => {
  work = await tempDir("opencode-protocol");
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

test("configOptionsOf parses flat and grouped ACP config options for model and effort", () => {
  const raw = [
    {
      id: "model",
      category: "model",
      currentValue: "openai/gpt-5",
      options: [
        {
          name: "OpenAI",
          options: [{ value: "openai/gpt-5", name: "GPT-5" }],
        },
        { value: "opencode/big-pickle", name: "Big Pickle" },
      ],
    },
    {
      id: "effort",
      category: "thought_level",
      currentValue: "high",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
  ];
  expect(configOptionsOf(raw)).toHaveLength(2);
  expect(modelOptionOf(raw)).toMatchObject({
    id: "model",
    currentValue: "openai/gpt-5",
    values: ["openai/gpt-5", "opencode/big-pickle"],
  });
  expect(effortOptionOf(raw)).toMatchObject({
    id: "effort",
    currentValue: "high",
    values: ["low", "high"],
  });
});

test("mcpServersOf and promptBlocksOf format ACP payloads", () => {
  expect(
    mcpServersOf([{ name: "niwa", command: "/bin/niwa", args: ["mcp"], env: { NIWA_ID: "1" } }]),
  ).toEqual([
    { name: "niwa", command: "/bin/niwa", args: ["mcp"], env: [{ name: "NIWA_ID", value: "1" }] },
  ]);

  expect(promptBlocksOf([{ text: "hello" }])).toEqual([{ type: "text", text: "hello" }]);
  expect(promptBlocksOf([{ text: "" }], [{ type: "image", data: "AA==", mimeType: "image/png" }])).toEqual([
    { type: "image", data: "AA==", mimeType: "image/png" },
  ]);
});

test("extractTurnUsage maps ACP usage fields and contextWindow", () => {
  expect(
    extractTurnUsage(
      {
        inputTokens: 100,
        outputTokens: 50,
        cachedReadTokens: 20,
        cachedWriteTokens: 10,
        thoughtTokens: 5,
        totalTokens: 150,
        costUsd: 0.012,
      },
      200_000,
      "openai/gpt-5",
    ),
  ).toEqual({
    input: 100,
    output: 50,
    cachedRead: 20,
    cachedWrite: 10,
    thought: 5,
    total: 150,
    contextWindow: 200_000,
    costUsd: 0.012,
    model: modelName("openai/gpt-5"),
    scope: "turn",
  });
  expect(extractTurnUsage({})).toBeUndefined();
});

test("permissionAsk exposes only once-only options and policyOutcome maps allow/deny safely", () => {
  const params = {
    sessionId: "ses_1",
    toolCall: { toolCallId: "c1", title: "bash", kind: "execute", rawInput: { command: "ls" } },
    options: [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
      { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
      { optionId: "reject_always", name: "Reject always", kind: "reject_always" },
    ],
  };

  const ask = permissionAsk(params);
  if (ask.question.kind !== "permission") throw new Error("expected permission question");
  expect(ask.question.options.map((o) => o.flavor)).toEqual(["allow_once", "reject_once"]);
  const allow = optionOfFlavor(ask.question, "allow_once")!;
  expect(ask.outcomeOf({ ids: [allow.id] })).toEqual({ outcome: "selected", optionId: "allow_once" });
  expect(ask.outcomeOf({ cancelled: true })).toEqual(CANCELLED);

  expect(policyOutcome(params, "allow")).toEqual({ outcome: "selected", optionId: "allow_once" });
  expect(policyOutcome(params, "deny")).toEqual({ outcome: "selected", optionId: "reject_once" });
  expect(policyOutcome({ options: [{ optionId: "only_always", kind: "allow_always" }] }, "allow")).toEqual(CANCELLED);

  expect(JSON.parse(opencodePermissionEnv("auto"))).toEqual({
    "*": "ask",
    read: "allow",
    edit: "allow",
    glob: "allow",
    grep: "allow",
  });
  expect(JSON.parse(opencodePermissionEnv("full"))).toEqual({ "*": "allow" });
});

test("opencodeRpcFailure and opencodeTurnFailure classify auth, rate-limit, quota, overloaded, context-limit, and box errors", () => {
  expect(
    opencodeRpcFailure({ ok: false, dispatch: "uncertain", code: -32000, error: "Authentication required" }),
  ).toMatchObject({ kind: "auth" });
  expect(
    opencodeRpcFailure({
      ok: false,
      dispatch: "uncertain",
      code: -32001,
      error: "Too many requests",
      data: { status: 429, retryAfterMs: 1500 },
    }),
  ).toMatchObject({ kind: "rate-limit", retryAfterMs: 1500 });
  expect(
    opencodeRpcFailure({ ok: false, dispatch: "uncertain", code: -32002, error: "Insufficient balance for request" }),
  ).toMatchObject({ kind: "quota" });
  expect(
    opencodeRpcFailure({ ok: false, dispatch: "uncertain", code: -32002, error: "HTTP 529 overloaded" }),
  ).toMatchObject({ kind: "overloaded" });
  expect(
    opencodeRpcFailure({ ok: false, dispatch: "uncertain", error: "lost connection" }, "sandbox operation not permitted"),
  ).toMatchObject({ kind: "box-refused" });
  expect(opencodeTurnFailure({ ok: true, result: {} }, "max_tokens")).toMatchObject({ kind: "context-limit" });
});

test("OpenCodeAcpSession rejects incompatible ACP versions and missing resume/load capabilities", async () => {
  const badVersion = await openOpenCode({
    harness: "opencode-test",
    binary: process.execPath,
    args: [FAKE_ACP, "acp"],
    cwd: work,
    mode: "auto",
    env: { FAKE_PROTOCOL_VERSION: "99" },
  });
  try {
    await expect(badVersion.initialize()).rejects.toBeInstanceOf(OpenCodeIncompatible);
  } finally {
    await badVersion.stop();
  }

  const noResumeOrLoad = await openOpenCode({
    harness: "opencode-test",
    binary: process.execPath,
    args: [FAKE_ACP, "acp"],
    cwd: work,
    mode: "auto",
    env: { FAKE_NO_RESUME: "1", FAKE_NO_LOAD: "1" },
  });
  try {
    await expect(noResumeOrLoad.initialize()).rejects.toBeInstanceOf(OpenCodeIncompatible);
  } finally {
    await noResumeOrLoad.stop();
  }
});

test("OpenCodeAcpSession falls back to session/load when resume is not advertised and ignores replay text", async () => {
  const wire = await openOpenCode({
    harness: "opencode-test",
    binary: process.execPath,
    args: [FAKE_ACP, "acp"],
    cwd: work,
    mode: "auto",
    env: { FAKE_NO_RESUME: "1", FAKE_NO_CLOSE: "1" },
  });
  try {
    await wire.initialize();
    expect(wire.supportsResume).toBe(false);
    expect(wire.supportsLoad).toBe(true);
    expect(wire.supportsClose).toBe(false);

    await wire.open({ model: "openai/gpt-5", effort: "high" }, "ses_existing");
    expect(wire.nativeId).toBe("ses_existing");
    expect(wire.currentModel).toBe("openai/gpt-5");
    expect(wire.currentEffort).toBe("high");
    expect(wire.text).toBe("");

    await expect(wire.setModel("nonexistent/model")).rejects.toBeInstanceOf(OpenCodeRequestFailed);
    await expect(wire.setEffort("ultra")).rejects.toBeInstanceOf(OpenCodeRequestFailed);
  } finally {
    await wire.close();
  }
});
