// `niwa mcp [--catalog auto|search|direct] [--profile text|gui|codex|all] [--allow-blocking]`
// flag/env parsing and end-to-end host gating of blocking wait actions.

import { expect, test } from "bun:test";
import { join } from "node:path";

import { run as runCli } from "@niwa-labs/cli";
import { toJsonSchema } from "@niwa-labs/core";
import type { ActionDescription, PluginName } from "@niwa-labs/core";
import { createNiwa } from "@niwa-labs/host";
import { MCP_ALLOW_BLOCKING_ENV, TOOL_CALL, TOOL_SEARCH, createMcpServer } from "@niwa-labs/mcp";
import type { ToolSearchResult } from "@niwa-labs/mcp";
import { messages } from "@niwa-labs/messages";
import { requests } from "@niwa-labs/requests";
import { sessions } from "@niwa-labs/sessions";
import { sessionEnd, sessionRead, sessionStart, sessionSend, sessionTurnWait } from "@niwa-labs/sessions/records";
import { tasks } from "@niwa-labs/tasks";
import { tempHome } from "@niwa-labs/testing";
import { workflow } from "@niwa-labs/workflow";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { MCP_USAGE, parseMcpFlags } from "../src/mcp.ts";

const ENTRY = join(import.meta.dir, "..", "bin", "niwa.ts");

test("parseMcpFlags resolves CLI flags, env vars, and defaults", () => {
  expect(parseMcpFlags([], {})).toEqual({ catalog: "auto", profile: "text", allowBlocking: false });
  expect(parseMcpFlags([], { NIWA_MCP_CATALOG: "direct" })).toEqual({ catalog: "direct", profile: "text", allowBlocking: false });
  expect(parseMcpFlags([], { NIWA_MCP_CATALOG: "search" })).toEqual({ catalog: "search", profile: "text", allowBlocking: false });
  expect(parseMcpFlags([], { NIWA_MCP_CATALOG: "  " })).toEqual({ catalog: "auto", profile: "text", allowBlocking: false });

  expect(parseMcpFlags(["--catalog", "direct"], { NIWA_MCP_CATALOG: "search" })).toEqual({ catalog: "direct", profile: "text", allowBlocking: false });
  expect(parseMcpFlags(["--catalog=search"], { NIWA_MCP_CATALOG: "direct" })).toEqual({ catalog: "search", profile: "text", allowBlocking: false });
  expect(parseMcpFlags(["--catalog", "auto"], {})).toEqual({ catalog: "auto", profile: "text", allowBlocking: false });

  expect(parseMcpFlags([], { NIWA_MCP_PROFILE: "gui" })).toEqual({ catalog: "auto", profile: "gui", allowBlocking: false });
  expect(parseMcpFlags(["--profile", "codex"], {})).toEqual({ catalog: "auto", profile: "codex", allowBlocking: false });
  expect(parseMcpFlags(["--catalog=search", "--profile=all"], {})).toEqual({ catalog: "search", profile: "all", allowBlocking: false });

  // Blocking opt-in flag & env var (default OFF).
  expect(parseMcpFlags(["--allow-blocking"], {})).toEqual({ catalog: "auto", profile: "text", allowBlocking: true });
  expect(parseMcpFlags(["--allow-blocking=true"], {})).toEqual({ catalog: "auto", profile: "text", allowBlocking: true });
  expect(parseMcpFlags(["--allow-blocking=false"], { [MCP_ALLOW_BLOCKING_ENV]: "1" })).toEqual({ catalog: "auto", profile: "text", allowBlocking: false });
  expect(parseMcpFlags(["--no-allow-blocking"], { [MCP_ALLOW_BLOCKING_ENV]: "1" })).toEqual({ catalog: "auto", profile: "text", allowBlocking: false });
  expect(parseMcpFlags([], { [MCP_ALLOW_BLOCKING_ENV]: "1" })).toEqual({ catalog: "auto", profile: "text", allowBlocking: true });
  expect(parseMcpFlags([], { [MCP_ALLOW_BLOCKING_ENV]: "true" })).toEqual({ catalog: "auto", profile: "text", allowBlocking: true });
  expect(parseMcpFlags([], { [MCP_ALLOW_BLOCKING_ENV]: "YES" })).toEqual({ catalog: "auto", profile: "text", allowBlocking: true });
  expect(parseMcpFlags([], { [MCP_ALLOW_BLOCKING_ENV]: "0" })).toEqual({ catalog: "auto", profile: "text", allowBlocking: false });
  expect(parseMcpFlags([], { [MCP_ALLOW_BLOCKING_ENV]: "false" })).toEqual({ catalog: "auto", profile: "text", allowBlocking: false });
  expect(parseMcpFlags([], { [MCP_ALLOW_BLOCKING_ENV]: "  " })).toEqual({ catalog: "auto", profile: "text", allowBlocking: false });

  expect(parseMcpFlags(["--catalog", "bogus"], {})).toBeUndefined();
  expect(parseMcpFlags(["--catalog=bogus"], {})).toBeUndefined();
  expect(parseMcpFlags(["--catalog"], {})).toBeUndefined();
  expect(parseMcpFlags(["--unknown"], {})).toBeUndefined();
  expect(parseMcpFlags([], { NIWA_MCP_CATALOG: "invalid" })).toBeUndefined();
  expect(parseMcpFlags(["--profile", "bogus"], {})).toBeUndefined();
  expect(parseMcpFlags([], { NIWA_MCP_PROFILE: "bogus" })).toBeUndefined();
  expect(parseMcpFlags(["--allow-blocking=bogus"], {})).toBeUndefined();
  expect(parseMcpFlags(["--allow-blocking", "--no-allow-blocking"], {})).toBeUndefined();
  expect(parseMcpFlags([], { [MCP_ALLOW_BLOCKING_ENV]: "bogus" })).toBeUndefined();
});

test("niwa mcp exits with code 2 and usage on invalid --catalog, --profile, or --allow-blocking", () => {
  const bad = Bun.spawnSync(["bun", ENTRY, "mcp", "--catalog", "bogus"]);
  expect(bad.exitCode).toBe(2);
  expect(bad.stderr.toString().trim()).toBe(MCP_USAGE);

  const badEnv = Bun.spawnSync(["bun", ENTRY, "mcp"], {
    env: { ...process.env, NIWA_MCP_CATALOG: "bogus" },
  });
  expect(badEnv.exitCode).toBe(2);
  expect(badEnv.stderr.toString().trim()).toBe(MCP_USAGE);

  const badProfile = Bun.spawnSync(["bun", ENTRY, "mcp", "--profile", "bogus"]);
  expect(badProfile.exitCode).toBe(2);
  expect(badProfile.stderr.toString().trim()).toBe(MCP_USAGE);

  const badBlocking = Bun.spawnSync(["bun", ENTRY, "mcp", "--allow-blocking=maybe"]);
  expect(badBlocking.exitCode).toBe(2);
  expect(badBlocking.stderr.toString().trim()).toBe(MCP_USAGE);

  const badBlockingEnv = Bun.spawnSync(["bun", ENTRY, "mcp"], {
    env: { ...process.env, [MCP_ALLOW_BLOCKING_ENV]: "maybe" },
  });
  expect(badBlockingEnv.exitCode).toBe(2);
  expect(badBlockingEnv.stderr.toString().trim()).toBe(MCP_USAGE);
});

test("tool_search on real session contracts stays < 1.5 KiB and gates session.turn-wait off unless allowBlocking=true", async () => {
  const realActions: ActionDescription[] = [sessionTurnWait, sessionRead, sessionEnd, sessionStart, sessionSend].map(
    (ref) => ({
      name: ref.name,
      description: ref.description,
      effect: ref.name === "session.read" || ref.name === "session.turn-wait" ? "read" : "write",
      recovery: "repeat",
      ...(ref.blocking === undefined ? {} : { blocking: ref.blocking }),
      plugin: "sessions" as PluginName,
      input: toJsonSchema(ref.input, "input"),
      output: toJsonSchema(ref.output, "output"),
    }),
  );

  const fakeConnect = async () =>
    ({
      describe: async () => ({ actions: realActions, types: [], digest: "real-sessions-v1" }),
      call: async () => ({}),
      records: { read: async () => [], since: async function* () {} },
      close: async () => {},
    }) as never;

  // Default mode: session.start, session.read, session.end are searchable; session.turn-wait is hidden.
  const defaultMcp = createMcpServer({
    home: "/fake",
    catalog: "search",
    refreshMs: 600_000,
    connect: fakeConnect,
  });
  const defaultClient = new Client({ name: "size-regression-default", version: "0.1.0" });
  const [c1, s1] = InMemoryTransport.createLinkedPair();
  await Promise.all([defaultMcp.connect(s1), defaultClient.connect(c1)]);
  try {
    const res = await defaultClient.callTool({
      name: TOOL_SEARCH,
      arguments: { query: "session.start session.read session.end" },
    });
    expect(res.isError).toBeFalsy();
    const raw = (res.content as Array<{ type: string; text?: string }>).find((p) => p.type === "text")?.text ?? "";
    const parsed = JSON.parse(raw) as ToolSearchResult;
    expect(parsed.detail).toBe("signature");
    expect(parsed.total).toBe(3);
    expect(parsed.tools.map((t) => t.action)).toEqual(["session.start", "session.read", "session.end"]);

    const all = JSON.parse(
      (
        (await defaultClient.callTool({ name: TOOL_SEARCH, arguments: { limit: 30 } }))
          .content as Array<{ type: string; text?: string }>
      ).find((p) => p.type === "text")?.text ?? "{}",
    ) as ToolSearchResult;
    expect(all.tools.map((t) => t.action)).not.toContain("session.turn-wait");
  } finally {
    await defaultClient.close();
    await defaultMcp.close();
  }

  // Opt-in allowBlocking: true restores exact multi-name match including session.turn-wait under 1.5 KiB.
  const optInMcp = createMcpServer({
    home: "/fake",
    catalog: "search",
    allowBlocking: true,
    refreshMs: 600_000,
    connect: fakeConnect,
  });
  const optInClient = new Client({ name: "size-regression-optin", version: "0.1.0" });
  const [c2, s2] = InMemoryTransport.createLinkedPair();
  await Promise.all([optInMcp.connect(s2), optInClient.connect(c2)]);
  try {
    const res = await optInClient.callTool({
      name: TOOL_SEARCH,
      arguments: { query: "session.turn-wait session.read session.end" },
    });
    expect(res.isError).toBeFalsy();
    const raw = (res.content as Array<{ type: string; text?: string }>).find((p) => p.type === "text")?.text ?? "";
    const bytes = Buffer.byteLength(raw, "utf8");
    const parsed = JSON.parse(raw) as ToolSearchResult;
    expect(parsed.detail).toBe("signature");
    expect(parsed.total).toBe(3);
    expect(parsed.tools.map((t) => t.action)).toEqual(["session.turn-wait", "session.read", "session.end"]);
    expect(bytes).toBeLessThan(1_500);
  } finally {
    await optInClient.close();
    await optInMcp.close();
  }
});

test("real host gates core blocking actions off on default MCP, restores with allowBlocking=true, and keeps CLI working", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  host.use(messages(), requests(), tasks(), sessions(), workflow());
  await host.serve();

  const textOf = (res: Awaited<ReturnType<Client["callTool"]>>) =>
    (res.content as Array<{ type: string; text?: string }>).find((p) => p.type === "text")?.text ?? "";

  const listAllViaSearch = async (client: Client): Promise<string[]> => {
    const all: string[] = [];
    let offset = 0;
    for (;;) {
      const page = JSON.parse(
        textOf(await client.callTool({ name: TOOL_SEARCH, arguments: { limit: 30, offset } })),
      ) as ToolSearchResult;
      all.push(...page.tools.map((t) => t.action));
      if (page.nextOffset === undefined) break;
      offset = page.nextOffset;
    }
    return all;
  };

  const gatedCoreActions = [
    "session.turn-wait",
    "session.turn-wait-many",
    "session.turn",
    "session.ask",
    "session.ask-and-wait",
    "workflow.wait",
    "task.result",
  ];
  const nonBlockingCoreActions = [
    "session.start",
    "session.send",
    "session.read",
    "workflow.start",
    "workflow.inspect",
    "task.create",
    "task.get",
    "request.ask",
  ];

  try {
    // 1. Default MCP (allowBlocking omitted / false): every core blocking action is hidden & rejected.
    const defaultMcp = createMcpServer({ home: home.path, refreshMs: 600_000 });
    const defaultClient = new Client({ name: "real-host-default", version: "0.1.0" });
    const [c1, s1] = InMemoryTransport.createLinkedPair();
    await Promise.all([defaultMcp.connect(s1), defaultClient.connect(c1)]);
    try {
      expect(defaultClient.getInstructions() ?? "").toContain("niwa wait");
      const names = await listAllViaSearch(defaultClient);
      for (const gated of gatedCoreActions) {
        expect(names).not.toContain(gated);
      }
      for (const open of nonBlockingCoreActions) {
        expect(names).toContain(open);
      }

      const rejected = await defaultClient.callTool({
        name: TOOL_CALL,
        arguments: { name: "workflow.wait", arguments: { run: "run-123" } },
      });
      expect(rejected.isError).toBe(true);
      expect(textOf(rejected)).toContain("niwa wait run-123");
    } finally {
      await defaultClient.close();
      await defaultMcp.close();
    }

    // 2. Opt-in MCP (allowBlocking: true): all 7 core blocking actions are exposed again.
    const optInMcp = createMcpServer({ home: home.path, allowBlocking: true, refreshMs: 600_000 });
    const optInClient = new Client({ name: "real-host-optin", version: "0.1.0" });
    const [c2, s2] = InMemoryTransport.createLinkedPair();
    await Promise.all([optInMcp.connect(s2), optInClient.connect(c2)]);
    try {
      const names = await listAllViaSearch(optInClient);
      for (const gated of gatedCoreActions) {
        expect(names).toContain(gated);
      }
    } finally {
      await optInClient.close();
      await optInMcp.close();
    }

    // 3. CLI direct action and `niwa wait` remain completely unaffected.
    const cliHelp = await runCli({ home: home.path, command: "workflow.wait", args: ["--help"], json: false }, () => {});
    expect(cliHelp.code).toBe(0);
    expect(cliHelp.output).toContain("workflow.wait");
    const waitHelp = await runCli({ home: home.path, command: "wait", args: ["--help"], json: false }, () => {});
    expect(waitHelp.code).toBe(0);
    expect(waitHelp.output).toContain("niwa wait");
  } finally {
    await host.close();
    await home.cleanup();
  }
});
