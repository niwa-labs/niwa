// Session Goal exposure over MCP: the four operator actions and optional goal on start/turn,
// the verbatim commandCheck full output reference, and grant-scoped exposure for worker sessions.

import { afterEach, describe, expect, test } from "bun:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { PluginName } from "@niwa-labs/core";

import { createMcpServer } from "../src/index.ts";
import type { McpServerOptions } from "../src/index.ts";
import { declared, FakeHost } from "./fake-host.ts";

const pluginName = (name: string): PluginName => name as PluginName;
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => {});
});

const GOAL_TOOL_NAMES = [
  "session_goal_clear",
  "session_goal_create",
  "session_goal_get",
  "session_goal_patch",
];

const GOAL_INPUT = {
  type: "object",
  properties: { session: { type: "string" } },
  required: ["session"],
};

function sessionGoalHost(): FakeHost {
  const host = new FakeHost();
  host.digest = "goal-v1";
  host.actions = [
    declared(
      "session.goal.get",
      GOAL_INPUT,
      { effect: "read", plugin: pluginName("sessions") },
    ),
    declared(
      "session.goal.create",
      {
        type: "object",
        properties: {
          session: { type: "string" },
          objective: { type: "string" },
          tokenBudget: { type: ["integer", "null"] },
          turnBudget: { type: ["integer", "null"] },
          timeBudgetSeconds: { type: ["integer", "null"] },
          verifyCommand: { type: ["string", "null"] },
          verifyTimeoutSeconds: { type: ["integer", "null"] },
          verificationMode: { type: ["string", "null"] },
          deferKickoff: { type: "boolean" },
        },
        required: ["session", "objective"],
      },
      { effect: "write", recovery: "repeat-with-key", plugin: pluginName("sessions") },
    ),
    declared(
      "session.goal.patch",
      {
        type: "object",
        properties: {
          session: { type: "string" },
          status: { type: "string" },
          objective: { type: "string" },
          tokenBudget: { type: ["integer", "null"] },
          turnBudget: { type: ["integer", "null"] },
          timeBudgetSeconds: { type: ["integer", "null"] },
          verifyCommand: { type: ["string", "null"] },
          verifyTimeoutSeconds: { type: ["integer", "null"] },
          verificationMode: { type: ["string", "null"] },
        },
        required: ["session"],
      },
      { effect: "write", recovery: "repeat-with-key", plugin: pluginName("sessions") },
    ),
    declared(
      "session.goal.clear",
      GOAL_INPUT,
      { effect: "write", recovery: "repeat", plugin: pluginName("sessions") },
    ),
    declared(
      "session.start",
      {
        type: "object",
        properties: {
          harness: { type: "string" },
          prompt: { type: "string" },
          goal: { type: "object" },
        },
        required: ["prompt"],
      },
      { effect: "write", plugin: pluginName("sessions") },
    ),
    declared(
      "session.turn-send",
      {
        type: "object",
        properties: {
          session: { type: "string" },
          message: { type: "string" },
          goal: { type: "object" },
        },
        required: ["session", "message"],
      },
      { effect: "write", plugin: pluginName("sessions") },
    ),
  ];
  return host;
}

async function connectMcp(host: FakeHost, options: Partial<McpServerOptions> = {}) {
  const mcp = createMcpServer({ home: "/fake", connect: host.connect, refreshMs: 600_000, ...options });
  const client = new Client({ name: "goal-actions-test", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);
  closers.push(async () => {
    await client.close();
    await mcp.close();
  });
  return { mcp, client };
}

function lastCall(host: FakeHost): { action: string; input: unknown } {
  const call = host.calls.at(-1);
  return { action: call?.action ?? "", input: call?.input };
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.find((part) => part.type === "text")?.text ?? "";
}

async function toolNames(client: Client): Promise<string[]> {
  const listed = await client.listTools();
  return listed.tools.map((tool) => tool.name).sort();
}

describe("Session Goal actions on MCP", () => {
  test("operator MCP exposes the four goal actions with read/write hints and passes inputs through", async () => {
    const host = sessionGoalHost();
    host.answers.set("session.goal.get", () => ({
      goal: {
        goalId: "g-1",
        sessionId: "s-1",
        objective: "Ship",
        status: "active",
        statusReason: null,
        createdAt: 1,
        updatedAt: 2,
        tokensUsed: 10,
        turnsUsed: 1,
        timeUsedSeconds: 5,
        tokenBudget: null,
        turnBudget: 10,
        timeBudgetSeconds: 600,
        verifyCommand: "bun test",
        verifyTimeoutSeconds: 120,
        verificationMode: "evaluator",
        lastVerification: {
          backend: "command",
          verdict: "not_met",
          reason: "tests failed",
          missing: [],
          notMetStreak: 1,
          at: 3,
          commandCheck: {
            command: "bun test",
            exitCode: 1,
            timedOut: false,
            durationMs: 12,
            passed: false,
            outputExcerpt: "FAIL first lines only",
            fullOutputRef: "artifact:goal/output?x=1&y=2",
            totalBytes: 8192,
            readHint: "niwa records read artifact:goal/output?x=1&y=2",
            readFull: "niwa records read artifact:goal/output?x=1&y=2",
          },
        },
        hasKickoffAttachments: false,
        executionWait: null,
      },
    }));
    host.answers.set("session.goal.create", (input) => ({ goal: { goalId: "g-2", ...(input as object) } }));
    host.answers.set("session.goal.patch", (input) => ({ goal: { goalId: "g-1", ...(input as object) } }));
    host.answers.set("session.goal.clear", () => ({ cleared: true }));
    host.answers.set("session.start", (input) => ({ session: "s-1", ref: "fake s-1", input }));
    host.answers.set("session.turn-send", (input) => ({
      handle: { session: "s-1", operation: "op-1", turn: 1 },
      receipt: { status: "started" },
      input,
    }));

    const { client } = await connectMcp(host, { catalog: "direct" });
    const tools = await client.listTools();
    const byName = new Map(tools.tools.map((tool) => [tool.name, tool]));
    expect([...byName.keys()].filter((name) => name.startsWith("session_goal_")).sort()).toEqual(GOAL_TOOL_NAMES);
    expect(byName.get("session_goal_get")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("session_goal_create")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("session_goal_patch")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("session_goal_clear")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("session_goal_create")?.annotations?.idempotentHint).toBeUndefined();

    const read = await client.callTool({ name: "session_goal_get", arguments: { session: "s-1" } });
    const readText = textOf(read);
    expect(lastCall(host)).toEqual({ action: "session.goal.get", input: { session: "s-1" } });
    // The full output reference and its size survive the MCP result verbatim (never silently truncated).
    expect(readText).toContain("artifact:goal/output?x=1&y=2");
    expect(readText).toContain("8192");
    expect(readText).toContain("niwa records read artifact:goal/output?x=1&y=2");
    expect(readText).toContain("FAIL first lines only");

    await client.callTool({
      name: "session_goal_create",
      arguments: {
        session: "s-1",
        objective: "Finish the goal",
        turnBudget: 20,
        timeBudgetSeconds: 3600,
        verifyCommand: "bun test",
        verifyTimeoutSeconds: 90,
        verificationMode: "subagent",
      },
    });
    expect(lastCall(host)).toEqual({
      action: "session.goal.create",
      input: {
        session: "s-1",
        objective: "Finish the goal",
        turnBudget: 20,
        timeBudgetSeconds: 3600,
        verifyCommand: "bun test",
        verifyTimeoutSeconds: 90,
        verificationMode: "subagent",
      },
    });

    await client.callTool({
      name: "session_goal_patch",
      arguments: { session: "s-1", status: "paused", turnBudget: null },
    });
    expect(lastCall(host)).toEqual({
      action: "session.goal.patch",
      input: { session: "s-1", status: "paused", turnBudget: null },
    });

    const cleared = await client.callTool({ name: "session_goal_clear", arguments: { session: "s-1" } });
    expect(textOf(cleared)).toContain('"cleared":true');
    expect(lastCall(host)).toEqual({ action: "session.goal.clear", input: { session: "s-1" } });
  });

  test("goal options on start and turn pass through MCP unchanged", async () => {
    const host = sessionGoalHost();
    host.answers.set("session.start", (input) => ({ session: "s-1", ref: "fake s-1", input }));
    host.answers.set("session.turn-send", (input) => ({
      handle: { session: "s-1", operation: "op-1", turn: 1 },
      receipt: { status: "started" },
      input,
    }));
    const { client } = await connectMcp(host, { catalog: "direct" });

    const startGoal = { objective: "Finish", turnBudget: 15, timeBudgetSeconds: 1800 };
    const started = await client.callTool({
      name: "session_start",
      arguments: { harness: "mcode", prompt: "work", goal: startGoal },
    });
    expect(started.isError).toBeFalsy();
    expect(host.calls.at(-1)?.input).toEqual({
      harness: "mcode",
      prompt: "work",
      goal: startGoal,
    });

    const turnGoal = { objective: "Follow-up", verifyCommand: "bun test", verificationMode: "evaluator" };
    const sent = await client.callTool({
      name: "session_turn_send",
      arguments: { session: "s-1", message: "continue", goal: turnGoal },
    });
    expect(sent.isError).toBeFalsy();
    expect(host.calls.at(-1)?.input).toEqual({ session: "s-1", message: "continue", goal: turnGoal });
  });

  test("a worker session granted only goal.get sees no self-goal mutation tools, and an empty visible list has none", async () => {
    const host = sessionGoalHost();
    // A managed worker session's grant narrows the catalog through `visible`.
    const worker = await connectMcp(host, { catalog: "direct", visible: ["session.goal.get"] });
    expect(await toolNames(worker.client)).toEqual(["session_goal_get"]);

    // A session with its default empty visible list (no actions) sees no tools at all.
    const empty = await connectMcp(host, { catalog: "direct", visible: [] });
    expect(await toolNames(empty.client)).toEqual([]);

    // The operator MCP catalog without a visible list keeps all four goal actions.
    const operator = await connectMcp(host, { catalog: "direct" });
    expect(await toolNames(operator.client)).toEqual([
      ...GOAL_TOOL_NAMES,
      "session_start",
      "session_turn_send",
    ]);
  });

  test("goal tools also appear through the progressive search catalog", async () => {
    const host = sessionGoalHost();
    const { client } = await connectMcp(host, { catalog: "search" });
    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toContain("tool_search");
    const searched = await client.callTool({
      name: "tool_search",
      arguments: { query: "session goal" },
    });
    const found = textOf(searched);
    expect(found).toContain("session.goal.get");
    expect(found).toContain("session.goal.create");
    expect(found).toContain("session.goal.patch");
    expect(found).toContain("session.goal.clear");
  });
});
