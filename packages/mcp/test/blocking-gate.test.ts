// Tests for default-OFF gating of blocking / long-wait actions on MCP, opt-in `allowBlocking`,
// explicit `visible` allowlists (e.g. bound Swarm worker park protocol), and CLI-first guidance.

import { afterEach, describe, expect, test } from "bun:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { PluginName } from "@niwa-labs/core";
import {
  MCP_ALLOW_BLOCKING_ENV,
  TOOL_CALL,
  TOOL_SEARCH,
  createMcpServer,
} from "../src/index.ts";
import type { McpServerOptions, ToolSearchResult } from "../src/index.ts";
import { declared, FakeHost } from "./fake-host.ts";

const pluginName = (name: string): PluginName => name as PluginName;

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => {});
});

async function connectMcp(host: FakeHost, options: Partial<McpServerOptions> = {}) {
  const mcp = createMcpServer({ home: "/fake", connect: host.connect, refreshMs: 600_000, ...options });
  const client = new Client({ name: "blocking-gate-test", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);
  closers.push(async () => {
    await client.close();
    await mcp.close();
  });
  return { mcp, client };
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.find((part) => part.type === "text")?.text ?? "";
}

function hostWithMixedActions(): FakeHost {
  const host = new FakeHost();
  host.digest = "mixed-v1";
  host.plugins = [
    { name: pluginName("sessions"), summary: "Start, control, read, and search agent sessions", skill: "niwa" },
    { name: pluginName("workflow"), summary: "Run and inspect durable workflows", skill: "niwa-workflows" },
    { name: pluginName("tasks"), summary: "Tracked tasks and typed outcomes" },
    { name: pluginName("swarm"), summary: "Multi-agent swarm message board", skill: "niwa-swarm" },
    { name: pluginName("custom"), summary: "Custom plugin actions" },
  ];
  host.actions = [
    declared(
      "session.start",
      { type: "object", properties: { harness: { type: "string" }, prompt: { type: "string" }, waitMs: { type: "integer" } } },
      { effect: "write", plugin: pluginName("sessions") },
    ),
    declared(
      "session.send",
      { type: "object", properties: { session: { type: "string" }, message: { type: "string" } } },
      { effect: "write", plugin: pluginName("sessions") },
    ),
    declared(
      "session.read",
      { type: "object", properties: { session: { type: "string" } } },
      { effect: "read", plugin: pluginName("sessions") },
    ),
    declared(
      "session.turn-wait",
      { type: "object", properties: { session: { type: "string" }, operation: { type: "string" }, timeoutMs: { type: "integer" } } },
      { effect: "read", blocking: true, plugin: pluginName("sessions") },
    ),
    declared(
      "session.turn-wait-many",
      { type: "object", properties: { handles: { type: "array" }, until: { type: "string" } } },
      { effect: "read", blocking: true, plugin: pluginName("sessions") },
    ),
    declared(
      "session.turn",
      { type: "object", properties: { session: { type: "string" }, prompt: { type: "string" } } },
      { effect: "write", blocking: true, plugin: pluginName("sessions") },
    ),
    declared(
      "session.ask",
      { type: "object", properties: { session: { type: "string" }, prompt: { type: "string" } } },
      { effect: "write", blocking: true, plugin: pluginName("sessions") },
    ),
    declared(
      "session.ask-and-wait",
      { type: "object", properties: { session: { type: "string" }, message: { type: "string" } } },
      { effect: "write", blocking: true, plugin: pluginName("sessions") },
    ),
    declared(
      "workflow.start",
      { type: "object", properties: { file: { type: "string" }, wait: { type: "boolean" } } },
      { effect: "record", plugin: pluginName("workflow") },
    ),
    declared(
      "workflow.wait",
      { type: "object", properties: { run: { type: "string" }, timeoutMs: { type: "integer" } } },
      { effect: "read", blocking: true, plugin: pluginName("workflow") },
    ),
    declared(
      "task.get",
      { type: "object", properties: { id: { type: "string" } } },
      { effect: "read", plugin: pluginName("tasks") },
    ),
    declared(
      "task.result",
      { type: "object", properties: { task: { type: "string" } } },
      { effect: "read", blocking: true, plugin: pluginName("tasks") },
    ),
    // Plugin `.wait` action without explicit `blocking` field (convention fallback).
    declared(
      "swarm.status",
      { type: "object", properties: { mission: { type: "string" } } },
      { effect: "read", plugin: pluginName("swarm") },
    ),
    declared(
      "swarm.wait",
      { type: "object", properties: { mission: { type: "string" }, since: { type: "integer" }, channel: { type: "string" } } },
      { effect: "read", plugin: pluginName("swarm") },
    ),
    // Custom plugin declarative `blocking: true` and explicit `blocking: false` opt-out.
    declared(
      "custom.await-job",
      { type: "object", properties: { job: { type: "string" } } },
      { effect: "read", blocking: true, plugin: pluginName("custom") },
    ),
    declared(
      "custom.wait",
      { type: "object", properties: {} },
      { effect: "read", blocking: false, plugin: pluginName("custom") },
    ),
  ];
  return host;
}

const GATED_ACTIONS = [
  "session.turn-wait",
  "session.turn-wait-many",
  "session.turn",
  "session.ask",
  "session.ask-and-wait",
  "workflow.wait",
  "task.result",
  "swarm.wait",
  "custom.await-job",
] as const;

describe("Default-OFF gating of blocking wait actions on MCP", () => {
  test("hides all blocking actions in search and direct modes by default and emits CLI guidance in instructions", async () => {
    const host = hostWithMixedActions();

    // Search mode (default for full catalogs)
    const searchConn = await connectMcp(host, { catalog: "search" });
    const searchInstructions = searchConn.client.getInstructions() ?? "";
    expect(searchInstructions).toContain("niwa wait");
    expect(searchInstructions).toContain("disabled on MCP by default");

    const browse = JSON.parse(
      textOf(await searchConn.client.callTool({ name: TOOL_SEARCH, arguments: { limit: 30 } })),
    ) as ToolSearchResult;
    const foundNames = browse.tools.map((t) => t.action);
    for (const gated of GATED_ACTIONS) {
      expect(foundNames).not.toContain(gated);
    }
    expect(foundNames).toContain("session.start");
    expect(foundNames).toContain("session.send");
    expect(foundNames).toContain("workflow.start");
    expect(foundNames).toContain("task.get");
    expect(foundNames).toContain("swarm.status");
    // Explicit `blocking: false` opts out of `.wait` naming fallback.
    expect(foundNames).toContain("custom.wait");

    // Exact-name search for gated actions finds none of them.
    const exactGated = JSON.parse(
      textOf(
        await searchConn.client.callTool({
          name: TOOL_SEARCH,
          arguments: { query: "session.turn-wait workflow.wait swarm.wait task.result" },
        }),
      ),
    ) as ToolSearchResult;
    for (const gated of GATED_ACTIONS) {
      expect(exactGated.tools.map((t) => t.action)).not.toContain(gated);
    }

    // Direct mode also omits every blocking action from tools/list.
    const directConn = await connectMcp(host, { catalog: "direct" });
    const listed = await directConn.client.listTools();
    const directNames = listed.tools.map((t) => t.name);
    expect(directNames).toContain("session_start");
    expect(directNames).toContain("custom_wait");
    expect(directNames).not.toContain("session_turn_wait");
    expect(directNames).not.toContain("session_turn_wait_many");
    expect(directNames).not.toContain("session_turn");
    expect(directNames).not.toContain("session_ask");
    expect(directNames).not.toContain("session_ask_and_wait");
    expect(directNames).not.toContain("workflow_wait");
    expect(directNames).not.toContain("task_result");
    expect(directNames).not.toContain("swarm_wait");
    expect(directNames).not.toContain("custom_await_job");
  });

  test("rejects gated actions via tool_call and direct callTool with exact CLI wait hints without hitting the host", async () => {
    const host = hostWithMixedActions();
    const { client: searchClient } = await connectMcp(host, { catalog: "search" });
    const { client: directClient } = await connectMcp(host, { catalog: "direct" });

    const cases: Array<{ name: string; args: Record<string, unknown>; expectedHint: string }> = [
      {
        name: "session.turn-wait",
        args: { session: "s-abc", operation: "op-1" },
        expectedHint: "niwa wait s-abc",
      },
      {
        name: "session_turn_wait_many",
        args: { handles: [{ session: "s-1", operation: "op-1" }, { session: "s-2", operation: "op-2" }], until: "first" },
        expectedHint: "niwa wait s-1 s-2",
      },
      {
        name: "session.ask",
        args: { session: "s-abc", prompt: "status?" },
        expectedHint: "niwa wait s-abc",
      },
      {
        name: "session.turn",
        args: { session: "s-abc", prompt: "go" },
        expectedHint: "session.send",
      },
      {
        name: "workflow.wait",
        args: { run: "run-999" },
        expectedHint: "niwa wait run-999",
      },
      {
        name: "swarm.wait",
        args: { mission: "m_42", since: 7, channel: "build" },
        expectedHint: "niwa wait m_42 --cursor 7 --channel build",
      },
      {
        name: "task.result",
        args: { task: "task-777" },
        expectedHint: "niwa --json task.result --task task-777",
      },
      {
        name: "custom.await-job",
        args: { job: "j-1" },
        expectedHint: "niwa --json custom.await-job",
      },
    ];

    for (const c of cases) {
      const viaSearch = await searchClient.callTool({
        name: TOOL_CALL,
        arguments: { name: c.name, arguments: c.args },
      });
      expect(viaSearch.isError).toBe(true);
      const err = textOf(viaSearch);
      expect(err).toContain("disabled on MCP by default");
      expect(err).toContain(c.expectedHint);
      expect(err).toContain("--allow-blocking");
      expect(err).toContain(MCP_ALLOW_BLOCKING_ENV);
    }

    // Direct tool call by tool name is also rejected with the same CLI hint.
    const directDenied = await directClient.callTool({
      name: "workflow_wait",
      arguments: { run: "run-direct" },
    });
    expect(directDenied.isError).toBe(true);
    expect(textOf(directDenied)).toContain("niwa wait run-direct");

    // Host was never called for any blocked invocation (only background watch `niwa.records.read` may run).
    expect(host.calls.filter((call) => call.action !== "niwa.records.read")).toHaveLength(0);
  });

  test("allowBlocking: true exposes and executes all blocking actions and omits the disabled-blocking instruction", async () => {
    const host = hostWithMixedActions();
    host.answers.set("workflow.wait", () => ({ run: "run-1", state: "finished" }));
    host.answers.set("swarm.wait", () => ({ mission: "m_1", state: "messages", items: [{ seq: 1 }], through: 1, head: 1, more: false }));
    host.answers.set("task.result", () => ({ task: "task-1", outcome: { status: "result", result: "ok" } }));

    const { client } = await connectMcp(host, { catalog: "search", allowBlocking: true });
    expect(client.getInstructions() ?? "").not.toContain("disabled on MCP by default");

    const browse = JSON.parse(
      textOf(await client.callTool({ name: TOOL_SEARCH, arguments: { limit: 30 } })),
    ) as ToolSearchResult;
    const names = browse.tools.map((t) => t.action);
    for (const gated of GATED_ACTIONS) {
      expect(names).toContain(gated);
    }

    const wfRes = await client.callTool({
      name: TOOL_CALL,
      arguments: { name: "workflow.wait", arguments: { run: "run-1", timeoutMs: 5_000 } },
    });
    expect(wfRes.isError).toBeFalsy();
    expect(JSON.parse(textOf(wfRes))).toEqual({ run: "run-1", state: "finished" });

    const taskRes = await client.callTool({
      name: TOOL_CALL,
      arguments: { name: "task.result", arguments: { task: "task-1" } },
    });
    expect(taskRes.isError).toBeFalsy();
    expect(JSON.parse(textOf(taskRes))).toEqual({ task: "task-1", outcome: { status: "result", result: "ok" } });
  });

  test("explicit visible allowlists keep bound-member swarm.wait and explicit task.result working even with default allowBlocking=false", async () => {
    const host = hostWithMixedActions();
    host.answers.set("swarm.wait", () => ({ parked: true, endTurn: true, since: 5, rev: 2 }));
    host.answers.set("task.result", () => ({ task: "task-9", outcome: { status: "result", result: "done" } }));

    // Bound Swarm worker MCP server (`visible` explicitly includes `swarm.wait`).
    const swarmWorker = await connectMcp(host, {
      visible: ["swarm.status", "swarm.wait"],
    });
    expect(swarmWorker.client.getInstructions() ?? "").not.toContain("disabled on MCP by default");
    const workerTools = await swarmWorker.client.listTools();
    expect(workerTools.tools.map((t) => t.name)).toEqual(["swarm_status", "swarm_wait"]);

    const parked = await swarmWorker.client.callTool({
      name: "swarm_wait",
      arguments: { since: 5 },
    });
    expect(parked.isError).toBeFalsy();
    expect(JSON.parse(textOf(parked))).toEqual({ parked: true, endTurn: true, since: 5, rev: 2 });
    // Bound-member park call must not have timeoutMs injected.
    expect(host.calls.at(-1)?.input).toEqual({ since: 5 });

    // Scoped child session explicitly given `task.result` in `visible`.
    const taskAsker = await connectMcp(host, {
      visible: ["task.get", "task.result"],
    });
    const askerTools = await taskAsker.client.listTools();
    expect(askerTools.tools.map((t) => t.name)).toEqual(["task_get", "task_result"]);
    const got = await taskAsker.client.callTool({ name: "task_result", arguments: { task: "task-9" } });
    expect(got.isError).toBeFalsy();
    expect(JSON.parse(textOf(got))).toEqual({ task: "task-9", outcome: { status: "result", result: "done" } });
  });

  test("inline waitMs on session.start stays capped in default mode and hints CLI `niwa wait` without suggesting disabled MCP actions", async () => {
    const host = hostWithMixedActions();
    host.answers.set("session.start", () => ({
      session: "s-55",
      handle: { session: "s-55", operation: "op-55", turn: 1 },
      result: { status: "timed-out" },
    }));

    const { client } = await connectMcp(host, { catalog: "search", waitCapMs: 2_000 });
    const res = JSON.parse(
      textOf(
        await client.callTool({
          name: TOOL_CALL,
          arguments: { name: "session.start", arguments: { harness: "codex", prompt: "hi", waitMs: 90_000 } },
        }),
      ),
    ) as Record<string, unknown>;
    expect(host.calls.at(-1)?.input).toMatchObject({ waitMs: 2_000 });
    expect(res).toMatchObject({
      session: "s-55",
      status: "still-running",
      waitedMs: 2_000,
      requestedWaitMs: 90_000,
    });
    expect(String(res["hint"])).toContain("niwa wait s-55");
    expect(String(res["hint"])).not.toContain("call session.start again");
  });
});
