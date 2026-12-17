// Regression & equivalence tests for MCP lean catalog discovery, exact multi-name resolution,
// cross-tool $defs deduplication, versioned catalog/BM25 caching, and smart MCP wait ceiling.

import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv-provider.js";

import {
  Address,
  QuestionSchema,
  compactJsonSchema,
  toJsonSchema,
} from "@niwa-labs/core";
import type { JsonSchema, PluginName } from "@niwa-labs/core";

import {
  DEFAULT_MCP_WAIT_CAP_MS,
  MCP_WAIT_CAP_ENV,
  TOOL_CALL,
  TOOL_SEARCH,
  TOOL_SEARCH_SCHEMA_HINT,
  createMcpServer,
  resolveMcpWaitCapMs,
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
  const client = new Client({ name: "mcp-lean-test", version: "0.1.0" });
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

function ajvAccepts(schema: JsonSchema, value: unknown): boolean {
  return new AjvJsonSchemaValidator().getValidator(schema as Record<string, unknown>)(value).valid;
}

describe("Ajv JSON Schema equivalence after compactJsonSchema and cross-tool $defs dedup", () => {
  test("Ajv accepts and rejects identical inputs on raw vs compacted tricky schemas", () => {
    const schemaZod = z.strictObject({
      title: z.string().min(1),
      description: z.string(),
      $schema: z.string(),
      propertyNames: z.string(),
      kind: z.literal("doc"),
      mode: z.enum(["a", "b"]),
      from: Address.describe("Sender"),
      to: Address.describe("Recipient"),
      question: QuestionSchema.describe("Question"),
      meta: z.record(z.string(), z.string()),
    });

    const raw = toJsonSchema(schemaZod, "input");
    const compacted = compactJsonSchema(raw);

    const valid = {
      title: "Spec",
      description: "Details",
      $schema: "https://example.test/s",
      propertyNames: "prop-val",
      kind: "doc",
      mode: "a",
      from: { kind: "owner" },
      to: { kind: "session", session: "s-1" },
      question: { kind: "choice", prompt: "Pick", options: [{ id: "o1", label: "One" }] },
      meta: { env: "test" },
    };

    const samples: unknown[] = [
      valid,
      { ...valid, mode: "b", question: { kind: "confirm", prompt: "Sure?" } },
      { ...valid, title: "" },
      { ...valid, $schema: 42 },
      { ...valid, propertyNames: false },
      { ...valid, kind: "other" },
      { ...valid, mode: "c" },
      { ...valid, from: { kind: "bogus" } },
      { ...valid, question: { kind: "choice", prompt: "Pick", options: [] } },
      { ...valid, meta: { env: 123 } },
      { ...valid, extra: true },
      {},
    ];

    for (const sample of samples) {
      expect(ajvAccepts(compacted, sample), `Ajv mismatch on ${JSON.stringify(sample)}`).toBe(
        ajvAccepts(raw, sample),
      );
    }

    // Also verify data-position literal `const` containing `$schema` and `propertyNames`.
    const constRaw: JsonSchema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        payload: {
          type: "object",
          const: { $schema: "v1", propertyNames: { type: "string" }, title: "KeepMe" },
        },
      },
      required: ["payload"],
      additionalProperties: false,
    };
    const constCompact = compactJsonSchema(constRaw);
    const constSamples: unknown[] = [
      { payload: { $schema: "v1", propertyNames: { type: "string" }, title: "KeepMe" } },
      { payload: { propertyNames: { type: "string" }, title: "KeepMe" } },
      { payload: { $schema: "v1", title: "KeepMe" } },
      { payload: { $schema: "v2", propertyNames: { type: "string" }, title: "KeepMe" } },
      { payload: "wrong" },
    ];
    for (const sample of constSamples) {
      expect(ajvAccepts(constCompact, sample)).toBe(ajvAccepts(constRaw, sample));
    }
  });
});

describe("tool_search lean discovery, exact multi-name resolution, and $defs dedup", () => {
  function realisticSessionHost(): FakeHost {
    const SessionRef = z.union([
      z.string().min(1),
      z.strictObject({ harness: z.string().min(1), native: z.string().min(1) }),
    ]);

    const host = new FakeHost();
    host.digest = "digest-v1";
    host.plugins = [
      { name: pluginName("sessions"), summary: "Start, control, read, and search agent sessions", skill: "niwa" },
      { name: pluginName("messages"), summary: "Addressed messages across agents and sessions" },
    ];
    host.actions = [
      declared(
        "session.turn-wait",
        toJsonSchema(
          z.object({
            session: SessionRef.describe("Session id (s-...) or {harness, native} from handle"),
            operation: z.string().min(1).describe("Turn operation id from handle"),
            turn: z.number().int().positive().optional().describe("Turn sequence number from handle"),
            timeoutMs: z.number().int().nonnegative().optional().describe("Wait timeout in ms (default 30000)"),
          }),
          "input",
        ),
        {
          description: "Wait for a tracked session turn handle to settle (default 30s; timeout leaves turn running).",
          plugin: pluginName("sessions"),
          effect: "read",
          recovery: "repeat",
        },
      ),
      declared(
        "session.read",
        toJsonSchema(
          z.object({
            session: SessionRef.describe("Session id (s-...) or {harness, native}"),
            mode: z.enum(["digest", "raw", "compact"]).optional().describe("Transcript projection mode"),
            tail: z.number().int().positive().max(200).optional().describe("Last N turns to read"),
            cursor: z.string().min(1).optional().describe("Pagination cursor"),
          }),
          "input",
        ),
        {
          description: "Read a session transcript in digest, compact, or raw mode.",
          plugin: pluginName("sessions"),
          effect: "read",
          recovery: "repeat",
        },
      ),
      declared(
        "session.end",
        toJsonSchema(
          z.object({
            session: SessionRef.describe("Session id (s-...) or {harness, native}"),
            reason: z.string().optional().describe("Optional audit reason for ending session"),
          }),
          "input",
        ),
        {
          description: "Close and clean up a managed agent session.",
          plugin: pluginName("sessions"),
          effect: "write",
          recovery: "repeat",
        },
      ),
      // Heavy sibling session actions that previously polluted BM25 for `session.turn-wait session.read session.end`!
      ...Array.from({ length: 12 }, (_, idx) =>
        declared(
          `session.heavy-${String(idx).padStart(2, "0")}`,
          toJsonSchema(
            z.strictObject({
              session: SessionRef.describe("Target session reference with verbose documentation ".repeat(4)),
              from: Address.describe("Sender address"),
              to: Address.describe("Recipient address"),
              question: QuestionSchema.describe("Structured question payload"),
              extraNotes: z.string().optional().describe("Long documentation ".repeat(12)),
            }),
            "input",
          ),
          {
            description: `Heavy session action ${String(idx)} with large schemas.`,
            plugin: pluginName("sessions"),
            effect: "write",
            recovery: "do-not-repeat",
          },
        ),
      ),
      declared(
        "message.send",
        toJsonSchema(z.strictObject({ from: Address, to: Address, body: z.string().min(1) }), "input"),
        { description: "Send an addressed message.", plugin: pluginName("messages"), effect: "record", recovery: "repeat-with-key" },
      ),
      declared(
        "message.forward",
        toJsonSchema(z.strictObject({ recipient: Address, question: QuestionSchema }), "input"),
        { description: "Forward a question to an address.", plugin: pluginName("messages"), effect: "record", recovery: "repeat-with-key" },
      ),
    ];
    return host;
  }

  test("exact multi-name query `session.turn-wait session.read session.end` returns ONLY those 3 actions in < 1.5 KiB", async () => {
    const host = realisticSessionHost();
    const { client } = await connectMcp(host, { catalog: "search", allowBlocking: true });

    // Space-separated exact action names.
    const res = await client.callTool({
      name: TOOL_SEARCH,
      arguments: { query: "session.turn-wait session.read session.end" },
    });
    expect(res.isError).toBeFalsy();
    const rawText = textOf(res);
    const bytes = Buffer.byteLength(rawText, "utf8");
    const parsed = JSON.parse(rawText) as ToolSearchResult;

    expect(parsed.detail).toBe("signature");
    expect(parsed.total).toBe(3);
    expect(parsed.tools.map((t) => t.action)).toEqual([
      "session.turn-wait",
      "session.read",
      "session.end",
    ]);
    expect(parsed.schemaHint).toBe(TOOL_SEARCH_SCHEMA_HINT);
    expect(parsed.tools.every((t) => typeof t.signature === "string" && t.inputSchema === undefined)).toBe(true);
    expect(bytes).toBeLessThan(1_500);

    // Comma-separated + MCP tool names also resolve in caller order with deduplication.
    const commaRes = JSON.parse(
      textOf(
        await client.callTool({
          name: TOOL_SEARCH,
          arguments: { query: "session_end, session.read, session.turn-wait, session.read" },
        }),
      ),
    ) as ToolSearchResult;
    expect(commaRes.tools.map((t) => t.action)).toEqual([
      "session.end",
      "session.read",
      "session.turn-wait",
    ]);
  });

  test("detail='schema' deduplicates shared $defs across tools and preserves exact Ajv equivalence", async () => {
    const host = realisticSessionHost();
    const { client } = await connectMcp(host, { catalog: "search" });

    const res = await client.callTool({
      name: TOOL_SEARCH,
      arguments: { query: "message.send message.forward", detail: "schema" },
    });
    expect(res.isError).toBeFalsy();
    const rawText = textOf(res);
    const parsed = JSON.parse(rawText) as ToolSearchResult;

    expect(parsed.detail).toBe("schema");
    expect(parsed.tools.map((t) => t.action)).toEqual(["message.send", "message.forward"]);
    expect(parsed.$defs?.["Address"]).toBeDefined();
    // Both tools reference top-level #/$defs/Address instead of duplicating Address inline.
    expect(parsed.tools[0]?.inputSchema?.["$defs"]).toBeUndefined();
    expect(JSON.stringify(parsed.tools[0]?.inputSchema)).toContain("#/$defs/Address");
    expect(JSON.stringify(parsed.tools[1]?.inputSchema)).toContain("#/$defs/Address");

    // Reattaching top-level $defs validates identically to raw Zod schema under Ajv!
    const sendReattached: JsonSchema = {
      ...parsed.tools[0]!.inputSchema!,
      $defs: { ...parsed.$defs, ...((parsed.tools[0]!.inputSchema!["$defs"] as Record<string, JsonSchema>) ?? {}) },
    };
    const sendRaw = toJsonSchema(z.strictObject({ from: Address, to: Address, body: z.string().min(1) }), "input");
    const samples: unknown[] = [
      { from: { kind: "owner" }, to: { kind: "agent", name: "rin" }, body: "hi" },
      { from: { kind: "owner" }, to: { kind: "agent", name: "rin" }, body: "" },
      { from: { kind: "invalid" }, to: { kind: "owner" }, body: "hi" },
    ];
    for (const sample of samples) {
      expect(ajvAccepts(sendReattached, sample)).toBe(ajvAccepts(sendRaw, sample));
    }
  });

  test("reuses versioned catalog and cached BM25 index across unchanged host digest", async () => {
    const host = realisticSessionHost();
    const { client } = await connectMcp(host, { catalog: "search" });

    // Multiple searches reuse the cached BM25 index without extra describe() calls.
    const describedBefore = host.described;
    for (let i = 0; i < 5; i += 1) {
      const out = JSON.parse(
        textOf(await client.callTool({ name: TOOL_SEARCH, arguments: { query: "transcript" } })),
      ) as ToolSearchResult;
      expect(out.tools[0]?.action).toBe("session.read");
    }
    expect(host.described).toBe(describedBefore);

    // Calling listTools while host digest is unchanged reuses the cached catalog; changing digest rebuilds.
    await client.listTools();
    host.actions = [...host.actions, declared("session.extra-new", { type: "object", properties: {} }, { plugin: pluginName("sessions") })];
    host.digest = "digest-v2";
    await client.listTools();
    const afterUpdate = JSON.parse(
      textOf(await client.callTool({ name: TOOL_SEARCH, arguments: { query: "session.extra-new" } })),
    ) as ToolSearchResult;
    expect(afterUpdate.tools.map((t) => t.action)).toEqual(["session.extra-new"]);
  });
});

describe("Smart MCP wait ceiling (NIWA_MCP_WAIT_CAP_MS)", () => {
  test("resolveMcpWaitCapMs defaults to 45000ms and parses NIWA_MCP_WAIT_CAP_MS", () => {
    expect(resolveMcpWaitCapMs(undefined, {})).toBe(DEFAULT_MCP_WAIT_CAP_MS);
    expect(resolveMcpWaitCapMs(undefined, { [MCP_WAIT_CAP_ENV]: "12000" })).toBe(12_000);
    expect(resolveMcpWaitCapMs(undefined, { [MCP_WAIT_CAP_ENV]: "bogus" })).toBe(DEFAULT_MCP_WAIT_CAP_MS);
    expect(resolveMcpWaitCapMs(5_000, { [MCP_WAIT_CAP_ENV]: "12000" })).toBe(5_000);
  });

  test("caps blocking wait actions and returns structured still-running response with CLI & timeout hint", async () => {
    const host = new FakeHost();
    host.actions = [
      declared("session.turn-wait", {
        type: "object",
        properties: { session: { type: "string" }, operation: { type: "string" }, timeoutMs: { type: "integer" } },
      }),
      declared("workflow.wait", {
        type: "object",
        properties: { run: { type: "string" }, timeoutMs: { type: "integer" } },
      }),
      declared("swarm.wait", {
        type: "object",
        properties: { mission: { type: "string" }, since: { type: "integer" }, timeoutMs: { type: "integer" } },
      }),
      declared("session.start", {
        type: "object",
        properties: { harness: { type: "string" }, prompt: { type: "string" }, waitMs: { type: "integer" } },
      }, { effect: "write" }),
    ];

    host.answers.set("session.turn-wait", (input) => {
      const { timeoutMs } = input as { timeoutMs?: number };
      return timeoutMs === 1_000 ? { status: "completed", value: "quick" } : { status: "timed-out" };
    });
    host.answers.set("workflow.wait", () => ({ run: "run-abc", state: "running" }));
    host.answers.set("swarm.wait", () => ({ items: [], rev: 1, timedOut: true }));
    host.answers.set("session.start", () => ({
      session: "s-1",
      handle: { session: "s-1", operation: "op-1", turn: 1 },
      result: { status: "timed-out" },
    }));

    const { client } = await connectMcp(host, { catalog: "search", waitCapMs: 2_500, allowBlocking: true });

    // 1. session.turn-wait with timeoutMs > cap -> capped to 2500ms, returns structured still-running!
    const turnWaitRes = JSON.parse(
      textOf(
        await client.callTool({
          name: TOOL_CALL,
          arguments: {
            name: "session.turn-wait",
            arguments: { session: "s-1", operation: "op-1", timeoutMs: 90_000 },
          },
        }),
      ),
    ) as Record<string, unknown>;
    expect(host.calls.at(-1)?.input).toMatchObject({ timeoutMs: 2_500 });
    expect(turnWaitRes).toMatchObject({
      status: "still-running",
      rawStatus: "timed-out",
      action: "session.turn-wait",
      waitedMs: 2_500,
      requestedWaitMs: 90_000,
      cappedBy: MCP_WAIT_CAP_ENV,
    });
    expect(String(turnWaitRes["hint"])).toContain("niwa --json session.turn-wait");
    expect(String(turnWaitRes["hint"])).toContain(MCP_WAIT_CAP_ENV);

    // 2. session.turn-wait with timeoutMs <= cap -> uncapped, returns raw completed result untouched!
    const fastTurn = JSON.parse(
      textOf(
        await client.callTool({
          name: TOOL_CALL,
          arguments: {
            name: "session.turn-wait",
            arguments: { session: "s-1", operation: "op-1", timeoutMs: 1_000 },
          },
        }),
      ),
    ) as Record<string, unknown>;
    expect(fastTurn).toEqual({ status: "completed", value: "quick" });

    // 3. workflow.wait with omitted timeoutMs (server default 60s > 2500ms cap) -> capped & wrapped!
    const wfWait = JSON.parse(
      textOf(
        await client.callTool({
          name: TOOL_CALL,
          arguments: { name: "workflow.wait", arguments: { run: "run-abc" } },
        }),
      ),
    ) as Record<string, unknown>;
    expect(host.calls.at(-1)?.input).toMatchObject({ run: "run-abc", timeoutMs: 2_500 });
    expect(wfWait).toMatchObject({
      run: "run-abc",
      state: "running",
      status: "still-running",
      action: "workflow.wait",
      waitedMs: 2_500,
      requestedWaitMs: 60_000,
    });
    expect(String(wfWait["hint"])).toContain("niwa --json workflow.wait --run run-abc");

    // 4. swarm.wait with explicit timeoutMs > cap -> capped & wrapped!
    const swWait = JSON.parse(
      textOf(
        await client.callTool({
          name: TOOL_CALL,
          arguments: { name: "swarm.wait", arguments: { mission: "m_1", since: 0, timeoutMs: 30_000 } },
        }),
      ),
    ) as Record<string, unknown>;
    expect(host.calls.at(-1)?.input).toMatchObject({ mission: "m_1", since: 0, timeoutMs: 2_500 });
    expect(swWait).toMatchObject({ status: "still-running", action: "swarm.wait", waitedMs: 2_500 });
    expect(String(swWait["hint"])).toContain("niwa --json swarm.wait --mission m_1");

    // 5. session.start with waitMs > cap -> waitMs capped, handle preserved, wrapped as still-running!
    const startWait = JSON.parse(
      textOf(
        await client.callTool({
          name: TOOL_CALL,
          arguments: { name: "session.start", arguments: { harness: "codex", prompt: "hi", waitMs: 120_000 } },
        }),
      ),
    ) as Record<string, unknown>;
    expect(host.calls.at(-1)?.input).toMatchObject({ waitMs: 2_500 });
    expect(startWait).toMatchObject({
      session: "s-1",
      handle: { session: "s-1", operation: "op-1", turn: 1 },
      status: "still-running",
      action: "session.start",
      waitedMs: 2_500,
      requestedWaitMs: 120_000,
    });
    expect(String(startWait["hint"])).toContain("niwa --json session.turn-wait --session s-1 --operation op-1");
  });
});
