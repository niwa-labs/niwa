/**
 * Native `WorkflowRunner`: journal-backed execution engine for workflow runs.
 *
 * Replaces the legacy `api.on(RunRequested)` subscription model with a direct service driven by
 * `RunStore` + `api.onCommit` + `api.call`:
 * - Single-layer step cache (`workflow.step.started` / `workflow.step.settled` / `workflow.step.reused`).
 * - Hybrid parking (`parkAfterMs`): waiting children stay warm for fast wakes, then exit cleanly.
 * - Zero-spawn host boot for waiting and paused runs; automatic crash recovery via `api.checkAction`.
 * - Unified parkable waits (`sleep`, `wait`, `ask`, `flow.<id>`, `session_turn`, `session_turns`).
 * - Live `Amend` (`workflow.revise` & edited/from `workflow.resume`) with `ImportedCache`,
 *   `session.handoff`, live adoption of open requests and child runs, and orphan cleanup on first park/finish.
 */

import { createHash } from "node:crypto";

import {
  CatchableError,
  DeniedError,
  NOW_ACTION,
  RANDOM_ACTION,
  StepCancelled,
  actionName,
  callerOf,
  effectPossibleAfter,
  grant,
  grantId,
  holds,
  jsonOf,
  keptOutcome,
  keyUnder,
  matches,
  narrow,
  owner,
  principalOf,
  recordId,
  recordTypeName,
  seq,
  specsOf,
  stableJson,
  storedOutcome,
  timestamp,
} from "@niwa-labs/core";
import type {
  Action,
  ArtifactStore,
  Caller,
  Effect,
  JsonSchema,
  JsonValue,
  OperationId,
  Principal,
  RecordId,
  RecordType,
  Recovery,
  StoredRecord,
  Verb,
} from "@niwa-labs/core";
import { gitWorktreeCreate, gitWorktreeGet, gitWorktreeRemove } from "@niwa-labs/git/records";
import type { PluginApi, ServiceContext } from "@niwa-labs/plugin";
import { QuestionName, RequestAnswered, RequestCancelledRecord, RequestExpiredRecord, requestAsk, requestCancel, requestCreate } from "@niwa-labs/requests/records";
import {
  SessionOperationCancelled,
  SessionOperationQueued,
  SessionOperationReady,
  SessionOperationUncertain,
  SessionStartReserved,
  SessionStarted,
  SessionTurnSettled,
  harnessGet,
  sessionAsk,
  sessionEnd,
  sessionHandoff,
  sessionStart,
  sessionTurnWait,
  sessionTurnWaitMany,
  SESSION_NOT_FOUND_CODE,
} from "@niwa-labs/sessions/records";
import type { OperationInspectResult, SessionEventObservedPayload } from "@niwa-labs/sessions/records";
import { scriptOn } from "@niwa-labs/script";
import { z } from "zod";

import {
  assertOwnBlock,
  buildAgentStartInput,
  buildAgentWorktreeInput,
  delegatedAgentSubstep,
  sessionAgentMetaOf,
  validateAgentInput,
} from "./agent.ts";
import type { AgentWorktree, SessionAgentMeta } from "./agent.ts";
import { valueOf } from "./ask.ts";
import {
  agentPhaseKey,
  agentPhaseOpId,
  agentRecoveryKey,
  classifySessionOperation,
  deriveWorkflowSessionOpId,
  inspectResultToStepOutcome,
  inspectSessionOperation,
  isLoweredAgentCompositeStep,
  isSessionOperationPortAvailable,
  prepareSessionOperation,
  rebuildPrepareInputForRecovery,
  sessionOperationDigest,
  stopRunSessionOperations,
  stopSessionOperation,
  stopSessionOperations,
} from "./session-operation.ts";
import type { ClassifiedSessionOperation, SessionOperationWaitSpec } from "./session-operation.ts";
import { AskCancelled, AskExpired, REQUEST_WAIT_NAME, SLEEP_NAME, WAIT_ANY_NAME, WAIT_NAME, ofVersions, pausesRun, visibleOf } from "./bridge.ts";
import type { ScopeOpenAnswer } from "./bridge.ts";
import { keepRunArgs, keepStepInput } from "./kept.ts";
import { WorkflowDb } from "./db.ts";
import type { DescribeResult, Described } from "./describe.ts";
import { contractOf } from "./describe.ts";
import type { ScriptRequest } from "./language.ts";
import { hashScriptClosure } from "./closure.ts";
import {
  PhaseEntered,
  PhaseLeft,
  RunContinued,
  RunFinished,
  RunId,
  RunLog,
  RunPaused,
  RunRequested,
  RunStarted,
  RunSuperseded,
  ScopeBranched,
  ScopeClosed,
  ScopeOpened,
  ScopeSettled,
  StepPhase,
  StepResolved,
  StepReused,
  StepSettled,
  StepStarted,
  StepsStopped,
} from "./records.ts";
import type { Issue, JsonSchemaValue, RunOutcome, StepOutcome, StepResource, StepWaitSpec, WaitAnySourceSpec, WorkflowId, WorkflowVersion } from "./records.ts";
import { ReplaySettleOrder } from "./replay-order.ts";
import { decide, fromMatchesKey } from "./revise.ts";
import type { CurrentCall, RecordedCall, RevisionReport } from "./revise.ts";
import { DEFAULT_PARK_AFTER_MS, hasLiveChild, parkRun, runScript, stopRunAndWait } from "./runner.ts";
import type { CallRequest, RunnerResult, ScriptBox } from "./runner.ts";
import { RunStore, stepInputHash, stopHolds } from "./run-store.ts";
import type { PauseState, RunRecordState, StepAttemptState } from "./run-store.ts";
import type { StoredVersion } from "./store.ts";

const RECORDS_READ = actionName("niwa.records.read");
const SCRIPT_QUESTION = QuestionName.parse("workflow.ask");
const StartedSessionOut = z.object({ session: z.string().min(1), ref: z.string().min(1) });

const ASK_ENDINGS: ReadonlyMap<string, string> = new Map([
  [AskCancelled.name, "the owner cancelled the question, and the script does not catch AskCancelled: a retry would get the same cancel, so revise the script or cancel the run"],
  [AskExpired.name, "nobody answered the question in time, and the script does not catch AskExpired: a retry would get the same end, so revise the script or cancel the run"],
]);

/** Refusal raised by workflow control actions and runner checks. */
export interface RunnerRefusalFactory {
  refusal(code: string, message: string): Error;
  usesRefused(refused: readonly string[], who?: string): Error;
}

/** What `WorkflowRunner` needs from the workflow plugin shell. */
export interface WorkflowRunnerDeps {
  readonly api: PluginApi;
  readonly db: WorkflowDb;
  readonly store: RunStore;
  readonly parkAfterMs?: number;
  readonly boxFor: (boxed: boolean | undefined) => ScriptBox | undefined;
  readonly requireRunBox?: (requested: RunRecordState["requested"]) => Promise<ScriptBox | undefined>;
  readonly checkRunPolicy?: (requested: RunRecordState["requested"], source: { file: string; text: string }) => Promise<string | undefined>;
  readonly describe: (file: string, box: ScriptBox | undefined, run?: string) => Promise<DescribeResult>;
  readonly emitTypesOf: (described: Described | undefined) => Map<string, RecordType<unknown>>;
  readonly recordType: (name: string) => RecordType<unknown> | undefined;
  readonly actionFor: (harness: string | undefined) => Action<any, any> | undefined;
  readonly actionNameOf: (harness: string | undefined) => string;
  readonly startChildFlow: (args: {
    workflowId: string;
    input: unknown;
    callerRun: RunId;
    stepKey: string;
    operationId: OperationId;
  }) => Promise<RunId>;
  readonly continueAsNewRun: (args: {
    oldRun: RunId;
    nextInput: unknown;
    label?: string;
  }) => Promise<RunId>;
  readonly cancelTree: (run: RunId) => Promise<void>;
  readonly watchDeadline: (run: string) => void;
  readonly inputIssues: (input: JsonSchemaValue | undefined, startsOnRecords: boolean, args: unknown) => Issue[];
  readonly outcomeOf: (output: Described["output"], returned: unknown) => RunOutcome;
  readonly storedVersion: (id: WorkflowId, version: WorkflowVersion) => StoredVersion | undefined;
  readonly errors: RunnerRefusalFactory;
}

interface WarmWaiter {
  readonly run: RunId;
  readonly key: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface RecordWaitEntry {
  readonly run: RunId;
  readonly key: string;
  readonly attempt: number;
  readonly type: string;
  readonly filter?: Record<string, unknown>;
  readonly since: number;
}

interface RequestWaitEntry {
  readonly run: RunId;
  readonly key: string;
  readonly attempt: number;
  readonly requestId: string;
}

interface ChildRunWaitEntry {
  readonly run: RunId;
  readonly key: string;
  readonly attempt: number;
  childRun: RunId;
}

interface TurnWaitEntry {
  readonly run: RunId;
  readonly key: string;
  readonly attempt: number;
  readonly session: string;
  readonly operation: string;
}

interface TurnsWaitEntry {
  readonly run: RunId;
  readonly key: string;
  readonly attempt: number;
  readonly handles: ReadonlyArray<{ session: string; ref: string; operation: string; turn?: number }>;
  readonly until: "first" | "all";
}

interface SessionOpWaitEntry {
  readonly run: RunId;
  readonly key: string;
  readonly attempt: number;
  readonly wait: SessionOperationWaitSpec;
}

interface WaitAnyGroupEntry {
  readonly run: RunId;
  readonly key: string;
  readonly attempt: number;
  readonly groupId: string;
  readonly sources: readonly WaitAnySourceSpec[];
  settled: boolean;
  readonly cleanups: Array<() => void>;
}

interface WaitAnyRecordListener {
  readonly group: WaitAnyGroupEntry;
  readonly index: number;
  readonly source: Extract<WaitAnySourceSpec, { kind: "event" | "message" }>;
}

interface WaitAnyRequestListener {
  readonly group: WaitAnyGroupEntry;
  readonly index: number;
  readonly source: Extract<WaitAnySourceSpec, { kind: "request" }>;
}

interface WaitAnyChildListener {
  readonly group: WaitAnyGroupEntry;
  readonly index: number;
  childRun: RunId;
  readonly source: Extract<WaitAnySourceSpec, { kind: "child" }>;
}

interface WaitAnyTurnListener {
  readonly group: WaitAnyGroupEntry;
  readonly index: number;
  readonly sessionRef: string;
  readonly operation: string;
  readonly source: Extract<WaitAnySourceSpec, { kind: "turn" }>;
}

interface AmendSession {
  readonly newRun: RunId;
  readonly oldRun: RunId;
  readonly from?: string;
  readonly imported: Map<string, StepAttemptState>;
  readonly adoptedSessions: Set<string>;
  readonly adoptedRequests: Set<string>;
  readonly adoptedChildren: Set<RunId>;
  readonly report: RevisionReport;
  readonly fresh: Set<string>;
  finalized: boolean;
  readonly ready: Promise<{ revision: RevisionReport; finished: boolean }>;
  resolveReady(answer: { revision: RevisionReport; finished: boolean }): void;
}

function digestOf(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function endOf(now: number, ms: number): number {
  return Math.round(now + ms);
}

function stepOpId(run: RunId, key: string, attempt: number): OperationId {
  return `${run}/${key}#${String(attempt)}` as OperationId;
}

function storedStepValue(outcome: StepOutcome, artifacts: ArtifactStore | undefined): unknown {
  if (outcome.status !== "completed") return undefined;
  if (outcome.artifact !== undefined) {
    const read = storedOutcome(outcome, artifacts);
    return read.status === "completed" ? read.value : undefined;
  }
  return outcome.value;
}

function outcomeToRecord(value: unknown, artifacts: ArtifactStore | undefined): StepOutcome {
  const kept = keptOutcome({ status: "completed", value }, artifacts);
  if (kept.status === "completed" && "artifact" in kept) {
    return { status: "completed", artifact: kept.artifact };
  }
  return { status: "completed", value };
}

function toRecordedCall(step: StepAttemptState, artifacts: ArtifactStore | undefined): RecordedCall {
  const finished = step.outcome?.status === "completed" || step.outcome?.status === "skipped";
  const value =
    step.outcome?.status === "skipped"
      ? null
      : step.outcome?.status === "completed"
        ? jsonOf(storedStepValue(step.outcome, artifacts) ?? null)
        : undefined;
  return {
    key: step.key,
    action: step.action,
    input: step.input,
    finished,
    ...(value === undefined ? {} : { outcome: value }),
    ...(step.recovery === undefined ? {} : { recovery: step.recovery }),
    run: "",
  };
}

function reconstructDenied(outcome: Extract<StepOutcome, { status: "denied" }>): DeniedError {
  return new DeniedError(
    outcome.reason,
    outcome.denied === undefined
      ? undefined
      : {
          grant: grantId(outcome.denied.grant),
          missing: outcome.denied.missing,
          ...(outcome.denied.record === undefined ? {} : { record: recordId(outcome.denied.record) }),
        },
  );
}

function makeNamedError(message: string, name: string | undefined): Error {
  const err = new Error(message);
  if (name !== undefined && name !== "") err.name = name;
  return err;
}

const READ_ONLY_TOOL_CATEGORIES = new Set(["read", "search", "web", "plan"]);
const SUBMIT_ANSWER_TOOL_RE = /(?:^|__|:|\/)submit[-_]answer$/i;
const PURE_CACHEABLE_OPS = new Set(["now", "random", "sleep", "wait", "ask", "emit"]);
const PURE_CACHEABLE_ACTIONS = new Set([
  NOW_ACTION,
  RANDOM_ACTION,
  SLEEP_NAME,
  WAIT_NAME,
  "workflow.wait.any",
  "workflow.scope.snapshot",
  "workflow.race",
  requestAsk.name,
]);
const PROC_MUTATING_ACTIONS = new Set(["proc.run", "proc.exec"]);
const SESSION_TURN_ACTIONS = new Set([
  "session.start",
  "session.ask",
  "session.turn",
  "session.turn-wait",
  "session.turn-wait-many",
  "session.ask-and-wait",
]);

function isReadOnlyTool(category: string | undefined, name: string | undefined): boolean {
  if (category !== undefined && READ_ONLY_TOOL_CATEGORIES.has(category)) return true;
  if ((category === "mcp" || category === undefined) && name !== undefined && SUBMIT_ANSWER_TOOL_RE.test(name)) return true;
  return false;
}

function isMutatingToolEvent(event: SessionEventObservedPayload["event"]): boolean {
  if (event.kind === "tool-call") {
    return !isReadOnlyTool(event.category, event.name);
  }
  if (event.kind === "tool-result") {
    // Missing or non-read-only category (other than submit-answer) is conservatively treated as mutating.
    return !isReadOnlyTool(event.category, event.name);
  }
  if (event.kind === "activity" && event.tool !== undefined) {
    // Opaque tool activity with missing or non-read-only category (other than submit-answer) is mutating.
    return !isReadOnlyTool(event.category, event.tool);
  }
  return false;
}

function isSessionTurnAction(action: string): boolean {
  return SESSION_TURN_ACTIONS.has(action) || action.startsWith("session.start.");
}

function isPureCacheableStep(op: ScriptRequest["op"], action: string): boolean {
  return PURE_CACHEABLE_OPS.has(op) || PURE_CACHEABLE_ACTIONS.has(action) || action.startsWith("wf.");
}

interface SessionMutationStats {
  sawEvents: boolean;
  sawMutatingTool: boolean;
}

const MAX_SESSION_STATS = 2000;

/**
 * Why a session was ended when the harness proved it never wrote it down: the same words the
 * recovery uses, so a reader of the journal sees one reason for one situation.
 */
const ZERO_TURN_END_REASON = "the session never ran a turn and its process was gone";

export class WorkflowRunner {
  private ctx: ServiceContext | undefined;
  private unsubCommit: (() => void) | undefined;
  private closed = false;

  /** Live `SessionEvent` mutation observations keyed by `sessionRef`. */
  private readonly sessionEvents = new Map<string, SessionMutationStats>();
  /** Per-turn `SessionEvent` mutation observations keyed by `${sessionRef}\0${turn}`. */
  private readonly sessionTurnEvents = new Map<string, SessionMutationStats>();

  /** Currently executing run promises (at most one `executeRun` active per `run`). */
  private readonly activeRuns = new Map<string, Promise<void>>();
  /** Runs that received a wake signal while `executeRun` was exiting/parking. */
  private readonly pendingWakes = new Set<RunId>();
  /** In-memory warm waiters keyed by `${run}\0${key}`. */
  private readonly warmWaiters = new Map<string, WarmWaiter>();
  /** In-memory manual-pause boundary waiters per run. */
  private readonly manualWaiters = new Map<string, Set<() => void>>();
  /** Active AbortControllers for non-wait steps in flight: run -> (key -> AbortController). */
  private readonly inFlightAborts = new Map<string, Map<string, AbortController>>();
  /** Scheduled timers for parkable waits & open scope deadlines: timerKey -> cancelFn. */
  private readonly timers = new Map<string, () => void>();
  /** Indexed record waits: recordType -> Map<slotKey, RecordWaitEntry>. */
  private readonly recordWaiters = new Map<string, Map<string, RecordWaitEntry>>();
  /** Indexed request waits: requestId -> Set<RequestWaitEntry>. */
  private readonly requestWaiters = new Map<string, Set<RequestWaitEntry>>();
  /** Indexed child-run waits: childRun -> Set<ChildRunWaitEntry>. */
  private readonly childRunWaiters = new Map<string, Set<ChildRunWaitEntry>>();
  /** Indexed single session-turn waits: `${sessionRef}\0${operation}` -> Set<TurnWaitEntry>. */
  private readonly turnWaiters = new Map<string, Set<TurnWaitEntry>>();
  /** Indexed group session-turn waits: `${sessionRef}\0${operation}` -> Set<TurnsWaitEntry>. */
  private readonly turnsWaiters = new Map<string, Set<TurnsWaitEntry>>();
  /** Indexed durable host session-operation waits: `op` -> Set<SessionOpWaitEntry>. */
  private readonly sessionOpWaiters = new Map<string, Set<SessionOpWaitEntry>>();
  /** In-flight settlement guard for session operations: `${run}\0${key}#${attempt}`. */
  private readonly settlingSessionOps = new Set<string>();
  /** Active multi-channel `wait.any` groups keyed by `${run}\0${key}`. */
  private readonly waitAnyGroups = new Map<string, WaitAnyGroupEntry>();
  /** Indexed `wait.any` event/message listeners keyed by record type name. */
  private readonly anyRecordWaiters = new Map<string, Set<WaitAnyRecordListener>>();
  /** Indexed `wait.any` request listeners keyed by requestId. */
  private readonly anyRequestWaiters = new Map<string, Set<WaitAnyRequestListener>>();
  /** Indexed `wait.any` child-run listeners keyed by childRun. */
  private readonly anyChildWaiters = new Map<string, Set<WaitAnyChildListener>>();
  /** Indexed `wait.any` session-turn listeners keyed by `${sessionRef}\0${operation}`. */
  private readonly anyTurnWaiters = new Map<string, Set<WaitAnyTurnListener>>();
  /** Active Amend sessions keyed by `newRun`. */
  private readonly amends = new Map<string, AmendSession>();
  private readonly revisions = new Map<string, RevisionReport>();
  /** Runs whose terminal cleanup has already been triggered. */
  private readonly cleanedUp = new Set<string>();
  /** Record ids already projected atomically to Drizzle inside our own transaction. */
  private readonly syncedRecordIds = new Set<string>();
  /** Highest journal sequence already dispatched by `handleCommit`, independent of external `store.catchUp()`. */
  private processedCommitSeq = 0;

  constructor(private readonly deps: WorkflowRunnerDeps) {}

  /** Mark a workflow record id as already projected atomically to Drizzle so `onCommit` skips re-syncing it. */
  markSynced(id: RecordId): void {
    this.syncedRecordIds.add(String(id));
  }

  /** Number of active in-memory wait listeners/groups pinned for `run` (for leak testing). */
  activeWaiterCountFor(run: string): number {
    let count = 0;
    for (const group of this.waitAnyGroups.values()) {
      if (group.run === run) count += 1;
    }
    for (const set of this.anyRecordWaiters.values()) {
      for (const l of set) if (l.group.run === run) count += 1;
    }
    for (const set of this.anyRequestWaiters.values()) {
      for (const l of set) if (l.group.run === run) count += 1;
    }
    for (const set of this.anyChildWaiters.values()) {
      for (const l of set) if (l.group.run === run) count += 1;
    }
    for (const set of this.anyTurnWaiters.values()) {
      for (const l of set) if (l.group.run === run) count += 1;
    }
    for (const set of this.sessionOpWaiters.values()) {
      for (const entry of set) if (entry.run === run) count += 1;
    }
    return count;
  }

  /** Observe live `SessionEvent`s from `SessionEventObserved` to classify agent turns as read-only vs mutating. */
  observeSessionEvent(payload: SessionEventObservedPayload): void {
    const mutating = isMutatingToolEvent(payload.event);
    const update = (map: Map<string, SessionMutationStats>, key: string): void => {
      let entry = map.get(key);
      if (entry === undefined) {
        if (map.size >= MAX_SESSION_STATS) {
          const oldest = map.keys().next().value;
          if (oldest !== undefined) map.delete(oldest);
        }
        entry = { sawEvents: false, sawMutatingTool: false };
        map.set(key, entry);
      }
      entry.sawEvents = true;
      if (mutating) entry.sawMutatingTool = true;
    };
    update(this.sessionEvents, payload.session);
    if (payload.turn !== undefined) {
      update(this.sessionTurnEvents, `${payload.session}\0${String(payload.turn)}`);
    }
  }

  private resetSessionObservation(sessionRef: string): void {
    this.sessionEvents.set(sessionRef, { sawEvents: false, sawMutatingTool: false });
  }

  /**
   * Determine whether a live settled step mutated external/workspace state (Decision §5).
   * Zero Git coupling: relies solely on action effect metadata, `proc.*`, child run mutation,
   * and live `SessionEvent` tool categories.
   */
  private isStepMutating(opts: {
    action: string;
    effect?: Effect;
    sessionRef?: string;
    turn?: number;
    childRun?: RunId;
    isAgent?: boolean;
    hasPrompt?: boolean;
  }): boolean {
    const { action, effect, sessionRef, turn, childRun, isAgent, hasPrompt } = opts;
    if (PROC_MUTATING_ACTIONS.has(action)) return true;
    if (PURE_CACHEABLE_ACTIONS.has(action) || action === String(RECORDS_READ) || action.startsWith("wf.")) {
      return false;
    }
    // Non-blocking turn dispatch and empty session open do not execute mutating tools themselves;
    // turn completion (`turn-wait`, `turn-wait-many`, `wait.any({ kind: "turn" })`) classifies mutation.
    if (action === "session.turn-send") return false;
    if ((action === "session.start" || action.startsWith("session.start.")) && hasPrompt === false) {
      return false;
    }
    if (action.startsWith("flow.")) {
      return childRun !== undefined && this.deps.db.isBranchMutated(childRun);
    }
    if (isAgent === true || isSessionTurnAction(action)) {
      const turnStats =
        sessionRef !== undefined && turn !== undefined
          ? this.sessionTurnEvents.get(`${sessionRef}\0${String(turn)}`)
          : undefined;
      const stats = turnStats ?? (sessionRef !== undefined ? this.sessionEvents.get(sessionRef) : undefined);
      if (stats !== undefined && stats.sawEvents) {
        return stats.sawMutatingTool;
      }
      // Harness didn't report events (or stub action): fall back to declared effect.
      return effect === "write" || effect === "irreversible";
    }
    return effect === "write" || effect === "irreversible";
  }

  private slotKey(run: string, key: string): string {
    return `${run}\0${key}`;
  }

  private turnIndexKey(sessionRef: string, operation: string): string {
    return `${sessionRef}\0${operation}`;
  }

  private journal() {
    const reader = this.deps.api.journal?.();
    if (reader === undefined) throw new Error("the journal is not open yet");
    return reader;
  }

  private clockNow(): number {
    return this.ctx?.now() ?? Date.now();
  }

  private scheduleAt(at: number, fn: () => void): () => void {
    if (this.ctx !== undefined) return this.ctx.schedule(at, fn);
    const timer = setTimeout(fn, Math.max(0, at - Date.now()));
    timer.unref?.();
    return () => clearTimeout(timer);
  }

  private armTimer(id: string, at: number, fn: () => void): void {
    this.clearTimer(id);
    const cancel = this.scheduleAt(at, () => {
      this.timers.delete(id);
      if (!this.closed) fn();
    });
    this.timers.set(id, cancel);
  }

  private clearTimer(id: string): void {
    const cancel = this.timers.get(id);
    if (cancel !== undefined) {
      this.timers.delete(id);
      cancel();
    }
  }

  private clearRunTimers(run: string): void {
    const prefix = `${run}\0`;
    for (const [id, cancel] of [...this.timers]) {
      if (id.startsWith(prefix)) {
        this.timers.delete(id);
        cancel();
      }
    }
  }

  /** Remove all timers and in-memory wait listeners (including `wait.any` groups) owned by `run`. */
  private clearRunWaiters(run: string): void {
    this.clearRunTimers(run);
    for (const group of [...this.waitAnyGroups.values()]) {
      if (group.run === run) {
        this.unregisterWaitAnyGroup(group.run, group.key);
      }
    }
    for (const [type, map] of [...this.recordWaiters]) {
      for (const [sKey, entry] of [...map]) {
        if (entry.run === run) map.delete(sKey);
      }
      if (map.size === 0) this.recordWaiters.delete(type);
    }
    for (const [reqId, set] of [...this.requestWaiters]) {
      for (const entry of [...set]) {
        if (entry.run === run) set.delete(entry);
      }
      if (set.size === 0) this.requestWaiters.delete(reqId);
    }
    for (const [child, set] of [...this.childRunWaiters]) {
      for (const entry of [...set]) {
        if (entry.run === run) set.delete(entry);
      }
      if (set.size === 0) this.childRunWaiters.delete(child);
    }
    for (const [tKey, set] of [...this.turnWaiters]) {
      for (const entry of [...set]) {
        if (entry.run === run) set.delete(entry);
      }
      if (set.size === 0) this.turnWaiters.delete(tKey);
    }
    for (const [tKey, set] of [...this.turnsWaiters]) {
      for (const entry of [...set]) {
        if (entry.run === run) set.delete(entry);
      }
      if (set.size === 0) this.turnsWaiters.delete(tKey);
    }
    for (const [op, set] of [...this.sessionOpWaiters]) {
      for (const entry of [...set]) {
        if (entry.run === run) set.delete(entry);
      }
      if (set.size === 0) this.sessionOpWaiters.delete(op);
    }
  }

  /**
   * Start the native runner service: fold journal, subscribe `onCommit`, re-arm waits & timers
   * WITHOUT spawning `child.ts` for waiting/paused runs, and recover only mid-step crashed runs.
   */
  start(serviceCtx: ServiceContext): () => Promise<void> {
    this.closed = false;
    this.ctx = serviceCtx;
    const reader = this.journal();
    this.deps.store.catchUp(reader);
    const bootHeadSeq = typeof reader.last === "function" ? Number(reader.last()) : Number(this.deps.store.lastSeq);
    this.processedCommitSeq = Math.max(Number(this.deps.store.lastSeq), bootHeadSeq);
    if (this.deps.db.open) this.deps.db.compactStoredPayloads();
    if (this.deps.db.open && this.deps.db.listRuns().length === 0) {
      const existing = reader.since(seq(0), undefined, 100_000);
      if (existing.length > 0) {
        this.deps.api.db.transaction((tx) => {
          for (const row of existing) this.deps.db.syncRecord(tx.client, row);
        });
      }
    }
    this.unsubCommit = this.deps.api.onCommit((records) => this.handleCommit(records));

    // Re-arm all non-finished runs on startup with 0 child spawns for waiting/paused runs.
    const toRecover: RunId[] = [];
    const toWake: RunId[] = [];
    const editedOnBoot: Array<{ run: RunId; reason: string }> = [];
    const toStopOps: Array<{ run: RunId; op: string; reason: string }> = [];
    const toRecoverPaused: Array<{
      readonly run: RunId;
      readonly key?: string | undefined;
      readonly attempt?: number | undefined;
      readonly reason: string;
    }> = [];

    for (const state of this.deps.store.all()) {
      if (state.finished !== undefined) {
        if (state.finished.outcome.status !== "superseded" && this.deps.store.isLineageTerminated(state.run)) {
          const reason =
            state.finished.outcome.status === "cancelled"
              ? `the run ${state.run} that started it was cancelled`
              : `the run ${state.run} finished`;
          for (const { step, wait } of this.deps.store.sessionOperationAttemptsOf(state.run)) {
            if (step.outcome?.status !== "completed") {
              toStopOps.push({ run: state.run, op: wait.op, reason });
            }
          }
        }
        continue;
      }
      // Also reconcile stopped steps on active runs whose session operations may not have stopped before crash.
      for (const { step, wait } of this.deps.store.sessionOperationAttemptsOf(state.run)) {
        if (step.cancelledByStop !== undefined && step.outcome?.status !== "completed") {
          toStopOps.push({ run: state.run, op: wait.op, reason: step.cancelledByStop.reason });
        }
      }
      this.deps.watchDeadline(state.run);
      if (state.paused !== undefined) {
        // A pause the runner could have recovered on its own, reached before a restart: the same
        // proof is read from the run's own records, so a cold replay recovers it exactly once.
        toRecoverPaused.push({ run: state.run, ...state.paused });
        continue;
      }

      // Detect script edits or corrupt stored copies on boot without spawning child.ts.
      const editProblem = this.checkScriptIntegrity(state);
      if (editProblem !== undefined) {
        editedOnBoot.push({ run: state.run, reason: editProblem });
        continue;
      }

      // Re-arm open scope deadlines.
      for (const [scope, opened] of state.openedScopes) {
        if (opened.deadline !== undefined && !state.closedScopes.has(scope)) {
          this.armScopeDeadline(state.run, scope, opened.deadline);
        }
      }

      // Re-arm all open parkable waits (or mark them settled if already satisfied while down).
      let settledAny = false;
      for (const [key, wait] of [...state.openWaits]) {
        const step = state.steps.get(key);
        if (step === undefined || step.outcome !== undefined || step.cancelledByStop !== undefined) continue;
        if (this.armOrSettleWaitOnBoot(state, step, wait)) settledAny = true;
      }

      const inFlight = this.deps.store.inFlightNonWaitSteps(state.run);
      if (inFlight.length > 0) {
        toRecover.push(state.run);
      } else if (state.manualPause !== undefined) {
        // Stay parked at manual/deadline pause — 0 spawns.
      } else if (state.openWaits.size === 0 || settledAny) {
        // Active run with no remaining open waits (or wait already satisfied while offline).
        toWake.push(state.run);
      }
      // Otherwise: waiting run with open waits armed — 0 child spawns!
    }

    if (toStopOps.length > 0 || editedOnBoot.length > 0 || toRecover.length > 0 || toWake.length > 0 || toRecoverPaused.length > 0) {
      queueMicrotask(() => {
        if (this.closed) return;
        for (const pause of toRecoverPaused) {
          void this.recoverZeroTurnAgentComposite(pause);
        }
        // A run's operations are stopped in one call each, so a slot a stopped operation hands back
        // is not taken by another operation of the same run that the same stop covers.
        const stopped = new Set<string>();
        const byRun = new Map<string, { ops: string[]; reason: string }>();
        for (const { run, op, reason } of toStopOps) {
          if (stopped.has(op)) continue;
          stopped.add(op);
          const group = byRun.get(run) ?? { ops: [], reason };
          group.ops.push(op);
          byRun.set(run, group);
        }
        for (const [run, group] of byRun) {
          void stopSessionOperations(this.deps.api, group.ops, group.reason, run);
        }
        for (const { run, reason } of editedOnBoot) {
          void this.emitPaused(run, reason, undefined, 0, ["cancel"]);
        }
        for (const run of toRecover) {
          void this.recoverCrashedRun(run);
        }
        for (const run of toWake) {
          this.wakeRun(run);
        }
      });
    }

    return async () => {
      this.closed = true;
      this.processedCommitSeq = 0;
      this.unsubCommit?.();
      this.unsubCommit = undefined;
      for (const cancel of this.timers.values()) cancel();
      this.timers.clear();
      // Abort in-flight step signals and stop/park all live child processes cleanly.
      for (const map of this.inFlightAborts.values()) {
        for (const controller of map.values()) controller.abort(new Error("host closing"));
      }
      this.inFlightAborts.clear();
      const runs = [...this.activeRuns.keys()];
      for (const run of runs) {
        if (!parkRun(run)) void stopRunAndWait(run);
      }
      // Release any warm/manual waiters so promises settle cleanly.
      for (const set of this.manualWaiters.values()) {
        for (const wake of set) wake();
      }
      this.manualWaiters.clear();
      await Promise.allSettled([...this.activeRuns.values()]);
      for (const run of runs) {
        await stopRunAndWait(run);
      }
      this.warmWaiters.clear();
      this.recordWaiters.clear();
      this.requestWaiters.clear();
      this.childRunWaiters.clear();
      this.turnWaiters.clear();
      this.turnsWaiters.clear();
      this.sessionOpWaiters.clear();
      this.settlingSessionOps.clear();
      for (const group of this.waitAnyGroups.values()) {
        for (const fn of group.cleanups) fn();
      }
      this.waitAnyGroups.clear();
      this.anyRecordWaiters.clear();
      this.anyRequestWaiters.clear();
      this.anyChildWaiters.clear();
      this.anyTurnWaiters.clear();
      this.pendingWakes.clear();
      this.ctx = undefined;
    };
  }

  private checkScriptIntegrity(state: RunRecordState): string | undefined {
    if (state.requested.workflow !== undefined && state.requested.version !== undefined) {
      const stored = this.deps.storedVersion(state.requested.workflow, state.requested.version);
      if (stored !== undefined && "problem" in stored) return stored.problem;
    }
    const onDisk = hashScriptClosure(state.requested.file)?.hash;
    if (state.requested.hash !== undefined && onDisk !== undefined && onDisk !== state.requested.hash) {
      return "the script was edited since the run began: the run needs a revision";
    }
    return undefined;
  }

  private armScopeDeadline(run: RunId, scope: string, deadline: number): void {
    const id = `${run}\0scope-deadline\0${scope}`;
    if (deadline <= this.clockNow()) {
      queueMicrotask(() => {
        if (!this.closed) this.wakeRun(run);
      });
      return;
    }
    this.armTimer(id, deadline, () => {
      const state = this.deps.store.get(run);
      if (state === undefined || state.finished !== undefined || state.closedScopes.has(scope)) return;
      this.wakeRun(run);
    });
  }

  /**
   * Re-arm one open wait on startup. Returns `true` if the wait is already satisfied and scheduled
   * for immediate settlement.
   */
  private armOrSettleWaitOnBoot(state: RunRecordState, step: StepAttemptState, wait: StepWaitSpec): boolean {
    const { run } = state;
    const { key, attempt } = step;
    switch (wait.kind) {
      case "timer": {
        if (wait.wakeAt <= this.clockNow()) {
          queueMicrotask(() => void this.settleWait(run, key, attempt, { status: "completed", value: null }));
          return true;
        }
        this.armTimer(this.slotKey(run, key), wait.wakeAt, () => {
          void this.settleWait(run, key, attempt, { status: "completed", value: null });
        });
        return false;
      }
      case "record": {
        const found = this.findMatchingRecord(wait.type, wait.filter, wait.since);
        if (found !== undefined) {
          queueMicrotask(() => void this.settleWait(run, key, attempt, { status: "completed", value: { data: found.data, at: found.seq } }));
          return true;
        }
        if (wait.wakeAt !== undefined && wait.wakeAt <= this.clockNow()) {
          queueMicrotask(() => void this.settleWait(run, key, attempt, { status: "completed", value: { timedOut: true } }));
          return true;
        }
        this.registerRecordWait({ run, key, attempt, type: wait.type, ...(wait.filter === undefined ? {} : { filter: wait.filter }), since: wait.since }, wait.wakeAt);
        return false;
      }
      case "request": {
        const req = this.deps.store.request(wait.requestId);
        if (req !== undefined && req.status !== "open") {
          queueMicrotask(() => void this.settleRequestWait(run, key, attempt, req.id));
          return true;
        }
        if (wait.wakeAt !== undefined && wait.wakeAt <= this.clockNow()) {
          queueMicrotask(() =>
            void this.settleWait(run, key, attempt, {
              status: "failed",
              error: "nobody answered the question in time",
              errorName: AskExpired.name,
              effectPossible: false,
            }),
          );
          return true;
        }
        this.registerRequestWait({ run, key, attempt, requestId: wait.requestId }, wait.wakeAt);
        return false;
      }
      case "child_run": {
        const target = this.deps.store.followSuperseded(wait.childRun);
        const child = this.deps.store.get(target);
        if (child?.finished !== undefined || child?.paused !== undefined) {
          queueMicrotask(() => void this.settleChildRunWait(run, key, attempt, target));
          return true;
        }
        this.registerChildRunWait({ run, key, attempt, childRun: target });
        return false;
      }
      case "session_turn": {
        const ref = this.deps.store.sessionByRefOrId(wait.session)?.ref ?? wait.session;
        const settled = this.deps.store.settledTurn(ref, wait.operation);
        if (settled !== undefined) {
          queueMicrotask(() => void this.settleWait(run, key, attempt, outcomeToRecord(settled, this.deps.api.artifacts)));
          return true;
        }
        if (wait.wakeAt !== undefined && wait.wakeAt <= this.clockNow()) {
          queueMicrotask(() => void this.settleWait(run, key, attempt, { status: "completed", value: { status: "timed-out" } }));
          return true;
        }
        this.registerTurnWait({ run, key, attempt, session: ref, operation: wait.operation }, wait.wakeAt);
        return false;
      }
      case "session_turns": {
        const handles = wait.handles.map((h) => ({
          ...h,
          ref: this.deps.store.sessionByRefOrId(h.session)?.ref ?? h.session,
        }));
        const ready = this.evaluateTurnsWait(handles, wait.until);
        if (ready !== undefined) {
          queueMicrotask(() => void this.settleWait(run, key, attempt, outcomeToRecord(ready, this.deps.api.artifacts)));
          return true;
        }
        if (wait.wakeAt !== undefined && wait.wakeAt <= this.clockNow()) {
          const timed = this.buildTurnsResult(handles, true);
          queueMicrotask(() => void this.settleWait(run, key, attempt, outcomeToRecord(timed, this.deps.api.artifacts)));
          return true;
        }
        this.registerTurnsWait({ run, key, attempt, handles, until: wait.until }, wait.wakeAt);
        return false;
      }
      case "session_operation": {
        this.registerSessionOpWait({ run, key, attempt, wait });
        queueMicrotask(() => void this.reconcileSessionOpOnBoot(run, key, attempt, wait));
        return false;
      }
      case "any": {
        const immediate = this.evaluateWaitAnyImmediate(wait.sources);
        if (immediate !== undefined) {
          queueMicrotask(
            () =>
              void this.settleWait(
                run,
                key,
                attempt,
                outcomeToRecord(immediate.result, this.deps.api.artifacts),
                undefined,
                immediate.mutated,
              ),
          );
          return true;
        }
        this.registerWaitAnyGroup({
          run,
          key,
          attempt,
          groupId: wait.groupId,
          sources: wait.sources,
          settled: false,
          cleanups: [],
        });
        return false;
      }
    }
  }

  /** Crash recovery for a run whose host died mid-execution of a non-wait step. */
  private async recoverCrashedRun(run: RunId): Promise<void> {
    if (this.closed) return;
    const state = this.deps.store.get(run);
    if (state === undefined || state.finished !== undefined || state.paused !== undefined) return;
    const inFlight = this.deps.store.inFlightNonWaitSteps(run);

    for (const step of inFlight) {
      if (this.closed) return;
      const recovery = step.recovery ?? this.deps.api.actionMeta(step.action)?.recovery ?? "do-not-repeat";
      if (recovery === "repeat" || recovery === "repeat-with-key") continue;

      const reason = `step "${step.key}" (${step.action}) was interrupted before its outcome was recorded`;
      await this.emitStepSettled(run, step.key, step.attempt, { status: "unknown", reason });
      await this.emitPaused(run, reason, step.key, step.attempt, ["retry", "skip", "cancel"]);
      return;
    }

    const updated = this.deps.store.get(run);
    if (updated === undefined || updated.finished !== undefined || updated.paused !== undefined || updated.manualPause !== undefined) return;
    this.wakeRun(run);
  }

  /** Synchronous `api.onCommit` listener: folds into `RunStore` and schedules async reactions. */
  private handleCommit(records: readonly StoredRecord[]): void {
    if (this.closed) return;
    const reactions: Array<() => void> = [];

    if (this.deps.db.open) {
      const wfRecords = records.filter((r) => r.type.startsWith("workflow.") && !this.syncedRecordIds.delete(String(r.id)));
      if (wfRecords.length > 0) {
        this.deps.api.db.transaction((tx) => {
          for (const row of wfRecords) this.deps.db.syncRecord(tx.client, row);
        });
      }
    }

    for (const row of records) {
      this.deps.store.absorb(row);
      const rowSeq = Number(row.seq);
      if (rowSeq <= this.processedCommitSeq) continue;
      this.processedCommitSeq = rowSeq;

      // 1. Check indexed record waiters (any record type).
      const byType = this.recordWaiters.get(row.type);
      if (byType !== undefined && byType.size > 0) {
        const knownType = this.deps.recordType(row.type);
        const versionOk = knownType === undefined || row.schema === knownType.version;
        if (versionOk) {
          for (const [sKey, entry] of [...byType]) {
            if (row.seq <= entry.since) continue;
            if (!holds(row.data, entry.filter)) continue;
            byType.delete(sKey);
            if (byType.size === 0) this.recordWaiters.delete(row.type);
            this.clearTimer(this.slotKey(entry.run, entry.key));
            reactions.push(() => {
              void this.settleWait(entry.run, entry.key, entry.attempt, {
                status: "completed",
                value: { data: row.data, at: row.seq },
              });
            });
          }
        }
      }

      // 1b. Check indexed `wait.any` event/message listeners.
      const anyByType = this.anyRecordWaiters.get(row.type);
      if (anyByType !== undefined && anyByType.size > 0) {
        const knownType = this.deps.recordType(row.type);
        const versionOk = knownType === undefined || row.schema === knownType.version;
        if (versionOk) {
          for (const listener of [...anyByType]) {
            if (listener.group.settled) continue;
            if (row.seq <= listener.source.since) continue;
            if (!holds(row.data, listener.source.filter)) continue;
            listener.group.settled = true;
            this.unregisterWaitAnyGroup(listener.group.run, listener.group.key);
            const winner = {
              kind: listener.source.kind,
              index: listener.index,
              ...(listener.source.tag === undefined ? {} : { tag: listener.source.tag }),
              seq: row.seq,
              data: row.data,
            };
            reactions.push(() => {
              void this.settleWait(
                listener.group.run,
                listener.group.key,
                listener.group.attempt,
                outcomeToRecord(winner, this.deps.api.artifacts),
              );
            });
          }
        }
      }

      // 2. React to workflow, request, and session lifecycle records.
      switch (row.type) {
        case RunRequested.name: {
          const data = RunRequested.schema.parse(row.data);
          reactions.push(() => {
            this.deps.watchDeadline(data.run);
            this.wakeRun(data.run);
          });
          break;
        }
        case RunContinued.name: {
          const data = RunContinued.schema.parse(row.data);
          reactions.push(() => {
            const state = this.deps.store.get(data.run);
            if (state === undefined || state.finished !== undefined || state.paused !== undefined) return;
            if (state.manualPause === undefined) {
              this.releaseManualWaiters(data.run);
              if (state.openWaits.size === 0 || state.started === undefined) {
                this.wakeRun(data.run);
              }
            }
          });
          break;
        }
        case StepResolved.name: {
          const data = StepResolved.schema.parse(row.data);
          if (data.choice !== "cancel") {
            reactions.push(() => this.wakeRun(data.run));
          }
          break;
        }
        case StepsStopped.name: {
          const data = StepsStopped.schema.parse(row.data);
          reactions.push(() => void this.applyStepsStopped(data.run, data.prefixes, data.except ?? [], data.reason));
          break;
        }
        case RunSuperseded.name: {
          const data = RunSuperseded.schema.parse(row.data);
          this.clearRunWaiters(data.run);
          this.retargetChildRunWaiters(data.run, data.by);
          break;
        }
        case RunFinished.name: {
          const data = RunFinished.schema.parse(row.data);
          this.clearRunWaiters(data.run);
          if (data.outcome.status === "superseded") {
            this.retargetChildRunWaiters(data.run, data.outcome.by);
          } else {
            const waiters = this.childRunWaiters.get(data.run);
            if (waiters !== undefined && waiters.size > 0) {
              this.childRunWaiters.delete(data.run);
              for (const entry of waiters) {
                reactions.push(() => void this.settleChildRunWait(entry.run, entry.key, entry.attempt, data.run));
              }
            }
            const anyChild = this.anyChildWaiters.get(data.run);
            if (anyChild !== undefined && anyChild.size > 0) {
              for (const listener of [...anyChild]) {
                if (listener.group.settled) continue;
                const built = this.buildWaitAnyChildResult(listener.source, listener.index, data.run);
                if (built === undefined) continue;
                listener.group.settled = true;
                this.unregisterWaitAnyGroup(listener.group.run, listener.group.key);
                reactions.push(() => {
                  void this.settleWait(
                    listener.group.run,
                    listener.group.key,
                    listener.group.attempt,
                    outcomeToRecord(built.result, this.deps.api.artifacts),
                    undefined,
                    built.mutated,
                  );
                });
              }
            }
            const reason =
              data.outcome.status === "cancelled"
                ? `the run ${data.run} that started it was cancelled`
                : `the run ${data.run} finished`;
            reactions.push(() => void this.closeRunResources(data.run, reason));
          }
          break;
        }
        case RunPaused.name: {
          const data = RunPaused.schema.parse(row.data);
          reactions.push(() => void this.recoverZeroTurnAgentComposite(data));
          const waiters = this.childRunWaiters.get(data.run);
          if (waiters !== undefined && waiters.size > 0) {
            this.childRunWaiters.delete(data.run);
            for (const entry of waiters) {
              reactions.push(() => void this.settleChildRunWait(entry.run, entry.key, entry.attempt, data.run));
            }
          }
          const anyChild = this.anyChildWaiters.get(data.run);
          if (anyChild !== undefined && anyChild.size > 0) {
            for (const listener of [...anyChild]) {
              if (listener.group.settled) continue;
              const built = this.buildWaitAnyChildResult(listener.source, listener.index, data.run);
              if (built === undefined) continue;
              listener.group.settled = true;
              this.unregisterWaitAnyGroup(listener.group.run, listener.group.key);
              reactions.push(() => {
                void this.settleWait(
                  listener.group.run,
                  listener.group.key,
                  listener.group.attempt,
                  outcomeToRecord(built.result, this.deps.api.artifacts),
                  undefined,
                  built.mutated,
                );
              });
            }
          }
          break;
        }
        case RequestAnswered.name:
        case RequestCancelledRecord.name:
        case RequestExpiredRecord.name: {
          const id = (row.data as { id?: unknown }).id;
          if (typeof id === "string") {
            const waiters = this.requestWaiters.get(id);
            if (waiters !== undefined && waiters.size > 0) {
              this.requestWaiters.delete(id);
              for (const entry of waiters) {
                this.clearTimer(this.slotKey(entry.run, entry.key));
                reactions.push(() => void this.settleRequestWait(entry.run, entry.key, entry.attempt, id));
              }
            }
            const anyReq = this.anyRequestWaiters.get(id);
            if (anyReq !== undefined && anyReq.size > 0) {
              for (const listener of [...anyReq]) {
                if (listener.group.settled) continue;
                const built = this.buildWaitAnyRequestResult(listener.source, listener.index);
                if (built === undefined) continue;
                listener.group.settled = true;
                this.unregisterWaitAnyGroup(listener.group.run, listener.group.key);
                reactions.push(() => {
                  void this.settleWait(
                    listener.group.run,
                    listener.group.key,
                    listener.group.attempt,
                    outcomeToRecord(built.result, this.deps.api.artifacts),
                  );
                });
              }
            }
          }
          break;
        }
        case SessionTurnSettled.name: {
          const raw = row.data as { session?: unknown; operation?: unknown } | null;
          const turnSession = typeof raw?.session === "string" ? raw.session : undefined;
          const turnOperation = typeof raw?.operation === "string" ? raw.operation : undefined;
          if (turnSession !== undefined && turnOperation !== undefined) {
            const result = this.deps.store.settledTurn(turnSession, turnOperation);
            if (result !== undefined) {
              const session = turnSession;
              const operation = turnOperation;
              const tKey = this.turnIndexKey(session, operation);
              const single = this.turnWaiters.get(tKey);
              if (single !== undefined && single.size > 0) {
                this.turnWaiters.delete(tKey);
                for (const entry of single) {
                  this.clearTimer(this.slotKey(entry.run, entry.key));
                  reactions.push(() => void this.settleWait(entry.run, entry.key, entry.attempt, outcomeToRecord(result, this.deps.api.artifacts)));
                }
              }
              const multi = this.turnsWaiters.get(tKey);
              if (multi !== undefined && multi.size > 0) {
                for (const entry of [...multi]) {
                  const evaluated = this.evaluateTurnsWait(entry.handles, entry.until);
                  if (evaluated !== undefined) {
                    this.unregisterTurnsWait(entry);
                    this.clearTimer(this.slotKey(entry.run, entry.key));
                    reactions.push(() => void this.settleWait(entry.run, entry.key, entry.attempt, outcomeToRecord(evaluated, this.deps.api.artifacts)));
                  }
                }
              }
              const anyTurn = this.anyTurnWaiters.get(tKey);
              if (anyTurn !== undefined && anyTurn.size > 0) {
                for (const listener of [...anyTurn]) {
                  if (listener.group.settled) continue;
                  const built = this.buildWaitAnyTurnResult(listener.source, listener.index);
                  if (built === undefined) continue;
                  listener.group.settled = true;
                  this.unregisterWaitAnyGroup(listener.group.run, listener.group.key);
                  reactions.push(() => {
                    void this.settleWait(
                      listener.group.run,
                      listener.group.key,
                      listener.group.attempt,
                      outcomeToRecord(built.result, this.deps.api.artifacts),
                      undefined,
                      built.mutated,
                    );
                  });
                }
              }
            }
          }
          break;
        }
        case SessionOperationReady.name: {
          const parsed = SessionOperationReady.schema.safeParse(row.data);
          if (parsed.success) {
            const { op, milestone, outcome } = parsed.data;
            const waiters = this.sessionOpWaiters.get(op);
            if (waiters !== undefined && waiters.size > 0) {
              const isTerminal = outcome === "error" || outcome === "cancelled" || outcome === "uncertain";
              for (const entry of [...waiters]) {
                if (entry.wait.until === milestone || isTerminal) {
                  this.unregisterSessionOpWait(entry);
                  this.clearTimer(this.slotKey(entry.run, entry.key));
                  reactions.push(() => void this.settleSessionOpWait(entry.run, entry.key, entry.attempt, entry.wait));
                }
              }
            }
          }
          break;
        }
        case SessionOperationCancelled.name:
        case SessionOperationUncertain.name: {
          const op = (row.data as { op?: unknown }).op;
          if (typeof op === "string") {
            const waiters = this.sessionOpWaiters.get(op);
            if (waiters !== undefined && waiters.size > 0) {
              for (const entry of [...waiters]) {
                this.unregisterSessionOpWait(entry);
                this.clearTimer(this.slotKey(entry.run, entry.key));
                reactions.push(() => void this.settleSessionOpWait(entry.run, entry.key, entry.attempt, entry.wait));
              }
            }
          }
          break;
        }
        case SessionStartReserved.name: {
          const parsed = SessionStartReserved.schema.safeParse(row.data);
          if (parsed.success && parsed.data.run !== undefined && parsed.data.mark !== undefined) {
            const run = parsed.data.run;
            const mark = parsed.data.mark;
            const runState = this.deps.store.get(run);
            const runEnded = runState?.finished !== undefined && runState.finished.outcome.status !== "superseded";
            const ownerStep = this.deps.store.stepForOperation(run, parsed.data.operation);
            const stopReason = ownerStep === undefined ? undefined : this.deps.store.stopReasonFor(run, ownerStep.key);
            const scopeClosed = ownerStep !== undefined && this.deps.store.isKeyClosedInScope(run, ownerStep.key);
            if (runEnded || stopReason !== undefined || scopeClosed) {
              const reason = stopReason ?? (scopeClosed ? "the workflow scope ended" : `the run ${run} finished`);
              reactions.push(() => {
                void this.deps.api
                  .call(actionName("access.grant.close"), {
                    principal: principalOf("session", mark),
                    reason,
                  })
                  .catch(() => undefined);
              });
            }
          }
          break;
        }
        case SessionStarted.name: {
          const parsed = SessionStarted.schema.safeParse(row.data);
          if (parsed.success && parsed.data.run !== undefined) {
            const run = parsed.data.run;
            const session = parsed.data.session;
            const runState = this.deps.store.get(run);
            const runEnded = runState?.finished !== undefined && runState.finished.outcome.status !== "superseded";
            const opPrefix = row.id.includes("/emit/") ? row.id.slice(0, row.id.lastIndexOf("/emit/")) : "";
            const ownerStep = opPrefix ? this.deps.store.stepForOperation(run, opPrefix) : undefined;
            const stopReason = ownerStep === undefined ? undefined : this.deps.store.stopReasonFor(run, ownerStep.key);
            const scopeClosed = ownerStep !== undefined && this.deps.store.isKeyClosedInScope(run, ownerStep.key);
            if (runEnded || stopReason !== undefined || scopeClosed) {
              const reason = stopReason ?? (scopeClosed ? "the workflow scope ended" : `the run ${run} finished`);
              reactions.push(() => {
                void this.deps.api
                  .call(sessionEnd, { session, reason, workflowCleanup: true })
                  .catch(() => undefined);
              });
            }
          }
          break;
        }
      }
    }

    if (reactions.length > 0) {
      queueMicrotask(() => {
        if (this.closed) return;
        for (const fn of reactions) fn();
      });
    }
  }

  private retargetChildRunWaiters(oldChild: RunId, newChild: RunId): void {
    const waiters = this.childRunWaiters.get(oldChild);
    if (waiters !== undefined && waiters.size > 0) {
      this.childRunWaiters.delete(oldChild);
      let targetSet = this.childRunWaiters.get(newChild);
      if (targetSet === undefined) {
        targetSet = new Set();
        this.childRunWaiters.set(newChild, targetSet);
      }
      for (const entry of waiters) {
        entry.childRun = newChild;
        targetSet.add(entry);
      }
    }
    const anyWaiters = this.anyChildWaiters.get(oldChild);
    if (anyWaiters !== undefined && anyWaiters.size > 0) {
      this.anyChildWaiters.delete(oldChild);
      let targetAny = this.anyChildWaiters.get(newChild);
      if (targetAny === undefined) {
        targetAny = new Set();
        this.anyChildWaiters.set(newChild, targetAny);
      }
      for (const listener of anyWaiters) {
        listener.childRun = newChild;
        targetAny.add(listener);
      }
    }
  }

  private registerRecordWait(entry: RecordWaitEntry, wakeAt: number | undefined): void {
    let byType = this.recordWaiters.get(entry.type);
    if (byType === undefined) {
      byType = new Map();
      this.recordWaiters.set(entry.type, byType);
    }
    const sKey = this.slotKey(entry.run, entry.key);
    byType.set(sKey, entry);
    if (wakeAt !== undefined) {
      this.armTimer(sKey, wakeAt, () => {
        byType?.delete(sKey);
        if (byType?.size === 0) this.recordWaiters.delete(entry.type);
        void this.settleWait(entry.run, entry.key, entry.attempt, { status: "completed", value: { timedOut: true } });
      });
    }
  }

  private registerRequestWait(entry: RequestWaitEntry, wakeAt?: number): void {
    let set = this.requestWaiters.get(entry.requestId);
    if (set === undefined) {
      set = new Set();
      this.requestWaiters.set(entry.requestId, set);
    }
    set.add(entry);
    if (wakeAt !== undefined) {
      this.armTimer(this.slotKey(entry.run, entry.key), wakeAt, () => {
        set?.delete(entry);
        if (set?.size === 0) this.requestWaiters.delete(entry.requestId);
        void this.settleWait(entry.run, entry.key, entry.attempt, {
          status: "failed",
          error: "nobody answered the question in time",
          errorName: AskExpired.name,
          effectPossible: false,
        });
      });
    }
  }

  private registerChildRunWait(entry: ChildRunWaitEntry): void {
    let set = this.childRunWaiters.get(entry.childRun);
    if (set === undefined) {
      set = new Set();
      this.childRunWaiters.set(entry.childRun, set);
    }
    set.add(entry);
  }

  private registerTurnWait(entry: TurnWaitEntry, wakeAt: number | undefined): void {
    const tKey = this.turnIndexKey(entry.session, entry.operation);
    let set = this.turnWaiters.get(tKey);
    if (set === undefined) {
      set = new Set();
      this.turnWaiters.set(tKey, set);
    }
    set.add(entry);
    if (wakeAt !== undefined) {
      this.armTimer(this.slotKey(entry.run, entry.key), wakeAt, () => {
        set?.delete(entry);
        if (set?.size === 0) this.turnWaiters.delete(tKey);
        void this.settleWait(entry.run, entry.key, entry.attempt, { status: "completed", value: { status: "timed-out" } });
      });
    }
  }

  private registerTurnsWait(entry: TurnsWaitEntry, wakeAt: number | undefined): void {
    for (const h of entry.handles) {
      const tKey = this.turnIndexKey(h.ref, h.operation);
      let set = this.turnsWaiters.get(tKey);
      if (set === undefined) {
        set = new Set();
        this.turnsWaiters.set(tKey, set);
      }
      set.add(entry);
    }
    if (wakeAt !== undefined) {
      this.armTimer(this.slotKey(entry.run, entry.key), wakeAt, () => {
        this.unregisterTurnsWait(entry);
        const result = this.buildTurnsResult(entry.handles, true);
        void this.settleWait(entry.run, entry.key, entry.attempt, outcomeToRecord(result, this.deps.api.artifacts));
      });
    }
  }

  private unregisterTurnsWait(entry: TurnsWaitEntry): void {
    for (const h of entry.handles) {
      const tKey = this.turnIndexKey(h.ref, h.operation);
      const set = this.turnsWaiters.get(tKey);
      if (set !== undefined) {
        set.delete(entry);
        if (set.size === 0) this.turnsWaiters.delete(tKey);
      }
    }
  }

  private registerSessionOpWait(entry: SessionOpWaitEntry): void {
    let set = this.sessionOpWaiters.get(entry.wait.op);
    if (set === undefined) {
      set = new Set();
      this.sessionOpWaiters.set(entry.wait.op, set);
    }
    set.add(entry);
    if (entry.wait.deadline !== undefined) {
      this.armTimer(this.slotKey(entry.run, entry.key), entry.wait.deadline, () => {
        this.unregisterSessionOpWait(entry);
        void this.expireSessionOpWait(entry.run, entry.key, entry.attempt, entry.wait);
      });
    }
  }

  private unregisterSessionOpWait(entry: SessionOpWaitEntry): void {
    const set = this.sessionOpWaiters.get(entry.wait.op);
    if (set !== undefined) {
      set.delete(entry);
      if (set.size === 0) this.sessionOpWaiters.delete(entry.wait.op);
    }
  }

  private async expireSessionOpWait(run: RunId, key: string, attempt: number, wait: SessionOperationWaitSpec): Promise<void> {
    if (this.closed) return;
    const state = this.deps.store.get(run);
    const step = state?.steps.get(key);
    if (state === undefined || state.finished !== undefined || step === undefined || step.attempt !== attempt || step.outcome !== undefined || step.cancelledByStop !== undefined) {
      return;
    }
    await stopSessionOperation(this.deps.api, wait.op, "workflow deadline exceeded", run);
    await this.settleWait(run, key, attempt, {
      status: "failed",
      error: `session operation "${wait.action}" exceeded its workflow deadline`,
      errorName: "DeadlineExceeded",
      effectPossible: true,
    });
  }

  /**
   * Startup recovery for an open `session_operation` wait (0 child spawns).
   * - If `sessions` has no record (`missing`, crash between `StepStarted` and `prepare`), repeats `prepare`.
   * - If already ready/terminal, settles immediately and wakes the run.
   * - If still pending/queued/cooling, keeps the run cold-parked until `SessionOperationReady`.
   */
  private async reconcileSessionOpOnBoot(
    run: RunId,
    key: string,
    attempt: number,
    wait: SessionOperationWaitSpec,
  ): Promise<void> {
    if (this.closed) return;
    const state = this.deps.store.get(run);
    if (state === undefined || state.finished !== undefined || state.paused !== undefined) return;
    const step = state.steps.get(key);
    if (step === undefined || step.attempt !== attempt || step.outcome !== undefined || step.cancelledByStop !== undefined) return;

    if (!isSessionOperationPortAvailable(this.deps.api)) return;

    if (wait.deadline !== undefined && wait.deadline <= this.clockNow()) {
      await this.expireSessionOpWait(run, key, attempt, wait);
      return;
    }

    // If a composite step already persisted its ask phase result before crashing in cleanup, finish cleanup directly.
    if (isLoweredAgentCompositeStep(step)) {
      const askSub = state.steps.get(agentPhaseKey(key, attempt, "ask"));
      if (askSub?.outcome?.status === "completed") {
        await this.settleSessionOpWait(run, key, attempt, wait);
        return;
      }
    }

    let inspected: OperationInspectResult;
    try {
      inspected = await inspectSessionOperation(this.deps.api, wait.op, wait.until);
    } catch {
      return;
    }

    if (this.closed) return;

    if (inspected.status === "missing") {
      let rebuilt: ReturnType<typeof rebuildPrepareInputForRecovery>;
      try {
        rebuilt = rebuildPrepareInputForRecovery(state, step, wait, this.deps.api.artifacts);
      } catch (error) {
        await this.settleWait(run, key, attempt, {
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
          errorName: error instanceof Error ? error.name : undefined,
          effectPossible: false,
        });
        return;
      }
      if (rebuilt === undefined) {
        await this.settleWait(run, key, attempt, {
          status: "unknown",
          reason: `unable to reconstruct input for session operation "${wait.op}" after restart`,
        });
        return;
      }
      const digest = sessionOperationDigest(wait.action, rebuilt.input);
      if (digest !== wait.digest) {
        await this.settleWait(run, key, attempt, {
          status: "failed",
          error: `rebuilt input for session operation "${wait.op}" does not match its recorded digest`,
          errorName: "SessionOperationDigestMismatch",
          effectPossible: false,
        });
        return;
      }
      try {
        const prepared = await prepareSessionOperation(this.deps.api, {
          op: wait.op,
          action: wait.action,
          input: rebuilt.input,
          digest,
          until: wait.until,
          ...(wait.deadline === undefined ? {} : { deadline: wait.deadline }),
          run,
          step: key,
          ...(rebuilt.grantAction === undefined ? {} : { grantAction: rebuilt.grantAction }),
          ...(rebuilt.grantTarget === undefined ? {} : { grantTarget: rebuilt.grantTarget }),
          ...(state.requested.label ?? state.requested.workflow ? { originLabel: state.requested.label ?? state.requested.workflow } : {}),
        });
        if (prepared.ready) {
          await this.settleSessionOpWait(run, key, attempt, wait);
          return;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const denied = error instanceof DeniedError;
        await this.settleWait(
          run,
          key,
          attempt,
          denied
            ? { status: "denied", reason: error.reason }
            : { status: "failed", error: message, errorName: error instanceof Error ? error.name : undefined, effectPossible: false },
        );
        return;
      }
      // Re-check once after re-prepare in case it completed synchronously or raced with commit.
      const again = await inspectSessionOperation(this.deps.api, wait.op, wait.until).catch(() => undefined);
      if (again !== undefined && again.status !== "pending" && again.status !== "missing") {
        await this.settleSessionOpWait(run, key, attempt, wait);
      }
      return;
    }

    if (inspected.status !== "pending") {
      await this.settleSessionOpWait(run, key, attempt, wait);
    }
  }

  /** Settle a `session_operation` wait once `sessions` reports milestone completion or terminal failure. */
  private async settleSessionOpWait(
    run: RunId,
    key: string,
    attempt: number,
    wait: SessionOperationWaitSpec,
  ): Promise<void> {
    if (this.closed) return;
    const guardKey = `${run}\0${key}#${String(attempt)}`;
    if (this.settlingSessionOps.has(guardKey)) return;
    this.settlingSessionOps.add(guardKey);
    try {
      const state = this.deps.store.get(run);
      if (state === undefined || state.finished !== undefined) return;
      const step = state.steps.get(key);
      if (step === undefined || step.attempt !== attempt || step.outcome !== undefined || step.cancelledByStop !== undefined) {
        return;
      }

      // If lowered composite already checkpointed its ask answer before a crash, jump straight to cleanup finalization.
      if (isLoweredAgentCompositeStep(step)) {
        const askSub = state.steps.get(agentPhaseKey(key, attempt, "ask"));
        if (askSub?.outcome?.status === "completed") {
          const cachedVal = storedStepValue(askSub.outcome, this.deps.api.artifacts);
          await this.finalizeAgentCompositeAfterAsk(run, state, step, wait, {
            status: "ready",
            op: wait.op,
            milestone: "answer",
            resultRef: "cached",
            digest: wait.digest,
            result: cachedVal,
          });
          return;
        }
      }

      const inspected = await inspectSessionOperation(this.deps.api, wait.op, wait.until, true);
      if (this.closed) return;

      if (inspected.status === "pending") {
        // Earlier milestone or re-queued after reconciliation: re-arm listener.
        this.registerSessionOpWait({ run, key, attempt, wait });
        return;
      }

      if (inspected.status === "missing") {
        const cancelled = this.deps.store.cancelledOperation(wait.op);
        if (cancelled !== undefined) {
          await this.settleWait(run, key, attempt, { status: "cancelled", reason: cancelled.reason });
          return;
        }
        const uncertain = this.deps.store.uncertainOperation(wait.op);
        if (uncertain !== undefined) {
          await this.settleWait(run, key, attempt, { status: "unknown", reason: uncertain.reason });
          return;
        }
        this.registerSessionOpWait({ run, key, attempt, wait });
        return;
      }

      if (isLoweredAgentCompositeStep(step)) {
        await this.finalizeAgentCompositeAfterAsk(run, state, step, wait, inspected);
        return;
      }

      const converted = inspectResultToStepOutcome(inspected, step.action, this.deps.api.artifacts);
      if (converted === undefined) {
        this.registerSessionOpWait({ run, key, attempt, wait });
        return;
      }

      const rawSession =
        step.input !== null && typeof step.input === "object" && "session" in step.input
          ? (step.input as { session?: unknown }).session
          : undefined;
      const targetRef =
        converted.resource?.kind === "session"
          ? converted.resource.ref
          : typeof rawSession === "string"
            ? (this.deps.store.sessionByRefOrId(rawSession)?.ref ?? rawSession)
            : typeof rawSession === "object" && rawSession !== null && "harness" in rawSession && "native" in rawSession
              ? `${String((rawSession as { harness: unknown }).harness)} ${String((rawSession as { native: unknown }).native)}`
              : (this.deps.store.sessionByOperation(step.operationId, true)?.ref ??
                (step.wait?.kind === "session_operation"
                  ? this.deps.store.sessionByOperation(step.wait.op, true)?.ref
                  : undefined));
      const mutated =
        converted.outcome.status === "completed"
          ? this.isStepMutating({
              action: step.action,
              ...(step.effect === undefined ? {} : { effect: step.effect }),
              ...(targetRef === undefined ? {} : { sessionRef: targetRef }),
              hasPrompt: true,
            })
          : undefined;

      await this.settleWait(run, key, attempt, converted.outcome, converted.resource, mutated);
    } finally {
      this.settlingSessionOps.delete(guardKey);
    }
  }

  /**
   * Finish phases 3b–5 of a lowered `session.start.<harness>` composite after its parkable `session.ask`
   * operation completes, fails, or cancels: checkpoint answer -> `session.end` -> optional worktree inspect/remove.
   */
  private async finalizeAgentCompositeAfterAsk(
    run: RunId,
    state: RunRecordState,
    step: StepAttemptState,
    wait: SessionOperationWaitSpec,
    inspected: Exclude<OperationInspectResult, { status: "pending" | "missing" }>,
  ): Promise<void> {
    const { key, attempt } = step;
    const principal = principalOf("run", run);
    const rootOp = step.operationId as OperationId;

    const startSub = state.steps.get(agentPhaseKey(key, attempt, "start"));
    const startVal =
      startSub?.outcome?.status === "completed"
        ? (storedStepValue(startSub.outcome, this.deps.api.artifacts) as { session?: string; ref?: string } | undefined)
        : undefined;
    // The answer of the ask, which also names the session when the ask itself started it.
    const askKey = agentPhaseKey(key, attempt, "ask");
    const askSub = state.steps.get(askKey);
    const askResultObj =
      askSub?.outcome?.status === "completed"
        ? (storedStepValue(askSub.outcome, this.deps.api.artifacts) as { value?: unknown; session?: unknown; ref?: unknown } | undefined)
        : inspected.status === "ready"
          ? (inspected.result as { value?: unknown; session?: unknown; ref?: unknown } | undefined)
          : undefined;
    // The session the operation was bound to: the composite that started it under its own ask keeps
    // no resource on its step, so a failure or a cancel is answered by ending the session it names.
    const inspectedRef =
      "session" in inspected && typeof inspected.session === "string" ? inspected.session : undefined;
    const inspectedSession =
      inspectedRef === undefined ? undefined : this.deps.store.sessionByRefOrId(inspectedRef)?.id;
    const sessionId =
      startVal?.session ??
      (step.resource?.kind === "session" ? step.resource.id : undefined) ??
      (typeof askResultObj?.session === "string" ? askResultObj.session : undefined) ??
      inspectedSession;
    const sessionRef =
      startVal?.ref ??
      (step.resource?.kind === "session" ? step.resource.ref : undefined) ??
      (typeof askResultObj?.ref === "string" ? askResultObj.ref : undefined) ??
      inspectedRef;

    const wtSub = state.steps.get(agentPhaseKey(key, attempt, "worktree"));
    const worktree =
      wtSub?.outcome?.status === "completed"
        ? (storedStepValue(wtSub.outcome, this.deps.api.artifacts) as { id: string; path: string; branch: string } | undefined)
        : undefined;

    if (inspected.status !== "ready") {
      // Close session only if run is still active (otherwise closeRunResources closes it with exact run reason).
      const currentRun = this.deps.store.get(run);
      const currentStep = currentRun?.steps.get(key);
      if (
        sessionId !== undefined &&
        currentRun !== undefined &&
        currentRun.finished === undefined &&
        currentStep?.cancelledByStop === undefined
      ) {
        const endReason =
          inspected.status === "cancelled"
            ? inspected.reason
            : inspected.status === "uncertain"
              ? "workflow question uncertain"
              : inspected.status === "failed" && inspected.code === SESSION_NOT_FOUND_CODE
                ? ZERO_TURN_END_REASON
                : "workflow question failed";
        await this.deps.api
          .call(delegatedAgentSubstep(sessionEnd, principal), { session: sessionId, reason: endReason }, { operationId: agentPhaseOpId(rootOp, "end") })
          .catch(() => undefined);
      }
      const converted = inspectResultToStepOutcome(inspected, step.action, this.deps.api.artifacts);
      if (converted !== undefined) {
        await this.settleWait(run, key, attempt, converted.outcome, step.resource);
      }
      return;
    }

    // Durable checkpoint of the ask answer before running cleanup phases.
    if (askSub?.outcome === undefined) {
      const askOp = agentPhaseOpId(rootOp, "ask");
      if (askSub === undefined) {
        await this.emitStepStarted({
          run,
          key: askKey,
          attempt: 1,
          action: sessionAsk.name,
          input: jsonOf({ session: sessionId ?? null }),
          inputHash: stepInputHash(sessionAsk.name, jsonOf({ session: sessionId ?? null })),
          operationId: askOp,
          effect: "write",
          recovery: "repeat-with-key",
          ...(step.phase === undefined ? {} : { phase: step.phase }),
          ...(step.branch === undefined ? {} : { branch: step.branch }),
        });
      }
      await this.emitStepSettled(run, askKey, 1, outcomeToRecord(askResultObj ?? { value: null }, this.deps.api.artifacts));
    }

    const answerValue =
      askResultObj !== null && typeof askResultObj === "object" && "value" in askResultObj
        ? askResultObj.value
        : inspected.result;

    // Phase 4: close the single-turn session cleanly.
    const endKey = agentPhaseKey(key, attempt, "end");
    const endSub = this.deps.store.get(run)?.steps.get(endKey);
    if (sessionId !== undefined && endSub?.outcome?.status !== "completed") {
      const endOp = agentPhaseOpId(rootOp, "end");
      if (endSub === undefined) {
        await this.emitStepStarted({
          run,
          key: endKey,
          attempt: 1,
          action: sessionEnd.name,
          input: jsonOf({ session: sessionId, reason: "workflow question finished" }),
          inputHash: stepInputHash(sessionEnd.name, jsonOf({ session: sessionId, reason: "workflow question finished" })),
          operationId: endOp,
          effect: "write",
          recovery: "repeat",
          ...(step.phase === undefined ? {} : { phase: step.phase }),
          ...(step.branch === undefined ? {} : { branch: step.branch }),
        });
      }
      await this.deps.api
        .call(
          delegatedAgentSubstep(sessionEnd, principal),
          { session: sessionId, reason: "workflow question finished" },
          { operationId: endOp },
        )
        .catch(() => ({ ended: false }));
      await this.emitStepSettled(run, endKey, 1, { status: "completed", value: { ended: true } });
    }

    // Phase 5: optional worktree inspect & cleanup/retain.
    let finalResult: unknown = answerValue;
    if (worktree !== undefined) {
      const wtGetKey = agentPhaseKey(key, attempt, "wt-get");
      const wtGetSub = this.deps.store.get(run)?.steps.get(wtGetKey);
      let changed: boolean;
      if (wtGetSub?.outcome?.status === "completed") {
        const stored = storedStepValue(wtGetSub.outcome, this.deps.api.artifacts) as { dirty?: boolean; aheadOfBase?: number } | undefined;
        changed = Boolean(stored?.dirty) || (stored?.aheadOfBase ?? 0) > 0;
      } else {
        const wtGetOp = agentPhaseOpId(rootOp, "wt-get");
        if (wtGetSub === undefined) {
          await this.emitStepStarted({
            run,
            key: wtGetKey,
            attempt: 1,
            action: gitWorktreeGet.name,
            input: jsonOf({ id: worktree.id }),
            inputHash: stepInputHash(gitWorktreeGet.name, jsonOf({ id: worktree.id })),
            operationId: wtGetOp,
            effect: "read",
            recovery: "repeat",
            ...(step.phase === undefined ? {} : { phase: step.phase }),
            ...(step.branch === undefined ? {} : { branch: step.branch }),
          });
        }
        try {
          const now = await this.deps.api.call(
            delegatedAgentSubstep(gitWorktreeGet, principal),
            { id: worktree.id },
            { operationId: wtGetOp },
          );
          await this.emitStepSettled(run, wtGetKey, 1, outcomeToRecord(now, this.deps.api.artifacts));
          changed = now.dirty || now.aheadOfBase > 0;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await this.settleWait(run, key, attempt, {
            status: "failed",
            error: message,
            errorName: error instanceof Error ? error.name : undefined,
            effectPossible: true,
          }, step.resource);
          return;
        }
      }

      if (!changed) {
        const wtRmKey = agentPhaseKey(key, attempt, "wt-rm");
        const wtRmSub = this.deps.store.get(run)?.steps.get(wtRmKey);
        if (wtRmSub?.outcome?.status !== "completed") {
          const wtRmOp = agentPhaseOpId(rootOp, "wt-rm");
          if (wtRmSub === undefined) {
            await this.emitStepStarted({
              run,
              key: wtRmKey,
              attempt: 1,
              action: gitWorktreeRemove.name,
              input: jsonOf({ id: worktree.id }),
              inputHash: stepInputHash(gitWorktreeRemove.name, jsonOf({ id: worktree.id })),
              operationId: wtRmOp,
              effect: "write",
              recovery: "repeat",
              ...(step.phase === undefined ? {} : { phase: step.phase }),
              ...(step.branch === undefined ? {} : { branch: step.branch }),
            });
          }
          try {
            const removed = await this.deps.api.call(
              delegatedAgentSubstep(gitWorktreeRemove, principal),
              { id: worktree.id },
              { operationId: wtRmOp },
            );
            await this.emitStepSettled(run, wtRmKey, 1, outcomeToRecord(removed, this.deps.api.artifacts));
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            await this.settleWait(run, key, attempt, {
              status: "failed",
              error: message,
              errorName: error instanceof Error ? error.name : undefined,
              effectPossible: true,
            }, step.resource);
            return;
          }
        }
        finalResult = answerValue;
      } else {
        const kept: AgentWorktree = { ...worktree, changed };
        finalResult = { ...(answerValue as object), worktree: kept };
      }
    }

    const mutated = this.isStepMutating({
      action: step.action,
      effect: "write",
      ...(sessionRef === undefined ? {} : { sessionRef }),
      isAgent: true,
      hasPrompt: true,
    });
    await this.settleWait(run, key, attempt, outcomeToRecord(finalResult, this.deps.api.artifacts), step.resource, mutated);
  }

  private buildTurnsResult(
    handles: ReadonlyArray<{ session: string; ref: string; operation: string; turn?: number }>,
    timedOut: boolean,
  ): z.output<typeof sessionTurnWaitMany.output> {
    const done: z.output<typeof sessionTurnWaitMany.output>["done"] = [];
    const pending: z.output<typeof sessionTurnWaitMany.output>["pending"] = [];
    handles.forEach((h, index) => {
      const handle = { session: h.session, operation: h.operation, ...(h.turn === undefined ? {} : { turn: h.turn }) };
      const settled = this.deps.store.settledTurn(h.ref, h.operation);
      if (settled === undefined) pending.push({ index, handle });
      else done.push({ index, handle, result: settled });
    });
    return { done, pending, timedOut };
  }

  private evaluateTurnsWait(
    handles: ReadonlyArray<{ session: string; ref: string; operation: string; turn?: number }>,
    until: "first" | "all",
  ): z.output<typeof sessionTurnWaitMany.output> | undefined {
    const built = this.buildTurnsResult(handles, false);
    if (until === "first" ? built.done.length > 0 : built.pending.length === 0) return built;
    return undefined;
  }

  private findMatchingRecord(type: string, filter: Record<string, unknown> | undefined, since: number): StoredRecord | undefined {
    const knownType = this.deps.recordType(type);
    for (const candidate of this.journal().query({ types: [recordTypeName(type)], ...(filter === undefined ? {} : { filter }), from: seq(since) })) {
      if (knownType !== undefined && candidate.schema !== knownType.version) continue;
      return candidate;
    }
    return undefined;
  }

  private messageRecordTypes(direction: "received" | "sent" | "any" | undefined): readonly string[] {
    if (direction === "received") return ["message.received"];
    if (direction === "sent") return ["message.sent"];
    return ["message.received", "message.sent"];
  }

  private findMatchingMessage(
    direction: "received" | "sent" | "any" | undefined,
    filter: Record<string, unknown> | undefined,
    since: number,
  ): StoredRecord | undefined {
    const types = this.messageRecordTypes(direction);
    for (const candidate of this.journal().query({
      types: types.map((t) => recordTypeName(t)),
      ...(filter === undefined ? {} : { filter }),
      from: seq(since),
    })) {
      const knownType = this.deps.recordType(candidate.type);
      if (knownType !== undefined && candidate.schema !== knownType.version) continue;
      return candidate;
    }
    return undefined;
  }

  private buildWaitAnyRequestResult(
    source: Extract<WaitAnySourceSpec, { kind: "request" }>,
    index: number,
  ): { result: { kind: "request"; index: number; tag?: string; data: unknown }; mutated?: boolean } | undefined {
    const req = this.deps.store.request(source.requestId);
    if (req === undefined || req.status === "open") return undefined;
    return {
      result: {
        kind: "request",
        index,
        ...(source.tag === undefined ? {} : { tag: source.tag }),
        data: {
          id: req.id,
          status: req.status,
          ...(req.answer === undefined ? {} : { answer: req.answer }),
        },
      },
    };
  }

  private buildWaitAnyChildResult(
    source: Extract<WaitAnySourceSpec, { kind: "child" }>,
    index: number,
    targetRun?: RunId,
  ): { result: { kind: "child"; index: number; tag?: string; data: unknown }; mutated?: boolean } | undefined {
    const target = this.deps.store.followSuperseded(targetRun ?? source.childRun);
    const child = this.deps.store.get(target);
    if (child === undefined) return undefined;
    if (child.finished !== undefined) {
      if (child.finished.outcome.status === "superseded") return undefined;
      const mutated = this.deps.db.isBranchMutated(target);
      return {
        result: {
          kind: "child",
          index,
          ...(source.tag === undefined ? {} : { tag: source.tag }),
          data: { run: target, outcome: child.finished.outcome },
        },
        mutated,
      };
    }
    if (child.paused !== undefined) {
      return {
        result: {
          kind: "child",
          index,
          ...(source.tag === undefined ? {} : { tag: source.tag }),
          data: { run: target, status: "paused", reason: child.paused.reason },
        },
      };
    }
    return undefined;
  }

  private buildWaitAnyTurnResult(
    source: Extract<WaitAnySourceSpec, { kind: "turn" }>,
    index: number,
  ): { result: { kind: "turn"; index: number; tag?: string; data: unknown }; mutated?: boolean } | undefined {
    const ref = this.deps.store.sessionByRefOrId(source.session)?.ref ?? source.session;
    const settled = this.deps.store.settledTurn(ref, source.operation);
    if (settled === undefined) return undefined;
    const mutated = this.isStepMutating({
      action: sessionTurnWait.name,
      effect: "write",
      sessionRef: ref,
      ...(source.turn === undefined ? {} : { turn: source.turn }),
    });
    return {
      result: {
        kind: "turn",
        index,
        ...(source.tag === undefined ? {} : { tag: source.tag }),
        data: settled,
      },
      mutated,
    };
  }

  private evaluateWaitAnyImmediate(
    sources: readonly WaitAnySourceSpec[],
  ): { result: { kind: WaitAnySourceSpec["kind"]; index: number; tag?: string; seq?: number; data: unknown }; mutated?: boolean } | undefined {
    // 1. Prefer the earliest missed/already-present journal record (event or message) by seq.
    let earliestRecord: {
      seq: number;
      result: { kind: "event" | "message"; index: number; tag?: string; seq: number; data: unknown };
    } | undefined;
    for (let i = 0; i < sources.length; i += 1) {
      const source = sources[i];
      if (source === undefined) continue;
      if (source.kind === "event") {
        const found = this.findMatchingRecord(source.type, source.filter, source.since);
        if (found !== undefined && (earliestRecord === undefined || found.seq < earliestRecord.seq)) {
          earliestRecord = {
            seq: found.seq,
            result: {
              kind: "event",
              index: i,
              ...(source.tag === undefined ? {} : { tag: source.tag }),
              seq: found.seq,
              data: found.data,
            },
          };
        }
      } else if (source.kind === "message") {
        const found = this.findMatchingMessage(source.direction, source.filter, source.since);
        if (found !== undefined && (earliestRecord === undefined || found.seq < earliestRecord.seq)) {
          earliestRecord = {
            seq: found.seq,
            result: {
              kind: "message",
              index: i,
              ...(source.tag === undefined ? {} : { tag: source.tag }),
              seq: found.seq,
              data: found.data,
            },
          };
        }
      }
    }
    if (earliestRecord !== undefined) return { result: earliestRecord.result };

    // 2. Check request, child, and turn sources already settled.
    for (let i = 0; i < sources.length; i += 1) {
      const source = sources[i];
      if (source === undefined) continue;
      if (source.kind === "request") {
        const built = this.buildWaitAnyRequestResult(source, i);
        if (built !== undefined) return built;
      } else if (source.kind === "child") {
        const built = this.buildWaitAnyChildResult(source, i);
        if (built !== undefined) return built;
      } else if (source.kind === "turn") {
        const built = this.buildWaitAnyTurnResult(source, i);
        if (built !== undefined) return built;
      }
    }

    // 3. Check timer sources already due (earliest wakeAt first).
    const now = this.clockNow();
    let earliestTimer: { wakeAt: number; index: number; tag?: string } | undefined;
    for (let i = 0; i < sources.length; i += 1) {
      const source = sources[i];
      if (source?.kind === "timer" && source.wakeAt <= now) {
        if (earliestTimer === undefined || source.wakeAt < earliestTimer.wakeAt) {
          earliestTimer = { wakeAt: source.wakeAt, index: i, ...(source.tag === undefined ? {} : { tag: source.tag }) };
        }
      }
    }
    if (earliestTimer !== undefined) {
      return {
        result: {
          kind: "timer",
          index: earliestTimer.index,
          ...(earliestTimer.tag === undefined ? {} : { tag: earliestTimer.tag }),
          data: { wakeAt: earliestTimer.wakeAt },
        },
      };
    }

    return undefined;
  }

  private registerWaitAnyGroup(group: WaitAnyGroupEntry): void {
    const sKey = this.slotKey(group.run, group.key);
    this.unregisterWaitAnyGroup(group.run, group.key);
    this.waitAnyGroups.set(sKey, group);

    for (let i = 0; i < group.sources.length; i += 1) {
      const source = group.sources[i];
      if (source === undefined) continue;
      switch (source.kind) {
        case "timer": {
          const timerId = `${group.run}\0any\0${group.key}\0${String(i)}`;
          this.armTimer(timerId, source.wakeAt, () => {
            this.settleWaitAnyWinner(group, {
              kind: "timer",
              index: i,
              ...(source.tag === undefined ? {} : { tag: source.tag }),
              data: { wakeAt: source.wakeAt },
            });
          });
          group.cleanups.push(() => this.clearTimer(timerId));
          break;
        }
        case "event": {
          const listener: WaitAnyRecordListener = { group, index: i, source };
          let set = this.anyRecordWaiters.get(source.type);
          if (set === undefined) {
            set = new Set();
            this.anyRecordWaiters.set(source.type, set);
          }
          set.add(listener);
          group.cleanups.push(() => {
            const cur = this.anyRecordWaiters.get(source.type);
            if (cur !== undefined) {
              cur.delete(listener);
              if (cur.size === 0) this.anyRecordWaiters.delete(source.type);
            }
          });
          break;
        }
        case "message": {
          const listener: WaitAnyRecordListener = { group, index: i, source };
          const types = this.messageRecordTypes(source.direction);
          for (const type of types) {
            let set = this.anyRecordWaiters.get(type);
            if (set === undefined) {
              set = new Set();
              this.anyRecordWaiters.set(type, set);
            }
            set.add(listener);
          }
          group.cleanups.push(() => {
            for (const type of types) {
              const cur = this.anyRecordWaiters.get(type);
              if (cur !== undefined) {
                cur.delete(listener);
                if (cur.size === 0) this.anyRecordWaiters.delete(type);
              }
            }
          });
          break;
        }
        case "request": {
          const listener: WaitAnyRequestListener = { group, index: i, source };
          let set = this.anyRequestWaiters.get(source.requestId);
          if (set === undefined) {
            set = new Set();
            this.anyRequestWaiters.set(source.requestId, set);
          }
          set.add(listener);
          group.cleanups.push(() => {
            const cur = this.anyRequestWaiters.get(source.requestId);
            if (cur !== undefined) {
              cur.delete(listener);
              if (cur.size === 0) this.anyRequestWaiters.delete(source.requestId);
            }
          });
          break;
        }
        case "child": {
          const target = this.deps.store.followSuperseded(source.childRun);
          const listener: WaitAnyChildListener = { group, index: i, childRun: target, source };
          let set = this.anyChildWaiters.get(target);
          if (set === undefined) {
            set = new Set();
            this.anyChildWaiters.set(target, set);
          }
          set.add(listener);
          group.cleanups.push(() => {
            const cur = this.anyChildWaiters.get(listener.childRun);
            if (cur !== undefined) {
              cur.delete(listener);
              if (cur.size === 0) this.anyChildWaiters.delete(listener.childRun);
            }
          });
          break;
        }
        case "turn": {
          const ref = this.deps.store.sessionByRefOrId(source.session)?.ref ?? source.session;
          const tKey = this.turnIndexKey(ref, source.operation);
          const listener: WaitAnyTurnListener = { group, index: i, sessionRef: ref, operation: source.operation, source };
          let set = this.anyTurnWaiters.get(tKey);
          if (set === undefined) {
            set = new Set();
            this.anyTurnWaiters.set(tKey, set);
          }
          set.add(listener);
          group.cleanups.push(() => {
            const cur = this.anyTurnWaiters.get(tKey);
            if (cur !== undefined) {
              cur.delete(listener);
              if (cur.size === 0) this.anyTurnWaiters.delete(tKey);
            }
          });
          break;
        }
      }
    }
  }

  private unregisterWaitAnyGroup(run: string, key: string): void {
    const sKey = this.slotKey(run, key);
    const group = this.waitAnyGroups.get(sKey);
    if (group === undefined) return;
    this.waitAnyGroups.delete(sKey);
    group.settled = true;
    for (const cleanup of group.cleanups) cleanup();
    group.cleanups.length = 0;
  }

  private settleWaitAnyWinner(
    group: WaitAnyGroupEntry,
    result: { kind: WaitAnySourceSpec["kind"]; index: number; tag?: string; seq?: number; data: unknown },
    mutated?: boolean,
  ): void {
    if (group.settled) return;
    group.settled = true;
    this.unregisterWaitAnyGroup(group.run, group.key);
    void this.settleWait(
      group.run,
      group.key,
      group.attempt,
      outcomeToRecord(result, this.deps.api.artifacts),
      undefined,
      mutated,
    );
  }

  private async settleRequestWait(run: RunId, key: string, attempt: number, requestId: string): Promise<void> {
    const req = this.deps.store.request(requestId);
    if (req === undefined || req.status === "open") return;
    const state = this.deps.store.get(run);
    const step = state?.steps.get(key);
    if (step === undefined || step.attempt !== attempt || step.outcome !== undefined) return;
    if (req.status === "answered" && req.answer !== undefined) {
      if (step.action === REQUEST_WAIT_NAME) {
        await this.settleWait(run, key, attempt, outcomeToRecord({ id: req.id, answer: req.answer }, this.deps.api.artifacts));
        return;
      }
      const question = (step.input as { input?: unknown } | null)?.input;
      const value = question !== undefined && typeof question === "object" && question !== null
        ? valueOf(question as Parameters<typeof valueOf>[0], req.answer)
        : req.answer;
      await this.settleWait(run, key, attempt, outcomeToRecord(value, this.deps.api.artifacts));
      return;
    }
    if (req.status === "cancelled") {
      await this.settleWait(run, key, attempt, {
        status: "cancelled",
        reason: "the question was cancelled",
      });
      return;
    }
    await this.settleWait(run, key, attempt, {
      status: "failed",
      error: "nobody answered the question in time",
      errorName: AskExpired.name,
      effectPossible: false,
    });
  }

  private async settleChildRunWait(run: RunId, key: string, attempt: number, childRun: RunId): Promise<void> {
    const target = this.deps.store.followSuperseded(childRun);
    const child = this.deps.store.get(target);
    if (child === undefined) return;
    const state = this.deps.store.get(run);
    const step = state?.steps.get(key);
    if (step === undefined || step.attempt !== attempt || step.outcome !== undefined) return;

    if (child.finished !== undefined) {
      const outcome = child.finished.outcome;
      const childMutated = this.deps.db.isBranchMutated(target);
      if (outcome.status === "done") {
        await this.settleWait(run, key, attempt, outcomeToRecord(outcome.result, this.deps.api.artifacts), { kind: "child_run", id: target }, childMutated);
        return;
      }
      if (outcome.status === "failed") {
        await this.settleWait(
          run,
          key,
          attempt,
          { status: "failed", error: `the run ${target} failed: ${outcome.error.message}`, errorName: "RunRefusal", effectPossible: true },
          { kind: "child_run", id: target },
          childMutated,
        );
        return;
      }
      if (outcome.status === "cancelled") {
        await this.settleWait(
          run,
          key,
          attempt,
          { status: "failed", error: `the run ${target} was cancelled`, errorName: "RunRefusal", effectPossible: true },
          { kind: "child_run", id: target },
          childMutated,
        );
        return;
      }
      return;
    }

    if (child.paused !== undefined) {
      await this.settleWait(
        run,
        key,
        attempt,
        {
          status: "failed",
          error: `the run ${target} paused: ${child.paused.reason}. Answer it with workflow.resume`,
          errorName: "RunRefusal",
          effectPossible: true,
        },
        { kind: "child_run", id: target },
      );
    }
  }

  /**
   * Durably settle a parkable wait step and deliver the answer either directly to a warm `child.ts`
   * (0 respawns!) or by waking a cold-parked run (unless manually paused).
   */
  private async settleWait(
    run: RunId,
    key: string,
    attempt: number,
    outcome: StepOutcome,
    resource?: StepResource,
    mutated?: boolean,
  ): Promise<void> {
    if (this.closed) return;
    const state = this.deps.store.get(run);
    if (state === undefined || state.finished !== undefined) return;
    const step = state.steps.get(key);
    if (step === undefined || step.attempt !== attempt || step.outcome !== undefined || step.cancelledByStop !== undefined) return;

    let stepMutated = mutated;
    if (stepMutated === undefined && step.wait !== undefined) {
      if (step.wait.kind === "session_turn") {
        stepMutated = this.isStepMutating({
          action: step.action,
          effect: "write",
          sessionRef: step.wait.session,
          ...(step.wait.turn === undefined ? {} : { turn: step.wait.turn }),
        });
      } else if (step.wait.kind === "session_turns") {
        stepMutated = step.wait.handles.some((h) => {
          const ref = this.deps.store.sessionByRefOrId(h.session)?.ref ?? h.session;
          return this.isStepMutating({
            action: step.action,
            effect: "write",
            sessionRef: ref,
            ...(h.turn === undefined ? {} : { turn: h.turn }),
          });
        });
      }
    }

    await this.emitStepSettled(run, key, attempt, outcome, resource, undefined, stepMutated);

    const refreshed = this.deps.store.get(run);
    if (refreshed === undefined || refreshed.finished !== undefined) return;

    // If manually paused / deadline paused, keep the recorded answer durably and park warm child without advancing!
    if (refreshed.manualPause !== undefined) {
      const sKey = this.slotKey(run, key);
      const warm = this.warmWaiters.get(sKey);
      this.warmWaiters.delete(sKey);
      parkRun(run);
      warm?.resolve(null);
      return;
    }

    const warm = this.warmWaiters.get(this.slotKey(run, key));
    if (warm !== undefined) {
      this.warmWaiters.delete(this.slotKey(run, key));
      this.deliverOutcomeToWaiter(warm, outcome, step.action);
      return;
    }

    // Cold-parked run: wake it to replay from the newly settled step.
    this.wakeRun(run);
  }

  private deliverOutcomeToWaiter(waiter: WarmWaiter, outcome: StepOutcome, action?: string): void {
    switch (outcome.status) {
      case "completed":
        waiter.resolve(storedStepValue(outcome, this.deps.api.artifacts));
        return;
      case "skipped":
        waiter.resolve(null);
        return;
      case "cancelled":
        if (action === requestAsk.name || action === REQUEST_WAIT_NAME) {
          waiter.reject(new AskCancelled(outcome.reason));
          return;
        }
        waiter.reject(new StepCancelled(waiter.key, outcome.reason));
        return;
      case "denied": {
        const err = reconstructDenied(outcome);
        pausesRun(err);
        waiter.reject(err);
        return;
      }
      case "failed": {
        if (outcome.errorName === AskCancelled.name) {
          waiter.reject(new AskCancelled(outcome.error));
          return;
        }
        if (outcome.errorName === AskExpired.name) {
          waiter.reject(new AskExpired(outcome.error));
          return;
        }
        const err = makeNamedError(outcome.error, outcome.errorName);
        pausesRun(err);
        waiter.reject(err);
        return;
      }
      case "unknown": {
        const err = new Error(outcome.reason ?? "step outcome unknown");
        pausesRun(err);
        waiter.reject(err);
        return;
      }
    }
  }

  /** Register an Amend session BEFORE `RunRequested` is emitted for `newRun`. */
  registerAmend(newRun: RunId, oldRun: RunId, from: string | undefined): Promise<{ revision: RevisionReport; finished: boolean }> {
    const oldState = this.deps.store.get(oldRun);
    const imported = new Map<string, StepAttemptState>();
    if (oldState !== undefined) {
      for (const [key, step] of oldState.steps) {
        imported.set(key, step);
      }
    }
    let resolveReady: (answer: { revision: RevisionReport; finished: boolean }) => void = () => undefined;
    const ready = new Promise<{ revision: RevisionReport; finished: boolean }>((resolve) => {
      resolveReady = resolve;
    });
    const session: AmendSession = {
      newRun,
      oldRun,
      ...(from === undefined ? {} : { from }),
      imported,
      adoptedSessions: new Set(),
      adoptedRequests: new Set(),
      adoptedChildren: new Set(),
      report: { reused: [], rerun: [] },
      fresh: new Set(),
      finalized: false,
      ready,
      resolveReady,
    };
    this.amends.set(newRun, session);
    return ready;
  }

  /** Complete an Amend session's orphan cleanup once `newRun` hits its first park, pause, or finish. */
  private async finalizeAmend(run: RunId, finished: boolean): Promise<void> {
    const amend = this.amends.get(run);
    if (amend === undefined || amend.finalized) return;
    amend.finalized = true;
    this.amends.delete(run);

    const { oldRun, newRun } = amend;
    const reason = `superseded by ${newRun}`;

    // 0. Stop any unfinished session operations belonging to oldRun.
    await stopRunSessionOperations(this.deps.api, this.deps.store, oldRun, reason, { respectContinuation: false });
    // 1. End un-adopted live sessions of oldRun.
    for (const session of this.deps.store.liveSessionsOf(oldRun)) {
      if (amend.adoptedSessions.has(session.ref)) continue;
      await this.deps.api.call(sessionEnd, { session: session.ref, reason, workflowCleanup: true }).catch(() => undefined);
    }
    // 2. Cancel un-adopted open requests of oldRun.
    for (const req of this.deps.store.openRequestTargetsOf(oldRun)) {
      if (amend.adoptedRequests.has(req.id)) continue;
      await this.deps.api.call(requestCancel, { id: req.id, reason, by: req.to }).catch(() => undefined);
    }
    // 3. Cancel un-adopted live child runs of oldRun.
    for (const child of this.deps.store.childrenOf(oldRun)) {
      const latestChild = this.deps.store.followSuperseded(child);
      if (amend.adoptedChildren.has(child) || amend.adoptedChildren.has(latestChild)) continue;
      const childState = this.deps.store.get(latestChild);
      if (childState !== undefined && childState.finished === undefined) {
        await this.deps.cancelTree(latestChild).catch(() => undefined);
      }
    }
    // 4. Close oldRun's grant.
    await this.deps.api
      .call(actionName("access.grant.close"), { principal: principalOf("run", oldRun), reason })
      .catch(() => undefined);

    this.revisions.set(newRun, amend.report);
    amend.resolveReady({ revision: amend.report, finished });
  }

  /** Return the cached revision report for a run created via `workflow.revise` / `workflow.resume`, if known. */
  revisionOf(run: RunId): RevisionReport | undefined {
    return this.revisions.get(run) ?? this.amends.get(run)?.report;
  }

  /** Stop a run's live child process, abort any in-flight steps, and wait until quiesced. */
  async quiesceRun(run: RunId): Promise<void> {
    this.clearRunTimers(run);
    this.pendingWakes.delete(run);
    const aborts = this.inFlightAborts.get(run);
    if (aborts !== undefined) {
      for (const controller of aborts.values()) controller.abort(new Error("run stopped"));
      aborts.clear();
    }
    // Clean up warm waiters for this run.
    for (const [k, waiter] of [...this.warmWaiters]) {
      if (waiter.run === run) this.warmWaiters.delete(k);
    }
    this.releaseManualWaiters(run);
    await stopRunAndWait(run);
    const active = this.activeRuns.get(run);
    if (active !== undefined) await active.catch(() => undefined);
  }

  /** Cancel a prefix of steps inside a running/waiting run (`workflow.stop` or `scope-cancel`). */
  async stopSteps(run: RunId, prefixes: readonly string[], except: readonly string[], reason: string): Promise<void> {
    const payload = {
      run,
      prefixes: [...prefixes],
      ...(except.length === 0 ? {} : { except: [...except] }),
      reason,
    };
    if (this.deps.db.open) {
      this.deps.api.db.transaction((tx) => {
        const rec = tx.emit(StepsStopped, payload);
        this.syncedRecordIds.add(String(rec.id));
        this.deps.db.markStepsStopped(tx.client, run, prefixes, except, reason, {
          at: Number(rec.at),
          seq: rec.seq,
          recordId: rec.id,
        });
      });
    } else {
      await this.deps.api.emit(StepsStopped, payload);
    }
    await this.applyStepsStopped(run, prefixes, except, reason);
  }

  /**
   * The session a stopped lowered composite started under its own ask, as `session.end` takes it.
   *
   * Only a composite keeps its session on the operation rather than on its step: an operation of
   * any other step — a direct `session.ask` or `session.send` on a session the script opened — names
   * a session that is the script's, not one this stop may end. The session must also be this run's
   * own and still open; anything else is left alone.
   */
  private async sessionOfStoppedOp(run: RunId, op: string): Promise<string | undefined> {
    const inspected = await inspectSessionOperation(this.deps.api, op).catch(() => undefined);
    const ref = inspected !== undefined && "session" in inspected && typeof inspected.session === "string" ? inspected.session : undefined;
    if (ref === undefined) return undefined;
    const known = this.deps.store.sessionByRefOrId(ref);
    if (known === undefined || known.ended || known.ownerRun !== run) return undefined;
    return known.id;
  }

  private async applyStepsStopped(run: RunId, prefixes: readonly string[], except: readonly string[], reason: string): Promise<void> {
    const rule = { prefixes, ...(except.length === 0 ? {} : { except }) };

    // Abort in-flight non-wait calls matching the stop rule.
    const aborts = this.inFlightAborts.get(run);
    if (aborts !== undefined) {
      for (const [key, controller] of [...aborts]) {
        if (stopHolds(rule, key)) controller.abort(new StepCancelled(key, reason));
      }
    }

    // The operations of the stop are stopped first and in one call, before any step settles: the
    // ones still queued for admission are cancelled before the ones holding a slot are released, so
    // no branch of the stop is handed a slot it would start a harness for.
    const state = this.deps.store.get(run);
    let wokeCold = false;
    const stopOps: string[] = [];
    const compositeOps: string[] = [];
    const stopping: StepAttemptState[] = [];
    if (state !== undefined) {
      for (const step of state.steps.values()) {
        if (!stopHolds(rule, step.key)) continue;
        this.clearTimer(this.slotKey(run, step.key));
        this.removeWaitIndexFor(run, step.key);
        if (step.wait?.kind === "session_operation" && step.outcome === undefined) {
          stopOps.push(step.wait.op);
          // Only a lowered composite starts its session under the operation it waits on.
          if (isLoweredAgentCompositeStep(step)) compositeOps.push(step.wait.op);
          stopping.push(step);
        } else if (step.outcome === undefined) {
          stopping.push(step);
        }
      }
    }
    for (let at = 0; at < stopOps.length; at += 1024) {
      await stopSessionOperations(this.deps.api, stopOps.slice(at, at + 1024), reason, run);
    }

    // Remove the waits of the stopped steps and settle them as cancelled.
    for (const step of stopping) {
      if (step.outcome !== undefined) continue;
      await this.emitStepSettled(run, step.key, step.attempt, { status: "cancelled", reason });
      const warm = this.warmWaiters.get(this.slotKey(run, step.key));
      if (warm !== undefined) {
        this.warmWaiters.delete(this.slotKey(run, step.key));
        warm.reject(new StepCancelled(step.key, reason));
      } else {
        wokeCold = true;
      }
    }

    // End resources held under the stopped prefixes, and the sessions a stopped composite started:
    // a composite whose session was made under its own ask carries no resource on its step, so the
    // operation it was stopped on is what names the session to end.
    const held = this.deps.store.heldResourcesUnder(run, prefixes, except);
    const ending = new Set<string>(held.sessions);
    for (const op of compositeOps) {
      const started = await this.sessionOfStoppedOp(run, op);
      if (started !== undefined) ending.add(started);
    }
    for (const session of ending) {
      await this.deps.api.call(sessionEnd, { session, reason, workflowCleanup: true }).catch(() => undefined);
    }
    for (const mark of held.marks) {
      await this.deps.api
        .call(actionName("access.grant.close"), { principal: principalOf("session", mark), reason })
        .catch(() => undefined);
    }
    for (const reqId of held.requests) {
      const req = this.deps.store.request(reqId);
      if (req !== undefined && req.status === "open") {
        await this.deps.api.call(requestCancel, { id: req.id, reason, by: req.to }).catch(() => undefined);
      }
    }
    for (const child of held.children) {
      await this.deps.cancelTree(child).catch(() => undefined);
    }

    if (wokeCold && !hasLiveChild(run) && state?.finished === undefined && state?.paused === undefined && state?.manualPause === undefined) {
      this.wakeRun(run);
    }
  }

  private removeWaitIndexFor(run: string, key: string): void {
    const sKey = this.slotKey(run, key);
    for (const [type, map] of [...this.recordWaiters]) {
      map.delete(sKey);
      if (map.size === 0) this.recordWaiters.delete(type);
    }
    for (const [reqId, set] of [...this.requestWaiters]) {
      for (const entry of [...set]) {
        if (entry.run === run && entry.key === key) set.delete(entry);
      }
      if (set.size === 0) this.requestWaiters.delete(reqId);
    }
    for (const [child, set] of [...this.childRunWaiters]) {
      for (const entry of [...set]) {
        if (entry.run === run && entry.key === key) set.delete(entry);
      }
      if (set.size === 0) this.childRunWaiters.delete(child);
    }
    for (const [tKey, set] of [...this.turnWaiters]) {
      for (const entry of [...set]) {
        if (entry.run === run && entry.key === key) set.delete(entry);
      }
      if (set.size === 0) this.turnWaiters.delete(tKey);
    }
    for (const [tKey, set] of [...this.turnsWaiters]) {
      for (const entry of [...set]) {
        if (entry.run === run && entry.key === key) set.delete(entry);
      }
      if (set.size === 0) this.turnsWaiters.delete(tKey);
    }
    for (const [op, set] of [...this.sessionOpWaiters]) {
      for (const entry of [...set]) {
        if (entry.run === run && entry.key === key) set.delete(entry);
      }
      if (set.size === 0) this.sessionOpWaiters.delete(op);
    }
    this.unregisterWaitAnyGroup(run, key);
  }

  /** Answer a paused run (`workflow.resume({ run, choice })`). */
  async resolvePause(run: RunId, choice: "retry" | "skip" | "cancel" | "recheck"): Promise<{ finished: boolean }> {
    const state = this.deps.store.get(run);
    if (state === undefined) throw this.deps.errors.refusal("unknown-run", `unknown run "${run}"`);
    const pause = state.paused;
    if (state.finished !== undefined || pause === undefined) {
      throw this.deps.errors.refusal("not-paused", `the run "${run}" is not paused on a step: there is nothing to ${choice}`);
    }
    const offered = pause.choices ?? [];
    if (!offered.includes(choice)) {
      throw this.deps.errors.refusal(
        "choice-not-offered",
        `the pause of the run "${run}" does not offer ${choice}: it offers ${offered.join(", ")}`,
      );
    }

    const emitStepResolved = async (payload: z.output<typeof StepResolved.schema>): Promise<void> => {
      if (this.deps.db.open) {
        this.deps.api.db.transaction((tx) => {
          const rec = tx.emit(StepResolved, payload);
          this.syncedRecordIds.add(String(rec.id));
          this.deps.db.resolveStep(tx.client, payload, { at: Number(rec.at), seq: rec.seq, recordId: rec.id });
        });
      } else {
        await this.deps.api.emit(StepResolved, payload);
      }
    };

    if (choice === "cancel") {
      await emitStepResolved({
        run,
        ...(pause.key === undefined ? {} : { key: pause.key }),
        attempt: pause.attempt,
        choice: "cancel",
      });
      await this.deps.cancelTree(run);
      return { finished: true };
    }

    if (choice === "recheck") {
      throw this.deps.errors.refusal(
        "recheck-unknown",
        `step recheck is not supported; retry, skip, or cancel run "${run}"`,
      );
    }

    if (choice === "skip") {
      if (pause.key === undefined) {
        throw this.deps.errors.refusal("choice-not-offered", `the pause of the run "${run}" has no step to skip`);
      }
      await emitStepResolved({ run, key: pause.key, attempt: pause.attempt, choice: "skip" });
      await this.emitStepSettled(run, pause.key, pause.attempt, { status: "skipped" }, undefined, "skipped");
      this.wakeRun(run);
      return { finished: false };
    }

    // choice === "retry"
    await emitStepResolved({
      run,
      ...(pause.key === undefined ? {} : { key: pause.key }),
      attempt: pause.attempt,
      choice: "retry",
    });
    this.wakeRun(run);
    return { finished: false };
  }

  /**
   * Recover a lowered composite whose session was lost before it ever ran a turn.
   *
   * A session the harness never wrote down cannot be attached again, so the ask fails with the one
   * message that says the harness knows no such session beside a session that started no turn. Only
   * that failure is recovered, and only when every part of it is proven: the operation itself
   * reported `failed` (an uncertain delivery is never retried behind the script's back), its message
   * carries the marker a zero-turn attach failure reports, and the session has no turn in the
   * journal. The dead session is ended and the step runs once more, which starts a fresh session on
   * a fresh process. The recovery is marked in the run durably, so it happens once for the step
   * whatever attempts come after it; anything else is the owner's to decide.
   */
  private async recoverZeroTurnAgentComposite(data: {
    readonly run: RunId;
    readonly key?: string | undefined;
    readonly attempt?: number | undefined;
    readonly reason: string;
  }): Promise<void> {
    if (data.key === undefined) return;
    const pauseOf = (): PauseState | undefined => this.deps.store.get(data.run)?.paused;
    const state = this.deps.store.get(data.run);
    if (state === undefined || state.finished !== undefined || state.paused === undefined) return;
    // The pause this reaction is about, to compare against once the awaits are done: a run whose
    // pause has moved on is not ours to answer any more.
    const pause = state.paused;
    if (pause.key !== data.key || pause.attempt !== data.attempt) return;
    const step = state.steps.get(data.key);
    if (step === undefined || !step.action.startsWith("session.start.")) return;
    // One recovery for the step, marked in the run: a second failure is the owner's to decide.
    const recoveryKey = agentRecoveryKey(data.key);
    const pauseRef = String(pause.recordId);
    const marked = state.steps.get(recoveryKey);
    if (marked !== undefined) {
      // The decision was taken before the host went down, on this very pause: finish what the crash
      // interrupted. A pause of any other record — a later failure — is the owner's, and left alone.
      const recorded = marked.input as { pause?: unknown } | undefined;
      if (recorded?.pause !== pauseRef) return;
      const still = pauseOf();
      if (still === undefined || still.recordId !== pause.recordId) return;
      await this.resolvePause(data.run, "retry").catch(() => undefined);
      return;
    }
    const op = step.wait?.kind === "session_operation" ? step.wait.op : undefined;
    if (op === undefined) return;
    const inspected = await inspectSessionOperation(this.deps.api, op).catch(() => undefined);
    // Only the refusal the sessions module raises for a session it never wrote down: the code is
    // ours, the message is the harness's. An uncertain delivery, or any other failure, is not it.
    if (inspected === undefined || inspected.status !== "failed") return;
    if (inspected.code !== SESSION_NOT_FOUND_CODE) return;
    const sessionRef = "session" in inspected && typeof inspected.session === "string" ? inspected.session : undefined;
    if (sessionRef === undefined) return;
    // Only a session that never started a turn: its harness has nothing on disk to attach to.
    if (this.journal().find({ type: recordTypeName("session.turn-started"), field: "session", equals: sessionRef }).length > 0) return;
    const known = this.deps.store.sessionByRefOrId(sessionRef);
    const sessionId = known?.id;
    if (sessionId === undefined) return;
    // The composite ends the session of a failed ask on its own: a session already ended is not
    // ended again, it is only replaced.
    if (known?.ended !== true) {
      const before = pauseOf();
      if (before === undefined || before.recordId !== pause.recordId) return;
      const ended = await this.deps.api
        .call(sessionEnd, { session: sessionId, reason: ZERO_TURN_END_REASON, workflowCleanup: true })
        .then(() => true)
        .catch(() => false);
      // A session that could not be ended is not replaced behind the script's back: the run stays
      // paused with its failure, for the owner to decide.
      if (!ended) return;
    }
    const still = pauseOf();
    if (still === undefined || still.recordId !== pause.recordId) return;
    // The marker names the pause it answers, so a restart between this record and the answer can
    // complete it, and a later pause on the same step is never taken for it.
    const markerInput = jsonOf({ session: sessionId, ref: sessionRef, pause: pauseRef });
    await this.emitStepStarted({
      run: data.run,
      key: recoveryKey,
      attempt: 1,
      action: "workflow.agent.recover",
      input: markerInput,
      inputHash: stepInputHash("workflow.agent.recover", markerInput),
      operationId: agentPhaseOpId((step.operationId ?? "") as OperationId, "recover"),
      effect: "write",
      recovery: "repeat",
      ...(step.phase === undefined ? {} : { phase: step.phase }),
      ...(step.branch === undefined ? {} : { branch: step.branch }),
    });
    await this.emitStepSettled(data.run, recoveryKey, 1, outcomeToRecord({ session: sessionId, ref: sessionRef }, this.deps.api.artifacts));
    // The record of the decision is the last await before the answer: the pause is read once more,
    // so a pause that moved on while the record was written is never answered for another one.
    const answered = pauseOf();
    if (answered === undefined || answered.recordId !== pause.recordId) return;
    await this.resolvePause(data.run, "retry").catch(() => undefined);
  }

  /** Idempotently end live sessions, cancel open requests, stop pending operations, and close the run's grant. */
  async closeRunResources(run: RunId, reason: string): Promise<void> {
    if (this.cleanedUp.has(run)) return;
    this.cleanedUp.add(run);
    await stopRunSessionOperations(this.deps.api, this.deps.store, run, reason, { respectContinuation: true });
    for (const session of this.deps.store.liveSessionsOf(run)) {
      await this.deps.api.call(sessionEnd, { session: session.ref, reason, workflowCleanup: true }).catch(() => undefined);
    }
    for (const mark of this.deps.store.reservedMarksOf(run)) {
      await this.deps.api
        .call(actionName("access.grant.close"), { principal: principalOf("session", mark), reason })
        .catch(() => undefined);
    }
    for (const req of this.deps.store.openRequestTargetsOf(run)) {
      await this.deps.api.call(requestCancel, { id: req.id, reason, by: req.to }).catch(() => undefined);
    }
    await this.deps.api
      .call(actionName("access.grant.close"), { principal: principalOf("run", run), reason })
      .catch(() => undefined);
  }

  private releaseManualWaiters(run: string): void {
    const waiters = this.manualWaiters.get(run);
    if (waiters === undefined) return;
    this.manualWaiters.delete(run);
    for (const wake of waiters) wake();
  }

  /** Schedule execution of `run` if not already executing (serializes per run). */
  wakeRun(run: RunId): void {
    if (this.closed) return;
    const state = this.deps.store.get(run);
    if (state === undefined || state.finished !== undefined || state.paused !== undefined) return;
    if (this.activeRuns.has(run)) {
      this.pendingWakes.add(run);
      return;
    }
    const work = this.executeRun(run)
      .catch((error: unknown) => {
        console.error(`niwa: workflow runner error for ${run}: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        this.activeRuns.delete(run);
        if (!this.closed && this.pendingWakes.delete(run)) {
          const again = this.deps.store.get(run);
          if (again !== undefined && again.finished === undefined && again.paused === undefined && again.manualPause === undefined) {
            this.wakeRun(run);
          }
        }
      });
    this.activeRuns.set(run, work);
  }

  private async emitStepStarted(data: z.output<typeof StepStarted.schema>): Promise<void> {
    const payload = keepStepInput({ ...data }, this.deps.api.artifacts) as z.output<typeof StepStarted.schema>;
    const id = recordId(`${payload.run}/step/${payload.key}#${String(payload.attempt)}/started`);
    if (this.deps.db.open) {
      this.deps.api.db.transaction((tx) => {
        const rec = tx.emit(StepStarted, payload, { id });
        this.syncedRecordIds.add(String(rec.id));
        this.deps.db.insertStepStarted(tx.client, payload, { at: Number(rec.at), seq: rec.seq, recordId: rec.id });
      });
      return;
    }
    await this.deps.api.emit(StepStarted, payload, { id });
  }

  private async emitStepSettled(
    run: RunId,
    key: string,
    attempt: number,
    outcome: StepOutcome,
    resource?: StepResource,
    suffix?: string,
    mutated?: boolean,
  ): Promise<void> {
    const state = this.deps.store.get(run);
    const settledSeq = (state?.nextSettledSeq ?? 0) + 1;
    const id = recordId(`${run}/step/${key}#${String(attempt)}/settled${suffix === undefined ? "" : `/${suffix}`}`);
    const payload = {
      run,
      key,
      attempt,
      settledSeq,
      outcome,
      ...(resource === undefined ? {} : { resource }),
    };
    if (this.deps.db.open) {
      this.deps.api.db.transaction((tx) => {
        const rec = tx.emit(StepSettled, payload, { id });
        this.syncedRecordIds.add(String(rec.id));
        this.deps.db.settleStep(tx.client, payload, {
          at: Number(rec.at),
          seq: rec.seq,
          recordId: rec.id,
          ...(mutated === true ? { mutated: true } : {}),
        });
      });
      return;
    }
    await this.deps.api.emit(StepSettled, payload, { id });
  }

  private async emitPaused(
    run: RunId,
    reason: string,
    key: string | undefined,
    attempt: number,
    choices: Array<"retry" | "skip" | "cancel" | "recheck">,
  ): Promise<void> {
    const state = this.deps.store.get(run);
    if (state === undefined || state.finished !== undefined) return;
    const payload = {
      run,
      reason,
      ...(key === undefined ? {} : { key }),
      attempt,
      choices,
    };
    if (this.deps.db.open) {
      this.deps.api.db.transaction((tx) => {
        const rec = tx.emit(RunPaused, payload);
        this.syncedRecordIds.add(String(rec.id));
        this.deps.db.setRunPaused(tx.client, run, {
          reason,
          ...(key === undefined ? {} : { key }),
          attempt,
          choices,
          at: Number(rec.at),
          seq: rec.seq,
          recordId: rec.id,
        });
      });
      return;
    }
    await this.deps.api.emit(RunPaused, payload);
  }

  private isAskRule(caller: Caller, action: string): boolean {
    const rights = this.deps.api.rights(caller);
    if (rights === "unlimited") return false;
    return rights.rules.some((r) => r.verb === "call" && r.ask === true && matches(r.name, action));
  }

  private childGrantFitsNewRun(childRun: RunId, newRun: RunId): boolean {
    const childRights = this.deps.api.rights(callerOf(principalOf("run", childRun)));
    const parentRights = this.deps.api.rights(callerOf(principalOf("run", newRun)));
    if (parentRights === "unlimited") return true;
    if (childRights === "unlimited") return false;
    const narrowed = narrow(parentRights, specsOf(childRights), {
      irreversible: (name) => this.deps.api.effectOf(name) === "irreversible",
    });
    return !("refused" in narrowed);
  }

  /** Execute one run pass (spawning `child.ts` until done, paused, cancelled, or cold-parked). */
  private async executeRun(run: RunId): Promise<void> {
    const state = this.deps.store.get(run);
    if (state === undefined || state.finished !== undefined || state.paused !== undefined) return;

    const { file } = state.requested;
    const args = state.requested.args ?? null;
    const principal = principalOf("run", run);
    const runCaller = callerOf(principal);

    // 1. Verify script closure & stored copy integrity BEFORE spawning child.ts.
    const editProblem = this.checkScriptIntegrity(state);
    if (editProblem !== undefined) {
      await this.emitPaused(run, editProblem, undefined, 0, ["cancel"]);
      await this.finalizeAmend(run, false);
      return;
    }

    const closure = hashScriptClosure(file);
    // 1b. Enforce static user-script security policy and origin-aware sandbox policy BEFORE describing or spawning child.ts
    // (covers cold restarts, replays, and runs queued before a stricter host policy took effect).
    if (closure !== undefined && this.deps.checkRunPolicy !== undefined) {
      const policyProblem = await this.deps.checkRunPolicy(state.requested, { file, text: closure.text });
      if (policyProblem !== undefined) {
        await this.emitPaused(run, policyProblem, undefined, 0, ["cancel"]);
        await this.finalizeAmend(run, false);
        return;
      }
    }
    let runBox: ScriptBox | undefined;
    try {
      runBox = this.deps.requireRunBox !== undefined ? await this.deps.requireRunBox(state.requested) : this.deps.boxFor(state.requested.box);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      await this.emitPaused(run, reason.includes("sandbox-required") ? reason : `sandbox-required: ${reason}`, undefined, 0, ["retry", "cancel"]);
      await this.finalizeAmend(run, false);
      return;
    }

    let read: DescribeResult | undefined;
    try {
      read = closure === undefined ? undefined : await this.deps.describe(file, runBox, `describe:${run}`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      await this.emitPaused(run, `sandbox-required: ${reason}`, undefined, 0, ["retry", "cancel"]);
      await this.finalizeAmend(run, false);
      return;
    }
    const described = read !== undefined && "described" in read && read.described.problems.length === 0 ? read.described : undefined;
    const phases = state.requested.phases ?? described?.phases;
    const contract = described === undefined ? undefined : contractOf(described);
    const records = closure !== undefined && (await scriptOn({ file, text: closure.text })) !== undefined;
    const changed =
      described !== undefined && state.requested.contract !== undefined && contract !== state.requested.contract
        ? this.deps.inputIssues(described.input, records, args)
        : [];

    // Emit RunStarted once for this run.
    if (state.started === undefined) {
      const startedPayload = keepRunArgs(
        {
          run,
          file,
          args,
          ...(state.requested.label === undefined ? {} : { label: state.requested.label }),
          ...(state.requested.hash ?? closure?.hash ? { hash: state.requested.hash ?? closure?.hash } : {}),
          ...((changed.length > 0 ? state.requested.contract : contract) === undefined
            ? {}
            : { contract: changed.length > 0 ? state.requested.contract : contract }),
          ...(runBox !== undefined || state.requested.box === true ? { box: true } : {}),
          ...(phases === undefined ? {} : { phases }),
          ...(state.requested.resumedFrom === undefined ? {} : { resumedFrom: state.requested.resumedFrom }),
          ...(state.requested.continuedFrom === undefined ? {} : { continuedFrom: state.requested.continuedFrom }),
          ...(state.requested.workflow === undefined ? {} : { workflow: state.requested.workflow }),
          ...(state.requested.version === undefined ? {} : { version: state.requested.version }),
          ...(state.requested.installation === undefined ? {} : { installation: state.requested.installation }),
          ...(state.requested.directory === undefined ? {} : { directory: state.requested.directory }),
          ...(state.requested.parent === undefined ? {} : { parent: state.requested.parent }),
          ...(state.requested.concurrency === undefined ? {} : { concurrency: state.requested.concurrency }),
          ...(state.requested.limits === undefined ? {} : { limits: state.requested.limits }),
          ...(state.requested.deadline === undefined ? {} : { deadline: state.requested.deadline }),
          ...(state.requested.allow === undefined ? {} : { allow: state.requested.allow }),
        },
        this.deps.api.artifacts,
      );
      const startedId = recordId(`${run}/started`);
      if (this.deps.db.open) {
        this.deps.api.db.transaction((tx) => {
          const rec = tx.emit(RunStarted, startedPayload, { id: startedId });
          this.syncedRecordIds.add(String(rec.id));
          this.deps.db.markRunStarted(tx.client, startedPayload, { at: Number(rec.at), seq: rec.seq, recordId: rec.id });
        });
      } else {
        await this.deps.api.emit(RunStarted, startedPayload, { id: startedId });
      }
    }

    const stoppedReason =
      closure !== undefined && described === undefined
        ? `the module cannot be read for its schemas: ${read !== undefined && "failed" in read ? read.failed : (read?.described.problems.map((p) => p.message).join("; ") ?? "no reading")}`
        : changed.length > 0
          ? `contract-changed: the arguments of the run no longer pass the input of the script (${changed.map((i) => `${i.path === "" ? "input" : i.path}: ${i.message}`).join("; ")})`
          : undefined;
    if (stoppedReason !== undefined) {
      await this.emitPaused(run, stoppedReason, undefined, 0, ["cancel"]);
      await this.finalizeAmend(run, false);
      return;
    }

    // If manually paused right at start (with no work in flight), stay parked without spawning child.ts.
    if (state.manualPause !== undefined) {
      await this.finalizeAmend(run, false);
      return;
    }

    const titles = (phases ?? []).map((p) => p.title);
    const emits = this.deps.emitTypesOf(described);
    const amend = this.amends.get(run);

    // Build deterministic replay settle-order gate from settled steps (and imported steps on Amend).
    const orderEntries: Array<{ key: string; settledSeq?: number }> = [];
    for (const step of state.steps.values()) {
      if (step.settledSeq !== undefined) orderEntries.push({ key: step.key, settledSeq: step.settledSeq });
    }
    if (orderEntries.length === 0 && amend !== undefined) {
      for (const step of amend.imported.values()) {
        if (step.settledSeq !== undefined) orderEntries.push({ key: step.key, settledSeq: step.settledSeq });
      }
    }
    const replayOrder = ReplaySettleOrder.fromSteps(orderEntries);

    const shields = new Set<string>(this.deps.store.openShieldsOf(run));
    const deadlines = new Set<() => void>();
    const abortMap = new Map<string, AbortController>();
    this.inFlightAborts.set(run, abortMap);

    let stepFailed = false;
    let parkingRun = false;
    let pausedStep: { key: string; attempt: number; reason: string; choices: Array<"retry" | "skip" | "cancel" | "recheck"> } | undefined;
    let lastDeniedStep: { key: string; attempt: number } | undefined;
    const fresh = new Set<string>(amend?.fresh ?? []);
    let notes: Promise<unknown> = Promise.resolve();
    const noteOrdinals = new Map<string, number>();

    const enqueueNote = (fn: () => Promise<unknown>): void => {
      notes = notes.then(fn, fn);
    };

    const awaitManualBoundary = async (markWaiting: () => void): Promise<boolean> => {
      while (!this.closed && !parkingRun) {
        const cur = this.deps.store.get(run);
        if (cur === undefined || cur.finished !== undefined) return false;
        if (cur.manualPause === undefined) return true;
        markWaiting();
        await new Promise<void>((resolve) => {
          let set = this.manualWaiters.get(run);
          if (set === undefined) {
            set = new Set();
            this.manualWaiters.set(run, set);
          }
          set.add(resolve);
        });
      }
      return false;
    };

    const authorizeStep = async (
      key: string,
      verb: Verb,
      name: string,
      how?: { input?: unknown; reason?: string; read?: true },
    ): Promise<void> => {
      const effect = verb === "call" ? this.deps.api.effectOf(name) : undefined;
      if (effect === "write" || effect === "irreversible") {
        const hold = this.deps.store.holdOver(run);
        if (hold !== undefined) {
          throw new DeniedError(
            `the run is on hold (${String(hold.id)}): "${name}" ${effect === "write" ? "writes" : "cannot be undone"}, and is refused until the hold is released`,
          );
        }
      }
      await this.deps.api.authorize(runCaller, verb, name, {
        ...(how?.input === undefined ? {} : { input: how.input }),
        ...(how?.reason === undefined ? {} : { reason: how.reason }),
        ...(how?.read === true ? { read: true as const } : {}),
        step: key,
        ...(state.requested.allow === undefined ? {} : { policy: state.requested.allow.version }),
      });
    };

    const checkVisible = (action: string, input: unknown): void => {
      const masks = visibleOf(action, input);
      if (masks.length === 0) return;
      const narrowed = this.deps.api.narrow(runCaller, masks);
      if ("refused" in narrowed) {
        throw this.deps.errors.usesRefused(
          narrowed.refused.map((text) => text.replace(/^call:/, "")),
          "a session of the run",
        );
      }
    };

    const referenced = (name: string, version: number | undefined): void => {
      if (version === undefined) return;
      const known = this.deps.recordType(name);
      if (known === undefined) throw new Error(`the script names the record type "${name}", which the host does not know`);
      if (known.version !== version) {
        throw new Error(`the script names version ${String(version)} of the record type "${name}", and the host knows version ${String(known.version)}`);
      }
    };

    /** Durable clock helper under `${key}~now` (reused on replay and Amend). */
    const clockStep = async (clockKey: string, lineage: { after: boolean; recompute: boolean }): Promise<number> => {
      const existing = this.deps.store.get(run)?.steps.get(clockKey);
      if (existing?.outcome?.status === "completed") {
        return storedStepValue(existing.outcome, this.deps.api.artifacts) as number;
      }
      if (amend !== undefined && !lineage.recompute) {
        const before = amend.imported.get(clockKey);
        if (before?.outcome?.status === "completed") {
          const val = storedStepValue(before.outcome, this.deps.api.artifacts) as number;
          await this.emitStepReused(run, amend.oldRun, clockKey, before, undefined, undefined);
          return val;
        }
      }
      const now = this.clockNow();
      const attempt = (existing?.attempt ?? 0) + 1;
      await this.emitStepStarted({
        run,
        key: clockKey,
        attempt,
        action: NOW_ACTION,
        input: null,
        inputHash: stepInputHash(NOW_ACTION, null),
        operationId: stepOpId(run, clockKey, attempt),
        effect: "read",
        recovery: "repeat",
      });
      await this.emitStepSettled(run, clockKey, attempt, { status: "completed", value: now });
      return now;
    };

    const registerWarmWait = (key: string, markWaiting: () => void, attempt?: number): Promise<unknown> => {
      markWaiting();
      return new Promise<unknown>((resolve, reject) => {
        const wrappedReject = (error: Error): void => {
          if (error instanceof DeniedError) {
            lastDeniedStep = { key, attempt: attempt ?? (this.deps.store.get(run)?.steps.get(key)?.attempt ?? 1) };
          } else if (!(error instanceof StepCancelled) && !(error instanceof AskCancelled) && !(error instanceof AskExpired)) {
            const stepAttempt = attempt ?? (this.deps.store.get(run)?.steps.get(key)?.attempt ?? 1);
            const curStep = this.deps.store.get(run)?.steps.get(key);
            if (curStep?.wait?.kind === "session_operation") {
              stepFailed = true;
              pausedStep ??= { key, attempt: stepAttempt, reason: error.message, choices: ["retry", "skip", "cancel"] };
            }
          }
          reject(error);
        };
        this.warmWaiters.set(this.slotKey(run, key), { run, key, resolve, reject: wrappedReject });
      });
    };

    /** Replay an already-settled outcome in deterministic `ReplaySettleOrder`. */
    const replayOutcome = (key: string, outcome: StepOutcome, action?: string, attempt?: number): Promise<unknown> =>
      replayOrder.settle(key, () => {
        switch (outcome.status) {
          case "completed":
            return storedStepValue(outcome, this.deps.api.artifacts);
          case "skipped":
            return null;
          case "cancelled":
            if (action === requestAsk.name || action === REQUEST_WAIT_NAME) throw new AskCancelled(outcome.reason);
            throw new StepCancelled(key, outcome.reason);
          case "denied": {
            const stepAttempt = attempt ?? (this.deps.store.get(run)?.steps.get(key)?.attempt ?? 1);
            lastDeniedStep = { key, attempt: stepAttempt };
            throw pausesRun(reconstructDenied(outcome));
          }
          case "failed": {
            if (outcome.errorName === AskCancelled.name) throw new AskCancelled(outcome.error);
            if (outcome.errorName === AskExpired.name) throw new AskExpired(outcome.error);
            const err = makeNamedError(outcome.error, outcome.errorName);
            const stepAttempt = attempt ?? (this.deps.store.get(run)?.steps.get(key)?.attempt ?? 1);
            stepFailed = true;
            pausedStep ??= { key, attempt: stepAttempt, reason: outcome.error, choices: ["retry", "skip", "cancel"] };
            throw pausesRun(err);
          }
          case "unknown": {
            const reason = outcome.reason ?? "step outcome unknown";
            const err = new Error(reason);
            const stepAttempt = attempt ?? (this.deps.store.get(run)?.steps.get(key)?.attempt ?? 1);
            stepFailed = true;
            pausedStep ??= { key, attempt: stepAttempt, reason, choices: ["retry", "skip", "cancel"] };
            throw pausesRun(err);
          }
        }
      });

    /**
     * Check whether step `key` is already settled on this run, stopped, waiting on this run,
     * or reusable from `amend.imported`. Returns `{ hit: true, value }` or `{ hit: false, attempt, prior }`.
     */
    const resolveCachedOrAmend = async (
      req: CallRequest,
      current: CurrentCall,
      opts: { reportInRevision?: boolean; effect?: Effect; recovery?: Recovery } = {},
    ): Promise<
      | { hit: true; promise: Promise<unknown> }
      | { hit: false; attempt: number; prior?: StepAttemptState; recompute: boolean; adopted?: StepWaitSpec }
    > => {
      const { key, phase, branch, after, markWaiting } = req;
      const curState = this.deps.store.get(run);

      // 1. Stopped by `workflow.stop` / `scope-cancel`?
      const stopReason = this.deps.store.stopReasonFor(run, key);
      const existing = curState?.steps.get(key);
      if (stopReason !== undefined && existing?.outcome?.status !== "completed" && existing?.outcome?.status !== "skipped") {
        replayOrder.skip(key);
        if (existing !== undefined && existing.outcome === undefined) {
          await this.emitStepSettled(run, key, existing.attempt, { status: "cancelled", reason: stopReason });
        }
        return { hit: true, promise: Promise.reject(new StepCancelled(key, stopReason)) };
      }

      // 2. Existing step on THIS run.
      if (existing !== undefined) {
        if (existing.outcome !== undefined) {
          const retrying =
            existing.resolution?.choice === "retry" &&
            (existing.outcome.status === "failed" || existing.outcome.status === "unknown" || existing.outcome.status === "denied");
          if (!retrying) {
            return { hit: true, promise: replayOutcome(key, existing.outcome, existing.action, existing.attempt) };
          }
          replayOrder.skip(key);
          return { hit: false, attempt: existing.attempt + 1, prior: existing, recompute: false };
        }
        // Open parkable wait on THIS run: re-attach warm waiter without starting duplicate!
        if (existing.wait !== undefined) {
          replayOrder.skip(key);
          return { hit: true, promise: registerWarmWait(key, markWaiting, existing.attempt) };
        }
        // Cut-off repeat step after crash: re-execute with same attempt & operationId.
        replayOrder.skip(key);
        return { hit: false, attempt: existing.attempt, prior: existing, recompute: false };
      }

      // 3. Amend imported cache from superseded `oldRun` (in-memory during active Amend, or SQLite `workflow_steps` after cold park/restart).
      const branchId = branch ?? "";
      const branchMutated = this.deps.db.isBranchMutated(run, branchId);
      const pure = isPureCacheableStep(req.request.op, current.action);
      const recompute =
        state.requested.from !== undefined &&
        (fromMatchesKey(key, state.requested.from) || (phase !== undefined && phase === state.requested.from));
      const oldRun = amend?.oldRun ?? state.resumedFrom;
      if (oldRun !== undefined) {
        const before = amend !== undefined ? amend.imported.get(key) : this.deps.db.getLatestStep(oldRun, key);
        // Live adoption for unfinished `ask` / `flow.<id>` waits in `oldRun` during active Amend.
        if (
          amend !== undefined &&
          before !== undefined &&
          before.outcome === undefined &&
          before.wait !== undefined &&
          before.cancelledByStop === undefined &&
          !recompute &&
          !branchMutated
        ) {
          const same = decide({ ...toRecordedCall(before, this.deps.api.artifacts), finished: true, outcome: null }, current, { after: false, recompute: false }).taken;
          if (same && before.wait.kind === "request") {
            const reqState = this.deps.store.request(before.wait.requestId);
            if (reqState !== undefined) {
              amend.adoptedRequests.add(reqState.id);
              return { hit: false, attempt: 1, prior: before, recompute: false, adopted: before.wait };
            }
          }
          if (same && before.wait.kind === "child_run") {
            const targetChild = this.deps.store.followSuperseded(before.wait.childRun);
            const childState = this.deps.store.get(targetChild);
            if (childState !== undefined && childState.finished?.outcome.status !== "cancelled" && this.childGrantFitsNewRun(targetChild, run)) {
              amend.adoptedChildren.add(targetChild);
              return { hit: false, attempt: 1, prior: before, recompute: false, adopted: { kind: "child_run", childRun: targetChild } };
            }
          }
        }

        const recorded = before === undefined ? undefined : toRecordedCall(before, this.deps.api.artifacts);
        // Special handling for unanswered `ask` that ended with AskCancelled/AskExpired in oldRun:
        if (
          before !== undefined &&
          before.action === requestAsk.name &&
          (before.outcome?.status === "cancelled" ||
            (before.outcome?.status === "failed" &&
              (before.outcome.errorName === AskCancelled.name || before.outcome.errorName === AskExpired.name))) &&
          !recompute &&
          decide({ ...toRecordedCall(before, this.deps.api.artifacts), finished: true, outcome: null }, current, { after: false, recompute: false }).taken
        ) {
          await this.emitStepReused(run, oldRun, key, before, phase, branch);
          return { hit: true, promise: replayOutcome(key, before.outcome, before.action) };
        }

        const decided = decide(recorded, current, { after: branchMutated, recompute, pure });
        if (decided.taken && before !== undefined && before.outcome !== undefined) {
          // If reusing a live session open step, hand ownership from oldRun -> newRun!
          let canReuse = true;
          if (before.resource?.kind === "session") {
            const sess = this.deps.store.sessionByRefOrId(before.resource.ref);
            if (amend !== undefined) {
              if (sess === undefined || !sess.ended) {
                await this.deps.api.call(sessionHandoff, {
                  session: before.resource.ref,
                  fromRun: amend.oldRun,
                  toRun: run,
                });
                amend.adoptedSessions.add(before.resource.ref);
              }
            } else if (sess !== undefined && sess.ended && sess.ownerRun !== run) {
              canReuse = false;
            }
          }
          if (canReuse) {
            await this.emitStepReused(run, oldRun, key, before, phase, branch);
            if (amend !== undefined && opts.reportInRevision === true) {
              amend.report.reused.push({ key, action: current.action, input: current.input, outcome: decided.outcome });
            }
            return { hit: true, promise: replayOutcome(key, before.outcome, before.action) };
          }
        }

        // Not reused: record in revision report if active Amend.
        fresh.add(key);
        amend?.fresh.add(key);
        if (amend !== undefined && opts.reportInRevision === true) {
          amend.report.rerun.push({ key, action: current.action, input: current.input, reason: decided.taken ? "unfinished" : decided.reason });
        }
      }

      replayOrder.skip(key);
      return { hit: false, attempt: 1, recompute };
    };

    /** Execute a standard action call (`op: "call"` or `op: "agent"`). */
    const executeActionCall = async (
      req: CallRequest,
      target: Action<any, any> | ReturnType<typeof actionName>,
      name: string,
      input: unknown,
      opts: { reason?: string; agent?: boolean; read?: boolean; readRecords?: boolean },
    ): Promise<unknown> => {
      const { key, phase, branch, markWaiting } = req;
      const jsonInput = jsonOf(input ?? null);
      const cached = await resolveCachedOrAmend(
        req,
        { key, action: name, input: jsonInput, ...(opts.agent === true ? { agent: true } : {}) },
        { reportInRevision: true },
      );
      if (cached.hit) return cached.promise;

      if (!(await awaitManualBoundary(markWaiting))) return null;
      const curState = this.deps.store.get(run);
      if (curState === undefined || curState.finished !== undefined) return null;

      // Re-check stop after manual pause release.
      const stopReason = this.deps.store.stopReasonFor(run, key);
      if (stopReason !== undefined) throw new StepCancelled(key, stopReason);

      const attempt = cached.attempt;
      const operationId = stepOpId(run, key, attempt);
      const meta = this.deps.api.actionMeta(name);
      const effect = meta?.effect;
      const recovery = meta?.recovery;

      // Special parkable action: `flow.<id>` (child workflow run).
      if (name.startsWith("flow.")) {
        return executeFlowCall(req, name, input, jsonInput, attempt, operationId, cached.prior, cached.adopted);
      }

      // Special parkable action: `session.turn-wait`.
      if (name === sessionTurnWait.name) {
        return executeSessionTurnWait(req, input, jsonInput, attempt, operationId, cached.recompute);
      }

      // Special parkable action: `session.turn-wait-many`.
      if (name === sessionTurnWaitMany.name) {
        return executeSessionTurnWaitMany(req, input, jsonInput, attempt, operationId, cached.recompute);
      }

      // Built-in `session.start.<harness>` composite lowering (never triggered by custom stubs or user actions).
      const builtinAgentMeta = (() => {
        const direct = sessionAgentMetaOf(target);
        if (direct !== undefined) return direct;
        if (name.startsWith("session.start.")) {
          const harness = name.slice("session.start.".length);
          const matched = harness.length > 0 ? this.deps.actionFor(harness) : undefined;
          if (matched !== undefined && String(matched.name) === name) {
            return sessionAgentMetaOf(matched);
          }
        }
        return undefined;
      })();
      if (builtinAgentMeta !== undefined && isSessionOperationPortAvailable(this.deps.api)) {
        return executeAgentComposite(req, builtinAgentMeta, name, input, jsonInput, attempt, operationId, opts.reason);
      }

      // Direct parkable turn-bearing session operations (`session.start` w/ prompt, `session.send`,
      // `session.resume` w/ prompt, `session.turn-send`, `session.turn`, `session.ask`, `session.ask-and-wait`, `session.compact`).
      const classifiedSessionOp = isSessionOperationPortAvailable(this.deps.api)
        ? classifySessionOperation(name, input)
        : undefined;
      if (classifiedSessionOp !== undefined) {
        return executeSessionOperationCall(req, name, input, jsonInput, attempt, operationId, classifiedSessionOp, effect, recovery, opts.reason);
      }

      // Authorize & check visible before starting.
      const askRule = !opts.read && this.isAskRule(runCaller, name);
      try {
        if (!askRule) {
          await authorizeStep(key, "call", name, {
            input,
            ...(opts.reason === undefined ? {} : { reason: opts.reason }),
            ...(opts.read === true ? { read: true as const } : {}),
          });
        } else {
          // Still enforce hold even when delegating ask rule to `api.call`.
          if (effect === "write" || effect === "irreversible") {
            const hold = this.deps.store.holdOver(run);
            if (hold !== undefined) {
              throw new DeniedError(
                `the run is on hold (${String(hold.id)}): "${name}" ${effect === "write" ? "writes" : "cannot be undone"}, and is refused until the hold is released`,
              );
            }
          }
        }
        checkVisible(name, input);
      } catch (error) {
        if (error instanceof DeniedError) {
          await this.emitStepStarted({
            run,
            key,
            attempt,
            action: name,
            input: jsonInput,
            inputHash: stepInputHash(name, jsonInput),
            operationId,
            ...(effect === undefined ? {} : { effect }),
            ...(recovery === undefined ? {} : { recovery }),
            ...(phase === undefined ? {} : { phase }),
            ...(branch === undefined ? {} : { branch }),
          });
          await this.emitStepSettled(run, key, attempt, {
            status: "denied",
            reason: error.reason,
            ...(error.denied === undefined
              ? {}
              : {
                  denied: {
                    grant: String(error.denied.grant),
                    missing: error.denied.missing,
                    ...(error.denied.record === undefined ? {} : { record: String(error.denied.record) }),
                  },
                }),
          });
          lastDeniedStep = { key, attempt };
          throw pausesRun(error);
        }
        throw error;
      }

      // Emit StepStarted before executing the action (for hold inFlight & crash recovery).
      if (cached.prior === undefined || cached.prior.attempt !== attempt) {
        await this.emitStepStarted({
          run,
          key,
          attempt,
          action: name,
          input: jsonInput,
          inputHash: stepInputHash(name, jsonInput),
          operationId,
          ...(effect === undefined ? {} : { effect }),
          ...(recovery === undefined ? {} : { recovery }),
          ...(phase === undefined ? {} : { phase }),
          ...(branch === undefined ? {} : { branch }),
        });
      }

      // Reset per-session live event observation before starting a live turn on an existing session.
      let targetSessionRef: string | undefined;
      if ((isSessionTurnAction(name) || name === "session.turn-send") && input !== null && typeof input === "object" && "session" in input) {
        const rawSess = (input as { session?: unknown }).session;
        const resolved =
          typeof rawSess === "string"
            ? (this.deps.store.sessionByRefOrId(rawSess)?.ref ?? rawSess)
            : typeof rawSess === "object" && rawSess !== null && "harness" in rawSess && "native" in rawSess
              ? `${String((rawSess as { harness: unknown }).harness)} ${String((rawSess as { native: unknown }).native)}`
              : undefined;
        if (resolved !== undefined) {
          targetSessionRef = resolved;
          this.resetSessionObservation(resolved);
        }
      }

      const controller = new AbortController();
      abortMap.set(key, controller);
      try {
        const callApi = async (): Promise<unknown> => {
          if (opts.readRecords === true) {
            const rawQuery = (input ?? {}) as Record<string, unknown>;
            const hasLimit = rawQuery["limit"] !== undefined;
            const hasTail = rawQuery["tail"] !== undefined;
            const hasCursor = rawQuery["cursor"] !== undefined;
            const hasId = rawQuery["id"] !== undefined;
            if (!hasLimit && !hasTail && !hasCursor && !hasId) {
              const allRecords: unknown[] = [];
              let from = typeof rawQuery["from"] === "number" ? rawQuery["from"] : 0;
              let lastNext = from;
              for (;;) {
                const page = (await this.deps.api.call(
                  target,
                  { ...rawQuery, from, limit: 200, detail: "record" },
                  {
                    as: principal,
                    operationId,
                    ...(opts.reason === undefined ? {} : { reason: opts.reason }),
                    signal: controller.signal,
                  },
                )) as { records: unknown[]; next: number; hasMore?: boolean };
                allRecords.push(...page.records);
                lastNext = page.next;
                if (page.hasMore !== true) break;
                from = page.next;
              }
              return { records: allRecords, next: lastNext };
            }
            const nextQuery = {
              ...rawQuery,
              ...(!hasTail && !hasCursor && !hasId && rawQuery["from"] === undefined ? { from: 0 } : {}),
              detail: "record",
            };
            return this.deps.api.call(target, nextQuery, {
              as: principal,
              operationId,
              ...(opts.reason === undefined ? {} : { reason: opts.reason }),
              signal: controller.signal,
            });
          }
          return this.deps.api.call(target, input ?? {}, {
            as: principal,
            operationId,
            ...(opts.reason === undefined ? {} : { reason: opts.reason }),
            signal: controller.signal,
          });
        };
        const runningCall = callApi();
        let onAbort: (() => void) | undefined;
        const abortPromise = new Promise<never>((_, reject) => {
          if (controller.signal.aborted) {
            reject(controller.signal.reason ?? new Error("step aborted"));
            return;
          }
          onAbort = () => reject(controller.signal.reason ?? new Error("step aborted"));
          controller.signal.addEventListener("abort", onAbort, { once: true });
        });
        let value: unknown;
        try {
          value = await Promise.race([runningCall, abortPromise]);
        } catch (raceError) {
          void runningCall.catch(() => undefined);
          throw raceError;
        } finally {
          if (onAbort !== undefined) controller.signal.removeEventListener("abort", onAbort);
        }
        let resource: StepResource | undefined;
        if (name === "session.start" || name.startsWith("session.start.")) {
          const parsed = StartedSessionOut.safeParse(value);
          if (parsed.success) {
            resource = { kind: "session", id: parsed.data.session, ref: parsed.data.ref };
          } else {
            const byOp = this.deps.store.sessionByOperation(operationId, true);
            if (byOp !== undefined) resource = { kind: "session", id: byOp.id, ref: byOp.ref };
          }
        }
        if (this.closed) throw new Error("host closing");
        const observedSessionRef =
          resource?.kind === "session"
            ? resource.ref
            : targetSessionRef ?? this.deps.store.sessionByOperation(operationId, true)?.ref;
        const rawPrompt =
          input !== null && typeof input === "object" && "prompt" in input
            ? (input as { prompt?: unknown }).prompt
            : undefined;
        const hasPrompt = typeof rawPrompt === "string" ? rawPrompt.trim().length > 0 : rawPrompt !== undefined;
        const mutated = this.isStepMutating({
          action: name,
          ...(effect === undefined ? {} : { effect }),
          ...(observedSessionRef === undefined ? {} : { sessionRef: observedSessionRef }),
          isAgent: opts.agent === true,
          hasPrompt,
        });
        await this.emitStepSettled(run, key, attempt, outcomeToRecord(value, this.deps.api.artifacts), resource, undefined, mutated);
        return value;
      } catch (error) {
        if (this.closed) throw error;
        if (controller.signal.aborted) {
          const why = controller.signal.reason;
          if (why instanceof StepCancelled) {
            if (this.deps.store.get(run)?.steps.get(key)?.outcome === undefined) {
              await this.emitStepSettled(run, key, attempt, { status: "cancelled", reason: why.reason });
            }
            throw why;
          }
          throw error;
        }
        if (error instanceof DeniedError) {
          await this.emitStepSettled(run, key, attempt, {
            status: "denied",
            reason: error.reason,
            ...(error.denied === undefined
              ? {}
              : {
                  denied: {
                    grant: String(error.denied.grant),
                    missing: error.denied.missing,
                    ...(error.denied.record === undefined ? {} : { record: String(error.denied.record) }),
                  },
                }),
          });
          lastDeniedStep = { key, attempt };
          throw pausesRun(error);
        }
        if (error instanceof CatchableError) {
          throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        const errorName = error instanceof Error ? error.name : undefined;
        await this.emitStepSettled(run, key, attempt, {
          status: "failed",
          error: message,
          ...(errorName === undefined ? {} : { errorName }),
          effectPossible: effectPossibleAfter(error),
        });
        stepFailed = true;
        pausedStep ??= { key, attempt, reason: message, choices: ["retry", "skip", "cancel"] };
        throw pausesRun(error);
      } finally {
        if (abortMap.get(key) === controller) abortMap.delete(key);
      }
    };

    const executeSessionOperationCall = async (
      req: CallRequest,
      name: string,
      input: unknown,
      jsonInput: JsonValue,
      attempt: number,
      operationId: OperationId,
      classified: ClassifiedSessionOperation,
      effect: Effect | undefined,
      recovery: Recovery | undefined,
      reason: string | undefined,
    ): Promise<unknown> => {
      const { key, phase, branch, markWaiting } = req;
      // Authorize (including hold, visibility, and ask rules) before writing any wait descriptor.
      try {
        await authorizeStep(key, "call", name, {
          input,
          ...(reason === undefined ? {} : { reason }),
        });
        checkVisible(name, input);
      } catch (error) {
        if (error instanceof DeniedError) {
          await this.emitStepStarted({
            run,
            key,
            attempt,
            action: name,
            input: jsonInput,
            inputHash: stepInputHash(name, jsonInput),
            operationId,
            ...(effect === undefined ? {} : { effect }),
            ...(recovery === undefined ? {} : { recovery }),
            ...(phase === undefined ? {} : { phase }),
            ...(branch === undefined ? {} : { branch }),
          });
          await this.emitStepSettled(run, key, attempt, {
            status: "denied",
            reason: error.reason,
            ...(error.denied === undefined
              ? {}
              : {
                  denied: {
                    grant: String(error.denied.grant),
                    missing: error.denied.missing,
                    ...(error.denied.record === undefined ? {} : { record: String(error.denied.record) }),
                  },
                }),
          });
          lastDeniedStep = { key, attempt };
          throw pausesRun(error);
        }
        throw error;
      }

      const op = deriveWorkflowSessionOpId(run, key, operationId);
      const digest = sessionOperationDigest(name, input);
      const curRunState = this.deps.store.get(run);
      const deadline = curRunState?.deadline;
      const waitSpec: SessionOperationWaitSpec = {
        kind: "session_operation",
        op,
        digest,
        action: name,
        until: classified.until,
        ...(deadline === undefined ? {} : { deadline }),
      };

      // Write order: place durable wait descriptor in the FIRST `StepStarted` before preparing intent.
      await this.emitStepStarted({
        run,
        key,
        attempt,
        action: name,
        input: jsonInput,
        inputHash: stepInputHash(name, jsonInput),
        operationId,
        ...(effect === undefined ? {} : { effect }),
        ...(recovery === undefined ? {} : { recovery }),
        ...(phase === undefined ? {} : { phase }),
        ...(branch === undefined ? {} : { branch }),
        wait: waitSpec,
      });

      // Reset per-session live event observation before starting a live turn on an existing session.
      if (input !== null && typeof input === "object" && "session" in input) {
        const rawSess = (input as { session?: unknown }).session;
        const resolved =
          typeof rawSess === "string"
            ? (this.deps.store.sessionByRefOrId(rawSess)?.ref ?? rawSess)
            : typeof rawSess === "object" && rawSess !== null && "harness" in rawSess && "native" in rawSess
              ? `${String((rawSess as { harness: unknown }).harness)} ${String((rawSess as { native: unknown }).native)}`
              : undefined;
        if (resolved !== undefined) this.resetSessionObservation(resolved);
      }

      const originLabel = curRunState?.requested.label ?? curRunState?.requested.workflow;
      let prepared: Awaited<ReturnType<typeof prepareSessionOperation>>;
      try {
        prepared = await prepareSessionOperation(this.deps.api, {
          op,
          action: name,
          input: input ?? {},
          digest,
          until: classified.until,
          ...(deadline === undefined ? {} : { deadline }),
          run,
          step: key,
          ...(classified.grantTarget === undefined ? {} : { grantTarget: classified.grantTarget }),
          ...(originLabel === undefined ? {} : { originLabel }),
        });
      } catch (error) {
        if (error instanceof DeniedError) {
          await this.emitStepSettled(run, key, attempt, {
            status: "denied",
            reason: error.reason,
          });
          lastDeniedStep = { key, attempt };
          throw pausesRun(error);
        }
        const message = error instanceof Error ? error.message : String(error);
        const errorName = error instanceof Error ? error.name : undefined;
        await this.emitStepSettled(run, key, attempt, {
          status: "failed",
          error: message,
          ...(errorName === undefined ? {} : { errorName }),
          effectPossible: false,
        });
        stepFailed = true;
        pausedStep ??= { key, attempt, reason: message, choices: ["retry", "skip", "cancel"] };
        throw pausesRun(error);
      }

      const waitPromise = registerWarmWait(key, markWaiting, attempt);
      this.registerSessionOpWait({ run, key, attempt, wait: waitSpec });

      // Re-check immediately after registering listener to close lost-wake races.
      if (
        prepared.ready ||
        this.deps.store.readyOperation(op, classified.until) !== undefined ||
        this.deps.store.cancelledOperation(op) !== undefined ||
        this.deps.store.uncertainOperation(op) !== undefined
      ) {
        void this.settleSessionOpWait(run, key, attempt, waitSpec);
      }
      return waitPromise;
    };

    /**
     * Lower a built-in `session.start.<harness>` composite into durable substeps:
     * optional worktree -> idle session.start -> parkable session.ask -> session.end -> worktree cleanup.
     * No non-repeatable outer frame spans a quota wait.
     */
    const executeAgentComposite = async (
      req: CallRequest,
      agentMeta: SessionAgentMeta,
      name: string,
      rawInput: unknown,
      jsonInput: JsonValue,
      attempt: number,
      operationId: OperationId,
      reason: string | undefined,
    ): Promise<unknown> => {
      const { key, phase, branch, markWaiting } = req;

      // 1. Authorize the wrapper action (`session.start.<harness>`) as the run principal + check visibility.
      try {
        await authorizeStep(key, "call", name, {
          input: rawInput,
          ...(reason === undefined ? {} : { reason }),
        });
        checkVisible(name, rawInput);
      } catch (error) {
        if (error instanceof DeniedError) {
          await this.emitStepStarted({
            run,
            key,
            attempt,
            action: name,
            input: jsonInput,
            inputHash: stepInputHash(name, jsonInput),
            operationId,
            effect: "write",
            recovery: "do-not-repeat",
            ...(phase === undefined ? {} : { phase }),
            ...(branch === undefined ? {} : { branch }),
          });
          await this.emitStepSettled(run, key, attempt, {
            status: "denied",
            reason: error.reason,
            ...(error.denied === undefined
              ? {}
              : {
                  denied: {
                    grant: String(error.denied.grant),
                    missing: error.denied.missing,
                    ...(error.denied.record === undefined ? {} : { record: String(error.denied.record) }),
                  },
                }),
          });
          lastDeniedStep = { key, attempt };
          throw pausesRun(error);
        }
        throw error;
      }

      // 2. Validate agent input schema, static invariants, and own harness option block before side effects.
      let parsedInput: z.output<SessionAgentMeta["inputSchema"]>;
      let answerSchema: JsonSchemaValue;
      let blocks: ReturnType<typeof validateAgentInput>["blocks"];
      try {
        parsedInput = agentMeta.inputSchema.parse(rawInput);
        const validated = validateAgentInput(agentMeta.harness, parsedInput);
        answerSchema = validated.answerSchema;
        blocks = validated.blocks;
        const blockNames = Object.keys(blocks);
        if (blockNames.length > 0) {
          const { block: own } = await this.deps.api.call(harnessGet, { name: agentMeta.harness });
          assertOwnBlock(agentMeta.harness, blockNames, own);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const errorName = error instanceof Error ? error.name : undefined;
        await this.emitStepStarted({
          run,
          key,
          attempt,
          action: name,
          input: jsonInput,
          inputHash: stepInputHash(name, jsonInput),
          operationId,
          effect: "write",
          recovery: "do-not-repeat",
          ...(phase === undefined ? {} : { phase }),
          ...(branch === undefined ? {} : { branch }),
        });
        await this.emitStepSettled(run, key, attempt, {
          status: "failed",
          error: message,
          ...(errorName === undefined ? {} : { errorName }),
          effectPossible: false,
        });
        stepFailed = true;
        pausedStep ??= { key, attempt, reason: message, choices: ["retry", "skip", "cancel"] };
        throw pausesRun(error);
      }

      const controller = new AbortController();
      abortMap.set(key, controller);
      try {
        // Phase 1: optional worktree creation (recovers via Git reservation identity on replay).
        let worktree: { id: string; path: string; branch: string } | undefined;
        const wtInput = buildAgentWorktreeInput(parsedInput);
        if (wtInput !== undefined) {
          const wtKey = agentPhaseKey(key, attempt, "worktree");
          const wtOp = agentPhaseOpId(operationId, "worktree");
          const existingWt = this.deps.store.get(run)?.steps.get(wtKey);
          if (existingWt?.outcome?.status === "completed") {
            worktree = storedStepValue(existingWt.outcome, this.deps.api.artifacts) as { id: string; path: string; branch: string };
          } else {
            if (existingWt === undefined) {
              await this.emitStepStarted({
                run,
                key: wtKey,
                attempt: 1,
                action: gitWorktreeCreate.name,
                input: jsonOf(wtInput),
                inputHash: stepInputHash(gitWorktreeCreate.name, jsonOf(wtInput)),
                operationId: wtOp,
                effect: "write",
                recovery: "repeat",
                ...(phase === undefined ? {} : { phase }),
                ...(branch === undefined ? {} : { branch }),
              });
            }
            const created = await this.deps.api.call(
              delegatedAgentSubstep(gitWorktreeCreate, principal),
              wtInput,
              { operationId: wtOp, signal: controller.signal },
            );
            worktree = { id: created.id, path: created.path, branch: created.branch };
            await this.emitStepSettled(run, wtKey, 1, outcomeToRecord(worktree, this.deps.api.artifacts));
          }
        }

        // Phase 2: idle session.start (`prompt: ""` consumes zero quota slots).
        //
        // A call that carries a prompt does not start its session here: the start rides on the
        // quota-gated ask, and the harness process is made when that operation is admitted. Until
        // then the branch holds no process at all, so a fan-out wider than the pool waits in the
        // queue instead of keeping one idle harness per branch in memory.
        const promptless = parsedInput.prompt === undefined;
        const cwd = worktree?.path ?? parsedInput.cwd;
        const startKey = agentPhaseKey(key, attempt, "start");
        const startOp = agentPhaseOpId(operationId, "start");
        const existingStart = this.deps.store.get(run)?.steps.get(startKey);
        let started: z.output<typeof sessionStart.output> | undefined;
        if (existingStart?.outcome?.status === "completed") {
          started = storedStepValue(existingStart.outcome, this.deps.api.artifacts) as z.output<typeof sessionStart.output>;
        } else if (promptless) {
          // Crash recovery: do not replay an unknown session create.
          const recoveredSession = this.deps.store.sessionByOperation(startOp, true);
          if (recoveredSession !== undefined) {
            started = { session: recoveredSession.id as z.output<typeof sessionStart.output>["session"], ref: recoveredSession.ref };
            if (existingStart === undefined) {
              await this.emitStepStarted({
                run,
                key: startKey,
                attempt: 1,
                action: "workflow.agent.start",
                input: jsonOf({ harness: agentMeta.harness, prompt: "" }),
                inputHash: stepInputHash("workflow.agent.start", jsonOf({ harness: agentMeta.harness, prompt: "" })),
                operationId: startOp,
                effect: "write",
                recovery: "do-not-repeat",
                ...(phase === undefined ? {} : { phase }),
                ...(branch === undefined ? {} : { branch }),
              });
            }
            await this.emitStepSettled(run, startKey, 1, outcomeToRecord(started, this.deps.api.artifacts), {
              kind: "session",
              id: started.session,
              ref: started.ref,
            });
          } else if (existingStart !== undefined && this.deps.store.hasStartReservationForOperation(startOp)) {
            const unknownReason = `session create for step "${key}" (${name}) was interrupted after reservation`;
            await this.emitStepStarted({
              run,
              key,
              attempt,
              action: name,
              input: jsonInput,
              inputHash: stepInputHash(name, jsonInput),
              operationId,
              effect: "write",
              recovery: "do-not-repeat",
              ...(phase === undefined ? {} : { phase }),
              ...(branch === undefined ? {} : { branch }),
            });
            await this.emitStepSettled(run, key, attempt, { status: "unknown", reason: unknownReason });
            stepFailed = true;
            pausedStep ??= { key, attempt, reason: unknownReason, choices: ["retry", "skip", "cancel"] };
            throw pausesRun(new Error(unknownReason));
          } else {
            const startInput = buildAgentStartInput(agentMeta.harness, parsedInput, cwd, blocks);
            if (existingStart === undefined) {
              await this.emitStepStarted({
                run,
                key: startKey,
                attempt: 1,
                action: "workflow.agent.start",
                input: jsonOf(startInput),
                inputHash: stepInputHash("workflow.agent.start", jsonOf(startInput)),
                operationId: startOp,
                effect: "write",
                recovery: "do-not-repeat",
                ...(phase === undefined ? {} : { phase }),
                ...(branch === undefined ? {} : { branch }),
              });
            }
            started = await this.deps.api.call(
              delegatedAgentSubstep(sessionStart, principal),
              startInput,
              { operationId: startOp, signal: controller.signal },
            );
            await this.emitStepSettled(run, startKey, 1, outcomeToRecord(started, this.deps.api.artifacts), {
              kind: "session",
              id: started.session,
              ref: started.ref,
            });
          }
        }

        const sessionResource: StepResource | undefined =
          started === undefined ? undefined : { kind: "session", id: started.session, ref: started.ref };

        // Prompt-less branch: return the open session (and worktree if created) without quota wait.
        if (parsedInput.prompt === undefined) {
          if (started === undefined) throw new Error(`the agent call "${name}" was not given a session to return`);
          const openResult = worktree === undefined ? started : { ...started, worktree };
          await this.emitStepStarted({
            run,
            key,
            attempt,
            action: name,
            input: jsonInput,
            inputHash: stepInputHash(name, jsonInput),
            operationId,
            effect: "write",
            recovery: "do-not-repeat",
            ...(phase === undefined ? {} : { phase }),
            ...(branch === undefined ? {} : { branch }),
            resource: sessionResource,
          });
          await this.emitStepSettled(run, key, attempt, outcomeToRecord(openResult, this.deps.api.artifacts), sessionResource, undefined, false);
          return openResult;
        }

        // Phase 3 (quota-gated, parkable): submit durable `session.ask` via runner port and cold-park.
        // The session the ask is for exists already when this attempt replayed a start; otherwise it
        // is started by the operation itself, once the operation holds the capacity to run the turn.
        const askInput =
          started === undefined
            ? {
                harness: agentMeta.harness,
                prompt: parsedInput.prompt,
                schema: answerSchema,
                start: buildAgentStartInput(agentMeta.harness, parsedInput, cwd, blocks),
              }
            : {
                session: started.session,
                prompt: parsedInput.prompt,
                schema: answerSchema,
              };
        const askOp = deriveWorkflowSessionOpId(run, key, operationId, "ask");
        const askDigest = sessionOperationDigest(sessionAsk.name, askInput);
        const curRunState = this.deps.store.get(run);
        const deadline = curRunState?.deadline;
        const waitSpec: SessionOperationWaitSpec = {
          kind: "session_operation",
          op: askOp,
          digest: askDigest,
          action: sessionAsk.name,
          until: "answer",
          ...(deadline === undefined ? {} : { deadline }),
        };

        if (started !== undefined) this.resetSessionObservation(started.ref);

        // Root wrapper step starts WITH the parkable wait descriptor (no non-repeatable outer frame spans the wait).
        await this.emitStepStarted({
          run,
          key,
          attempt,
          action: name,
          input: jsonInput,
          inputHash: stepInputHash(name, jsonInput),
          operationId,
          effect: "write",
          recovery: "do-not-repeat",
          ...(phase === undefined ? {} : { phase }),
          ...(branch === undefined ? {} : { branch }),
          wait: waitSpec,
          ...(sessionResource === undefined ? {} : { resource: sessionResource }),
        });

        const originLabel = curRunState?.requested.label ?? curRunState?.requested.workflow;
        const prepared = await prepareSessionOperation(this.deps.api, {
          op: askOp,
          action: sessionAsk.name,
          input: askInput,
          digest: askDigest,
          until: "answer",
          ...(deadline === undefined ? {} : { deadline }),
          run,
          step: key,
          grantAction: name,
          grantTarget: agentMeta.harness,
          ...(originLabel === undefined ? {} : { originLabel }),
        });

        const waitPromise = registerWarmWait(key, markWaiting, attempt);
        this.registerSessionOpWait({ run, key, attempt, wait: waitSpec });

        if (
          prepared.ready ||
          this.deps.store.readyOperation(askOp, "answer") !== undefined ||
          this.deps.store.cancelledOperation(askOp) !== undefined ||
          this.deps.store.uncertainOperation(askOp) !== undefined
        ) {
          void this.settleSessionOpWait(run, key, attempt, waitSpec);
        }
        return waitPromise;
      } catch (error) {
        if (this.closed) throw error;
        if (controller.signal.aborted) {
          const why = controller.signal.reason;
          if (why instanceof StepCancelled) {
            if (this.deps.store.get(run)?.steps.get(key)?.outcome === undefined) {
              await this.emitStepSettled(run, key, attempt, { status: "cancelled", reason: why.reason });
            }
            throw why;
          }
          throw error;
        }
        if (error instanceof DeniedError) {
          if (this.deps.store.get(run)?.steps.get(key) === undefined) {
            await this.emitStepStarted({
              run,
              key,
              attempt,
              action: name,
              input: jsonInput,
              inputHash: stepInputHash(name, jsonInput),
              operationId,
              effect: "write",
              recovery: "do-not-repeat",
              ...(phase === undefined ? {} : { phase }),
              ...(branch === undefined ? {} : { branch }),
            });
          }
          if (this.deps.store.get(run)?.steps.get(key)?.outcome === undefined) {
            await this.emitStepSettled(run, key, attempt, { status: "denied", reason: error.reason });
          }
          lastDeniedStep = { key, attempt };
          throw pausesRun(error);
        }
        if (error instanceof CatchableError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        const errorName = error instanceof Error ? error.name : undefined;
        if (this.deps.store.get(run)?.steps.get(key) === undefined) {
          await this.emitStepStarted({
            run,
            key,
            attempt,
            action: name,
            input: jsonInput,
            inputHash: stepInputHash(name, jsonInput),
            operationId,
            effect: "write",
            recovery: "do-not-repeat",
            ...(phase === undefined ? {} : { phase }),
            ...(branch === undefined ? {} : { branch }),
          });
        }
        if (this.deps.store.get(run)?.steps.get(key)?.outcome === undefined) {
          await this.emitStepSettled(run, key, attempt, {
            status: "failed",
            error: message,
            ...(errorName === undefined ? {} : { errorName }),
            effectPossible: effectPossibleAfter(error),
          });
        }
        stepFailed = true;
        pausedStep ??= { key, attempt, reason: message, choices: ["retry", "skip", "cancel"] };
        throw pausesRun(error);
      } finally {
        if (abortMap.get(key) === controller) abortMap.delete(key);
      }
    };

    const executeFlowCall = async (
      req: CallRequest,
      name: string,
      input: unknown,
      jsonInput: JsonValue,
      attempt: number,
      operationId: OperationId,
      prior: StepAttemptState | undefined,
      adopted: StepWaitSpec | undefined,
    ): Promise<unknown> => {
      const { key, phase, branch, markWaiting } = req;
      try {
        await authorizeStep(key, "call", name, { input });
      } catch (error) {
        if (error instanceof DeniedError) {
          await this.emitStepStarted({
            run,
            key,
            attempt,
            action: name,
            input: jsonInput,
            inputHash: stepInputHash(name, jsonInput),
            operationId,
            effect: "record",
            recovery: "do-not-repeat",
            ...(phase === undefined ? {} : { phase }),
            ...(branch === undefined ? {} : { branch }),
          });
          await this.emitStepSettled(run, key, attempt, { status: "denied", reason: error.reason });
          lastDeniedStep = { key, attempt };
          throw pausesRun(error);
        }
        throw error;
      }

      let childRun: RunId;
      if (adopted?.kind === "child_run") {
        childRun = adopted.childRun;
      } else if (prior?.resource?.kind === "child_run") {
        // Retry after child paused on error: reuse existing child instead of creating a duplicate!
        const existingChild = this.deps.store.followSuperseded(prior.resource.id);
        const childState = this.deps.store.get(existingChild);
        if (childState !== undefined && childState.finished?.outcome.status !== "cancelled" && childState.finished?.outcome.status !== "failed") {
          childRun = existingChild;
        } else {
          childRun = await this.deps.startChildFlow({
            workflowId: name.slice("flow.".length),
            input: input ?? {},
            callerRun: run,
            stepKey: key,
            operationId,
          });
        }
      } else {
        try {
          childRun = await this.deps.startChildFlow({
            workflowId: name.slice("flow.".length),
            input: input ?? {},
            callerRun: run,
            stepKey: key,
            operationId,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const errorName = error instanceof Error ? error.name : undefined;
          await this.emitStepStarted({
            run,
            key,
            attempt,
            action: name,
            input: jsonInput,
            inputHash: stepInputHash(name, jsonInput),
            operationId,
            effect: "record",
            recovery: "do-not-repeat",
            ...(phase === undefined ? {} : { phase }),
            ...(branch === undefined ? {} : { branch }),
          });
          await this.emitStepSettled(run, key, attempt, {
            status: "failed",
            error: message,
            ...(errorName === undefined ? {} : { errorName }),
            effectPossible: false,
          });
          stepFailed = true;
          pausedStep ??= { key, attempt, reason: message, choices: ["retry", "skip", "cancel"] };
          throw pausesRun(error);
        }
      }

      const waitSpec: StepWaitSpec = { kind: "child_run", childRun };
      const resource: StepResource = { kind: "child_run", id: childRun };
      await this.emitStepStarted({
        run,
        key,
        attempt,
        action: name,
        input: jsonInput,
        inputHash: stepInputHash(name, jsonInput),
        operationId,
        effect: "record",
        recovery: "do-not-repeat",
        ...(phase === undefined ? {} : { phase }),
        ...(branch === undefined ? {} : { branch }),
        wait: waitSpec,
        resource,
      });

      const target = this.deps.store.followSuperseded(childRun);
      const childState = this.deps.store.get(target);
      if (childState?.finished !== undefined || childState?.paused !== undefined) {
        await this.settleChildRunWait(run, key, attempt, target);
        const settled = this.deps.store.get(run)?.steps.get(key)?.outcome;
        if (settled !== undefined) return replayOutcome(key, settled);
      }

      const waitPromise = registerWarmWait(key, markWaiting);
      this.registerChildRunWait({ run, key, attempt, childRun: target });
      return waitPromise;
    };

    const executeSessionTurnWait = async (
      req: CallRequest,
      input: unknown,
      jsonInput: JsonValue,
      attempt: number,
      operationId: OperationId,
      recompute: boolean,
    ): Promise<unknown> => {
      const { key, phase, branch, markWaiting } = req;
      try {
        await authorizeStep(key, "call", sessionTurnWait.name, { input });
      } catch (error) {
        if (error instanceof DeniedError) {
          lastDeniedStep = { key, attempt };
          throw pausesRun(error);
        }
        throw error;
      }

      const parsed = sessionTurnWait.input.safeParse(input);
      if (!parsed.success) {
        return this.deps.api.call(sessionTurnWait, input as never, { as: principal, operationId });
      }
      const { session, operation, turn, timeoutMs } = parsed.data;
      const targetSession = typeof session === "object" ? `${session.harness} ${session.native}` : session;
      const sessState = this.deps.store.sessionByRefOrId(targetSession);
      // Verify the tracked send exists and belongs to this run; otherwise let `sessions` produce its refusal or ergonomic wait.
      if (operation === undefined || sessState === undefined || (sessState.ownerRun !== undefined && sessState.ownerRun !== run) || !this.hasAcceptedTrackedSend(sessState.ref, operation, turn)) {
        return this.deps.api.call(sessionTurnWait, input as never, { as: principal, operationId });
      }

      const wakeAt =
        timeoutMs === undefined
          ? undefined
          : endOf(await clockStep(`${key}~now`, { after: req.after === true, recompute }), timeoutMs);
      const waitSpec: StepWaitSpec = {
        kind: "session_turn",
        session: sessState.ref,
        operation,
        ...(turn === undefined ? {} : { turn }),
        ...(wakeAt === undefined ? {} : { wakeAt }),
      };

      await this.emitStepStarted({
        run,
        key,
        attempt,
        action: sessionTurnWait.name,
        input: jsonInput,
        inputHash: stepInputHash(sessionTurnWait.name, jsonInput),
        operationId,
        effect: "read",
        recovery: "repeat",
        ...(phase === undefined ? {} : { phase }),
        ...(branch === undefined ? {} : { branch }),
        wait: waitSpec,
      });

      const already = this.deps.store.settledTurn(sessState.ref, operation);
      if (already !== undefined) {
        await this.emitStepSettled(run, key, attempt, outcomeToRecord(already, this.deps.api.artifacts));
        return already;
      }
      if (wakeAt !== undefined && wakeAt <= this.clockNow()) {
        const timed = { status: "timed-out" as const };
        await this.emitStepSettled(run, key, attempt, { status: "completed", value: timed });
        return timed;
      }

      const waitPromise = registerWarmWait(key, markWaiting);
      this.registerTurnWait({ run, key, attempt, session: sessState.ref, operation }, wakeAt);
      return waitPromise;
    };

    const executeSessionTurnWaitMany = async (
      req: CallRequest,
      input: unknown,
      jsonInput: JsonValue,
      attempt: number,
      operationId: OperationId,
      recompute: boolean,
    ): Promise<unknown> => {
      const { key, phase, branch, markWaiting } = req;
      try {
        await authorizeStep(key, "call", sessionTurnWaitMany.name, { input });
      } catch (error) {
        if (error instanceof DeniedError) {
          lastDeniedStep = { key, attempt };
          throw pausesRun(error);
        }
        throw error;
      }

      const parsed = sessionTurnWaitMany.input.safeParse(input);
      if (!parsed.success) {
        return this.deps.api.call(sessionTurnWaitMany, input as never, { as: principal, operationId });
      }
      const { handles, until, timeoutMs } = parsed.data;
      const resolvedHandles: Array<{ session: string; ref: string; operation: string; turn?: number }> = [];
      for (const h of handles) {
        const sessState = this.deps.store.sessionByRefOrId(h.session);
        if (sessState === undefined || (sessState.ownerRun !== undefined && sessState.ownerRun !== run) || !this.hasAcceptedTrackedSend(sessState.ref, h.operation, h.turn)) {
          return this.deps.api.call(sessionTurnWaitMany, input as never, { as: principal, operationId });
        }
        resolvedHandles.push({ session: h.session, ref: sessState.ref, operation: h.operation, ...(h.turn === undefined ? {} : { turn: h.turn }) });
      }

      const wakeAt =
        timeoutMs === undefined
          ? undefined
          : endOf(await clockStep(`${key}~now`, { after: req.after === true, recompute }), timeoutMs);
      const waitSpec: StepWaitSpec = {
        kind: "session_turns",
        handles: handles.map((h) => ({ session: h.session, operation: h.operation, ...(h.turn === undefined ? {} : { turn: h.turn }) })),
        until,
        ...(wakeAt === undefined ? {} : { wakeAt }),
      };

      await this.emitStepStarted({
        run,
        key,
        attempt,
        action: sessionTurnWaitMany.name,
        input: jsonInput,
        inputHash: stepInputHash(sessionTurnWaitMany.name, jsonInput),
        operationId,
        effect: "read",
        recovery: "repeat",
        ...(phase === undefined ? {} : { phase }),
        ...(branch === undefined ? {} : { branch }),
        wait: waitSpec,
      });

      const already = this.evaluateTurnsWait(resolvedHandles, until);
      if (already !== undefined) {
        await this.emitStepSettled(run, key, attempt, outcomeToRecord(already, this.deps.api.artifacts));
        return already;
      }
      if (wakeAt !== undefined && wakeAt <= this.clockNow()) {
        const timed = this.buildTurnsResult(resolvedHandles, true);
        await this.emitStepSettled(run, key, attempt, outcomeToRecord(timed, this.deps.api.artifacts));
        return timed;
      }

      const waitPromise = registerWarmWait(key, markWaiting);
      this.registerTurnsWait({ run, key, attempt, handles: resolvedHandles, until }, wakeAt);
      return waitPromise;
    };

    const handleScriptCall = async (req: CallRequest): Promise<unknown> => {
      await notes;
      const { key, phase, branch, request, markWaiting } = req;

      if (phase !== undefined && titles.includes(phase)) {
        await this.deps.api.emit(StepPhase, { run, key, phase }, { id: recordId(`${run}/step-phase/${key}`) });
      }

      switch (request.op) {
        case "agent": {
          const target = this.deps.actionFor(request.input.harness);
          if (target === undefined) {
            const err = new Error(`no agent action is configured for "${this.deps.actionNameOf(request.input.harness)}"`);
            stepFailed = true;
            pausedStep ??= { key, attempt: 1, reason: err.message, choices: ["retry", "skip", "cancel"] };
            throw pausesRun(err);
          }
          return executeActionCall(req, target, String(target.name), request.input, {
            agent: request.input.prompt !== undefined,
          });
        }

        case "call":
          return executeActionCall(req, actionName(request.action), request.action, request.input, {
            ...(request.reason === undefined ? {} : { reason: request.reason }),
          });

        case "sleep": {
          const inputJson = jsonOf({ ms: request.ms });
          const cached = await resolveCachedOrAmend(req, { key, action: SLEEP_NAME, input: inputJson });
          if (cached.hit) return cached.promise;

          if (!(await awaitManualBoundary(markWaiting))) return null;
          const startAt = await clockStep(`${key}~now`, { after: req.after === true, recompute: cached.recompute });
          const wakeAt = endOf(startAt, request.ms);
          const attempt = cached.attempt;
          const operationId = stepOpId(run, key, attempt);

          await this.emitStepStarted({
            run,
            key,
            attempt,
            action: SLEEP_NAME,
            input: inputJson,
            inputHash: stepInputHash(SLEEP_NAME, inputJson),
            operationId,
            effect: "read",
            recovery: "repeat",
            ...(phase === undefined ? {} : { phase }),
            ...(branch === undefined ? {} : { branch }),
            wait: { kind: "timer", wakeAt },
          });

          if (wakeAt <= this.clockNow()) {
            await this.emitStepSettled(run, key, attempt, { status: "completed", value: null });
            return null;
          }
          const waitPromise = registerWarmWait(key, markWaiting);
          this.armTimer(this.slotKey(run, key), wakeAt, () => {
            void this.settleWait(run, key, attempt, { status: "completed", value: null });
          });
          return waitPromise;
        }

        case "wait": {
          referenced(request.type, request.version);
          const asked = jsonOf({ type: request.type, filter: request.filter ?? null });
          const cached = await resolveCachedOrAmend(req, { key, action: WAIT_NAME, input: asked });
          if (cached.hit) return cached.promise;

          if (!(await awaitManualBoundary(markWaiting))) return null;
          try {
            await authorizeStep(key, "call", RECORDS_READ, { read: true });
          } catch (error) {
            if (error instanceof DeniedError) {
              lastDeniedStep = { key, attempt: cached.attempt };
              throw pausesRun(error);
            }
            throw error;
          }

          const attempt = cached.attempt;
          const operationId = stepOpId(run, key, attempt);
          const since = request.from ?? this.journal().last();
          const wakeAt =
            request.timeoutMs === undefined
              ? undefined
              : endOf(await clockStep(`${key}~now`, { after: req.after === true, recompute: cached.recompute }), request.timeoutMs);

          const waitSpec: StepWaitSpec = {
            kind: "record",
            type: request.type,
            ...(request.filter === undefined ? {} : { filter: request.filter }),
            since,
            ...(wakeAt === undefined ? {} : { wakeAt }),
          };

          await this.emitStepStarted({
            run,
            key,
            attempt,
            action: WAIT_NAME,
            input: asked,
            inputHash: stepInputHash(WAIT_NAME, asked),
            operationId,
            effect: "read",
            recovery: "repeat",
            ...(phase === undefined ? {} : { phase }),
            ...(branch === undefined ? {} : { branch }),
            wait: waitSpec,
          });

          const found = this.findMatchingRecord(request.type, request.filter, since);
          if (found !== undefined) {
            const val = { data: found.data, at: found.seq };
            await this.emitStepSettled(run, key, attempt, outcomeToRecord(val, this.deps.api.artifacts));
            return val;
          }
          if (wakeAt !== undefined && wakeAt <= this.clockNow()) {
            const timed = { timedOut: true as const };
            await this.emitStepSettled(run, key, attempt, { status: "completed", value: timed });
            return timed;
          }

          const waitPromise = registerWarmWait(key, markWaiting);
          this.registerRecordWait(
            {
              run,
              key,
              attempt,
              type: request.type,
              ...(request.filter === undefined ? {} : { filter: request.filter }),
              since,
            },
            wakeAt,
          );
          // Re-check once after registering in case a record landed between StepStarted and register.
          const raceFound = this.findMatchingRecord(request.type, request.filter, since);
          if (raceFound !== undefined) {
            this.removeWaitIndexFor(run, key);
            this.clearTimer(this.slotKey(run, key));
            void this.settleWait(run, key, attempt, outcomeToRecord({ data: raceFound.data, at: raceFound.seq }, this.deps.api.artifacts));
          }
          return waitPromise;
        }

        case "wait-any": {
          const needsRecordRead = request.sources.some((s) => s.kind === "event" || s.kind === "message");
          for (const src of request.sources) {
            if (src.kind === "event") referenced(src.type, src.version);
          }
          const asked = jsonOf({ sources: request.sources });
          const cached = await resolveCachedOrAmend(req, { key, action: WAIT_ANY_NAME, input: asked });
          if (cached.hit) return cached.promise;

          if (!(await awaitManualBoundary(markWaiting))) return null;
          if (needsRecordRead) {
            try {
              await authorizeStep(key, "call", RECORDS_READ, { read: true });
            } catch (error) {
              if (error instanceof DeniedError) {
                lastDeniedStep = { key, attempt: cached.attempt };
                throw pausesRun(error);
              }
              throw error;
            }
          }

          const attempt = cached.attempt;
          const operationId = stepOpId(run, key, attempt);
          const hasRelativeTimer = request.sources.some((s) => s.kind === "timer" && s.at === undefined);
          const baseNow = hasRelativeTimer
            ? await clockStep(`${key}~now`, { after: req.after === true, recompute: cached.recompute })
            : undefined;
          const defaultSince = this.journal().last();

          const resolvedSources: WaitAnySourceSpec[] = request.sources.map((src) => {
            const tag = src.tag === undefined ? {} : { tag: src.tag };
            switch (src.kind) {
              case "timer": {
                const wakeAt = src.at !== undefined ? src.at : endOf(baseNow ?? this.clockNow(), src.afterMs ?? 0);
                return { kind: "timer", wakeAt, ...tag };
              }
              case "event":
                return {
                  kind: "event",
                  type: src.type,
                  ...(src.version === undefined ? {} : { version: src.version }),
                  ...(src.filter === undefined ? {} : { filter: src.filter }),
                  since: src.after ?? defaultSince,
                  ...tag,
                };
              case "message":
                return {
                  kind: "message",
                  ...(src.direction === undefined ? {} : { direction: src.direction }),
                  ...(src.filter === undefined ? {} : { filter: src.filter }),
                  since: src.after ?? defaultSince,
                  ...tag,
                };
              case "request":
                return { kind: "request", requestId: src.id, ...tag };
              case "child":
                return { kind: "child", childRun: RunId.parse(src.run), ...tag };
              case "turn": {
                const ref = this.deps.store.sessionByRefOrId(src.session)?.ref ?? src.session;
                return {
                  kind: "turn",
                  session: ref,
                  operation: src.operation,
                  ...(src.turn === undefined ? {} : { turn: src.turn }),
                  ...tag,
                };
              }
            }
          });

          const groupId = `${run}:${key}:${String(attempt)}`;
          const waitSpec: StepWaitSpec = { kind: "any", groupId, sources: resolvedSources };

          await this.emitStepStarted({
            run,
            key,
            attempt,
            action: WAIT_ANY_NAME,
            input: asked,
            inputHash: stepInputHash(WAIT_ANY_NAME, asked),
            operationId,
            effect: "read",
            recovery: "repeat",
            ...(phase === undefined ? {} : { phase }),
            ...(branch === undefined ? {} : { branch }),
            wait: waitSpec,
          });

          const immediate = this.evaluateWaitAnyImmediate(resolvedSources);
          if (immediate !== undefined) {
            await this.emitStepSettled(
              run,
              key,
              attempt,
              outcomeToRecord(immediate.result, this.deps.api.artifacts),
              undefined,
              undefined,
              immediate.mutated,
            );
            return immediate.result;
          }

          const waitPromise = registerWarmWait(key, markWaiting);
          const group: WaitAnyGroupEntry = {
            run,
            key,
            attempt,
            groupId,
            sources: resolvedSources,
            settled: false,
            cleanups: [],
          };
          this.registerWaitAnyGroup(group);

          // Re-check once after registering in case a record/settlement arrived between StepStarted and register.
          const raceWinner = this.evaluateWaitAnyImmediate(resolvedSources);
          if (raceWinner !== undefined) {
            this.settleWaitAnyWinner(group, raceWinner.result, raceWinner.mutated);
          }
          return waitPromise;
        }

        case "request-create": {
          const askedInput = jsonOf({ input: request.question });
          const cached = await resolveCachedOrAmend(req, { key, action: requestCreate.name, input: askedInput });
          if (cached.hit) return cached.promise;

          if (!(await awaitManualBoundary(markWaiting))) return null;
          const attempt = cached.attempt;
          const operationId = stepOpId(run, key, attempt);
          const deadline =
            request.timeoutMs === undefined
              ? undefined
              : timestamp(endOf(await clockStep(`${key}~now`, { after: req.after === true, recompute: cached.recompute }), request.timeoutMs));

          const created = await this.deps.api.call(
            requestCreate,
            {
              to: owner,
              from: { kind: "client", id: `run:${run}` },
              question: SCRIPT_QUESTION,
              input: request.question,
              ...(deadline === undefined ? {} : { deadline }),
            },
            { operationId },
          );
          const resource: StepResource = { kind: "request", id: created.id };
          await this.emitStepStarted({
            run,
            key,
            attempt,
            action: requestCreate.name,
            input: askedInput,
            inputHash: stepInputHash(requestCreate.name, askedInput),
            operationId,
            effect: "record",
            recovery: "do-not-repeat",
            ...(phase === undefined ? {} : { phase }),
            ...(branch === undefined ? {} : { branch }),
            resource,
          });
          await this.emitStepSettled(run, key, attempt, outcomeToRecord(created, this.deps.api.artifacts), resource);
          return created;
        }

        case "request-wait": {
          const waitInput = jsonOf({ id: request.id });
          const cached = await resolveCachedOrAmend(req, { key, action: REQUEST_WAIT_NAME, input: waitInput });
          if (cached.hit) return cached.promise;

          if (!(await awaitManualBoundary(markWaiting))) return null;
          const attempt = cached.attempt;
          const operationId = stepOpId(run, key, attempt);
          const wakeAt =
            request.timeoutMs === undefined
              ? undefined
              : endOf(await clockStep(`${key}~now`, { after: req.after === true, recompute: cached.recompute }), request.timeoutMs);

          const waitSpec: StepWaitSpec = {
            kind: "request",
            requestId: request.id,
            ...(wakeAt === undefined ? {} : { wakeAt }),
          };
          await this.emitStepStarted({
            run,
            key,
            attempt,
            action: REQUEST_WAIT_NAME,
            input: waitInput,
            inputHash: stepInputHash(REQUEST_WAIT_NAME, waitInput),
            operationId,
            effect: "read",
            recovery: "repeat",
            ...(phase === undefined ? {} : { phase }),
            ...(branch === undefined ? {} : { branch }),
            wait: waitSpec,
          });

          const reqState = this.deps.store.request(request.id);
          if (reqState !== undefined && reqState.status !== "open") {
            await this.settleRequestWait(run, key, attempt, request.id);
            const settled = this.deps.store.get(run)?.steps.get(key)?.outcome;
            if (settled !== undefined) return replayOutcome(key, settled, REQUEST_WAIT_NAME);
          }
          if (wakeAt !== undefined && wakeAt <= this.clockNow()) {
            await this.settleWait(run, key, attempt, {
              status: "failed",
              error: "nobody answered the question in time",
              errorName: AskExpired.name,
              effectPossible: false,
            });
            const settled = this.deps.store.get(run)?.steps.get(key)?.outcome;
            if (settled !== undefined) return replayOutcome(key, settled, REQUEST_WAIT_NAME);
          }

          const waitPromise = registerWarmWait(key, markWaiting);
          this.registerRequestWait({ run, key, attempt, requestId: request.id }, wakeAt);
          return waitPromise;
        }

        case "ask": {
          const askedInput = jsonOf({ input: request.question });
          const cached = await resolveCachedOrAmend(req, { key, action: requestAsk.name, input: askedInput });
          if (cached.hit) return cached.promise;

          if (!(await awaitManualBoundary(markWaiting))) return null;
          const attempt = cached.attempt;
          const operationId = stepOpId(run, key, attempt);
          const deadline =
            request.timeoutMs === undefined
              ? undefined
              : timestamp(endOf(await clockStep(`${key}~now`, { after: req.after === true, recompute: cached.recompute }), request.timeoutMs));

          let requestId: string;
          if (cached.adopted?.kind === "request") {
            requestId = cached.adopted.requestId;
          } else {
            const created = await this.deps.api.call(
              requestCreate,
              {
                to: owner,
                from: { kind: "client", id: `run:${run}` },
                question: SCRIPT_QUESTION,
                input: request.question,
                ...(deadline === undefined ? {} : { deadline }),
              },
              { operationId },
            );
            requestId = created.id;
          }

          const waitSpec: StepWaitSpec = { kind: "request", requestId };
          const resource: StepResource = { kind: "request", id: requestId };
          await this.emitStepStarted({
            run,
            key,
            attempt,
            action: requestAsk.name,
            input: askedInput,
            inputHash: stepInputHash(requestAsk.name, askedInput),
            operationId,
            effect: "record",
            recovery: "do-not-repeat",
            ...(phase === undefined ? {} : { phase }),
            ...(branch === undefined ? {} : { branch }),
            wait: waitSpec,
            resource,
          });

          const reqState = this.deps.store.request(requestId);
          if (reqState !== undefined && reqState.status !== "open") {
            await this.settleRequestWait(run, key, attempt, requestId);
            const settled = this.deps.store.get(run)?.steps.get(key)?.outcome;
            if (settled !== undefined) return replayOutcome(key, settled);
          }

          const waitPromise = registerWarmWait(key, markWaiting);
          this.registerRequestWait({ run, key, attempt, requestId });
          return waitPromise;
        }

        case "emit": {
          const type = emits.get(request.record);
          if (type === undefined) {
            throw new Error(`the script may emit only the records it declares in emits: "${request.record}" is not one`);
          }
          const parsed = type.schema.safeParse(request.data);
          if (!parsed.success) {
            throw new Error(`emit "${type.name}": the data does not pass the record's schema: ${z.prettifyError(parsed.error)}`);
          }
          const dataJson = jsonOf(parsed.data ?? null);
          const cached = await resolveCachedOrAmend(req, { key, action: type.name, input: dataJson });
          if (cached.hit) return cached.promise;

          if (!(await awaitManualBoundary(markWaiting))) return null;
          const attempt = cached.attempt;
          const operationId = stepOpId(run, key, attempt);
          try {
            await authorizeStep(key, "emit", type.name);
          } catch (error) {
            if (error instanceof DeniedError) {
              lastDeniedStep = { key, attempt };
              throw pausesRun(error);
            }
            throw error;
          }

          await this.emitStepStarted({
            run,
            key,
            attempt,
            action: type.name,
            input: dataJson,
            inputHash: stepInputHash(type.name, dataJson),
            operationId,
            effect: "record",
            recovery: "do-not-repeat",
            ...(phase === undefined ? {} : { phase }),
            ...(branch === undefined ? {} : { branch }),
          });
          // Link emitted record back to `RunRequested` so subscription reentry detection tracks lineage across chains.
          await this.deps.api.emit(type, parsed.data, {
            id: recordId(`${run}/emit/${key}`),
            links: [state.requestedRecordId],
          });
          await this.emitStepSettled(run, key, attempt, { status: "completed", value: null });
          return null;
        }

        case "read-records": {
          const versions = request.versions ?? {};
          for (const [name, version] of Object.entries(versions)) referenced(name, version);
          const read = await executeActionCall(req, RECORDS_READ, String(RECORDS_READ), request.query, {
            read: true,
            readRecords: true,
          });
          return Object.keys(versions).length === 0 ? read : ofVersions(read, versions);
        }

        case "now": {
          const cached = await resolveCachedOrAmend(req, { key, action: NOW_ACTION, input: null });
          if (cached.hit) return cached.promise;

          if (!(await awaitManualBoundary(markWaiting))) return null;
          const attempt = cached.attempt;
          const now = this.clockNow();
          await this.emitStepStarted({
            run,
            key,
            attempt,
            action: NOW_ACTION,
            input: null,
            inputHash: stepInputHash(NOW_ACTION, null),
            operationId: stepOpId(run, key, attempt),
            effect: "read",
            recovery: "repeat",
            ...(phase === undefined ? {} : { phase }),
            ...(branch === undefined ? {} : { branch }),
          });
          await this.emitStepSettled(run, key, attempt, { status: "completed", value: now });
          return now;
        }

        case "random": {
          const cached = await resolveCachedOrAmend(req, { key, action: RANDOM_ACTION, input: null });
          if (cached.hit) return cached.promise;

          if (!(await awaitManualBoundary(markWaiting))) return null;
          const attempt = cached.attempt;
          const dice = Math.random();
          await this.emitStepStarted({
            run,
            key,
            attempt,
            action: RANDOM_ACTION,
            input: null,
            inputHash: stepInputHash(RANDOM_ACTION, null),
            operationId: stepOpId(run, key, attempt),
            effect: "read",
            recovery: "repeat",
            ...(phase === undefined ? {} : { phase }),
            ...(branch === undefined ? {} : { branch }),
          });
          await this.emitStepSettled(run, key, attempt, { status: "completed", value: dice });
          return dice;
        }

        case "scope-open": {
          const deadline =
            request.deadlineMs === undefined
              ? undefined
              : endOf(await clockStep(`scope-now:${request.scope}`, { after: false, recompute: false }), request.deadlineMs);
          if (request.shield === true) shields.add(request.scope);
          const openPayload = {
            run,
            scope: request.scope,
            onExit: request.onExit,
            ...(deadline === undefined ? {} : { deadline }),
            ...(request.onDeadline === undefined ? {} : { onDeadline: request.onDeadline }),
            ...(request.shield === true ? { shield: true } : {}),
            ...(request.concurrency === undefined ? {} : { concurrency: request.concurrency }),
          };
          const openId = recordId(`${run}/scope-open/${request.scope}`);
          if (this.deps.db.open) {
            this.deps.api.db.transaction((tx) => {
              const rec = tx.emit(ScopeOpened, openPayload, { id: openId });
              this.syncedRecordIds.add(String(rec.id));
              this.deps.db.ensureBranch(tx.client, run, request.scope);
            });
          } else {
            await this.deps.api.emit(ScopeOpened, openPayload, { id: openId });
          }
          if (deadline !== undefined) this.armScopeDeadline(run, request.scope, deadline);
          const cur = this.deps.store.get(run);
          const known = new Map<string, ScopeOpenAnswer["known"][number]>();
          for (const settled of cur?.settledBranches.get(request.scope) ?? []) {
            known.set(settled.key, { key: settled.key, order: settled.order, outcome: settled.outcome });
          }
          const closed = cur?.closedScopes.get(request.scope);
          const answer: ScopeOpenAnswer = {
            ...(state.requested.concurrency === undefined ? {} : { concurrency: state.requested.concurrency }),
            ...(deadline === undefined ? {} : { deadline }),
            known: [...known.values()],
            ...(closed === undefined ? {} : { closed }),
          };
          return answer;
        }

        case "scope-settled": {
          const cur = this.deps.store.get(run);
          const committed = cur?.settledBranches.get(request.scope) ?? [];
          const before = committed.filter((one) => one.key === request.key).at(-1);
          const order =
            before !== undefined && before.outcome === request.outcome
              ? before.order
              : committed.reduce((highest, one) => Math.max(highest, one.order + 1), 0);
          await this.deps.api.emit(
            ScopeSettled,
            {
              run,
              scope: request.scope,
              key: request.key,
              order,
              outcome: request.outcome,
              ...(request.error === undefined ? {} : { error: request.error }),
            },
            { id: recordId(`${run}/scope-settled/${request.scope}/${request.key}`) },
          );
          return { order };
        }

        case "scope-cancel": {
          if (stepFailed) return null;
          const except = [...shields].filter((open) => request.prefixes.some((prefix) => open !== prefix && keyUnder(open, prefix)));
          await this.stopSteps(run, request.prefixes, except, request.reason);
          return null;
        }

        case "scope-snapshot": {
          const existing = this.deps.store.get(run)?.steps.get(key);
          if (existing?.outcome?.status === "completed") {
            return storedStepValue(existing.outcome, this.deps.api.artifacts);
          }
          const attempt = (existing?.attempt ?? 0) + 1;
          await this.emitStepStarted({
            run,
            key,
            attempt,
            action: "workflow.scope.snapshot",
            input: null,
            inputHash: stepInputHash("workflow.scope.snapshot", null),
            operationId: stepOpId(run, key, attempt),
            effect: "read",
            recovery: "repeat",
          });
          await this.emitStepSettled(run, key, attempt, { status: "completed", value: [...request.keys] });
          return [...request.keys];
        }

        case "scope-deadline":
          return new Promise((resolve) => {
            let forget: () => void = () => undefined;
            const answer = (fired: boolean): void => {
              forget();
              deadlines.delete(gone);
              resolve({ fired });
            };
            const gone = (): void => answer(false);
            deadlines.add(gone);
            forget = this.scheduleAt(request.at, () => answer(true));
          });

        case "scope-close": {
          shields.delete(request.scope);
          this.clearTimer(`${run}\0scope-deadline\0${request.scope}`);
          const closePayload = { run, scope: request.scope, outcome: request.outcome };
          const closeId = recordId(`${run}/scope-closed/${request.scope}`);
          if (this.deps.db.open) {
            this.deps.api.db.transaction((tx) => {
              const rec = tx.emit(ScopeClosed, closePayload, { id: closeId });
              this.syncedRecordIds.add(String(rec.id));
              this.deps.db.propagateScopeMutation(tx.client, run, request.scope);
            });
          } else {
            await this.deps.api.emit(ScopeClosed, closePayload, { id: closeId });
          }
          const held = this.deps.store.heldResourcesUnder(run, [request.scope], []);
          for (const session of held.sessions) {
            await this.deps.api.call(sessionEnd, { session, reason: "the workflow scope ended", workflowCleanup: true }).catch(() => undefined);
          }
          for (const mark of held.marks) {
            await this.deps.api
              .call(actionName("access.grant.close"), { principal: principalOf("session", mark), reason: "the workflow scope ended" })
              .catch(() => undefined);
          }
          for (const reqId of held.requests) {
            const r = this.deps.store.request(reqId);
            if (r !== undefined && r.status === "open") {
              await this.deps.api.call(requestCancel, { id: r.id, reason: "the workflow scope ended", by: r.to }).catch(() => undefined);
            }
          }
          for (const child of held.children) {
            await this.deps.cancelTree(child).catch(() => undefined);
          }
          return null;
        }

        case "race-read": {
          const raceKey = `${request.scope}~winner`;
          const existing = this.deps.store.get(run)?.steps.get(raceKey) ?? this.deps.db.getLatestStep(run, raceKey);
          if (existing?.outcome?.status === "completed") {
            return { hit: true, winner: storedStepValue(existing.outcome, this.deps.api.artifacts) };
          }
          const branchId = branch ?? "";
          const branchMutated = this.deps.db.isBranchMutated(run, branchId);
          const fromMatches =
            state.requested.from !== undefined &&
            (fromMatchesKey(request.scope, state.requested.from) || keyUnder(state.requested.from, request.scope));
          const oldRun = amend?.oldRun ?? state.resumedFrom;
          if (!branchMutated && !fromMatches && oldRun !== undefined) {
            const before = amend !== undefined ? amend.imported.get(raceKey) : this.deps.db.getLatestStep(oldRun, raceKey);
            if (before?.outcome?.status === "completed") {
              await this.emitStepReused(run, oldRun, raceKey, before, phase, branch);
              return { hit: true, winner: storedStepValue(before.outcome, this.deps.api.artifacts) };
            }
          }
          return { hit: false };
        }

        case "race-winner": {
          const raceKey = `${request.scope}~winner`;
          const existing = this.deps.store.get(run)?.steps.get(raceKey) ?? this.deps.db.getLatestStep(run, raceKey);
          if (existing?.outcome?.status === "completed") return null;
          const attempt = (existing?.attempt ?? 0) + 1;
          const inputJson = jsonOf({ scope: request.scope });
          await this.emitStepStarted({
            run,
            key: raceKey,
            attempt,
            action: "workflow.race",
            input: inputJson,
            inputHash: stepInputHash("workflow.race", inputJson),
            operationId: stepOpId(run, raceKey, attempt),
            effect: "read",
            recovery: "repeat",
            ...(phase === undefined ? {} : { phase }),
            ...(branch === undefined ? {} : { branch }),
          });
          await this.emitStepSettled(run, raceKey, attempt, outcomeToRecord(request.winner, this.deps.api.artifacts));
          return null;
        }
      }
    };

    const ended = await runScript(
      {
        call: handleScriptCall,
        fresh: (key) => fresh.has(key),
        phase: ({ branch: br, ordinal, phase }) => {
          if (titles.includes(phase)) {
            enqueueNote(() =>
              this.deps.api.emit(
                PhaseEntered,
                { run, branch: br, phase },
                { id: recordId(`${run}/phase-entered/${br === "" ? "script" : br}/${String(ordinal)}`) },
              ),
            );
          }
        },
        left: (br) => {
          enqueueNote(() => this.deps.api.emit(PhaseLeft, { run, branch: br }, { id: recordId(`${run}/phase-left/${br}`) }));
        },
        branched: ({ scope, key }) => {
          enqueueNote(() =>
            this.deps.api.emit(ScopeBranched, { run, scope, key }, { id: recordId(`${run}/scope-branch/${scope}/${key}`) }),
          );
        },
        log: (text) => {
          const ord = (noteOrdinals.get("log") ?? 0) + 1;
          noteOrdinals.set("log", ord);
          enqueueNote(() => this.deps.api.emit(RunLog, { run, text }, { id: recordId(`${run}/log/${String(ord)}`) }));
        },
        onAllWaiting: () => {
          void this.finalizeAmend(run, false);
        },
        onParking: () => {
          parkingRun = true;
          // Detach and settle in-memory warm waiters so `runner.ts` does not block waiting for parked promises.
          for (const [k, waiter] of [...this.warmWaiters]) {
            if (waiter.run === run) {
              this.warmWaiters.delete(k);
              waiter.resolve(null);
            }
          }
          this.releaseManualWaiters(run);
        },
        stopped: () => {
          parkingRun = true;
          for (const controller of abortMap.values()) controller.abort(new Error("run stopped"));
          for (const [k, waiter] of [...this.warmWaiters]) {
            if (waiter.run === run) {
              this.warmWaiters.delete(k);
              waiter.resolve(null);
            }
          }
          this.releaseManualWaiters(run);
        },
        gone: () => {
          for (const answer of [...deadlines]) answer();
          replayOrder.open();
        },
        parkAfterMs: this.deps.parkAfterMs ?? DEFAULT_PARK_AFTER_MS,
      },
      file,
      args,
      run,
      runBox,
    ).catch((error: unknown): RunnerResult => {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: message, ...(error instanceof Error ? { errorName: error.name } : {}) };
    }).finally(() => {
      replayOrder.open();
      if (this.inFlightAborts.get(run) === abortMap) this.inFlightAborts.delete(run);
      return notes.catch(() => undefined);
    });

    await notes.catch(() => undefined);
    if (this.closed) return;

    // Clean exit after hybrid parking: stay parked until a wait or manual continue wakes us.
    if (ended.parked === true) {
      await this.finalizeAmend(run, false);
      const afterPark = this.deps.store.get(run);
      if (afterPark !== undefined && afterPark.finished === undefined && afterPark.paused === undefined && afterPark.manualPause === undefined) {
        // If all open waits already settled while child was shutting down, wake immediately!
        if (afterPark.openWaits.size === 0) {
          this.pendingWakes.add(run);
        }
      }
      return;
    }

    const latestState = this.deps.store.get(run);
    if (ended.cancelled === true || latestState === undefined || latestState.finished !== undefined) {
      await this.finalizeAmend(run, true);
      return;
    }

    if (ended.continued !== undefined) {
      if (latestState.manualPause !== undefined) {
        await this.finalizeAmend(run, false);
        return;
      }
      const nextIssues = this.deps.inputIssues(described?.input, records, ended.continued.nextInput);
      if (nextIssues.length > 0) {
        const reason = `continueAsNew: invalid nextInput (${nextIssues.map((i) => `${i.path === "" ? "input" : i.path}: ${i.message}`).join("; ")})`;
        await this.emitPaused(run, reason, undefined, 0, ["cancel"]);
        await this.finalizeAmend(run, false);
        return;
      }
      const nextRun = await this.deps.continueAsNewRun({
        oldRun: run,
        nextInput: ended.continued.nextInput,
        ...(ended.continued.label === undefined ? {} : { label: ended.continued.label }),
      });
      await this.closeRunResources(run, `continued as ${nextRun}`);
      await this.finalizeAmend(run, true);
      return;
    }

    if (ended.ok) {
      // Do not emit RunFinished while a manual/deadline pause is standing.
      if (latestState.manualPause !== undefined) {
        await this.finalizeAmend(run, false);
        return;
      }
      const outcome = this.deps.outcomeOf(described?.output, ended.result);
      const finishedId = recordId(`${run}/finished`);
      if (this.deps.db.open) {
        this.deps.api.db.transaction((tx) => {
          const rec = tx.emit(RunFinished, { run, outcome }, { id: finishedId });
          this.syncedRecordIds.add(String(rec.id));
          this.deps.db.markRunFinished(tx.client, run, outcome, { at: Number(rec.at), seq: rec.seq, recordId: rec.id });
        });
      } else {
        await this.deps.api.emit(RunFinished, { run, outcome }, { id: finishedId });
      }
      await this.finalizeAmend(run, true);
      return;
    }

    // Script failed or paused on a step error.
    if (pausedStep !== undefined) {
      await this.emitPaused(run, pausedStep.reason, pausedStep.key, pausedStep.attempt, pausedStep.choices);
      await this.finalizeAmend(run, false);
      return;
    }

    const unanswered = ASK_ENDINGS.get(ended.errorName ?? "");
    if (unanswered !== undefined) {
      await this.emitPaused(run, unanswered, undefined, 0, ["cancel"]);
      await this.finalizeAmend(run, false);
      return;
    }

    const reason = ended.error ?? "the script failed";
    if (ended.errorName === "Denied" && lastDeniedStep !== undefined) {
      await this.emitPaused(run, reason, lastDeniedStep.key, lastDeniedStep.attempt, ["retry", "skip", "cancel"]);
    } else {
      await this.emitPaused(run, reason, undefined, 0, ["retry", "cancel"]);
    }
    await this.finalizeAmend(run, false);
  }

  private async emitStepReused(
    run: RunId,
    from: RunId,
    key: string,
    before: StepAttemptState,
    phase: string | undefined,
    branch: string | undefined,
  ): Promise<void> {
    if (before.outcome === undefined) return;
    const state = this.deps.store.get(run);
    const settledSeq = (state?.nextSettledSeq ?? 0) + 1;
    const payload = keepStepInput(
      {
        run,
        key,
        from,
        action: before.action,
        input: before.input,
        inputHash: before.inputHash,
        ...(before.effect === undefined ? {} : { effect: before.effect }),
        ...(before.recovery === undefined ? {} : { recovery: before.recovery }),
        ...(phase ?? before.phase ? { phase: phase ?? before.phase } : {}),
        ...(branch ?? before.branch ? { branch: branch ?? before.branch } : {}),
        settledSeq,
        outcome: before.outcome,
        ...(before.resource === undefined ? {} : { resource: before.resource }),
      },
      this.deps.api.artifacts,
    ) as z.output<typeof StepReused.schema>;
    const id = recordId(`${run}/step/${key}/reused`);
    if (this.deps.db.open) {
      this.deps.api.db.transaction((tx) => {
        const rec = tx.emit(StepReused, payload, { id });
        this.syncedRecordIds.add(String(rec.id));
        this.deps.db.insertStepReused(tx.client, payload, { at: Number(rec.at), seq: rec.seq, recordId: rec.id });
      });
      return;
    }
    await this.deps.api.emit(StepReused, payload, { id });
  }

  private hasAcceptedTrackedSend(sessionRef: string, operation: string, expectedTurn: number | undefined): boolean {
    const rows = this.journal().find({ type: recordTypeName("session.input.settled"), field: "operation", equals: operation });
    const row = rows.findLast((r) => {
      const data = r.data as { session?: unknown } | null;
      return data?.session === sessionRef;
    });
    if (row !== undefined) {
      const data = row.data as {
        track?: unknown;
        outcome?: { status?: unknown; receipt?: { turn?: unknown } };
      } | null;
      if (data?.track === undefined || data.outcome?.status !== "accepted") return false;
      if (expectedTurn !== undefined && data.outcome.receipt?.turn !== expectedTurn) return false;
      return true;
    }
    if (expectedTurn !== undefined) return false;
    // Recognize pending durable queued handles (e.g. from `session.turn-submit`) before `SessionTurnStarted`.
    const queued = this.journal().find({ type: SessionOperationQueued.name, field: "op", equals: operation });
    return queued.some((r) => {
      const data = r.data as { session?: unknown } | null;
      return data?.session === sessionRef;
    });
  }
}

export type { JsonSchema, RecordId };
