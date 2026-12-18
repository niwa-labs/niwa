/**
 * Indexed Drizzle ORM persistence for `@niwa-labs/workflow` in the shared SQLite database.
 *
 * Replaces O(N) full-journal `RunStore`, `workflowsOf`, and `installationsOf` folds with indexed
 * SQLite tables (`workflow_runs`, `workflow_branches`, `workflow_steps`, `workflow_waits`,
 * `workflow_versions`, `workflow_installations`) written atomically alongside `tx.emit(...)`.
 *
 * Also persists the per-branch `mutated` cache latch in `workflow_branches` so cold parking and
 * host restarts preserve exact branch mutation state with zero Git coupling.
 */

import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { ARTIFACT_THRESHOLD, keyUnder, seq } from "@niwa-labs/core";
import type { ArtifactRef, ArtifactStore, EntityDescription, JsonValue, Principal, RecordId, Seq, StoredRecord } from "@niwa-labs/core";
import { prefixCondition } from "@niwa-labs/plugin";
import type { DrizzleDb, PluginDb, PluginMigration } from "@niwa-labs/plugin";
import type { z } from "zod";

import { contractOf } from "./describe.ts";
import type { Described } from "./describe.ts";
import { keptJson, storedJson } from "./kept.ts";
import { SCRIPT_TYPES } from "./language.ts";
import type { WorkflowPhases } from "./language.ts";
import {
  BuiltinPromoted,
  PhaseEntered,
  PhaseLeft,
  RunContinued,
  RunDeadlineExtended,
  RunFinished,
  RunHoldRequested,
  RunId,
  RunPauseRequested,
  RunPaused,
  RunRequested,
  RunStarted,
  RunSuperseded,
  ScopeClosed,
  ScopeOpened,
  ScopeSettled,
  StepPhase,
  StepResolved,
  StepReused,
  StepSettled,
  StepStarted,
  StepsStopped,
  SubscriptionInstalled,
  SubscriptionUninstalled,
  WorkflowId,
  WorkflowRechecked,
  WorkflowRegistered,
  WorkflowVersion,
} from "./records.ts";
import type {
  Builtin,
  ContractHash,
  EmittedRecord,
  FlowCall,
  InstallationId,
  JsonSchemaValue,
  RunOutcome,
  StepOutcome,
  StepResource,
  StepWaitSpec,
  Subscription,
} from "./records.ts";
import type { RegisteredVersion, RegisteredWorkflow } from "./registry.ts";
import type { HoldState, ManualPauseState, PauseState, StepAttemptState } from "./run-store.ts";
import type { Installation } from "./subscriptions.ts";

// --- Drizzle schemas ----------------------------------------------------------------------

/** Persisted workflow runs, indexed by status, parent, workflow, and request sequence. */
export const workflowRunsTable = sqliteTable(
  "workflow_runs",
  {
    runId: text("run_id").primaryKey(),
    workflowId: text("workflow_id"),
    version: text("version"),
    installationId: text("installation_id"),
    file: text("file").notNull(),
    argsJson: text("args_json").notNull(),
    argsArtifact: text("args_artifact"),
    label: text("label"),
    hash: text("hash"),
    box: integer("box").notNull().default(0),
    contract: text("contract"),
    directory: text("directory"),
    parentRunId: text("parent_run_id"),
    parentStep: text("parent_step"),
    concurrency: integer("concurrency"),
    limitsJson: text("limits_json"),
    deadline: integer("deadline"),
    allowJson: text("allow_json"),
    phasesJson: text("phases_json"),
    resumedFrom: text("resumed_from"),
    supersededBy: text("superseded_by"),
    continuedFrom: text("continued_from"),
    continuedTo: text("continued_to"),
    fromSelector: text("from_selector"),
    status: text("status").notNull(),
    outcomeJson: text("outcome_json"),
    pausedJson: text("paused_json"),
    manualPauseJson: text("manual_pause_json"),
    holdJson: text("hold_json"),
    nextSettledSeq: integer("next_settled_seq").notNull().default(0),
    requestedAt: integer("requested_at").notNull(),
    requestedSeq: integer("requested_seq").notNull().default(0),
    requestedRecordId: text("requested_record_id").notNull(),
    startedAt: integer("started_at"),
    startedSeq: integer("started_seq"),
    startedRecordId: text("started_record_id"),
    finishedAt: integer("finished_at"),
    finishedSeq: integer("finished_seq"),
    finishedRecordId: text("finished_record_id"),
  },
  (table) => [
    index("idx_workflow_runs_status").on(table.status),
    index("idx_workflow_runs_parent").on(table.parentRunId),
    index("idx_workflow_runs_workflow").on(table.workflowId),
    index("idx_workflow_runs_requested_seq").on(table.requestedSeq),
  ],
);

/**
 * Per-branch persisted state, including the one-way `mutated` cache latch.
 * Root branch has `branchId = ""` and `parentBranchId = null`.
 */
export const workflowBranchesTable = sqliteTable(
  "workflow_branches",
  {
    runId: text("run_id").notNull(),
    branchId: text("branch_id").notNull(),
    parentBranchId: text("parent_branch_id"),
    mutated: integer("mutated").notNull().default(0),
    phase: text("phase"),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.branchId] }),
    index("idx_workflow_branches_parent").on(table.runId, table.parentBranchId),
  ],
);

/** Persisted workflow step attempts, keyed by `(run_id, key, attempt)`. */
export const workflowStepsTable = sqliteTable(
  "workflow_steps",
  {
    runId: text("run_id").notNull(),
    key: text("key").notNull(),
    attempt: integer("attempt").notNull(),
    action: text("action").notNull(),
    inputJson: text("input_json").notNull(),
    inputArtifact: text("input_artifact"),
    inputHash: text("input_hash").notNull(),
    operationId: text("operation_id").notNull(),
    effect: text("effect"),
    recovery: text("recovery"),
    phase: text("phase"),
    branch: text("branch"),
    startedSeq: integer("started_seq").notNull().default(0),
    startedAt: integer("started_at").notNull(),
    startRecordId: text("start_record_id").notNull(),
    reusedFrom: text("reused_from"),
    waitJson: text("wait_json"),
    resourceJson: text("resource_json"),
    outcomeJson: text("outcome_json"),
    settledSeq: integer("settled_seq"),
    settledAt: integer("settled_at"),
    settledJournalSeq: integer("settled_journal_seq"),
    settledRecordId: text("settled_record_id"),
    resolutionJson: text("resolution_json"),
    cancelledByStopJson: text("cancelled_by_stop_json"),
    mutated: integer("mutated").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.key, table.attempt] }),
    index("idx_workflow_steps_run_key").on(table.runId, table.key),
    index("idx_workflow_steps_run_branch").on(table.runId, table.branch),
    index("idx_workflow_steps_op").on(table.runId, table.operationId),
  ],
);

/** Active parkable waits (timers, events, requests, child runs, turns, and grouped `wait.any`). */
export const workflowWaitsTable = sqliteTable(
  "workflow_waits",
  {
    id: text("id").primaryKey(),
    runId: text("run_id").notNull(),
    key: text("key").notNull(),
    attempt: integer("attempt").notNull(),
    groupId: text("group_id"),
    sourceKey: text("source_key"),
    kind: text("kind").notNull(),
    wakeAt: integer("wake_at"),
    eventType: text("event_type"),
    filterJson: text("filter_json"),
    sinceSeq: integer("since_seq"),
    targetId: text("target_id"),
    specJson: text("spec_json").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_workflow_waits_run").on(table.runId, table.key),
    index("idx_workflow_waits_group").on(table.runId, table.groupId),
    index("idx_workflow_waits_due").on(table.wakeAt),
    index("idx_workflow_waits_event").on(table.eventType),
    index("idx_workflow_waits_target").on(table.targetId),
  ],
);

/** Registered workflow versions, indexed by workflow, latest flag, and record-emit prefix name. */
export const workflowVersionsTable = sqliteTable(
  "workflow_versions",
  {
    workflowId: text("workflow_id").notNull(),
    version: text("version").notNull(),
    revision: text("revision").notNull(),
    recordId: text("record_id").notNull(),
    file: text("file").notNull(),
    description: text("description").notNull(),
    inputJson: text("input_json"),
    outputJson: text("output_json"),
    contract: text("contract").notNull(),
    usesJson: text("uses_json").notNull(),
    callsJson: text("calls_json").notNull(),
    name: text("name"),
    readsJson: text("reads_json").notNull(),
    emitsJson: text("emits_json"),
    onJson: text("on_json"),
    phasesJson: text("phases_json"),
    builtinJson: text("builtin_json"),
    broken: text("broken"),
    candidate: integer("candidate").notNull().default(0),
    superseded: integer("superseded").notNull().default(0),
    isLatest: integer("is_latest").notNull().default(0),
    registeredSeq: integer("registered_seq").notNull().default(0),
    sortOrder: integer("sort_order").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.workflowId, table.version] }),
    index("idx_workflow_versions_name").on(table.name),
    index("idx_workflow_versions_latest").on(table.workflowId, table.isLatest),
  ],
);

/** Record-triggered workflow installations, indexed by workflow and standing (`removed_seq`). */
export const workflowInstallationsTable = sqliteTable(
  "workflow_installations",
  {
    id: text("id").primaryKey(),
    description: text("description").notNull(),
    workflowId: text("workflow_id"),
    version: text("version"),
    recordId: text("record_id").notNull(),
    file: text("file").notNull(),
    hash: text("hash").notNull(),
    onJson: text("on_json").notNull(),
    usesJson: text("uses_json").notNull(),
    inputJson: text("input_json"),
    outputJson: text("output_json"),
    contract: text("contract").notNull(),
    phasesJson: text("phases_json"),
    installerJson: text("installer_json"),
    box: integer("box").notNull().default(0),
    builtinJson: text("builtin_json"),
    installedSeq: integer("installed_seq").notNull(),
    removedSeq: integer("removed_seq"),
  },
  (table) => [
    index("idx_workflow_installations_workflow").on(table.workflowId),
    index("idx_workflow_installations_standing").on(table.removedSeq),
  ],
);

/** Additive, rollback-safe migrations owned by `@niwa-labs/workflow`. */
export const WORKFLOW_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_workflow_tables",
    sql: `
CREATE TABLE IF NOT EXISTS workflow_runs (
  run_id              TEXT    PRIMARY KEY,
  workflow_id         TEXT,
  version             TEXT,
  installation_id     TEXT,
  file                TEXT    NOT NULL,
  args_json           TEXT    NOT NULL,
  label               TEXT,
  hash                TEXT,
  box                 INTEGER NOT NULL DEFAULT 0,
  contract            TEXT,
  directory           TEXT,
  parent_run_id       TEXT,
  parent_step         TEXT,
  concurrency         INTEGER,
  limits_json         TEXT,
  deadline            INTEGER,
  allow_json          TEXT,
  phases_json         TEXT,
  resumed_from        TEXT,
  superseded_by       TEXT,
  continued_from      TEXT,
  continued_to        TEXT,
  from_selector       TEXT,
  status              TEXT    NOT NULL,
  outcome_json        TEXT,
  paused_json         TEXT,
  manual_pause_json   TEXT,
  hold_json           TEXT,
  next_settled_seq    INTEGER NOT NULL DEFAULT 0,
  requested_at        INTEGER NOT NULL,
  requested_seq       INTEGER NOT NULL DEFAULT 0,
  requested_record_id TEXT    NOT NULL,
  started_at          INTEGER,
  started_seq         INTEGER,
  started_record_id   TEXT,
  finished_at         INTEGER,
  finished_seq        INTEGER,
  finished_record_id  TEXT
);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_status ON workflow_runs(status);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_parent ON workflow_runs(parent_run_id);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_workflow ON workflow_runs(workflow_id);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_requested_seq ON workflow_runs(requested_seq);

CREATE TABLE IF NOT EXISTS workflow_branches (
  run_id           TEXT    NOT NULL,
  branch_id        TEXT    NOT NULL,
  parent_branch_id TEXT,
  mutated          INTEGER NOT NULL DEFAULT 0,
  phase            TEXT,
  PRIMARY KEY (run_id, branch_id)
);
CREATE INDEX IF NOT EXISTS idx_workflow_branches_parent ON workflow_branches(run_id, parent_branch_id);

CREATE TABLE IF NOT EXISTS workflow_steps (
  run_id                 TEXT    NOT NULL,
  key                    TEXT    NOT NULL,
  attempt                INTEGER NOT NULL,
  action                 TEXT    NOT NULL,
  input_json             TEXT    NOT NULL,
  input_hash             TEXT    NOT NULL,
  operation_id           TEXT    NOT NULL,
  effect                 TEXT,
  recovery               TEXT,
  phase                  TEXT,
  branch                 TEXT,
  started_seq            INTEGER NOT NULL DEFAULT 0,
  started_at             INTEGER NOT NULL,
  start_record_id        TEXT    NOT NULL,
  reused_from            TEXT,
  wait_json              TEXT,
  resource_json          TEXT,
  outcome_json           TEXT,
  settled_seq            INTEGER,
  settled_at             INTEGER,
  settled_journal_seq    INTEGER,
  settled_record_id      TEXT,
  resolution_json        TEXT,
  cancelled_by_stop_json TEXT,
  mutated                INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, key, attempt)
);
CREATE INDEX IF NOT EXISTS idx_workflow_steps_run_key ON workflow_steps(run_id, key);
CREATE INDEX IF NOT EXISTS idx_workflow_steps_run_branch ON workflow_steps(run_id, branch);
CREATE INDEX IF NOT EXISTS idx_workflow_steps_op ON workflow_steps(run_id, operation_id);

CREATE TABLE IF NOT EXISTS workflow_waits (
  id          TEXT    PRIMARY KEY,
  run_id      TEXT    NOT NULL,
  key         TEXT    NOT NULL,
  attempt     INTEGER NOT NULL,
  group_id    TEXT,
  source_key  TEXT,
  kind        TEXT    NOT NULL,
  wake_at     INTEGER,
  event_type  TEXT,
  filter_json TEXT,
  since_seq   INTEGER,
  target_id   TEXT,
  spec_json   TEXT    NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workflow_waits_run ON workflow_waits(run_id, key);
CREATE INDEX IF NOT EXISTS idx_workflow_waits_group ON workflow_waits(run_id, group_id);
CREATE INDEX IF NOT EXISTS idx_workflow_waits_due ON workflow_waits(wake_at);
CREATE INDEX IF NOT EXISTS idx_workflow_waits_event ON workflow_waits(event_type);
CREATE INDEX IF NOT EXISTS idx_workflow_waits_target ON workflow_waits(target_id);

CREATE TABLE IF NOT EXISTS workflow_versions (
  workflow_id    TEXT    NOT NULL,
  version        TEXT    NOT NULL,
  revision       TEXT    NOT NULL,
  record_id      TEXT    NOT NULL,
  file           TEXT    NOT NULL,
  description    TEXT    NOT NULL,
  input_json     TEXT,
  output_json    TEXT,
  contract       TEXT    NOT NULL,
  uses_json      TEXT    NOT NULL,
  calls_json     TEXT    NOT NULL,
  name           TEXT,
  reads_json     TEXT    NOT NULL,
  emits_json     TEXT,
  on_json        TEXT,
  phases_json    TEXT,
  builtin_json   TEXT,
  broken         TEXT,
  candidate      INTEGER NOT NULL DEFAULT 0,
  superseded     INTEGER NOT NULL DEFAULT 0,
  is_latest      INTEGER NOT NULL DEFAULT 0,
  registered_seq INTEGER NOT NULL DEFAULT 0,
  sort_order     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workflow_id, version)
);
CREATE INDEX IF NOT EXISTS idx_workflow_versions_name ON workflow_versions(name);
CREATE INDEX IF NOT EXISTS idx_workflow_versions_latest ON workflow_versions(workflow_id, is_latest);

CREATE TABLE IF NOT EXISTS workflow_installations (
  id             TEXT    PRIMARY KEY,
  description    TEXT    NOT NULL,
  workflow_id    TEXT,
  version        TEXT,
  record_id      TEXT    NOT NULL,
  file           TEXT    NOT NULL,
  hash           TEXT    NOT NULL,
  on_json        TEXT    NOT NULL,
  uses_json      TEXT    NOT NULL,
  input_json     TEXT,
  output_json    TEXT,
  contract       TEXT    NOT NULL,
  phases_json    TEXT,
  installer_json TEXT,
  box            INTEGER NOT NULL DEFAULT 0,
  builtin_json   TEXT,
  installed_seq  INTEGER NOT NULL,
  removed_seq    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_workflow_installations_workflow ON workflow_installations(workflow_id);
CREATE INDEX IF NOT EXISTS idx_workflow_installations_standing ON workflow_installations(removed_seq);
`,
  },
  {
    version: 2,
    name: "add_workflow_artifact_refs",
    sql: `
ALTER TABLE workflow_runs ADD COLUMN args_artifact TEXT;
ALTER TABLE workflow_steps ADD COLUMN input_artifact TEXT;
`,
  },
];

// --- Row & helper types -------------------------------------------------------------------

export type WorkflowRunRow = typeof workflowRunsTable.$inferSelect;
export type WorkflowBranchRow = typeof workflowBranchesTable.$inferSelect;
export type WorkflowStepRow = typeof workflowStepsTable.$inferSelect;
export type WorkflowWaitRow = typeof workflowWaitsTable.$inferSelect;
export type WorkflowVersionRow = typeof workflowVersionsTable.$inferSelect;
export type WorkflowInstallationRow = typeof workflowInstallationsTable.$inferSelect;

export type WorkflowRunStatusValue =
  | "requested"
  | "running"
  | "waiting"
  | "paused"
  | "done"
  | "failed"
  | "cancelled"
  | "superseded"
  | "continued";

/** Derive parent branch path for any branch path (`""` -> `null`, `"@s.x"` -> `"@s"`, `"@s"` -> `""`). */
export function parentBranchOf(branchId: string): string | null {
  if (branchId === "") return null;
  const dot = branchId.lastIndexOf(".");
  return dot === -1 ? "" : branchId.slice(0, dot);
}

/** Derive the single-wait primary key for `(runId, key)` (or grouped wait with `sourceKey`). */
export function waitRowId(runId: string, key: string, sourceKey?: string): string {
  return sourceKey === undefined ? `${runId}\0${key}` : `${runId}\0${key}\0${sourceKey}`;
}

function encodeJson(value: unknown): string {
  return JSON.stringify(value ?? null);
}

/** Store a JSON field compactly in SQLite: inline stays in `json`, an offloaded value only keeps its artifact. */
function compactJsonFields(
  value: unknown,
  artifact: ArtifactRef | undefined,
  artifacts: ArtifactStore | undefined,
): { json: string; artifact: string | null } {
  if (artifact !== undefined) return { json: "null", artifact: encodeJson(artifact) };
  if (value === undefined) return { json: "null", artifact: null };
  const kept = keptJson(value, artifacts);
  if ("artifact" in kept && kept.artifact !== undefined) {
    return { json: "null", artifact: encodeJson(kept.artifact) };
  }
  return { json: encodeJson(kept.value ?? null), artifact: null };
}

function decodeJson<T>(raw: string | null): T | undefined {
  if (raw === null) return undefined;
  return JSON.parse(raw) as T;
}

function waitColumnsFromSpec(wait: StepWaitSpec): {
  kind: string;
  wakeAt: number | null;
  eventType: string | null;
  filterJson: string | null;
  sinceSeq: number | null;
  targetId: string | null;
} {
  switch (wait.kind) {
    case "timer":
      return { kind: "timer", wakeAt: wait.wakeAt, eventType: null, filterJson: null, sinceSeq: null, targetId: null };
    case "record":
      return {
        kind: "record",
        wakeAt: wait.wakeAt ?? null,
        eventType: wait.type,
        filterJson: wait.filter === undefined ? null : encodeJson(wait.filter),
        sinceSeq: wait.since,
        targetId: null,
      };
    case "request":
      return { kind: "request", wakeAt: wait.wakeAt ?? null, eventType: null, filterJson: null, sinceSeq: null, targetId: wait.requestId };
    case "child_run":
      return { kind: "child_run", wakeAt: null, eventType: null, filterJson: null, sinceSeq: null, targetId: wait.childRun };
    case "session_turn":
      return {
        kind: "session_turn",
        wakeAt: wait.wakeAt ?? null,
        eventType: null,
        filterJson: null,
        sinceSeq: null,
        targetId: wait.session,
      };
    case "session_turns":
      return {
        kind: "session_turns",
        wakeAt: wait.wakeAt ?? null,
        eventType: null,
        filterJson: null,
        sinceSeq: null,
        targetId: wait.handles[0]?.session ?? null,
      };
    case "session_operation":
      return {
        kind: "session_operation",
        wakeAt: wait.deadline ?? null,
        eventType: null,
        filterJson: null,
        sinceSeq: null,
        targetId: wait.op,
      };
    case "any":
      return {
        kind: "any",
        wakeAt: null,
        eventType: null,
        filterJson: null,
        sinceSeq: null,
        targetId: null,
      };
  }
}

function waitAnySourceColumns(source: Extract<StepWaitSpec, { kind: "any" }>["sources"][number]): {
  kind: string;
  wakeAt: number | null;
  eventType: string | null;
  filterJson: string | null;
  sinceSeq: number | null;
  targetId: string | null;
} {
  switch (source.kind) {
    case "timer":
      return { kind: "timer", wakeAt: source.wakeAt, eventType: null, filterJson: null, sinceSeq: null, targetId: null };
    case "event":
      return {
        kind: "event",
        wakeAt: null,
        eventType: source.type,
        filterJson: source.filter === undefined ? null : encodeJson(source.filter),
        sinceSeq: source.since,
        targetId: null,
      };
    case "message":
      return {
        kind: "message",
        wakeAt: null,
        eventType: source.direction === "sent" ? "message.sent" : source.direction === "received" ? "message.received" : "message.*",
        filterJson: source.filter === undefined ? null : encodeJson(source.filter),
        sinceSeq: source.since,
        targetId: null,
      };
    case "request":
      return { kind: "request", wakeAt: null, eventType: null, filterJson: null, sinceSeq: null, targetId: source.requestId };
    case "child":
      return { kind: "child", wakeAt: null, eventType: null, filterJson: null, sinceSeq: null, targetId: source.childRun };
    case "turn":
      return { kind: "turn", wakeAt: null, eventType: null, filterJson: null, sinceSeq: null, targetId: source.session };
  }
}

function decodeStepRow(row: WorkflowStepRow, artifacts: ArtifactStore | undefined): StepAttemptState {
  const wait = decodeJson<StepWaitSpec>(row.waitJson);
  const resource = decodeJson<StepResource>(row.resourceJson);
  const outcome = decodeJson<StepOutcome>(row.outcomeJson);
  const resolution = decodeJson<StepAttemptState["resolution"]>(row.resolutionJson);
  const cancelledByStop = decodeJson<StepAttemptState["cancelledByStop"]>(row.cancelledByStopJson);
  const inputArtifact = decodeJson<ArtifactRef>(row.inputArtifact);
  const decoded: StepAttemptState = {
    key: row.key,
    attempt: row.attempt,
    action: row.action,
    input: inputArtifact === undefined ? (JSON.parse(row.inputJson) as JsonValue) : (null as JsonValue),
    inputHash: row.inputHash,
    operationId: row.operationId,
    ...(row.effect === null ? {} : { effect: row.effect as StepAttemptState["effect"] }),
    ...(row.recovery === null ? {} : { recovery: row.recovery as StepAttemptState["recovery"] }),
    ...(row.phase === null ? {} : { phase: row.phase }),
    ...(row.branch === null ? {} : { branch: row.branch }),
    startedSeq: seq(row.startedSeq),
    startedAt: row.startedAt,
    startRecordId: row.startRecordId as RecordId,
    ...(row.reusedFrom === null ? {} : { reusedFrom: row.reusedFrom as RunId }),
    ...(wait === undefined ? {} : { wait }),
    ...(resource === undefined ? {} : { resource }),
    ...(row.settledSeq === null ? {} : { settledSeq: row.settledSeq }),
    ...(row.settledAt === null ? {} : { settledAt: row.settledAt }),
    ...(row.settledJournalSeq === null ? {} : { settledJournalSeq: seq(row.settledJournalSeq) }),
    ...(row.settledRecordId === null ? {} : { settledRecordId: row.settledRecordId as RecordId }),
    ...(outcome === undefined ? {} : { outcome }),
    ...(resolution === undefined ? {} : { resolution }),
    ...(cancelledByStop === undefined ? {} : { cancelledByStop }),
  };
  if (inputArtifact !== undefined) {
    // Decode artifact-backed inputs on access so one missing artifact does not fail a whole step list.
    let cached: { value: JsonValue } | undefined;
    Object.defineProperty(decoded, "input", {
      enumerable: true,
      configurable: true,
      get() {
        if (cached === undefined) {
          cached = {
            value: storedJson<JsonValue>(JSON.parse(row.inputJson) as JsonValue, inputArtifact, artifacts),
          };
        }
        return cached.value;
      },
    });
  }
  return decoded;
}

function decodeVersionRow(row: WorkflowVersionRow): RegisteredVersion {
  const input = decodeJson<JsonSchemaValue>(row.inputJson);
  const output = decodeJson<JsonSchemaValue>(row.outputJson);
  const emits = decodeJson<EmittedRecord[]>(row.emitsJson);
  const on = decodeJson<Subscription[]>(row.onJson);
  const phases = decodeJson<WorkflowPhases>(row.phasesJson);
  return {
    version: row.version as WorkflowVersion,
    revision: row.revision as RecordId,
    file: row.file,
    description: row.description as EntityDescription,
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
    contract: row.contract as ContractHash,
    uses: JSON.parse(row.usesJson) as string[],
    calls: JSON.parse(row.callsJson) as FlowCall[],
    ...(row.name === null ? {} : { name: row.name }),
    reads: JSON.parse(row.readsJson) as string[],
    ...(emits === undefined ? {} : { emits }),
    ...(on === undefined ? {} : { on }),
    ...(phases === undefined ? {} : { phases }),
    ...(row.broken === null ? {} : { broken: row.broken }),
    ...(row.candidate !== 0 ? { candidate: true as const } : {}),
    ...(row.superseded !== 0 ? { superseded: true as const } : {}),
  };
}

function decodeInstallationRow(row: WorkflowInstallationRow): Installation {
  const input = decodeJson<JsonSchemaValue>(row.inputJson);
  const output = decodeJson<JsonSchemaValue>(row.outputJson);
  const phases = decodeJson<WorkflowPhases>(row.phasesJson);
  const installer = decodeJson<Principal>(row.installerJson);
  const builtin = decodeJson<Builtin>(row.builtinJson);
  return {
    id: row.id as InstallationId,
    description: row.description as EntityDescription,
    ...(row.workflowId === null ? {} : { workflow: row.workflowId as WorkflowId }),
    ...(row.version === null ? {} : { version: row.version as WorkflowVersion }),
    record: row.recordId as RecordId,
    file: row.file,
    hash: row.hash,
    on: JSON.parse(row.onJson) as Subscription[],
    uses: JSON.parse(row.usesJson) as string[],
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
    contract: row.contract as ContractHash,
    ...(phases === undefined ? {} : { phases }),
    ...(installer === undefined ? {} : { installer }),
    ...(row.box !== 0 ? { box: true } : {}),
    ...(builtin === undefined ? {} : { builtin }),
    seq: row.installedSeq,
    ...(row.removedSeq === null ? {} : { removed: row.removedSeq }),
  };
}

// --- WorkflowDb facade --------------------------------------------------------------------

/** Indexed Drizzle-backed store for all workflow runs, branches, steps, waits, versions, and installations. */
export class WorkflowDb {
  constructor(
    private readonly db: PluginDb,
    private readonly artifacts?: ArtifactStore,
  ) {}

  get open(): boolean {
    return this.db.open;
  }

  get client(): DrizzleDb {
    return this.db.client;
  }

  // --- Branches & persisted `mutated` cache latch -----------------------------------------

  /**
   * Ensure the branch chain from root `""` down to `branchId` exists in `workflow_branches`.
   * New child branches inherit `mutated` from their parent when the parent was already mutated
   * before the child opened.
   */
  ensureBranch(client: DrizzleDb, runId: string, branchId: string): WorkflowBranchRow {
    const existing = client
      .select()
      .from(workflowBranchesTable)
      .where(and(eq(workflowBranchesTable.runId, runId), eq(workflowBranchesTable.branchId, branchId)))
      .get();
    if (existing !== undefined) return existing;

    const parentId = parentBranchOf(branchId);
    let inheritedMutated = 0;
    if (parentId !== null) {
      const parent = this.ensureBranch(client, runId, parentId);
      inheritedMutated = parent.mutated;
    }

    client
      .insert(workflowBranchesTable)
      .values({
        runId,
        branchId,
        parentBranchId: parentId,
        mutated: inheritedMutated,
        phase: null,
      })
      .onConflictDoNothing()
      .run();

    return (
      client
        .select()
        .from(workflowBranchesTable)
        .where(and(eq(workflowBranchesTable.runId, runId), eq(workflowBranchesTable.branchId, branchId)))
        .get() ?? {
        runId,
        branchId,
        parentBranchId: parentId,
        mutated: inheritedMutated,
        phase: null,
      }
    );
  }

  /** Whether `branchId` (default root `""`) has `mutated = 1` persisted in SQLite. */
  isBranchMutated(runId: string, branchId = "", client?: DrizzleDb): boolean {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return false;
    const row = db
      .select({ mutated: workflowBranchesTable.mutated })
      .from(workflowBranchesTable)
      .where(and(eq(workflowBranchesTable.runId, runId), eq(workflowBranchesTable.branchId, branchId)))
      .get();
    if (row !== undefined) return row.mutated !== 0;
    // If branch row has not been materialized yet, walk up to nearest existing ancestor.
    for (let parent = parentBranchOf(branchId); parent !== null; parent = parentBranchOf(parent)) {
      const ancestor = db
        .select({ mutated: workflowBranchesTable.mutated })
        .from(workflowBranchesTable)
        .where(and(eq(workflowBranchesTable.runId, runId), eq(workflowBranchesTable.branchId, parent)))
        .get();
      if (ancestor !== undefined) return ancestor.mutated !== 0;
    }
    return false;
  }

  /** Flip `mutated = 1` for `branchId` ONLY (never touches sibling branches). */
  markBranchMutated(client: DrizzleDb, runId: string, branchId = ""): void {
    this.ensureBranch(client, runId, branchId);
    client
      .update(workflowBranchesTable)
      .set({ mutated: 1 })
      .where(and(eq(workflowBranchesTable.runId, runId), eq(workflowBranchesTable.branchId, branchId)))
      .run();
  }

  /**
   * When a scope/parallel group closes (`scopePath`), check whether `scopePath` or any descendant
   * branch has `mutated = 1`. If so, mark `scopePath` and its enclosing parent branch `mutated = 1`.
   * Returns `true` if mutation propagated upward.
   */
  propagateScopeMutation(client: DrizzleDb, runId: string, scopePath: string): boolean {
    const mutatedChild = client
      .select({ branchId: workflowBranchesTable.branchId })
      .from(workflowBranchesTable)
      .where(
        and(
          eq(workflowBranchesTable.runId, runId),
          eq(workflowBranchesTable.mutated, 1),
          or(
            eq(workflowBranchesTable.branchId, scopePath),
            eq(workflowBranchesTable.parentBranchId, scopePath),
            prefixCondition(workflowBranchesTable.branchId, `${scopePath}.`),
          ),
        ),
      )
      .limit(1)
      .get();
    if (mutatedChild === undefined) return false;

    this.markBranchMutated(client, runId, scopePath);
    const parent = parentBranchOf(scopePath);
    if (parent !== null) {
      this.markBranchMutated(client, runId, parent);
    }
    return true;
  }

  /** List all persisted branches for a run (for inspection & tests). */
  listBranches(runId: string, client?: DrizzleDb): WorkflowBranchRow[] {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return [];
    return db
      .select()
      .from(workflowBranchesTable)
      .where(eq(workflowBranchesTable.runId, runId))
      .orderBy(asc(workflowBranchesTable.branchId))
      .all();
  }

  // --- Runs -------------------------------------------------------------------------------

  upsertRunRequested(
    client: DrizzleDb,
    data: z.infer<typeof RunRequested.schema>,
    meta: { at: number; seq: Seq; recordId: RecordId; continuedFrom?: RunId },
  ): void {
    const args = compactJsonFields(data.args, data.argsArtifact, this.artifacts);
    client
      .insert(workflowRunsTable)
      .values({
        runId: data.run,
        workflowId: data.workflow ?? null,
        version: data.version ?? null,
        installationId: data.installation ?? null,
        file: data.file,
        argsJson: args.json,
        argsArtifact: args.artifact,
        label: data.label ?? null,
        hash: data.hash ?? null,
        box: data.box === true ? 1 : 0,
        contract: data.contract ?? null,
        directory: data.directory ?? null,
        parentRunId: data.parent?.run ?? null,
        parentStep: data.parent?.step ?? null,
        concurrency: data.concurrency ?? null,
        limitsJson: data.limits === undefined ? null : encodeJson(data.limits),
        deadline: data.deadline ?? null,
        allowJson: data.allow === undefined ? null : encodeJson(data.allow),
        phasesJson: data.phases === undefined ? null : encodeJson(data.phases),
        resumedFrom: data.resumedFrom ?? null,
        supersededBy: null,
        continuedFrom: meta.continuedFrom ?? data.continuedFrom ?? null,
        continuedTo: null,
        fromSelector: data.from ?? null,
        status: "requested",
        outcomeJson: null,
        pausedJson: null,
        manualPauseJson: null,
        holdJson: null,
        nextSettledSeq: 0,
        requestedAt: meta.at,
        requestedSeq: Number(meta.seq),
        requestedRecordId: String(meta.recordId),
        startedAt: null,
        startedSeq: null,
        startedRecordId: null,
        finishedAt: null,
        finishedSeq: null,
        finishedRecordId: null,
      })
      .onConflictDoUpdate({
        target: workflowRunsTable.runId,
        set: {
          file: data.file,
          argsJson: args.json,
          argsArtifact: args.artifact,
          label: data.label ?? null,
          hash: data.hash ?? null,
          box: data.box === true ? 1 : 0,
          contract: data.contract ?? null,
          directory: data.directory ?? null,
          parentRunId: data.parent?.run ?? null,
          parentStep: data.parent?.step ?? null,
          concurrency: data.concurrency ?? null,
          limitsJson: data.limits === undefined ? null : encodeJson(data.limits),
          deadline: data.deadline ?? null,
          allowJson: data.allow === undefined ? null : encodeJson(data.allow),
          phasesJson: data.phases === undefined ? null : encodeJson(data.phases),
          resumedFrom: data.resumedFrom ?? null,
          continuedFrom: meta.continuedFrom ?? data.continuedFrom ?? null,
          fromSelector: data.from ?? null,
          requestedAt: meta.at,
          requestedSeq: Number(meta.seq),
          requestedRecordId: String(meta.recordId),
        },
      })
      .run();

    // Always materialize the root branch with mutated = 0.
    this.ensureBranch(client, data.run, "");
  }

  markRunStarted(
    client: DrizzleDb,
    data: z.infer<typeof RunStarted.schema>,
    meta: { at: number; seq: Seq; recordId: RecordId },
  ): void {
    const existing = this.getRun(data.run, client);
    const nextStatus =
      existing === undefined || existing.status === "requested" ? "running" : existing.status;
    client
      .update(workflowRunsTable)
      .set({
        startedAt: meta.at,
        startedSeq: Number(meta.seq),
        startedRecordId: String(meta.recordId),
        status: nextStatus,
        ...(data.phases !== undefined && existing?.phasesJson === null ? { phasesJson: encodeJson(data.phases) } : {}),
        ...(data.resumedFrom !== undefined ? { resumedFrom: data.resumedFrom } : {}),
        ...(data.continuedFrom !== undefined ? { continuedFrom: data.continuedFrom } : {}),
      })
      .where(eq(workflowRunsTable.runId, data.run))
      .run();
  }

  markRunSuperseded(
    client: DrizzleDb,
    runId: string,
    by: RunId,
    meta: { at: number; seq: Seq; recordId: RecordId; continued?: boolean },
  ): void {
    const outcome: RunOutcome = { status: "superseded", by };
    client
      .update(workflowRunsTable)
      .set({
        supersededBy: by,
        ...(meta.continued === true ? { continuedTo: by } : {}),
        status: meta.continued === true ? "continued" : "superseded",
        outcomeJson: encodeJson(outcome),
        pausedJson: null,
        finishedAt: meta.at,
        finishedSeq: Number(meta.seq),
        finishedRecordId: String(meta.recordId),
      })
      .where(eq(workflowRunsTable.runId, runId))
      .run();
    this.deleteRunWaits(client, runId);
  }

  markRunFinished(
    client: DrizzleDb,
    runId: string,
    outcome: RunOutcome,
    meta: { at: number; seq: Seq; recordId: RecordId },
  ): void {
    const status: WorkflowRunStatusValue =
      outcome.status === "done"
        ? "done"
        : outcome.status === "failed"
          ? "failed"
          : outcome.status === "cancelled"
            ? "cancelled"
            : "superseded";
    client
      .update(workflowRunsTable)
      .set({
        status,
        outcomeJson: encodeJson(outcome),
        ...(outcome.status === "superseded" ? { supersededBy: outcome.by } : {}),
        pausedJson: null,
        finishedAt: meta.at,
        finishedSeq: Number(meta.seq),
        finishedRecordId: String(meta.recordId),
      })
      .where(eq(workflowRunsTable.runId, runId))
      .run();
    this.deleteRunWaits(client, runId);
  }

  setRunPaused(client: DrizzleDb, runId: string, pause: PauseState): void {
    const row = this.getRun(runId, client);
    if (row === undefined || row.finishedAt !== null) return;
    client
      .update(workflowRunsTable)
      .set({
        status: "paused",
        pausedJson: encodeJson(pause),
      })
      .where(eq(workflowRunsTable.runId, runId))
      .run();
  }

  clearRunPaused(client: DrizzleDb, runId: string): void {
    const row = this.getRun(runId, client);
    if (row === undefined || row.finishedAt !== null) return;
    const hasWaits = this.countOpenWaits(runId, client) > 0;
    const nextStatus: WorkflowRunStatusValue = row.manualPauseJson !== null ? "paused" : hasWaits ? "waiting" : "running";
    client
      .update(workflowRunsTable)
      .set({
        status: nextStatus,
        pausedJson: null,
      })
      .where(eq(workflowRunsTable.runId, runId))
      .run();
  }

  setRunManualPause(client: DrizzleDb, runId: string, manualPause: ManualPauseState): void {
    const row = this.getRun(runId, client);
    if (row === undefined || row.finishedAt !== null) return;
    client
      .update(workflowRunsTable)
      .set({
        manualPauseJson: encodeJson(manualPause),
        status: "paused",
      })
      .where(eq(workflowRunsTable.runId, runId))
      .run();
  }

  setRunHold(client: DrizzleDb, runId: string, hold: HoldState): void {
    client
      .update(workflowRunsTable)
      .set({ holdJson: encodeJson(hold) })
      .where(eq(workflowRunsTable.runId, runId))
      .run();
  }

  applyRunContinued(client: DrizzleDb, runId: string, pauseId: string): void {
    const row = this.getRun(runId, client);
    if (row === undefined) return;
    const manual = decodeJson<ManualPauseState>(row.manualPauseJson);
    const hold = decodeJson<HoldState>(row.holdJson);
    const nextManual = manual !== undefined && String(manual.id) === pauseId ? null : row.manualPauseJson;
    const nextHold = hold !== undefined && String(hold.id) === pauseId ? null : row.holdJson;
    let nextStatus = row.status;
    if (row.finishedAt === null && nextManual === null && row.pausedJson === null) {
      nextStatus = this.countOpenWaits(runId, client) > 0 ? "waiting" : "running";
    }
    client
      .update(workflowRunsTable)
      .set({
        manualPauseJson: nextManual,
        holdJson: nextHold,
        status: nextStatus,
      })
      .where(eq(workflowRunsTable.runId, runId))
      .run();
  }

  setRunDeadline(client: DrizzleDb, runId: string, deadline: number): void {
    client
      .update(workflowRunsTable)
      .set({ deadline })
      .where(eq(workflowRunsTable.runId, runId))
      .run();
  }

  updateRunStatus(client: DrizzleDb, runId: string, status: WorkflowRunStatusValue): void {
    client
      .update(workflowRunsTable)
      .set({ status })
      .where(and(eq(workflowRunsTable.runId, runId), isNull(workflowRunsTable.finishedAt)))
      .run();
  }

  getRun(runId: string, client?: DrizzleDb): WorkflowRunRow | undefined {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return undefined;
    return db.select().from(workflowRunsTable).where(eq(workflowRunsTable.runId, runId)).get();
  }

  listRuns(client?: DrizzleDb): WorkflowRunRow[] {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return [];
    return db.select().from(workflowRunsTable).orderBy(asc(workflowRunsTable.requestedSeq), asc(workflowRunsTable.runId)).all();
  }

  listActiveRuns(client?: DrizzleDb): WorkflowRunRow[] {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return [];
    return db
      .select()
      .from(workflowRunsTable)
      .where(isNull(workflowRunsTable.finishedAt))
      .orderBy(asc(workflowRunsTable.requestedSeq))
      .all();
  }

  listRunIds(client?: DrizzleDb): RunId[] {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return [];
    return db
      .select({ runId: workflowRunsTable.runId })
      .from(workflowRunsTable)
      .orderBy(asc(workflowRunsTable.requestedSeq), asc(workflowRunsTable.runId))
      .all()
      .map((r) => r.runId as RunId);
  }

  childrenOf(runId: string, client?: DrizzleDb): RunId[] {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return [];
    return db
      .select({ runId: workflowRunsTable.runId })
      .from(workflowRunsTable)
      .where(eq(workflowRunsTable.parentRunId, runId))
      .all()
      .map((r) => r.runId as RunId);
  }

  followSuperseded(runId: RunId, client?: DrizzleDb): RunId {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return runId;
    let current = runId;
    const seen = new Set<string>([current]);
    for (;;) {
      const row = db
        .select({ supersededBy: workflowRunsTable.supersededBy })
        .from(workflowRunsTable)
        .where(eq(workflowRunsTable.runId, current))
        .get();
      const next = row?.supersededBy as RunId | null | undefined;
      if (!next || seen.has(next)) return current;
      seen.add(next);
      current = next;
    }
  }

  // --- Steps ------------------------------------------------------------------------------

  insertStepStarted(
    client: DrizzleDb,
    data: z.infer<typeof StepStarted.schema>,
    meta: { at: number; seq: Seq; recordId: RecordId },
  ): void {
    const branchId = data.branch ?? "";
    const input = compactJsonFields(data.input, data.inputArtifact, this.artifacts);
    this.ensureBranch(client, data.run, branchId);

    client
      .insert(workflowStepsTable)
      .values({
        runId: data.run,
        key: data.key,
        attempt: data.attempt,
        action: data.action,
        inputJson: input.json,
        inputArtifact: input.artifact,
        inputHash: data.inputHash,
        operationId: data.operationId,
        effect: data.effect ?? null,
        recovery: data.recovery ?? null,
        phase: data.phase ?? null,
        branch: data.branch ?? null,
        startedSeq: Number(meta.seq),
        startedAt: meta.at,
        startRecordId: String(meta.recordId),
        reusedFrom: null,
        waitJson: data.wait === undefined ? null : encodeJson(data.wait),
        resourceJson: data.resource === undefined ? null : encodeJson(data.resource),
        outcomeJson: null,
        settledSeq: null,
        settledAt: null,
        settledJournalSeq: null,
        settledRecordId: null,
        resolutionJson: null,
        cancelledByStopJson: null,
        mutated: 0,
      })
      .onConflictDoNothing()
      .run();

    // Sync `workflow_waits` row(s) atomically with StepStarted.
    if (data.wait !== undefined) {
      if (data.wait.kind === "any") {
        this.deleteWait(client, data.run, data.key);
        const groupId = data.wait.groupId;
        this.upsertWaitGroup(
          client,
          data.wait.sources.map((src, index) => {
            const cols = waitAnySourceColumns(src);
            return {
              id: waitRowId(data.run, data.key, String(index)),
              runId: data.run,
              key: data.key,
              attempt: data.attempt,
              groupId,
              sourceKey: src.tag ?? String(index),
              kind: cols.kind,
              wakeAt: cols.wakeAt,
              eventType: cols.eventType,
              filterJson: cols.filterJson,
              sinceSeq: cols.sinceSeq,
              targetId: cols.targetId,
              specJson: encodeJson(src),
              createdAt: meta.at,
            };
          }),
        );
      } else {
        this.upsertWait(client, {
          runId: data.run,
          key: data.key,
          attempt: data.attempt,
          wait: data.wait,
          createdAt: meta.at,
        });
      }
      this.updateRunStatus(client, data.run, "waiting");
    } else {
      this.deleteWait(client, data.run, data.key);
    }

    // Clear pause if this step was the paused step being retried.
    const runRow = this.getRun(data.run, client);
    const paused = runRow === undefined ? undefined : decodeJson<PauseState>(runRow.pausedJson);
    if (paused?.key === data.key) {
      this.clearRunPaused(client, data.run);
    }
  }

  settleStep(
    client: DrizzleDb,
    data: z.infer<typeof StepSettled.schema>,
    meta: { at: number; seq: Seq; recordId: RecordId; mutated?: boolean },
  ): void {
    client
      .update(workflowStepsTable)
      .set({
        outcomeJson: encodeJson(data.outcome),
        settledSeq: data.settledSeq,
        settledAt: meta.at,
        settledJournalSeq: Number(meta.seq),
        settledRecordId: String(meta.recordId),
        ...(data.resource === undefined ? {} : { resourceJson: encodeJson(data.resource) }),
        ...(meta.mutated === true ? { mutated: 1 } : {}),
      })
      .where(
        and(
          eq(workflowStepsTable.runId, data.run),
          eq(workflowStepsTable.key, data.key),
          eq(workflowStepsTable.attempt, data.attempt),
        ),
      )
      .run();

    // Update monotonic nextSettledSeq on workflow_runs.
    client
      .update(workflowRunsTable)
      .set({
        nextSettledSeq: sql`MAX(${workflowRunsTable.nextSettledSeq}, ${data.settledSeq})`,
      })
      .where(eq(workflowRunsTable.runId, data.run))
      .run();

    // Atomically clear any pending wait(s) for this step.
    this.deleteWait(client, data.run, data.key);

    // If the settled step mutated, flip the persisted branch latch for its own branch ONLY.
    if (meta.mutated === true) {
      const stepRow = client
        .select({ branch: workflowStepsTable.branch })
        .from(workflowStepsTable)
        .where(
          and(
            eq(workflowStepsTable.runId, data.run),
            eq(workflowStepsTable.key, data.key),
            eq(workflowStepsTable.attempt, data.attempt),
          ),
        )
        .get();
      this.markBranchMutated(client, data.run, stepRow?.branch ?? "");
    }
  }

  insertStepReused(
    client: DrizzleDb,
    data: z.infer<typeof StepReused.schema>,
    meta: { at: number; seq: Seq; recordId: RecordId },
  ): void {
    this.ensureBranch(client, data.run, data.branch ?? "");
    const input = compactJsonFields(data.input, data.inputArtifact, this.artifacts);
    client
      .insert(workflowStepsTable)
      .values({
        runId: data.run,
        key: data.key,
        attempt: 1,
        action: data.action,
        inputJson: input.json,
        inputArtifact: input.artifact,
        inputHash: data.inputHash,
        operationId: `${data.run}/${data.key}#reused`,
        effect: data.effect ?? null,
        recovery: data.recovery ?? null,
        phase: data.phase ?? null,
        branch: data.branch ?? null,
        startedSeq: Number(meta.seq),
        startedAt: meta.at,
        startRecordId: String(meta.recordId),
        reusedFrom: data.from,
        waitJson: null,
        resourceJson: data.resource === undefined ? null : encodeJson(data.resource),
        outcomeJson: encodeJson(data.outcome),
        settledSeq: data.settledSeq,
        settledAt: meta.at,
        settledJournalSeq: Number(meta.seq),
        settledRecordId: String(meta.recordId),
        resolutionJson: null,
        cancelledByStopJson: null,
        mutated: 0,
      })
      .onConflictDoNothing()
      .run();

    client
      .update(workflowRunsTable)
      .set({
        nextSettledSeq: sql`MAX(${workflowRunsTable.nextSettledSeq}, ${data.settledSeq})`,
      })
      .where(eq(workflowRunsTable.runId, data.run))
      .run();
    this.deleteWait(client, data.run, data.key);
  }

  resolveStep(
    client: DrizzleDb,
    data: z.infer<typeof StepResolved.schema>,
    meta: { at: number; seq: Seq; recordId: RecordId },
  ): void {
    if (data.key !== undefined) {
      const resolution = { choice: data.choice, at: meta.at, seq: meta.seq, recordId: meta.recordId };
      client
        .update(workflowStepsTable)
        .set({ resolutionJson: encodeJson(resolution) })
        .where(
          and(
            eq(workflowStepsTable.runId, data.run),
            eq(workflowStepsTable.key, data.key),
            eq(workflowStepsTable.attempt, data.attempt),
          ),
        )
        .run();
    }
    if (data.choice !== "cancel") {
      this.clearRunPaused(client, data.run);
    }
  }

  /**
   * Atomically mark matching open steps cancelled and delete their pending `workflow_waits` rows,
   * updating run status cleanly.
   */
  markStepsStopped(
    client: DrizzleDb,
    runId: string,
    prefixes: readonly string[],
    except: readonly string[],
    reason: string,
    meta: { at: number; seq: Seq; recordId: RecordId },
  ): string[] {
    const rule = { prefixes, except };
    const matched = (key: string): boolean =>
      rule.prefixes.some((p) => keyUnder(key, p)) && !rule.except.some((e) => keyUnder(key, e));

    const openSteps = client
      .select()
      .from(workflowStepsTable)
      .where(and(eq(workflowStepsTable.runId, runId), isNull(workflowStepsTable.outcomeJson), isNull(workflowStepsTable.cancelledByStopJson)))
      .all();

    const stoppedKeys: string[] = [];
    const cancelled = encodeJson({ reason, at: meta.at, seq: meta.seq, recordId: meta.recordId });
    for (const step of openSteps) {
      if (!matched(step.key)) continue;
      stoppedKeys.push(step.key);
      client
        .update(workflowStepsTable)
        .set({ cancelledByStopJson: cancelled })
        .where(
          and(
            eq(workflowStepsTable.runId, runId),
            eq(workflowStepsTable.key, step.key),
            eq(workflowStepsTable.attempt, step.attempt),
          ),
        )
        .run();
    }

    // Atomically delete every pending wait row whose step key matches the stop rule.
    const waits = this.listOpenWaits(runId, client);
    for (const w of waits) {
      if (matched(w.key)) {
        client.delete(workflowWaitsTable).where(eq(workflowWaitsTable.id, w.id)).run();
      }
    }

    // Refresh run status if no longer waiting on anything.
    const runRow = this.getRun(runId, client);
    if (runRow !== undefined && runRow.finishedAt === null && runRow.pausedJson === null && runRow.manualPauseJson === null) {
      const remaining = this.countOpenWaits(runId, client);
      this.updateRunStatus(client, runId, remaining > 0 ? "waiting" : "running");
    }

    return stoppedKeys;
  }

  getLatestStep(runId: string, key: string, client?: DrizzleDb): StepAttemptState | undefined {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return undefined;
    const row = db
      .select()
      .from(workflowStepsTable)
      .where(and(eq(workflowStepsTable.runId, runId), eq(workflowStepsTable.key, key)))
      .orderBy(desc(workflowStepsTable.attempt))
      .limit(1)
      .get();
    return row === undefined ? undefined : decodeStepRow(row, this.artifacts);
  }

  listStepAttempts(runId: string, client?: DrizzleDb): StepAttemptState[] {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return [];
    return db
      .select()
      .from(workflowStepsTable)
      .where(eq(workflowStepsTable.runId, runId))
      .orderBy(asc(workflowStepsTable.startedSeq), asc(workflowStepsTable.attempt))
      .all()
      .map((row) => decodeStepRow(row, this.artifacts));
  }

  // --- Waits ------------------------------------------------------------------------------

  upsertWait(
    client: DrizzleDb,
    entry: {
      runId: string;
      key: string;
      attempt: number;
      wait: StepWaitSpec;
      groupId?: string;
      sourceKey?: string;
      createdAt: number;
    },
  ): void {
    const cols = waitColumnsFromSpec(entry.wait);
    const id = waitRowId(entry.runId, entry.key, entry.sourceKey);
    client
      .insert(workflowWaitsTable)
      .values({
        id,
        runId: entry.runId,
        key: entry.key,
        attempt: entry.attempt,
        groupId: entry.groupId ?? null,
        sourceKey: entry.sourceKey ?? null,
        kind: cols.kind,
        wakeAt: cols.wakeAt,
        eventType: cols.eventType,
        filterJson: cols.filterJson,
        sinceSeq: cols.sinceSeq,
        targetId: cols.targetId,
        specJson: encodeJson(entry.wait),
        createdAt: entry.createdAt,
      })
      .onConflictDoUpdate({
        target: workflowWaitsTable.id,
        set: {
          attempt: entry.attempt,
          groupId: entry.groupId ?? null,
          sourceKey: entry.sourceKey ?? null,
          kind: cols.kind,
          wakeAt: cols.wakeAt,
          eventType: cols.eventType,
          filterJson: cols.filterJson,
          sinceSeq: cols.sinceSeq,
          targetId: cols.targetId,
          specJson: encodeJson(entry.wait),
          createdAt: entry.createdAt,
        },
      })
      .run();
  }

  /** Insert a grouped set of `workflow_waits` rows sharing `groupId` (for `wait.any`). */
  upsertWaitGroup(
    client: DrizzleDb,
    entries: readonly {
      id: string;
      runId: string;
      key: string;
      attempt: number;
      groupId: string;
      sourceKey: string;
      kind: string;
      wakeAt: number | null;
      eventType: string | null;
      filterJson: string | null;
      sinceSeq: number | null;
      targetId: string | null;
      specJson: string;
      createdAt: number;
    }[],
  ): void {
    for (const row of entries) {
      client
        .insert(workflowWaitsTable)
        .values(row)
        .onConflictDoUpdate({
          target: workflowWaitsTable.id,
          set: {
            attempt: row.attempt,
            groupId: row.groupId,
            sourceKey: row.sourceKey,
            kind: row.kind,
            wakeAt: row.wakeAt,
            eventType: row.eventType,
            filterJson: row.filterJson,
            sinceSeq: row.sinceSeq,
            targetId: row.targetId,
            specJson: row.specJson,
            createdAt: row.createdAt,
          },
        })
        .run();
    }
  }

  deleteWait(client: DrizzleDb, runId: string, key: string): void {
    client
      .delete(workflowWaitsTable)
      .where(and(eq(workflowWaitsTable.runId, runId), eq(workflowWaitsTable.key, key)))
      .run();
  }

  deleteWaitGroup(client: DrizzleDb, runId: string, groupId: string): void {
    client
      .delete(workflowWaitsTable)
      .where(and(eq(workflowWaitsTable.runId, runId), eq(workflowWaitsTable.groupId, groupId)))
      .run();
  }

  deleteRunWaits(client: DrizzleDb, runId: string): void {
    client.delete(workflowWaitsTable).where(eq(workflowWaitsTable.runId, runId)).run();
  }

  countOpenWaits(runId: string, client?: DrizzleDb): number {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return 0;
    const row = db
      .select({ total: sql<number>`count(*)` })
      .from(workflowWaitsTable)
      .where(eq(workflowWaitsTable.runId, runId))
      .get();
    return row?.total ?? 0;
  }

  listOpenWaits(runId: string, client?: DrizzleDb): WorkflowWaitRow[] {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return [];
    return db
      .select()
      .from(workflowWaitsTable)
      .where(eq(workflowWaitsTable.runId, runId))
      .orderBy(asc(workflowWaitsTable.createdAt))
      .all();
  }

  listAllOpenWaits(client?: DrizzleDb): WorkflowWaitRow[] {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return [];
    return db.select().from(workflowWaitsTable).orderBy(asc(workflowWaitsTable.createdAt)).all();
  }

  // --- Registered Workflow Versions -------------------------------------------------------

  upsertVersion(
    client: DrizzleDb,
    data: z.infer<typeof WorkflowRegistered.schema>,
    meta: { recordId: RecordId; seq: Seq },
  ): void {
    const existingRows = client
      .select()
      .from(workflowVersionsTable)
      .where(eq(workflowVersionsTable.workflowId, data.workflow))
      .orderBy(asc(workflowVersionsTable.sortOrder))
      .all();

    const firstRecordId = existingRows[0]?.recordId ?? String(meta.recordId);
    const maxSort = existingRows.reduce((m, r) => Math.max(m, r.sortOrder), 0);
    const prevSame = existingRows.find((r) => r.version === data.version);
    const hasAccepted = existingRows.some((r) => r.candidate === 0);
    const isBuiltin = data.builtin !== undefined || existingRows.some((r) => r.builtinJson !== null);
    const isCandidate = data.candidate === true && (prevSame === undefined || prevSame.candidate !== 0);

    // Mark prior candidate rows as superseded for builtins.
    if (isBuiltin) {
      for (const row of existingRows) {
        if (row.version !== data.version && row.candidate !== 0) {
          client
            .update(workflowVersionsTable)
            .set({ candidate: 0, superseded: 1 })
            .where(and(eq(workflowVersionsTable.workflowId, data.workflow), eq(workflowVersionsTable.version, row.version)))
            .run();
        }
      }
    }

    const becomesLatest = !isCandidate || !hasAccepted;
    if (becomesLatest) {
      client
        .update(workflowVersionsTable)
        .set({ isLatest: 0 })
        .where(eq(workflowVersionsTable.workflowId, data.workflow))
        .run();
    }

    client
      .insert(workflowVersionsTable)
      .values({
        workflowId: data.workflow,
        version: data.version,
        revision: String(meta.recordId),
        recordId: firstRecordId,
        file: data.file,
        description: data.description,
        inputJson: data.input === undefined ? null : encodeJson(data.input),
        outputJson: data.output === undefined ? null : encodeJson(data.output),
        contract: data.contract,
        usesJson: encodeJson(data.uses),
        callsJson: encodeJson(data.calls),
        name: data.name ?? null,
        readsJson: encodeJson(data.reads ?? []),
        emitsJson: data.emits === undefined ? null : encodeJson(data.emits),
        onJson: data.on === undefined ? null : encodeJson(data.on),
        phasesJson: data.phases === undefined ? null : encodeJson(data.phases),
        builtinJson: data.builtin === undefined ? (existingRows[0]?.builtinJson ?? null) : encodeJson(data.builtin),
        broken: null,
        candidate: isCandidate ? 1 : 0,
        superseded: 0,
        isLatest: becomesLatest ? 1 : 0,
        registeredSeq: Number(meta.seq),
        sortOrder: maxSort + 1,
      })
      .onConflictDoUpdate({
        target: [workflowVersionsTable.workflowId, workflowVersionsTable.version],
        set: {
          revision: String(meta.recordId),
          file: data.file,
          description: data.description,
          inputJson: data.input === undefined ? null : encodeJson(data.input),
          outputJson: data.output === undefined ? null : encodeJson(data.output),
          contract: data.contract,
          usesJson: encodeJson(data.uses),
          callsJson: encodeJson(data.calls),
          name: data.name ?? null,
          readsJson: encodeJson(data.reads ?? []),
          emitsJson: data.emits === undefined ? null : encodeJson(data.emits),
          onJson: data.on === undefined ? null : encodeJson(data.on),
          phasesJson: data.phases === undefined ? null : encodeJson(data.phases),
          broken: null,
          candidate: isCandidate ? 1 : 0,
          superseded: 0,
          isLatest: becomesLatest ? 1 : 0,
          sortOrder: maxSort + 1,
        },
      })
      .run();
  }

  markVersionRechecked(client: DrizzleDb, data: z.infer<typeof WorkflowRechecked.schema>): void {
    const broken = data.ok ? null : data.errors.map((error) => `${error.code} ${error.message}`).join("; ");
    client
      .update(workflowVersionsTable)
      .set({
        broken,
        callsJson: encodeJson(data.calls),
      })
      .where(and(eq(workflowVersionsTable.workflowId, data.workflow), eq(workflowVersionsTable.version, data.version)))
      .run();
  }

  promoteBuiltinVersions(client: DrizzleDb, data: z.infer<typeof BuiltinPromoted.schema>): void {
    for (const { workflow, version } of data.versions) {
      const existingRows = client
        .select()
        .from(workflowVersionsTable)
        .where(eq(workflowVersionsTable.workflowId, workflow))
        .all();
      const maxSort = existingRows.reduce((m, r) => Math.max(m, r.sortOrder), 0);
      client
        .update(workflowVersionsTable)
        .set({ isLatest: 0 })
        .where(eq(workflowVersionsTable.workflowId, workflow))
        .run();
      client
        .update(workflowVersionsTable)
        .set({ candidate: 0, superseded: 0, isLatest: 1, sortOrder: maxSort + 1 })
        .where(and(eq(workflowVersionsTable.workflowId, workflow), eq(workflowVersionsTable.version, version)))
        .run();
    }
  }

  listRegisteredWorkflows(client?: DrizzleDb): RegisteredWorkflow[] {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return [];
    const rows = db
      .select()
      .from(workflowVersionsTable)
      .orderBy(asc(workflowVersionsTable.registeredSeq), asc(workflowVersionsTable.sortOrder))
      .all();

    const byId = new Map<WorkflowId, { record: RecordId; builtin?: Builtin; versions: RegisteredVersion[]; latest?: RegisteredVersion }>();
    for (const row of rows) {
      const id = row.workflowId as WorkflowId;
      const version = decodeVersionRow(row);
      const builtin = decodeJson<Builtin>(row.builtinJson);
      let entry = byId.get(id);
      if (entry === undefined) {
        entry = { record: row.recordId as RecordId, ...(builtin === undefined ? {} : { builtin }), versions: [] };
        byId.set(id, entry);
      }
      entry.versions.push(version);
      if (row.isLatest !== 0) entry.latest = version;
    }

    const result: RegisteredWorkflow[] = [];
    for (const [id, entry] of byId) {
      const latest = entry.latest ?? entry.versions.at(-1);
      if (latest === undefined) continue;
      result.push({
        id,
        record: entry.record,
        versions: entry.versions,
        latest,
        ...(entry.builtin === undefined ? {} : { builtin: entry.builtin }),
      });
    }
    return result;
  }

  declaredByVersion(version: WorkflowVersion, client?: DrizzleDb): Described | undefined {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return undefined;
    const row = db
      .select()
      .from(workflowVersionsTable)
      .where(eq(workflowVersionsTable.version, version))
      .limit(1)
      .get();
    if (row === undefined) return undefined;
    const registered = decodeVersionRow(row);
    const emits = registered.emits?.map(({ record: name, schema }) => ({ name, schema }));
    const first = registered.emits?.[0];
    const name =
      registered.name ??
      (first === undefined || !first.type.startsWith(SCRIPT_TYPES) || !first.type.endsWith(`.${first.record}`)
        ? undefined
        : first.type.slice(SCRIPT_TYPES.length, -(first.record.length + 1)));
    const described: Described = {
      ...(name === undefined ? {} : { name }),
      description: registered.description,
      ...(registered.input === undefined ? {} : { input: registered.input }),
      ...(registered.output === undefined ? {} : { output: registered.output }),
      ...(emits === undefined ? {} : { emits }),
      ...(registered.phases === undefined ? {} : { phases: registered.phases }),
      problems: [],
    };
    return contractOf(described) === registered.contract ? described : undefined;
  }

  // --- Installations ----------------------------------------------------------------------

  insertInstallation(
    client: DrizzleDb,
    data: z.infer<typeof SubscriptionInstalled.schema>,
    meta: { recordId: RecordId; seq: Seq },
  ): void {
    client
      .insert(workflowInstallationsTable)
      .values({
        id: data.installation,
        description: data.description,
        workflowId: data.workflow ?? null,
        version: data.version ?? null,
        recordId: String(meta.recordId),
        file: data.file,
        hash: data.hash,
        onJson: encodeJson(data.on),
        usesJson: encodeJson(data.uses),
        inputJson: data.input === undefined ? null : encodeJson(data.input),
        outputJson: data.output === undefined ? null : encodeJson(data.output),
        contract: data.contract,
        phasesJson: data.phases === undefined ? null : encodeJson(data.phases),
        installerJson: data.installer === undefined ? null : encodeJson(data.installer),
        box: data.box === true ? 1 : 0,
        builtinJson: data.builtin === undefined ? null : encodeJson(data.builtin),
        installedSeq: Number(meta.seq),
        removedSeq: null,
      })
      .onConflictDoNothing()
      .run();
  }

  markInstallationRemoved(client: DrizzleDb, installationId: string, removedSeq: Seq): void {
    client
      .update(workflowInstallationsTable)
      .set({ removedSeq: Number(removedSeq) })
      .where(and(eq(workflowInstallationsTable.id, installationId), isNull(workflowInstallationsTable.removedSeq)))
      .run();
  }

  listInstallations(client?: DrizzleDb): Installation[] {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return [];
    return db
      .select()
      .from(workflowInstallationsTable)
      .orderBy(asc(workflowInstallationsTable.installedSeq))
      .all()
      .map(decodeInstallationRow);
  }

  listStandingInstallations(client?: DrizzleDb): Installation[] {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return [];
    return db
      .select()
      .from(workflowInstallationsTable)
      .where(isNull(workflowInstallationsTable.removedSeq))
      .orderBy(asc(workflowInstallationsTable.installedSeq))
      .all()
      .map(decodeInstallationRow);
  }

  /**
   * Compact oversized inline args and step inputs written by older schemas: move them to
   * artifacts and keep only the reference in SQLite. Returns how many values were moved.
   */
  compactStoredPayloads(client?: DrizzleDb): number {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    const artifacts = this.artifacts;
    if (db === undefined || artifacts === undefined) return 0;
    let moved = 0;
    const runRows = db
      .select({ runId: workflowRunsTable.runId, argsJson: workflowRunsTable.argsJson })
      .from(workflowRunsTable)
      .where(
        and(
          isNull(workflowRunsTable.argsArtifact),
          sql`length(CAST(${workflowRunsTable.argsJson} AS BLOB)) > ${ARTIFACT_THRESHOLD}`,
        ),
      )
      .all();
    for (const row of runRows) {
      if (row.argsJson === "null" || Buffer.byteLength(row.argsJson, "utf8") <= ARTIFACT_THRESHOLD) continue;
      let value: unknown;
      try {
        value = JSON.parse(row.argsJson);
      } catch {
        continue;
      }
      const kept = keptJson(value, artifacts);
      if (!("artifact" in kept) || kept.artifact === undefined) continue;
      db.update(workflowRunsTable)
        .set({ argsJson: "null", argsArtifact: encodeJson(kept.artifact) })
        .where(eq(workflowRunsTable.runId, row.runId))
        .run();
      moved += 1;
    }
    const stepRows = db
      .select({
        runId: workflowStepsTable.runId,
        key: workflowStepsTable.key,
        attempt: workflowStepsTable.attempt,
        inputJson: workflowStepsTable.inputJson,
      })
      .from(workflowStepsTable)
      .where(
        and(
          isNull(workflowStepsTable.inputArtifact),
          sql`length(CAST(${workflowStepsTable.inputJson} AS BLOB)) > ${ARTIFACT_THRESHOLD}`,
        ),
      )
      .all();
    for (const row of stepRows) {
      if (row.inputJson === "null" || Buffer.byteLength(row.inputJson, "utf8") <= ARTIFACT_THRESHOLD) continue;
      let value: unknown;
      try {
        value = JSON.parse(row.inputJson);
      } catch {
        continue;
      }
      const kept = keptJson(value, artifacts);
      if (!("artifact" in kept) || kept.artifact === undefined) continue;
      db.update(workflowStepsTable)
        .set({ inputJson: "null", inputArtifact: encodeJson(kept.artifact) })
        .where(
          and(
            eq(workflowStepsTable.runId, row.runId),
            eq(workflowStepsTable.key, row.key),
            eq(workflowStepsTable.attempt, row.attempt),
          ),
        )
        .run();
      moved += 1;
    }
    return moved;
  }

  // --- Idempotent record sync (for records emitted via step.emit / tests) -----------------

  syncRecord(client: DrizzleDb, row: StoredRecord): void {
    const at = Number(row.at);
    switch (row.type) {
      case RunRequested.name: {
        const data = RunRequested.schema.parse(row.data);
        this.upsertRunRequested(client, data, { at, seq: row.seq, recordId: row.id });
        return;
      }
      case RunStarted.name: {
        const data = RunStarted.schema.parse(row.data);
        this.markRunStarted(client, data, { at, seq: row.seq, recordId: row.id });
        return;
      }
      case RunSuperseded.name: {
        const data = RunSuperseded.schema.parse(row.data);
        this.markRunSuperseded(client, data.run, data.by, {
          at,
          seq: row.seq,
          recordId: row.id,
          ...(data.reason === "continued-as-new" ? { continued: true } : {}),
        });
        return;
      }
      case RunFinished.name: {
        const data = RunFinished.schema.parse(row.data);
        this.markRunFinished(client, data.run, data.outcome, { at, seq: row.seq, recordId: row.id });
        return;
      }
      case RunPaused.name: {
        const data = RunPaused.schema.parse(row.data);
        const attempt = data.attempt ?? (data.key === undefined ? 0 : (this.getLatestStep(data.run, data.key, client)?.attempt ?? 0));
        this.setRunPaused(client, data.run, {
          reason: data.reason,
          ...(data.key === undefined ? {} : { key: data.key }),
          attempt,
          ...(data.choices === undefined ? {} : { choices: data.choices }),
          at,
          seq: row.seq,
          recordId: row.id,
        });
        return;
      }
      case RunPauseRequested.name: {
        const data = RunPauseRequested.schema.parse(row.data);
        this.setRunManualPause(client, data.run, {
          id: row.id,
          ...(data.kind === undefined ? {} : { kind: data.kind }),
          ...(data.deadline === undefined ? {} : { deadline: data.deadline }),
          seq: row.seq,
          at,
        });
        return;
      }
      case RunDeadlineExtended.name: {
        const data = RunDeadlineExtended.schema.parse(row.data);
        this.setRunDeadline(client, data.run, data.deadline);
        return;
      }
      case RunHoldRequested.name: {
        const data = RunHoldRequested.schema.parse(row.data);
        this.setRunHold(client, data.run, { id: row.id, tree: data.tree, seq: row.seq, at });
        return;
      }
      case RunContinued.name: {
        const data = RunContinued.schema.parse(row.data);
        this.applyRunContinued(client, data.run, data.pause);
        return;
      }
      case StepStarted.name: {
        const data = StepStarted.schema.parse(row.data);
        this.insertStepStarted(client, data, { at, seq: row.seq, recordId: row.id });
        return;
      }
      case StepSettled.name: {
        const data = StepSettled.schema.parse(row.data);
        this.settleStep(client, data, { at, seq: row.seq, recordId: row.id });
        return;
      }
      case StepReused.name: {
        const data = StepReused.schema.parse(row.data);
        this.insertStepReused(client, data, { at, seq: row.seq, recordId: row.id });
        return;
      }
      case StepResolved.name: {
        const data = StepResolved.schema.parse(row.data);
        this.resolveStep(client, data, { at, seq: row.seq, recordId: row.id });
        return;
      }
      case StepsStopped.name: {
        const data = StepsStopped.schema.parse(row.data);
        this.markStepsStopped(client, data.run, data.prefixes, data.except ?? [], data.reason, { at, seq: row.seq, recordId: row.id });
        return;
      }
      case PhaseEntered.name: {
        const data = PhaseEntered.schema.parse(row.data);
        this.ensureBranch(client, data.run, data.branch);
        client
          .update(workflowBranchesTable)
          .set({ phase: data.phase })
          .where(and(eq(workflowBranchesTable.runId, data.run), eq(workflowBranchesTable.branchId, data.branch)))
          .run();
        return;
      }
      case PhaseLeft.name: {
        const data = PhaseLeft.schema.parse(row.data);
        client
          .update(workflowBranchesTable)
          .set({ phase: null })
          .where(and(eq(workflowBranchesTable.runId, data.run), eq(workflowBranchesTable.branchId, data.branch)))
          .run();
        return;
      }
      case ScopeOpened.name: {
        const data = ScopeOpened.schema.parse(row.data);
        this.ensureBranch(client, data.run, data.scope);
        return;
      }
      case ScopeClosed.name: {
        const data = ScopeClosed.schema.parse(row.data);
        this.propagateScopeMutation(client, data.run, data.scope);
        return;
      }
      case WorkflowRegistered.name: {
        const data = WorkflowRegistered.schema.parse(row.data);
        this.upsertVersion(client, data, { recordId: row.id, seq: row.seq });
        return;
      }
      case WorkflowRechecked.name: {
        const data = WorkflowRechecked.schema.parse(row.data);
        this.markVersionRechecked(client, data);
        return;
      }
      case BuiltinPromoted.name: {
        const data = BuiltinPromoted.schema.parse(row.data);
        this.promoteBuiltinVersions(client, data);
        return;
      }
      case SubscriptionInstalled.name: {
        const data = SubscriptionInstalled.schema.parse(row.data);
        this.insertInstallation(client, data, { recordId: row.id, seq: row.seq });
        return;
      }
      case SubscriptionUninstalled.name: {
        const data = SubscriptionUninstalled.schema.parse(row.data);
        this.markInstallationRemoved(client, data.installation, row.seq);
        return;
      }
      case StepPhase.name:
      case ScopeSettled.name:
        return;
    }
  }

  /** Helper to query all runs that are non-terminal for status counts. */
  countRunsByStatus(client?: DrizzleDb): Record<string, number> {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return {};
    const rows = db
      .select({ status: workflowRunsTable.status, total: sql<number>`count(*)` })
      .from(workflowRunsTable)
      .groupBy(workflowRunsTable.status)
      .all();
    const out: Record<string, number> = {};
    for (const r of rows) out[r.status] = r.total;
    return out;
  }

  /** Find runs whose status is one of `statuses`. */
  listRunsByStatuses(statuses: readonly WorkflowRunStatusValue[], client?: DrizzleDb): WorkflowRunRow[] {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined || statuses.length === 0) return [];
    return db
      .select()
      .from(workflowRunsTable)
      .where(inArray(workflowRunsTable.status, [...statuses]))
      .orderBy(asc(workflowRunsTable.requestedSeq))
      .all();
  }

  /** Find all non-superseded active child runs of `parentRunId`. */
  listOpenChildren(parentRunId: string, client?: DrizzleDb): WorkflowRunRow[] {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return [];
    return db
      .select()
      .from(workflowRunsTable)
      .where(and(eq(workflowRunsTable.parentRunId, parentRunId), isNull(workflowRunsTable.finishedAt), ne(workflowRunsTable.status, "superseded")))
      .all();
  }
}
