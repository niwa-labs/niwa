import { expect, test } from "bun:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { HostError } from "@niwa-labs/client";
import { actionName } from "@niwa-labs/core";
import type { ActionDescription } from "@niwa-labs/core";

import { createMcpServer } from "../src/index.ts";
import { FakeHost } from "./fake-host.ts";

const actions: ActionDescription[] = [
  {
    name: actionName("demo.write"),
    description: "Write action taking cwd.",
    input: { type: "object", properties: { cwd: { type: "string" }, label: { type: "string" } } },
    output: { type: "object" },
    recovery: "repeat",
    effect: "write",
    world: "local",
  },
  {
    name: actionName("demo.list"),
    description: "Read action taking optional cwd filter.",
    input: { type: "object", properties: { cwd: { type: "string" } } },
    output: { type: "object" },
    recovery: "repeat",
    effect: "read",
    world: "local",
  },
  {
    name: actionName("demo.fail"),
    description: "Failing action.",
    input: { type: "object", properties: { kind: { type: "string" } } },
    output: { type: "object" },
    recovery: "repeat",
    effect: "write",
    world: "local",
  },
];

async function connectPair() {
  const host = new FakeHost();
  host.actions = actions;
  host.answers.set("demo.write", (input) => ({ received: input }));
  host.answers.set("demo.list", (input) => ({ received: input }));
  host.answers.set("demo.fail", (input) => {
    const kind = (input as { kind?: string }).kind;
    if (kind === "denied") {
      throw new HostError("access denied", "DeniedError", { grant: "g-1", missing: "call:demo.fail" });
    }
    if (kind === "refusal") {
      throw new HostError("prompt required", "empty-prompt");
    }
    if (kind === "hints") {
      throw new HostError("sandbox blocked read", "InputNotSent", undefined, [
        { op: "read", target: "/secret", why: "not-granted", fix: 'allow: [{ read: "/secret" }]' },
      ]);
    }
    throw new HostError("plain error", "Error");
  });
  const mcp = createMcpServer({ home: "/fake", connect: host.connect, catalog: "direct" });
  const client = new Client({ name: "test", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await mcp.close();
    },
  };
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.find((part) => part.type === "text")?.text ?? "";
}

test("MCP auto-fills cwd for non-read actions and leaves read filter actions untouched", async () => {
  const pair = await connectPair();
  try {
    const writeAuto = await pair.client.callTool({ name: "demo_write", arguments: { label: "a" } });
    expect(writeAuto.isError).toBeFalsy();
    expect(JSON.parse(textOf(writeAuto))).toEqual({ received: { label: "a", cwd: process.cwd() } });

    const writeExplicit = await pair.client.callTool({ name: "demo_write", arguments: { cwd: "/explicit" } });
    expect(JSON.parse(textOf(writeExplicit))).toEqual({ received: { cwd: "/explicit" } });

    const readNoFilter = await pair.client.callTool({ name: "demo_list", arguments: {} });
    expect(readNoFilter.isError).toBeFalsy();
    expect(JSON.parse(textOf(readNoFilter))).toEqual({ received: {} });
  } finally {
    await pair.close();
  }
});

test("MCP errorText preserves DeniedError format and surfaces meaningful code and diagnostic hints", async () => {
  const pair = await connectPair();
  try {
    const denied = await pair.client.callTool({ name: "demo_fail", arguments: { kind: "denied" } });
    expect(denied.isError).toBe(true);
    expect(textOf(denied)).toBe(`access denied\n${JSON.stringify({ denied: { grant: "g-1", missing: "call:demo.fail" } })}`);

    const refusal = await pair.client.callTool({ name: "demo_fail", arguments: { kind: "refusal" } });
    expect(refusal.isError).toBe(true);
    expect(textOf(refusal)).toBe(`prompt required\n${JSON.stringify({ code: "empty-prompt" })}`);

    const hinted = await pair.client.callTool({ name: "demo_fail", arguments: { kind: "hints" } });
    expect(hinted.isError).toBe(true);
    expect(textOf(hinted)).toBe(
      `sandbox blocked read\n${JSON.stringify({
        code: "InputNotSent",
        hints: [{ op: "read", target: "/secret", why: "not-granted", fix: 'allow: [{ read: "/secret" }]' }],
      })}`,
    );

    const plain = await pair.client.callTool({ name: "demo_fail", arguments: { kind: "plain" } });
    expect(plain.isError).toBe(true);
    expect(textOf(plain)).toBe("plain error");
  } finally {
    await pair.close();
  }
});
