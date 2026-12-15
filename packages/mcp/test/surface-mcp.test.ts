// Tests for minimal MCP surface additions: `niwa_open`, `niwa_glance`, MCP resources,
// Owner Override #2 read-only invariants, Codex UiTree resource, and zero `tools/list` churn.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

import { CODEX_STATUSLINE_STATE_META_KEY, CODEX_STATUSLINE_URI, validateUiTreeJson } from "@niwa-labs/adapters";
import { HostError } from "@niwa-labs/client";
import type { GlanceDoc } from "@niwa-labs/surface/contract";

import {
  BRIEF_CARD_BUILD_HASH,
  BRIEF_CARD_MAX_BYTES,
  NIWA_GLANCE,
  NIWA_OPEN,
  TOOL_CALL,
  TOOL_SEARCH,
  briefCardResourceUri,
  createMcpServer,
  type BriefCardPayload,
  type McpServerOptions,
} from "../src/index.ts";
import { declared, FakeHost, until } from "./fake-host.ts";

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => {});
});

async function connectMcp(host: FakeHost, options: Partial<McpServerOptions> = {}) {
  const mcp = createMcpServer({ home: "/fake", connect: host.connect, refreshMs: 600_000, ...options });
  const client = new Client({ name: "surface-mcp-test", version: "0.1.0" });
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

function makeGlanceDoc(itemsCount = 2): GlanceDoc {
  return {
    view: "home",
    audience: "model",
    scope: { kind: "project", root: "r-1", rootName: "demo", branch: "main" },
    asOf: 1_700_000_000_000,
    sections: [
      {
        id: "decisions",
        title: "Decisions",
        status: "fresh",
        total: itemsCount,
        items: Array.from({ length: itemsCount }, (_, i) => ({
          id: `req-${String(i)}`,
          subject: { kind: "request" as const, id: `req-${String(i)}` },
          decisionKey: `request:req-${String(i)}`,
          severity: i === 0 ? ("urgent" as const) : ("act" as const),
          short: `Decision ${String(i)}`,
          title: `Decision item ${String(i)} waiting for owner confirmation with details`,
          origin: "system" as const,
          measures: [{ kind: "count" as const, value: i + 1 }],
          open: { type: "entity" as const, ref: { kind: "request" as const, id: `req-${String(i)}` } },
          commands: [],
        })),
      },
    ],
  };
}

function hostWithSurface(itemsCount = 2): FakeHost {
  const host = new FakeHost();
  host.actions = [
    declared("surface.read", { type: "object", properties: { view: { type: "string" } } }),
    declared("surface.resolve", { type: "object", properties: { target: { type: "string" } } }),
    declared("web.endpoint", { type: "object", properties: { target: { type: "string" } } }),
    declared("session.list"),
  ];
  host.answers.set("surface.read", () => ({
    state: "ok",
    value: makeGlanceDoc(itemsCount),
    stamp: { epoch: "e1", policy: "p1", rev: "r1" },
  }));
  host.answers.set("surface.resolve", (input) => {
    const raw = (input as { target: string }).target;
    return {
      found: true,
      canonical: raw,
      target: { type: "entity", ref: { kind: "session", id: "s-41" } },
      screen: { moduleId: "sessions", screenId: "sessions.session", title: "Session s-41", layouts: ["full", "pane", "card"], commands: [] },
      fallback: makeGlanceDoc(1),
      openCommand: `niwa open '${raw}'`,
    };
  });
  host.answers.set("web.endpoint", (input) => {
    const target = (input as { target?: string }).target ?? "niwa://view/home";
    return {
      available: true,
      origin: "http://127.0.0.1:4321",
      url: `http://127.0.0.1:4321/?target=${encodeURIComponent(target)}`,
    };
  });
  return host;
}

test("text profile (default) adds zero surface tools and zero resources", async () => {
  const host = hostWithSurface();
  const { client } = await connectMcp(host);
  const tools = (await client.listTools()).tools.map((t) => t.name);
  expect(tools).toEqual([TOOL_SEARCH, TOOL_CALL]);
  expect((await client.listResources()).resources).toEqual([]);
});

test("GUI profile exposes read-only niwa_open + static read-only brief card HTML (Owner Override #2) and enforces 8 KiB budget", async () => {
  const host = hostWithSurface(80);
  const { client } = await connectMcp(host, { profile: "gui" });

  const tools = (await client.listTools()).tools;
  expect(tools.map((t) => t.name)).toEqual([TOOL_SEARCH, TOOL_CALL, NIWA_OPEN]);
  expect(tools.map((t) => t.name)).not.toContain("niwa_ui");

  const openTool = tools.find((t) => t.name === NIWA_OPEN)!;
  expect(openTool.annotations?.readOnlyHint).toBe(true);
  expect(openTool.annotations?.destructiveHint).toBe(false);
  const meta = openTool._meta as Record<string, unknown>;
  expect(meta["ui"]).toEqual({ resourceUri: briefCardResourceUri(BRIEF_CARD_BUILD_HASH) });
  expect(meta["com.google.antigravity/ui"]).toEqual({
    entrypoints: [
      { type: "global", title: "Niwa" },
      { type: "aux_pane", title: "Niwa" },
    ],
  });

  // Mutually exclusive args rejected.
  const both = await client.callTool({
    name: NIWA_OPEN,
    arguments: { view: "home", target: "niwa://view/home" },
  });
  expect(both.isError).toBe(true);

  // Unsafe target rejected.
  const badTarget = await client.callTool({
    name: NIWA_OPEN,
    arguments: { target: "javascript:alert(1)" },
  });
  expect(badTarget.isError).toBe(true);

  // Large doc is trimmed cleanly by whole items within 8 KiB UTF-8 with explicit truncation pointer.
  const res = await client.callTool({ name: NIWA_OPEN, arguments: { view: "home" } });
  expect(res.isError).toBeFalsy();
  const structured = res.structuredContent as unknown as BriefCardPayload;
  expect(structured.schemaVersion).toBe(1);
  expect(structured.cockpitUrl).toBe("http://127.0.0.1:4321/?target=niwa%3A%2F%2Fview%2Fhome");
  expect(structured.cockpitUrl).not.toContain("secret=");
  expect(structured.truncated).toBe(true);
  expect((structured.omittedItems ?? 0) > 0).toBe(true);
  expect(typeof structured.totalBytes).toBe("number");
  expect(structured.readHint).toBeTruthy();
  expect(new TextEncoder().encode(JSON.stringify(structured)).byteLength).toBeLessThanOrEqual(BRIEF_CARD_MAX_BYTES);

  // Entity target resolves cleanly.
  const entityRes = await client.callTool({ name: NIWA_OPEN, arguments: { target: "niwa://entity/session/s-41" } });
  expect(entityRes.isError).toBeFalsy();
  expect((entityRes.structuredContent as unknown as BriefCardPayload).target).toBe("niwa://entity/session/s-41");

  // Static HTML resource obeys Owner Override #2 (strictly read-only, empty CSP, zero tokens/buttons/forms/iframes/eval).
  const resources = (await client.listResources()).resources;
  expect(resources).toHaveLength(1);
  expect(resources[0]?.uri).toBe(briefCardResourceUri(BRIEF_CARD_BUILD_HASH));
  expect(resources[0]?.mimeType).toBe("text/html;profile=mcp-app");

  const read = await client.readResource({ uri: briefCardResourceUri(BRIEF_CARD_BUILD_HASH) });
  expect(read.contents).toHaveLength(1);
  const content = read.contents[0] as { uri: string; mimeType?: string; text?: string; _meta?: Record<string, unknown> };
  expect(content.mimeType).toBe("text/html;profile=mcp-app");
  const html = content.text ?? "";
  expect(html).not.toMatch(/<button\b/i);
  expect(html).not.toMatch(/<form\b/i);
  expect(html).not.toMatch(/<input\b/i);
  expect(html).not.toMatch(/<iframe\b/i);
  expect(html).not.toMatch(/\beval\s*\(/i);
  expect(html).not.toMatch(/new\s+Function\b/i);
  expect(html).not.toMatch(/createElement\s*\(\s*["']script["']\s*\)/i);
  expect(html).not.toContain("Bearer ");
  expect(html).not.toContain("owner.token");
  expect(content._meta?.["ui"]).toEqual({
    csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
  });

  // Identical static HTML served to a second connection (cacheable, zero viewer data baked in).
  const second = await connectMcp(host, { profile: "gui" });
  const read2 = await second.client.readResource({ uri: briefCardResourceUri(BRIEF_CARD_BUILD_HASH) });
  expect((read2.contents[0] as { text?: string }).text).toBe(html);
});

test("GUI profile hides niwa_open and resources when visible excludes surface.read", async () => {
  const host = hostWithSurface();
  const { client } = await connectMcp(host, { profile: "gui", visible: ["session.list"] });

  const tools = (await client.listTools()).tools.map((t) => t.name);
  expect(tools).toEqual(["session_list"]);
  expect(tools).not.toContain(NIWA_OPEN);
  expect((await client.listResources()).resources).toEqual([]);

  const refused = await client.callTool({ name: NIWA_OPEN, arguments: {} });
  expect(refused.isError).toBe(true);
});

test("Codex profile exposes niwa_glance and ui://niwa/statusline/default returning validated UiTree JSON", async () => {
  const host = hostWithSurface();
  let capturedReadInput: unknown;
  host.answers.set("surface.read", (input) => {
    capturedReadInput = input;
    return {
      state: "ok",
      value: makeGlanceDoc(2),
      stamp: { epoch: "e1", policy: "p1", rev: "r1" },
    };
  });

  const { client } = await connectMcp(host, { profile: "codex" });
  const tools = (await client.listTools()).tools;
  expect(tools.map((t) => t.name)).toEqual([TOOL_SEARCH, TOOL_CALL, NIWA_GLANCE]);
  const glanceTool = tools.find((t) => t.name === NIWA_GLANCE)!;
  expect(glanceTool.annotations?.readOnlyHint).toBe(true);
  expect((glanceTool._meta as Record<string, unknown>)["openai/ui"]).toEqual({
    entrypoints: [{ type: "statusline", resourceUri: CODEX_STATUSLINE_URI }],
  });

  // Tool call returns concise plain summary.
  const callRes = await client.callTool({ name: NIWA_GLANCE, arguments: {} });
  expect(callRes.isError).toBeFalsy();
  const text = (callRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
  expect(text).toContain("Decision 0");

  // Resource read returns exactly 1 application/json text entry passing Codex's strict UiTree decoder.
  const resources = (await client.listResources()).resources;
  expect(resources.map((r) => r.uri)).toEqual([CODEX_STATUSLINE_URI]);
  const read = await client.readResource({
    uri: CODEX_STATUSLINE_URI,
    _meta: {
      [CODEX_STATUSLINE_STATE_META_KEY]: {
        thread: { workspace: { cwd: "/tmp/codex-project" } },
      },
    },
  });
  expect(read.contents).toHaveLength(1);
  const entry = read.contents[0] as { uri: string; mimeType?: string; text?: string };
  expect(entry.uri).toBe(CODEX_STATUSLINE_URI);
  expect(entry.mimeType).toBe("application/json");
  const valid = validateUiTreeJson(entry.text ?? "");
  expect(valid.ok, !valid.ok ? valid.error : undefined).toBe(true);
  expect(capturedReadInput).toMatchObject({ scope: { cwd: "/tmp/codex-project" }, audience: "publicLine" });

  // Grant denial on surface.read propagates as error rather than faking quiet state.
  host.answers.set("surface.read", () => {
    throw new HostError("denied", "DeniedError", { grant: "g1", missing: "call:surface.read" });
  });
  await expect(client.readResource({ uri: CODEX_STATUSLINE_URI })).rejects.toThrow(/denied/i);
});

test("app publishes and pin updates NEVER churn tools/list or emit notifications/tools/list_changed", async () => {
  const host = hostWithSurface();
  const { client, listChangedCount } = await connectMcp(host, { profile: "all" });
  await until(() => host.subscriptions.length === 1, "watch subscription");
  const before = (await client.listTools()).tools.map((t) => t.name);
  expect(before).toEqual([TOOL_SEARCH, TOOL_CALL, NIWA_OPEN, NIWA_GLANCE]);

  // Simulate app publishes, activations, and pin updates in the journal.
  host.commit("app.published");
  host.commit("app.activated");
  host.commit("surface.pin.changed");
  await new Promise((resolve) => setTimeout(resolve, 120));

  expect(listChangedCount()).toBe(0);
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(before);
});

test("niwa_open delegates Cockpit URL resolution to server surface.resolve instead of reading web.json directly", async () => {
  const home = mkdtempSync(join(tmpdir(), "niwa-mcp-webjson-"));
  try {
    mkdirSync(join(home, "run"), { recursive: true });
    writeFileSync(
      join(home, "run", "web.json"),
      JSON.stringify({ origin: "http://127.0.0.1:4555", path: "/", pid: process.pid, startedAt: Date.now() }),
    );
    const host = new FakeHost();
    host.actions = [declared("surface.read"), declared("surface.resolve")];
    host.answers.set("surface.read", () => ({
      state: "ok",
      value: makeGlanceDoc(1),
      stamp: { epoch: "e1", policy: "p1", rev: "r1" },
    }));
    host.answers.set("surface.resolve", (input) => {
      const target = (input as { target: string }).target;
      return {
        found: true,
        canonical: target,
        target: { type: "view", id: "home" },
        webUrl: `http://127.0.0.1:4999/?target=${encodeURIComponent(target)}`,
        openCommand: `niwa open '${target}'`,
      };
    });
    const { client } = await connectMcp(host, { home, profile: "gui" });
    const res = await client.callTool({ name: NIWA_OPEN, arguments: { view: "home" } });
    expect(res.isError).toBeFalsy();
    const payload = res.structuredContent as unknown as BriefCardPayload;
    // Resolved via server `surface.resolve`, NOT from local `<home>/run/web.json` (4555).
    expect(payload.cockpitUrl).toBe("http://127.0.0.1:4999/?target=niwa%3A%2F%2Fview%2Fhome");

    // When neither surface.resolve nor web.endpoint is available, MCP does NOT touch local web.json.
    const noResolveHost = new FakeHost();
    noResolveHost.actions = [declared("surface.read")];
    noResolveHost.answers.set("surface.read", () => ({
      state: "ok",
      value: makeGlanceDoc(1),
      stamp: { epoch: "e1", policy: "p1", rev: "r1" },
    }));
    const noResolve = await connectMcp(noResolveHost, { home, profile: "gui" });
    const noResolveRes = await noResolve.client.callTool({ name: NIWA_OPEN, arguments: { view: "home" } });
    expect(noResolveRes.isError).toBeFalsy();
    const noResolvePayload = noResolveRes.structuredContent as unknown as BriefCardPayload;
    expect(noResolvePayload.cockpitUrl).toBeUndefined();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("niwa_open({ view: 'progress' }) returns compact agent text + exact ProgressSummary within 8 KiB budget", async () => {
  const progressDoc: GlanceDoc = {
    view: "progress",
    audience: "model",
    scope: { kind: "project", root: "r-1", rootName: "demo", branch: "main" },
    asOf: 1_700_000_000_000,
    sections: [
      {
        id: "active-work",
        title: "Active Work",
        status: "fresh",
        total: 1,
        items: [
          {
            id: "sw-1",
            subject: { kind: "mission", id: "m-1" },
            severity: "notice",
            short: "Surfaces v1",
            title: "Surfaces v1 rollout",
            origin: "system",
            measures: [],
            open: { type: "entity", ref: { kind: "mission", id: "m-1" } },
            commands: [],
            progress: {
              unit: "rounds",
              criticalSteps: 5,
              totalWork: 12,
              parallelism: 2.4,
              toolCalls: 26,
              bottleneck: { id: "w-ui", title: "UI pass", owner: "astra" },
              tree: [
                {
                  id: "w-core",
                  title: "Core contracts",
                  state: "done",
                  rounds: 3,
                  toolCalls: 8,
                  owner: "core",
                },
                {
                  id: "w-ui",
                  title: "UI pass",
                  state: "active",
                  critical: true,
                  rounds: 5,
                  toolCalls: 18,
                  activeTool: "edit_file",
                  owner: "astra",
                },
              ],
            },
          },
        ],
      },
    ],
  };

  const host = hostWithSurface(1);
  host.answers.set("surface.read", () => ({
    state: "ok",
    value: progressDoc,
    stamp: { epoch: "e1", policy: "p1", rev: "r2" },
  }));

  const { client } = await connectMcp(host, { profile: "all" });
  const res = await client.callTool({ name: NIWA_OPEN, arguments: { view: "progress" } });
  expect(res.isError).toBeFalsy();

  const text = (res.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
  // Ultra-compact agent text: ZERO ASCII bars, ZERO box-drawing, ZERO ANSI, preserves Kimi fields.
  expect(text).not.toContain("[#");
  expect(text).not.toMatch(/[├─└│]/);
  expect(text).not.toContain("\x1b[");
  expect(text).toContain("view=progress");
  expect(text).toContain("C=5 W=12 P=2.4 calls=26");
  expect(text).toContain("bn=w-ui@astra");
  expect(text).toContain("cockpit=http://127.0.0.1:4321/?target=niwa%3A%2F%2Fview%2Fprogress");

  const structured = res.structuredContent as unknown as BriefCardPayload;
  expect(structured.view).toBe("progress");
  expect(structured.sections[0]?.items[0]?.progress).toEqual(progressDoc.sections[0]?.items[0]?.progress);
  expect(new TextEncoder().encode(JSON.stringify(structured)).byteLength).toBeLessThanOrEqual(BRIEF_CARD_MAX_BYTES);

  // Codex statusline resource surfaces the status-progress Kimi pill cleanly.
  const codexRead = await client.readResource({ uri: CODEX_STATUSLINE_URI });
  const codexText = (codexRead.contents[0] as { text?: string }).text ?? "";
  expect(validateUiTreeJson(codexText).ok).toBe(true);
  expect(codexText).toContain('"status-progress"');
  expect(codexText).toContain("C=5 P=2.4× 26c");
});

test("niwa_open trims deep progress.tree before dropping whole items to stay <= 8 KiB without silent truncation", async () => {
  const bigTree = Array.from({ length: 12 }, (_, idx) => ({
    id: `node-${String(idx)}`,
    title: `Long subtask branch description ${String(idx)} ${"x".repeat(40)}`,
    state: idx === 0 ? ("active" as const) : ("done" as const),
    ...(idx === 0 ? { critical: true } : {}),
    rounds: 4,
    toolCalls: 12,
    children: Array.from({ length: 3 }, (_, childIdx) => ({
      id: `node-${String(idx)}-c-${String(childIdx)}`,
      title: `Nested leaf ${String(idx)}-${String(childIdx)} ${"y".repeat(45)}`,
      state: "done" as const,
      rounds: 1,
      toolCalls: 3,
    })),
  }));

  const heavyProgressDoc: GlanceDoc = {
    view: "progress",
    audience: "model",
    scope: { kind: "global" },
    asOf: 1_700_000_000_000,
    sections: [
      {
        id: "active-work",
        title: "Active Work",
        status: "fresh",
        total: 2,
        items: [
          {
            id: "sw-a",
            subject: { kind: "mission", id: "m-a" },
            severity: "urgent",
            short: "Mission A",
            title: "Mission A",
            origin: "system",
            measures: [],
            open: { type: "entity", ref: { kind: "mission", id: "m-a" } },
            commands: [],
            progress: {
              unit: "rounds",
              criticalSteps: 9,
              totalWork: 21,
              parallelism: 2.33,
              toolCalls: 60,
              bottleneck: { id: "node-0", title: "Branch 0" },
              tree: bigTree,
            },
          },
          {
            id: "sw-b",
            subject: { kind: "mission", id: "m-b" },
            severity: "notice",
            short: "Mission B",
            title: "Mission B",
            origin: "system",
            measures: [],
            open: { type: "entity", ref: { kind: "mission", id: "m-b" } },
            commands: [],
            progress: {
              unit: "rounds",
              criticalSteps: 4,
              totalWork: 8,
              parallelism: 2,
              toolCalls: 20,
              tree: bigTree,
            },
          },
        ],
      },
    ],
  };

  const host = hostWithSurface(1);
  host.answers.set("surface.read", () => ({
    state: "ok",
    value: heavyProgressDoc,
    stamp: { epoch: "e1", policy: "p1", rev: "r3" },
  }));

  const { client } = await connectMcp(host, { profile: "gui" });
  const res = await client.callTool({ name: NIWA_OPEN, arguments: { target: "niwa://view/progress" } });
  expect(res.isError).toBeFalsy();
  const structured = res.structuredContent as unknown as BriefCardPayload;
  expect(new TextEncoder().encode(JSON.stringify(structured)).byteLength).toBeLessThanOrEqual(BRIEF_CARD_MAX_BYTES);
  expect(structured.truncated).toBe(true);
  expect(typeof structured.totalBytes).toBe("number");
  expect(structured.readHint).toBeTruthy();
  // Both items are preserved with their Kimi C/W/P headers after trimming verbose progress trees!
  expect(structured.sections[0]?.items.map((i) => i.id)).toEqual(["sw-a", "sw-b"]);
  expect(structured.sections[0]?.items[0]?.progress?.criticalSteps).toBe(9);
  expect(structured.sections[0]?.items[1]?.progress?.criticalSteps).toBe(4);
});
