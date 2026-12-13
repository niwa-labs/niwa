/**
 * Indexed Drizzle tables owned by `@niwa-labs/sessions` in the shared SQLite database.
 *
 * Replaces O(N) `since(seq(0))` journal folds (`sessionOfMark`, `caps.ts`
 * running-turn scans, `sessionIdsOf`) with O(1) / indexed SQLite queries written
 * atomically inside `ctx.db.transaction` / `api.db.transaction` alongside `tx.emit(...)`.
 */

import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { Address, stableJson } from "@niwa-labs/core";
import type { Timestamp } from "@niwa-labs/core";
import { UsageAccumulator } from "@niwa-labs/harness";
import type {
  ContextMode,
  McpServerStatus,
  ModelName,
  OptionBlocks,
  SessionMode,
  ToolsMode,
  TurnFailure,
  TurnUsage,
  UsageTotals,
} from "@niwa-labs/harness";
import type { DrizzleDb, PluginMigration } from "@niwa-labs/plugin";
import type { BoxAccessSchema, SessionBoxSchema } from "@niwa-labs/sandbox";

import type { Belonging, SessionEntry } from "./catalog.ts";
import type { NiwaSessionId, SessionRef } from "./identity.ts";
import { sessionOf } from "./identity.ts";
import type { LifeState } from "./life.ts";
import type { BelongingSource, TurnEnding } from "./records.ts";
import type { SessionMessageStatus } from "./contracts.ts";
import type { RetryEffectSchema } from "./retry.ts";
import type { z } from "zod";

/** Core sessions catalog row, indexed by ref, id, harness, cwd, run, state, and last_activity_at. */
export const sessionsTable = sqliteTable(
  "sessions",
  {
    ref: text("ref").primaryKey(),
    id: text("id").notNull(),
    harness: text("harness").notNull(),
    nativeId: text("native_id").notNull(),
    seed: text("seed").notNull(),
    run: text("run"),
    parentSession: text("parent_session"),
    cwd: text("cwd"),
    model: text("model"),
    effort: text("effort"),
    mode: text("mode"),
    context: text("context"),
    optionsJson: text("options_json"),
    toolsJson: text("tools_json"),
    boxJson: text("box_json"),
    boxAccessJson: text("box_access_json"),
    disabledToolsJson: text("disabled_tools_json"),
    retryJson: text("retry_json"),
    stuckAfter: integer("stuck_after"),
    grantMark: text("grant_mark"),
    state: text("state").notNull(),
    activeTurn: integer("active_turn"),
    lastTurn: integer("last_turn").notNull().default(0),
    startedAt: integer("started_at").notNull(),
    lastActivityAt: integer("last_activity_at"),
    stateUpdatedAt: integer("state_updated_at").notNull(),
    usageJson: text("usage_json"),
    usageBaselineJson: text("usage_baseline_json"),
    mcpServersJson: text("mcp_servers_json"),
    endedReason: text("ended_reason"),
    endedAt: integer("ended_at"),
  },
  (table) => [
    uniqueIndex("idx_sessions_id").on(table.id),
    index("idx_sessions_harness").on(table.harness),
    index("idx_sessions_cwd").on(table.cwd),
    index("idx_sessions_run").on(table.run),
    index("idx_sessions_state").on(table.state),
    index("idx_sessions_last_activity").on(table.lastActivityAt),
  ],
);

/** Per-turn summary rows keyed by `(session_ref, turn)`. */
export const sessionTurnsTable = sqliteTable(
  "session_turns",
  {
    sessionRef: text("session_ref").notNull(),
    turn: integer("turn").notNull(),
    operation: text("operation"),
    status: text("status").notNull(),
    startedAt: integer("started_at").notNull(),
    endedAt: integer("ended_at"),
    diagnostic: text("diagnostic"),
    failureJson: text("failure_json"),
    usageJson: text("usage_json"),
    answer: text("answer"),
  },
  (table) => [
    primaryKey({ columns: [table.sessionRef, table.turn] }),
    index("idx_session_turns_status").on(table.sessionRef, table.status),
    index("idx_session_turns_operation").on(table.operation),
  ],
);

/** Reverse index from MCP/session grant mark (`session:<mark>`) to logical session ref. */
export const sessionMarksTable = sqliteTable(
  "session_marks",
  {
    mark: text("mark").primaryKey(),
    sessionRef: text("session_ref").notNull(),
    createdAt: integer("created_at").notNull(),
    active: integer("active").notNull().default(1),
  },
  (table) => [index("idx_session_marks_session").on(table.sessionRef)],
);

/** Indexed belongings table (`session.belongs`) supporting both managed and unmanaged sessions. */
export const sessionBelongingsTable = sqliteTable(
  "session_belongings",
  {
    sessionRef: text("session_ref").notNull(),
    addressKey: text("address_key").notNull(),
    toJson: text("to_json").notNull(),
    source: text("source").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionRef, table.addressKey] }),
    index("idx_session_belongings_session").on(table.sessionRef),
  ],
);

/** Monotonic `messageRev` state per session for `session.message.target` / `session.message.send`. */
export const sessionMessageStateTable = sqliteTable("session_message_state", {
  sessionRef: text("session_ref").primaryKey(),
  rev: integer("rev").notNull().default(1),
  updatedAt: integer("updated_at").notNull(),
});

/** Idempotency and delivery status records for `session.message.send` (never stores message text). */
export const sessionMessagesTable = sqliteTable(
  "session_messages",
  {
    id: text("id").primaryKey(),
    scope: text("scope").notNull(),
    principal: text("principal").notNull(),
    idemKey: text("idem_key").notNull(),
    payloadHash: text("payload_hash").notNull(),
    source: text("source").notNull(),
    sessionRef: text("session_ref").notNull(),
    messageRev: integer("message_rev").notNull(),
    status: text("status").notNull(),
    receipt: text("receipt"),
    reason: text("reason"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_session_messages_principal_key").on(table.principal, table.idemKey),
    index("idx_session_messages_session").on(table.sessionRef),
  ],
);

/** Additive migrations owned by `@niwa-labs/sessions`. */
export const SESSIONS_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_sessions_tables",
    sql: `
CREATE TABLE IF NOT EXISTS sessions (
  ref                 TEXT    PRIMARY KEY,
  id                  TEXT    NOT NULL,
  harness             TEXT    NOT NULL,
  native_id           TEXT    NOT NULL,
  seed                TEXT    NOT NULL,
  run                 TEXT,
  parent_session      TEXT,
  cwd                 TEXT,
  model               TEXT,
  effort              TEXT,
  mode                TEXT,
  context             TEXT,
  options_json        TEXT,
  tools_json          TEXT,
  box_json            TEXT,
  box_access_json     TEXT,
  disabled_tools_json TEXT,
  retry_json          TEXT,
  stuck_after         INTEGER,
  grant_mark          TEXT,
  state               TEXT    NOT NULL,
  active_turn         INTEGER,
  last_turn           INTEGER NOT NULL DEFAULT 0,
  started_at          INTEGER NOT NULL,
  last_activity_at    INTEGER,
  state_updated_at    INTEGER NOT NULL,
  usage_json          TEXT,
  usage_baseline_json TEXT,
  mcp_servers_json    TEXT,
  ended_reason        TEXT,
  ended_at            INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_id            ON sessions (id);
CREATE INDEX        IF NOT EXISTS idx_sessions_harness       ON sessions (harness);
CREATE INDEX        IF NOT EXISTS idx_sessions_cwd           ON sessions (cwd);
CREATE INDEX        IF NOT EXISTS idx_sessions_run           ON sessions (run);
CREATE INDEX        IF NOT EXISTS idx_sessions_state         ON sessions (state);
CREATE INDEX        IF NOT EXISTS idx_sessions_last_activity ON sessions (last_activity_at);

CREATE TABLE IF NOT EXISTS session_turns (
  session_ref  TEXT    NOT NULL,
  turn         INTEGER NOT NULL,
  operation    TEXT,
  status       TEXT    NOT NULL,
  started_at   INTEGER NOT NULL,
  ended_at     INTEGER,
  diagnostic   TEXT,
  failure_json TEXT,
  usage_json   TEXT,
  answer       TEXT,
  PRIMARY KEY (session_ref, turn)
);
CREATE INDEX IF NOT EXISTS idx_session_turns_status    ON session_turns (session_ref, status);
CREATE INDEX IF NOT EXISTS idx_session_turns_operation ON session_turns (operation);

CREATE TABLE IF NOT EXISTS session_marks (
  mark        TEXT    PRIMARY KEY,
  session_ref TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  active      INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_session_marks_session ON session_marks (session_ref);

CREATE TABLE IF NOT EXISTS session_belongings (
  session_ref TEXT    NOT NULL,
  address_key TEXT    NOT NULL,
  to_json     TEXT    NOT NULL,
  source      TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (session_ref, address_key)
);
CREATE INDEX IF NOT EXISTS idx_session_belongings_session ON session_belongings (session_ref);
`,
  },
  {
    version: 2,
    name: "create_session_messages_tables",
    sql: `
CREATE TABLE IF NOT EXISTS session_message_state (
  session_ref TEXT    PRIMARY KEY,
  rev         INTEGER NOT NULL DEFAULT 1,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS session_messages (
  id           TEXT    PRIMARY KEY,
  scope        TEXT    NOT NULL,
  principal    TEXT    NOT NULL,
  idem_key     TEXT    NOT NULL,
  payload_hash TEXT    NOT NULL,
  source       TEXT    NOT NULL,
  session_ref  TEXT    NOT NULL,
  message_rev  INTEGER NOT NULL,
  status       TEXT    NOT NULL,
  receipt      TEXT,
  reason       TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_session_messages_principal_key ON session_messages (principal, idem_key);
CREATE INDEX        IF NOT EXISTS idx_session_messages_session       ON session_messages (session_ref);
`,
  },
];

export type SessionRow = typeof sessionsTable.$inferSelect;
export type SessionTurnRow = typeof sessionTurnsTable.$inferSelect;
export type SessionMessageRow = typeof sessionMessagesTable.$inferSelect;

export interface StoredSessionRecord {
  readonly ref: SessionRef;
  readonly id: NiwaSessionId;
  readonly harness: string;
  readonly nativeId: string;
  readonly seed: string;
  readonly run?: string;
  readonly parentSession?: SessionRef;
  readonly cwd?: string;
  readonly model?: ModelName;
  readonly effort?: string;
  readonly mode?: SessionMode;
  readonly context?: ContextMode;
  readonly options?: OptionBlocks;
  readonly tools?: ToolsMode;
  readonly box?: z.output<typeof SessionBoxSchema>;
  readonly boxAccess?: z.output<typeof BoxAccessSchema>;
  readonly disabledTools?: string[];
  readonly retry?: z.output<typeof RetryEffectSchema>;
  readonly stuckAfter?: number;
  readonly grantMark?: string;
  readonly state: LifeState;
  readonly activeTurn?: number;
  readonly lastTurn: number;
  readonly startedAt: number;
  readonly lastActivityAt?: number;
  readonly stateUpdatedAt: number;
  readonly usage?: UsageTotals;
  readonly mcpServers?: McpServerStatus[];
  readonly endedReason?: string;
  readonly endedAt?: number;
}

function parseJson<T>(raw: string | null | undefined): T | undefined {
  if (raw === null || raw === undefined) return undefined;
  return JSON.parse(raw) as T;
}

function effectiveLifeState(row: Pick<SessionRow, "state" | "stateUpdatedAt">, bootedAt: Timestamp): LifeState {
  if (row.state === "ended") return "ended";
  if (row.state === "running") {
    return row.stateUpdatedAt >= bootedAt ? "running" : "unknown";
  }
  if (row.state === "idle") return "idle";
  return "unknown";
}

function decodeMcpServers(raw: string | null): McpServerStatus[] | undefined {
  const map = parseJson<Record<string, McpServerStatus>>(raw);
  if (map === undefined) return undefined;
  const list = Object.values(map);
  if (list.length === 0) return undefined;
  return list.sort((a, b) => a.server.localeCompare(b.server));
}

export function decodeSessionRow(row: SessionRow, bootedAt: Timestamp): StoredSessionRecord {
  const usage = parseJson<UsageTotals>(row.usageJson);
  const mcpServers = decodeMcpServers(row.mcpServersJson);
  return {
    ref: row.ref as SessionRef,
    id: row.id as NiwaSessionId,
    harness: row.harness,
    nativeId: row.nativeId,
    seed: row.seed,
    ...(row.run === null ? {} : { run: row.run }),
    ...(row.parentSession === null ? {} : { parentSession: row.parentSession as SessionRef }),
    ...(row.cwd === null ? {} : { cwd: row.cwd }),
    ...(row.model === null ? {} : { model: row.model as ModelName }),
    ...(row.effort === null ? {} : { effort: row.effort }),
    ...(row.mode === null ? {} : { mode: row.mode as SessionMode }),
    ...(row.context === null ? {} : { context: row.context as ContextMode }),
    ...(row.optionsJson === null ? {} : { options: parseJson<OptionBlocks>(row.optionsJson) }),
    ...(row.toolsJson === null ? {} : { tools: parseJson<ToolsMode>(row.toolsJson) }),
    ...(row.boxJson === null ? {} : { box: parseJson<z.output<typeof SessionBoxSchema>>(row.boxJson) }),
    ...(row.boxAccessJson === null ? {} : { boxAccess: parseJson<z.output<typeof BoxAccessSchema>>(row.boxAccessJson) }),
    ...(row.disabledToolsJson === null ? {} : { disabledTools: parseJson<string[]>(row.disabledToolsJson) }),
    ...(row.retryJson === null ? {} : { retry: parseJson<z.output<typeof RetryEffectSchema>>(row.retryJson) }),
    ...(row.stuckAfter === null ? {} : { stuckAfter: row.stuckAfter }),
    ...(row.grantMark === null ? {} : { grantMark: row.grantMark }),
    state: effectiveLifeState(row, bootedAt),
    ...(row.activeTurn === null ? {} : { activeTurn: row.activeTurn }),
    lastTurn: row.lastTurn,
    startedAt: row.startedAt,
    ...(row.lastActivityAt === null ? {} : { lastActivityAt: row.lastActivityAt }),
    stateUpdatedAt: row.stateUpdatedAt,
    ...(usage === undefined ? {} : { usage }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
    ...(row.endedReason === null ? {} : { endedReason: row.endedReason }),
    ...(row.endedAt === null ? {} : { endedAt: row.endedAt }),
  };
}

export function toSessionEntry(row: SessionRow, bootedAt: Timestamp): SessionEntry {
  const usage = parseJson<UsageTotals>(row.usageJson);
  const mcpServers = decodeMcpServers(row.mcpServersJson);
  return {
    ref: row.ref as SessionRef,
    id: row.id as NiwaSessionId,
    ...(row.run === null ? {} : { run: row.run }),
    ...(row.cwd === null ? {} : { cwd: row.cwd }),
    ...(row.model === null ? {} : { model: row.model }),
    ...(row.effort === null ? {} : { effort: row.effort }),
    ...(row.context === null ? {} : { context: row.context as ContextMode }),
    startedAt: row.startedAt,
    ...(row.lastActivityAt === null ? {} : { lastActivityAt: row.lastActivityAt }),
    ...(usage === undefined ? {} : { usage }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
    state: effectiveLifeState(row, bootedAt),
  };
}

export interface UpsertSessionInput {
  readonly ref: SessionRef;
  readonly id: NiwaSessionId;
  readonly seed: string;
  readonly run?: string;
  readonly parentSession?: SessionRef;
  readonly cwd?: string;
  readonly effort?: string;
  readonly mode?: SessionMode;
  readonly context?: ContextMode;
  readonly options?: OptionBlocks;
  readonly tools?: ToolsMode;
  readonly box?: z.output<typeof SessionBoxSchema>;
  readonly boxAccess?: z.output<typeof BoxAccessSchema>;
  readonly disabledTools?: readonly string[];
  readonly retry?: z.output<typeof RetryEffectSchema>;
  readonly stuckAfter?: number;
  readonly grantMark?: string;
  readonly startedAt: number;
}

/** Insert a newly started session row (idempotent if the row already exists). */
export function dbInsertSession(client: DrizzleDb, input: UpsertSessionInput): void {
  const parsed = sessionOf(input.ref);
  const existing = client.select({ ref: sessionsTable.ref }).from(sessionsTable).where(eq(sessionsTable.ref, input.ref)).get();
  if (existing !== undefined) return;
  client
    .insert(sessionsTable)
    .values({
      ref: input.ref,
      id: input.id,
      harness: parsed.harness,
      nativeId: parsed.native,
      seed: input.seed,
      run: input.run ?? null,
      parentSession: input.parentSession ?? null,
      cwd: input.cwd ?? null,
      model: null,
      effort: input.effort ?? null,
      mode: input.mode ?? null,
      context: input.context ?? null,
      optionsJson: input.options === undefined ? null : JSON.stringify(input.options),
      toolsJson: input.tools === undefined ? null : JSON.stringify(input.tools),
      boxJson: input.box === undefined ? null : JSON.stringify(input.box),
      boxAccessJson: input.boxAccess === undefined ? null : JSON.stringify(input.boxAccess),
      disabledToolsJson: input.disabledTools === undefined ? null : JSON.stringify(input.disabledTools),
      retryJson: input.retry === undefined ? null : JSON.stringify(input.retry),
      stuckAfter: input.stuckAfter ?? null,
      grantMark: input.grantMark ?? null,
      state: "idle",
      activeTurn: null,
      lastTurn: 0,
      startedAt: input.startedAt,
      lastActivityAt: null,
      stateUpdatedAt: input.startedAt,
      usageJson: null,
      usageBaselineJson: null,
      mcpServersJson: null,
      endedReason: null,
      endedAt: null,
    })
    .run();
}

/** Record a session mark binding (`session_marks` + `sessions.grant_mark`). */
export function dbRecordMark(client: DrizzleDb, ref: SessionRef, mark: string, at: number): void {
  const prev = client
    .select({ grantMark: sessionsTable.grantMark })
    .from(sessionsTable)
    .where(eq(sessionsTable.ref, ref))
    .get();
  client
    .insert(sessionMarksTable)
    .values({ mark, sessionRef: ref, createdAt: at, active: 1 })
    .onConflictDoUpdate({
      target: sessionMarksTable.mark,
      set: { sessionRef: ref, active: 1 },
    })
    .run();
  client
    .update(sessionsTable)
    .set({ grantMark: mark })
    .where(eq(sessionsTable.ref, ref))
    .run();
  if (prev !== undefined && prev.grantMark !== null && prev.grantMark !== mark) {
    dbBumpMessageRev(client, ref, at);
  }
}

/** Mark one or all marks of a session inactive in `session_marks`. */
export function dbDeactivateMarks(client: DrizzleDb, ref: SessionRef, exceptMark?: string): void {
  if (exceptMark === undefined) {
    client.update(sessionMarksTable).set({ active: 0 }).where(eq(sessionMarksTable.sessionRef, ref)).run();
  } else {
    client
      .update(sessionMarksTable)
      .set({ active: 0 })
      .where(and(eq(sessionMarksTable.sessionRef, ref), sql`${sessionMarksTable.mark} != ${exceptMark}`))
      .run();
  }
}

/** Update the model named by the harness for a session. */
export function dbUpdateModel(client: DrizzleDb, ref: SessionRef, model: ModelName): void {
  client.update(sessionsTable).set({ model }).where(eq(sessionsTable.ref, ref)).run();
}

/** Update persisted context mode when explicitly overridden on resume. */
export function dbUpdateContext(client: DrizzleDb, ref: SessionRef, context: ContextMode): void {
  client.update(sessionsTable).set({ context }).where(eq(sessionsTable.ref, ref)).run();
}

/** Record `session.turn-started` in `sessions` and `session_turns`. */
export function dbRecordTurnStarted(client: DrizzleDb, ref: SessionRef, turn: number, at: number, operation?: string): void {
  const row = client
    .select({ state: sessionsTable.state, lastTurn: sessionsTable.lastTurn, stateUpdatedAt: sessionsTable.stateUpdatedAt })
    .from(sessionsTable)
    .where(eq(sessionsTable.ref, ref))
    .get();
  if (row !== undefined) {
    const nextState = row.state === "ended" ? "ended" : "running";
    client
      .update(sessionsTable)
      .set({
        state: nextState,
        activeTurn: nextState === "ended" ? null : turn,
        lastTurn: Math.max(row.lastTurn, turn),
        stateUpdatedAt: Math.max(row.stateUpdatedAt, at),
      })
      .where(eq(sessionsTable.ref, ref))
      .run();
  }
  client
    .insert(sessionTurnsTable)
    .values({
      sessionRef: ref,
      turn,
      operation: operation ?? null,
      status: "running",
      startedAt: at,
      endedAt: null,
      diagnostic: null,
      failureJson: null,
      usageJson: null,
      answer: null,
    })
    .onConflictDoUpdate({
      target: [sessionTurnsTable.sessionRef, sessionTurnsTable.turn],
      set: {
        ...(operation === undefined ? {} : { operation }),
        status: "running",
        startedAt: at,
      },
    })
    .run();
  dbBumpMessageRev(client, ref, at);
}

/** Record `session.turn-ended` (and optional result) in `sessions` and `session_turns`. */
export function dbRecordTurnEnded(
  client: DrizzleDb,
  args: {
    readonly ref: SessionRef;
    readonly turn: number;
    readonly how?: TurnEnding;
    readonly at: number;
    readonly diagnostic?: string;
    readonly failure?: TurnFailure;
    readonly usage?: TurnUsage;
    readonly answer?: string;
    readonly operation?: string;
  },
): void {
  const status = args.how ?? "completed";
  const existingTurn = client
    .select({ turn: sessionTurnsTable.turn })
    .from(sessionTurnsTable)
    .where(and(eq(sessionTurnsTable.sessionRef, args.ref), eq(sessionTurnsTable.turn, args.turn)))
    .get();
  if (existingTurn === undefined) {
    client
      .insert(sessionTurnsTable)
      .values({
        sessionRef: args.ref,
        turn: args.turn,
        operation: args.operation ?? null,
        status,
        startedAt: args.at,
        endedAt: args.at,
        diagnostic: args.diagnostic ?? null,
        failureJson: args.failure === undefined ? null : JSON.stringify(args.failure),
        usageJson: args.usage === undefined ? null : JSON.stringify(args.usage),
        answer: args.answer ?? null,
      })
      .run();
  } else {
    client
      .update(sessionTurnsTable)
      .set({
        ...(args.operation === undefined ? {} : { operation: args.operation }),
        status,
        endedAt: args.at,
        diagnostic: args.diagnostic ?? null,
        failureJson: args.failure === undefined ? null : JSON.stringify(args.failure),
        usageJson: args.usage === undefined ? null : JSON.stringify(args.usage),
        ...(args.answer === undefined ? {} : { answer: args.answer }),
      })
      .where(and(eq(sessionTurnsTable.sessionRef, args.ref), eq(sessionTurnsTable.turn, args.turn)))
      .run();
  }

  const row = client
    .select({
      state: sessionsTable.state,
      activeTurn: sessionsTable.activeTurn,
      lastTurn: sessionsTable.lastTurn,
      stateUpdatedAt: sessionsTable.stateUpdatedAt,
      usageJson: sessionsTable.usageJson,
      usageBaselineJson: sessionsTable.usageBaselineJson,
    })
    .from(sessionsTable)
    .where(eq(sessionsTable.ref, args.ref))
    .get();
  if (row === undefined) return;

  let usageJson = row.usageJson;
  let usageBaselineJson = row.usageBaselineJson;
  if (args.usage !== undefined) {
    const next = accumulateSessionUsage(row.usageJson, row.usageBaselineJson, args.ref, args.usage);
    usageJson = next.usageJson;
    usageBaselineJson = next.usageBaselineJson;
  }

  const clearActive = row.state !== "ended" && (row.activeTurn === null || args.turn >= row.activeTurn);
  client
    .update(sessionsTable)
    .set({
      ...(clearActive ? { state: "idle", activeTurn: null } : {}),
      lastTurn: Math.max(row.lastTurn, args.turn),
      stateUpdatedAt: Math.max(row.stateUpdatedAt, args.at),
      usageJson,
      usageBaselineJson,
    })
    .where(eq(sessionsTable.ref, args.ref))
    .run();
  dbBumpMessageRev(client, args.ref, args.at);
}

interface StoredUsageBaseline {
  readonly input: number;
  readonly output: number;
  readonly cachedRead: number;
  readonly cachedWrite: number;
  readonly thought: number;
  readonly total: number;
  readonly costUsd: number;
}

function accumulateSessionUsage(
  prevTotalsJson: string | null,
  prevBaselineJson: string | null,
  ref: SessionRef,
  usage: TurnUsage,
): { usageJson: string; usageBaselineJson: string } {
  const prevTotals = parseJson<UsageTotals>(prevTotalsJson);
  const prevBaseline = parseJson<StoredUsageBaseline>(prevBaselineJson);
  const acc = new UsageAccumulator();
  if (prevBaseline !== undefined) {
    // Seed cumulative baseline without inflating turns/totals.
    acc.add(ref, {
      scope: "turn",
      input: prevBaseline.input,
      output: prevBaseline.output,
      cachedRead: prevBaseline.cachedRead,
      cachedWrite: prevBaseline.cachedWrite,
      thought: prevBaseline.thought,
      total: prevBaseline.total,
      costUsd: prevBaseline.costUsd,
    });
  }
  const delta = acc.add(ref, usage);
  const merged: UsageTotals =
    prevTotals === undefined
      ? delta
      : {
          turns: prevTotals.turns + 1,
          input: prevTotals.input + delta.input,
          output: prevTotals.output + delta.output,
          cachedRead: prevTotals.cachedRead + delta.cachedRead,
          cachedWrite: prevTotals.cachedWrite + delta.cachedWrite,
          thought: prevTotals.thought + delta.thought,
          total: prevTotals.total + delta.total,
          costUsd: Math.round((prevTotals.costUsd + delta.costUsd) * 1_000_000_000) / 1_000_000_000,
        };
  const nextBaseline: StoredUsageBaseline =
    usage.scope === "cumulative"
      ? {
          input: usage.input,
          output: usage.output,
          cachedRead: usage.cachedRead ?? 0,
          cachedWrite: usage.cachedWrite ?? 0,
          thought: usage.thought ?? 0,
          total:
            usage.total ??
            usage.input + usage.output + (usage.cachedRead ?? 0) + (usage.cachedWrite ?? 0) + (usage.thought ?? 0),
          costUsd: usage.costUsd ?? (prevBaseline !== undefined && usage.input >= prevBaseline.input ? prevBaseline.costUsd : 0),
        }
      : {
          input: (prevBaseline?.input ?? 0) + delta.input,
          output: (prevBaseline?.output ?? 0) + delta.output,
          cachedRead: (prevBaseline?.cachedRead ?? 0) + delta.cachedRead,
          cachedWrite: (prevBaseline?.cachedWrite ?? 0) + delta.cachedWrite,
          thought: (prevBaseline?.thought ?? 0) + delta.thought,
          total: (prevBaseline?.total ?? 0) + delta.total,
          costUsd: Math.round(((prevBaseline?.costUsd ?? 0) + delta.costUsd) * 1_000_000_000) / 1_000_000_000,
        };
  return {
    usageJson: JSON.stringify(merged),
    usageBaselineJson: JSON.stringify(nextBaseline),
  };
}

/** Record activity timestamp on a session. */
export function dbRecordActivity(client: DrizzleDb, ref: SessionRef, at: number): void {
  const row = client
    .select({ lastActivityAt: sessionsTable.lastActivityAt, stateUpdatedAt: sessionsTable.stateUpdatedAt })
    .from(sessionsTable)
    .where(eq(sessionsTable.ref, ref))
    .get();
  if (row === undefined) return;
  client
    .update(sessionsTable)
    .set({
      lastActivityAt: Math.max(row.lastActivityAt ?? 0, at),
      stateUpdatedAt: Math.max(row.stateUpdatedAt, at),
    })
    .where(eq(sessionsTable.ref, ref))
    .run();
}

/** Touch `stateUpdatedAt` for non-activity life events (advisor, unknown-variant). */
export function dbTouchLife(client: DrizzleDb, ref: SessionRef, at: number): void {
  const row = client
    .select({ stateUpdatedAt: sessionsTable.stateUpdatedAt })
    .from(sessionsTable)
    .where(eq(sessionsTable.ref, ref))
    .get();
  if (row === undefined) return;
  client
    .update(sessionsTable)
    .set({ stateUpdatedAt: Math.max(row.stateUpdatedAt, at) })
    .where(eq(sessionsTable.ref, ref))
    .run();
}

/** Merge latest MCP server status into `sessions.mcp_servers_json`. */
export function dbRecordMcpStatus(client: DrizzleDb, ref: SessionRef, status: McpServerStatus): void {
  const row = client
    .select({ mcpServersJson: sessionsTable.mcpServersJson })
    .from(sessionsTable)
    .where(eq(sessionsTable.ref, ref))
    .get();
  if (row === undefined) return;
  const map = parseJson<Record<string, McpServerStatus>>(row.mcpServersJson) ?? {};
  map[status.server] = status;
  client
    .update(sessionsTable)
    .set({ mcpServersJson: JSON.stringify(map) })
    .where(eq(sessionsTable.ref, ref))
    .run();
}

/** Record process detach: idle stays idle, mid-turn detach becomes unknown; logical session stays open. */
export function dbRecordDetached(client: DrizzleDb, ref: SessionRef, at: number): void {
  const row = client
    .select({ state: sessionsTable.state, activeTurn: sessionsTable.activeTurn, stateUpdatedAt: sessionsTable.stateUpdatedAt })
    .from(sessionsTable)
    .where(eq(sessionsTable.ref, ref))
    .get();
  if (row === undefined || row.state === "ended") return;
  const nextState: LifeState = row.activeTurn !== null || row.state === "running" ? "unknown" : "idle";
  client
    .update(sessionsTable)
    .set({
      state: nextState,
      activeTurn: null,
      stateUpdatedAt: Math.max(row.stateUpdatedAt, at),
    })
    .where(eq(sessionsTable.ref, ref))
    .run();
  dbBumpMessageRev(client, ref, at);
}

/** Record logical session end (`state = "ended"`), deactivating session marks. */
export function dbRecordEnded(client: DrizzleDb, ref: SessionRef, reason: string | undefined, at: number): void {
  client
    .update(sessionsTable)
    .set({
      state: "ended",
      activeTurn: null,
      endedReason: reason ?? null,
      endedAt: at,
      stateUpdatedAt: at,
    })
    .where(eq(sessionsTable.ref, ref))
    .run();
  dbDeactivateMarks(client, ref);
  dbBumpMessageRev(client, ref, at);
}

/** Record run ownership transfer (`session.transferred`). */
export function dbRecordTransferred(client: DrizzleDb, ref: SessionRef, toRun: string, at = Date.now()): void {
  client.update(sessionsTable).set({ run: toRun }).where(eq(sessionsTable.ref, ref)).run();
  dbBumpMessageRev(client, ref, at);
}

/** Record a session belonging (idempotent on `(session_ref, stableJson(to))`). Returns true if already known. */
export function dbRecordBelonging(
  client: DrizzleDb,
  ref: SessionRef,
  to: Address,
  source: BelongingSource,
  at: number,
): boolean {
  const addressKey = stableJson(to);
  const existing = client
    .select({ addressKey: sessionBelongingsTable.addressKey })
    .from(sessionBelongingsTable)
    .where(and(eq(sessionBelongingsTable.sessionRef, ref), eq(sessionBelongingsTable.addressKey, addressKey)))
    .get();
  if (existing !== undefined) return true;
  client
    .insert(sessionBelongingsTable)
    .values({
      sessionRef: ref,
      addressKey,
      toJson: JSON.stringify(to),
      source,
      createdAt: at,
    })
    .run();
  return false;
}

/** Read one session row by ref. */
export function dbGetSession(client: DrizzleDb, ref: SessionRef, bootedAt: Timestamp): StoredSessionRecord | undefined {
  const row = client.select().from(sessionsTable).where(eq(sessionsTable.ref, ref)).get();
  return row === undefined ? undefined : decodeSessionRow(row, bootedAt);
}

/** Read one session row by Niwa id (`s-...`). */
export function dbGetSessionById(client: DrizzleDb, id: NiwaSessionId, bootedAt: Timestamp): StoredSessionRecord | undefined {
  const row = client.select().from(sessionsTable).where(eq(sessionsTable.id, id)).get();
  return row === undefined ? undefined : decodeSessionRow(row, bootedAt);
}

/** List all `(id, ref, seed)` entries for `IdIndex`. */
export function dbListSessionIds(client: DrizzleDb): { id: NiwaSessionId; ref: SessionRef; seed: string }[] {
  return client
    .select({ id: sessionsTable.id, ref: sessionsTable.ref, seed: sessionsTable.seed })
    .from(sessionsTable)
    .all()
    .map((row) => ({ id: row.id as NiwaSessionId, ref: row.ref as SessionRef, seed: row.seed }));
}

/** List managed sessions with optional indexed filters on `harness` and `cwd`. */
export function dbListSessions(
  client: DrizzleDb,
  bootedAt: Timestamp,
  filter?: { readonly harness?: string; readonly cwd?: string },
): SessionEntry[] {
  const conditions = [];
  if (filter?.harness !== undefined) conditions.push(eq(sessionsTable.harness, filter.harness));
  if (filter?.cwd !== undefined) conditions.push(eq(sessionsTable.cwd, filter.cwd));
  const rows =
    conditions.length === 0
      ? client.select().from(sessionsTable).all()
      : client
          .select()
          .from(sessionsTable)
          .where(conditions.length === 1 ? conditions[0]! : and(...conditions)!)
          .all();
  return rows.map((row) => toSessionEntry(row, bootedAt));
}

/** Count currently running managed sessions (for `api.summarize`, O(1) indexed query). */
export function dbCountRunning(client: DrizzleDb, bootedAt: Timestamp): number {
  const row = client
    .select({ total: sql<number>`count(*)` })
    .from(sessionsTable)
    .where(and(eq(sessionsTable.state, "running"), gte(sessionsTable.stateUpdatedAt, bootedAt)))
    .get();
  return row?.total ?? 0;
}

/** Check whether a session is currently running a turn in this host process (for `caps.ts`). */
export function dbIsSessionRunning(client: DrizzleDb, ref: SessionRef, bootedAt: Timestamp): boolean {
  const row = client
    .select({ state: sessionsTable.state, stateUpdatedAt: sessionsTable.stateUpdatedAt })
    .from(sessionsTable)
    .where(eq(sessionsTable.ref, ref))
    .get();
  if (row === undefined) return false;
  return row.state === "running" && row.stateUpdatedAt >= bootedAt;
}

/** Resolve a mark to its session ref in O(1) via primary key lookup. */
export function dbSessionOfMark(client: DrizzleDb, mark: string): SessionRef | undefined {
  const row = client
    .select({ sessionRef: sessionMarksTable.sessionRef })
    .from(sessionMarksTable)
    .where(eq(sessionMarksTable.mark, mark))
    .get();
  return row === undefined ? undefined : (row.sessionRef as SessionRef);
}

/** List all marks recorded for a session (newest first). */
export function dbMarksOfSession(client: DrizzleDb, ref: SessionRef): Array<{ mark: string; active: boolean; createdAt: number }> {
  return client
    .select({ mark: sessionMarksTable.mark, active: sessionMarksTable.active, createdAt: sessionMarksTable.createdAt })
    .from(sessionMarksTable)
    .where(eq(sessionMarksTable.sessionRef, ref))
    .orderBy(desc(sessionMarksTable.createdAt))
    .all()
    .map((row) => ({ mark: row.mark, active: row.active !== 0, createdAt: row.createdAt }));
}

/** Check if a belonging exists for `(ref, to)` via primary key lookup. */
export function dbHasBelonging(client: DrizzleDb, ref: SessionRef, to: Address): boolean {
  const row = client
    .select({ addressKey: sessionBelongingsTable.addressKey })
    .from(sessionBelongingsTable)
    .where(and(eq(sessionBelongingsTable.sessionRef, ref), eq(sessionBelongingsTable.addressKey, stableJson(to))))
    .get();
  return row !== undefined;
}

/** List belongings for a set of session refs (indexed `IN (...)`). */
export function dbBelongingsFor(client: DrizzleDb, refs: ReadonlySet<SessionRef>): Belonging[] {
  if (refs.size === 0) return [];
  const list = [...refs];
  const rows = client
    .select()
    .from(sessionBelongingsTable)
    .where(inArray(sessionBelongingsTable.sessionRef, list))
    .all();
  return rows.flatMap((row) => {
    const parsed = Address.safeParse(JSON.parse(row.toJson));
    if (!parsed.success) return [];
    return [{ session: row.sessionRef as SessionRef, to: parsed.data, source: row.source as BelongingSource }];
  });
}

/** Check whether a turn number has already been started in `session_turns`. */
export function dbHasTurn(client: DrizzleDb, ref: SessionRef, turn: number): boolean {
  const row = client
    .select({ turn: sessionTurnsTable.turn })
    .from(sessionTurnsTable)
    .where(and(eq(sessionTurnsTable.sessionRef, ref), eq(sessionTurnsTable.turn, turn)))
    .get();
  return row !== undefined;
}

/** Read turns for a session (most recent first or ordered by turn). */
export function dbTurnsOfSession(client: DrizzleDb, ref: SessionRef): SessionTurnRow[] {
  return client
    .select()
    .from(sessionTurnsTable)
    .where(eq(sessionTurnsTable.sessionRef, ref))
    .all();
}

/** Read current positive `messageRev` for a session (defaults to 1). */
export function dbGetMessageRev(client: DrizzleDb, ref: SessionRef): number {
  const row = client
    .select({ rev: sessionMessageStateTable.rev })
    .from(sessionMessageStateTable)
    .where(eq(sessionMessageStateTable.sessionRef, ref))
    .get();
  return row === undefined || row.rev < 1 ? 1 : row.rev;
}

/** Monotonically advance `messageRev` for a session and return the new revision. */
export function dbBumpMessageRev(client: DrizzleDb, ref: SessionRef, at: number): number {
  const current = dbGetMessageRev(client, ref);
  const next = current + 1;
  client
    .insert(sessionMessageStateTable)
    .values({ sessionRef: ref, rev: next, updatedAt: at })
    .onConflictDoUpdate({
      target: sessionMessageStateTable.sessionRef,
      set: { rev: next, updatedAt: at },
    })
    .run();
  return next;
}

/** Look up a stored `session.message.send` record by `(principal, idemKey)`. */
export function dbGetMessageByKey(
  client: DrizzleDb,
  principal: string,
  idemKey: string,
): SessionMessageRow | undefined {
  return client
    .select()
    .from(sessionMessagesTable)
    .where(and(eq(sessionMessagesTable.principal, principal), eq(sessionMessagesTable.idemKey, idemKey)))
    .get();
}

/** Look up a stored `session.message.send` record by its request id. */
export function dbGetMessageById(client: DrizzleDb, id: string): SessionMessageRow | undefined {
  return client.select().from(sessionMessagesTable).where(eq(sessionMessagesTable.id, id)).get();
}

export interface InsertSessionMessageInput {
  readonly id: string;
  readonly scope: string;
  readonly principal: string;
  readonly idemKey: string;
  readonly payloadHash: string;
  readonly source: string;
  readonly sessionRef: SessionRef;
  readonly messageRev: number;
  readonly status: SessionMessageStatus;
  readonly receipt: string | null;
  readonly reason: string | null;
  readonly at: number;
}

/** Insert a new `session.message.send` delivery row (metadata + payload hash only). */
export function dbInsertMessage(client: DrizzleDb, input: InsertSessionMessageInput): void {
  client
    .insert(sessionMessagesTable)
    .values({
      id: input.id,
      scope: input.scope,
      principal: input.principal,
      idemKey: input.idemKey,
      payloadHash: input.payloadHash,
      source: input.source,
      sessionRef: input.sessionRef,
      messageRev: input.messageRev,
      status: input.status,
      receipt: input.receipt,
      reason: input.reason,
      createdAt: input.at,
      updatedAt: input.at,
    })
    .run();
}

/** Update the delivery status, receipt, and reason of an existing `session.message.send` row. */
export function dbUpdateMessageStatus(
  client: DrizzleDb,
  id: string,
  update: {
    readonly status: SessionMessageStatus;
    readonly receipt: string | null;
    readonly reason: string | null;
    readonly at: number;
  },
): void {
  client
    .update(sessionMessagesTable)
    .set({
      status: update.status,
      receipt: update.receipt,
      reason: update.reason,
      updatedAt: update.at,
    })
    .where(eq(sessionMessagesTable.id, id))
    .run();
}
