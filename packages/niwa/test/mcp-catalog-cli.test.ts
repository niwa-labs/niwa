// `niwa mcp [--catalog auto|search|direct] [--profile text|gui|codex|all]` flag & env parsing.

import { expect, test } from "bun:test";
import { join } from "node:path";

import { toJsonSchema } from "@niwa-labs/core";
import type { ActionDescription, PluginName } from "@niwa-labs/core";
import { createMcpServer, TOOL_SEARCH } from "@niwa-labs/mcp";
import type { ToolSearchResult } from "@niwa-labs/mcp";
import { sessionEnd, sessionRead, sessionStart, sessionSend, sessionTurnWait } from "@niwa-labs/sessions/records";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { MCP_USAGE, parseMcpFlags } from "../src/mcp.ts";

const ENTRY = join(import.meta.dir, "..", "bin", "niwa.ts");

test("parseMcpFlags resolves CLI flags, env vars, and defaults", () => {
  expect(parseMcpFlags([], {})).toEqual({ catalog: "auto", profile: "text" });
  expect(parseMcpFlags([], { NIWA_MCP_CATALOG: "direct" })).toEqual({ catalog: "direct", profile: "text" });
  expect(parseMcpFlags([], { NIWA_MCP_CATALOG: "search" })).toEqual({ catalog: "search", profile: "text" });
  expect(parseMcpFlags([], { NIWA_MCP_CATALOG: "  " })).toEqual({ catalog: "auto", profile: "text" });

  expect(parseMcpFlags(["--catalog", "direct"], { NIWA_MCP_CATALOG: "search" })).toEqual({ catalog: "direct", profile: "text" });
  expect(parseMcpFlags(["--catalog=search"], { NIWA_MCP_CATALOG: "direct" })).toEqual({ catalog: "search", profile: "text" });
  expect(parseMcpFlags(["--catalog", "auto"], {})).toEqual({ catalog: "auto", profile: "text" });

  expect(parseMcpFlags([], { NIWA_MCP_PROFILE: "gui" })).toEqual({ catalog: "auto", profile: "gui" });
  expect(parseMcpFlags(["--profile", "codex"], {})).toEqual({ catalog: "auto", profile: "codex" });
  expect(parseMcpFlags(["--catalog=search", "--profile=all"], {})).toEqual({ catalog: "search", profile: "all" });

  expect(parseMcpFlags(["--catalog", "bogus"], {})).toBeUndefined();
  expect(parseMcpFlags(["--catalog=bogus"], {})).toBeUndefined();
  expect(parseMcpFlags(["--catalog"], {})).toBeUndefined();
  expect(parseMcpFlags(["--unknown"], {})).toBeUndefined();
  expect(parseMcpFlags([], { NIWA_MCP_CATALOG: "invalid" })).toBeUndefined();
  expect(parseMcpFlags(["--profile", "bogus"], {})).toBeUndefined();
  expect(parseMcpFlags([], { NIWA_MCP_PROFILE: "bogus" })).toBeUndefined();
});

test("niwa mcp exits with code 2 and usage on invalid --catalog or --profile", () => {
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
});

test("tool_search on real session contracts for 'session.turn-wait session.read session.end' stays < 1.5 KiB", async () => {
  const realActions: ActionDescription[] = [sessionTurnWait, sessionRead, sessionEnd, sessionStart, sessionSend].map(
    (ref) => ({
      name: ref.name,
      description: ref.description,
      effect: ref.name === "session.read" || ref.name === "session.turn-wait" ? "read" : "write",
      recovery: "repeat",
      plugin: "sessions" as PluginName,
      input: toJsonSchema(ref.input, "input"),
      output: toJsonSchema(ref.output, "output"),
    }),
  );

  const mcp = createMcpServer({
    home: "/fake",
    catalog: "search",
    refreshMs: 600_000,
    connect: async () =>
      ({
        describe: async () => ({ actions: realActions, types: [], digest: "real-sessions-v1" }),
        call: async () => ({}),
        records: { read: async () => [], since: async function* () {} },
        close: async () => {},
      }) as never,
  });
  const client = new Client({ name: "size-regression", version: "0.1.0" });
  const [cT, sT] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(sT), client.connect(cT)]);
  try {
    const res = await client.callTool({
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
    await client.close();
    await mcp.close();
  }
});
