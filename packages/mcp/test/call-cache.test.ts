import { afterEach, expect, test } from "bun:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { HostError } from "@niwa-labs/client";

import { createMcpServer } from "../src/index.ts";
import { declared, FakeHost, until } from "./fake-host.ts";

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => {});
});

async function connectMcp(host: FakeHost) {
  const mcp = createMcpServer({ home: "/fake", connect: host.connect, refreshMs: 600_000, catalog: "direct" });
  const client = new Client({ name: "cache-test", version: "0.1.0" });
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

test("MCP callTool reuses the cached catalog without calling describe() on every call", async () => {
  const host = new FakeHost();
  host.actions = [declared("demo.ping"), declared("demo.echo", { type: "object", properties: { msg: { type: "string" } } })];
  host.answers.set("demo.ping", () => ({ pong: true }));
  host.answers.set("demo.echo", (input) => ({ echoed: input }));

  const { client } = await connectMcp(host);
  await until(() => host.subscriptions.length === 1, "watch subscription to settle");

  await client.listTools();
  const describedAfterList = host.described;

  for (let i = 0; i < 5; i += 1) {
    const res = await client.callTool({ name: "demo_ping", arguments: {} });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(textOf(res))).toEqual({ pong: true });
  }
  const echoRes = await client.callTool({ name: "demo_echo", arguments: { msg: "hi" } });
  expect(echoRes.isError).toBeFalsy();
  expect(JSON.parse(textOf(echoRes))).toEqual({ echoed: { msg: "hi" } });

  // Zero extra describe() IPC round-trips across all 6 tool calls.
  expect(host.described).toBe(describedAfterList);
});

test("MCP callTool refreshes on cache miss for newly registered actions and on listTools", async () => {
  const host = new FakeHost();
  host.actions = [declared("demo.one")];
  host.answers.set("demo.one", () => ({ ok: 1 }));
  host.answers.set("flow.wf-new", () => ({ ok: "flow" }));

  const { client } = await connectMcp(host);
  await until(() => host.subscriptions.length === 1, "watch subscription to settle");

  await client.listTools();
  const describedAfterList = host.described;

  // Add a dynamic action on the host without sending listTools yet.
  host.actions = [declared("demo.one"), declared("flow.wf-new")];

  // First call misses the cached catalog -> refreshes describe() once and succeeds.
  const firstFlow = await client.callTool({ name: "flow_wf_new", arguments: {} });
  expect(firstFlow.isError).toBeFalsy();
  expect(JSON.parse(textOf(firstFlow))).toEqual({ ok: "flow" });
  expect(host.described).toBe(describedAfterList + 1);

  // Subsequent call hits the refreshed cache with zero additional describe() calls.
  const secondFlow = await client.callTool({ name: "flow_wf_new", arguments: {} });
  expect(secondFlow.isError).toBeFalsy();
  expect(host.described).toBe(describedAfterList + 1);

  // Calling a genuinely nonexistent tool refreshes once and returns an error.
  const missing = await client.callTool({ name: "no_such_tool", arguments: {} });
  expect(missing.isError).toBe(true);
  expect(textOf(missing)).toContain('there is no tool "no_such_tool"');
  expect(host.described).toBe(describedAfterList + 2);

  // If a cached action is later uninstalled on the host and returns UnknownAction, cache invalidates.
  host.actions = [declared("demo.one")];
  host.answers.set("flow.wf-new", () => {
    throw new HostError('unknown action "flow.wf-new"', "UnknownAction");
  });
  const removedFirst = await client.callTool({ name: "flow_wf_new", arguments: {} });
  expect(removedFirst.isError).toBe(true);
  const describedBeforeRetry = host.described;

  const removedSecond = await client.callTool({ name: "flow_wf_new", arguments: {} });
  expect(removedSecond.isError).toBe(true);
  expect(textOf(removedSecond)).toContain('there is no tool "flow_wf_new"');
  expect(host.described).toBe(describedBeforeRetry + 1);
});
