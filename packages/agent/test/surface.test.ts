import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { recordId, seq, timestamp } from "@niwa-labs/core";
import type { Principal, PrincipalId, StoredRecord } from "@niwa-labs/core";
import type { PluginDb, PluginDbTransaction } from "@niwa-labs/plugin";
import { target, type Commit, type ReadContext } from "@niwa-labs/surface/contract";

import {
  AgentAttached,
  AgentDefinition,
  AgentSessionStarted,
  AgentTurnFailed,
  AgentTurnQueued,
  type AgentStatus,
} from "../src/records.ts";
import { AGENT_MIGRATIONS, AgentStore } from "../src/store.ts";
import {
  agentsUiModule,
  createAgentsSurface,
  type DefinedAgentEntry,
} from "../src/surface.ts";
import agentsUiBundle from "../src/ui/index.tsx";

function testStore(): { readonly store: AgentStore; readonly client: PluginDb["client"] } {
  const sqlite = new Database(":memory:");
  for (const migration of AGENT_MIGRATIONS) {
    if (migration.sql) sqlite.exec(migration.sql);
  }
  const client = drizzle(sqlite);
  const db: PluginDb = {
    migrate: () => undefined,
    client,
    drizzle: client,
    sqlite,
    open: true,
    appliedMigrations: () => [],
    transaction: <T>(fn: (tx: PluginDbTransaction) => T) =>
      fn(Object.assign(Object.create(client), { client, sqlite }) as PluginDbTransaction),
  };
  return { store: new AgentStore(db), client };
}

function makeAuth(overrides: Partial<ReadContext> = {}): ReadContext {
  return {
    caller: { kind: "host" },
    principal: { kind: "owner", id: "owner" as PrincipalId },
    grant: "unlimited",
    policy: "p1",
    audience: "owner",
    scope: { kind: "global" },
    isOwner: true,
    canCall: () => true,
    canEmit: () => true,
    ...overrides,
  };
}

function makeRecord(type: string, data: unknown, n = 1): StoredRecord {
  return {
    id: recordId(`rec-${String(n)}`),
    seq: seq(n),
    at: timestamp(1_700_000_000_000 + n),
    type: type as StoredRecord["type"],
    data,
    actor: { kind: "host" },
    cause: null,
  };
}

describe("agent surface", () => {
  test("agents.source snapshots/lookups status, backlog, failed turns, main session, and attachments", () => {
    const { store, client } = testStore();
    const alphaDef = AgentDefinition.parse({
      name: "alpha",
      harness: "codex",
      prompt: "Alpha agent prompt",
      project: { cwd: "/srv/workspace/alpha", direction: "Platform reliability" },
    });
    const betaDef = AgentDefinition.parse({
      name: "beta",
      role: "reviewer",
      prompt: "Beta agent prompt",
    });

    store.recordSessionStarted(
      client,
      AgentSessionStarted.schema.parse({
        agent: "alpha",
        session: "codex native-a1",
        id: "s-111111",
        harness: "codex",
        parts: {},
        origin: { kind: "first" },
      }),
      "rec-s1",
      1,
    );
    store.recordTurnQueued(
      client,
      AgentTurnQueued.schema.parse({
        agent: "alpha",
        turn: "msg-111111",
        kind: "message",
        author: { kind: "owner" },
        text: "Check latest build",
      }),
      2,
    );
    store.recordTurnQueued(
      client,
      AgentTurnQueued.schema.parse({
        agent: "alpha",
        turn: "msg-222222",
        kind: "message",
        author: { kind: "owner" },
        text: "Failed turn example",
      }),
      3,
    );
    store.recordTurnFailed(
      client,
      AgentTurnFailed.schema.parse({
        agent: "alpha",
        turn: "msg-222222",
        status: "unsent",
        reason: "harness unavailable",
      }),
    );
    store.recordAttached(
      client,
      AgentAttached.schema.parse({
        agent: "alpha",
        session: "claude native-c1",
        cwd: "/srv/workspace/alpha",
      }),
      "att-1",
      4,
    );

    const definedMap = new Map<string, DefinedAgentEntry>([
      ["alpha", { definition: alphaDef, source: "config" }],
      ["beta", { definition: betaDef, source: "runtime" }],
    ]);
    const statusMap: Record<string, AgentStatus> = { alpha: "working", beta: "new" };

    const { source, slices } = createAgentsSurface({
      store,
      defined: () => definedMap,
      statusOf: (name) => statusMap[name] ?? "new",
    });

    const snap = source.snapshot("default", { seq: 4, at: 5000 });
    if (snap instanceof Promise) throw new Error("expected sync snapshot");
    expect(snap.rows.map((r) => r.name)).toEqual(["alpha", "beta"]);

    const alphaRow = snap.rows[0]!;
    expect(alphaRow.status).toBe("working");
    expect(alphaRow.waitingCount).toBe(1);
    expect(alphaRow.failedCount).toBe(1);
    expect(alphaRow.lastFailureReason).toBe("harness unavailable");
    expect(alphaRow.mainSession).toBe("codex native-a1");
    expect(alphaRow.attachmentCount).toBe(1);

    // Lookup returns only requested existing agents.
    const looked = source.lookup(["beta", "missing"], { seq: 5, at: 5001 });
    if (looked instanceof Promise) throw new Error("expected sync lookup");
    expect(looked.rows.map((r) => r.name)).toEqual(["beta"]);

    // agents.roster slice projects severity, measures, subject, and entity open target.
    const roster = slices[0]!;
    expect(roster.id).toBe("agents.roster");
    const auth = makeAuth();

    const safeAlpha = source.visible(auth, alphaRow)!;
    const itemAlpha = roster.project(safeAlpha, {
      auth,
      scope: { kind: "global" },
      audience: "owner",
      now: 5000,
    })!;
    expect(itemAlpha.severity).toBe("act");
    expect(itemAlpha.subject).toEqual({ kind: "agent", id: "alpha" });
    expect(itemAlpha.open).toEqual(target.entity("agent", "alpha"));
    expect(itemAlpha.measures).toContainEqual({ kind: "count", value: 1, label: "waiting" });
    expect(itemAlpha.measures).toContainEqual({ kind: "count", value: 1, label: "attached" });
    expect(itemAlpha.measures).toContainEqual({ kind: "count", value: 1, label: "failed" });

    const safeBeta = source.visible(auth, snap.rows[1]!)!;
    const itemBeta = roster.project(safeBeta, {
      auth,
      scope: { kind: "global" },
      audience: "owner",
      now: 5000,
    })!;
    expect(itemBeta.severity).toBe("quiet");
    expect(itemBeta.subject).toEqual({ kind: "agent", id: "beta" });
    expect(itemBeta.open).toEqual(target.entity("agent", "beta"));
  });

  test("visible() enforces auth-before-count and redacts personal details for publicLine", () => {
    const { store, client } = testStore();
    const alphaDef = AgentDefinition.parse({
      name: "alpha",
      harness: "codex",
      prompt: "Alpha prompt",
      project: { cwd: "/srv/private/home/project-secret", direction: "Personal finance review" },
    });
    const betaDef = AgentDefinition.parse({
      name: "beta",
      harness: "claude",
      prompt: "Beta prompt",
    });

    store.recordTurnQueued(
      client,
      AgentTurnQueued.schema.parse({
        agent: "alpha",
        turn: "msg-abcdef",
        kind: "message",
        author: { kind: "owner" },
        text: "Private message",
      }),
      1,
    );
    store.recordTurnFailed(
      client,
      AgentTurnFailed.schema.parse({
        agent: "alpha",
        turn: "msg-abcdef",
        status: "unsent",
        reason: "secret token rejected",
      }),
    );

    const definedMap = new Map<string, DefinedAgentEntry>([
      ["alpha", { definition: alphaDef, source: "config" }],
      ["beta", { definition: betaDef, source: "config" }],
    ]);

    const { source, slices } = createAgentsSurface({
      store,
      defined: () => definedMap,
      statusOf: () => "asleep",
    });
    const rows = (source.snapshot("default", { seq: 1, at: 1000 }) as { rows: readonly any[] }).rows;

    // Unauthorized caller sees zero rows.
    const unauth = makeAuth({
      isOwner: false,
      audience: "model",
      principal: { kind: "agent" as Principal["kind"], id: "stranger" as PrincipalId },
      canCall: () => false,
    });
    expect(rows.map((r) => source.visible(unauth, r)).filter(Boolean)).toEqual([]);

    // Agent principal without agent.list grant sees ONLY itself.
    const selfAuth = makeAuth({
      isOwner: false,
      audience: "model",
      principal: { kind: "agent" as Principal["kind"], id: "alpha" as PrincipalId },
      canCall: () => false,
    });
    const selfVisible = rows.map((r) => source.visible(selfAuth, r)).filter((r): r is NonNullable<typeof r> => r !== null);
    expect(selfVisible.map((r) => r.name)).toEqual(["alpha"]);

    // Session principal belonging to alpha's main session sees ONLY alpha.
    store.recordSessionStarted(
      client,
      AgentSessionStarted.schema.parse({
        agent: "alpha",
        session: "codex alpha-main",
        id: "s-aaaaaa",
        harness: "codex",
        parts: {},
        origin: { kind: "first" },
      }),
      "rec-s-alpha",
      10,
    );
    store.recordSessionMarked(client, "codex alpha-main", "mark-alpha", 1000);
    const sessionSelfAuth = makeAuth({
      isOwner: false,
      audience: "model",
      principal: { kind: "session", id: "mark-alpha" as PrincipalId },
      canCall: () => false,
    });
    const sessionSelfVisible = rows
      .map((r) => source.visible(sessionSelfAuth, r))
      .filter((r): r is NonNullable<typeof r> => r !== null);
    expect(sessionSelfVisible.map((r) => r.name)).toEqual(["alpha"]);

    // Caller with agent.list grant sees both agents.
    const listAuth = makeAuth({
      isOwner: false,
      audience: "delegate",
      principal: { kind: "client", id: "cli-1" as PrincipalId },
      canCall: (action) => action === "agent.list",
    });
    const listVisible = rows.map((r) => source.visible(listAuth, r)).filter((r): r is NonNullable<typeof r> => r !== null);
    expect(listVisible.map((r) => r.name)).toEqual(["alpha", "beta"]);

    // Owner on publicLine gets personal details redacted (no cwd, no direction, no failure reason).
    const publicAuth = makeAuth({ audience: "publicLine" });
    const publicAlpha = source.visible(publicAuth, rows[0]!)!;
    expect(publicAlpha.redacted).toBe(true);
    expect(publicAlpha.projectCwd).toBeUndefined();
    expect(publicAlpha.direction).toBeUndefined();
    expect(publicAlpha.lastFailureReason).toBeUndefined();
    expect(publicAlpha.attachments).toBeUndefined();

    const publicItem = slices[0]!.project(publicAlpha, {
      auth: publicAuth,
      scope: { kind: "global" },
      audience: "publicLine",
      now: 1000,
    })!;
    const serialized = JSON.stringify(publicItem);
    expect(serialized).not.toContain("Personal finance review");
    expect(serialized).not.toContain("/srv/private/home/project-secret");
    expect(serialized).not.toContain("secret token rejected");
  });

  test("keyed affected() invalidates only affected agent names on agent.* and session.* commits", () => {
    const { store, client } = testStore();
    store.recordSessionStarted(
      client,
      AgentSessionStarted.schema.parse({
        agent: "alpha",
        session: "codex main-a",
        id: "s-111111",
        harness: "codex",
        parts: {},
        origin: { kind: "first" },
      }),
      "rec-s1",
      1,
    );
    store.recordAttached(
      client,
      AgentAttached.schema.parse({
        agent: "beta",
        session: "claude att-b",
        cwd: "/srv/beta",
      }),
      "att-b1",
      2,
    );

    const { source } = createAgentsSurface({
      store,
      defined: () => new Map(),
      statusOf: () => "asleep",
    });

    // Unrelated commit produces [].
    const unrelated: Commit = {
      seq: 3,
      records: [makeRecord("git.worktree.created", { id: "wt-111111" }, 3)],
    };
    expect(source.affected(unrelated)).toEqual([]);

    // agent.turn.queued invalidates ONLY alpha.
    const turnQueued: Commit = {
      seq: 4,
      records: [makeRecord(AgentTurnQueued.name, { agent: "alpha", turn: "msg-111111" }, 4)],
    };
    expect(source.affected(turnQueued)).toEqual([{ kind: "keys", keys: ["alpha"] }]);

    // session.turn.started on alpha's main session invalidates ONLY alpha.
    const mainSessionEvent: Commit = {
      seq: 5,
      records: [makeRecord("session.turn.started", { session: "codex main-a" }, 5)],
    };
    expect(source.affected(mainSessionEvent)).toEqual([{ kind: "keys", keys: ["alpha"] }]);

    // session.ended on beta's attached session invalidates ONLY beta.
    const attachedSessionEvent: Commit = {
      seq: 6,
      records: [makeRecord("session.ended", { session: "claude att-b" }, 6)],
    };
    expect(source.affected(attachedSessionEvent)).toEqual([{ kind: "keys", keys: ["beta"] }]);

    // session.ended on an unrelated session produces [].
    const unrelatedSessionEvent: Commit = {
      seq: 7,
      records: [makeRecord("session.ended", { session: "codex stranger-99" }, 7)],
    };
    expect(source.affected(unrelatedSessionEvent)).toEqual([]);
  });

  test("UI_MODULE manifest screen IDs, ownership, and layouts match UiModuleBundle", () => {
    const mod = agentsUiModule();
    expect(mod.id).toBe("agent");
    expect(existsSync(mod.entry)).toBe(true);
    expect(agentsUiBundle.id).toBe("agent");
    expect(mod.screens.map((s) => s.id).sort()).toEqual(Object.keys(agentsUiBundle.screens).sort());

    const rosterScreen = mod.screens.find((s) => s.id === "agents.roster")!;
    expect(rosterScreen.layouts).toEqual(["full", "pane"]);

    const detailScreen = mod.screens.find((s) => s.id === "agents.agent")!;
    expect(detailScreen.owns).toBe("agent");
    expect(detailScreen.layouts).toEqual(["full", "pane", "card"]);
  });
});
