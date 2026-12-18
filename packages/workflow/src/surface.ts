/**
 * Surface sources, glance slices, and UI module manifest for `@niwa-labs/workflow`.
 *
 * Pure server module (zero React or browser UI imports):
 * - `workflows.runs.source`: keyed by `run` id, backed by `WorkflowDb` / `RunStore`,
 *   with keyed `affected(commit)` invalidation (never full reset on single-run events).
 * - `workflows.waits.source`: active waits (timer wakeups, human/request waits, child
 *   session/run waits, paused runs), with keyed `affected(commit)` on `workflow.*` and
 *   `request.*`, `nextChangeAt` derived from `wakeAt`, and canonical `decisionKey`:
 *   - `request:<reqId>` (+ `related: [{ kind: "request", id: reqId }]`) when backed by a request
 *   - `run:<runId>` when paused/waiting on human action without a single request id
 * - Auth-before-count enforced in `visible(auth, row)` with path/title redaction for
 *   `audience === "publicLine" || audience === "model"`.
 */

import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { eq } from "drizzle-orm";
import { z } from "zod";

import {
  CORE_TYPES,
  runIdOfPrincipal,
  shortRun,
  type Caller,
  type JournalReader,
  type Principal,
  type StoredRecord,
} from "@niwa-labs/core";
import {
  RequestAnswered,
  RequestCancelledRecord,
  RequestCreated,
  RequestExpiredRecord,
} from "@niwa-labs/requests/records";
import { SessionActivity, SessionStarted, SessionToolDelta, SessionTransferred } from "@niwa-labs/sessions/records";
import {
  boundProgressTree,
  computeKimiCpm,
  defineSlice,
  defineSource,
  defineUiModule,
  medianPositiveInt,
  redactProgressForAudience,
  target,
  type Change,
  type Commit,
  type Item,
  type KimiSegmentInput,
  type Measure,
  type ProgressNode,
  type ProgressNodeState,
  type ProgressSummary,
  type ReadContext,
  type ReadSnapshot,
  type Ref,
  type ResolvedScope,
  type Severity,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/surface/contract";

import {
  workflowCancel,
  workflowCheck,
  workflowContinue,
  workflowExtend,
  workflowInspect,
  workflowInstall,
  workflowPause,
  workflowRegister,
  workflowResume,
  workflowRevise,
  workflowRuns,
  workflowStart,
  workflowStop,
  workflowUninstall,
} from "./actions.ts";
import {
  workflowWaitsTable,
  type WorkflowDb,
  type WorkflowRunRow,
  type WorkflowRunStatusValue,
  type WorkflowWaitRow,
} from "./db.ts";
import type { WorkflowPhases } from "./language.ts";
import {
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
  type RunOutcome,
  type StepWaitSpec,
  type WaitAnySourceSpec,
  type WorkflowId,
} from "./records.ts";
import type {
  ManualPauseState,
  PauseState,
  RunRecordState,
  RunStore,
  SessionRecordState,
  StepAttemptState,
} from "./run-store.ts";

/** Escalate deadline-bearing runs/waits to `urgent` within 10 minutes of their deadline. */
const URGENT_DEADLINE_WINDOW_MS = 10 * 60_000;

const RUN_STATE_RECORD_TYPES = new Set<string>([
  RunRequested.name,
  RunStarted.name,
  RunFinished.name,
  RunSuperseded.name,
  RunPaused.name,
  RunPauseRequested.name,
  RunDeadlineExtended.name,
  RunHoldRequested.name,
  RunContinued.name,
  PhaseEntered.name,
  PhaseLeft.name,
  StepPhase.name,
  StepStarted.name,
  StepSettled.name,
  StepReused.name,
  StepResolved.name,
  StepsStopped.name,
  ScopeOpened.name,
  ScopeSettled.name,
  ScopeClosed.name,
]);

const WAIT_RECORD_TYPES = new Set<string>([
  RunFinished.name,
  RunSuperseded.name,
  RunPaused.name,
  RunPauseRequested.name,
  RunDeadlineExtended.name,
  RunContinued.name,
  StepStarted.name,
  StepSettled.name,
  StepReused.name,
  StepResolved.name,
  StepsStopped.name,
]);

const REQUEST_RECORD_TYPES = new Set<string>([
  RequestCreated.name,
  RequestAnswered.name,
  RequestCancelledRecord.name,
  RequestExpiredRecord.name,
]);

const ACTIVE_OR_FAILED_DB_STATUSES: readonly WorkflowRunStatusValue[] = [
  "requested",
  "running",
  "waiting",
  "paused",
  "failed",
];

/** Canonical decision key for a workflow wait backed by a Niwa request id. */
export function workflowRequestDecisionKey(requestId: string): string {
  return `request:${requestId}`;
}

/** Canonical decision key for a workflow run waiting/paused on human action without a single request id. */
export function workflowRunDecisionKey(runId: string): string {
  return `run:${runId}`;
}

/** Check whether `caller` is the host owner or the starter principal of a run. */
export function isOwnerOrStarter(caller: Caller, started: Principal | undefined): boolean {
  if (caller.kind !== "client") return true;
  const who = caller.principal;
  if (who?.kind === "owner") return true;
  return who !== undefined && who.kind === started?.kind && who.id === started.id;
}

export interface WorkflowPhaseSnapshot {
  readonly name: string;
  readonly step: number;
  readonly total: number;
}

export interface WorkflowRunSurfaceRow {
  readonly run: RunId;
  readonly name: string;
  readonly workflow?: WorkflowId;
  readonly state: "running" | "paused" | "finished";
  readonly statusValue: WorkflowRunStatusValue;
  readonly outcomeStatus?: RunOutcome["status"];
  readonly failureMessage?: string;
  readonly pauseReason?: string;
  readonly pauseChoices?: readonly string[];
  readonly manualPause?: {
    readonly id: string;
    readonly state: "requested" | "paused";
    readonly kind?: "deadline";
  };
  readonly waiting?: string;
  readonly openRequests: readonly string[];
  readonly currentPhase?: WorkflowPhaseSnapshot;
  readonly progress?: ProgressSummary;
  readonly directory?: string;
  readonly starter?: Principal;
  readonly parentRun?: string;
  readonly watchedMissions?: readonly string[];
  readonly sessionIds: readonly string[];
  readonly deadline?: number;
  readonly requestedAt: number;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly revisable: boolean;
}

export interface WorkflowRunSafeRow {
  readonly run: RunId;
  readonly name: string;
  readonly workflow?: WorkflowId;
  readonly state: "running" | "paused" | "finished";
  readonly statusValue: WorkflowRunStatusValue;
  readonly outcomeStatus?: RunOutcome["status"];
  readonly failureMessage?: string;
  readonly pauseReason?: string;
  readonly pauseChoices?: readonly string[];
  readonly manualPause?: {
    readonly id: string;
    readonly state: "requested" | "paused";
    readonly kind?: "deadline";
  };
  readonly waiting?: string;
  readonly openRequests: readonly string[];
  readonly currentPhase?: WorkflowPhaseSnapshot;
  readonly progress?: ProgressSummary;
  readonly directory?: string;
  readonly parentRun?: string;
  readonly watchedMissions?: readonly string[];
  readonly sessionIds: readonly string[];
  readonly deadline?: number;
  readonly requestedAt: number;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly revisable: boolean;
  readonly redacted: boolean;
}

export type WorkflowWaitKind =
  | "timer"
  | "request"
  | "session"
  | "child_run"
  | "event"
  | "paused"
  | "deadline_pause";

export interface WorkflowWaitSurfaceRow {
  readonly waitKey: string;
  readonly run: RunId;
  readonly runName: string;
  readonly stepKey?: string;
  readonly kind: WorkflowWaitKind;
  readonly wakeAt?: number;
  readonly requestId?: string;
  readonly sessionId?: string;
  readonly sessionRef?: string;
  readonly childRun?: RunId;
  readonly eventType?: string;
  readonly pauseReason?: string;
  readonly manualPause?: boolean;
  readonly directory?: string;
  readonly starter?: Principal;
  readonly parentRun?: string;
  readonly createdAt: number;
}

export interface WorkflowWaitSafeRow {
  readonly waitKey: string;
  readonly run: RunId;
  readonly runName: string;
  readonly stepKey?: string;
  readonly kind: WorkflowWaitKind;
  readonly wakeAt?: number;
  readonly requestId?: string;
  readonly sessionId?: string;
  readonly sessionRef?: string;
  readonly childRun?: RunId;
  readonly eventType?: string;
  readonly pauseReason?: string;
  readonly manualPause?: boolean;
  readonly directory?: string;
  readonly parentRun?: string;
  readonly createdAt: number;
  readonly redacted: boolean;
}

export interface WorkflowSurfaceDeps {
  readonly store: RunStore;
  readonly db?: WorkflowDb;
  readonly journal?: () => JournalReader | undefined;
}

/**
 * Keep redacted realpaths off serialized `SafeRow` objects so `publicLine` / `model`
 * rows contain zero filesystem paths while `inScope(scope, safeRow)` still performs
 * exact realpath directory-boundary checks.
 */
const redactedRealDirs = new WeakMap<object, string>();

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function pathWithin(candidate: string, base: string): boolean {
  if (candidate === base) return true;
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  return candidate.startsWith(prefix);
}

function decodeJson<T>(raw: string | null): T | undefined {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function runDisplayName(label: string | null | undefined, file: string): string {
  if (label !== null && label !== undefined && label.length > 0) return label;
  return (file.split(/[\\/]/).at(-1) ?? file).replace(/\.[^.]+$/, "");
}

function nextDeadlineChangeAt(deadline: number | undefined, now: number): number | undefined {
  if (deadline === undefined) return undefined;
  const urgentAt = deadline - URGENT_DEADLINE_WINDOW_MS;
  if (urgentAt > now) return urgentAt;
  if (deadline > now) return deadline;
  return undefined;
}

function nextWaitChangeAt(row: Pick<WorkflowWaitSafeRow, "kind" | "wakeAt">, now: number): number | undefined {
  if (row.wakeAt === undefined) return undefined;
  if (row.kind === "request" || row.kind === "deadline_pause") {
    return nextDeadlineChangeAt(row.wakeAt, now);
  }
  return row.wakeAt > now ? row.wakeAt : undefined;
}

function stepWaitKey(runId: string, stepKey: string, sourceKey?: string): string {
  return sourceKey === undefined ? `wait:${runId}:${stepKey}` : `wait:${runId}:${stepKey}#${sourceKey}`;
}

function requestWaitKey(runId: string, requestId: string): string {
  return `req:${runId}:${requestId}`;
}

function pauseWaitKey(runId: string): string {
  return `pause:${runId}`;
}

function runIdFromWaitKey(waitKey: string): string | undefined {
  const first = waitKey.indexOf(":");
  if (first === -1) return undefined;
  const second = waitKey.indexOf(":", first + 1);
  const candidate = second === -1 ? waitKey.slice(first + 1) : waitKey.slice(first + 1, second);
  return candidate.length > 0 ? candidate : undefined;
}

function sessionIdFromRef(refOrId: string, store: RunStore): string {
  const known = store.sessionByRefOrId(refOrId);
  if (known !== undefined) return known.id;
  const space = refOrId.indexOf(" ");
  return space === -1 ? refOrId : refOrId.slice(space + 1);
}

function canViewWorkflowRow(
  auth: ReadContext,
  row: { readonly run: string; readonly starter?: Principal },
): boolean {
  if (auth.isOwner) return true;
  if (auth.canCall(workflowRuns.name) || auth.canCall(workflowInspect.name, row.run)) return true;
  if (auth.principal.kind === "run" && runIdOfPrincipal(auth.principal.id) === row.run) return true;
  if (row.starter === undefined) return false;
  // Never let a downgraded owner token (isOwner === false) bypass grant enforcement via isOwnerOrStarter.
  if (auth.caller.kind === "client" && auth.caller.principal?.kind === "owner") return false;
  if (auth.caller.kind === "client" && isOwnerOrStarter(auth.caller, row.starter)) return true;
  return (
    auth.principal.kind !== "owner" &&
    auth.principal.kind === row.starter.kind &&
    auth.principal.id === row.starter.id
  );
}

function directoryMatchesScope(scope: ResolvedScope, dir: string | undefined): boolean {
  if (scope.kind === "empty") return false;
  if (scope.kind === "global") {
    if (scope.cwd === undefined || dir === undefined) return true;
    const runReal = safeRealpath(dir);
    const cwdReal = safeRealpath(scope.cwd);
    return pathWithin(runReal, cwdReal) || pathWithin(cwdReal, runReal);
  }
  if (dir === undefined) return false;
  const runReal = safeRealpath(dir);
  if (scope.worktree !== undefined && scope.worktree.startsWith("/")) {
    const wtReal = safeRealpath(scope.worktree);
    if (pathWithin(runReal, wtReal) || pathWithin(wtReal, runReal)) return true;
  }
  if (scope.rootPath !== undefined) {
    const rootReal = safeRealpath(scope.rootPath);
    if (pathWithin(runReal, rootReal)) return true;
  }
  if (scope.cwd !== undefined) {
    const cwdReal = safeRealpath(scope.cwd);
    if (pathWithin(runReal, cwdReal) || pathWithin(cwdReal, runReal)) return true;
  }
  if (scope.rootPath === undefined && scope.cwd === undefined && scope.root !== undefined && scope.root.startsWith("/")) {
    const rootReal = safeRealpath(scope.root);
    if (pathWithin(runReal, rootReal)) return true;
  }
  return false;
}

function matchesRunScope(
  scope: ResolvedScope,
  row: {
    readonly run: string;
    readonly parentRun?: string;
    readonly directory?: string;
    readonly sessionIds?: readonly string[];
    readonly sessionId?: string;
    readonly sessionRef?: string;
  },
): boolean {
  if (scope.kind === "empty") return false;
  if (scope.kind === "run") {
    if (scope.run === undefined) return false;
    return row.run === scope.run || row.parentRun === scope.run;
  }
  if (scope.kind === "session") {
    if (scope.run !== undefined && (row.run === scope.run || row.parentRun === scope.run)) {
      return true;
    }
    if (scope.session !== undefined) {
      if (row.sessionId === scope.session || row.sessionRef === scope.session) return true;
      if (row.sessionIds?.includes(scope.session)) return true;
    }
    const dir = row.directory ?? redactedRealDirs.get(row);
    if (dir !== undefined && (scope.rootPath !== undefined || scope.cwd !== undefined)) {
      return directoryMatchesScope(scope, dir);
    }
    return false;
  }
  if (scope.kind === "project") {
    const dir = row.directory ?? redactedRealDirs.get(row);
    return directoryMatchesScope(scope, dir);
  }
  // Global scope (with optional cwd narrowing when run has a project directory)
  const dir = row.directory ?? redactedRealDirs.get(row);
  return directoryMatchesScope(scope, dir);
}

/** Derive current declared phase snapshot from `RunStore` or `WorkflowDb` branches. */
function currentPhaseOf(
  runId: string,
  state: RunRecordState | undefined,
  dbRow: WorkflowRunRow | undefined,
  db: WorkflowDb | undefined,
  runState: "running" | "paused" | "finished",
  outcomeStatus: RunOutcome["status"] | undefined,
): WorkflowPhaseSnapshot | undefined {
  const declared: WorkflowPhases | undefined =
    state?.declaredPhases ?? (dbRow === undefined ? undefined : decodeJson<WorkflowPhases>(dbRow.phasesJson));
  if (declared === undefined || declared.length === 0) return undefined;

  const done = runState === "finished" && outcomeStatus === "done";
  if (done) {
    const last = declared.at(-1)!;
    return { name: last.title, step: declared.length, total: declared.length };
  }

  const branchPhases = new Map<string, string>();
  if (state !== undefined && state.branchPhases.size > 0) {
    for (const [branch, phase] of state.branchPhases) branchPhases.set(branch, phase);
  } else if (db?.open) {
    for (const branch of db.listBranches(runId)) {
      if (branch.phase !== null) branchPhases.set(branch.branchId, branch.phase);
    }
  }

  const inside = (branch: string, outer: string): boolean =>
    branch !== outer && (outer === "" || branch.startsWith(`${outer}.`));
  const activeIndices: number[] = [];
  for (const [branch, title] of branchPhases) {
    const index = declared.findIndex((p) => p.title === title);
    if (index < 0) continue;
    let hasChild = false;
    for (const other of branchPhases.keys()) {
      if (inside(other, branch)) {
        hasChild = true;
        break;
      }
    }
    if (!hasChild && !activeIndices.includes(index)) {
      activeIndices.push(index);
    }
  }
  activeIndices.sort((a, b) => a - b);
  if (activeIndices.length > 0) {
    const first = activeIndices[0]!;
    const title = activeIndices.map((idx) => declared[idx]!.title).join(" ∥ ");
    return { name: title, step: first + 1, total: declared.length };
  }

  // Fallback to furthest reached phase, or first declared phase if started/requested.
  if (state !== undefined && state.reachedPhases.size > 0) {
    let furthest = -1;
    for (const title of state.reachedPhases) {
      const idx = declared.findIndex((p) => p.title === title);
      if (idx > furthest) furthest = idx;
    }
    if (furthest >= 0) {
      return { name: declared[furthest]!.title, step: furthest + 1, total: declared.length };
    }
  }

  return { name: declared[0]!.title, step: 0, total: declared.length };
}

function summarizeWaitForRun(state: RunRecordState | undefined, openRequests: readonly string[]): string | undefined {
  if (openRequests.length > 0) return `ask ${openRequests[0]!}`;
  if (state === undefined || state.finished !== undefined) return undefined;
  let oldestWait: StepWaitSpec | undefined;
  let oldestSeq = Number.POSITIVE_INFINITY;
  for (const step of state.steps.values()) {
    if (step.outcome !== undefined || step.cancelledByStop !== undefined || step.key.includes("~")) continue;
    if (step.wait !== undefined && Number(step.startedSeq) < oldestSeq) {
      oldestSeq = Number(step.startedSeq);
      oldestWait = step.wait;
    }
  }
  if (oldestWait === undefined) return undefined;
  switch (oldestWait.kind) {
    case "timer":
      return "sleep";
    case "request":
      return `ask ${oldestWait.requestId}`;
    case "record":
      return `wait ${oldestWait.type}`;
    case "child_run":
      return `flow ${oldestWait.childRun}`;
    case "session_turn":
      return `session ${oldestWait.session}`;
    case "session_turns":
      return `session ${oldestWait.handles[0]?.session ?? ""}`.trim();
    case "session_operation":
      return `session ${oldestWait.action}`;
    case "any":
      return `wait.any (${oldestWait.sources.map((s) => s.kind).join("|")})`;
  }
}

/** Build a single run surface row from `WorkflowDb` and/or `RunStore` (reading ONLY `runId`). */
function readRunSurfaceRow(
  runId: string,
  store: RunStore,
  db: WorkflowDb | undefined,
): WorkflowRunSurfaceRow | null {
  const dbRow = db?.open ? db.getRun(runId) : undefined;
  const state = store.get(runId);
  if (dbRow === undefined && state === undefined) return null;

  const parsedId = RunId.safeParse(runId);
  if (!parsedId.success) return null;

  const dbOutcome = dbRow === undefined ? undefined : decodeJson<RunOutcome>(dbRow.outcomeJson);
  const outcome = state?.finished?.outcome ?? dbOutcome;
  const supersededBy = state?.supersededBy ?? (dbRow?.supersededBy as RunId | null | undefined) ?? undefined;

  // Omit terminal runs that succeeded, were cancelled, or were superseded (keep active + failed).
  if (supersededBy !== undefined) return null;
  if (outcome !== undefined && outcome.status !== "failed") return null;
  if (
    dbRow !== undefined &&
    (dbRow.status === "done" ||
      dbRow.status === "cancelled" ||
      dbRow.status === "superseded" ||
      dbRow.status === "continued")
  ) {
    return null;
  }

  const paused = state?.paused ?? (dbRow === undefined ? undefined : decodeJson<PauseState>(dbRow.pausedJson));
  const rawManualPause =
    state?.manualPause ?? (dbRow === undefined ? undefined : decodeJson<ManualPauseState>(dbRow.manualPauseJson));
  const inFlightCount = state === undefined ? 0 : store.inFlightNonWaitSteps(runId).length;
  const manualPause =
    rawManualPause === undefined
      ? undefined
      : {
          id: String(rawManualPause.id),
          state: (inFlightCount === 0 &&
          (state?.started !== undefined ||
            dbRow?.startedAt !== null ||
            rawManualPause.kind === "deadline" ||
            (state?.openWaits.size ?? 0) > 0)
            ? "paused"
            : "requested") as "requested" | "paused",
          ...(rawManualPause.kind === undefined ? {} : { kind: rawManualPause.kind }),
        };

  let runState: "running" | "paused" | "finished";
  let statusValue: WorkflowRunStatusValue;
  let pauseReason: string | undefined;
  let pauseChoices: readonly string[] | undefined;

  if (outcome !== undefined) {
    runState = "finished";
    statusValue = outcome.status === "failed" ? "failed" : "done";
  } else if (paused !== undefined) {
    runState = "paused";
    statusValue = "paused";
    pauseReason = paused.reason;
    pauseChoices = paused.choices;
  } else if (manualPause !== undefined && (manualPause.kind === "deadline" || manualPause.state === "paused")) {
    runState = "paused";
    statusValue = "paused";
    pauseReason =
      manualPause.kind === "deadline"
        ? "the run reached its deadline"
        : "manually paused";
    pauseChoices = manualPause.kind === "deadline" ? ["extend", "cancel"] : undefined;
  } else {
    runState = "running";
    const hasOpenWaits =
      (state?.openWaits.size ?? 0) > 0 || (db?.open ? db.countOpenWaits(runId) > 0 : false);
    statusValue = hasOpenWaits
      ? "waiting"
      : state?.started !== undefined || dbRow?.startedAt !== null
        ? "running"
        : "requested";
  }

  const file = state?.requested.file ?? dbRow?.file ?? runId;
  const label = state?.requested.label ?? dbRow?.label ?? undefined;
  const workflow = (state?.requested.workflow ?? (dbRow?.workflowId as WorkflowId | null | undefined)) ?? undefined;
  const directory = state?.requested.directory ?? dbRow?.directory ?? undefined;
  const parentRun = state?.requested.parent?.run ?? dbRow?.parentRunId ?? store.parentOf(runId);
  const deadline = state?.deadline ?? dbRow?.deadline ?? undefined;
  const requestedAt = state?.requestedAt ?? dbRow?.requestedAt ?? 0;
  const startedAt = state?.startedAt ?? dbRow?.startedAt ?? undefined;
  const finishedAt = state?.finished?.at ?? dbRow?.finishedAt ?? undefined;
  const openRequests = store.openRequestsOf(runId);
  const watchedMissionSet = new Set<string>();
  if (state !== undefined) {
    for (const spec of state.openWaits.values()) {
      if (spec.kind === "record" && spec.type === "swarm.closed") {
        const m = spec.filter?.mission;
        if (typeof m === "string" && m.length > 0) watchedMissionSet.add(m);
      } else if (spec.kind === "any") {
        for (const src of spec.sources) {
          if (src.kind === "event" && src.type === "swarm.closed") {
            const m = src.filter?.mission;
            if (typeof m === "string" && m.length > 0) watchedMissionSet.add(m);
          }
        }
      }
    }
  }
  const watchedMissions = watchedMissionSet.size > 0 ? [...watchedMissionSet] : undefined;
  const sessionIds = store.liveSessionsOf(runId).map((s) => s.id);
  const currentPhase = currentPhaseOf(runId, state, dbRow, db, runState, outcome?.status);
  const waiting = runState === "running" ? summarizeWaitForRun(state, openRequests) : undefined;
  const starter = store.starterOf(runId);
  const failureMessage = outcome?.status === "failed" ? outcome.error.message : undefined;
  const runName = runDisplayName(label, file);
  const progress = buildWorkflowRunProgress({
    runId: parsedId.data,
    runName,
    state,
    dbRow,
    db,
    store,
    runState,
    outcomeStatus: outcome?.status,
  });

  return {
    run: parsedId.data,
    name: runName,
    ...(workflow === undefined ? {} : { workflow }),
    state: runState,
    statusValue,
    ...(outcome === undefined ? {} : { outcomeStatus: outcome.status }),
    ...(failureMessage === undefined ? {} : { failureMessage }),
    ...(pauseReason === undefined ? {} : { pauseReason }),
    ...(pauseChoices === undefined || pauseChoices.length === 0 ? {} : { pauseChoices }),
    ...(manualPause === undefined ? {} : { manualPause }),
    ...(waiting === undefined ? {} : { waiting }),
    openRequests,
    ...(currentPhase === undefined ? {} : { currentPhase }),
    ...(progress === undefined ? {} : { progress }),
    ...(directory === undefined ? {} : { directory }),
    ...(starter === undefined ? {} : { starter }),
    ...(parentRun === undefined ? {} : { parentRun }),
    ...(watchedMissions === undefined ? {} : { watchedMissions }),
    sessionIds,
    ...(deadline === undefined ? {} : { deadline }),
    requestedAt,
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(finishedAt === undefined ? {} : { finishedAt }),
    revisable: true,
  };
}

function stepProgressState(
  step: StepAttemptState,
  state: RunRecordState,
): ProgressNodeState {
  if (step.cancelledByStop !== undefined || step.resolution?.choice === "skip") return "skipped";
  if (step.outcome !== undefined) {
    return step.outcome.status === "completed" ? "done" : "failed";
  }
  if (state.paused?.key === step.key) return "blocked";
  if (step.wait !== undefined) {
    if (step.wait.kind === "request") return "blocked";
    if (
      step.wait.kind === "session_turn" ||
      step.wait.kind === "session_turns" ||
      step.wait.kind === "session_operation"
    ) {
      return "active";
    }
    return "waiting";
  }
  return "active";
}

function stepLabel(step: StepAttemptState): string {
  const cleaned = step.key.replace(/^label:/, "").trim();
  if (cleaned.length > 0 && cleaned !== step.action) return cleaned;
  return step.action;
}

function stepBranchKey(step: StepAttemptState): string {
  if (step.branch !== undefined && step.branch.length > 0) return step.branch;
  const slash = step.key.indexOf("/");
  if (slash > 0) return step.key.slice(0, slash);
  return "";
}

function sessionsForStep(
  step: StepAttemptState,
  store: RunStore,
): SessionRecordState[] {
  const refs = new Set<string>();
  const out: SessionRecordState[] = [];
  const add = (sess: SessionRecordState | undefined): void => {
    if (sess === undefined || refs.has(sess.ref)) return;
    refs.add(sess.ref);
    out.push(sess);
  };
  if (step.wait?.kind === "session_turn") {
    add(store.sessionByRefOrId(step.wait.session));
  } else if (step.wait?.kind === "session_turns") {
    for (const h of step.wait.handles) add(store.sessionByRefOrId(h.session));
  } else if (step.wait?.kind === "session_operation") {
    add(store.sessionByOperation(step.wait.op, true));
  }
  if (step.resource?.kind === "session") {
    add(store.sessionByRefOrId(step.resource.ref));
  }
  if (step.input !== null && typeof step.input === "object" && !Array.isArray(step.input)) {
    const raw = (step.input as { readonly session?: unknown }).session;
    if (typeof raw === "string" && raw.length > 0) {
      add(store.sessionByRefOrId(raw));
    }
  }
  add(store.sessionByOperation(step.operationId, true));
  return out;
}

function aggregateSessionMetrics(
  sessions: readonly SessionRecordState[],
): {
  readonly hasSession: boolean;
  readonly rounds: number;
  readonly turns: number;
  readonly toolCalls: number;
  readonly activeTool?: string;
  readonly owner?: string;
} {
  if (sessions.length === 0) {
    return { hasSession: false, rounds: 0, turns: 0, toolCalls: 0 };
  }
  let rounds = 0;
  let turns = 0;
  let toolCalls = 0;
  let activeTool: string | undefined;
  let owner: string | undefined;
  for (const s of sessions) {
    rounds += s.rounds;
    turns += s.lastTurn ?? 0;
    toolCalls += s.toolCalls;
    if (!s.ended && s.activeTool !== undefined && activeTool === undefined) {
      activeTool = s.activeTool;
    }
    if (owner === undefined) owner = s.id;
  }
  return {
    hasSession: true,
    rounds,
    turns,
    toolCalls,
    ...(activeTool === undefined ? {} : { activeTool }),
    ...(owner === undefined ? {} : { owner }),
  };
}

interface HistoricalWorkflowEstimates {
  readonly estimatedRounds?: number;
  readonly estimatedCalls?: number;
  readonly byPhase: ReadonlyMap<string, { readonly estimatedRounds?: number; readonly estimatedCalls?: number }>;
}

function workflowIdentityKey(workflow: WorkflowId | undefined, file: string): string {
  return workflow !== undefined ? `wf:${workflow}` : `file:${file}`;
}

/**
 * Compute median realized rounds and tool calls per workflow + phase from completed
 * historical runs in `RunStore` (never invokes `store.get`, preserving keyed lookup isolation).
 */
function computeWorkflowHistoricalEstimates(args: {
  readonly runId: RunId;
  readonly workflowKey: string;
  readonly store: RunStore;
}): HistoricalWorkflowEstimates {
  const runRoundSamples: number[] = [];
  const runCallSamples: number[] = [];
  const phaseRoundSamples = new Map<string, number[]>();
  const phaseCallSamples = new Map<string, number[]>();

  for (const candidate of args.store.all()) {
    if (candidate.run === args.runId) continue;
    if (candidate.supersededBy !== undefined) continue;
    if (candidate.finished?.outcome.status !== "done") continue;
    if (workflowIdentityKey(candidate.requested.workflow, candidate.requested.file) !== args.workflowKey) {
      continue;
    }

    // Per-phase realized metrics (deduplicating sessions within each phase).
    const sessionsByPhase = new Map<string, Map<string, SessionRecordState>>();
    const allRunSessions = new Map<string, SessionRecordState>();
    for (const s of args.store.sessionsOf(candidate.run)) {
      allRunSessions.set(s.ref, s);
    }

    for (const step of candidate.steps.values()) {
      if (step.key.includes("~")) continue;
      const bound = sessionsForStep(step, args.store);
      for (const s of bound) allRunSessions.set(s.ref, s);
      const phaseTitle = step.phase ?? candidate.stepPhases.get(step.key);
      if (phaseTitle === undefined || bound.length === 0) continue;
      let phaseSessions = sessionsByPhase.get(phaseTitle);
      if (phaseSessions === undefined) {
        phaseSessions = new Map();
        sessionsByPhase.set(phaseTitle, phaseSessions);
      }
      for (const s of bound) phaseSessions.set(s.ref, s);
    }

    let runRounds = 0;
    let runCalls = 0;
    for (const s of allRunSessions.values()) {
      runRounds += s.rounds;
      runCalls += s.toolCalls;
    }
    if (runRounds > 0) runRoundSamples.push(runRounds);
    if (runCalls > 0) runCallSamples.push(runCalls);

    for (const [phaseTitle, phaseSessions] of sessionsByPhase) {
      let pRounds = 0;
      let pCalls = 0;
      for (const s of phaseSessions.values()) {
        pRounds += s.rounds;
        pCalls += s.toolCalls;
      }
      if (pRounds > 0) {
        let arr = phaseRoundSamples.get(phaseTitle);
        if (arr === undefined) {
          arr = [];
          phaseRoundSamples.set(phaseTitle, arr);
        }
        arr.push(pRounds);
      }
      if (pCalls > 0) {
        let arr = phaseCallSamples.get(phaseTitle);
        if (arr === undefined) {
          arr = [];
          phaseCallSamples.set(phaseTitle, arr);
        }
        arr.push(pCalls);
      }
    }
  }

  const byPhase = new Map<string, { readonly estimatedRounds?: number; readonly estimatedCalls?: number }>();
  const phaseTitles = new Set<string>([...phaseRoundSamples.keys(), ...phaseCallSamples.keys()]);
  for (const title of phaseTitles) {
    const estimatedRounds = medianPositiveInt(phaseRoundSamples.get(title) ?? []);
    const estimatedCalls = medianPositiveInt(phaseCallSamples.get(title) ?? []);
    if (estimatedRounds !== undefined || estimatedCalls !== undefined) {
      byPhase.set(title, {
        ...(estimatedRounds === undefined ? {} : { estimatedRounds }),
        ...(estimatedCalls === undefined ? {} : { estimatedCalls }),
      });
    }
  }

  const estimatedRounds = medianPositiveInt(runRoundSamples);
  const estimatedCalls = medianPositiveInt(runCallSamples);
  return {
    ...(estimatedRounds === undefined ? {} : { estimatedRounds }),
    ...(estimatedCalls === undefined ? {} : { estimatedCalls }),
    byPhase,
  };
}

function buildWorkflowRunProgress(args: {
  readonly runId: RunId;
  readonly runName: string;
  readonly state: RunRecordState | undefined;
  readonly dbRow: WorkflowRunRow | undefined;
  readonly db: WorkflowDb | undefined;
  readonly store: RunStore;
  readonly runState: "running" | "paused" | "finished";
  readonly outcomeStatus: RunOutcome["status"] | undefined;
}): ProgressSummary | undefined {
  const { runId, runName, state, dbRow, db, store, runState, outcomeStatus } = args;
  const declared: WorkflowPhases | undefined =
    state?.declaredPhases ?? (dbRow === undefined ? undefined : decodeJson<WorkflowPhases>(dbRow.phasesJson));
  const rawSteps = state === undefined
    ? []
    : [...state.steps.values()]
        .filter((s) => !s.key.includes("~"))
        .sort((a, b) => Number(a.startedSeq) - Number(b.startedSeq) || a.key.localeCompare(b.key));
  const runSessions = store.sessionsOf(runId);

  interface InternalSegment {
    readonly id: string;
    readonly title: string;
    readonly state: ProgressNodeState;
    readonly predecessors: readonly string[];
    readonly hasSession: boolean;
    readonly rounds: number;
    readonly turns: number;
    readonly steps: number;
    readonly toolCalls: number;
    readonly activeTool?: string;
    readonly owner?: string;
    readonly phaseIndex?: number;
  }

  const segments: InternalSegment[] = [];
  const attributedSessions = new Set<string>();

  const makeStepSegment = (
    step: StepAttemptState,
    predecessors: readonly string[],
    phaseIndex?: number,
  ): InternalSegment => {
    const bound = sessionsForStep(step, store);
    for (const s of bound) attributedSessions.add(s.ref);
    const metrics = aggregateSessionMetrics(bound);
    const st = stepProgressState(step, state!);
    return {
      id: `step:${step.key}`,
      title: stepLabel(step),
      state: st,
      predecessors,
      hasSession: metrics.hasSession,
      rounds: metrics.rounds,
      turns: metrics.turns,
      steps: st === "waiting" ? 0 : 1,
      toolCalls: metrics.toolCalls,
      ...(metrics.activeTool === undefined ? {} : { activeTool: metrics.activeTool }),
      ...(metrics.owner === undefined ? {} : { owner: metrics.owner }),
      ...(phaseIndex === undefined ? {} : { phaseIndex }),
    };
  };

  interface PhaseBucket {
    readonly index: number;
    readonly id: string;
    readonly title: string;
    readonly state: ProgressNodeState;
    readonly segmentIds: string[];
    readonly stepSegments: InternalSegment[];
  }

  const phaseBuckets: PhaseBucket[] = [];

  if (declared !== undefined && declared.length > 0) {
    const activePhaseTitles = new Set<string>();
    if (state !== undefined && state.branchPhases.size > 0) {
      for (const title of state.branchPhases.values()) activePhaseTitles.add(title);
    } else if (db?.open) {
      for (const branch of db.listBranches(runId)) {
        if (branch.phase !== null) activePhaseTitles.add(branch.phase);
      }
    }
    let furthestActiveIdx = -1;
    for (let i = 0; i < declared.length; i += 1) {
      const title = declared[i]!.title;
      if (activePhaseTitles.has(title) || state?.reachedPhases.has(title)) {
        furthestActiveIdx = i;
      }
    }

    const stepsByPhase = new Map<string, StepAttemptState[]>();
    for (const step of rawSteps) {
      const phaseTitle = step.phase ?? state?.stepPhases.get(step.key);
      if (phaseTitle === undefined) continue;
      let list = stepsByPhase.get(phaseTitle);
      if (list === undefined) {
        list = [];
        stepsByPhase.set(phaseTitle, list);
      }
      list.push(step);
    }

    let prevSinkIds: string[] = [];
    for (let idx = 0; idx < declared.length; idx += 1) {
      const phaseDef = declared[idx]!;
      const phaseId = `phase:${String(idx + 1)}`;
      const phaseSteps = stepsByPhase.get(phaseDef.title) ?? [];

      if (phaseSteps.length > 0) {
        const branchLast = new Map<string, string>();
        const builtSteps: InternalSegment[] = [];
        for (const step of phaseSteps) {
          const branch = stepBranchKey(step);
          const prevInBranch = branchLast.get(branch);
          const preds = prevInBranch === undefined ? prevSinkIds : [prevInBranch];
          const seg = makeStepSegment(step, preds, idx);
          segments.push(seg);
          builtSteps.push(seg);
          branchLast.set(branch, seg.id);
        }
        prevSinkIds = [...branchLast.values()];

        let pState: ProgressNodeState = "done";
        if (builtSteps.some((s) => s.state === "blocked")) pState = "blocked";
        else if (builtSteps.some((s) => s.state === "failed")) pState = "failed";
        else if (builtSteps.some((s) => s.state === "active")) pState = "active";
        else if (builtSteps.some((s) => s.state === "waiting")) pState = "waiting";
        else if (builtSteps.every((s) => s.state === "skipped")) pState = "skipped";

        phaseBuckets.push({
          index: idx,
          id: phaseId,
          title: phaseDef.title,
          state: pState,
          segmentIds: builtSteps.map((s) => s.id),
          stepSegments: builtSteps,
        });
      } else {
        let pState: ProgressNodeState;
        if (runState === "finished" && outcomeStatus === "done") {
          pState = "done";
        } else if (activePhaseTitles.has(phaseDef.title)) {
          pState = outcomeStatus === "failed" ? "failed" : runState === "paused" ? "blocked" : "active";
        } else if (idx < furthestActiveIdx && (state?.reachedPhases.has(phaseDef.title) ?? false)) {
          pState = "done";
        } else if (idx === furthestActiveIdx) {
          pState = outcomeStatus === "failed" ? "failed" : runState === "paused" ? "blocked" : "active";
        } else {
          pState = "waiting";
        }

        const seg: InternalSegment = {
          id: phaseId,
          title: phaseDef.title,
          state: pState,
          predecessors: prevSinkIds,
          hasSession: false,
          rounds: 0,
          turns: 0,
          steps: pState === "waiting" ? 0 : 1,
          toolCalls: 0,
          phaseIndex: idx,
        };
        segments.push(seg);
        prevSinkIds = [phaseId];
        phaseBuckets.push({
          index: idx,
          id: phaseId,
          title: phaseDef.title,
          state: pState,
          segmentIds: [phaseId],
          stepSegments: [],
        });
      }
    }
  } else if (rawSteps.length > 0) {
    const branchLast = new Map<string, string>();
    for (const step of rawSteps) {
      const branch = stepBranchKey(step);
      const prevInBranch = branchLast.get(branch);
      const seg = makeStepSegment(step, prevInBranch === undefined ? [] : [prevInBranch]);
      segments.push(seg);
      branchLast.set(branch, seg.id);
    }
  } else {
    // Fresh run with no declared phases and no steps yet: project run + any owned sessions.
    if (runSessions.length > 0) {
      for (const s of runSessions) {
        attributedSessions.add(s.ref);
        segments.push({
          id: `session:${s.id}`,
          title: s.id,
          state: s.ended ? "done" : runState === "paused" ? "blocked" : "active",
          predecessors: [],
          hasSession: true,
          rounds: s.rounds,
          turns: s.lastTurn ?? 0,
          steps: 1,
          toolCalls: s.toolCalls,
          ...(!s.ended && s.activeTool !== undefined ? { activeTool: s.activeTool } : {}),
          owner: s.id,
        });
      }
    } else {
      const st: ProgressNodeState =
        outcomeStatus === "failed"
          ? "failed"
          : runState === "paused"
            ? "blocked"
            : state?.started !== undefined || dbRow?.startedAt !== null
              ? "active"
              : "waiting";
      segments.push({
        id: runId,
        title: runName,
        state: st,
        predecessors: [],
        hasSession: false,
        rounds: 0,
        turns: 0,
        steps: st === "waiting" ? 0 : 1,
        toolCalls: 0,
      });
    }
  }

  // Fold any run-owned sessions not already bound to a specific step (never double-counted).
  let unattributedToolCalls = 0;
  const unattributedSessions = runSessions.filter((s) => !attributedSessions.has(s.ref));
  for (const s of unattributedSessions) {
    unattributedToolCalls += s.toolCalls;
  }

  // Enforce Kimi homogeneous-unit rule:
  // - If all realized segments are session-backed with exact rounds > 0 -> "rounds"
  // - Else if all realized segments are session-backed with rounds or turns -> homogeneous "turns" fallback
  // - Else -> workflow DAG in "steps" (never mixes steps with rounds!)
  // Only feed realized or actual step segments into Kimi CPM — unstarted future
  // declared phase placeholders (`phase:N`, `state === "waiting"`, no steps yet) stay in
  // the visual tree without spuriously claiming bottleneck over the active critical step.
  const cpmSegments = segments.filter(
    (s) => !(s.state === "waiting" && s.steps === 0 && !s.hasSession && s.id.startsWith("phase:")),
  );
  const realized = cpmSegments.filter((s) => s.state !== "waiting");
  const allRealizedHaveRounds =
    realized.length > 0 && realized.every((s) => s.hasSession && s.rounds > 0);
  const allRealizedHaveTurns =
    realized.length > 0 && realized.every((s) => s.hasSession && (s.rounds > 0 || s.turns > 0));

  const cpmInputs: KimiSegmentInput[] = cpmSegments.map((s) => {
    const isRealized = s.state !== "waiting";
    if (allRealizedHaveRounds) {
      return {
        id: s.id,
        title: s.title,
        state: s.state,
        predecessors: s.predecessors,
        rounds: isRealized ? s.rounds : 0,
        turns: isRealized ? Math.max(s.turns, s.rounds > 0 ? 1 : 0) : 0,
        toolCalls: s.toolCalls,
        coverage: "exact",
        ...(s.owner === undefined ? {} : { owner: s.owner }),
      };
    }
    if (allRealizedHaveTurns) {
      return {
        id: s.id,
        title: s.title,
        state: s.state,
        predecessors: s.predecessors,
        ...(s.rounds > 0 ? { rounds: s.rounds } : {}),
        turns: isRealized ? Math.max(s.turns, s.rounds > 0 ? 1 : 0) : 0,
        toolCalls: s.toolCalls,
        coverage: s.rounds > 0 ? "exact" : "turn-fallback",
        ...(s.owner === undefined ? {} : { owner: s.owner }),
      };
    }
    return {
      id: s.id,
      title: s.title,
      state: s.state,
      predecessors: s.predecessors,
      steps: s.steps,
      toolCalls: s.toolCalls,
      ...(s.owner === undefined ? {} : { owner: s.owner }),
    };
  });

  const cpm = computeKimiCpm(
    cpmInputs,
    allRealizedHaveRounds || allRealizedHaveTurns ? {} : { preferredUnit: "steps" },
  );

  const toStepNode = (s: InternalSegment): ProgressNode => ({
    id: s.id,
    title: s.title,
    state: s.state,
    ...(cpm.criticalSet.has(s.id) ? { critical: true } : {}),
    ...(s.rounds > 0 ? { rounds: s.rounds } : {}),
    ...(s.toolCalls > 0 ? { toolCalls: s.toolCalls } : {}),
    ...(s.activeTool === undefined ? {} : { activeTool: s.activeTool }),
    ...(s.owner === undefined ? {} : { owner: s.owner }),
  });

  let tree: ProgressNode[];
  let done: number | undefined;
  let total: number | undefined;

  const workflowId = (state?.requested.workflow ?? (dbRow?.workflowId as WorkflowId | null | undefined)) ?? undefined;
  const workflowFile = state?.requested.file ?? dbRow?.file ?? runId;
  const history =
    runState === "finished"
      ? undefined
      : computeWorkflowHistoricalEstimates({
          runId,
          workflowKey: workflowIdentityKey(workflowId, workflowFile),
          store,
        });

  if (phaseBuckets.length > 0) {
    done = phaseBuckets.filter((p) => p.state === "done").length;
    total = phaseBuckets.length;
    tree = phaseBuckets.map<ProgressNode>((p) => {
      const isCritical = p.segmentIds.some((id) => cpm.criticalSet.has(id));
      const pRounds = p.stepSegments.reduce((acc, s) => acc + s.rounds, 0);
      const pToolCalls = p.stepSegments.reduce((acc, s) => acc + s.toolCalls, 0);
      const activeTool = p.stepSegments.find((s) => s.activeTool !== undefined)?.activeTool;
      const doneSteps = p.stepSegments.filter((s) => s.state === "done").length;
      const children = p.stepSegments.map(toStepNode);
      const phaseEst =
        p.state !== "done" && p.state !== "skipped" ? history?.byPhase.get(p.title) : undefined;
      const hasPhaseEst =
        phaseEst !== undefined &&
        (phaseEst.estimatedCalls !== undefined || phaseEst.estimatedRounds !== undefined);
      return {
        id: p.id,
        title: p.title,
        state: p.state,
        ...(p.stepSegments.length > 0 ? { done: doneSteps, total: p.stepSegments.length } : {}),
        ...(isCritical ? { critical: true } : {}),
        ...(pRounds > 0 ? { rounds: pRounds } : {}),
        ...(pToolCalls > 0 ? { toolCalls: pToolCalls } : {}),
        ...(hasPhaseEst && phaseEst.estimatedCalls !== undefined
          ? { estimatedCalls: phaseEst.estimatedCalls }
          : {}),
        ...(hasPhaseEst && phaseEst.estimatedRounds !== undefined
          ? { estimatedRounds: phaseEst.estimatedRounds }
          : {}),
        ...(hasPhaseEst ? { estimateSource: "history" as const } : {}),
        ...(activeTool === undefined ? {} : { activeTool }),
        ...(children.length > 0 ? { children } : {}),
      };
    });
  } else {
    tree = segments.map(toStepNode);
  }

  const totalToolCalls = cpm.toolCalls + unattributedToolCalls;
  const bottleneck = cpm.bottlenecks[0];
  const hasRunEst =
    history !== undefined &&
    (history.estimatedCalls !== undefined || history.estimatedRounds !== undefined);

  return {
    unit: cpm.unit,
    criticalSteps: cpm.criticalSteps,
    totalWork: cpm.totalWork,
    parallelism: cpm.parallelism,
    ...(totalToolCalls > 0 ? { toolCalls: totalToolCalls } : {}),
    ...(hasRunEst && history.estimatedCalls !== undefined
      ? { estimatedCalls: history.estimatedCalls }
      : {}),
    ...(hasRunEst && history.estimatedRounds !== undefined
      ? { estimatedRounds: history.estimatedRounds }
      : {}),
    ...(hasRunEst ? { estimateSource: "history" as const } : {}),
    ...(done === undefined ? {} : { done }),
    ...(total === undefined ? {} : { total }),
    ...(bottleneck === undefined ? {} : { bottleneck }),
    tree: boundProgressTree(tree),
  };
}

function redactProgressNodes(
  nodes: readonly ProgressNode[],
  prefix: string,
): ProgressNode[] {
  return nodes.map((node, index) => {
    const label = `${prefix} ${String(index + 1)}`;
    const children =
      node.children !== undefined && node.children.length > 0
        ? redactProgressNodes(node.children, "step")
        : undefined;
    return {
      ...node,
      title: label,
      ...(children === undefined ? {} : { children }),
    };
  });
}

function waitRowFromStepSpec(
  run: RunId,
  runName: string,
  stepKey: string,
  spec: StepWaitSpec,
  meta: {
    readonly createdAt: number;
    readonly directory?: string;
    readonly starter?: Principal;
    readonly parentRun?: string;
  },
  store: RunStore,
): WorkflowWaitSurfaceRow[] {
  const base = {
    run,
    runName,
    stepKey,
    ...(meta.directory === undefined ? {} : { directory: meta.directory }),
    ...(meta.starter === undefined ? {} : { starter: meta.starter }),
    ...(meta.parentRun === undefined ? {} : { parentRun: meta.parentRun }),
    createdAt: meta.createdAt,
  };

  switch (spec.kind) {
    case "timer":
      return [
        {
          ...base,
          waitKey: stepWaitKey(run, stepKey),
          kind: "timer",
          wakeAt: spec.wakeAt,
        },
      ];
    case "request": {
      const reqState = store.request(spec.requestId);
      if (reqState !== undefined && reqState.status !== "open") return [];
      return [
        {
          ...base,
          waitKey: stepWaitKey(run, stepKey),
          kind: "request",
          requestId: spec.requestId,
          ...(spec.wakeAt === undefined ? {} : { wakeAt: spec.wakeAt }),
        },
      ];
    }
    case "child_run":
      return [
        {
          ...base,
          waitKey: stepWaitKey(run, stepKey),
          kind: "child_run",
          childRun: store.followSuperseded(spec.childRun),
        },
      ];
    case "session_turn":
      return [
        {
          ...base,
          waitKey: stepWaitKey(run, stepKey),
          kind: "session",
          sessionRef: spec.session,
          sessionId: sessionIdFromRef(spec.session, store),
          ...(spec.wakeAt === undefined ? {} : { wakeAt: spec.wakeAt }),
        },
      ];
    case "session_turns": {
      const first = spec.handles[0];
      return [
        {
          ...base,
          waitKey: stepWaitKey(run, stepKey),
          kind: "session",
          ...(first === undefined
            ? {}
            : { sessionRef: first.session, sessionId: sessionIdFromRef(first.session, store) }),
          ...(spec.wakeAt === undefined ? {} : { wakeAt: spec.wakeAt }),
        },
      ];
    }
    case "session_operation":
      return [
        {
          ...base,
          waitKey: stepWaitKey(run, stepKey),
          kind: "session",
          ...(spec.deadline === undefined ? {} : { wakeAt: spec.deadline }),
        },
      ];
    case "record":
      return [
        {
          ...base,
          waitKey: stepWaitKey(run, stepKey),
          kind: "event",
          eventType: spec.type,
          ...(spec.wakeAt === undefined ? {} : { wakeAt: spec.wakeAt }),
        },
      ];
    case "any":
      return spec.sources.flatMap((src, idx) =>
        waitRowFromAnySource(run, runName, stepKey, src, src.tag ?? String(idx), meta, store),
      );
  }
}

function waitRowFromAnySource(
  run: RunId,
  runName: string,
  stepKey: string,
  src: WaitAnySourceSpec,
  sourceKey: string,
  meta: {
    readonly createdAt: number;
    readonly directory?: string;
    readonly starter?: Principal;
    readonly parentRun?: string;
  },
  store: RunStore,
): WorkflowWaitSurfaceRow[] {
  const base = {
    waitKey: stepWaitKey(run, stepKey, sourceKey),
    run,
    runName,
    stepKey,
    ...(meta.directory === undefined ? {} : { directory: meta.directory }),
    ...(meta.starter === undefined ? {} : { starter: meta.starter }),
    ...(meta.parentRun === undefined ? {} : { parentRun: meta.parentRun }),
    createdAt: meta.createdAt,
  };
  switch (src.kind) {
    case "timer":
      return [{ ...base, kind: "timer", wakeAt: src.wakeAt }];
    case "request": {
      const reqState = store.request(src.requestId);
      if (reqState !== undefined && reqState.status !== "open") return [];
      return [{ ...base, kind: "request", requestId: src.requestId }];
    }
    case "child":
      return [{ ...base, kind: "child_run", childRun: store.followSuperseded(src.childRun) }];
    case "turn":
      return [
        {
          ...base,
          kind: "session",
          sessionRef: src.session,
          sessionId: sessionIdFromRef(src.session, store),
        },
      ];
    case "event":
      return [{ ...base, kind: "event", eventType: src.type }];
    case "message":
      return [{ ...base, kind: "event", eventType: "message" }];
  }
}

function waitRowFromDb(
  row: WorkflowWaitRow,
  run: RunId,
  runName: string,
  meta: {
    readonly directory?: string;
    readonly starter?: Principal;
    readonly parentRun?: string;
  },
  store: RunStore,
): WorkflowWaitSurfaceRow | null {
  const sourceSuffix = row.sourceKey === null ? undefined : row.sourceKey;
  const waitKey = stepWaitKey(run, row.key, sourceSuffix);
  const base = {
    waitKey,
    run,
    runName,
    stepKey: row.key,
    ...(meta.directory === undefined ? {} : { directory: meta.directory }),
    ...(meta.starter === undefined ? {} : { starter: meta.starter }),
    ...(meta.parentRun === undefined ? {} : { parentRun: meta.parentRun }),
    createdAt: row.createdAt,
    ...(row.wakeAt === null ? {} : { wakeAt: row.wakeAt }),
  };

  if (row.kind === "timer") {
    return { ...base, kind: "timer" };
  }
  if (row.kind === "request") {
    const reqId = row.targetId ?? undefined;
    if (reqId !== undefined) {
      const reqState = store.request(reqId);
      if (reqState !== undefined && reqState.status !== "open") return null;
    }
    return { ...base, kind: "request", ...(reqId === undefined ? {} : { requestId: reqId }) };
  }
  if (row.kind === "child_run" || row.kind === "child") {
    const parsedChild = row.targetId !== null ? RunId.safeParse(row.targetId) : undefined;
    return {
      ...base,
      kind: "child_run",
      ...(parsedChild?.success ? { childRun: store.followSuperseded(parsedChild.data) } : {}),
    };
  }
  if (row.kind === "session_turn" || row.kind === "session_turns" || row.kind === "turn" || row.kind === "session_operation") {
    const ref = row.kind === "session_operation" ? undefined : (row.targetId ?? undefined);
    return {
      ...base,
      kind: "session",
      ...(ref === undefined ? {} : { sessionRef: ref, sessionId: sessionIdFromRef(ref, store) }),
    };
  }
  return {
    ...base,
    kind: "event",
    ...(row.eventType === null ? {} : { eventType: row.eventType }),
  };
}

/** Materialize all active waits for ONE `runId` (never reads any other run). */
function readWaitsForRun(
  runId: string,
  store: RunStore,
  db: WorkflowDb | undefined,
): WorkflowWaitSurfaceRow[] {
  const parsedId = RunId.safeParse(runId);
  if (!parsedId.success) return [];

  const dbRow = db?.open ? db.getRun(runId) : undefined;
  const state = store.get(runId);
  if (dbRow === undefined && state === undefined) return [];

  // Finished or superseded runs have no active waits.
  if (state?.finished !== undefined || state?.supersededBy !== undefined) return [];
  if (dbRow !== undefined && (dbRow.finishedAt !== null || dbRow.supersededBy !== null)) return [];

  const run = parsedId.data;
  const file = state?.requested.file ?? dbRow?.file ?? run;
  const label = state?.requested.label ?? dbRow?.label ?? undefined;
  const runName = runDisplayName(label, file);
  const directory = state?.requested.directory ?? dbRow?.directory ?? undefined;
  const starter = store.starterOf(run);
  const parentRun = state?.requested.parent?.run ?? dbRow?.parentRunId ?? store.parentOf(run);
  const meta = { directory, starter, parentRun };

  const out: WorkflowWaitSurfaceRow[] = [];
  const seenKeys = new Set<string>();
  const coveredRequests = new Set<string>();

  const pushRow = (w: WorkflowWaitSurfaceRow | null): void => {
    if (w === null || seenKeys.has(w.waitKey)) return;
    seenKeys.add(w.waitKey);
    if (w.requestId !== undefined) coveredRequests.add(w.requestId);
    out.push(w);
  };

  // 1. Persisted waits from `workflow_waits` when DB is open; otherwise `RunStore.openWaits`.
  const dbWaits = db?.open ? db.listOpenWaits(run) : [];
  if (dbWaits.length > 0) {
    for (const dbWait of dbWaits) {
      pushRow(waitRowFromDb(dbWait, run, runName, meta, store));
    }
  } else if (state !== undefined && state.openWaits.size > 0) {
    for (const [stepKey, spec] of state.openWaits) {
      const step = state.steps.get(stepKey);
      const createdAt = step?.startedAt ?? state.startedAt ?? state.requestedAt;
      for (const w of waitRowFromStepSpec(run, runName, stepKey, spec, { ...meta, createdAt }, store)) {
        pushRow(w);
      }
    }
  }

  // 2. Any open Niwa requests belonging to this run not already represented by a step wait.
  const openReqs = store.openRequestsOf(run);
  for (const reqId of openReqs) {
    if (coveredRequests.has(reqId)) continue;
    const req = store.request(reqId);
    pushRow({
      waitKey: requestWaitKey(run, reqId),
      run,
      runName,
      kind: "request",
      requestId: reqId,
      ...(directory === undefined ? {} : { directory }),
      ...(starter === undefined ? {} : { starter }),
      ...(parentRun === undefined ? {} : { parentRun }),
      createdAt: req?.at ?? state?.requestedAt ?? dbRow?.requestedAt ?? 0,
    });
  }

  // 3. Paused runs waiting on human action without a single backing request id.
  const paused = state?.paused ?? (dbRow === undefined ? undefined : decodeJson<PauseState>(dbRow.pausedJson));
  const rawManual =
    state?.manualPause ?? (dbRow === undefined ? undefined : decodeJson<ManualPauseState>(dbRow.manualPauseJson));
  const inFlight = state === undefined ? 0 : store.inFlightNonWaitSteps(run).length;
  const isManualPaused =
    rawManual !== undefined &&
    (rawManual.kind === "deadline" ||
      (inFlight === 0 && (state?.started !== undefined || dbRow?.startedAt !== null || out.length > 0)));

  if (paused !== undefined && coveredRequests.size !== 1) {
    pushRow({
      waitKey: pauseWaitKey(run),
      run,
      runName,
      ...(paused.key === undefined ? {} : { stepKey: paused.key }),
      kind: "paused",
      pauseReason: paused.reason,
      ...(directory === undefined ? {} : { directory }),
      ...(starter === undefined ? {} : { starter }),
      ...(parentRun === undefined ? {} : { parentRun }),
      createdAt: paused.at,
    });
  } else if (isManualPaused && rawManual !== undefined && coveredRequests.size !== 1) {
    const isDeadline = rawManual.kind === "deadline";
    pushRow({
      waitKey: pauseWaitKey(run),
      run,
      runName,
      kind: isDeadline ? "deadline_pause" : "paused",
      ...(isDeadline && rawManual.deadline !== undefined ? { wakeAt: rawManual.deadline } : {}),
      pauseReason: isDeadline ? "Истёк срок выполнения" : "Приостановлен владельцем",
      manualPause: true,
      ...(directory === undefined ? {} : { directory }),
      ...(starter === undefined ? {} : { starter }),
      ...(parentRun === undefined ? {} : { parentRun }),
      createdAt: rawManual.at,
    });
  }

  return out;
}

function redactRunRow(
  row: WorkflowRunSurfaceRow,
  audience: "publicLine" | "model",
): WorkflowRunSafeRow {
  const redactedProgress =
    row.progress === undefined
      ? undefined
      : redactProgressForAudience(
          {
            ...row.progress,
            ...(row.progress.bottleneck === undefined
              ? {}
              : {
                  bottleneck: {
                    id: row.progress.bottleneck.id,
                    title: row.progress.bottleneck.id,
                    ...(row.progress.bottleneck.owner === undefined
                      ? {}
                      : { owner: row.progress.bottleneck.owner }),
                  },
                }),
            tree: redactProgressNodes(row.progress.tree, "phase"),
          },
          audience,
        );

  const safe: WorkflowRunSafeRow = {
    run: row.run,
    name: row.run,
    ...(row.workflow === undefined ? {} : { workflow: row.workflow }),
    state: row.state,
    statusValue: row.statusValue,
    ...(row.outcomeStatus === undefined ? {} : { outcomeStatus: row.outcomeStatus }),
    ...(row.pauseChoices === undefined ? {} : { pauseChoices: row.pauseChoices }),
    ...(row.manualPause === undefined ? {} : { manualPause: row.manualPause }),
    openRequests: row.openRequests,
    ...(row.currentPhase === undefined
      ? {}
      : {
          currentPhase: {
            name: `phase ${String(row.currentPhase.step)}/${String(row.currentPhase.total)}`,
            step: row.currentPhase.step,
            total: row.currentPhase.total,
          },
        }),
    ...(redactedProgress === undefined ? {} : { progress: redactedProgress }),
    ...(row.parentRun === undefined ? {} : { parentRun: row.parentRun }),
    ...(audience === "model" && row.watchedMissions !== undefined ? { watchedMissions: row.watchedMissions } : {}),
    sessionIds: row.sessionIds,
    ...(row.deadline === undefined ? {} : { deadline: row.deadline }),
    requestedAt: row.requestedAt,
    ...(row.startedAt === undefined ? {} : { startedAt: row.startedAt }),
    ...(row.finishedAt === undefined ? {} : { finishedAt: row.finishedAt }),
    revisable: row.revisable,
    redacted: true,
  };
  if (row.directory !== undefined) {
    redactedRealDirs.set(safe, safeRealpath(row.directory));
  }
  return safe;
}

function redactWaitRow(row: WorkflowWaitSurfaceRow): WorkflowWaitSafeRow {
  const safe: WorkflowWaitSafeRow = {
    waitKey: row.waitKey,
    run: row.run,
    runName: row.run,
    kind: row.kind,
    ...(row.wakeAt === undefined ? {} : { wakeAt: row.wakeAt }),
    ...(row.requestId === undefined ? {} : { requestId: row.requestId }),
    ...(row.sessionId === undefined ? {} : { sessionId: row.sessionId }),
    ...(row.childRun === undefined ? {} : { childRun: row.childRun }),
    ...(row.manualPause === undefined ? {} : { manualPause: row.manualPause }),
    ...(row.parentRun === undefined ? {} : { parentRun: row.parentRun }),
    createdAt: row.createdAt,
    redacted: true,
  };
  if (row.directory !== undefined) {
    redactedRealDirs.set(safe, safeRealpath(row.directory));
  }
  return safe;
}

function extractRequestRun(data: unknown): string | undefined {
  const from = (data as { from?: { kind?: unknown; id?: unknown } } | undefined)?.from;
  if (from?.kind === "client" && typeof from.id === "string" && from.id.startsWith("run:")) {
    return from.id.slice(4);
  }
  return undefined;
}

/** Build the workflow `Source`s, `workflows.runs` / `workflows.waits` slices, and `workflow` UI module manifest. */
export function createWorkflowSurface(deps: WorkflowSurfaceDeps): {
  readonly runsSource: Source<string, WorkflowRunSurfaceRow, WorkflowRunSafeRow>;
  readonly waitsSource: Source<string, WorkflowWaitSurfaceRow, WorkflowWaitSafeRow>;
  readonly slices: readonly SliceSpec<any>[];
  readonly uiModule: UiModule;
} {
  const syncStore = (at?: ReadSnapshot): RunStore => {
    const reader = at?.journal ?? deps.journal?.();
    if (reader !== undefined) deps.store.catchUp(reader);
    return deps.store;
  };

  // Keyed reverse indices for wait invalidation without full partition resets.
  const knownWaitKeysByRun = new Map<string, Set<string>>();
  const knownWaitKeysByRequest = new Map<string, Set<string>>();

  const recordKnownWaits = (runId: string, rows: readonly WorkflowWaitSurfaceRow[]): void => {
    const prev = knownWaitKeysByRun.get(runId);
    if (prev !== undefined) {
      for (const [reqId, keys] of knownWaitKeysByRequest) {
        for (const oldKey of prev) keys.delete(oldKey);
        if (keys.size === 0) knownWaitKeysByRequest.delete(reqId);
      }
    }
    if (rows.length === 0) {
      knownWaitKeysByRun.delete(runId);
      return;
    }
    const next = new Set<string>();
    for (const row of rows) {
      next.add(row.waitKey);
      if (row.requestId !== undefined) {
        let reqSet = knownWaitKeysByRequest.get(row.requestId);
        if (reqSet === undefined) {
          reqSet = new Set();
          knownWaitKeysByRequest.set(row.requestId, reqSet);
        }
        reqSet.add(row.waitKey);
      }
    }
    knownWaitKeysByRun.set(runId, next);
  };

  const runsForRequestId = (requestId: string): string[] => {
    const runIds = new Set<string>();
    const fromStore = deps.store.request(requestId)?.fromRun;
    if (fromStore !== undefined) runIds.add(fromStore);
    const knownKeys = knownWaitKeysByRequest.get(requestId);
    if (knownKeys !== undefined) {
      for (const k of knownKeys) {
        const run = runIdFromWaitKey(k);
        if (run !== undefined) runIds.add(run);
      }
    }
    if (deps.db?.open) {
      const matched = deps.db.client
        .select({ runId: workflowWaitsTable.runId })
        .from(workflowWaitsTable)
        .where(eq(workflowWaitsTable.targetId, requestId))
        .all();
      for (const row of matched) runIds.add(row.runId);
    }
    return [...runIds];
  };

  const runsSource = defineSource<string, WorkflowRunSurfaceRow, WorkflowRunSafeRow>({
    id: "workflows.runs.source",
    warmPartitions: ["default"],
    key: (row) => row.run,
    affected(commit: Commit): readonly Change<string>[] {
      const keys = new Set<string>();
      for (const record of commit.records) {
        if (RUN_STATE_RECORD_TYPES.has(record.type)) {
          const data = record.data as {
            readonly run?: unknown;
            readonly by?: unknown;
            readonly parent?: { readonly run?: unknown };
            readonly resumedFrom?: unknown;
            readonly continuedFrom?: unknown;
          } | undefined;
          if (typeof data?.run === "string" && data.run.length > 0) keys.add(data.run);
          if (typeof data?.by === "string" && data.by.length > 0) keys.add(data.by);
          if (typeof data?.parent?.run === "string" && data.parent.run.length > 0) keys.add(data.parent.run);
          if (typeof data?.resumedFrom === "string" && data.resumedFrom.length > 0) keys.add(data.resumedFrom);
          if (typeof data?.continuedFrom === "string" && data.continuedFrom.length > 0) keys.add(data.continuedFrom);
          continue;
        }
        if (REQUEST_RECORD_TYPES.has(record.type)) {
          const fromRun = extractRequestRun(record.data);
          if (fromRun !== undefined) keys.add(fromRun);
          const reqId = (record.data as { readonly id?: unknown } | undefined)?.id;
          if (typeof reqId === "string" && reqId.length > 0) {
            for (const runId of runsForRequestId(reqId)) keys.add(runId);
          }
          continue;
        }
        if (record.type === SessionStarted.name) {
          const run = (record.data as { readonly run?: unknown } | undefined)?.run;
          if (typeof run === "string" && run.length > 0) keys.add(run);
          continue;
        }
        if (record.type === SessionTransferred.name) {
          const data = record.data as { readonly fromRun?: unknown; readonly toRun?: unknown } | undefined;
          if (typeof data?.fromRun === "string" && data.fromRun.length > 0) keys.add(data.fromRun);
          if (typeof data?.toRun === "string" && data.toRun.length > 0) keys.add(data.toRun);
          continue;
        }
        if (record.type === SessionActivity.name || record.type === SessionToolDelta.name) {
          const sessRef = (record.data as { readonly session?: unknown } | undefined)?.session;
          if (typeof sessRef === "string" && sessRef.length > 0) {
            const ownerRun = deps.store.sessionByRefOrId(sessRef)?.ownerRun;
            if (ownerRun !== undefined && ownerRun.length > 0) keys.add(ownerRun);
          }
          continue;
        }
        if (record.type === CORE_TYPES.accessGranted) {
          const principal = (record.data as { readonly principal?: { readonly kind?: unknown; readonly id?: unknown } } | undefined)?.principal;
          if (principal?.kind === "run" && typeof principal.id === "string" && principal.id.length > 0) {
            keys.add(runIdOfPrincipal(principal.id));
          }
        }
      }
      return keys.size > 0 ? [{ kind: "keys", keys: [...keys] }] : [];
    },
    snapshot(_partition, at) {
      const store = syncStore(at);
      const candidateIds = new Set<string>();
      if (deps.db?.open) {
        for (const row of deps.db.listRunsByStatuses(ACTIVE_OR_FAILED_DB_STATUSES)) {
          candidateIds.add(row.runId);
        }
      }
      for (const state of store.all()) {
        if (state.supersededBy !== undefined) continue;
        if (state.finished === undefined || state.finished.outcome.status === "failed") {
          candidateIds.add(state.run);
        }
      }
      const rows: WorkflowRunSurfaceRow[] = [];
      for (const runId of candidateIds) {
        const row = readRunSurfaceRow(runId, store, deps.db);
        if (row !== null) rows.push(row);
      }
      return { rows, rev: `wfruns:${String(at.seq)}:${String(rows.length)}`, observedAt: at.at };
    },
    lookup(keys, at) {
      const store = syncStore(at);
      const rows: WorkflowRunSurfaceRow[] = [];
      for (const key of keys) {
        const row = readRunSurfaceRow(key, store, deps.db);
        if (row !== null) rows.push(row);
      }
      return { rows, rev: `wfruns:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth: ReadContext, row: WorkflowRunSurfaceRow): WorkflowRunSafeRow | null {
      if (!canViewWorkflowRow(auth, row)) return null;
      if (auth.audience === "publicLine" || auth.audience === "model") {
        return redactRunRow(row, auth.audience);
      }
      const { starter: _starter, ...rest } = row;
      return { ...rest, redacted: false };
    },
    inScope(scope: ResolvedScope, row: WorkflowRunSafeRow): boolean {
      return matchesRunScope(scope, row);
    },
    nextChangeAt(row, now) {
      return row.state === "finished" ? undefined : nextDeadlineChangeAt(row.deadline, now);
    },
  });

  const waitsSource = defineSource<string, WorkflowWaitSurfaceRow, WorkflowWaitSafeRow>({
    id: "workflows.waits.source",
    warmPartitions: ["default"],
    key: (row) => row.waitKey,
    affected(commit: Commit): readonly Change<string>[] {
      const keys = new Set<string>();
      const addRunKnown = (runId: string): void => {
        const known = knownWaitKeysByRun.get(runId);
        if (known !== undefined) {
          for (const k of known) keys.add(k);
        }
      };

      for (const record of commit.records) {
        if (WAIT_RECORD_TYPES.has(record.type)) {
          const data = record.data as {
            readonly run?: unknown;
            readonly by?: unknown;
            readonly key?: unknown;
            readonly wait?: StepWaitSpec;
          } | undefined;
          if (typeof data?.run === "string" && data.run.length > 0) {
            const runId = data.run;
            addRunKnown(runId);
            if (typeof data.key === "string" && data.key.length > 0) {
              if (data.wait?.kind === "any") {
                data.wait.sources.forEach((src, idx) => {
                  keys.add(stepWaitKey(runId, data.key as string, src.tag ?? String(idx)));
                  keys.add(stepWaitKey(runId, data.key as string, String(idx)));
                });
              } else {
                keys.add(stepWaitKey(runId, data.key));
              }
            }
            if (
              record.type === RunPaused.name ||
              record.type === RunPauseRequested.name ||
              record.type === RunContinued.name ||
              record.type === RunDeadlineExtended.name
            ) {
              keys.add(pauseWaitKey(runId));
            }
          }
          if (typeof data?.by === "string" && data.by.length > 0) {
            addRunKnown(data.by);
          }
          continue;
        }
        if (REQUEST_RECORD_TYPES.has(record.type)) {
          const reqId = (record.data as { readonly id?: unknown } | undefined)?.id;
          const fromRun = extractRequestRun(record.data);
          if (fromRun !== undefined && typeof reqId === "string" && reqId.length > 0) {
            keys.add(requestWaitKey(fromRun, reqId));
            addRunKnown(fromRun);
          }
          if (typeof reqId === "string" && reqId.length > 0) {
            const knownForReq = knownWaitKeysByRequest.get(reqId);
            if (knownForReq !== undefined) {
              for (const k of knownForReq) keys.add(k);
            }
            for (const runId of runsForRequestId(reqId)) {
              keys.add(requestWaitKey(runId, reqId));
              addRunKnown(runId);
            }
          }
          continue;
        }
        if (record.type === CORE_TYPES.accessGranted) {
          const principal = (record.data as { readonly principal?: { readonly kind?: unknown; readonly id?: unknown } } | undefined)?.principal;
          if (principal?.kind === "run" && typeof principal.id === "string" && principal.id.length > 0) {
            addRunKnown(runIdOfPrincipal(principal.id));
          }
        }
      }
      return keys.size > 0 ? [{ kind: "keys", keys: [...keys] }] : [];
    },
    snapshot(_partition, at) {
      const store = syncStore(at);
      const candidateRuns = new Set<string>();
      if (deps.db?.open) {
        for (const waitRow of deps.db.listAllOpenWaits()) candidateRuns.add(waitRow.runId);
        for (const runRow of deps.db.listActiveRuns()) candidateRuns.add(runRow.runId);
      }
      for (const state of store.all()) {
        if (state.finished === undefined && state.supersededBy === undefined) {
          candidateRuns.add(state.run);
        }
      }
      knownWaitKeysByRun.clear();
      knownWaitKeysByRequest.clear();
      const rows: WorkflowWaitSurfaceRow[] = [];
      for (const runId of candidateRuns) {
        const runWaits = readWaitsForRun(runId, store, deps.db);
        recordKnownWaits(runId, runWaits);
        for (const w of runWaits) rows.push(w);
      }
      return { rows, rev: `wfwaits:${String(at.seq)}:${String(rows.length)}`, observedAt: at.at };
    },
    lookup(keys, at) {
      const store = syncStore(at);
      const affectedRuns = new Set<string>();
      for (const key of keys) {
        const runId = runIdFromWaitKey(key);
        if (runId !== undefined) affectedRuns.add(runId);
      }
      const rows: WorkflowWaitSurfaceRow[] = [];
      for (const runId of affectedRuns) {
        const runWaits = readWaitsForRun(runId, store, deps.db);
        recordKnownWaits(runId, runWaits);
        for (const w of runWaits) rows.push(w);
      }
      return { rows, rev: `wfwaits:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth: ReadContext, row: WorkflowWaitSurfaceRow): WorkflowWaitSafeRow | null {
      if (!canViewWorkflowRow(auth, row)) return null;
      if (auth.audience === "publicLine" || auth.audience === "model") {
        return redactWaitRow(row);
      }
      const { starter: _starter, ...rest } = row;
      return { ...rest, redacted: false };
    },
    inScope(scope: ResolvedScope, row: WorkflowWaitSafeRow): boolean {
      return matchesRunScope(scope, row);
    },
    nextChangeAt(row, now) {
      return nextWaitChangeAt(row, now);
    },
  });

  const runsSlice = defineSlice<WorkflowRunSafeRow>({
    id: "workflows.runs",
    source: runsSource,
    title: "Сценарии",
    more: target.screen("workflow.runs"),
    scopeMode: "any",
    globalUrgent: true,
    select(row) {
      return row.state === "running" || row.state === "paused" || row.outcomeStatus === "failed";
    },
    project(row, ctx): Item {
      const measures: Measure[] = [];
      if (row.currentPhase !== undefined) {
        measures.push({
          kind: "phase",
          name: row.currentPhase.name,
          step: row.currentPhase.step,
          total: row.currentPhase.total,
        });
      }
      if (row.openRequests.length > 0) {
        measures.push({ kind: "count", value: row.openRequests.length, label: "запросы" });
      }
      const nextChangeAt = row.state === "finished" ? undefined : nextDeadlineChangeAt(row.deadline, ctx.now);
      if (row.deadline !== undefined && row.state !== "finished") {
        measures.push({ kind: "time", at: row.deadline, meaning: "due" });
      }

      let severity: Severity = "info";
      let short = "Запуск";
      let subtitle: string | undefined;
      let decisionKey: string | undefined;
      let related: Ref[] | undefined;
      let commands: string[];

      const deadlineUrgent =
        row.deadline !== undefined &&
        row.state !== "finished" &&
        row.deadline - ctx.now <= URGENT_DEADLINE_WINDOW_MS;

      if (row.outcomeStatus === "failed") {
        severity = "act";
        short = "Ошибка";
        subtitle = row.redacted ? undefined : row.failureMessage;
        commands = [workflowRevise.name, workflowResume.name];
      } else if (row.state === "paused") {
        const isDeadlinePause = row.manualPause?.kind === "deadline";
        severity = isDeadlinePause ? "urgent" : "act";
        short = isDeadlinePause ? "Срок истёк" : "Пауза";
        subtitle = row.redacted ? undefined : row.pauseReason;
        if (row.openRequests.length === 1) {
          const reqId = row.openRequests[0]!;
          decisionKey = workflowRequestDecisionKey(reqId);
          related = [{ kind: "request", id: reqId }];
        } else {
          decisionKey = workflowRunDecisionKey(row.run);
        }
        commands = isDeadlinePause
          ? [workflowExtend.name, workflowCancel.name]
          : row.manualPause !== undefined
            ? [workflowContinue.name, workflowCancel.name]
            : [workflowResume.name, workflowRevise.name, workflowStop.name];
      } else {
        if (row.openRequests.length === 1) {
          const reqId = row.openRequests[0]!;
          severity = deadlineUrgent ? "urgent" : "act";
          short = "Ждёт ответа";
          decisionKey = workflowRequestDecisionKey(reqId);
          related = [{ kind: "request", id: reqId }];
        } else if (row.openRequests.length > 1) {
          severity = "act";
          short = "Ждёт ответов";
          decisionKey = workflowRunDecisionKey(row.run);
          related = row.openRequests.map((id) => ({ kind: "request", id }));
        } else if (deadlineUrgent) {
          severity = "urgent";
          short = "Срок близко";
        } else {
          severity = row.manualPause !== undefined ? "notice" : "info";
          short = row.statusValue === "waiting" ? "Ожидание" : "Запуск";
        }
        subtitle = row.redacted
          ? undefined
          : row.waiting ?? (row.currentPhase ? `${row.currentPhase.name} · ${shortRun(row.run)}` : shortRun(row.run));
        commands = [workflowStop.name, workflowRevise.name];
      }

      const matchedRoot =
        ctx.scope.root !== undefined &&
        directoryMatchesScope(ctx.scope, row.directory ?? redactedRealDirs.get(row))
          ? ctx.scope.root
          : undefined;

      const relatedRefs: Ref[] = related === undefined ? [] : [...related];
      if (
        row.parentRun !== undefined &&
        !relatedRefs.some((ref) => ref.kind === "run" && "id" in ref && String(ref.id) === row.parentRun)
      ) {
        relatedRefs.push({ kind: "run", id: row.parentRun });
      }
      if (row.watchedMissions !== undefined) {
        for (const missionId of row.watchedMissions) {
          if (!relatedRefs.some((ref) => ref.kind === "mission" && "id" in ref && String(ref.id) === missionId)) {
            relatedRefs.push({ kind: "mission", id: missionId });
          }
        }
      }

      return {
        id: `workflow-run/${row.run}`,
        subject: { kind: "run", id: row.run },
        ...(decisionKey === undefined ? {} : { decisionKey }),
        severity,
        short,
        title: row.name,
        ...(subtitle === undefined ? {} : { subtitle }),
        origin: "system",
        measures,
        ...(row.progress === undefined ? {} : { progress: row.progress }),
        open: target.entity("run", row.run),
        commands,
        ...(relatedRefs.length === 0 ? {} : { related: relatedRefs }),
        ...(nextChangeAt === undefined ? {} : { nextChangeAt }),
        run: row.run,
        ...(matchedRoot === undefined ? {} : { root: matchedRoot }),
        sortAt: row.startedAt ?? row.requestedAt,
      };
    },
  });

  const waitsSlice = defineSlice<WorkflowWaitSafeRow>({
    id: "workflows.waits",
    source: waitsSource,
    title: "Ожидания сценариев",
    more: target.screen("workflow.runs"),
    scopeMode: "any",
    globalUrgent: true,
    project(row, ctx): Item {
      const measures: Measure[] = [];
      const nextChangeAt = nextWaitChangeAt(row, ctx.now);
      if (row.wakeAt !== undefined) {
        measures.push({
          kind: "time",
          at: row.wakeAt,
          meaning: row.kind === "timer" ? "fire" : "due",
        });
      }

      let decisionKey: string | undefined;
      let related: Ref[] | undefined;
      let severity: Severity = "info";
      let short = "Ожидание";
      let subtitle: string | undefined;
      let commands: string[] = [workflowStop.name, workflowCancel.name];

      if (row.requestId !== undefined) {
        decisionKey = workflowRequestDecisionKey(row.requestId);
        related = [{ kind: "request", id: row.requestId }];
        const urgent = row.wakeAt !== undefined && row.wakeAt - ctx.now <= URGENT_DEADLINE_WINDOW_MS;
        severity = urgent ? "urgent" : "act";
        short = "Запрос";
        subtitle = row.redacted ? undefined : `Ждёт ответа на ${row.requestId}`;
        commands = [workflowStop.name, workflowCancel.name];
      } else if (row.kind === "deadline_pause") {
        decisionKey = workflowRunDecisionKey(row.run);
        severity = "urgent";
        short = "Срок истёк";
        subtitle = row.redacted ? undefined : row.pauseReason;
        commands = [workflowExtend.name, workflowCancel.name];
      } else if (row.kind === "paused") {
        decisionKey = workflowRunDecisionKey(row.run);
        severity = "act";
        short = "Пауза";
        subtitle = row.redacted ? undefined : row.pauseReason;
        commands = row.manualPause
          ? [workflowContinue.name, workflowCancel.name]
          : [workflowResume.name, workflowRevise.name, workflowCancel.name];
      } else if (row.kind === "timer") {
        severity = row.wakeAt !== undefined && row.wakeAt <= ctx.now ? "notice" : "info";
        short = "Таймер";
        subtitle = row.redacted ? undefined : row.stepKey ? `Таймер · ${row.stepKey.replace(/^label:/, "")}` : "Ожидает таймер";
      } else if (row.kind === "session") {
        severity = "info";
        short = "Сессия";
        if (row.sessionId !== undefined) related = [{ kind: "session", id: row.sessionId }];
        subtitle = row.redacted ? undefined : row.sessionId ? `Ждёт сессию ${row.sessionId}` : "Ждёт ход сессии";
      } else if (row.kind === "child_run") {
        severity = "info";
        short = "Подсценарий";
        if (row.childRun !== undefined) related = [{ kind: "run", id: row.childRun }];
        subtitle = row.redacted ? undefined : row.childRun ? `Ждёт запуск ${row.childRun}` : "Ждёт дочерний запуск";
      } else {
        severity = "info";
        short = "Событие";
        subtitle = row.redacted ? undefined : row.eventType ? `Ждёт ${row.eventType}` : "Ждёт событие";
      }

      const matchedRoot =
        ctx.scope.root !== undefined &&
        directoryMatchesScope(ctx.scope, row.directory ?? redactedRealDirs.get(row))
          ? ctx.scope.root
          : undefined;

      return {
        id: `workflow-wait/${row.waitKey}`,
        subject: { kind: "run", id: row.run },
        ...(decisionKey === undefined ? {} : { decisionKey }),
        severity,
        short,
        title: row.runName,
        ...(subtitle === undefined ? {} : { subtitle }),
        origin: "system",
        measures,
        open: target.entity("run", row.run),
        commands,
        ...(related === undefined ? {} : { related }),
        ...(nextChangeAt === undefined ? {} : { nextChangeAt }),
        run: row.run,
        ...(row.sessionId === undefined ? {} : { session: row.sessionId }),
        ...(matchedRoot === undefined ? {} : { root: matchedRoot }),
        sortAt: row.wakeAt ?? row.createdAt,
      };
    },
  });

  return {
    runsSource,
    waitsSource,
    slices: [runsSlice, waitsSlice],
    uiModule: workflowUiModule(),
  };
}

/** Static `UiModule` manifest for `@niwa-labs/workflow`. */
export function workflowUiModule(): UiModule {
  return defineUiModule({
    id: "workflow",
    entry: fileURLToPath(new URL("./ui/index.tsx", import.meta.url)),
    screens: [
      {
        id: "workflow.runs",
        title: "Запуски",
        params: z.object({
          timer: z.string().optional(),
          state: z.enum(["running", "paused", "finished"]).optional(),
          workflow: z.string().optional(),
          directory: z.string().optional(),
        }),
        layouts: ["full", "pane"],
        commands: [workflowStart.name],
        description: "Активные и завершённые запуски сценариев по проектам",
      },
      {
        id: "workflow.run",
        title: "Запуск",
        owns: "run",
        params: z.object({
          id: z.string().min(1),
          tab: z.enum(["overview", "code"]).optional(),
        }),
        layouts: ["full", "pane", "card"],
        commands: [
          workflowPause.name,
          workflowContinue.name,
          workflowResume.name,
          workflowRevise.name,
          workflowStop.name,
          workflowExtend.name,
          workflowCancel.name,
        ],
        description: "Граф фаз, шаги, сессии, диагностика и управление запуском",
      },
      {
        id: "workflow.workflows",
        title: "Сценарии",
        params: z.object({
          view: z.enum(["catalogue", "statistics", "register", "launch", "detail", "code"]).optional(),
          id: z.string().optional(),
          run: z.string().optional(),
          project: z.string().optional(),
          version: z.string().optional(),
        }),
        layouts: ["full", "pane"],
        commands: [
          workflowStart.name,
          workflowCheck.name,
          workflowRegister.name,
          workflowInstall.name,
          workflowUninstall.name,
        ],
        description: "Каталог сценариев, статистика, регистрация и запуск",
      },
    ],
  });
}
