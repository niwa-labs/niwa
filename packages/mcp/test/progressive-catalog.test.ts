// Progressive MCP catalog: auto/search/direct modes, BM25 tool_search, tool_call,
// conditional submit_answer / task_finish, internal action protection, compact JSON,
// and dynamic non-truncated initialize instructions.

import { afterEach, expect, test } from "bun:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

import type { ActionDescription, PluginDescription, PluginName } from "@niwa-labs/core";

const pluginName = (name: string): PluginName => name as PluginName;

import {
  DIRECT_CATALOG_THRESHOLD,
  INSTRUCTIONS,
  TOOL_CALL,
  TOOL_SEARCH,
  createMcpServer,
} from "../src/index.ts";
import type { McpServerOptions, ToolSearchResult } from "../src/index.ts";
import { SEARCH_MAX_BYTES, tokenize } from "../src/search.ts";
import { declared, FakeHost, until } from "./fake-host.ts";

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => {});
});

async function connectMcp(host: FakeHost, options: Partial<McpServerOptions> = {}) {
  const mcp = createMcpServer({ home: "/fake", connect: host.connect, refreshMs: 600_000, ...options });
  const client = new Client({ name: "progressive-test", version: "0.1.0" });
  let listChangedCount = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    listChangedCount += 1;
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);
  closers.push(async () => {
    await client.close();
    await mcp.close();
  });
  return { mcp, client, listChangedCount: () => listChangedCount };
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.find((part) => part.type === "text")?.text ?? "";
}

test("answer() serializes compact single-line JSON and strips boilerplate tails from descriptions", async () => {
  const host = new FakeHost();
  host.actions = [
    declared(
      "demo.read",
      {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          mode: { type: "string", enum: ["a", "b"] },
          tags: { type: "object", propertyNames: { type: "string" }, additionalProperties: { type: "string" } },
        },
        additionalProperties: false,
      },
      { description: "Read demo state.", effect: "read", recovery: "repeat" },
    ),
    declared(
      "demo.mutate",
      { type: "object", properties: {} },
      { description: "Mutate demo state.", effect: "write", recovery: "do-not-repeat" },
    ),
    declared(
      "demo.keyed",
      { type: "object", properties: {} },
      { description: "Send keyed demo event.", effect: "write", recovery: "repeat-with-key" },
    ),
  ];
  host.answers.set("demo.read", () => ({ ok: true, items: [1, 2, 3] }));

  const { client } = await connectMcp(host, { catalog: "direct" });
  const { tools } = await client.listTools();

  const readTool = tools.find((t) => t.name === "demo_read")!;
  expect(readTool.description).toBe("Read demo state.");
  expect(readTool.description).not.toContain("The action is");
  expect(readTool.inputSchema).not.toHaveProperty("$schema");
  const props = readTool.inputSchema.properties as Record<string, Record<string, unknown>>;
  expect(props.mode).toEqual({ enum: ["a", "b"] });
  expect(props.tags).not.toHaveProperty("propertyNames");

  const mutateTool = tools.find((t) => t.name === "demo_mutate")!;
  expect(mutateTool.description).toContain("Not safe to blind-retry if cut off.");
  expect(mutateTool.description).not.toContain("The action is");

  const keyedTool = tools.find((t) => t.name === "demo_keyed")!;
  expect(keyedTool.description).toContain("Retry: repeat-with-key.");
  expect(keyedTool.description).not.toContain("The action is");

  const res = await client.callTool({ name: "demo_read", arguments: {} });
  expect(res.isError).toBeFalsy();
  const raw = textOf(res);
  expect(raw).toBe('{"ok":true,"items":[1,2,3]}');
  expect(raw).not.toContain("\n");
});

test("auto without visible uses search mode and dynamically exposes conditional submit_answer and task_finish", async () => {
  const host = new FakeHost();
  host.plugins = [
    { name: pluginName("sessions"), summary: "Start, control, read, and search agent sessions" },
    { name: pluginName("tasks"), summary: "Tracked tasks, progress reports, and typed outcomes" },
  ];
  host.actions = [
    declared("session.read", { type: "object", properties: {} }, { plugin: pluginName("sessions") }),
    declared("submit-answer", { type: "object", properties: { question: { type: "string" }, value: {} } }, { plugin: pluginName("sessions"), effect: "record" }),
    declared("session.open-questions", { type: "object", properties: { mark: { type: "string" }, limit: { type: "integer" }, cursor: { type: "string" } } }, { plugin: pluginName("sessions") }),
    declared("task.finish", { type: "object", properties: { task: { type: "string" }, result: {} } }, { plugin: pluginName("tasks"), effect: "record" }),
    declared("task.assigned", { type: "object", properties: { limit: { type: "integer" }, cursor: { type: "string" } } }, { plugin: pluginName("tasks") }),
  ];

  let openQuestions: Array<{ request: string; schema: Record<string, unknown> }> = [];
  let assignedPages: Array<Array<{ task: string; description: string; result?: Record<string, unknown> }>> = [[]];

  host.answers.set("session.open-questions", () => ({ questions: openQuestions }));
  host.answers.set("task.assigned", (input) => {
    const cursor = (input as { cursor?: string }).cursor;
    if (cursor === "page-2") return { tasks: assignedPages[1] ?? [] };
    return {
      tasks: assignedPages[0] ?? [],
      ...(assignedPages.length > 1 ? { hasMore: true, nextCursor: "page-2" } : {}),
    };
  });

  const { client, listChangedCount } = await connectMcp(host, { mark: "mark-1" });
  await until(() => host.subscriptions.length === 1, "watch subscription to settle");

  // Initially no open questions and no assigned tasks -> only tool_search & tool_call.
  const initial = (await client.listTools()).tools;
  expect(initial.map((t) => t.name)).toEqual([TOOL_SEARCH, TOOL_CALL]);

  // Open a question and assign two tasks across two pages -> list_changed fires and both conditional tools appear.
  openQuestions = [
    {
      request: "req-1",
      schema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "string", enum: ["yes", "no"] },
    },
  ];
  assignedPages = [
    [{ task: "task-1", description: "First", result: { type: "object", properties: { a: { type: "integer" } }, required: ["a"] } }],
    [{ task: "task-2", description: "Second", result: { type: "object", properties: { b: { type: "string" } }, required: ["b"] } }],
  ];
  host.commit("session.turn-started");
  await until(() => listChangedCount() >= 1, "list_changed after question/task opened");

  const active = (await client.listTools()).tools;
  expect(active.map((t) => t.name)).toEqual([TOOL_SEARCH, TOOL_CALL, "submit_answer", "task_finish"]);

  const answerTool = active.find((t) => t.name === "submit_answer")!;
  const valueSchema = (answerTool.inputSchema.properties as Record<string, Record<string, unknown>>).value;
  expect(valueSchema).toEqual({ enum: ["yes", "no"] });

  const finishTool = active.find((t) => t.name === "task_finish")!;
  const taskSchema = (finishTool.inputSchema.properties as Record<string, Record<string, unknown>>).task;
  expect(taskSchema?.enum).toEqual(["task-1", "task-2"]);

  // Clear question and tasks -> conditional tools vanish again.
  const countBeforeClear = listChangedCount();
  openQuestions = [];
  assignedPages = [[]];
  host.commit("task.done");
  await until(() => listChangedCount() > countBeforeClear, "list_changed after clearing");

  const cleared = (await client.listTools()).tools;
  expect(cleared.map((t) => t.name)).toEqual([TOOL_SEARCH, TOOL_CALL]);
});

test("auto switches between direct (visible <= 20) and search (visible > 20), and empty visible returns []", async () => {
  const host = new FakeHost();
  const names: string[] = [];
  for (let i = 1; i <= DIRECT_CATALOG_THRESHOLD + 5; i += 1) {
    const name = `demo.act${String(i).padStart(2, "0")}`;
    names.push(name);
    host.actions.push(declared(name, { type: "object", properties: {} }, { plugin: pluginName("demo") }));
  }

  // Empty visible -> 0 tools, neither tool_search nor tool_call.
  const emptyConn = await connectMcp(host, { visible: [] });
  expect((await emptyConn.client.listTools()).tools).toEqual([]);
  const searchOnEmpty = await emptyConn.client.callTool({ name: TOOL_SEARCH, arguments: {} });
  expect(searchOnEmpty.isError).toBe(true);

  // Narrow visible (<= 20) -> direct tools without tool_search/tool_call.
  const narrowVisible = names.slice(0, DIRECT_CATALOG_THRESHOLD);
  const narrowConn = await connectMcp(host, { visible: narrowVisible });
  const narrowTools = (await narrowConn.client.listTools()).tools.map((t) => t.name);
  expect(narrowTools).toHaveLength(DIRECT_CATALOG_THRESHOLD);
  expect(narrowTools).not.toContain(TOOL_SEARCH);
  expect(narrowTools).not.toContain(TOOL_CALL);

  // Wide visible (> 20) -> search mode strictly scoped to visible.
  const wideVisible = names.slice(0, DIRECT_CATALOG_THRESHOLD + 2);
  const wideConn = await connectMcp(host, { visible: wideVisible });
  expect((await wideConn.client.listTools()).tools.map((t) => t.name)).toEqual([TOOL_SEARCH, TOOL_CALL]);
  const browse = await wideConn.client.callTool({ name: TOOL_SEARCH, arguments: { limit: 30 } });
  const parsed = JSON.parse(textOf(browse)) as ToolSearchResult;
  expect(parsed.total).toBe(DIRECT_CATALOG_THRESHOLD + 2);
  expect(parsed.tools.map((t) => t.action)).not.toContain(names[DIRECT_CATALOG_THRESHOLD + 2]);
});

test("internal actions are always hidden and refused; flow.* is searchable while session.start.* is hidden unless visible", async () => {
  const host = new FakeHost();
  host.actions = [
    declared("session.start", { type: "object", properties: {} }, { plugin: pluginName("sessions") }),
    declared("session.start.claude-code", { type: "object", properties: {} }, { plugin: pluginName("sessions") }),
    declared("flow.wf-deploy", { type: "object", properties: {} }, { description: "Run workflow deploy.", plugin: pluginName("workflow") }),
    declared("niwa.host.stop", { type: "object", properties: {} }, { internal: true, plugin: pluginName("host") }),
    declared("box.read", { type: "object", properties: {} }, { plugin: pluginName("box") }),
    declared("agent.internal.turn.queue", { type: "object", properties: {} }, { plugin: pluginName("agents") }),
    declared("memory._record", { type: "object", properties: {} }, { plugin: pluginName("memory") }),
  ];
  for (const act of host.actions) {
    host.answers.set(String(act.name), () => ({ called: act.name }));
  }

  // Search mode without visible: sees session.start and flow.wf-deploy, never internal or session.start.*
  const searchConn = await connectMcp(host, { catalog: "search" });
  const browse = JSON.parse(textOf(await searchConn.client.callTool({ name: TOOL_SEARCH, arguments: { limit: 30 } }))) as ToolSearchResult;
  expect(browse.tools.map((t) => t.action)).toEqual(["flow.wf-deploy", "session.start"]);

  // Calling flow.wf-deploy via tool_call works.
  const flowRes = await searchConn.client.callTool({ name: TOOL_CALL, arguments: { name: "flow.wf-deploy", arguments: {} } });
  expect(flowRes.isError).toBeFalsy();
  expect(JSON.parse(textOf(flowRes))).toEqual({ called: "flow.wf-deploy" });

  // Internal actions are strictly refused via both tool_call and direct CallTool.
  for (const forbidden of ["niwa.host.stop", "box.read", "agent.internal.turn.queue", "memory._record", "session.start.claude-code"]) {
    const viaToolCall = await searchConn.client.callTool({ name: TOOL_CALL, arguments: { name: forbidden, arguments: {} } });
    expect(viaToolCall.isError).toBe(true);
    expect(textOf(viaToolCall)).toContain("tool_search");

    const viaDirect = await searchConn.client.callTool({ name: forbidden.replace(/[.-]/g, "_"), arguments: {} });
    expect(viaDirect.isError).toBe(true);
  }

  // Direct mode without visible excludes flow.* and session.start.* from tools/list.
  const directConn = await connectMcp(host, { catalog: "direct" });
  expect((await directConn.client.listTools()).tools.map((t) => t.name)).toEqual(["session_start"]);

  // Explicit visible enables flow.* and session.start.*, but STILL refuses internal actions!
  const explicitConn = await connectMcp(host, {
    visible: ["flow.wf-deploy", "session.start.claude-code", "niwa.host.stop", "box.read"],
  });
  expect((await explicitConn.client.listTools()).tools.map((t) => t.name).sort()).toEqual([
    "flow_wf_deploy",
    "session_start_claude_code",
  ]);
  const deniedInternal = await explicitConn.client.callTool({ name: "niwa_host_stop", arguments: {} });
  expect(deniedInternal.isError).toBe(true);
});

test("tool_search ranks via BM25 with camelCase tokenization, exact match boost, and 32 KiB nextOffset packing", async () => {
  expect(tokenize("session.turn-wait includePipelines")).toEqual([
    "session",
    "turn",
    "wait",
    "includepipelines",
    "include",
    "pipelines",
  ]);

  const host = new FakeHost();
  host.plugins = [
    { name: pluginName("forge"), summary: "GitLab PRs, checks, pipelines, jobs, and logs" },
    { name: pluginName("sessions"), summary: "Start, control, read, and search agent sessions" },
  ];
  host.actions = [
    declared(
      "forge.pr.list",
      {
        type: "object",
        properties: {
          includePipelines: { type: "boolean", description: "Attach latest pipeline summaries." },
        },
      },
      { description: "List pull requests.", plugin: pluginName("forge") },
    ),
    declared(
      "forge.pipeline.read",
      { type: "object", properties: { id: { type: "integer" } } },
      { description: "Read CI pipeline status.", plugin: pluginName("forge") },
    ),
    declared(
      "session.read",
      { type: "object", properties: { session: { type: "string" } } },
      { description: "Read a session transcript.", plugin: pluginName("sessions") },
    ),
  ];

  const { client } = await connectMcp(host, { catalog: "search" });

  // Exact match by action name or tool name always ranks first.
  const exactRes = JSON.parse(
    textOf(await client.callTool({ name: TOOL_SEARCH, arguments: { query: "forge.pr.list" } })),
  ) as ToolSearchResult;
  expect(exactRes.tools[0]?.action).toBe("forge.pr.list");

  // CamelCase property match ("pipelines") finds forge.pr.list as well as forge.pipeline.read.
  const camelRes = JSON.parse(
    textOf(await client.callTool({ name: TOOL_SEARCH, arguments: { query: "includePipelines" } })),
  ) as ToolSearchResult;
  expect(camelRes.tools[0]?.action).toBe("forge.pr.list");

  // Plugin filter scopes results.
  const pluginRes = JSON.parse(
    textOf(await client.callTool({ name: TOOL_SEARCH, arguments: { plugin: "sessions" } })),
  ) as ToolSearchResult;
  expect(pluginRes.tools.map((t) => t.action)).toEqual(["session.read"]);

  // Invalid limit rejected strictly.
  const badLimit = await client.callTool({ name: TOOL_SEARCH, arguments: { limit: 0 } });
  expect(badLimit.isError).toBe(true);
  const tooLargeLimit = await client.callTool({ name: TOOL_SEARCH, arguments: { limit: 31 } });
  expect(tooLargeLimit.isError).toBe(true);

  // 32 KiB byte ceiling pagination with nextOffset.
  const heavyHost = new FakeHost();
  const bigPropDesc = "x".repeat(4_000);
  const bigActions: ActionDescription[] = [];
  for (let i = 0; i < 15; i += 1) {
    bigActions.push(
      declared(
        `bulk.item${String(i).padStart(2, "0")}`,
        {
          type: "object",
          properties: {
            a: { type: "string", description: bigPropDesc },
            b: { type: "string", description: bigPropDesc },
          },
        },
        { description: `Bulk item ${String(i)}.`, plugin: pluginName("bulk") },
      ),
    );
  }
  heavyHost.actions = bigActions;

  const heavyConn = await connectMcp(heavyHost, { catalog: "search" });
  const collected: string[] = [];
  let offset: number | undefined = 0;
  let pages = 0;
  while (offset !== undefined) {
    const res = await heavyConn.client.callTool({ name: TOOL_SEARCH, arguments: { detail: "schema", limit: 30, offset } });
    const raw = textOf(res);
    expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(SEARCH_MAX_BYTES);
    const page = JSON.parse(raw) as ToolSearchResult;
    expect(page.detail).toBe("schema");
    expect(page.total).toBe(15);
    expect(page.tools.length).toBeGreaterThanOrEqual(1);
    collected.push(...page.tools.map((t) => t.action));
    offset = page.nextOffset;
    pages += 1;
  }
  expect(pages).toBeGreaterThan(1);
  expect(collected).toEqual(bigActions.map((a) => String(a.name)));
});

test("tool_call invokes by action or tool name, fills cwd, unwraps scalar input, and refreshes on cache miss", async () => {
  const host = new FakeHost();
  host.actions = [
    declared(
      "demo.write",
      { type: "object", properties: { cwd: { type: "string" }, label: { type: "string" } } },
      { effect: "write" },
    ),
    declared(
      "demo.list",
      { type: "object", properties: { cwd: { type: "string" } } },
      { effect: "read" },
    ),
    declared("demo.scalar", { type: "string", minLength: 1 }, { effect: "read" }),
  ];
  host.answers.set("demo.write", (input) => ({ received: input }));
  host.answers.set("demo.list", (input) => ({ received: input }));
  host.answers.set("demo.scalar", (input) => ({ len: String(input).length }));
  host.answers.set("flow.wf-hot", (input) => ({ hot: input }));

  const { client } = await connectMcp(host, { catalog: "search" });
  // initialize already warmed cachedCatalog -> zero extra describe() calls for tool_call.
  const describedAfterInit = host.described;

  // Canonical action name + auto cwd for non-read.
  const writeRes = await client.callTool({ name: TOOL_CALL, arguments: { name: "demo.write", arguments: { label: "ok" } } });
  expect(writeRes.isError).toBeFalsy();
  expect(JSON.parse(textOf(writeRes))).toEqual({ received: { label: "ok", cwd: process.cwd() } });

  // MCP tool name + read action leaves cwd untouched.
  const listRes = await client.callTool({ name: TOOL_CALL, arguments: { name: "demo_list" } });
  expect(listRes.isError).toBeFalsy();
  expect(JSON.parse(textOf(listRes))).toEqual({ received: {} });

  // Scalar input unwrapped from WRAPPED_INPUT ("input").
  const scalarRes = await client.callTool({ name: TOOL_CALL, arguments: { name: "demo.scalar", arguments: { input: "hello" } } });
  expect(scalarRes.isError).toBeFalsy();
  expect(JSON.parse(textOf(scalarRes))).toEqual({ len: 5 });

  // Hot-registered flow refreshes cache once on miss.
  expect(host.described).toBe(describedAfterInit);
  host.actions = [...host.actions, declared("flow.wf-hot", { type: "object", properties: { x: { type: "number" } } })];
  const hotRes = await client.callTool({ name: TOOL_CALL, arguments: { name: "flow.wf-hot", arguments: { x: 42 } } });
  expect(hotRes.isError).toBeFalsy();
  expect(JSON.parse(textOf(hotRes))).toEqual({ hot: { x: 42 } });
  expect(host.described).toBe(describedAfterInit + 1);
});

test("initialize builds dynamic non-truncated instructions from visible active plugins and falls back when offline", async () => {
  const host = new FakeHost();
  const plugins: PluginDescription[] = [];
  for (let i = 1; i <= 40; i += 1) {
    const name = pluginName(`domain-${String(i).padStart(2, "0")}`);
    plugins.push({
      name,
      summary: `Domain ${String(i)} handles durable operations, reports, and status queries`,
    });
    host.actions.push(declared(`domain${String(i)}.list`, { type: "object", properties: {} }, { plugin: name }));
  }
  // Plugin with no public action must NOT appear in instructions or tool_search domains.
  plugins.push({ name: pluginName("hidden-plugin"), summary: "Should not appear" });
  host.plugins = plugins;

  const { client } = await connectMcp(host);
  const instructions = client.getInstructions() ?? "";
  expect(instructions).toContain("Use tool_search to discover actions and schemas, then invoke via tool_call.");
  expect(instructions).toContain("Domains:");
  expect(instructions).toContain("- domain-01: Domain 1 handles durable operations, reports, and status queries");
  expect(instructions).toContain("- domain-40: Domain 40 handles durable operations, reports, and status queries");
  expect(instructions).not.toContain("hidden-plugin");
  expect(instructions.length).toBeGreaterThan(3_000);

  // tool_search stays lean: lists active domain names without duplicating verbose summaries from instructions.
  const searchTool = (await client.listTools()).tools.find((t) => t.name === TOOL_SEARCH)!;
  expect(searchTool.description).toContain("domain-01");
  expect(searchTool.description).toContain("domain-40");
  expect(searchTool.description).not.toContain("hidden-plugin");
  expect(searchTool.description).not.toContain("handles durable operations, reports, and status queries");
  expect(searchTool.description.length).toBeLessThan(instructions.length / 2);

  // Offline host falls back to static INSTRUCTIONS.
  const offlineMcp = createMcpServer({
    home: "/offline",
    connect: async () => {
      throw new Error("socket unavailable");
    },
  });
  const offlineClient = new Client({ name: "offline-test", version: "0.1.0" });
  const [cT, sT] = InMemoryTransport.createLinkedPair();
  await Promise.all([offlineMcp.connect(sT), offlineClient.connect(cT)]);
  closers.push(async () => {
    await offlineClient.close();
    await offlineMcp.close();
  });
  expect(offlineClient.getInstructions()).toBe(INSTRUCTIONS);
});

test("plugin skill metadata appears in MCP instructions, tool_search domains, and deduplicated tool_search skills[]", async () => {
  const host = new FakeHost();
  host.plugins = [
    { name: pluginName("workflow"), summary: "Run, inspect, check, and manage durable workflows", skill: "niwa-workflows" },
    { name: pluginName("memory"), summary: "Agent long-term notes, pages, search, and context", skill: "niwa-memory" },
    { name: pluginName("commitments"), summary: "Promises, deadlines, reminders, and completion status", skill: "niwa-memory" },
    { name: pluginName("sessions"), summary: "Start, control, read, and search agent sessions" },
  ];
  host.actions = [
    declared("workflow.start", { type: "object", properties: {} }, { description: "Start a workflow run.", plugin: pluginName("workflow") }),
    declared("memory.search", { type: "object", properties: {} }, { description: "Search notes in memory.", plugin: pluginName("memory") }),
    declared("commitment.list", { type: "object", properties: {} }, { description: "List open commitments in memory.", plugin: pluginName("commitments") }),
    declared("session.read", { type: "object", properties: {} }, { description: "Read a session transcript.", plugin: pluginName("sessions") }),
  ];

  const { client } = await connectMcp(host, { catalog: "search" });
  const instructions = client.getInstructions() ?? "";
  expect(instructions).toContain("- workflow: Run, inspect, check, and manage durable workflows (skill: niwa-workflows)");
  expect(instructions).toContain("- memory: Agent long-term notes, pages, search, and context (skill: niwa-memory)");
  expect(instructions).toContain("- sessions: Start, control, read, and search agent sessions");
  expect(instructions).not.toContain("sessions: Start, control, read, and search agent sessions (skill:");

  // tool_search does NOT duplicate the full summary/skill lines from instructions.
  const searchTool = (await client.listTools()).tools.find((t) => t.name === TOOL_SEARCH)!;
  expect(searchTool.description).toContain("workflow");
  expect(searchTool.description).toContain("sessions");
  expect(searchTool.description).not.toContain("Run, inspect, check, and manage durable workflows");
  expect(searchTool.description).not.toContain("(skill: niwa-workflows)");

  // Browse all actions -> deduplicated skills array preserving encounter order.
  const allRes = JSON.parse(
    textOf(await client.callTool({ name: TOOL_SEARCH, arguments: { limit: 10 } })),
  ) as ToolSearchResult;
  expect(allRes.skills).toEqual(["niwa-memory", "niwa-workflows"]);

  // Plugin with no declared skill -> skills field omitted completely.
  const sessionsRes = JSON.parse(
    textOf(await client.callTool({ name: TOOL_SEARCH, arguments: { plugin: "sessions" } })),
  ) as ToolSearchResult;
  expect(sessionsRes.tools.map((t) => t.action)).toEqual(["session.read"]);
  expect(sessionsRes.skills).toBeUndefined();
  expect("skills" in sessionsRes).toBe(false);
});
