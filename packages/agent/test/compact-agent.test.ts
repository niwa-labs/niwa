import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { agent as agentAddress, owner as ownerAddress } from "@niwa-labs/core";
import type { Action, ActionContext, ActionName } from "@niwa-labs/core";
import type { PluginApi } from "@niwa-labs/plugin";
import { requestOpen } from "@niwa-labs/requests/records";
import { harnessList, sessionRead } from "@niwa-labs/sessions/records";
import { taskList } from "@niwa-labs/tasks/records";

import { sameLocatorPosition } from "../src/digest.ts";
import { AGENT_BRIEFING, agents } from "../src/index.ts";
import type { AgentOptions } from "../src/index.ts";

interface HarnessSetup {
  readonly actions: Record<string, Action<unknown, unknown>>;
  readonly calls: Array<{ readonly action: string; readonly input: unknown }>;
  readonly call: <T = unknown>(name: string, input: unknown) => Promise<T>;
}

function setupAgents(
  options: AgentOptions,
  stubs: {
    readonly step?: (action: string, input: unknown) => unknown;
    readonly briefingSections?: readonly { readonly title: string; readonly action: string }[];
    readonly knownActions?: readonly string[];
  } = {},
): HarnessSetup {
  const actions: Record<string, Action<unknown, unknown>> = {};
  const calls: Array<{ action: string; input: unknown }> = [];
  const sqlite = new Database(":memory:");
  const db = drizzle(sqlite);
  let seqNum = 0;

  const known = new Set<string>(stubs.knownActions ?? [taskList.name, requestOpen.name, harnessList.name, sessionRead.name]);

  const txEmit = () => {
    seqNum += 1;
    return { id: `rec-${String(seqNum)}`, seq: seqNum, at: Date.now() };
  };

  const api = {
    declare() {},
    db: {
      open: true,
      client: db,
      migrate(migrations: readonly { readonly sql: string | readonly string[] }[]) {
        for (const migration of migrations) {
          if (typeof migration.sql === "string") sqlite.exec(migration.sql);
          else for (const statement of migration.sql) sqlite.exec(statement);
        }
      },
      transaction<T>(fn: (tx: { readonly client: typeof db; readonly emit: typeof txEmit }) => T): T {
        return fn({ client: db, emit: txEmit });
      },
    },
    offer() {},
    offers(key: { readonly name?: string }) {
      if (key === AGENT_BRIEFING) {
        return (stubs.briefingSections ?? []).map((value) => ({ plugin: "test", value }));
      }
      return [];
    },
    action(act: Action<unknown, unknown>) {
      actions[String(act.name)] = act;
      known.add(String(act.name));
    },
    actionMeta(name: string) {
      return known.has(name) ? { name } : undefined;
    },
    on() {},
    subscribers() {},
    service() {},
    summarize() {},
    rights: () => "unlimited",
    narrow: () => ({ rules: { rules: [] } }),
    artifacts: {
      put: () => ({ digest: "sha256:test", size: 0 }),
    },
  } as unknown as PluginApi;

  const pluginInstance = agents({ digests: false, ...options });
  pluginInstance.setup(api);

  const runStep = async (refOrName: { readonly name?: string } | string, input: unknown) => {
    const name = typeof refOrName === "string" ? refOrName : String(refOrName.name);
    calls.push({ action: name, input });
    if (stubs.step !== undefined) return await stubs.step(name, input);
    throw new Error(`Unexpected step call: ${name}`);
  };

  const stepFn = Object.assign(
    async (refOrName: { readonly name?: string } | string, input: unknown) => runStep(refOrName, input),
    {
      outcome: async (refOrName: { readonly name?: string } | string, input: unknown) => {
        try {
          return { status: "completed" as const, value: await runStep(refOrName, input) };
        } catch (error) {
          return { status: "failed" as const, error: error instanceof Error ? error.message : String(error), effectPossible: false };
        }
      },
    },
  );

  let opNum = 0;
  const call = async <T = unknown>(name: string, input: unknown): Promise<T> => {
    const act = actions[name];
    if (act === undefined) throw new Error(`Unknown action: ${name}`);
    opNum += 1;
    const parsed = act.input.parse(input);
    const ctx = {
      caller: { kind: "host" },
      operationId: `op-${String(opNum)}`,
      db: api.db,
      emit: async () => txEmit(),
      step: stepFn,
    } as unknown as ActionContext;
    const result = await act.run(parsed, ctx);
    return act.output.parse(result) as T;
  };

  return { actions, calls, call };
}

describe("packages/agent compact contracts", () => {
  test("marks all 5 agent.internal.* actions internal: true", () => {
    const { actions } = setupAgents({
      agents: [{ name: "rin", harness: "pi", prompt: "Be helpful." }],
    });
    const internals = [
      "agent.internal.turn.queue",
      "agent.internal.turn.route",
      "agent.internal.session.start",
      "agent.internal.turn.deliver",
      "agent.internal.turn.fail",
    ];
    for (const name of internals) {
      expect(actions[name]?.internal).toBe(true);
    }
    expect(actions["agent.list" as ActionName]?.internal).not.toBe(true);
    expect(actions["agent.get" as ActionName]?.internal).not.toBe(true);
    expect(actions["agent.briefing" as ActionName]?.internal).not.toBe(true);
  });

  test("agent.list paginates with limit, status filter, total, and cursor", async () => {
    const { call } = setupAgents({
      agents: [
        { name: "alpha", harness: "pi", prompt: "Alpha" },
        { name: "beta", harness: "pi", prompt: "Beta" },
        { name: "gamma", harness: "pi", prompt: "Gamma" },
      ],
    });
    const page1 = await call<{ items: Array<{ name: string }>; total: number; hasMore?: true; nextCursor?: string }>(
      "agent.list",
      { status: "new", limit: 2 },
    );
    expect(page1.total).toBe(3);
    expect(page1.items.map((item) => item.name)).toEqual(["alpha", "beta"]);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeDefined();

    const page2 = await call<{ items: Array<{ name: string }>; total: number; hasMore?: true; nextCursor?: string }>(
      "agent.list",
      { status: "new", limit: 2, cursor: page1.nextCursor },
    );
    expect(page2.total).toBe(3);
    expect(page2.items.map((item) => item.name)).toEqual(["gamma"]);
    expect(page2.hasMore).toBeUndefined();
    expect(page2.nextCursor).toBeUndefined();
  });

  test("agent.get returns compact definition preserving project, omits empty fields, and paginates sections", async () => {
    const hands = Array.from({ length: 5 }, (_, i) => `action.${String(i)}`);
    const { call } = setupAgents({
      agents: [
        {
          name: "rin",
          harness: "pi",
          prompt: "Very long system prompt ".repeat(100),
          character: "Warm and direct.",
          hands,
          project: { cwd: "/work/niwa", direction: "build" },
        },
      ],
    });

    const summary = await call<Record<string, unknown>>("agent.get", { agent: "rin" });
    expect(summary["queued"]).toBeUndefined();
    expect(summary["attached"]).toBeUndefined();
    expect(summary["definition"]).toEqual({
      name: "rin",
      harness: "pi",
      tools: "all",
      project: { cwd: "/work/niwa", direction: "build" },
      handsCount: 5,
      hasPrompt: true,
      hasCharacter: true,
    });

    const full = await call<{ definition: { prompt: string; character?: string; hands: string[] } }>("agent.get", {
      agent: "rin",
      includeDefinition: true,
    });
    expect(full.definition.prompt).toContain("Very long system prompt");
    expect(full.definition.character).toBe("Warm and direct.");
    expect(full.definition.hands).toEqual(hands);

    const handsPage1 = await call<{ hands: string[]; hasMore?: true; nextCursor?: string }>("agent.get", {
      agent: "rin",
      section: "hands",
      limit: 2,
    });
    expect(handsPage1.hands).toEqual(["action.0", "action.1"]);
    expect(handsPage1.hasMore).toBe(true);
    expect(handsPage1.nextCursor).toBeDefined();

    const handsPage2 = await call<{ hands: string[]; hasMore?: true; nextCursor?: string }>("agent.get", {
      agent: "rin",
      section: "hands",
      limit: 3,
      cursor: handsPage1.nextCursor,
    });
    expect(handsPage2.hands).toEqual(["action.2", "action.3", "action.4"]);
    expect(handsPage2.hasMore).toBeUndefined();

    // agent.bounds never truncates hands
    const bounds = await call<{ hands: string[]; project?: { cwd: string } }>("agent.bounds", { agent: "rin" });
    expect(bounds.hands).toEqual(hands);
    expect(bounds.project?.cwd).toBe("/work/niwa");
  });

  test("agent.get defaults section to attached when following bare overview nextCursor", async () => {
    const { call } = setupAgents(
      {
        default: "rin",
        agents: [{ name: "rin", harness: "pi", prompt: "Help." }],
      },
      {
        step: (action) => {
          if (action === sessionRead.name) return { records: [{ locator: "l1" }] };
          if (action === "history.watch") return { watching: true };
          throw new Error(`Unexpected step: ${action}`);
        },
      },
    );

    await call("agent.attach", { harness: "pi", native: "s-1", cwd: "/work/1" });
    await call("agent.attach", { harness: "pi", native: "s-2", cwd: "/work/2" });
    await call("agent.attach", { harness: "pi", native: "s-3", cwd: "/work/3" });

    const page1 = await call<{
      attached?: Array<{ session: string; cwd: string }>;
      attachedCount?: number;
      hasMore?: true;
      nextCursor?: string;
    }>("agent.get", { agent: "rin", limit: 1 });
    expect(page1.attached).toHaveLength(1);
    expect(page1.attachedCount).toBe(3);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeDefined();

    // Follow nextCursor directly without passing section: "attached".
    const page2 = await call<{
      attached?: Array<{ session: string; cwd: string }>;
      attachedCount?: number;
      hasMore?: true;
      nextCursor?: string;
    }>("agent.get", { agent: "rin", limit: 2, cursor: page1.nextCursor });
    expect(page2.attached).toHaveLength(2);
    expect(page2.attachedCount).toBe(3);
    expect(page2.hasMore).toBeUndefined();
    expect(page2.nextCursor).toBeUndefined();
    expect(page2.attached?.map((row) => row.session)).not.toContain(page1.attached?.[0]?.session);
  });

  test("agent.briefing appends continuation pointer when AGENT_BRIEFING provider returns nextCursor or truncated", async () => {
    const { call } = setupAgents(
      {
        agents: [{ name: "rin", harness: "pi", prompt: "Help." }],
      },
      {
        briefingSections: [
          { title: "Memory", action: "memory.briefing" },
          { title: "Commitments", action: "commitments.briefing" },
        ],
        step: (action) => {
          if (action === taskList.name) return { items: [] };
          if (action === requestOpen.name) return { requests: [] };
          if (action === "memory.briefing") {
            return { text: "- Note A", hasMore: true, nextCursor: "cur-mem-2" };
          }
          if (action === "commitments.briefing") {
            return { text: "- Promise 1", truncated: true };
          }
          throw new Error(`Unexpected step: ${action}`);
        },
      },
    );

    const out = await call<{ text: string }>("agent.briefing", { agent: "rin" });
    expect(out.text).toContain("Memory:\n- Note A");
    expect(out.text).toContain('memory.briefing with cursor "cur-mem-2"');
    expect(out.text).toContain("Commitments:\n- Promise 1");
    expect(out.text).toContain('commitments.briefing({ agent: "rin" })');
  });

  test("agent.briefing uses server-side task.list askedBy, compact request.open title, and budget+cursor pagination", async () => {
    const extraText = "Detailed briefing notes for the agent.\n".repeat(45);
    const { call, calls } = setupAgents(
      {
        agents: [{ name: "rin", harness: "pi", prompt: "Help.", project: { cwd: "/work/rin" } }],
      },
      {
        briefingSections: [{ title: "Memory", action: "memory.briefing" }],
        step: (action) => {
          if (action === taskList.name) {
            return {
              items: Array.from({ length: 6 }, (_, i) => ({
                id: `task-${String(i + 1)}`,
                description: `Open task ${String(i + 1)}`,
                status: "open",
                kind: "work",
                responsible: agentAddress("worker"),
                askedBy: agentAddress("rin"),
              })),
            };
          }
          if (action === requestOpen.name) {
            return {
              requests: Array.from({ length: 6 }, (_, i) => ({
                id: `req-${String(i + 1)}`,
                to: ownerAddress,
                from: agentAddress("rin"),
                question: `q.${String(i + 1)}`,
                title: `Need approval ${String(i + 1)}`,
                kind: "confirm",
              })),
            };
          }
          if (action === "memory.briefing") {
            return { text: extraText };
          }
          throw new Error(`Unexpected step: ${action}`);
        },
      },
    );

    const page1 = await call<{ text: string; hasMore?: true; nextCursor?: string }>("agent.briefing", {
      agent: "rin",
      budget: 256,
    });
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeDefined();
    expect(Buffer.byteLength(page1.text, "utf8")).toBeLessThanOrEqual(256 * 4);

    // Reassemble all pages via nextCursor
    let assembled = page1.text;
    let cursor = page1.nextCursor;
    let guard = 0;
    while (cursor !== undefined && guard < 10) {
      guard += 1;
      const next = await call<{ text: string; hasMore?: true; nextCursor?: string }>("agent.briefing", {
        agent: "rin",
        budget: 256,
        cursor,
      });
      assembled += next.text;
      cursor = next.nextCursor;
    }
    expect(cursor).toBeUndefined();
    expect(assembled).toContain("Open task 5");
    expect(assembled).not.toContain("Open task 6");
    expect(assembled).toContain("More open tasks exist");
    expect(assembled).toContain("Need approval 5");
    expect(assembled).not.toContain("Need approval 6");
    expect(assembled).toContain("More open questions exist");
    expect(assembled).toContain("Memory:");

    // Verify server-side filter askedBy + limit: 20 on task.list
    const taskCall = calls.find((c) => c.action === taskList.name);
    expect(taskCall?.input).toEqual({ status: "open", askedBy: agentAddress("rin"), limit: 20 });
    const reqCall = calls.find((c) => c.action === requestOpen.name);
    expect(reqCall?.input).toEqual({ to: ownerAddress, limit: 20 });
  });

  test("agent.attach omits briefing by default and includes it when includeBriefing is true", async () => {
    const { call } = setupAgents(
      {
        default: "rin",
        agents: [{ name: "rin", harness: "pi", prompt: "Help." }],
      },
      {
        step: (action) => {
          if (action === sessionRead.name) return { records: [{ locator: "l1" }] };
          if (action === "history.watch") return { watching: true };
          if (action === taskList.name) return { items: [] };
          if (action === requestOpen.name) return { requests: [] };
          throw new Error(`Unexpected step: ${action}`);
        },
      },
    );

    const compact = await call<{ watching: boolean; briefing?: string; hint?: string }>("agent.attach", {
      harness: "pi",
      native: "s-1",
      cwd: "/work",
    });
    expect(compact.watching).toBe(true);
    expect(compact.briefing).toBeUndefined();
    expect(compact.hint).toContain("agent.briefing");

    const full = await call<{ watching: boolean; briefing?: string; hint?: string }>("agent.attach", {
      harness: "pi",
      native: "s-1",
      cwd: "/work",
      includeBriefing: true,
    });
    expect(full.watching).toBe(true);
    expect(full.briefing).toContain("Agent rin (agent:rin)");
    expect(full.hint).toBeUndefined();
  });

  test("sameLocatorPosition matches pi:v2/pi:v3 and 64-hex/16-hex prefix locators", () => {
    const fullHash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const shortHash = fullHash.slice(0, 16);
    expect(sameLocatorPosition(`claude-code:v1:4096:${fullHash}:120:0`, `claude-code:v1:4096:${shortHash}:120:0`)).toBe(true);
    expect(sameLocatorPosition(`codex:v2:4096:${fullHash}:3:120:1`, `codex:v2:4096:${shortHash}:3:120:1`)).toBe(true);
    expect(sameLocatorPosition(`mcode:v1:128:${fullHash}:64:0`, `mcode:v1:128:${shortHash}:64:0`)).toBe(true);
    expect(sameLocatorPosition(`mcode-ledger:v1:128:${fullHash}:64:0`, `mcode-ledger:v1:128:${shortHash}:64:0`)).toBe(true);
    expect(sameLocatorPosition(`claude-code:v1:4096:${fullHash}:120:0`, `claude-code:v1:4096:${shortHash}:121:0`)).toBe(false);
    expect(sameLocatorPosition(`codex:v2:4096:${fullHash}:3:120:1`, `codex:v2:4096:${shortHash}:4:120:1`)).toBe(false);

    const rel = "--work--/2026-10-27T09-15-00-000Z_s1.jsonl";
    const absPath = `/home/user/.pi/sessions/${rel}`;
    const fileKey = createHash("sha256").update(`${rel}\0${fullHash}`).digest("hex").slice(0, 16);
    const v2 = `pi:v2:${encodeURIComponent(absPath)}:4096:${fullHash}:256:2`;
    const v3 = `pi:v3:${fileKey}:${(4096).toString(36)}:${(256).toString(36)}:${(2).toString(36)}`;
    expect(sameLocatorPosition(v2, v3)).toBe(true);
    expect(sameLocatorPosition(v3, v2)).toBe(true);
    expect(sameLocatorPosition(v2, `pi:v3:${fileKey}:${(4096).toString(36)}:${(257).toString(36)}:${(2).toString(36)}`)).toBe(false);
  });
});
