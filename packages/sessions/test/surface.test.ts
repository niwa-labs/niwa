/**
 * Comprehensive surface tests for `@niwa-labs/sessions`:
 * - 10,000-session auth-before-count without any 64-item pre-auth cap
 * - Keyed O(K) invalidation on `session.*` commits (session B never re-reads session A)
 * - In-memory cooldown entry + expiry `listen()` with ZERO journal writes
 * - Finite cap vs unbounded (`limit: null`) vs zero (`limit: 0`) `pools.capacity` measures
 * - Uncertain operation `decisionKey: "operation:<op>"`, `poolRows` slice composition, and per-row auth
 * - `sessions.questions` in-memory `listen()` & session/owner authorization
 * - All 8 glance slices (`ItemSchema`-validated), realpath `inScope()`, `UI_MODULE` manifest & plugin offers
 */

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { drizzle } from "drizzle-orm/bun-sqlite";
import { z } from "zod";

import type { Caller, StoredRecord, Timestamp } from "@niwa-labs/core";
import type { DrizzleDb, PluginApi } from "@niwa-labs/plugin";
import {
  GLANCE_SLICE,
  ItemSchema,
  SURFACE_SOURCE,
  UI_MODULE,
  defineSlice,
  target,
  type Change,
  type Commit,
  type ReadContext,
  type ResolvedScope,
  type SliceContext,
} from "@niwa-labs/surface/contract";

import { PendingTurnAsks } from "../src/ask.ts";
import type { PoolListItem } from "../src/contracts.ts";
import {
  SESSIONS_MIGRATIONS,
  dbInsertSession,
  dbRecordMcpStatus,
  dbRecordTurnEnded,
  dbRecordTurnStarted,
  dbUpdateModel,
  sessionOperationTable,
  sessionRoundFactTable,
  sessionToolFactTable,
} from "../src/db.ts";
import type { NiwaSessionId, SessionRef } from "../src/identity.ts";
import { sessions } from "../src/index.ts";
import { OperationsLedger } from "../src/operations.ts";
import { PoolViews } from "../src/pool-views.ts";
import { QuotaPolicy } from "../src/quota.ts";
import { SessionMcpStatus, SessionModel, SessionStarted, SessionTurnEnded } from "../src/records.ts";
import {
  POOLS_OPERATIONS_SOURCE_ID,
  POOLS_SCOPES_SOURCE_ID,
  SESSIONS_QUESTIONS_SOURCE_ID,
  SESSIONS_SOURCE_ID,
  createSessionsSurface,
  operationDecisionKey,
  poolRows,
  questionDecisionKey,
  sessionsUiModule,
} from "../src/surface.ts";
import sessionsUiBundle from "../src/ui/index.tsx";

const BASE_TIME = 1_760_000_000_000 as Timestamp;

function createTestDb(): { sqlite: Database; client: DrizzleDb } {
  const sqlite = new Database(":memory:");
  for (const m of SESSIONS_MIGRATIONS) {
    if (m.sql) sqlite.exec(m.sql);
  }
  const client = drizzle(sqlite) as unknown as DrizzleDb;
  return { sqlite, client };
}

function makeAuth(overrides: Partial<ReadContext> = {}): ReadContext {
  return {
    caller: { kind: "host" },
    principal: { kind: "owner", id: "owner" as ReadContext["principal"]["id"] },
    grant: "unlimited",
    policy: "owner",
    audience: "owner",
    scope: { kind: "global" },
    isOwner: true,
    canCall: () => true,
    canEmit: () => true,
    ...overrides,
  };
}

function makeSliceCtx(auth: ReadContext, now = BASE_TIME): SliceContext {
  return { auth, scope: auth.scope, audience: auth.audience, now };
}

function makeFakeRecord(type: string, data: unknown, seqNum = 1): StoredRecord {
  return {
    id: `rec-${String(seqNum)}` as StoredRecord["id"],
    seq: seqNum as StoredRecord["seq"],
    type,
    schema: 1,
    at: BASE_TIME,
    stream: "main",
    cause: null,
    root: `rec-${String(seqNum)}` as StoredRecord["id"],
    data,
  };
}

function createFakeScheduler(initialNow: number) {
  let current = initialNow;
  const timers: Array<{ at: number; fn: () => void | Promise<void>; cancelled: boolean }> = [];
  return {
    now: () => current,
    schedule(at: number, fn: () => void | Promise<void>): () => void {
      const entry = { at, fn, cancelled: false };
      timers.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
    advanceTo(targetMs: number): void {
      current = targetMs;
      for (;;) {
        const idx = timers.findIndex((t) => !t.cancelled && t.at <= current);
        if (idx < 0) break;
        const [due] = timers.splice(idx, 1);
        due!.fn();
      }
    },
  };
}

function setupSurfaceEnv(opts: {
  quotas?: ConstructorParameters<typeof QuotaPolicy>[0]["quotas"];
  caps?: Readonly<Record<string, number>>;
  initialNow?: number;
  sessionMarks?: Readonly<Record<string, SessionRef>>;
} = {}) {
  const { sqlite, client } = createTestDb();
  const clock = createFakeScheduler(opts.initialNow ?? BASE_TIME);
  const emittedRecords: Array<{ type: string; data: unknown; id: string }> = [];
  const policy = new QuotaPolicy({
    ...(opts.quotas === undefined ? {} : { quotas: opts.quotas }),
    ...(opts.caps === undefined ? {} : { caps: opts.caps }),
  });

  const ledger = new OperationsLedger({
    db: () => client,
    transaction: (fn) => fn(client),
    policy,
    now: clock.now,
    schedule: clock.schedule,
    emitRecord: async (type, data, id) => {
      emittedRecords.push({ type: type.name, data, id });
    },
  });

  const actorOf = (caller: Caller): string => {
    if (caller.kind === "host") return "host";
    if (caller.kind === "handler") return `handler:${caller.handler}`;
    if (caller.principal?.kind === "owner") return "owner";
    if (caller.principal !== undefined) return `${caller.principal.kind}:${caller.principal.id}`;
    return `client:${caller.id}`;
  };

  const callerRunOf = (caller: Caller): string | undefined => {
    if (caller.kind === "client" && caller.principal?.kind === "run") {
      return String(caller.principal.id);
    }
    return undefined;
  };

  const marks = opts.sessionMarks ?? {};
  const sessionOfMark = (mark: string): SessionRef | undefined => marks[mark];

  const canControlSession = (ref: SessionRef, caller: Caller): boolean => {
    if (caller.kind === "host") return true;
    if (caller.kind === "client" && caller.principal?.kind === "owner") return true;
    if (caller.kind === "client" && caller.principal?.kind === "session") {
      return marks[caller.principal.id] === ref;
    }
    return false;
  };

  const poolViews = new PoolViews({
    db: () => client,
    ledger,
    policy,
    now: clock.now,
    isOwner: (c) => c.kind === "host" || (c.kind === "client" && c.principal?.kind === "owner"),
    actorOf,
    callerRunOf,
    canControlSession,
  });

  const pendingAsks = new PendingTurnAsks();

  const surface = createSessionsSurface({
    db: () => client,
    bootedAt: BASE_TIME,
    pendingAsks,
    ledger,
    poolViews,
    actorOf,
    callerRunOf,
    sessionOfMark,
    canControlSession,
  });

  return { sqlite, client, clock, policy, ledger, poolViews, pendingAsks, surface, emittedRecords };
}

describe("sessions surface", () => {
  test("10,000-session auth-before-count: viewer granted access only to session #9,999 sees exact count = 1 and that exact row", () => {
    const { sqlite, surface } = setupSurfaceEnv();
    const TOTAL = 10_000;

    // Bulk-insert 10,000 running sessions inside one SQLite transaction.
    const insertStmt = sqlite.prepare(`
      INSERT INTO sessions (
        ref, id, harness, native_id, seed, run, parent_session, cwd, model,
        state, active_turn, last_turn, started_at, last_activity_at, state_updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    sqlite.exec("BEGIN");
    for (let i = 0; i < TOTAL; i += 1) {
      const padded = String(i).padStart(5, "0");
      const id = `s-${padded}`;
      const ref = `codex native-${padded}`;
      insertStmt.run(
        ref,
        id,
        "codex",
        `native-${padded}`,
        `seed-${padded}`,
        null,
        null,
        `/work/project-${String(i % 4)}`,
        "gpt-5.4",
        "running",
        1,
        1,
        BASE_TIME + i,
        BASE_TIME + i,
        BASE_TIME + i,
      );
    }
    sqlite.exec("COMMIT");

    // 1. Snapshot returns ALL 10,000 rows (zero 64-item pre-auth cap!).
    const snap = surface.sources.sessions.snapshot("default", { seq: 10_000, at: BASE_TIME + TOTAL });
    expect(snap.rows).toHaveLength(TOTAL);

    // 2. Viewer granted access ONLY to session #9,999 (`s-09999`), far past item #64!
    const viewer9999 = makeAuth({
      isOwner: false,
      audience: "delegate",
      caller: {
        kind: "client",
        id: "viewer-9999" as never,
        principal: { kind: "client", id: "viewer-9999" as never },
      },
      principal: { kind: "client", id: "viewer-9999" as never },
      canCall: (action, targetArg) => action === "session.get" && targetArg === "s-09999",
    });

    const runningSlice = surface.slices.find((s) => s.id === "sessions.running")!;
    const ctx = makeSliceCtx(viewer9999, BASE_TIME + TOTAL);
    const visibleItems = [];
    for (const row of snap.rows) {
      const safe = surface.sources.sessions.visible(viewer9999, row);
      if (safe === null) continue;
      if (runningSlice.select && !runningSlice.select(safe, ctx)) continue;
      const item = runningSlice.project(safe, ctx);
      if (item !== null) visibleItems.push(item);
    }

    // Exact count = 1, and that exact row is `s-09999`!
    expect(visibleItems).toHaveLength(1);
    expect(visibleItems[0]!.subject).toEqual({ kind: "session", id: "s-09999" });
    expect(visibleItems[0]!.open).toEqual(target.entity("session", "s-09999"));
    expect(() => ItemSchema.parse(visibleItems[0])).not.toThrow();

    // 3. Unauthorized viewer sees 0 rows.
    const stranger = makeAuth({
      isOwner: false,
      audience: "model",
      caller: { kind: "client", id: "stranger" as never, principal: { kind: "client", id: "stranger" as never } },
      principal: { kind: "client", id: "stranger" as never },
      canCall: () => false,
    });
    const strangerVisible = snap.rows.filter((r) => surface.sources.sessions.visible(stranger, r) !== null);
    expect(strangerVisible).toHaveLength(0);

    // 4. `publicLine` redaction strips raw `cwd` from visible SafeRow and Item subtitle.
    const publicOwner = makeAuth({ audience: "publicLine" });
    const redactedSafe = surface.sources.sessions.visible(publicOwner, snap.rows[9999]!)!;
    expect(redactedSafe.redacted).toBe(true);
    expect(redactedSafe.cwd).toBeUndefined();
    const redactedItem = runningSlice.project(redactedSafe, makeSliceCtx(publicOwner))!;
    expect(redactedItem.subtitle).toBeUndefined();
    expect(redactedItem.title).not.toContain("/work/");

    sqlite.close();
  });

  test("keyed invalidation: commit for session B does not invalidate or re-read session A", () => {
    const { sqlite, client, surface } = setupSurfaceEnv();
    dbInsertSession(client, {
      ref: "codex sess-a" as SessionRef,
      id: "s-aaaa11" as NiwaSessionId,
      seed: "seed-a",
      startedAt: BASE_TIME,
    });
    dbInsertSession(client, {
      ref: "codex sess-b" as SessionRef,
      id: "s-bbbb22" as NiwaSessionId,
      seed: "seed-b",
      startedAt: BASE_TIME + 10,
    });
    dbUpdateModel(client, "codex sess-b" as SessionRef, "gpt-5.4" as never);

    // Commit touching ONLY session B via its ref (`SessionModel` / `SessionTurnEnded`).
    const commitB: Commit = {
      seq: 5,
      records: [
        makeFakeRecord(SessionModel.name, { session: "codex sess-b", model: "gpt-5.4" }, 4),
        makeFakeRecord(SessionTurnEnded.name, { session: "codex sess-b", turn: 1, how: "completed" }, 5),
      ],
    };
    const changes = surface.sources.sessions.affected(commitB);
    expect(changes).toEqual([{ kind: "keys", keys: ["s-bbbb22"] }]);

    // O(K) lookup reads ONLY session B, never session A.
    const looked = surface.sources.sessions.lookup(["s-bbbb22"], { seq: 5, at: BASE_TIME + 20 });
    expect(looked.rows.map((r) => r.id)).toEqual(["s-bbbb22"]);
    expect(looked.rows[0]!.model).toBe("gpt-5.4");

    // Unrelated domain commits yield ZERO changes.
    const unrelated: Commit = {
      seq: 6,
      records: [makeFakeRecord("task.created", { id: "task-1" }, 6)],
    };
    expect(surface.sources.sessions.affected(unrelated)).toEqual([]);

    // Same-commit SessionStarted + SessionMcpStatus resolves ref -> id cleanly without reset.
    const commitC: Commit = {
      seq: 7,
      records: [
        makeFakeRecord(SessionStarted.name, { session: "codex sess-c", id: "s-cccc33" }, 7),
        makeFakeRecord(SessionMcpStatus.name, { session: "codex sess-c", server: "github", status: "failed" }, 8),
      ],
    };
    expect(surface.sources.sessions.affected(commitC)).toEqual([{ kind: "keys", keys: ["s-cccc33"] }]);

    sqlite.close();
  });

  test("in-memory cooldown entry & expiry and operation updates fire listen() with ZERO journal writes", () => {
    const { sqlite, clock, ledger, surface, emittedRecords } = setupSurfaceEnv({
      quotas: {
        strict: true,
        pools: { "openai-main": { concurrency: 2 } },
        routes: { codex: { default: { pool: "openai-main" } } },
      },
    });

    const scopeEvents: Array<{ change: Change<string>; generation: number }> = [];
    const opEvents: Array<{ change: Change<string>; generation: number }> = [];
    const offScopes = surface.sources.poolScopes.listen!((change, generation) => {
      scopeEvents.push({ change, generation });
    });
    const offOps = surface.sources.poolOperations.listen!((change, generation) => {
      opEvents.push({ change, generation });
    });

    try {
      // 1. Cooldown entry fires listen() immediately with ZERO journal writes!
      const cooldownUntil = BASE_TIME + 30_000;
      ledger.setLocalCooldown({
        scope: "pool:openai-main",
        gate: "gated",
        untilMs: cooldownUntil,
        source: "provider-429",
      });

      expect(emittedRecords).toHaveLength(0);
      expect(scopeEvents).toHaveLength(1);
      expect(scopeEvents[0]!.change).toEqual({ kind: "keys", keys: ["pool:openai-main"] });
      const entryGen = scopeEvents[0]!.generation;
      expect(entryGen).toBeGreaterThan(0);

      // Snapshot/lookup reflects cooling state with exact nextChangeAt = cooldownUntil.
      const coolingBatch = surface.sources.poolScopes.lookup(["pool:openai-main"], { seq: 0, at: clock.now() });
      expect(coolingBatch.rows).toHaveLength(1);
      const ownerAuth = makeAuth();
      const safeCooling = surface.sources.poolScopes.visible(ownerAuth, coolingBatch.rows[0]!)!;
      expect(safeCooling.gate).toBe("gated");
      expect(surface.sources.poolScopes.nextChangeAt?.(safeCooling, clock.now())).toBe(cooldownUntil);

      const coolingSlice = surface.slices.find((s) => s.id === "pools.cooling")!;
      const coolingItem = coolingSlice.project(safeCooling, makeSliceCtx(ownerAuth, clock.now()))!;
      expect(coolingItem.measures).toContainEqual({ kind: "time", at: cooldownUntil, meaning: "cooldown" });
      expect(coolingItem.nextChangeAt).toBe(cooldownUntil);
      expect(coolingItem.open).toEqual(target.screen("sessions.pools"));
      expect(() => ItemSchema.parse(coolingItem)).not.toThrow();

      // 2. Advance host clock past cooldown expiry -> scheduled drain() fires listen() with ZERO journal writes!
      clock.advanceTo(cooldownUntil);

      expect(emittedRecords).toHaveLength(0);
      expect(scopeEvents).toHaveLength(2);
      expect(scopeEvents[1]!.change).toEqual({ kind: "keys", keys: ["pool:openai-main"] });
      expect(scopeEvents[1]!.generation).toBeGreaterThan(entryGen);

      // Scope transitioned to `half-open` (awaiting probe) with no remaining cooldown deadline.
      const expiredBatch = surface.sources.poolScopes.lookup(["pool:openai-main"], { seq: 0, at: clock.now() });
      const safeExpired = surface.sources.poolScopes.visible(ownerAuth, expiredBatch.rows[0]!)!;
      expect(safeExpired.gate).toBe("half-open");
      expect(surface.sources.poolScopes.nextChangeAt?.(safeExpired, clock.now())).toBeUndefined();

      // 3. Clearing cooldown back to open fires listen() again with ZERO journal writes and removes item from pools.cooling.
      ledger.setLocalCooldown({ scope: "pool:openai-main", gate: "open", untilMs: null });
      expect(emittedRecords).toHaveLength(0);
      expect(scopeEvents).toHaveLength(3);
      const openRow = surface.sources.poolScopes.lookup(["pool:openai-main"], { seq: 0, at: clock.now() }).rows[0]!;
      const safeOpen = surface.sources.poolScopes.visible(ownerAuth, openRow)!;
      expect(coolingSlice.select?.(safeOpen, makeSliceCtx(ownerAuth, clock.now()))).toBe(false);

      // 4. Operation admission emits synchronously to `pools.operations.source.listen()` with ZERO journal writes.
      const route = ledger.policy.resolve("codex");
      const ad = ledger.tryAdmit({
        actor: "owner",
        action: "session.send",
        originKind: "owner",
        route,
      });
      expect(ad.ok).toBe(true);
      if (ad.ok) {
        expect(
          opEvents.some((e) => e.change.kind === "keys" && e.change.keys.includes(ad.lease.op)),
        ).toBe(true);
      }
      expect(emittedRecords).toHaveLength(0);
    } finally {
      offScopes();
      offOps();
      ledger.dispose();
      sqlite.close();
    }
  });

  test("pools.capacity strictly distinguishes finite cap (number), unbounded (limit: null), and zero (limit: 0)", () => {
    const { sqlite, client, ledger, pendingAsks } = setupSurfaceEnv();
    const mockPools: PoolListItem[] = [
      {
        id: "finite-pool",
        scope: "pool:finite-pool",
        generation: 1,
        cap: 4,
        active: 2,
        queued: 0,
        eligible: 0,
        blocked: 0,
        gate: "open",
        lanes: [],
      },
      {
        id: "unbounded-pool",
        scope: "harness:unbounded-pool",
        generation: 1,
        active: 3,
        queued: 0,
        eligible: 0,
        blocked: 0,
        gate: "open",
        lanes: [],
      },
      {
        id: "zero-pool",
        scope: "pool:zero-pool",
        generation: 1,
        cap: 0,
        active: 0,
        queued: 1,
        eligible: 0,
        blocked: 1,
        gate: "open",
        lanes: [],
      },
    ];

    const surface = createSessionsSurface({
      db: () => client,
      bootedAt: BASE_TIME,
      pendingAsks,
      ledger,
      poolViews: {
        listAllPoolItems: () => ({ asOf: BASE_TIME, rev: 1, items: mockPools }),
        listOperationSnapshots: () => ({ asOf: BASE_TIME, rev: 1, rows: [] }),
      },
      actorOf: () => "owner",
      callerRunOf: () => undefined,
      sessionOfMark: () => undefined,
      canControlSession: () => true,
    });

    const ownerAuth = makeAuth();
    const snap = surface.sources.poolScopes.snapshot("default", { seq: 1, at: BASE_TIME });
    const capacitySlice = surface.slices.find((s) => s.id === "pools.capacity")!;
    const items = snap.rows
      .map((r) => surface.sources.poolScopes.visible(ownerAuth, r))
      .filter((r): r is NonNullable<typeof r> => r !== null)
      .filter((r) => capacitySlice.select?.(r, makeSliceCtx(ownerAuth)) ?? true)
      .map((r) => capacitySlice.project(r, makeSliceCtx(ownerAuth))!);

    const byId = new Map(items.map((it) => [it.id, it]));
    const finiteItem = byId.get("pool-cap/pool:finite-pool")!;
    const unboundedItem = byId.get("pool-cap/harness:unbounded-pool")!;
    const zeroItem = byId.get("pool-cap/pool:zero-pool")!;

    expect(finiteItem.measures[0]).toEqual({ kind: "capacity", used: 2, limit: 4, unit: "slots" });
    expect(unboundedItem.measures[0]).toEqual({ kind: "capacity", used: 3, limit: null, unit: "slots" });
    expect(zeroItem.measures[0]).toEqual({ kind: "capacity", used: 0, limit: 0, unit: "slots" });
    expect(zeroItem.severity).toBe("notice");
    for (const it of items) {
      expect(it.open).toEqual(target.screen("sessions.pools"));
      expect(() => ItemSchema.parse(it)).not.toThrow();
    }

    ledger.dispose();
    sqlite.close();
  });

  test("pools.operations emits canonical decisionKey 'operation:<op>' for uncertain rows, supports poolRows, and enforces per-row viewer auth", () => {
    const { sqlite, client, ledger, surface } = setupSurfaceEnv({
      quotas: {
        strict: true,
        pools: { "anthropic-main": { concurrency: 2 } },
        routes: { claude: { default: { pool: "anthropic-main" } } },
      },
    });
    const route = ledger.policy.resolve("claude");

    client
      .insert(sessionOperationTable)
      .values([
        {
          op: "op-unc-1",
          actor: "client:alice",
          clientKey: "k-alice",
          digest: "d-alice",
          action: "session.send",
          inputRef: "pref:in:1",
          grantRef: "client:alice",
          originKind: "client",
          originLabel: "alice-job",
          untilMilestone: "settled",
          run: null,
          step: null,
          session: null,
          route: JSON.stringify(route),
          state: "uncertain",
          phase: "reconcile",
          created: BASE_TIME,
          deadline: null,
          due: null,
          attempt: 1,
          validation: 0,
          policy: JSON.stringify({ driverMode: "background" }),
          sessionOrder: 1,
          cancelAt: null,
          reason: "host restarted while delivery was unconfirmed",
          rev: 3,
        },
        {
          op: "op-bob-2",
          actor: "client:bob",
          clientKey: "k-bob",
          digest: "d-bob",
          action: "session.send",
          inputRef: "pref:in:2",
          grantRef: "client:bob",
          originKind: "client",
          originLabel: "bob-job",
          untilMilestone: "settled",
          run: null,
          step: null,
          session: null,
          route: JSON.stringify(route),
          state: "queued",
          phase: "queued",
          created: BASE_TIME + 100,
          deadline: null,
          due: null,
          attempt: 0,
          validation: 0,
          policy: JSON.stringify({ driverMode: "background" }),
          sessionOrder: 1,
          cancelAt: null,
          reason: null,
          rev: 1,
        },
      ])
      .run();

    expect(poolRows).toBe(POOLS_OPERATIONS_SOURCE_ID);

    // Host-level slice composition using `poolRows`.
    const customBlockedSlice = defineSlice({
      id: "local.blocked",
      source: poolRows,
      select: (row) => row.state === "uncertain",
      project: (row) => ({
        id: "op/" + row.id,
        subject: { kind: "operation", id: row.id },
        decisionKey: row.decisionKey,
        severity: "act",
        origin: "system",
        short: "Сверить",
        title: "Проверить исход операции",
        measures: [],
        commands: [],
        open: target.entity("operation", row.id),
      }),
    });
    expect(customBlockedSlice.source).toBe("pools.operations.source");

    const snap = surface.sources.poolOperations.snapshot("default", { seq: 1, at: BASE_TIME + 200 });
    expect(snap.rows).toHaveLength(2);

    const opsSlice = surface.slices.find((s) => s.id === "pools.operations")!;
    const ownerAuth = makeAuth();
    const ownerRows = snap.rows
      .map((r) => surface.sources.poolOperations.visible(ownerAuth, r))
      .filter((r): r is NonNullable<typeof r> => r !== null);
    expect(ownerRows).toHaveLength(2);

    const uncSafe = ownerRows.find((r) => r.id === "op-unc-1")!;
    expect(uncSafe.canResolve).toBe(true);
    expect(uncSafe.decisionKey).toBe(operationDecisionKey("op-unc-1"));
    expect(uncSafe.decisionKey).toBe("operation:op-unc-1");

    const uncItem = opsSlice.project(uncSafe, makeSliceCtx(ownerAuth, BASE_TIME + 200))!;
    expect(uncItem.decisionKey).toBe("operation:op-unc-1");
    expect(uncItem.severity).toBe("urgent");
    expect(uncItem.open).toEqual(target.screen("sessions.operations", { id: "op-unc-1" }));
    expect(() => ItemSchema.parse(uncItem)).not.toThrow();

    const customItem = customBlockedSlice.project(uncSafe, makeSliceCtx(ownerAuth, BASE_TIME + 200))!;
    expect(customItem.decisionKey).toBe("operation:op-unc-1");
    expect(() => ItemSchema.parse(customItem)).not.toThrow();

    // Per-row auth: Alice sees ONLY op-unc-1 (with canResolve: false), NEVER Bob's op-bob-2!
    const aliceAuth = makeAuth({
      isOwner: false,
      audience: "delegate",
      caller: { kind: "client", id: "alice" as never, principal: { kind: "client", id: "alice" as never } },
      principal: { kind: "client", id: "alice" as never },
      canCall: (act) => act === "session.pool.operations",
    });
    const aliceVisible = snap.rows
      .map((r) => surface.sources.poolOperations.visible(aliceAuth, r))
      .filter((r): r is NonNullable<typeof r> => r !== null);
    expect(aliceVisible.map((r) => r.id)).toEqual(["op-unc-1"]);
    expect(aliceVisible[0]!.canResolve).toBe(false);

    // Bob sees ONLY op-bob-2!
    const bobAuth = makeAuth({
      isOwner: false,
      audience: "delegate",
      caller: { kind: "client", id: "bob" as never, principal: { kind: "client", id: "bob" as never } },
      principal: { kind: "client", id: "bob" as never },
      canCall: (act) => act === "session.pool.operations",
    });
    const bobVisible = snap.rows
      .map((r) => surface.sources.poolOperations.visible(bobAuth, r))
      .filter((r): r is NonNullable<typeof r> => r !== null);
    expect(bobVisible.map((r) => r.id)).toEqual(["op-bob-2"]);

    // Unauthorized caller sees zero rows!
    const unauth = makeAuth({
      isOwner: false,
      audience: "model",
      caller: { kind: "client", id: "alice" as never, principal: { kind: "client", id: "alice" as never } },
      principal: { kind: "client", id: "alice" as never },
      canCall: () => false,
    });
    expect(snap.rows.map((r) => surface.sources.poolOperations.visible(unauth, r)).filter(Boolean)).toEqual([]);

    ledger.dispose();
    sqlite.close();
  });

  test("sessions.questions fires in-memory listen() on open, deliver, and answer with ZERO journal writes and enforces session auth", () => {
    const { sqlite, client, pendingAsks, surface, emittedRecords } = setupSurfaceEnv({
      sessionMarks: { "mark-a": "codex native-a" as SessionRef },
    });

    dbInsertSession(client, {
      ref: "codex native-a" as SessionRef,
      id: "s-aska11" as NiwaSessionId,
      seed: "seed-a",
      startedAt: BASE_TIME,
    });
    dbInsertSession(client, {
      ref: "codex native-b" as SessionRef,
      id: "s-askb22" as NiwaSessionId,
      seed: "seed-b",
      startedAt: BASE_TIME,
    });

    const events: Array<{ change: Change<string>; generation: number }> = [];
    const off = surface.sources.questions.listen!((change, generation) => {
      events.push({ change, generation });
    });

    try {
      const handleA = pendingAsks.register({
        id: "ask-1",
        session: "codex native-a" as SessionRef,
        schema: z.object({ ok: z.boolean() }),
        jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } },
      });
      const handleB = pendingAsks.register({
        id: "ask-2",
        session: "codex native-b" as SessionRef,
        schema: z.object({ ok: z.boolean() }),
        jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } },
      });

      expect(emittedRecords).toHaveLength(0);
      expect(events).toHaveLength(2);
      expect(events[0]!.change).toEqual({ kind: "keys", keys: ["ask-1"] });
      expect(events[1]!.change).toEqual({ kind: "keys", keys: ["ask-2"] });

      // Mark delivered -> listen fires again and slice escalates severity from `act` to `urgent`.
      const qSlice = surface.slices.find((s) => s.id === "sessions.questions")!;
      const ownerAuth = makeAuth();
      const beforeDeliver = surface.sources.questions.lookup(["ask-1"], { seq: 0, at: BASE_TIME }).rows[0]!;
      const itemBefore = qSlice.project(
        surface.sources.questions.visible(ownerAuth, beforeDeliver)!,
        makeSliceCtx(ownerAuth),
      )!;
      expect(itemBefore.severity).toBe("act");
      expect(itemBefore.decisionKey).toBe(questionDecisionKey("ask-1"));
      expect(itemBefore.open).toEqual(target.entity("session", "s-aska11"));

      handleA.markDelivered({ status: "queued", turn: 1 });
      expect(events).toHaveLength(3);
      const afterDeliver = surface.sources.questions.lookup(["ask-1"], { seq: 0, at: BASE_TIME }).rows[0]!;
      const itemAfter = qSlice.project(
        surface.sources.questions.visible(ownerAuth, afterDeliver)!,
        makeSliceCtx(ownerAuth),
      )!;
      expect(itemAfter.severity).toBe("urgent");
      expect(() => ItemSchema.parse(itemAfter)).not.toThrow();

      // Session principal for `mark-a` sees ONLY `ask-1`, NOT foreign `ask-2`!
      const sessionAAuth = makeAuth({
        isOwner: false,
        audience: "model",
        caller: {
          kind: "client",
          id: "sess-a" as never,
          principal: { kind: "session", id: "mark-a" as never },
        },
        principal: { kind: "session", id: "mark-a" as never },
        canCall: (act) => act === "submit-answer" || act === "session.open-questions",
      });
      const allRows = surface.sources.questions.snapshot("default", { seq: 0, at: BASE_TIME }).rows;
      const visibleToA = allRows
        .map((r) => surface.sources.questions.visible(sessionAAuth, r))
        .filter((r): r is NonNullable<typeof r> => r !== null);
      expect(visibleToA.map((r) => r.id)).toEqual(["ask-1"]);

      // Answering removes the question and notifies listen() immediately with ZERO journal writes.
      pendingAsks.submit({
        question: "ask-1",
        value: { ok: true },
        caller: { kind: "host" },
        sessionOfMark: () => undefined,
      });
      expect(events).toHaveLength(4);
      expect(surface.sources.questions.lookup(["ask-1"], { seq: 0, at: BASE_TIME }).rows).toEqual([]);
      expect(emittedRecords).toHaveLength(0);

      handleB.fail(new Error("cleanup"));
      void handleB.promise.catch(() => {});
    } finally {
      off();
      pendingAsks.dispose();
      sqlite.close();
    }
  });

  test("all 8 slices, realpath inScope() boundary isolation, UI_MODULE manifest match, and plugin offers", () => {
    const tmp = mkdtempSync(join(tmpdir(), "niwa-sessions-surface-"));
    const repoDir = join(tmp, "repo");
    const subDir = join(repoDir, "pkg");
    const siblingDir = join(tmp, "repo-extra");
    const repoLink = join(tmp, "repo-link");
    mkdirSync(subDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    symlinkSync(repoDir, repoLink);

    const { sqlite, client, surface, ledger } = setupSurfaceEnv();
    try {
      // Seed parent session with spend + broken MCP, and child session in sibling dir.
      dbInsertSession(client, {
        ref: "claude parent-1" as SessionRef,
        id: "s-parent1" as NiwaSessionId,
        seed: "seed-p",
        run: "run-alpha",
        cwd: subDir,
        startedAt: BASE_TIME,
      });
      dbUpdateModel(client, "claude parent-1" as SessionRef, "claude-opus-4-6" as never);
      dbRecordTurnStarted(client, "claude parent-1" as SessionRef, 1, BASE_TIME + 10);
      dbRecordTurnEnded(client, {
        ref: "claude parent-1" as SessionRef,
        turn: 1,
        how: "completed",
        at: BASE_TIME + 50,
        usage: { input: 1000, output: 500, total: 1500, costUsd: 1.25 },
      });
      dbRecordTurnStarted(client, "claude parent-1" as SessionRef, 2, BASE_TIME + 60);
      dbRecordMcpStatus(client, "claude parent-1" as SessionRef, {
        server: "gitlab",
        status: "needs-auth",
        reason: "token expired",
      });

      dbInsertSession(client, {
        ref: "claude child-1" as SessionRef,
        id: "s-child01" as NiwaSessionId,
        seed: "seed-c",
        run: "run-alpha",
        parentSession: "claude parent-1" as SessionRef,
        cwd: siblingDir,
        startedAt: BASE_TIME + 70,
      });

      const ownerAuth = makeAuth();
      const snap = surface.sources.sessions.snapshot("default", { seq: 10, at: BASE_TIME + 100 });
      const safeRows = snap.rows
        .map((r) => surface.sources.sessions.visible(ownerAuth, r))
        .filter((r): r is NonNullable<typeof r> => r !== null);

      const sliceById = new Map(surface.slices.map((s) => [s.id, s]));
      expect([...sliceById.keys()].sort()).toEqual([
        "pools.capacity",
        "pools.cooling",
        "pools.operations",
        "sessions.mcp",
        "sessions.questions",
        "sessions.running",
        "sessions.spend",
        "sessions.tree",
      ]);

      // `sessions.spend` emits USD money measure.
      const spendSlice = sliceById.get("sessions.spend")!;
      const spendItems = safeRows
        .filter((r) => spendSlice.select?.(r, makeSliceCtx(ownerAuth)) ?? true)
        .map((r) => spendSlice.project(r, makeSliceCtx(ownerAuth))!);
      expect(spendItems).toHaveLength(1);
      expect(spendItems[0]!.measures).toEqual([{ kind: "money", currency: "USD", amount: "1.25" }]);
      expect(() => ItemSchema.parse(spendItems[0])).not.toThrow();

      // `sessions.mcp` surfaces needs-auth as `act`.
      const mcpSlice = sliceById.get("sessions.mcp")!;
      const mcpItems = safeRows
        .filter((r) => mcpSlice.select?.(r, makeSliceCtx(ownerAuth)) ?? true)
        .map((r) => mcpSlice.project(r, makeSliceCtx(ownerAuth))!);
      expect(mcpItems).toHaveLength(1);
      expect(mcpItems[0]!.severity).toBe("act");
      expect(mcpItems[0]!.measures).toEqual([{ kind: "count", value: 1, total: 1, label: "MCP" }]);
      expect(() => ItemSchema.parse(mcpItems[0])).not.toThrow();

      // `sessions.tree` surfaces child session linked to parent.
      const treeSlice = sliceById.get("sessions.tree")!;
      const treeItems = safeRows
        .filter((r) => treeSlice.select?.(r, makeSliceCtx(ownerAuth)) ?? true)
        .map((r) => treeSlice.project(r, makeSliceCtx(ownerAuth))!);
      expect(treeItems).toHaveLength(1);
      expect(treeItems[0]!.title).toContain("s-parent1 → s-child01");
      expect(() => ItemSchema.parse(treeItems[0])).not.toThrow();

      // `inScope`: strict realpath directory boundaries (`/repo-extra` MUST NOT match `/repo`, symlink MUST match).
      const parentSafe = safeRows.find((r) => r.id === "s-parent1")!;
      const childSafe = safeRows.find((r) => r.id === "s-child01")!;
      const projectScope: ResolvedScope = { kind: "project", root: "r1", rootPath: repoDir };
      const symlinkScope: ResolvedScope = { kind: "project", root: "r1", rootPath: repoLink };
      expect(surface.sources.sessions.inScope?.(projectScope, parentSafe)).toBe(true);
      expect(surface.sources.sessions.inScope?.(symlinkScope, parentSafe)).toBe(true);
      expect(surface.sources.sessions.inScope?.(projectScope, childSafe)).toBe(false);
      expect(surface.sources.sessions.inScope?.(symlinkScope, childSafe)).toBe(false);
      expect(surface.sources.sessions.inScope?.({ kind: "empty", reason: "unknown" }, parentSafe)).toBe(false);
      expect(surface.sources.sessions.inScope?.({ kind: "run", run: "run-alpha" }, parentSafe)).toBe(true);
      expect(surface.sources.sessions.inScope?.({ kind: "run", run: "run-beta" }, parentSafe)).toBe(false);
      expect(surface.sources.sessions.inScope?.({ kind: "session", session: "s-parent1" }, childSafe)).toBe(true);

      // UI_MODULE manifest matches `src/ui/index.tsx` default bundle.
      const mod = sessionsUiModule();
      expect(mod.id).toBe("sessions");
      expect(sessionsUiBundle.id).toBe("sessions");
      expect(mod.screens.map((s) => s.id).sort()).toEqual(Object.keys(sessionsUiBundle.screens).sort());
      expect(mod.screens.find((s) => s.id === "sessions.session")?.owns).toBe("session");
      expect(mod.screens.find((s) => s.id === "sessions.operations")?.owns).toBe("operation");

      // Plugin setup offers all 4 SURFACE_SOURCEs, all 8 GLANCE_SLICEs, and 1 UI_MODULE (zero COCKPIT_MODULE!).
      const offered: Array<{ key: unknown; value: unknown }> = [];
      const stubApi: Partial<PluginApi> = {
        db: {
          open: true,
          client,
          drizzle: client,
          sqlite,
          migrate: () => {},
          transaction: (fn) => fn({ client, sqlite } as never),
          appliedMigrations: () => [],
        },
        declare: () => {},
        action: () => {},
        offer: (key: unknown, value: unknown) => {
          offered.push({ key, value });
        },
        on: () => {},
        service: () => {},
        summarize: () => {},
        journal: () => undefined,
        offers: () => [],
      };
      sessions().setup(stubApi as PluginApi);

      const offeredSources = offered.filter((o) => o.key === SURFACE_SOURCE);
      const offeredSlices = offered.filter((o) => o.key === GLANCE_SLICE);
      const offeredModules = offered.filter((o) => o.key === UI_MODULE);
      expect(offeredSources.map((o) => (o.value as { id: string }).id).sort()).toEqual([
        POOLS_OPERATIONS_SOURCE_ID,
        POOLS_SCOPES_SOURCE_ID,
        SESSIONS_QUESTIONS_SOURCE_ID,
        SESSIONS_SOURCE_ID,
      ]);
      expect(offeredSlices).toHaveLength(8);
      expect(offeredModules).toHaveLength(1);
      expect((offeredModules[0]!.value as { id: string }).id).toBe("sessions");
    } finally {
      ledger.dispose();
      sqlite.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("sessions.running & sessions.tree compute Kimi CPM progress over parent->child subagent trees with auth-before-count and homogeneous fallback", () => {
    const { sqlite, client, surface, ledger } = setupSurfaceEnv();
    try {
      const parentRef = "claude p-root" as SessionRef;
      const child1Ref = "codex c-fast" as SessionRef;
      const child2Ref = "claude c-done" as SessionRef;
      const unrelatedRef = "claude u-other" as SessionRef;

      dbInsertSession(client, {
        ref: parentRef,
        id: "s-aa0001" as NiwaSessionId,
        seed: "seed-p",
        startedAt: BASE_TIME,
      });
      dbRecordTurnStarted(client, parentRef, 1, BASE_TIME + 1);

      dbInsertSession(client, {
        ref: child1Ref,
        id: "s-aa0002" as NiwaSessionId,
        seed: "seed-c1",
        parentSession: parentRef,
        startedAt: BASE_TIME + 2,
      });
      dbRecordTurnStarted(client, child1Ref, 1, BASE_TIME + 3);

      dbInsertSession(client, {
        ref: child2Ref,
        id: "s-aa0003" as NiwaSessionId,
        seed: "seed-c2",
        parentSession: parentRef,
        startedAt: BASE_TIME + 4,
      });
      dbRecordTurnStarted(client, child2Ref, 1, BASE_TIME + 5);
      dbRecordTurnEnded(client, { ref: child2Ref, turn: 1, at: BASE_TIME + 6, how: "completed" });
      sqlite.exec(`UPDATE sessions SET state = 'ended' WHERE id = 's-aa0003'`);

      dbInsertSession(client, {
        ref: unrelatedRef,
        id: "s-bb9999" as NiwaSessionId,
        seed: "seed-u",
        startedAt: BASE_TIME + 7,
      });

      // Seed realized rounds & tool calls in existing `session_round_fact` / `session_tool_fact` tables:
      // parent = 2 rounds, 2 calls; child1 (active) = 5 rounds, 4 calls (latest pending tool = edit_file);
      // child2 (done) = 3 rounds, 2 calls.
      // Expected Kimi CPM on parent: C = 2 + max(5, 3) = 7, W = 2 + 5 + 3 = 10, P = 10/7 = 1.43, toolCalls = 8.
      const insertRounds = (sess: string, count: number) => {
        for (let i = 1; i <= count; i += 1) {
          client
            .insert(sessionRoundFactTable)
            .values({
              session: sess,
              op: `op-${sess}`,
              n: 1,
              roundId: `r-${String(i)}`,
              at: BASE_TIME + i * 100,
              ordinal: i,
              final: i === count ? 1 : 0,
              coverage: "full",
            })
            .run();
        }
      };
      insertRounds(parentRef, 2);
      insertRounds(child1Ref, 5);
      insertRounds(child2Ref, 3);

      client
        .insert(sessionToolFactTable)
        .values([
          { session: parentRef, op: "op-p", n: 1, callId: "p1", tool: "read_file", started: 100, ended: 120, status: "done" },
          { session: parentRef, op: "op-p", n: 1, callId: "p2", tool: "spawn", started: 130, ended: 140, status: "done" },
          { session: child1Ref, op: "op-c1", n: 1, callId: "c1-1", tool: "grep", started: 200, ended: 220, status: "done" },
          { session: child1Ref, op: "op-c1", n: 1, callId: "c1-2", tool: "read_file", started: 230, ended: 250, status: "done" },
          { session: child1Ref, op: "op-c1", n: 1, callId: "c1-3", tool: "bash", started: 260, ended: 280, status: "done" },
          { session: child1Ref, op: "op-c1", n: 1, callId: "c1-4", tool: "edit_file", started: 290, ended: null, status: "pending" },
          { session: child2Ref, op: "op-c2", n: 1, callId: "c2-1", tool: "read_file", started: 200, ended: 220, status: "done" },
          { session: child2Ref, op: "op-c2", n: 1, callId: "c2-2", tool: "write_file", started: 230, ended: 250, status: "done" },
        ])
        .run();

      const snap = surface.sources.sessions.snapshot("default", { seq: 10, at: BASE_TIME + 1000 });
      const ownerAuth = makeAuth();
      const runningSlice = surface.slices.find((s) => s.id === "sessions.running")!;
      const treeSlice = surface.slices.find((s) => s.id === "sessions.tree")!;

      const parentRow = snap.rows.find((r) => r.id === "s-aa0001")!;
      const child1Row = snap.rows.find((r) => r.id === "s-aa0002")!;
      const parentSafe = surface.sources.sessions.visible(ownerAuth, parentRow)!;
      const child1Safe = surface.sources.sessions.visible(ownerAuth, child1Row)!;

      const parentItem = runningSlice.project(parentSafe, makeSliceCtx(ownerAuth))!;
      expect(() => ItemSchema.parse(parentItem)).not.toThrow();
      expect(parentItem.progress?.unit).toBe("rounds");
      expect(parentItem.progress?.criticalSteps).toBe(7);
      expect(parentItem.progress?.totalWork).toBe(10);
      expect(parentItem.progress?.parallelism).toBe(1.43);
      expect(parentItem.progress?.toolCalls).toBe(8);
      expect(parentItem.progress?.bottleneck?.id).toBe("s-aa0002");
      const rootNode = parentItem.progress?.tree[0]!;
      expect(rootNode.critical).toBe(true);
      expect(rootNode.children).toHaveLength(2);
      expect(rootNode.children?.find((c) => c.id === "s-aa0002")?.critical).toBe(true);
      expect(rootNode.children?.find((c) => c.id === "s-aa0002")?.activeTool).toBe("edit_file");
      expect(rootNode.children?.find((c) => c.id === "s-aa0003")?.critical).toBeUndefined();

      // `sessions.tree` on active child1 projects parent -> child1 Kimi CPM tree
      const treeItem = treeSlice.project(child1Safe, makeSliceCtx(ownerAuth))!;
      expect(() => ItemSchema.parse(treeItem)).not.toThrow();
      expect(treeItem.progress?.unit).toBe("rounds");
      expect(treeItem.progress?.criticalSteps).toBe(7);
      expect(treeItem.progress?.totalWork).toBe(7);
      expect(treeItem.progress?.tree[0]?.id).toBe("s-aa0001");
      expect(treeItem.progress?.tree[0]?.children?.[0]?.id).toBe("s-aa0002");
      expect(treeItem.progress?.tree[0]?.children?.[0]?.activeTool).toBe("edit_file");

      // Auth-before-count on child tree: viewer granted ONLY parent + child1 never sees child2 in progress.tree or totalWork!
      const partialAuth = makeAuth({
        isOwner: false,
        audience: "owner",
        caller: { kind: "client", id: "scoped" as never, principal: { kind: "client", id: "scoped" as never } },
        principal: { kind: "client", id: "scoped" as never },
        canCall: (act, tgt) => act === "session.get" && (tgt === "s-aa0001" || tgt === "s-aa0002"),
      });
      const partialParentSafe = surface.sources.sessions.visible(partialAuth, parentRow)!;
      const partialItem = runningSlice.project(partialParentSafe, makeSliceCtx(partialAuth))!;
      expect(partialItem.progress?.totalWork).toBe(7); // ONLY parent(2) + child1(5), child2(3) excluded!
      expect(JSON.stringify(partialItem.progress)).not.toContain("s-aa0003");

      // publicLine drops tree, bottleneck, and activeTool while preserving safe aggregates
      const pubAuth = makeAuth({ audience: "publicLine" });
      const pubParentSafe = surface.sources.sessions.visible(pubAuth, parentRow)!;
      const pubItem = runningSlice.project(pubParentSafe, makeSliceCtx(pubAuth))!;
      expect(pubItem.progress?.tree).toEqual([]);
      expect(pubItem.progress?.bottleneck).toBeUndefined();
      expect(pubItem.progress?.criticalSteps).toBe(7);
      expect(JSON.stringify(pubItem.progress)).not.toContain("edit_file");

      // Keyed `session.tool.delta` on child1 invalidates child1 AND its parent (NEVER unrelated s-bb9999!)
      const deltaCommit: Commit = {
        seq: 11,
        at: { seq: 11, at: BASE_TIME + 2000 },
        records: [{ type: "session.tool.delta", data: { session: child1Ref } }],
      };
      expect(surface.sources.sessions.affected(deltaCommit)).toEqual([
        { kind: "keys", keys: ["s-aa0002", "s-aa0001"] },
      ]);

      // Homogeneous fallback: add a child with turns=2 and ZERO round facts -> whole parent DAG switches to "turns"
      const child3Ref = "codex c-turns" as SessionRef;
      dbInsertSession(client, {
        ref: child3Ref,
        id: "s-aa0004" as NiwaSessionId,
        seed: "seed-c3",
        parentSession: parentRef,
        startedAt: BASE_TIME + 10,
      });
      dbRecordTurnStarted(client, child3Ref, 2, BASE_TIME + 11);
      const snap2 = surface.sources.sessions.snapshot("default", { seq: 12, at: BASE_TIME + 3000 });
      const parentSafe2 = surface.sources.sessions.visible(
        ownerAuth,
        snap2.rows.find((r) => r.id === "s-aa0001")!,
      )!;
      const parentItem2 = runningSlice.project(parentSafe2, makeSliceCtx(ownerAuth))!;
      expect(parentItem2.progress?.unit).toBe("turns");
      expect(parentItem2.progress?.criticalSteps).toBe(3); // parent(1t) + max(child1(1t), child2(1t), child3(2t)) = 3
    } finally {
      ledger.dispose();
      sqlite.close();
    }
  });

  test("sessions.running and sessions.tree report origin system for background sessions only and keep owner, run and interactive sessions as agent", () => {
    const { sqlite, client, surface, ledger } = setupSurfaceEnv();
    try {
      const visibleRef = "claude visible-1" as SessionRef;
      const backgroundRef = "claude background-1" as SessionRef;
      const ownerRef = "claude owner-1" as SessionRef;
      const workflowRef = "claude workflow-1" as SessionRef;
      const sessionRef = "claude session-1" as SessionRef;
      const backgroundChildRef = "claude background-child" as SessionRef;
      const visibleChildRef = "claude visible-child" as SessionRef;

      dbInsertSession(client, {
        ref: visibleRef,
        id: "s-vis001" as NiwaSessionId,
        seed: "seed-v",
        originKind: "client",
        background: false,
        startedAt: BASE_TIME,
      });
      dbRecordTurnStarted(client, visibleRef, 1, BASE_TIME + 1);

      dbInsertSession(client, {
        ref: backgroundRef,
        id: "s-bg0001" as NiwaSessionId,
        seed: "seed-b",
        originKind: "handler",
        background: true,
        startedAt: BASE_TIME + 2,
      });
      dbRecordTurnStarted(client, backgroundRef, 1, BASE_TIME + 3);

      dbInsertSession(client, {
        ref: ownerRef,
        id: "s-own001" as NiwaSessionId,
        seed: "seed-o",
        originKind: "owner",
        background: false,
        startedAt: BASE_TIME + 4,
      });
      dbRecordTurnStarted(client, ownerRef, 1, BASE_TIME + 5);

      dbInsertSession(client, {
        ref: workflowRef,
        id: "s-wrk001" as NiwaSessionId,
        seed: "seed-w",
        originKind: "workflow",
        background: false,
        startedAt: BASE_TIME + 6,
      });
      dbRecordTurnStarted(client, workflowRef, 1, BASE_TIME + 7);

      dbInsertSession(client, {
        ref: sessionRef,
        id: "s-ses001" as NiwaSessionId,
        seed: "seed-s",
        originKind: "session",
        background: false,
        startedAt: BASE_TIME + 8,
      });
      dbRecordTurnStarted(client, sessionRef, 1, BASE_TIME + 9);

      dbInsertSession(client, {
        ref: backgroundChildRef,
        id: "s-bgc001" as NiwaSessionId,
        seed: "seed-bc",
        parentSession: backgroundRef,
        originKind: "handler",
        background: true,
        startedAt: BASE_TIME + 10,
      });
      dbRecordTurnStarted(client, backgroundChildRef, 1, BASE_TIME + 11);

      dbInsertSession(client, {
        ref: visibleChildRef,
        id: "s-vsc001" as NiwaSessionId,
        seed: "seed-vc",
        parentSession: backgroundRef,
        originKind: "client",
        background: false,
        startedAt: BASE_TIME + 12,
      });
      dbRecordTurnStarted(client, visibleChildRef, 1, BASE_TIME + 13);

      const ownerAuth = makeAuth();
      const snap = surface.sources.sessions.snapshot("default", { seq: 10, at: BASE_TIME + 100 });
      const runningSlice = surface.slices.find((s) => s.id === "sessions.running")!;
      const treeSlice = surface.slices.find((s) => s.id === "sessions.tree")!;
      const projectWith = (
        slice: typeof runningSlice,
        id: string,
      ) => {
        const row = snap.rows.find((r) => r.id === id)!;
        const safe = surface.sources.sessions.visible(ownerAuth, row)!;
        const item = slice.project(safe, makeSliceCtx(ownerAuth))!;
        expect(() => ItemSchema.parse(item)).not.toThrow();
        return item;
      };
      const project = (id: string) => projectWith(runningSlice, id);

      expect(project("s-vis001").origin).toBe("agent");
      expect(project("s-own001").origin).toBe("agent");
      expect(project("s-wrk001").origin).toBe("agent");
      expect(project("s-ses001").origin).toBe("agent");
      expect(project("s-bg0001").origin).toBe("system");
      expect(project("s-bgc001").origin).toBe("system");
      expect(project("s-vsc001").origin).toBe("agent");

      // Background children are tagged system on sessions.tree too (like sessions.running),
      // while an interactive child of a background parent stays user-visible.
      expect(projectWith(treeSlice, "s-bgc001").origin).toBe("system");
      expect(projectWith(treeSlice, "s-vsc001").origin).toBe("agent");
      expect(projectWith(treeSlice, "s-bgc001").session).toBe("s-bgc001");
    } finally {
      ledger.dispose();
      sqlite.close();
    }
  });
});
