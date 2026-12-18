/**
 * Journal-folded state of every workflow run (`RunStore`).
 *
 * `RunStore` folds `workflow.*`, `request.*`, `session.*`, and `niwa.access.granted` records
 * synchronously from the journal (at startup via `catchUp` and on every commit via `api.onCommit`).
 * Both `WorkflowRunner` and pure read projections (`status.ts`, `waiting.ts`, `inspect.ts`) read
 * from this single source of truth — zero legacy invocation tables or `niwa.step.*` scanning.
 */

import { createHash } from "node:crypto";

import { AccessGranted, CORE_TYPES, keyUnder, runIdOfPrincipal, seq, stableJson } from "@niwa-labs/core";
import type { Address, Answer, ArtifactRef, ArtifactStore, Effect, JournalReader, JsonValue, Principal, RecordId, RecordTypeName, Recovery, Seq, StoredRecord } from "@niwa-labs/core";
import { RequestAnswered, RequestCancelledRecord, RequestCreated, RequestExpiredRecord, hydratedAnswered } from "@niwa-labs/requests/records";
import type { RequestId } from "@niwa-labs/requests/records";
import {
  SessionActivity,
  SessionEnded,
  SessionInputSending,
  SessionMarked,
  SessionOperationCancelled,
  SessionOperationReady,
  SessionOperationUncertain,
  SessionStartReserved,
  SessionStarted,
  SessionToolDelta,
  SessionTransferred,
  SessionTurnSettled,
  SessionTurnStarted,
  hydrateSettledResult,
} from "@niwa-labs/sessions/records";
import type { OperationMilestone } from "@niwa-labs/sessions/records";
import type { z } from "zod";

import type { WorkflowPhases } from "./language.ts";
import { storedJson } from "./kept.ts";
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
} from "./records.ts";
import type { RunOutcome, StepOutcome, StepResource, StepWaitSpec } from "./records.ts";

/** Whether a stop rule covers a step key: at least one prefix matches and no `except` spares it. */
export function stopHolds(stop: { readonly prefixes: readonly string[]; readonly except?: readonly string[] }, key: string): boolean {
  return stop.prefixes.some((prefix) => keyUnder(key, prefix)) && !(stop.except ?? []).some((spared) => keyUnder(key, spared));
}

/** Read a property lazily once, so metadata-only folds never require an artifact store for content. */
function lazyField<T extends object, K extends keyof T>(target: T, key: K, read: () => T[K]): T {
  let cached: { value: T[K] } | undefined;
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      if (cached === undefined) cached = { value: read() };
      return cached.value;
    },
  });
  return target;
}

/** One attempt of a workflow step. */
export interface StepAttemptState {
  readonly key: string;
  readonly attempt: number;
  readonly action: string;
  readonly input: JsonValue;
  readonly inputHash: string;
  readonly operationId: string;
  readonly effect?: Effect;
  readonly recovery?: Recovery;
  readonly phase?: string;
  readonly branch?: string;
  readonly startedSeq: Seq;
  readonly startedAt: number;
  readonly startRecordId: RecordId;
  readonly reusedFrom?: RunId;
  wait?: StepWaitSpec;
  resource?: StepResource;
  settledSeq?: number;
  settledAt?: number;
  settledJournalSeq?: Seq;
  settledRecordId?: RecordId;
  outcome?: StepOutcome;
  resolution?: { choice: "retry" | "skip" | "cancel" | "recheck"; at: number; seq: Seq; recordId: RecordId };
  cancelledByStop?: { reason: string; at: number; seq: Seq; recordId: RecordId };
}

/** Manual pause or deadline pause standing on a run. */
export interface ManualPauseState {
  readonly id: RecordId;
  readonly kind?: "deadline";
  readonly deadline?: number;
  readonly seq: Seq;
  readonly at: number;
}

/** Effects hold standing on a run. */
export interface HoldState {
  readonly id: RecordId;
  readonly tree: boolean;
  readonly seq: Seq;
  readonly at: number;
}

/** Step or script failure pause standing on a run. */
export interface PauseState {
  readonly reason: string;
  readonly key?: string;
  readonly attempt: number;
  readonly choices?: Array<"retry" | "skip" | "cancel" | "recheck">;
  readonly at: number;
  readonly seq: Seq;
  readonly recordId: RecordId;
}

/** Record of a `workflow.stop` / `scope-cancel` applied to a run. */
export interface StopRecord {
  readonly prefixes: readonly string[];
  readonly except?: readonly string[];
  readonly reason: string;
  readonly seq: Seq;
  readonly at: number;
  readonly recordId: RecordId;
}

/** Complete folded state of one workflow run. */
export interface RunRecordState {
  readonly run: RunId;
  requested: z.infer<typeof RunRequested.schema>;
  requestedAt: number;
  requestedSeq: Seq;
  requestedRecordId: RecordId;
  started?: z.infer<typeof RunStarted.schema>;
  startedAt?: number;
  startedSeq?: Seq;
  startedRecordId?: RecordId;
  resumedFrom?: RunId;
  supersededBy?: RunId;
  continuedFrom?: RunId;
  continuedTo?: RunId;
  supersededAt?: number;
  supersededSeq?: Seq;
  supersededRecordId?: RecordId;
  finished?: { readonly outcome: RunOutcome; readonly at: number; readonly seq: Seq; readonly recordId: RecordId };
  paused?: PauseState;
  manualPause?: ManualPauseState;
  hold?: HoldState;
  deadline?: number;
  declaredPhases?: WorkflowPhases;
  readonly branchPhases: Map<string, string>;
  readonly reachedPhases: Set<string>;
  readonly stepPhases: Map<string, string>;
  /** Latest attempt per step key. */
  readonly steps: Map<string, StepAttemptState>;
  /** All attempts in chronological order (for inspection & diagnosis). */
  readonly attempts: StepAttemptState[];
  /** Open parkable waits keyed by step key. */
  readonly openWaits: Map<string, StepWaitSpec>;
  /** Latest resource per step key. */
  readonly resources: Map<string, StepResource>;
  /** Step keys that a successor run reused from this run. */
  readonly reusedBySuccessor: Set<string>;
  /** Monotonic per-run settle counter. */
  nextSettledSeq: number;
  /** Opened scopes keyed by scope path. */
  readonly openedScopes: Map<string, z.infer<typeof ScopeOpened.schema>>;
  /** Committed branch outcomes per scope path. */
  readonly settledBranches: Map<string, Array<z.infer<typeof ScopeSettled.schema>>>;
  /** Closed scope outcomes per scope path. */
  readonly closedScopes: Map<string, z.infer<typeof ScopeClosed.schema>["outcome"]>;
  /** Recorded step cancellations (`workflow.stop` / `scope-cancel`). */
  readonly stops: StopRecord[];
}

/** Folded state of a request tracked for workflow asks. */
export interface RequestRecordState {
  readonly id: RequestId;
  readonly to: Address;
  readonly fromRun?: string;
  status: "open" | "answered" | "cancelled" | "expired";
  answer?: Answer;
  at: number;
  seq: Seq;
}

/** Folded state of a session tracked for workflow ownership, waiting display, and Kimi progress metrics. */
export interface SessionRecordState {
  readonly ref: string;
  readonly id: string;
  readonly recordId: string;
  ownerRun?: string;
  ended: boolean;
  lastTurn?: number;
  rounds: number;
  toolCalls: number;
  activeTool?: string;
  readonly seenRounds: Set<string>;
  readonly seenToolCalls: Set<string>;
  startedAt: number;
  startedSeq: Seq;
}

/** Folded ready/terminal milestone signal for a durable host session operation. */
export interface ReadyOperationState {
  readonly op: string;
  readonly milestone: OperationMilestone;
  readonly resultRef: string;
  readonly digest: string;
  readonly outcome?: "ok" | "error" | "cancelled" | "uncertain";
  readonly at: number;
  readonly seq: Seq;
  readonly rev: number;
}

/** The record types folded by `RunStore`. */
export const RUN_STORE_TYPES: readonly RecordTypeName[] = [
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
  RequestCreated.name,
  RequestAnswered.name,
  RequestCancelledRecord.name,
  RequestExpiredRecord.name,
  SessionStarted.name,
  SessionStartReserved.name,
  SessionInputSending.name,
  SessionMarked.name,
  SessionTransferred.name,
  SessionEnded.name,
  SessionTurnStarted.name,
  SessionTurnSettled.name,
  SessionActivity.name,
  SessionToolDelta.name,
  SessionOperationReady.name,
  SessionOperationCancelled.name,
  SessionOperationUncertain.name,
  CORE_TYPES.accessGranted,
];

const CHUNK = 5000;

const turnKey = (session: string, operation: string): string => `${session}\0${operation}`;
const opMilestoneKey = (op: string, milestone: OperationMilestone): string => `${op}\0${milestone}`;

/** Indexed pagination filter options for `RunStore.queryRuns`. */
export interface RunQueryOptions {
  readonly state?: "running" | "paused" | "finished";
  readonly workflow?: string;
  readonly directory?: string;
  readonly since?: number;
  readonly after?: readonly [number, string];
  readonly limit: number;
  readonly allow?: (state: RunRecordState) => boolean;
}

/** One page returned by `RunStore.queryRuns`. */
export interface RunQueryPage {
  readonly runs: RunRecordState[];
  readonly total: number;
  readonly hasMore: boolean;
}

/** Compare two runs in canonical newest-first order (`requestedAt DESC`, `run DESC`). */
function compareRunNewestFirst(a: RunRecordState, b: RunRecordState): number {
  if (a.requestedAt !== b.requestedAt) return b.requestedAt - a.requestedAt;
  return b.run < a.run ? -1 : b.run > a.run ? 1 : 0;
}

/** Compare a run against a `[requestedAt, run]` cursor key in newest-first order (> 0 means strictly after cursor). */
function compareAfterCursor(state: RunRecordState, after: readonly [number, string]): number {
  if (state.requestedAt !== after[0]) return after[0] - state.requestedAt;
  return state.run < after[1] ? 1 : state.run > after[1] ? -1 : 0;
}

/** Insert `state` into a newest-first sorted array (O(1) prepend for monotonic timestamps, binary search otherwise). */
function insertSortedNewestFirst(list: RunRecordState[], state: RunRecordState): void {
  const first = list[0];
  if (first === undefined || compareRunNewestFirst(state, first) <= 0) {
    list.unshift(state);
    return;
  }
  const last = list[list.length - 1]!;
  if (compareRunNewestFirst(state, last) >= 0) {
    list.push(state);
    return;
  }
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareRunNewestFirst(list[mid]!, state) < 0) lo = mid + 1;
    else hi = mid;
  }
  list.splice(lo, 0, state);
}

/** Remove `state` from a newest-first sorted array if present. */
function removeSortedNewestFirst(list: RunRecordState[], state: RunRecordState): boolean {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const cmp = compareRunNewestFirst(list[mid]!, state);
    if (cmp < 0) lo = mid + 1;
    else hi = mid;
  }
  if (lo < list.length && list[lo] === state) {
    list.splice(lo, 1);
    return true;
  }
  const idx = list.indexOf(state);
  if (idx !== -1) {
    list.splice(idx, 1);
    return true;
  }
  return false;
}

/** Synchronous, deterministic fold of all workflow runs and their linked resources. */
export class RunStore {
  constructor(private readonly artifacts?: ArtifactStore) {}

  /** Read a kept JSON field; a reference without an artifact store is an ArtifactMissing, never silent. */
  private stored<T>(value: T | undefined, ref: ArtifactRef | undefined): T | undefined {
    if (ref === undefined) return value;
    return storedJson<T>(value, ref, this.artifacts);
  }

  private cursor: Seq = seq(0);
  private readonly runs = new Map<string, RunRecordState>();
  private readonly runOrder: RunId[] = [];
  /** Pre-sorted newest-first index (`requestedAt DESC, run DESC`) maintained incrementally. */
  private readonly runsByRecency: RunRecordState[] = [];
  /** Secondary newest-first indexes for O(1) lookup without re-sorting. */
  private readonly runsByWorkflow = new Map<string, RunRecordState[]>();
  private readonly runsByDirectory = new Map<string, RunRecordState[]>();
  private readonly activeRuns: RunRecordState[] = [];
  private readonly finishedRuns: RunRecordState[] = [];
  private readonly supersededBy = new Map<string, RunId>();
  private readonly parentByRun = new Map<string, string>();
  private readonly childrenByRun = new Map<string, Set<RunId>>();
  private readonly starterByRun = new Map<string, Principal | undefined>();
  private readonly requests = new Map<string, RequestRecordState>();
  private readonly requestAnswers = new Map<string, z.infer<typeof RequestAnswered.schema>>();
  private readonly sessions = new Map<string, SessionRecordState>();
  private readonly sessionRefById = new Map<string, string>();
  private readonly startedSessionByOp = new Map<string, string>();
  private readonly reservedMarks = new Map<string, { mark: string; run?: string; operation: string }>();
  private readonly reservedStartOps = new Set<string>();
  private readonly sessionMarks = new Map<string, Set<string>>();
  private readonly settledTurns = new Map<
    string,
    {
      readonly raw: z.infer<typeof SessionTurnSettled.schema>["result"];
      hydrated?: ReturnType<typeof hydrateSettledResult>;
    }
  >();
  private readonly readyOpsByMilestone = new Map<string, ReadyOperationState>();
  private readonly readyOpsTerminal = new Map<string, ReadyOperationState>();
  private readonly operationCancelled = new Map<string, { reason: string; at: number; seq: Seq }>();
  private readonly operationUncertain = new Map<string, { reason: string; at: number; seq: Seq }>();

  get lastSeq(): Seq {
    return this.cursor;
  }

  /** Read and fold all records committed since the last cursor position. */
  catchUp(journal: JournalReader): void {
    if (typeof journal.last !== "function") {
      const collected: StoredRecord[] = [];
      for (const type of RUN_STORE_TYPES) {
        for (const row of journal.find({ type, after: this.cursor })) collected.push(row);
      }
      collected.sort((a, b) => Number(a.seq) - Number(b.seq));
      for (const row of collected) this.absorb(row);
      return;
    }
    for (;;) {
      const rows = journal.since(this.cursor, [...RUN_STORE_TYPES], CHUNK);
      for (const row of rows) this.absorb(row);
      if (rows.length < CHUNK) return;
    }
  }

  /** Fold one committed record into the in-memory store. Idempotent by journal `seq`. */
  absorb(row: StoredRecord): void {
    if (row.seq <= this.cursor) return;
    this.cursor = row.seq;
    const at = Number(row.at);

    switch (row.type) {
      case RunRequested.name: {
        const data = RunRequested.schema.parse(row.data);
        const { argsArtifact, ...base } = data;
        const resolvedData = lazyField(
          { ...base } as typeof data,
          "args",
          () => this.stored<unknown>(data.args, argsArtifact),
        );
        const existing = this.runs.get(data.run);
        if (existing === undefined) {
          const state: RunRecordState = {
            run: data.run,
            requested: resolvedData,
            requestedAt: at,
            requestedSeq: row.seq,
            requestedRecordId: row.id,
            ...(data.resumedFrom === undefined ? {} : { resumedFrom: data.resumedFrom }),
            ...(data.continuedFrom === undefined ? {} : { continuedFrom: data.continuedFrom }),
            ...(data.deadline === undefined ? {} : { deadline: data.deadline }),
            ...(data.phases === undefined ? {} : { declaredPhases: data.phases }),
            branchPhases: new Map(),
            reachedPhases: new Set(),
            stepPhases: new Map(),
            steps: new Map(),
            attempts: [],
            openWaits: new Map(),
            resources: new Map(),
            reusedBySuccessor: new Set(),
            nextSettledSeq: 0,
            openedScopes: new Map(),
            settledBranches: new Map(),
            closedScopes: new Map(),
            stops: [],
          };
          this.runs.set(data.run, state);
          this.runOrder.push(data.run);
          this.indexNewRun(state);
        } else {
          const prevRequestedAt = existing.requestedAt;
          const prevWorkflow = existing.requested.workflow;
          const prevDirectory = existing.requested.directory;
          if (prevRequestedAt !== at) this.unindexRun(existing);
          else {
            if (prevWorkflow !== data.workflow && prevWorkflow !== undefined) {
              const wfList = this.runsByWorkflow.get(prevWorkflow);
              if (wfList !== undefined) removeSortedNewestFirst(wfList, existing);
            }
            if (prevDirectory !== data.directory && prevDirectory !== undefined) {
              const dirList = this.runsByDirectory.get(prevDirectory);
              if (dirList !== undefined) removeSortedNewestFirst(dirList, existing);
            }
          }
          existing.requested = resolvedData;
          existing.requestedAt = at;
          existing.requestedSeq = row.seq;
          existing.requestedRecordId = row.id;
          if (data.resumedFrom !== undefined) existing.resumedFrom = data.resumedFrom;
          if (data.deadline !== undefined) existing.deadline = data.deadline;
          if (data.phases !== undefined) existing.declaredPhases = data.phases;
          if (prevRequestedAt !== at) {
            this.indexNewRun(existing);
          } else {
            if (prevWorkflow !== data.workflow && data.workflow !== undefined) {
              let wfList = this.runsByWorkflow.get(data.workflow);
              if (wfList === undefined) {
                wfList = [];
                this.runsByWorkflow.set(data.workflow, wfList);
              }
              insertSortedNewestFirst(wfList, existing);
            }
            if (prevDirectory !== data.directory && data.directory !== undefined) {
              let dirList = this.runsByDirectory.get(data.directory);
              if (dirList === undefined) {
                dirList = [];
                this.runsByDirectory.set(data.directory, dirList);
              }
              insertSortedNewestFirst(dirList, existing);
            }
          }
        }
        if (data.parent !== undefined) {
          this.linkChild(data.parent.run, data.run);
        }
        return;
      }

      case RunStarted.name: {
        const data = RunStarted.schema.parse(row.data);
        const state = this.runs.get(data.run);
        if (state === undefined) return;
        const { argsArtifact, ...base } = data;
        state.started = lazyField(
          { ...base } as typeof data,
          "args",
          () => this.stored<unknown>(data.args, argsArtifact),
        );
        state.startedAt = at;
        state.startedSeq = row.seq;
        state.startedRecordId = row.id;
        if (state.declaredPhases === undefined && data.phases !== undefined) {
          state.declaredPhases = data.phases;
        }
        if (data.resumedFrom !== undefined) state.resumedFrom = data.resumedFrom;
        return;
      }

      case RunSuperseded.name: {
        const data = RunSuperseded.schema.parse(row.data);
        const state = this.runs.get(data.run);
        this.supersededBy.set(data.run, data.by);
        if (state === undefined) return;
        state.supersededBy = data.by;
        if (data.reason === "continued-as-new") state.continuedTo = data.by;
        state.supersededAt = at;
        state.supersededSeq = row.seq;
        state.supersededRecordId = row.id;
        const wasFinished = state.finished !== undefined;
        state.finished ??= {
          outcome: { status: "superseded", by: data.by },
          at,
          seq: row.seq,
          recordId: row.id,
        };
        if (!wasFinished) this.markFinishedIndex(state);
        delete state.paused;
        state.openWaits.clear();
        return;
      }

      case RunFinished.name: {
        const data = RunFinished.schema.parse(row.data);
        const state = this.runs.get(data.run);
        if (data.outcome.status === "superseded") {
          this.supersededBy.set(data.run, data.outcome.by);
        }
        if (state === undefined) return;
        const wasFinished = state.finished !== undefined;
        state.finished = { outcome: data.outcome, at, seq: row.seq, recordId: row.id };
        if (!wasFinished) this.markFinishedIndex(state);
        if (data.outcome.status === "superseded") {
          state.supersededBy = data.outcome.by;
          state.supersededAt ??= at;
          state.supersededSeq ??= row.seq;
          state.supersededRecordId ??= row.id;
        }
        delete state.paused;
        state.openWaits.clear();
        return;
      }

      case RunPaused.name: {
        const data = RunPaused.schema.parse(row.data);
        const state = this.runs.get(data.run);
        if (state === undefined || state.finished !== undefined) return;
        const attempt = data.attempt ?? (data.key === undefined ? 0 : (state.steps.get(data.key)?.attempt ?? 0));
        state.paused = {
          reason: data.reason,
          ...(data.key === undefined ? {} : { key: data.key }),
          attempt,
          ...(data.choices === undefined ? {} : { choices: data.choices }),
          at,
          seq: row.seq,
          recordId: row.id,
        };
        return;
      }

      case RunPauseRequested.name: {
        const data = RunPauseRequested.schema.parse(row.data);
        const state = this.runs.get(data.run);
        if (state === undefined) return;
        state.manualPause = {
          id: row.id,
          ...(data.kind === undefined ? {} : { kind: data.kind }),
          ...(data.deadline === undefined ? {} : { deadline: data.deadline }),
          seq: row.seq,
          at,
        };
        return;
      }

      case RunDeadlineExtended.name: {
        const data = RunDeadlineExtended.schema.parse(row.data);
        const state = this.runs.get(data.run);
        if (state === undefined) return;
        state.deadline = data.deadline;
        return;
      }

      case RunHoldRequested.name: {
        const data = RunHoldRequested.schema.parse(row.data);
        const state = this.runs.get(data.run);
        if (state === undefined) return;
        state.hold = { id: row.id, tree: data.tree, seq: row.seq, at };
        return;
      }

      case RunContinued.name: {
        const data = RunContinued.schema.parse(row.data);
        const state = this.runs.get(data.run);
        if (state === undefined) return;
        if (state.manualPause !== undefined && String(state.manualPause.id) === data.pause) {
          delete state.manualPause;
        }
        if (state.hold !== undefined && String(state.hold.id) === data.pause) {
          delete state.hold;
        }
        return;
      }

      case PhaseEntered.name: {
        const data = PhaseEntered.schema.parse(row.data);
        const state = this.runs.get(data.run);
        if (state === undefined) return;
        state.branchPhases.set(data.branch, data.phase);
        state.reachedPhases.add(data.phase);
        return;
      }

      case PhaseLeft.name: {
        const data = PhaseLeft.schema.parse(row.data);
        const state = this.runs.get(data.run);
        if (state === undefined) return;
        state.branchPhases.delete(data.branch);
        return;
      }

      case StepPhase.name: {
        const data = StepPhase.schema.parse(row.data);
        const state = this.runs.get(data.run);
        if (state === undefined) return;
        state.stepPhases.set(data.key, data.phase);
        return;
      }

      case StepStarted.name: {
        const data = StepStarted.schema.parse(row.data);
        const state = this.runs.get(data.run);
        if (state === undefined) return;
        const entry = lazyField(
          {
            key: data.key,
            attempt: data.attempt,
            action: data.action,
            input: null as JsonValue,
            inputHash: data.inputHash,
            operationId: data.operationId,
            ...(data.effect === undefined ? {} : { effect: data.effect }),
            ...(data.recovery === undefined ? {} : { recovery: data.recovery }),
            ...(data.phase === undefined ? {} : { phase: data.phase }),
            ...(data.branch === undefined ? {} : { branch: data.branch }),
            startedSeq: row.seq,
            startedAt: at,
            startRecordId: row.id,
            ...(data.wait === undefined ? {} : { wait: data.wait }),
            ...(data.resource === undefined ? {} : { resource: data.resource }),
          } as StepAttemptState,
          "input",
          () => (this.stored<JsonValue | undefined>(data.input, data.inputArtifact) ?? null) as JsonValue,
        );
        state.attempts.push(entry);
        state.steps.set(data.key, entry);
        if (data.phase !== undefined) state.stepPhases.set(data.key, data.phase);
        if (data.wait !== undefined) state.openWaits.set(data.key, data.wait);
        else state.openWaits.delete(data.key);
        if (data.resource !== undefined) {
          state.resources.set(data.key, data.resource);
          if (data.resource.kind === "child_run") this.linkChild(data.run, data.resource.id);
        }
        if (state.paused?.key === data.key) delete state.paused;
        return;
      }

      case StepSettled.name: {
        const data = StepSettled.schema.parse(row.data);
        const state = this.runs.get(data.run);
        if (state === undefined) return;
        const entry =
          state.attempts.findLast((one) => one.key === data.key && one.attempt === data.attempt) ??
          state.steps.get(data.key);
        if (entry !== undefined) {
          entry.outcome = data.outcome;
          entry.settledSeq = data.settledSeq;
          entry.settledAt = at;
          entry.settledJournalSeq = row.seq;
          entry.settledRecordId = row.id;
          if (data.resource !== undefined) {
            entry.resource = data.resource;
            state.resources.set(data.key, data.resource);
            if (data.resource.kind === "child_run") this.linkChild(data.run, data.resource.id);
          }
        }
        if (data.settledSeq > state.nextSettledSeq) state.nextSettledSeq = data.settledSeq;
        state.openWaits.delete(data.key);
        return;
      }

      case StepReused.name: {
        const data = StepReused.schema.parse(row.data);
        const state = this.runs.get(data.run);
        const origin = this.runs.get(data.from);
        if (origin !== undefined) origin.reusedBySuccessor.add(data.key);
        if (state === undefined) return;
        const entry = lazyField(
          {
            key: data.key,
            attempt: 1,
            action: data.action,
            input: null as JsonValue,
            inputHash: data.inputHash,
            operationId: `${data.run}/${data.key}#reused`,
            ...(data.effect === undefined ? {} : { effect: data.effect }),
            ...(data.recovery === undefined ? {} : { recovery: data.recovery }),
            ...(data.phase === undefined ? {} : { phase: data.phase }),
            ...(data.branch === undefined ? {} : { branch: data.branch }),
            startedSeq: row.seq,
            startedAt: at,
            startRecordId: row.id,
            reusedFrom: data.from,
            settledSeq: data.settledSeq,
            settledAt: at,
            settledJournalSeq: row.seq,
            settledRecordId: row.id,
            outcome: data.outcome,
            ...(data.resource === undefined ? {} : { resource: data.resource }),
          } as StepAttemptState,
          "input",
          () => (this.stored<JsonValue | undefined>(data.input, data.inputArtifact) ?? null) as JsonValue,
        );
        state.attempts.push(entry);
        state.steps.set(data.key, entry);
        if (data.phase !== undefined) state.stepPhases.set(data.key, data.phase);
        if (data.resource !== undefined) {
          state.resources.set(data.key, data.resource);
          if (data.resource.kind === "child_run") this.linkChild(data.run, data.resource.id);
        }
        if (data.settledSeq > state.nextSettledSeq) state.nextSettledSeq = data.settledSeq;
        state.openWaits.delete(data.key);
        return;
      }

      case StepResolved.name: {
        const data = StepResolved.schema.parse(row.data);
        const state = this.runs.get(data.run);
        if (state === undefined) return;
        if (data.key !== undefined) {
          const entry =
            state.attempts.findLast((one) => one.key === data.key && one.attempt === data.attempt) ??
            state.steps.get(data.key);
          if (entry !== undefined) {
            entry.resolution = { choice: data.choice, at, seq: row.seq, recordId: row.id };
          }
        }
        if (state.paused !== undefined && data.choice !== "cancel") {
          delete state.paused;
        }
        return;
      }

      case StepsStopped.name: {
        const data = StepsStopped.schema.parse(row.data);
        const state = this.runs.get(data.run);
        if (state === undefined) return;
        const stop: StopRecord = {
          prefixes: data.prefixes,
          ...(data.except === undefined ? {} : { except: data.except }),
          reason: data.reason,
          seq: row.seq,
          at,
          recordId: row.id,
        };
        state.stops.push(stop);
        for (const step of state.steps.values()) {
          if (step.outcome === undefined && step.cancelledByStop === undefined && stopHolds(stop, step.key)) {
            step.cancelledByStop = { reason: data.reason, at, seq: row.seq, recordId: row.id };
            state.openWaits.delete(step.key);
          }
        }
        return;
      }

      case ScopeOpened.name: {
        const data = ScopeOpened.schema.parse(row.data);
        const state = this.runs.get(data.run);
        if (state !== undefined) state.openedScopes.set(data.scope, data);
        return;
      }

      case ScopeSettled.name: {
        const data = ScopeSettled.schema.parse(row.data);
        const state = this.runs.get(data.run);
        if (state === undefined) return;
        const list = state.settledBranches.get(data.scope) ?? [];
        list.push(data);
        state.settledBranches.set(data.scope, list);
        return;
      }

      case ScopeClosed.name: {
        const data = ScopeClosed.schema.parse(row.data);
        const state = this.runs.get(data.run);
        if (state !== undefined) state.closedScopes.set(data.scope, data.outcome);
        return;
      }

      case RequestCreated.name: {
        const parsed = RequestCreated.schema.safeParse(row.data);
        if (!parsed.success) return;
        const data = parsed.data;
        const fromRun = data.from?.kind === "client" && data.from.id.startsWith("run:") ? data.from.id.slice("run:".length) : undefined;
        this.requests.set(data.id, {
          id: data.id,
          to: data.to,
          ...(fromRun === undefined ? {} : { fromRun }),
          status: "open",
          at,
          seq: row.seq,
        });
        return;
      }

      case RequestAnswered.name: {
        const parsed = RequestAnswered.schema.safeParse(row.data);
        if (!parsed.success) return;
        const data = parsed.data;
        const req = this.requests.get(data.id);
        if (req === undefined || req.status !== "open") return;
        this.requestAnswers.set(data.id, data);
        req.status = "answered";
        Object.defineProperty(req, "answer", {
          enumerable: true,
          configurable: true,
          get: () => {
            const source = this.requestAnswers.get(data.id);
            return source === undefined ? undefined : hydratedAnswered(source, this.artifacts).answer;
          },
        });
        req.at = at;
        req.seq = row.seq;
        return;
      }

      case RequestCancelledRecord.name: {
        const parsed = RequestCancelledRecord.schema.safeParse(row.data);
        if (!parsed.success) return;
        const req = this.requests.get(parsed.data.id);
        if (req !== undefined && req.status === "open") {
          req.status = "cancelled";
          req.at = at;
          req.seq = row.seq;
        }
        return;
      }

      case RequestExpiredRecord.name: {
        const parsed = RequestExpiredRecord.schema.safeParse(row.data);
        if (!parsed.success) return;
        const req = this.requests.get(parsed.data.id);
        if (req !== undefined && req.status === "open") {
          req.status = "expired";
          req.at = at;
          req.seq = row.seq;
        }
        return;
      }

      case SessionStarted.name: {
        const parsed = SessionStarted.schema.safeParse(row.data);
        if (!parsed.success) return;
        const data = parsed.data;
        this.sessions.set(data.session, {
          ref: data.session,
          id: data.id,
          recordId: row.id,
          ...(data.run === undefined ? {} : { ownerRun: data.run }),
          ended: false,
          rounds: 0,
          toolCalls: 0,
          seenRounds: new Set(),
          seenToolCalls: new Set(),
          startedAt: at,
          startedSeq: row.seq,
        });
        this.sessionRefById.set(data.id, data.session);
        return;
      }

      case SessionTransferred.name: {
        const parsed = SessionTransferred.schema.safeParse(row.data);
        if (!parsed.success) return;
        const session = this.sessions.get(parsed.data.session);
        if (session !== undefined) session.ownerRun = parsed.data.toRun;
        return;
      }

      case SessionEnded.name: {
        const parsed = SessionEnded.schema.safeParse(row.data);
        if (!parsed.success) return;
        const session = this.sessions.get(parsed.data.session);
        if (session !== undefined) {
          session.ended = true;
          session.activeTool = undefined;
        }
        return;
      }

      case SessionTurnStarted.name: {
        const parsed = SessionTurnStarted.schema.safeParse(row.data);
        if (!parsed.success) return;
        const session = this.sessions.get(parsed.data.session);
        if (session !== undefined) {
          session.lastTurn = Math.max(session.lastTurn ?? 0, parsed.data.turn);
        }
        return;
      }

      case SessionTurnSettled.name: {
        const parsed = SessionTurnSettled.schema.safeParse(row.data);
        if (!parsed.success) return;
        const { session, operation, result } = parsed.data;
        this.settledTurns.set(turnKey(session, operation), { raw: result });
        const sessionState = this.sessions.get(session);
        if (sessionState !== undefined) {
          sessionState.activeTool = undefined;
        }
        return;
      }

      case SessionActivity.name: {
        const parsed = SessionActivity.schema.safeParse(row.data);
        if (!parsed.success) return;
        const session = this.sessions.get(parsed.data.session);
        if (session !== undefined && !session.ended && parsed.data.tool !== undefined) {
          session.activeTool = parsed.data.tool;
        }
        return;
      }

      case SessionToolDelta.name: {
        const parsed = SessionToolDelta.schema.safeParse(row.data);
        if (!parsed.success) return;
        const data = parsed.data;
        const session = this.sessions.get(data.session);
        if (session === undefined) return;
        if (data.turn !== undefined) {
          session.lastTurn = Math.max(session.lastTurn ?? 0, data.turn);
        }
        for (const r of data.rounds) {
          session.seenRounds.add(`${data.op}\0${String(data.attempt)}\0${r.roundId}`);
        }
        session.rounds = session.seenRounds.size;
        let latestPendingTool: string | undefined;
        let latestPendingStarted = -1;
        for (const e of data.entries) {
          session.seenToolCalls.add(`${data.op}\0${String(data.attempt)}\0${e.callId}`);
          if (e.status === "pending" && e.started >= latestPendingStarted) {
            latestPendingStarted = e.started;
            latestPendingTool = e.tool;
          }
        }
        session.toolCalls = session.seenToolCalls.size;
        if (!session.ended && latestPendingTool !== undefined) {
          session.activeTool = latestPendingTool;
        }
        return;
      }

      case SessionStartReserved.name: {
        const parsed = SessionStartReserved.schema.safeParse(row.data);
        if (!parsed.success) return;
        this.reservedStartOps.add(parsed.data.operation);
        if (parsed.data.mark === undefined) return;
        this.reservedMarks.set(parsed.data.mark, {
          mark: parsed.data.mark,
          ...(parsed.data.run === undefined ? {} : { run: parsed.data.run }),
          operation: parsed.data.operation,
        });
        return;
      }

      case SessionInputSending.name: {
        const parsed = SessionInputSending.schema.safeParse(row.data);
        if (!parsed.success) return;
        if (this.reservedStartOps.has(parsed.data.operation)) {
          this.startedSessionByOp.set(parsed.data.operation, parsed.data.session);
        }
        return;
      }

      case SessionOperationReady.name: {
        const parsed = SessionOperationReady.schema.safeParse(row.data);
        if (!parsed.success) return;
        const data = parsed.data;
        const entry: ReadyOperationState = {
          op: data.op,
          milestone: data.milestone,
          resultRef: data.resultRef,
          digest: data.digest,
          ...(data.outcome === undefined ? {} : { outcome: data.outcome }),
          at,
          seq: row.seq,
          rev: data.rev,
        };
        this.readyOpsByMilestone.set(opMilestoneKey(data.op, data.milestone), entry);
        if (data.outcome === "error" || data.outcome === "cancelled" || data.outcome === "uncertain") {
          this.readyOpsTerminal.set(data.op, entry);
        }
        return;
      }

      case SessionOperationCancelled.name: {
        const parsed = SessionOperationCancelled.schema.safeParse(row.data);
        if (!parsed.success) return;
        this.operationCancelled.set(parsed.data.op, { reason: parsed.data.reason, at, seq: row.seq });
        return;
      }

      case SessionOperationUncertain.name: {
        const parsed = SessionOperationUncertain.schema.safeParse(row.data);
        if (!parsed.success) return;
        this.operationUncertain.set(parsed.data.op, { reason: parsed.data.reason, at, seq: row.seq });
        return;
      }

      case SessionMarked.name: {
        const parsed = SessionMarked.schema.safeParse(row.data);
        if (!parsed.success) return;
        let marks = this.sessionMarks.get(parsed.data.session);
        if (marks === undefined) {
          marks = new Set();
          this.sessionMarks.set(parsed.data.session, marks);
        }
        marks.add(parsed.data.mark);
        return;
      }

      case CORE_TYPES.accessGranted: {
        const parsed = AccessGranted.schema.safeParse(row.data);
        if (!parsed.success) return;
        const data = parsed.data;
        if (data.principal.kind !== "run") return;
        const run = runIdOfPrincipal(data.principal.id);
        if (!this.starterByRun.has(run)) {
          this.starterByRun.set(run, data.parent?.principal);
        }
        if (data.parent?.principal?.kind === "run") {
          const parentRun = runIdOfPrincipal(data.parent.principal.id);
          const child = RunId.safeParse(run);
          if (child.success) this.linkChild(parentRun, child.data);
        }
        return;
      }
    }
  }

  private linkChild(parent: string, child: RunId): void {
    if (parent === child) return;
    if (!this.parentByRun.has(child)) this.parentByRun.set(child, parent);
    let set = this.childrenByRun.get(parent);
    if (set === undefined) {
      set = new Set();
      this.childrenByRun.set(parent, set);
    }
    set.add(child);
  }

  private indexNewRun(state: RunRecordState): void {
    insertSortedNewestFirst(this.runsByRecency, state);
    if (state.finished === undefined) insertSortedNewestFirst(this.activeRuns, state);
    else insertSortedNewestFirst(this.finishedRuns, state);
    const wf = state.requested.workflow;
    if (wf !== undefined) {
      let wfList = this.runsByWorkflow.get(wf);
      if (wfList === undefined) {
        wfList = [];
        this.runsByWorkflow.set(wf, wfList);
      }
      insertSortedNewestFirst(wfList, state);
    }
    const dir = state.requested.directory;
    if (dir !== undefined) {
      let dirList = this.runsByDirectory.get(dir);
      if (dirList === undefined) {
        dirList = [];
        this.runsByDirectory.set(dir, dirList);
      }
      insertSortedNewestFirst(dirList, state);
    }
  }

  private unindexRun(state: RunRecordState): void {
    removeSortedNewestFirst(this.runsByRecency, state);
    if (state.finished === undefined) removeSortedNewestFirst(this.activeRuns, state);
    else removeSortedNewestFirst(this.finishedRuns, state);
    const wf = state.requested.workflow;
    if (wf !== undefined) {
      const wfList = this.runsByWorkflow.get(wf);
      if (wfList !== undefined) removeSortedNewestFirst(wfList, state);
    }
    const dir = state.requested.directory;
    if (dir !== undefined) {
      const dirList = this.runsByDirectory.get(dir);
      if (dirList !== undefined) removeSortedNewestFirst(dirList, state);
    }
  }

  private markFinishedIndex(state: RunRecordState): void {
    removeSortedNewestFirst(this.activeRuns, state);
    insertSortedNewestFirst(this.finishedRuns, state);
  }

  /** Fast indexed run lifecycle state matching `statusOf()` without allocating full `RunStatus`. */
  runStateOf(runOrState: string | RunRecordState): "running" | "paused" | "finished" {
    const state = typeof runOrState === "string" ? this.runs.get(runOrState) : runOrState;
    if (state === undefined) return "running";
    if (state.finished !== undefined) return "finished";
    if (state.paused !== undefined) return "paused";
    if (state.manualPause !== undefined) {
      if (state.manualPause.kind === "deadline") return "paused";
      const inFlight = this.inFlightNonWaitSteps(state.run).length;
      const isPaused = inFlight === 0 && (state.started !== undefined || state.openWaits.size > 0);
      return isPaused ? "paused" : "running";
    }
    return "running";
  }

  /**
   * Indexed newest-first cursor pagination over folded runs.
   *
   * Picks the smallest pre-sorted index (`workflow`, `directory`, `active`/`finished`, or recency),
   * performs zero per-query sorting, stops early once `requestedAt < since`, and collects one page
   * strictly after `after` cursor while computing exact filtered `total`.
   */
  queryRuns(options: RunQueryOptions): RunQueryPage {
    const candidates: Array<readonly RunRecordState[]> = [this.runsByRecency];
    if (options.workflow !== undefined) {
      candidates.push(this.runsByWorkflow.get(options.workflow) ?? []);
    }
    if (options.directory !== undefined) {
      candidates.push(this.runsByDirectory.get(options.directory) ?? []);
    }
    if (options.state === "finished") {
      candidates.push(this.finishedRuns);
    } else if (options.state === "running" || options.state === "paused") {
      candidates.push(this.activeRuns);
    }

    let source = candidates[0]!;
    for (let i = 1; i < candidates.length; i += 1) {
      if (candidates[i]!.length < source.length) source = candidates[i]!;
    }

    const page: RunRecordState[] = [];
    let total = 0;
    let hasMore = false;
    const { state: wantState, workflow: wantWorkflow, directory: wantDirectory, since, after, limit, allow } = options;

    for (let i = 0; i < source.length; i += 1) {
      const item = source[i]!;
      // Index is strictly sorted `requestedAt DESC`: once older than `since`, no later entry can match.
      if (since !== undefined && item.requestedAt < since) break;
      if (wantWorkflow !== undefined && item.requested.workflow !== wantWorkflow) continue;
      if (wantDirectory !== undefined && item.requested.directory !== wantDirectory) continue;
      if (wantState !== undefined && this.runStateOf(item) !== wantState) continue;
      if (allow !== undefined && !allow(item)) continue;
      total += 1;
      if (after !== undefined && compareAfterCursor(item, after) <= 0) continue;
      if (page.length < limit) {
        page.push(item);
      } else {
        hasMore = true;
      }
    }

    return { runs: page, total, hasMore };
  }

  get(run: string): RunRecordState | undefined {
    return this.runs.get(run);
  }

  has(run: string): boolean {
    return this.runs.has(run);
  }

  ids(): RunId[] {
    return [...this.runOrder];
  }

  all(): IterableIterator<RunRecordState> {
    return this.runs.values();
  }

  /** Follow any `RunSuperseded` chain to the latest run id. */
  followSuperseded(run: RunId): RunId {
    let current = run;
    const seen = new Set<string>([current]);
    for (;;) {
      const next = this.supersededBy.get(current);
      if (next === undefined || seen.has(next)) return current;
      seen.add(next);
      current = next;
    }
  }

  /**
   * Direct verified `continueAsNew` successor of `run`: requires both
   * `RunSuperseded(run, by, reason: "continued-as-new")` and `RunRequested(by, continuedFrom: run)`
   * with matching script, installation, workflow, parent, and policy allow version.
   */
  verifiedContinuationOf(run: string): RunId | undefined {
    const state = this.runs.get(run);
    const nextId = state?.continuedTo;
    if (state === undefined || nextId === undefined) return undefined;
    const next = this.runs.get(nextId);
    if (next === undefined || next.continuedFrom !== run) return undefined;
    if (next.requested.file !== state.requested.file) return undefined;
    if (next.requested.installation !== state.requested.installation) return undefined;
    if (next.requested.workflow !== state.requested.workflow) return undefined;
    if (next.requested.parent?.run !== state.requested.parent?.run) return undefined;
    if (next.requested.allow?.version !== state.requested.allow?.version) return undefined;
    return nextId;
  }

  /** Follow a verified `continuedFrom` lineage chain to its latest run id. */
  verifiedContinuationTip(run: RunId): RunId {
    let current = run;
    const seen = new Set<string>([current]);
    for (;;) {
      const next = this.verifiedContinuationOf(current);
      if (next === undefined || seen.has(next)) return current;
      seen.add(next);
      current = next;
    }
  }

  /** Whether `run` (following verified `continuedFrom` / supersession lineage) has terminated without a live successor. */
  isLineageTerminated(run: RunId): boolean {
    const tip = this.verifiedContinuationTip(run);
    const state = this.runs.get(tip);
    if (state === undefined) return false;
    if (state.finished === undefined) return false;
    if (state.finished.outcome.status === "superseded") {
      const latest = this.followSuperseded(tip);
      const latestState = this.runs.get(latest);
      return latestState === undefined || latestState.finished !== undefined;
    }
    return true;
  }

  /** Folded `SessionOperationReady` milestone or terminal outcome for `op`, if already committed. */
  readyOperation(op: string, milestone?: OperationMilestone): ReadyOperationState | undefined {
    if (milestone !== undefined) {
      const exact = this.readyOpsByMilestone.get(opMilestoneKey(op, milestone));
      if (exact !== undefined) return exact;
    }
    return this.readyOpsTerminal.get(op);
  }

  /** Folded `SessionOperationCancelled` fact for `op`, if already committed. */
  cancelledOperation(op: string): { reason: string; at: number; seq: Seq } | undefined {
    return this.operationCancelled.get(op);
  }

  /** Folded `SessionOperationUncertain` fact for `op`, if already committed. */
  uncertainOperation(op: string): { reason: string; at: number; seq: Seq } | undefined {
    return this.operationUncertain.get(op);
  }

  /** Whether `SessionStartReserved` was recorded under `operationPrefix` (exact or child step). */
  hasStartReservationForOperation(operationPrefix: string): boolean {
    if (this.reservedStartOps.has(operationPrefix)) return true;
    const prefix = `${operationPrefix}/`;
    for (const op of this.reservedStartOps) {
      if (op.startsWith(prefix)) return true;
    }
    return false;
  }

  /** All `session_operation` step attempts recorded on `run` (including settled/stopped ones, for reconciliation). */
  sessionOperationAttemptsOf(run: string): Array<{ step: StepAttemptState; wait: Extract<StepWaitSpec, { kind: "session_operation" }> }> {
    const state = this.runs.get(run);
    if (state === undefined) return [];
    const out: Array<{ step: StepAttemptState; wait: Extract<StepWaitSpec, { kind: "session_operation" }> }> = [];
    for (const attempt of state.attempts) {
      if (attempt.wait?.kind === "session_operation") {
        out.push({ step: attempt, wait: attempt.wait });
      }
    }
    return out;
  }

  parentOf(run: string): string | undefined {
    return this.runs.get(run)?.requested.parent?.run ?? this.parentByRun.get(run);
  }

  childrenOf(run: string): RunId[] {
    return [...(this.childrenByRun.get(run) ?? [])];
  }

  starterOf(run: string): Principal | undefined {
    return this.starterByRun.get(run);
  }

  request(id: string): RequestRecordState | undefined {
    return this.requests.get(id);
  }

  /** Open request ids currently belonging to or waited on by `run`. */
  openRequestsOf(run: string): RequestId[] {
    const state = this.runs.get(run);
    const out = new Set<RequestId>();
    if (state !== undefined) {
      for (const wait of state.openWaits.values()) {
        if (wait.kind === "request") {
          const req = this.requests.get(wait.requestId);
          if (req?.status === "open") out.add(req.id);
        }
      }
    }
    for (const req of this.requests.values()) {
      if (req.status === "open" && req.fromRun === run) {
        // Do not show a request on a superseded run if a live successor has adopted it.
        if (state?.supersededBy !== undefined && this.isRequestAdopted(req.id, state.supersededBy)) continue;
        out.add(req.id);
      }
    }
    return [...out];
  }

  private isRequestAdopted(requestId: string, startRun: RunId): boolean {
    const latest = this.followSuperseded(startRun);
    const state = this.runs.get(latest);
    if (state === undefined) return false;
    for (const wait of state.openWaits.values()) {
      if (wait.kind === "request" && wait.requestId === requestId) return true;
    }
    for (const res of state.resources.values()) {
      if (res.kind === "request" && res.id === requestId) return true;
    }
    return false;
  }

  /** Open request records (id + addressee) owned by `run` (for cancellation/cleanup). */
  openRequestTargetsOf(run: string): Array<{ id: RequestId; to: Address }> {
    return this.openRequestsOf(run).flatMap((id) => {
      const req = this.requests.get(id);
      return req === undefined || req.status !== "open" ? [] : [{ id: req.id, to: req.to }];
    });
  }

  /** Sessions currently owned by `run` that have not ended. */
  liveSessionsOf(run: string): SessionRecordState[] {
    const out: SessionRecordState[] = [];
    for (const session of this.sessions.values()) {
      if (session.ownerRun === run && !session.ended) out.push(session);
    }
    return out;
  }

  /** All sessions owned by `run` (including ended sessions, for realized progress metrics). */
  sessionsOf(run: string): SessionRecordState[] {
    const out: SessionRecordState[] = [];
    for (const session of this.sessions.values()) {
      if (session.ownerRun === run) out.push(session);
    }
    return out;
  }

  sessionByRefOrId(refOrId: string): SessionRecordState | undefined {
    const direct = this.sessions.get(refOrId);
    if (direct !== undefined) return direct;
    const ref = this.sessionRefById.get(refOrId);
    return ref === undefined ? undefined : this.sessions.get(ref);
  }

  sessionByOperation(operationId: string, includeEnded = false): SessionRecordState | undefined {
    const prefix = `${operationId}/`;
    let found: SessionRecordState | undefined;
    for (const session of this.sessions.values()) {
      if (session.recordId.startsWith(prefix) && (includeEnded || !session.ended)) found = session;
    }
    if (found !== undefined) return found;
    const startedRef = this.startedSessionByOp.get(operationId) ?? this.startedSessionByOp.get(`${operationId}-s`);
    if (startedRef === undefined) return undefined;
    const mapped = this.sessions.get(startedRef);
    return mapped !== undefined && (includeEnded || !mapped.ended) ? mapped : undefined;
  }

  /** Settled result of a tracked session turn, when `SessionTurnSettled` has been committed. */
  settledTurn(sessionRefOrId: string, operation: string): ReturnType<typeof hydrateSettledResult> | undefined {
    const directKey = turnKey(sessionRefOrId, operation);
    let entry = this.settledTurns.get(directKey);
    if (entry === undefined) {
      const ref = this.sessionRefById.get(sessionRefOrId);
      entry = ref === undefined ? undefined : this.settledTurns.get(turnKey(ref, operation));
    }
    if (entry === undefined) return undefined;
    if (entry.hydrated === undefined) {
      entry.hydrated = hydrateSettledResult(entry.raw, this.artifacts);
    }
    return entry.hydrated;
  }

  /** Non-wait, non-internal steps of `run` currently executing (started, not settled, not stopped). */
  inFlightNonWaitSteps(run: string): StepAttemptState[] {
    const state = this.runs.get(run);
    if (state === undefined || state.finished !== undefined) return [];
    const out: StepAttemptState[] = [];
    for (const step of state.steps.values()) {
      if (step.outcome !== undefined || step.cancelledByStop !== undefined) continue;
      if (step.wait !== undefined) continue;
      if (step.key.includes("~")) continue;
      out.push(step);
    }
    return out;
  }

  /** Whether a step key was stopped by a `StepsStopped` record on this run. */
  stopReasonFor(run: string, key: string): string | undefined {
    const state = this.runs.get(run);
    if (state === undefined) return undefined;
    for (const stop of state.stops) {
      if (stopHolds(stop, key)) return stop.reason;
    }
    return undefined;
  }

  /** Find the step attempt of `run` that owns `operation` (exact or `${step.operationId}/...` child step). */
  stepForOperation(run: string, operation: string): StepAttemptState | undefined {
    const state = this.runs.get(run);
    if (state === undefined) return undefined;
    for (const attempt of state.attempts) {
      if (attempt.operationId === operation || operation.startsWith(`${attempt.operationId}/`)) return attempt;
    }
    return undefined;
  }

  /** Whether `key` lies inside a scope that has already closed in `run`. */
  isKeyClosedInScope(run: string, key: string): boolean {
    const state = this.runs.get(run);
    if (state === undefined) return false;
    for (const scope of state.closedScopes.keys()) {
      if (keyUnder(key, scope)) return true;
    }
    return false;
  }

  /** All session reservation marks recorded for `run`. */
  reservedMarksOf(run: string): string[] {
    const out: string[] = [];
    for (const entry of this.reservedMarks.values()) {
      if (entry.run === run) out.push(entry.mark);
    }
    return out;
  }

  /** Effective hold covering `run`: its own, or a `tree: true` hold on an ancestor run. */
  holdOver(run: string): HoldState | undefined {
    const own = this.runs.get(run)?.hold;
    if (own !== undefined) return own;
    const seen = new Set<string>([run]);
    for (let above = this.parentOf(run); above !== undefined && !seen.has(above); above = this.parentOf(above)) {
      seen.add(above);
      const hold = this.runs.get(above)?.hold;
      if (hold !== undefined && hold.tree) return hold;
    }
    return undefined;
  }

  /** Open shielded scopes of `run` (opened with `shield: true` and not closed). */
  openShieldsOf(run: string): string[] {
    const state = this.runs.get(run);
    if (state === undefined) return [];
    const out: string[] = [];
    for (const [scope, opened] of state.openedScopes) {
      if (opened.shield === true && !state.closedScopes.has(scope)) out.push(scope);
    }
    return out;
  }

  /** Resources owned by steps under `prefixes` (excluding `except`) in `run`. */
  heldResourcesUnder(
    run: string,
    prefixes: readonly string[],
    except: readonly string[],
  ): { sessions: string[]; marks: string[]; children: RunId[]; requests: RequestId[] } {
    const state = this.runs.get(run);
    if (state === undefined) return { sessions: [], marks: [], children: [], requests: [] };
    const matched = (key: string): boolean =>
      prefixes.some((prefix) => keyUnder(key, prefix)) && !except.some((spared) => keyUnder(key, spared));
    const sessions = new Set<string>();
    const marks = new Set<string>();
    const children = new Set<RunId>();
    const requests = new Set<RequestId>();
    for (const [key, res] of state.resources) {
      if (!matched(key)) continue;
      if (res.kind === "session") {
        const step = state.steps.get(key);
        const isPersistentStart =
          step?.action === "session.start" &&
          step.input !== null &&
          typeof step.input === "object" &&
          (step.input as { persistent?: unknown }).persistent === true;
        if (isPersistentStart) continue;
        const s = this.sessions.get(res.ref);
        if (s === undefined || (!s.ended && s.ownerRun === run)) {
          sessions.add(res.ref);
          for (const m of this.sessionMarks.get(res.ref) ?? []) marks.add(m);
        }
      } else if (res.kind === "child_run") {
        const latest = this.followSuperseded(res.id);
        const child = this.runs.get(latest);
        if (child === undefined || child.finished === undefined) children.add(latest);
      } else if (res.kind === "request") {
        const req = this.requests.get(res.id);
        if (req?.status === "open") requests.add(req.id);
      }
    }
    // Also collect sessions/marks of in-flight steps under `prefixes` whose StepSettled hasn't arrived yet.
    for (const attempt of state.attempts) {
      if (!matched(attempt.key)) continue;
      const isPersistentStart =
        attempt.action === "session.start" &&
        attempt.input !== null &&
        typeof attempt.input === "object" &&
        (attempt.input as { persistent?: unknown }).persistent === true;
      if (isPersistentStart) continue;
      const byOp =
        this.sessionByOperation(attempt.operationId) ??
        (attempt.wait?.kind === "session_operation" ? this.sessionByOperation(attempt.wait.op) : undefined);
      if (byOp !== undefined && (!byOp.ended && (byOp.ownerRun === undefined || byOp.ownerRun === run))) {
        sessions.add(byOp.ref);
        for (const m of this.sessionMarks.get(byOp.ref) ?? []) marks.add(m);
      }
    }
    for (const entry of this.reservedMarks.values()) {
      if (entry.run !== run) continue;
      const step = this.stepForOperation(run, entry.operation);
      if (step !== undefined && matched(step.key)) marks.add(entry.mark);
    }
    // Also check children whose requested.parent.step falls under prefixes.
    for (const childId of this.childrenOf(run)) {
      const child = this.runs.get(childId);
      const step = child?.requested.parent?.step;
      if (step !== undefined && matched(step) && child !== undefined && child.finished === undefined) {
        children.add(childId);
      }
    }
    return { sessions: [...sessions], marks: [...marks], children: [...children], requests: [...requests] };
  }
}

const cachedStores = new WeakMap<JournalReader, { store: RunStore; artifacts: ArtifactStore | undefined }>();

/** Return an up-to-date `RunStore` folded from `journal` (incremental O(delta) via WeakMap cache). */
export function runStoreOf(journal: JournalReader, artifacts?: ArtifactStore): RunStore {
  let cached = cachedStores.get(journal);
  if (cached !== undefined && artifacts !== undefined && cached.artifacts !== artifacts) {
    cached = undefined;
  }
  const head = typeof journal.last === "function" ? journal.last() : undefined;
  if (cached === undefined || (head !== undefined && head < cached.store.lastSeq)) {
    const store = new RunStore(artifacts);
    cached = { store, artifacts };
    cachedStores.set(journal, cached);
  }
  const store = cached.store;
  store.catchUp(journal);
  return store;
}

/** Deterministic digest of a step input for matching/caching. */
export function stepInputHash(action: string, input: JsonValue): string {
  return createHash("sha256").update(stableJson({ action, input })).digest("hex");
}
