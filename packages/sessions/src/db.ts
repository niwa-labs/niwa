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
import type { OriginKind, SessionMessageStatus } from "./contracts.ts";
import { GoalProjectionSchema, goalReplaces } from "./goal.ts";
import type { GoalProjection } from "./goal.ts";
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
    originKind: text("origin_kind"),
    background: integer("background").notNull().default(0),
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
    goalJson: text("goal_json"),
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

// ---------------------------------------------------------------------------
// Host subscription pools, durable operations, resilience & telemetry tables
// ---------------------------------------------------------------------------

/** Durable state of one subscription pool, lane, cap, or sibling smoothing scope. */
export const sessionQuotaScopeTable = sqliteTable(
  "session_quota_scope",
  {
    scope: text("scope").primaryKey(),
    pool: text("pool").notNull(),
    epoch: integer("epoch").notNull(),
    kind: text("kind").notNull(),
    gate: text("gate").notNull(),
    untilMs: integer("until_ms"),
    generation: integer("generation").notNull().default(0),
    probeOp: text("probe_op"),
    streak: integer("streak").notNull().default(0),
    source: text("source"),
    observedAt: integer("observed_at"),
    observation: text("observation"),
    rev: integer("rev").notNull().default(1),
  },
  (table) => [index("idx_session_quota_scope_until").on(table.untilMs)],
);

/** Protected content-addressed payload refs for operation inputs, results, schemas, prompts, resume tokens, and evidence. */
export const sessionPayloadRefTable = sqliteTable("session_payload_ref", {
  ref: text("ref").primaryKey(),
  kind: text("kind").notNull(),
  digest: text("digest").notNull(),
  bodyJson: text("body_json").notNull(),
  created: integer("created").notNull(),
  pinned: integer("pinned").notNull().default(1),
});

/** Durable logical operation ledger surviving attempts, cooldowns, retries, and host restarts. */
export const sessionOperationTable = sqliteTable(
  "session_operation",
  {
    op: text("op").primaryKey(),
    actor: text("actor").notNull(),
    clientKey: text("client_key").notNull(),
    digest: text("digest").notNull(),
    action: text("action").notNull(),
    inputRef: text("input_ref").notNull(),
    grantRef: text("grant_ref").notNull(),
    originKind: text("origin_kind").notNull().default("host"),
    originLabel: text("origin_label"),
    untilMilestone: text("until_milestone"),
    run: text("run"),
    step: text("step"),
    session: text("session"),
    route: text("route").notNull(),
    state: text("state").notNull(),
    phase: text("phase").notNull(),
    created: integer("created").notNull(),
    deadline: integer("deadline"),
    due: integer("due"),
    attempt: integer("attempt").notNull().default(0),
    validation: integer("validation").notNull().default(0),
    policy: text("policy").notNull(),
    sessionOrder: integer("session_order").notNull().default(0),
    cancelAt: integer("cancel_at"),
    reason: text("reason"),
    rev: integer("rev").notNull().default(1),
  },
  (table) => [
    uniqueIndex("idx_session_operation_actor_key").on(table.actor, table.clientKey),
    index("idx_session_operation_state_due").on(table.state, table.due),
    index("idx_session_operation_session").on(table.session, table.created, table.op),
    index("idx_session_operation_run_step").on(table.run, table.step),
  ],
);

/** Host-wide FIFO admission queue tickets. */
export const sessionQueueTable = sqliteTable(
  "session_queue",
  {
    ticket: integer("ticket").primaryKey({ autoIncrement: true }),
    op: text("op").notNull(),
    sessionOrder: integer("session_order").notNull(),
    eligibleAt: integer("eligible_at").notNull(),
    routeHash: text("route_hash").notNull(),
  },
  (table) => [
    uniqueIndex("idx_session_queue_op").on(table.op),
    index("idx_session_queue_eligible").on(table.eligibleAt, table.ticket),
  ],
);

/** Per-attempt execution ledger for one logical operation. */
export const sessionAttemptTable = sqliteTable(
  "session_attempt",
  {
    op: text("op").notNull(),
    n: integer("n").notNull(),
    fence: integer("fence").notNull(),
    state: text("state").notNull(),
    route: text("route").notNull(),
    adapterId: text("adapter_id"),
    sentAt: integer("sent_at"),
    receiptRef: text("receipt_ref"),
    failure: text("failure"),
    delivery: text("delivery"),
    ended: integer("ended"),
  },
  (table) => [primaryKey({ columns: [table.op, table.n] })],
);

/** Active capacity charges per `(op, attempt, scope)`. Deleted atomically on terminal transition. */
export const sessionChargeTable = sqliteTable(
  "session_charge",
  {
    op: text("op").notNull(),
    n: integer("n").notNull(),
    scope: text("scope").notNull(),
    fence: integer("fence").notNull(),
    expires: integer("expires"),
  },
  (table) => [
    primaryKey({ columns: [table.op, table.n, table.scope] }),
    index("idx_session_charge_scope_op").on(table.scope, table.op),
  ],
);

/** Committed milestone results for workflow/caller inspection and replay retention. */
export const sessionResultTable = sqliteTable(
  "session_result",
  {
    op: text("op").notNull(),
    milestone: text("milestone").notNull(),
    digest: text("digest").notNull(),
    resultRef: text("result_ref").notNull(),
    at: integer("at").notNull(),
    ackAt: integer("ack_at"),
  },
  (table) => [primaryKey({ columns: [table.op, table.milestone] })],
);

/** Durable structured-ask state shared across native `control.ask` and emulated `submit-answer`. */
export const sessionQuestionTable = sqliteTable(
  "session_question",
  {
    op: text("op").primaryKey(),
    nonce: text("nonce").notNull(),
    schemaRef: text("schema_ref").notNull(),
    promptRef: text("prompt_ref").notNull(),
    mode: text("mode").notNull(),
    answerRef: text("answer_ref"),
  },
  (table) => [uniqueIndex("idx_session_question_nonce").on(table.nonce)],
);

/** Deduplication table for provider rate/quota observations per attempt and source id. */
export const sessionLimitSeenTable = sqliteTable("session_limit_seen", {
  sourceId: text("source_id").primaryKey(),
  op: text("op").notNull(),
  n: integer("n").notNull(),
  observedAt: integer("observed_at").notNull(),
  payloadHash: text("payload_hash").notNull(),
});

/** Sanitized tool invocation facts (zero raw args or outputs). */
export const sessionToolFactTable = sqliteTable(
  "session_tool_fact",
  {
    session: text("session").notNull(),
    op: text("op").notNull(),
    n: integer("n").notNull(),
    callId: text("call_id").notNull(),
    roundId: text("round_id"),
    tool: text("tool").notNull(),
    started: integer("started").notNull(),
    ended: integer("ended"),
    status: text("status").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.session, table.op, table.n, table.callId] }),
    index("idx_session_tool_fact_op").on(table.op, table.n, table.started),
  ],
);

/** Sanitized model response round facts per attempt. */
export const sessionRoundFactTable = sqliteTable(
  "session_round_fact",
  {
    session: text("session").notNull(),
    op: text("op").notNull(),
    n: integer("n").notNull(),
    roundId: text("round_id").notNull(),
    at: integer("at").notNull(),
    ordinal: integer("ordinal").notNull(),
    final: integer("final").notNull().default(0),
    coverage: text("coverage").notNull(),
  },
  (table) => [primaryKey({ columns: [table.session, table.op, table.n, table.roundId] })],
);

/** Durable cancellation tombstones (including cancel-before-prepare). */
export const sessionStopTable = sqliteTable("session_stop", {
  op: text("op").primaryKey(),
  actor: text("actor").notNull(),
  reason: text("reason").notNull(),
  at: integer("at").notNull(),
  grantRef: text("grant_ref").notNull(),
});

/** Immutable retry plan per failed attempt; partial unique index enforces at most one pending plan per op. */
export const sessionRetryPlanTable = sqliteTable(
  "session_retry_plan",
  {
    op: text("op").notNull(),
    failedAttempt: integer("failed_attempt").notNull(),
    class: text("class").notNull(),
    ordinal: integer("ordinal").notNull(),
    disposition: text("disposition").notNull(),
    evidenceRef: text("evidence_ref").notNull(),
    resumeRef: text("resume_ref"),
    observedAt: integer("observed_at").notNull(),
    jitterMs: integer("jitter_ms").notNull(),
    floorMs: integer("floor_ms"),
    localDue: integer("local_due"),
    scopeGenerations: text("scope_generations").notNull(),
    state: text("state").notNull(),
    nextAttempt: integer("next_attempt"),
  },
  (table) => [
    primaryKey({ columns: [table.op, table.failedAttempt] }),
    index("idx_session_retry_plan_due").on(table.state, table.localDue),
  ],
);

/** Rolling 10s sibling failure evidence window for overload smoothing and opt-in transient breaker. */
export const sessionSiblingFailureTable = sqliteTable(
  "session_sibling_failure",
  {
    scope: text("scope").notNull(),
    class: text("class").notNull(),
    op: text("op").notNull(),
    n: integer("n").notNull(),
    session: text("session").notNull(),
    at: integer("at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.scope, table.class, table.op, table.n] }),
    index("idx_session_sibling_failure_window").on(table.scope, table.class, table.at),
  ],
);

/** Idempotent audit ledger for privileged pool probe, release, and operation resolution controls. */
export const sessionPoolControlTable = sqliteTable(
  "session_pool_control",
  {
    actor: text("actor").notNull(),
    key: text("key").notNull(),
    digest: text("digest").notNull(),
    scope: text("scope").notNull(),
    generation: integer("generation").notNull(),
    verb: text("verb").notNull(),
    reason: text("reason").notNull(),
    evidenceRef: text("evidence_ref"),
    result: text("result").notNull(),
    at: integer("at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.actor, table.key] })],
);

/** Transactional outbox bridging SQLite state transitions and journal record appends. */
export const sessionQuotaOutboxTable = sqliteTable(
  "session_quota_outbox",
  {
    id: text("id").primaryKey(),
    aggregate: text("aggregate").notNull(),
    rev: integer("rev").notNull(),
    type: text("type").notNull(),
    payload: text("payload").notNull(),
    sentAt: integer("sent_at"),
  },
  (table) => [index("idx_session_quota_outbox_sent").on(table.sentAt, table.id)],
);

/** Last-accepted SHA-256 hash of each mutable `turnContext` section per logical session. */
export const sessionContextHashesTable = sqliteTable(
  "session_context_hashes",
  {
    sessionRef: text("session_ref").notNull(),
    sectionId: text("section_id").notNull(),
    sha256: text("sha256").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.sessionRef, table.sectionId] })],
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
  {
    version: 3,
    name: "create_session_pools_and_operations_tables",
    sql: `
CREATE TABLE IF NOT EXISTS session_quota_scope (
  scope       TEXT    PRIMARY KEY,
  pool        TEXT    NOT NULL,
  epoch       INTEGER NOT NULL,
  kind        TEXT    NOT NULL,
  gate        TEXT    NOT NULL,
  until_ms    INTEGER,
  generation  INTEGER NOT NULL DEFAULT 0,
  probe_op    TEXT,
  streak      INTEGER NOT NULL DEFAULT 0,
  source      TEXT,
  observed_at INTEGER,
  observation TEXT    CHECK(observation IS NULL OR json_valid(observation)),
  rev         INTEGER NOT NULL DEFAULT 1
) STRICT;
CREATE INDEX IF NOT EXISTS idx_session_quota_scope_until ON session_quota_scope (until_ms);

CREATE TABLE IF NOT EXISTS session_payload_ref (
  ref       TEXT    PRIMARY KEY,
  kind      TEXT    NOT NULL,
  digest    TEXT    NOT NULL,
  body_json TEXT    NOT NULL CHECK(json_valid(body_json)),
  created   INTEGER NOT NULL,
  pinned    INTEGER NOT NULL DEFAULT 1
) STRICT;

CREATE TABLE IF NOT EXISTS session_operation (
  op              TEXT    PRIMARY KEY,
  actor           TEXT    NOT NULL,
  client_key      TEXT    NOT NULL,
  digest          TEXT    NOT NULL,
  action          TEXT    NOT NULL,
  input_ref       TEXT    NOT NULL,
  grant_ref       TEXT    NOT NULL,
  origin_kind     TEXT    NOT NULL DEFAULT 'host',
  origin_label    TEXT,
  until_milestone TEXT,
  run             TEXT,
  step            TEXT,
  session         TEXT,
  route           TEXT    NOT NULL CHECK(json_valid(route)),
  state           TEXT    NOT NULL,
  phase           TEXT    NOT NULL,
  created         INTEGER NOT NULL,
  deadline        INTEGER,
  due             INTEGER,
  attempt         INTEGER NOT NULL DEFAULT 0,
  validation      INTEGER NOT NULL DEFAULT 0,
  policy          TEXT    NOT NULL CHECK(json_valid(policy)),
  session_order   INTEGER NOT NULL DEFAULT 0,
  cancel_at       INTEGER,
  reason          TEXT,
  rev             INTEGER NOT NULL DEFAULT 1,
  UNIQUE(actor, client_key)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_session_operation_state_due ON session_operation (state, due);
CREATE INDEX IF NOT EXISTS idx_session_operation_session   ON session_operation (session, created, op);
CREATE INDEX IF NOT EXISTS idx_session_operation_run_step  ON session_operation (run, step);

CREATE TABLE IF NOT EXISTS session_queue (
  ticket        INTEGER PRIMARY KEY AUTOINCREMENT,
  op            TEXT    NOT NULL UNIQUE,
  session_order INTEGER NOT NULL,
  eligible_at   INTEGER NOT NULL,
  route_hash    TEXT    NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_session_queue_eligible ON session_queue (eligible_at, ticket);

CREATE TABLE IF NOT EXISTS session_attempt (
  op          TEXT    NOT NULL,
  n           INTEGER NOT NULL,
  fence       INTEGER NOT NULL,
  state       TEXT    NOT NULL,
  route       TEXT    NOT NULL CHECK(json_valid(route)),
  adapter_id  TEXT,
  sent_at     INTEGER,
  receipt_ref TEXT,
  failure     TEXT    CHECK(failure IS NULL OR json_valid(failure)),
  delivery    TEXT,
  ended       INTEGER,
  PRIMARY KEY (op, n)
) STRICT;

CREATE TABLE IF NOT EXISTS session_charge (
  op      TEXT    NOT NULL,
  n       INTEGER NOT NULL,
  scope   TEXT    NOT NULL,
  fence   INTEGER NOT NULL,
  expires INTEGER,
  PRIMARY KEY (op, n, scope)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_session_charge_scope_op ON session_charge (scope, op);

CREATE TABLE IF NOT EXISTS session_result (
  op         TEXT    NOT NULL,
  milestone  TEXT    NOT NULL,
  digest     TEXT    NOT NULL,
  result_ref TEXT    NOT NULL,
  at         INTEGER NOT NULL,
  ack_at     INTEGER,
  PRIMARY KEY (op, milestone)
) STRICT;

CREATE TABLE IF NOT EXISTS session_question (
  op         TEXT PRIMARY KEY,
  nonce      TEXT NOT NULL UNIQUE,
  schema_ref TEXT NOT NULL,
  prompt_ref TEXT NOT NULL,
  mode       TEXT NOT NULL,
  answer_ref TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS session_limit_seen (
  source_id    TEXT    PRIMARY KEY,
  op           TEXT    NOT NULL,
  n            INTEGER NOT NULL,
  observed_at  INTEGER NOT NULL,
  payload_hash TEXT    NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS session_tool_fact (
  session  TEXT    NOT NULL,
  op       TEXT    NOT NULL,
  n        INTEGER NOT NULL,
  call_id  TEXT    NOT NULL,
  round_id TEXT,
  tool     TEXT    NOT NULL,
  started  INTEGER NOT NULL,
  ended    INTEGER,
  status   TEXT    NOT NULL,
  PRIMARY KEY (session, op, n, call_id)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_session_tool_fact_op ON session_tool_fact (op, n, started);

CREATE TABLE IF NOT EXISTS session_round_fact (
  session  TEXT    NOT NULL,
  op       TEXT    NOT NULL,
  n        INTEGER NOT NULL,
  round_id TEXT    NOT NULL,
  at       INTEGER NOT NULL,
  ordinal  INTEGER NOT NULL,
  final    INTEGER NOT NULL DEFAULT 0,
  coverage TEXT    NOT NULL,
  PRIMARY KEY (session, op, n, round_id)
) STRICT;

CREATE TABLE IF NOT EXISTS session_stop (
  op        TEXT    PRIMARY KEY,
  actor     TEXT    NOT NULL,
  reason    TEXT    NOT NULL,
  at        INTEGER NOT NULL,
  grant_ref TEXT    NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS session_retry_plan (
  op                TEXT    NOT NULL,
  failed_attempt    INTEGER NOT NULL,
  class             TEXT    NOT NULL,
  ordinal           INTEGER NOT NULL,
  disposition       TEXT    NOT NULL,
  evidence_ref      TEXT    NOT NULL,
  resume_ref        TEXT,
  observed_at       INTEGER NOT NULL,
  jitter_ms         INTEGER NOT NULL,
  floor_ms          INTEGER,
  local_due         INTEGER,
  scope_generations TEXT    NOT NULL CHECK(json_valid(scope_generations)),
  state             TEXT    NOT NULL,
  next_attempt      INTEGER,
  PRIMARY KEY (op, failed_attempt)
) STRICT;
CREATE INDEX        IF NOT EXISTS idx_session_retry_plan_due     ON session_retry_plan (state, local_due);
CREATE UNIQUE INDEX IF NOT EXISTS idx_session_retry_plan_pending ON session_retry_plan (op) WHERE state IN ('scheduled', 'eligible');

CREATE TABLE IF NOT EXISTS session_sibling_failure (
  scope   TEXT    NOT NULL,
  class   TEXT    NOT NULL,
  op      TEXT    NOT NULL,
  n       INTEGER NOT NULL,
  session TEXT    NOT NULL,
  at      INTEGER NOT NULL,
  PRIMARY KEY (scope, class, op, n)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_session_sibling_failure_window ON session_sibling_failure (scope, class, at);

CREATE TABLE IF NOT EXISTS session_pool_control (
  actor        TEXT    NOT NULL,
  key          TEXT    NOT NULL,
  digest       TEXT    NOT NULL,
  scope        TEXT    NOT NULL,
  generation   INTEGER NOT NULL,
  verb         TEXT    NOT NULL,
  reason       TEXT    NOT NULL,
  evidence_ref TEXT,
  result       TEXT    NOT NULL CHECK(json_valid(result)),
  at           INTEGER NOT NULL,
  PRIMARY KEY (actor, key)
) STRICT;

CREATE TABLE IF NOT EXISTS session_quota_outbox (
  id        TEXT    PRIMARY KEY,
  aggregate TEXT    NOT NULL,
  rev       INTEGER NOT NULL,
  type      TEXT    NOT NULL,
  payload   TEXT    NOT NULL CHECK(json_valid(payload)),
  sent_at   INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS idx_session_quota_outbox_sent ON session_quota_outbox (sent_at, id);
`,
  },
  {
    version: 4,
    name: "add_session_goal_projection",
    sql: `ALTER TABLE sessions ADD COLUMN goal_json TEXT;`,
  },
  {
    version: 5,
    name: "add_session_classification_columns",
    sql: `
ALTER TABLE sessions ADD COLUMN origin_kind TEXT;
ALTER TABLE sessions ADD COLUMN background INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    version: 6,
    name: "create_session_context_hashes_table",
    sql: `
CREATE TABLE IF NOT EXISTS session_context_hashes (
  session_ref TEXT    NOT NULL,
  section_id  TEXT    NOT NULL,
  sha256      TEXT    NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (session_ref, section_id)
) STRICT;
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
  readonly originKind?: OriginKind;
  readonly background?: boolean;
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
  readonly goal?: GoalProjection;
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

/** Parse a persisted goal projection; a corrupt row never hides the session. */
function decodeGoalProjection(raw: string | null | undefined): GoalProjection | undefined {
  if (raw === null || raw === undefined) return undefined;
  try {
    const parsed = GoalProjectionSchema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function decodeSessionRow(row: SessionRow, bootedAt: Timestamp): StoredSessionRecord {
  const usage = parseJson<UsageTotals>(row.usageJson);
  const mcpServers = decodeMcpServers(row.mcpServersJson);
  const goal = decodeGoalProjection(row.goalJson);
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
    ...(row.originKind === null ? {} : { originKind: row.originKind as OriginKind }),
    ...(row.background === 0 ? {} : { background: true }),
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
    ...(goal === undefined ? {} : { goal }),
  };
}

export function toSessionEntry(row: SessionRow, bootedAt: Timestamp): SessionEntry {
  const usage = parseJson<UsageTotals>(row.usageJson);
  const mcpServers = decodeMcpServers(row.mcpServersJson);
  const goal = decodeGoalProjection(row.goalJson);
  return {
    ref: row.ref as SessionRef,
    id: row.id as NiwaSessionId,
    ...(row.parentSession === null ? {} : { parent: row.parentSession, isSubagent: true }),
    ...(row.run === null ? {} : { run: row.run }),
    ...(row.cwd === null ? {} : { cwd: row.cwd }),
    ...(row.model === null ? {} : { model: row.model }),
    ...(row.effort === null ? {} : { effort: row.effort }),
    ...(row.context === null ? {} : { context: row.context as ContextMode }),
    startedAt: row.startedAt,
    ...(row.lastActivityAt === null ? {} : { lastActivityAt: row.lastActivityAt }),
    ...(usage === undefined ? {} : { usage }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
    ...(goal === undefined ? {} : { goal: goal.goal }),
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
  readonly originKind?: OriginKind;
  readonly background?: boolean;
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
      originKind: input.originKind ?? null,
      background: input.background === true ? 1 : 0,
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

/**
 * The persisted goal projection of a session: undefined when the session row is missing, null when
 * the row exists but the session never had a goal, and the projection when it had one.
 */
export function dbGetGoal(client: DrizzleDb, ref: SessionRef): GoalProjection | null | undefined {
  const row = client
    .select({ goalJson: sessionsTable.goalJson })
    .from(sessionsTable)
    .where(eq(sessionsTable.ref, ref))
    .get();
  if (row === undefined) return undefined;
  return decodeGoalProjection(row.goalJson) ?? null;
}

/**
 * Write a goal projection monotonically: a snapshot that does not replace the stored one is never
 * written. Returns true when the row changed.
 */
export function dbRecordGoal(client: DrizzleDb, ref: SessionRef, projection: GoalProjection): boolean {
  const existing = dbGetGoal(client, ref) ?? undefined;
  if (
    !goalReplaces(existing, {
      goal: projection.goal,
      ...(projection.goalId === undefined ? {} : { goalId: projection.goalId }),
      epoch: projection.updatedAt,
    })
  ) {
    return false;
  }
  client.update(sessionsTable).set({ goalJson: JSON.stringify(projection) }).where(eq(sessionsTable.ref, ref)).run();
  return true;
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

/** Match effectiveLifeState and recency without materializing unrelated session rows. */
export function dbSessionOverview(client: DrizzleDb, bootedAt: Timestamp, harnesses: string[] | undefined, limit: number) {
  const scope = harnesses && inArray(sessionsTable.harness, harnesses);
  const running = and(scope, eq(sessionsTable.state, "running"), gte(sessionsTable.stateUpdatedAt, bootedAt));
  const idle = and(scope, eq(sessionsTable.state, "idle"));
  const count = (where: typeof running) =>
    client.select({ total: sql<number>`count(*)` }).from(sessionsTable).where(where).get()?.total ?? 0;
  const active = client.select().from(sessionsTable).where(running)
    .orderBy(desc(sql`coalesce(${sessionsTable.lastActivityAt}, ${sessionsTable.startedAt})`), sessionsTable.ref)
    .limit(limit).all().map(row => toSessionEntry(row, bootedAt));
  return { running: count(running), idle: count(idle), active };
}

/** Read all last-accepted mutable `turnContext` section SHA-256 hashes for a session. */
export function dbGetContextHashes(client: DrizzleDb, ref: SessionRef): Map<string, string> {
  const rows = client
    .select({
      sectionId: sessionContextHashesTable.sectionId,
      sha256: sessionContextHashesTable.sha256,
    })
    .from(sessionContextHashesTable)
    .where(eq(sessionContextHashesTable.sessionRef, ref))
    .all();
  return new Map(rows.map((row) => [row.sectionId, row.sha256]));
}

/** Upsert last-accepted mutable `turnContext` section SHA-256 hashes for a session. */
export function dbUpsertContextHashes(
  client: DrizzleDb,
  ref: SessionRef,
  entries: ReadonlyArray<{ readonly id: string; readonly hash: string }>,
  at: number,
): void {
  for (const entry of entries) {
    client
      .insert(sessionContextHashesTable)
      .values({
        sessionRef: ref,
        sectionId: entry.id,
        sha256: entry.hash,
        updatedAt: at,
      })
      .onConflictDoUpdate({
        target: [sessionContextHashesTable.sessionRef, sessionContextHashesTable.sectionId],
        set: { sha256: entry.hash, updatedAt: at },
      })
      .run();
  }
}
