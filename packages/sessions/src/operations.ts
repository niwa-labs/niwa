/**
 * Durable host admission, FIFO queue, operation ledger, retry scheduler, and transactional outbox.
 *
 * Implements the Section 2.2 / 2.3 / 2.4 / 2.5 state machine inside serialized SQLite write
 * transactions with ZERO dependency on `@niwa-labs/timer` (scheduling nearest deadlines directly
 * via `ServiceContext.schedule`).
 */

import { createHash, randomUUID } from "node:crypto";

import { and, asc, eq, gt, inArray, isNull, lt, lte, ne, sql } from "drizzle-orm";

import { CallError, stableJson } from "@niwa-labs/core";
import type { RecordType } from "@niwa-labs/core";
import type { DrizzleDb, SyncResult } from "@niwa-labs/plugin";

import type {
  OperationInspectResult,
  OperationMilestone,
  OperationResolveDecision,
  OperationState,
  OriginKind,
  PoolGate,
  PoolObservation,
  PoolProbeOutcome,
  RetryClass,
  RetryState,
  TurnFailureDelivery,
} from "./contracts.ts";
import {
  sessionAttemptTable,
  sessionChargeTable,
  sessionLimitSeenTable,
  sessionOperationTable,
  sessionPayloadRefTable,
  sessionPoolControlTable,
  sessionQuestionTable,
  sessionQueueTable,
  sessionQuotaOutboxTable,
  sessionQuotaScopeTable,
  sessionResultTable,
  sessionRetryPlanTable,
  sessionSiblingFailureTable,
  sessionStopTable,
} from "./db.ts";
import type { SessionRef } from "./identity.ts";
import { QuotaPolicy, smoothingScopeId } from "./quota.ts";
import type { RouteSnapshot } from "./quota.ts";
import {
  SessionAdmissionChanged,
  SessionDispatchDue,
  SessionOperationCancelled,
  SessionOperationQueued,
  SessionOperationReady,
  SessionOperationUncertain,
  SessionPoolChanged,
  SessionPoolControlled,
  SessionProviderObserved,
  SessionRetryChanged,
} from "./records.ts";
import {
  SIBLING_WINDOW_MS,
  decide,
} from "./resilience.ts";
import type {
  AttemptState,
  ExtendedTurnFailure,
  GateUpdate,
  ResilienceBudget,
  ResilienceDecision,
  ResilienceObservation,
  RetryUsageCounters,
  ScopeGateSnapshot,
} from "./resilience.ts";
import type { RetryEffectSchema, SessionRetryProvider } from "./retry.ts";
import type { z } from "zod";

/** Short pre-dispatch reservation TTL (15 seconds) before an unused reservation returns to the queue. */
export const RESERVATION_TTL_MS = 15_000;

/** Maximum single timer chunk armed on the host clock (1 hour; exact wake rechecked on fire). */
export const MAX_SCHEDULE_CHUNK_MS = 60 * 60_000;

/** Bound between failed probe retries on unrelated failures so another waiter can claim cleanly. */
export const PROBE_RELEASE_GRACE_MS = 250;

/** States whose operations hold capacity charges or count as unresolved for per-session FIFO ordering. */
export const UNRESOLVED_STATES: readonly OperationState[] = [
  "prepared",
  "queued",
  "reserved",
  "dispatching",
  "running",
  "retry_due",
  "cancelling",
  "uncertain",
];

export const TERMINAL_STATES: readonly OperationState[] = [
  "succeeded",
  "failed",
  "cancelled",
  "expired",
];

/** Active states whose charges count toward scope capacity. */
export const CHARGED_STATES: readonly OperationState[] = [
  "reserved",
  "dispatching",
  "running",
  "cancelling",
  "uncertain",
];

/** Stored policy metadata serialized into `session_operation.policy`. */
export interface StoredOperationPolicy {
  readonly effect?: z.output<typeof RetryEffectSchema>;
  readonly grantAction?: string;
  readonly grantTarget?: string;
  readonly driverMode: "caller" | "background";
  readonly autoRetry?: boolean;
}

/** Stored error descriptor persisted in `session_payload_ref` on terminal failure. */
export interface StoredOperationError {
  readonly code: string;
  readonly message: string;
  readonly retryable?: boolean;
  readonly retryAfterMs?: number;
  readonly effectPossible?: boolean;
  readonly failure?: ExtendedTurnFailure;
}

/** Input to enqueue or idempotently retrieve a durable session operation. */
export interface EnqueueOperationInput {
  readonly op?: string;
  readonly actor: string;
  readonly clientKey: string;
  readonly digest: string;
  readonly action: string;
  readonly inputPayload: unknown;
  readonly grantRef: string;
  readonly originKind: OriginKind;
  readonly originLabel?: string;
  readonly untilMilestone?: OperationMilestone;
  readonly run?: string;
  readonly step?: string;
  readonly session?: SessionRef;
  readonly route: RouteSnapshot;
  readonly deadline?: number;
  readonly policy: StoredOperationPolicy;
}

/** Active reservation handle returned once an operation has been atomically reserved across all scopes. */
export interface ReservedLease {
  readonly op: string;
  readonly attempt: number;
  readonly fence: number;
  readonly route: RouteSnapshot;
  readonly scopes: readonly string[];
  readonly expires: number;
}

/** Result of fail-fast `tryAdmit`. */
export type TryAdmitResult =
  | { readonly ok: true; readonly lease: ReservedLease }
  | {
      readonly ok: false;
      readonly code: "BUSY" | "LIMIT";
      readonly retryable: boolean;
      readonly retryAfterMs?: number;
      readonly reason: string;
      readonly scope?: string;
    };

/** Host database + clock + journal emission dependencies injected into `OperationsLedger`. */
export interface OperationsLedgerDeps {
  readonly db: () => DrizzleDb | undefined;
  readonly transaction: <T>(fn: (client: DrizzleDb) => T & SyncResult<T>) => T;
  readonly policy: QuotaPolicy;
  readonly now: () => number;
  readonly schedule?: (at: number, fn: () => void | Promise<void>) => () => void;
  readonly emitRecord?: (type: RecordType<any>, data: unknown, id: string) => Promise<void>;
  readonly randomUnit?: () => number;
  /** Optional lookup of live DB-running sessions lacking an explicit `session_charge` row (legacy/recovered turns). */
  readonly legacyRunningSessions?: () => ReadonlyArray<{ readonly session: SessionRef; readonly route: RouteSnapshot }>;
  /** Optional check if a workflow run is currently held (defer queued work while held). */
  readonly isRunHeld?: (runId: string) => boolean;
  /** Optional callback invoked whenever background-driven operations become reserved & ready to dispatch. */
  readonly onDispatchReady?: (leases: readonly ReservedLease[]) => void;
  /** Optional lookup for the single optional `SESSION_RETRY` policy offer. */
  readonly retryOffer?: () => SessionRetryProvider | undefined;
}

/** Structured in-memory mutation notice emitted by `OperationsLedger.onChange` without requiring journal writes. */
export interface LedgerChangeEvent {
  readonly generation: number;
  readonly scopes: readonly string[];
  readonly ops: readonly string[];
  readonly reset?: boolean;
}

const OUTBOX_RECORD_BY_NAME: Readonly<Record<string, RecordType<any>>> = {
  [SessionOperationQueued.name]: SessionOperationQueued,
  [SessionOperationReady.name]: SessionOperationReady,
  [SessionAdmissionChanged.name]: SessionAdmissionChanged,
  [SessionPoolChanged.name]: SessionPoolChanged,
  [SessionProviderObserved.name]: SessionProviderObserved,
  [SessionOperationCancelled.name]: SessionOperationCancelled,
  [SessionOperationUncertain.name]: SessionOperationUncertain,
  [SessionDispatchDue.name]: SessionDispatchDue,
  [SessionRetryChanged.name]: SessionRetryChanged,
  [SessionPoolControlled.name]: SessionPoolControlled,
};

function sha256Hex(value: unknown): string {
  return createHash("sha256")
    .update(typeof value === "string" ? value : stableJson(value))
    .digest("hex");
}

function eventId(aggregate: string, rev: number, kind: string, suffix?: string): string {
  const parts = suffix === undefined ? [aggregate, String(rev), kind] : [aggregate, String(rev), kind, suffix];
  return `so:${sha256Hex(parts.join("|")).slice(0, 32)}`;
}

function parseJson<T>(raw: string | null | undefined): T | undefined {
  if (raw === null || raw === undefined) return undefined;
  return JSON.parse(raw) as T;
}

function makeAbortError(reason: unknown, op: string): Error {
  if (reason instanceof Error) return reason;
  if (typeof reason === "string" && reason.length > 0) {
    const err = new Error(reason);
    err.name = "AbortError";
    return err;
  }
  const err = new Error(`operation "${op}" was cancelled`);
  err.name = "AbortError";
  return err;
}

/**
 * Durable operation ledger, multi-scope FIFO admission scheduler, retry clock, and outbox driver.
 */
export class OperationsLedger {
  readonly #deps: OperationsLedgerDeps;
  readonly #reservationWaiters = new Map<
    string,
    Set<{
      readonly resolve: (lease: ReservedLease) => void;
      readonly reject: (err: Error) => void;
    }>
  >();
  readonly #stateListeners = new Set<(event: LedgerChangeEvent) => void>();
  /** Conservative in-memory superset of `op` IDs currently probing any `half-open` scope. */
  readonly #activeProbeOps = new Set<string>();
  #probeOpsHydrated = false;
  #scheduleFn: ((at: number, fn: () => void | Promise<void>) => () => void) | undefined;
  #nowFn: () => number;
  #cancelWake: (() => void) | undefined;
  #scheduledAt: number | undefined;
  #flushingOutbox: Promise<void> | undefined;
  #outboxDirty = false;
  #disposed = false;
  #globalRev = 0;
  #generation = 0;

  constructor(deps: OperationsLedgerDeps) {
    this.#deps = deps;
    this.#nowFn = deps.now;
    this.#scheduleFn = deps.schedule;
  }

  /** Rebind clock & scheduler when the host service starts (supports fake host clocks!). */
  attachService(service: {
    readonly now: () => number;
    readonly schedule: (at: number, fn: () => void | Promise<void>) => () => void;
  }): void {
    this.#disposed = false;
    this.#probeOpsHydrated = false;
    this.#nowFn = service.now;
    this.#scheduleFn = service.schedule;
    this.#scheduleNearestWake();
  }

  /** Detach observers and clear scheduled wakeups on host shutdown (never deletes durable DB state). */
  dispose(): void {
    this.#disposed = true;
    this.#cancelWake?.();
    this.#cancelWake = undefined;
    this.#scheduledAt = undefined;
    const stopErr = new Error("host is stopping");
    for (const [op, waiters] of this.#reservationWaiters) {
      for (const waiter of waiters) waiter.reject(stopErr);
      this.#reservationWaiters.delete(op);
    }
    this.#stateListeners.clear();
    this.#activeProbeOps.clear();
    this.#probeOpsHydrated = false;
    this.#outboxDirty = false;
  }

  /** Current host clock timestamp in epoch ms. */
  now(): number {
    return this.#nowFn();
  }

  /** Compiled host quota policy. */
  get policy(): QuotaPolicy {
    return this.#deps.policy;
  }

  /** Monotone revision counter across ledger mutations (also initialized from DB on startup). */
  currentRev(): number {
    const db = this.#deps.db();
    if (db !== undefined && this.#globalRev === 0) {
      const opMax = db.select({ m: sql<number>`coalesce(max(rev), 0)` }).from(sessionOperationTable).get()?.m ?? 0;
      const scopeMax = db.select({ m: sql<number>`coalesce(max(rev), 0)` }).from(sessionQuotaScopeTable).get()?.m ?? 0;
      this.#globalRev = Math.max(opMax, scopeMax, 1);
    }
    return Math.max(1, this.#globalRev);
  }

  /** Monotonic in-memory change generation paired with `onChange`. */
  generation(): number {
    return this.#generation;
  }

  /** Subscribe to any ledger or cooldown transition (used by surface sources, tests, and wait loops). */
  onChange(listener: (event: LedgerChangeEvent) => void): () => void {
    this.#stateListeners.add(listener);
    return () => {
      this.#stateListeners.delete(listener);
    };
  }

  #notifyListeners(change?: {
    readonly scopes?: readonly string[];
    readonly ops?: readonly string[];
    readonly reset?: boolean;
  }): void {
    this.#generation += 1;
    const event: LedgerChangeEvent = {
      generation: this.#generation,
      scopes: change?.scopes === undefined ? [] : [...new Set(change.scopes)],
      ops: change?.ops === undefined ? [] : [...new Set(change.ops)],
      ...(change?.reset === true ? { reset: true } : {}),
    };
    for (const listener of this.#stateListeners) {
      try {
        listener(event);
      } catch {
        // Ignore observer errors.
      }
    }
  }

  /**
   * Update a scope's gate/cooldown in local state and arm the expiry timer with ZERO journal writes.
   * Fires `onChange` immediately on entry and again via `drain()` when `untilMs` elapses.
   */
  setLocalCooldown(args: {
    readonly scope: string;
    readonly gate?: PoolGate;
    readonly untilMs: number | null;
    readonly source?: string;
    readonly bumpGeneration?: boolean;
  }): void {
    if (this.#disposed || this.#deps.db() === undefined) return;
    const now = this.now();
    this.#deps.transaction((client) => {
      this.ensureConfiguredScopes(client);
      const existing = client
        .select()
        .from(sessionQuotaScopeTable)
        .where(eq(sessionQuotaScopeTable.scope, args.scope))
        .get();
      const spec = this.#deps.policy.scopeOf(args.scope);
      const nextGate: PoolGate =
        args.gate ?? (args.untilMs !== null && args.untilMs > now ? "gated" : "open");
      const nextRev = existing === undefined ? 1 : existing.rev + 1;
      const nextGen =
        existing === undefined
          ? 1
          : args.bumpGeneration === false
            ? existing.generation
            : existing.generation + 1;
      this.#globalRev = Math.max(this.#globalRev, nextRev);
      if (existing === undefined) {
        client
          .insert(sessionQuotaScopeTable)
          .values({
            scope: args.scope,
            pool: spec?.pool ?? args.scope,
            epoch: spec?.epoch ?? 1,
            kind: spec?.kind ?? "pool",
            gate: nextGate,
            untilMs: args.untilMs,
            generation: nextGen,
            probeOp: null,
            streak: nextGate === "open" ? 0 : 1,
            source: args.source ?? null,
            observedAt: now,
            observation: null,
            rev: nextRev,
          })
          .run();
      } else {
        client
          .update(sessionQuotaScopeTable)
          .set({
            gate: nextGate,
            untilMs: args.untilMs,
            generation: nextGen,
            probeOp: null,
            ...(args.source === undefined ? {} : { source: args.source }),
            observedAt: now,
            rev: nextRev,
          })
          .where(eq(sessionQuotaScopeTable.scope, args.scope))
          .run();
      }
    });
    this.#scheduleNearestWake();
    this.#notifyListeners({ scopes: [args.scope], ops: [] });
  }

  /** Ensure all configured scopes exist in `session_quota_scope`. */
  ensureConfiguredScopes(client: DrizzleDb): void {
    for (const spec of this.#deps.policy.allScopes()) {
      client
        .insert(sessionQuotaScopeTable)
        .values({
          scope: spec.scope,
          pool: spec.pool,
          epoch: spec.epoch,
          kind: spec.kind,
          gate: "open",
          untilMs: null,
          generation: 0,
          probeOp: null,
          streak: 0,
          source: null,
          observedAt: null,
          observation: null,
          rev: 1,
        })
        .onConflictDoNothing()
        .run();
    }
  }

  /** Store an immutable JSON blob in `session_payload_ref` inside the current transaction. */
  storePayload(client: DrizzleDb, kind: string, payload: unknown, at = this.now()): { ref: string; digest: string } {
    const bodyJson = JSON.stringify(payload === undefined ? null : payload);
    const digest = sha256Hex(bodyJson);
    const ref = `pref:${kind}:${digest.slice(0, 32)}`;
    client
      .insert(sessionPayloadRefTable)
      .values({
        ref,
        kind,
        digest,
        bodyJson,
        created: at,
        pinned: 1,
      })
      .onConflictDoNothing()
      .run();
    return { ref, digest };
  }

  /** Read a stored JSON payload ref and verify its digest. */
  readPayload<T = unknown>(client: DrizzleDb, ref: string): T | undefined {
    const row = client.select().from(sessionPayloadRefTable).where(eq(sessionPayloadRefTable.ref, ref)).get();
    if (row === undefined) return undefined;
    return JSON.parse(row.bodyJson) as T;
  }

  /** Append one record to `session_quota_outbox` inside the active SQLite transaction. */
  enqueueOutbox(
    client: DrizzleDb,
    aggregate: string,
    rev: number,
    type: RecordType<any>,
    payload: Record<string, unknown>,
    suffix?: string,
  ): string {
    const at = this.now();
    const id = eventId(aggregate, rev, type.name, suffix);
    const full = {
      v: 1 as const,
      id,
      at,
      rev,
      ...payload,
    };
    this.#globalRev = Math.max(this.#globalRev, rev);
    client
      .insert(sessionQuotaOutboxTable)
      .values({
        id,
        aggregate,
        rev,
        type: type.name,
        payload: JSON.stringify(full),
        sentAt: null,
      })
      .onConflictDoNothing()
      .run();
    return id;
  }

  /** Flush all unsent outbox rows to the host journal in aggregate order, marking `sentAt` after ack. */
  async flushOutbox(): Promise<number> {
    this.#outboxDirty = true;
    if (this.#flushingOutbox !== undefined) {
      await this.#flushingOutbox;
      return 0;
    }
    const emit = this.#deps.emitRecord;
    const db = this.#deps.db();
    if (emit === undefined || db === undefined) {
      this.#outboxDirty = false;
      return 0;
    }

    let sent = 0;
    let finished = false;
    const run = async (): Promise<void> => {
      try {
        while (this.#outboxDirty) {
          this.#outboxDirty = false;
          for (;;) {
            if (this.#disposed) return;
            const currentDb = this.#deps.db();
            if (currentDb === undefined) return;
            const pending = currentDb
              .select()
              .from(sessionQuotaOutboxTable)
              .where(isNull(sessionQuotaOutboxTable.sentAt))
              .orderBy(asc(sessionQuotaOutboxTable.aggregate), asc(sessionQuotaOutboxTable.rev), asc(sessionQuotaOutboxTable.id))
              .limit(128)
              .all();
            if (pending.length === 0) break;
            for (const row of pending) {
              if (this.#disposed || this.#deps.db() === undefined) return;
              const recordType = OUTBOX_RECORD_BY_NAME[row.type];
              if (recordType === undefined) {
                if (this.#disposed || this.#deps.db() === undefined) return;
                this.#deps.transaction((tx) => {
                  tx.update(sessionQuotaOutboxTable)
                    .set({ sentAt: this.now() })
                    .where(eq(sessionQuotaOutboxTable.id, row.id))
                    .run();
                });
                continue;
              }
              const payload = JSON.parse(row.payload) as unknown;
              try {
                await emit(recordType, payload, row.id);
              } catch {
                return;
              }
              if (this.#disposed || this.#deps.db() === undefined) return;
              try {
                this.#deps.transaction((tx) => {
                  tx.update(sessionQuotaOutboxTable)
                    .set({ sentAt: this.now() })
                    .where(eq(sessionQuotaOutboxTable.id, row.id))
                    .run();
                });
              } catch {
                return;
              }
              sent += 1;
            }
          }
        }
      } finally {
        // Clear synchronously before the promise resolves so a concurrent caller cannot miss rows
        // enqueued between an empty SELECT and a chained `.finally()` microtask.
        finished = true;
        this.#flushingOutbox = undefined;
      }
    };

    const promise = run().catch(() => undefined);
    if (!finished) {
      this.#flushingOutbox = promise;
    }
    await promise;
    return sent;
  }

  /**
   * Startup reconciliation (Section 2.2 & 7.2):
   * - Seed configured scopes.
   * - Reconcile stale pre-dispatch reservations back to the queue (unless tombstoned).
   * - Reconcile interrupted in-flight `dispatching`/`running` operations from a prior host process
   *   (settle if result exists, else mark `uncertain` preserving charges — NEVER blindly re-dispatch!).
   * - Preserve `queued` and `retry_due` operations with their persisted jitter/due intact.
   * - Flush unsent outbox rows, run `drain()`, and arm the nearest wakeup timer.
   */
  async recover(opts?: {
    readonly isSessionKnownAbsent?: (op: string, session: string | null) => boolean;
  }): Promise<{ readonly requeued: number; readonly uncertain: number; readonly cancelled: number }> {
    const now = this.now();
    let requeued = 0;
    let uncertain = 0;
    let cancelled = 0;

    this.#deps.transaction((client) => {
      this.ensureConfiguredScopes(client);

      const ops = client
        .select()
        .from(sessionOperationTable)
        .where(inArray(sessionOperationTable.state, [...UNRESOLVED_STATES]))
        .all();

      for (const op of ops) {
        // 1. Honor durable cancellation tombstones before anything else.
        const stop = client.select().from(sessionStopTable).where(eq(sessionStopTable.op, op.op)).get();
        if (stop !== undefined && op.state !== "cancelled") {
          this.#markCancelledTx(client, op, stop.reason, now);
          cancelled += 1;
          continue;
        }

        if (op.state === "reserved") {
          // Pre-dispatch reservation never reached provider: safe to return to queue.
          this.#releaseChargesAndProbeTx(client, op.op, now);
          const nextRev = op.rev + 1;
          const route = JSON.parse(op.route) as RouteSnapshot;
          client
            .update(sessionOperationTable)
            .set({ state: "queued", phase: "queued", rev: nextRev })
            .where(eq(sessionOperationTable.op, op.op))
            .run();
          client
            .insert(sessionQueueTable)
            .values({
              op: op.op,
              sessionOrder: op.sessionOrder,
              eligibleAt: now,
              routeHash: route.policyHash,
            })
            .onConflictDoNothing()
            .run();
          this.enqueueOutbox(client, op.op, nextRev, SessionAdmissionChanged, {
            op: op.op,
            attempt: op.attempt,
            state: "queued",
            scopeIds: [...route.scopes],
            reason: "recovered-reservation",
            eligibleAt: now,
            fence: nextRev,
          });
          requeued += 1;
        } else if (op.state === "dispatching" || op.state === "running") {
          // Check whether a milestone result was already committed before crash.
          const targetMilestone = (op.untilMilestone as OperationMilestone | null) ?? "settled";
          const committed = client
            .select()
            .from(sessionResultTable)
            .where(and(eq(sessionResultTable.op, op.op), eq(sessionResultTable.milestone, targetMilestone)))
            .get();
          if (committed !== undefined) {
            this.#releaseChargesAndProbeTx(client, op.op, now);
            const nextRev = op.rev + 1;
            client
              .update(sessionOperationTable)
              .set({ state: "succeeded", phase: "done", due: null, rev: nextRev })
              .where(eq(sessionOperationTable.op, op.op))
              .run();
            this.enqueueOutbox(client, op.op, nextRev, SessionOperationReady, {
              op: op.op,
              milestone: targetMilestone,
              resultRef: committed.resultRef,
              digest: committed.digest,
              outcome: "ok",
            });
            continue;
          }

          // If caller/host proves absence (never sent to adapter), safe to requeue.
          if (op.state === "dispatching" && opts?.isSessionKnownAbsent?.(op.op, op.session) === true) {
            this.#releaseChargesAndProbeTx(client, op.op, now);
            const nextRev = op.rev + 1;
            const route = JSON.parse(op.route) as RouteSnapshot;
            client
              .update(sessionOperationTable)
              .set({ state: "queued", phase: "queued", rev: nextRev })
              .where(eq(sessionOperationTable.op, op.op))
              .run();
            client
              .insert(sessionQueueTable)
              .values({
                op: op.op,
                sessionOrder: op.sessionOrder,
                eligibleAt: now,
                routeHash: route.policyHash,
              })
              .onConflictDoNothing()
              .run();
            requeued += 1;
            continue;
          }

          // If a caller-driven non-retryable operation was `running` or `dispatching` in a dead prior
          // host process, its journal record (`SessionInputSending` / `openingSeq`) already governs
          // idempotency (`InputPossiblySent` / `unknown`); release its dead charge cleanly.
          const opPolicy = parseJson<StoredOperationPolicy>(op.policy);
          if (
            (op.state === "running" || op.state === "dispatching") &&
            opPolicy?.driverMode === "caller" &&
            opPolicy?.autoRetry !== true
          ) {
            this.#releaseChargesAndProbeTx(client, op.op, now);
            const nextRev = op.rev + 1;
            const reason = "host restarted while caller-driven turn was running";
            client
              .update(sessionOperationTable)
              .set({ state: "failed", phase: "done", due: null, reason, rev: nextRev })
              .where(eq(sessionOperationTable.op, op.op))
              .run();
            if (op.attempt > 0) {
              client
                .update(sessionAttemptTable)
                .set({ state: "failed", delivery: "unknown", ended: now })
                .where(and(eq(sessionAttemptTable.op, op.op), eq(sessionAttemptTable.n, op.attempt)))
                .run();
            }
            continue;
          }

          // Otherwise delivery outcome is ambiguous across restart: mark `uncertain` and KEEP charge!
          const nextRev = op.rev + 1;
          const route = JSON.parse(op.route) as RouteSnapshot;
          const reason = "host restarted while delivery outcome was unconfirmed";
          client
            .update(sessionOperationTable)
            .set({ state: "uncertain", phase: "reconcile", reason, rev: nextRev })
            .where(eq(sessionOperationTable.op, op.op))
            .run();
          if (op.attempt > 0) {
            client
              .update(sessionAttemptTable)
              .set({ state: "uncertain", delivery: "unknown", ended: now })
              .where(and(eq(sessionAttemptTable.op, op.op), eq(sessionAttemptTable.n, op.attempt)))
              .run();
          }
          // Release any half-open probe pointer so healthy siblings are not permanently deadlocked,
          // while retaining the capacity charge in `session_charge` until reconciled or resolved.
          this.#releaseProbeOnlyTx(client, op.op, now);
          this.enqueueOutbox(client, op.op, nextRev, SessionOperationUncertain, {
            op: op.op,
            attempt: op.attempt,
            reason,
            ...(op.session === null ? {} : { session: op.session }),
          });
          this.enqueueOutbox(client, op.op, nextRev, SessionAdmissionChanged, {
            op: op.op,
            attempt: op.attempt,
            state: "uncertain",
            scopeIds: [...route.scopes],
            reason,
            fence: nextRev,
          });
          const errRef = this.storePayload(client, "error", {
            code: "UNKNOWN_DELIVERY",
            message: reason,
            retryable: false,
            effectPossible: true,
          }, now);
          this.enqueueOutbox(client, op.op, nextRev, SessionOperationReady, {
            op: op.op,
            milestone: targetMilestone,
            resultRef: errRef.ref,
            digest: errRef.digest,
            outcome: "uncertain",
          });
          uncertain += 1;
        } else if (op.state === "cancelling") {
          this.#markCancelledTx(client, op, op.reason ?? "cancelled before restart", now);
          cancelled += 1;
        } else if (op.state === "prepared") {
          // Promote prepared operation into queue if not already queued.
          const route = JSON.parse(op.route) as RouteSnapshot;
          const nextRev = op.rev + 1;
          client
            .update(sessionOperationTable)
            .set({ state: "queued", phase: "queued", rev: nextRev })
            .where(eq(sessionOperationTable.op, op.op))
            .run();
          client
            .insert(sessionQueueTable)
            .values({
              op: op.op,
              sessionOrder: op.sessionOrder,
              eligibleAt: now,
              routeHash: route.policyHash,
            })
            .onConflictDoNothing()
            .run();
          requeued += 1;
        }
      }
    });

    await this.flushOutbox();
    this.drain();
    if (requeued > 0 || uncertain > 0 || cancelled > 0) {
      this.#notifyListeners({ reset: true });
    }
    return { requeued, uncertain, cancelled };
  }

  /**
   * Persist immutable intent and enqueue a durable operation (idempotent by `(actor, clientKey)` or `op`).
   *
   * - Same `(actor, clientKey)` + same `digest`: returns existing operation without duplicate queue row.
   * - Same `(actor, clientKey)` + different `digest`: throws `CallError(IDEMPOTENCY)`.
   * - Pre-existing cancellation tombstone in `session_stop`: records cancelled immediately (never launches!).
   */
  enqueue(input: EnqueueOperationInput): {
    readonly op: string;
    readonly state: OperationState;
    readonly rev: number;
    readonly ticket?: number;
    readonly existing: boolean;
    readonly readyMilestone?: { readonly milestone: OperationMilestone; readonly resultRef: string; readonly digest: string };
  } {
    const now = this.now();
    const out = this.#deps.transaction((client) => {
      this.ensureConfiguredScopes(client);

      // 1. Check idempotency by `(actor, clientKey)` or explicit `op`.
      const byKey = client
        .select()
        .from(sessionOperationTable)
        .where(and(eq(sessionOperationTable.actor, input.actor), eq(sessionOperationTable.clientKey, input.clientKey)))
        .get();
      const byOp =
        byKey === undefined && input.op !== undefined
          ? client.select().from(sessionOperationTable).where(eq(sessionOperationTable.op, input.op)).get()
          : undefined;
      const existing = byKey ?? byOp;
      if (existing !== undefined) {
        if (existing.digest !== input.digest) {
          throw new CallError({
            code: "IDEMPOTENCY",
            retryable: false,
            message: `operation "${existing.op}" already exists with a different payload digest`,
          });
        }
        const milestone = input.untilMilestone ?? (existing.untilMilestone as OperationMilestone | null) ?? undefined;
        const resultRow =
          milestone === undefined
            ? undefined
            : client
                .select()
                .from(sessionResultTable)
                .where(and(eq(sessionResultTable.op, existing.op), eq(sessionResultTable.milestone, milestone)))
                .get();
        const queueRow = client
          .select({ ticket: sessionQueueTable.ticket })
          .from(sessionQueueTable)
          .where(eq(sessionQueueTable.op, existing.op))
          .get();
        return {
          op: existing.op,
          state: existing.state as OperationState,
          rev: existing.rev,
          ...(queueRow === undefined ? {} : { ticket: queueRow.ticket }),
          existing: true,
          ...(resultRow === undefined
            ? {}
            : {
                readyMilestone: {
                  milestone: resultRow.milestone as OperationMilestone,
                  resultRef: resultRow.resultRef,
                  digest: resultRow.digest,
                },
              }),
        };
      }

      const opId = input.op ?? `op-${randomUUID()}`;
      const storedInput = this.storePayload(client, "input", input.inputPayload, now);

      // Compute monotonic per-session order on insertion (retained across retries!).
      const sessionOrder =
        input.session === undefined
          ? 1
          : (client
              .select({ m: sql<number>`coalesce(max(session_order), 0)` })
              .from(sessionOperationTable)
              .where(eq(sessionOperationTable.session, input.session))
              .get()?.m ?? 0) + 1;

      // Check cancel-before-prepare tombstone!
      const tombstone = client.select().from(sessionStopTable).where(eq(sessionStopTable.op, opId)).get();
      if (tombstone !== undefined) {
        client
          .insert(sessionOperationTable)
          .values({
            op: opId,
            actor: input.actor,
            clientKey: input.clientKey,
            digest: input.digest,
            action: input.action,
            inputRef: storedInput.ref,
            grantRef: input.grantRef,
            originKind: input.originKind,
            originLabel: input.originLabel ?? null,
            untilMilestone: input.untilMilestone ?? null,
            run: input.run ?? null,
            step: input.step ?? null,
            session: input.session ?? null,
            route: JSON.stringify(input.route),
            state: "cancelled",
            phase: "done",
            created: now,
            deadline: input.deadline ?? null,
            due: null,
            attempt: 0,
            validation: 0,
            policy: JSON.stringify(input.policy),
            sessionOrder,
            cancelAt: tombstone.at,
            reason: tombstone.reason,
            rev: 1,
          })
          .run();
        this.enqueueOutbox(client, opId, 1, SessionOperationCancelled, {
          op: opId,
          attempt: 0,
          reason: tombstone.reason,
          ...(input.session === undefined ? {} : { session: input.session }),
        });
        if (input.untilMilestone !== undefined) {
          const errRef = this.storePayload(client, "error", {
            code: "CANCELLED",
            message: tombstone.reason,
            retryable: false,
            effectPossible: false,
          }, now);
          this.enqueueOutbox(client, opId, 1, SessionOperationReady, {
            op: opId,
            milestone: input.untilMilestone,
            resultRef: errRef.ref,
            digest: errRef.digest,
            outcome: "cancelled",
          });
        }
        return { op: opId, state: "cancelled" as OperationState, rev: 1, existing: false };
      }

      client
        .insert(sessionOperationTable)
        .values({
          op: opId,
          actor: input.actor,
          clientKey: input.clientKey,
          digest: input.digest,
          action: input.action,
          inputRef: storedInput.ref,
          grantRef: input.grantRef,
          originKind: input.originKind,
          originLabel: input.originLabel ?? null,
          untilMilestone: input.untilMilestone ?? null,
          run: input.run ?? null,
          step: input.step ?? null,
          session: input.session ?? null,
          route: JSON.stringify(input.route),
          state: "queued",
          phase: "queued",
          created: now,
          deadline: input.deadline ?? null,
          due: now,
          attempt: 0,
          validation: 0,
          policy: JSON.stringify(input.policy),
          sessionOrder,
          cancelAt: null,
          reason: null,
          rev: 1,
        })
        .run();

      const ticketRow = client
        .insert(sessionQueueTable)
        .values({
          op: opId,
          sessionOrder,
          eligibleAt: now,
          routeHash: input.route.policyHash,
        })
        .returning({ ticket: sessionQueueTable.ticket })
        .get();

      if (this.#shouldEmitAdmissionEvents(input.policy, input.route)) {
        this.enqueueOutbox(client, opId, 1, SessionOperationQueued, {
          op: opId,
          ...(input.session === undefined ? {} : { session: input.session }),
          action: input.action,
          routeLabel: input.route.routeLabel,
          ticket: ticketRow.ticket,
        });
        this.enqueueOutbox(client, opId, 1, SessionAdmissionChanged, {
          op: opId,
          attempt: 0,
          state: "queued",
          scopeIds: [...input.route.scopes],
          eligibleAt: now,
          fence: 1,
        });
      }

      return { op: opId, state: "queued" as OperationState, rev: 1, ticket: ticketRow.ticket, existing: false };
    });

    if (out.state === "queued") {
      this.drain();
    }
    void this.flushOutbox();
    this.#notifyListeners({ scopes: [...input.route.scopes], ops: [out.op] });
    return out;
  }

  /**
   * Fail-fast interactive admission (`tryAdmit`):
   * - Respects older eligible queued tickets on overlapping scopes.
   * - Atomically reserves all required scopes if open and within cap.
   * - Returns `{ ok: false, code: "LIMIT", retryable, retryAfterMs? }` on cooldown/hold or
   *   `{ ok: false, code: "BUSY", retryable: true }` on capacity saturation (never queues on refusal!).
   */
  tryAdmit(args: {
    readonly actor: string;
    readonly action: string;
    readonly route: RouteSnapshot;
    readonly session?: SessionRef;
    readonly originKind?: OriginKind;
    readonly signal?: AbortSignal;
  }): TryAdmitResult {
    if (args.signal?.aborted) {
      throw makeAbortError(args.signal.reason, "tryAdmit");
    }
    const now = this.now();
    const result = this.#deps.transaction((client): TryAdmitResult => {
      this.ensureConfiguredScopes(client);
      this.#reclaimExpiredReservationsTx(client, now);

      // Respect per-session head ordering: if this session already has an unresolved op, it is BUSY.
      if (args.session !== undefined) {
        const existingForSession = client
          .select({ op: sessionOperationTable.op })
          .from(sessionOperationTable)
          .where(
            and(
              eq(sessionOperationTable.session, args.session),
              inArray(sessionOperationTable.state, [...UNRESOLVED_STATES]),
            ),
          )
          .get();
        if (existingForSession !== undefined) {
          return {
            ok: false,
            code: "BUSY",
            retryable: true,
            reason: "session already has an active or pending operation",
          };
        }
      }

      // Check gates & smoothing scopes first so cooldowns report `LIMIT` with exact `retryAfterMs`.
      const requiredScopes = this.#allGatingScopesFor(client, args.route);
      let maxCoolingUntil: number | undefined;
      let coolingScope: string | undefined;
      let heldScope: string | undefined;
      let halfOpenBusyScope: string | undefined;

      for (const scopeId of requiredScopes) {
        const row = client
          .select()
          .from(sessionQuotaScopeTable)
          .where(eq(sessionQuotaScopeTable.scope, scopeId))
          .get();
        if (row === undefined) continue;
        if (row.gate === "held") {
          heldScope = scopeId;
        } else if (row.gate === "gated") {
          if (row.untilMs !== null && now < row.untilMs) {
            if (maxCoolingUntil === undefined || row.untilMs > maxCoolingUntil) {
              maxCoolingUntil = row.untilMs;
              coolingScope = scopeId;
            }
          }
        } else if (row.gate === "half-open" && row.probeOp !== null) {
          halfOpenBusyScope = scopeId;
        }
      }

      if (heldScope !== undefined) {
        return {
          ok: false,
          code: "LIMIT",
          retryable: false,
          reason: `scope "${heldScope}" is under operator hold`,
          scope: heldScope,
        };
      }
      if (maxCoolingUntil !== undefined) {
        return {
          ok: false,
          code: "LIMIT",
          retryable: true,
          retryAfterMs: Math.max(0, maxCoolingUntil - now),
          reason: `scope "${coolingScope}" is cooling down`,
          scope: coolingScope,
        };
      }
      if (halfOpenBusyScope !== undefined) {
        return {
          ok: false,
          code: "LIMIT",
          retryable: true,
          reason: `scope "${halfOpenBusyScope}" has a half-open probe in flight`,
          scope: halfOpenBusyScope,
        };
      }

      // Immediate callers participate AFTER older eligible tickets sharing any scope.
      const eligibleTickets = client
        .select({ op: sessionQueueTable.op })
        .from(sessionQueueTable)
        .where(lte(sessionQueueTable.eligibleAt, now))
        .orderBy(asc(sessionQueueTable.eligibleAt), asc(sessionQueueTable.ticket))
        .all();
      const myScopeSet = new Set(args.route.scopes);
      for (const t of eligibleTickets) {
        const qOp = client.select().from(sessionOperationTable).where(eq(sessionOperationTable.op, t.op)).get();
        if (qOp === undefined || qOp.state !== "queued") continue;
        if (qOp.run !== null && this.#deps.isRunHeld?.(qOp.run) === true) continue;
        const qRoute = JSON.parse(qOp.route) as RouteSnapshot;
        if (qRoute.scopes.some((s) => myScopeSet.has(s))) {
          return {
            ok: false,
            code: "BUSY",
            retryable: true,
            reason: "older queued operations are waiting on the same subscription scope",
          };
        }
      }

      // Check capacity across ALL scopes atomically.
      const activeCounts = this.#activeCountsByScopeTx(client, now);
      for (const scopeId of args.route.scopes) {
        const cap = this.#deps.policy.scopeOf(scopeId)?.cap;
        if (cap !== undefined && (activeCounts.get(scopeId) ?? 0) >= cap) {
          return {
            ok: false,
            code: "BUSY",
            retryable: true,
            reason: `scope "${scopeId}" reached concurrency cap (${String(cap)})`,
            scope: scopeId,
          };
        }
      }

      // Reserve atomically!
      const opId = `imm-${randomUUID()}`;
      const storedInput = this.storePayload(client, "input", { immediate: true }, now);
      const expires = now + RESERVATION_TTL_MS;
      const fence = 2;

      client
        .insert(sessionOperationTable)
        .values({
          op: opId,
          actor: args.actor,
          clientKey: opId,
          digest: sha256Hex([opId, args.action]),
          action: args.action,
          inputRef: storedInput.ref,
          grantRef: args.actor,
          originKind: args.originKind ?? "owner",
          originLabel: null,
          untilMilestone: null,
          run: null,
          step: null,
          session: args.session ?? null,
          route: JSON.stringify(args.route),
          state: "reserved",
          phase: "reserved",
          created: now,
          deadline: null,
          due: null,
          attempt: 1,
          validation: 0,
          policy: JSON.stringify({ driverMode: "caller", autoRetry: false } satisfies StoredOperationPolicy),
          sessionOrder: 1,
          cancelAt: null,
          reason: null,
          rev: fence,
        })
        .run();

      client
        .insert(sessionAttemptTable)
        .values({
          op: opId,
          n: 1,
          fence,
          state: "reserved",
          route: JSON.stringify(args.route),
          adapterId: null,
          sentAt: null,
          receiptRef: null,
          failure: null,
          delivery: null,
          ended: null,
        })
        .run();

      for (const scopeId of args.route.scopes) {
        client
          .insert(sessionChargeTable)
          .values({
            op: opId,
            n: 1,
            scope: scopeId,
            fence,
            expires,
          })
          .run();
      }

      // Claim half-open probe on any elapsed/half-open gating scopes atomically.
      for (const scopeId of requiredScopes) {
        this.#claimProbeIfNeededTx(client, scopeId, opId, now);
      }

      return {
        ok: true,
        lease: {
          op: opId,
          attempt: 1,
          fence,
          route: args.route,
          scopes: [...args.route.scopes],
          expires,
        },
      };
    });

    if (result.ok) {
      this.#scheduleNearestWake();
      void this.flushOutbox();
      this.#notifyListeners({ scopes: [...args.route.scopes], ops: [result.lease.op] });
    }
    return result;
  }

  /**
   * Blocking abort-safe admission (`admit`):
   * Registers `signal` BEFORE enqueue, checks already-aborted and rechecks after listener
   * registration, enqueues a durable ticket, waits for atomic multi-scope reservation, and
   * writes a durable cancellation tombstone if aborted before dispatch!
   */
  async admit(args: {
    readonly op?: string;
    readonly actor: string;
    readonly clientKey?: string;
    readonly digest?: string;
    readonly action: string;
    readonly inputPayload?: unknown;
    readonly grantRef?: string;
    readonly originKind?: OriginKind;
    readonly originLabel?: string;
    readonly run?: string;
    readonly step?: string;
    readonly session?: SessionRef;
    readonly route: RouteSnapshot;
    readonly deadline?: number;
    readonly policy?: StoredOperationPolicy;
    readonly signal?: AbortSignal;
  }): Promise<ReservedLease> {
    const opId = args.op ?? `adm-${randomUUID()}`;
    if (args.signal?.aborted) {
      throw makeAbortError(args.signal.reason, opId);
    }

    const deferred = Promise.withResolvers<ReservedLease>();
    const waiters = this.#reservationWaiters.get(opId) ?? new Set();
    const entry = { resolve: deferred.resolve, reject: deferred.reject };
    waiters.add(entry);
    this.#reservationWaiters.set(opId, waiters);

    let aborted = false;
    const onAbort = (): void => {
      if (aborted) return;
      aborted = true;
      this.cancel(opId, args.actor, "caller aborted while waiting for admission", args.grantRef ?? args.actor);
      waiters.delete(entry);
      if (waiters.size === 0) this.#reservationWaiters.delete(opId);
      deferred.reject(makeAbortError(args.signal?.reason, opId));
    };

    args.signal?.addEventListener("abort", onAbort, { once: true });
    // Recheck immediately after listener registration to close the abort-before-subscribe race.
    if (args.signal?.aborted) {
      onAbort();
      return await deferred.promise;
    }

    try {
      const enqueued = this.enqueue({
        op: opId,
        actor: args.actor,
        clientKey: args.clientKey ?? opId,
        digest: args.digest ?? sha256Hex([opId, args.action, args.session ?? null]),
        action: args.action,
        inputPayload: args.inputPayload ?? { action: args.action },
        grantRef: args.grantRef ?? args.actor,
        originKind: args.originKind ?? "owner",
        ...(args.originLabel === undefined ? {} : { originLabel: args.originLabel }),
        ...(args.run === undefined ? {} : { run: args.run }),
        ...(args.step === undefined ? {} : { step: args.step }),
        ...(args.session === undefined ? {} : { session: args.session }),
        route: args.route,
        ...(args.deadline === undefined ? {} : { deadline: args.deadline }),
        policy: args.policy ?? { driverMode: "caller", autoRetry: false },
      });

      // Re-read state immediately after enqueue + drain in case reservation happened synchronously!
      const immediateLease = this.getReservedLease(enqueued.op);
      if (immediateLease !== undefined) {
        if (args.signal?.aborted) {
          this.cancel(enqueued.op, args.actor, "caller aborted before dispatch", args.grantRef ?? args.actor);
          throw makeAbortError(args.signal.reason, enqueued.op);
        }
        return immediateLease;
      }

      if (enqueued.state === "cancelled" || enqueued.state === "expired" || enqueued.state === "failed") {
        throw makeAbortError(`operation "${enqueued.op}" ended in state "${enqueued.state}"`, enqueued.op);
      }

      return await deferred.promise;
    } finally {
      args.signal?.removeEventListener("abort", onAbort);
      waiters.delete(entry);
      if (waiters.size === 0) this.#reservationWaiters.delete(opId);
    }
  }

  /** Return the current active reserved lease for `op`, if `op` is currently in `reserved` state. */
  getReservedLease(op: string): ReservedLease | undefined {
    const db = this.#deps.db();
    if (db === undefined) return undefined;
    const row = db.select().from(sessionOperationTable).where(eq(sessionOperationTable.op, op)).get();
    if (row === undefined || row.state !== "reserved" || row.attempt < 1) return undefined;
    const attempt = db
      .select()
      .from(sessionAttemptTable)
      .where(and(eq(sessionAttemptTable.op, op), eq(sessionAttemptTable.n, row.attempt)))
      .get();
    if (attempt === undefined) return undefined;
    const route = JSON.parse(row.route) as RouteSnapshot;
    const charge = db
      .select({ expires: sessionChargeTable.expires })
      .from(sessionChargeTable)
      .where(and(eq(sessionChargeTable.op, op), eq(sessionChargeTable.n, row.attempt)))
      .get();
    return {
      op,
      attempt: row.attempt,
      fence: attempt.fence,
      route,
      scopes: [...route.scopes],
      expires: charge?.expires ?? this.now() + RESERVATION_TTL_MS,
    };
  }

  /**
   * Single host scheduler drain (Section 2.2 step 2):
   * 1. Reclaim expired pre-dispatch reservations (`reserved` -> `queued`).
   * 2. Promote due retry plans (`retry_due` -> fresh FIFO ticket in `session_queue`).
   * 3. Scan `session_queue` ascending by `(eligible_at, ticket)` and atomically reserve ALL scopes
   *    for every compatible operation whose session head, run hold, route hash, gates, and caps allow.
   * 4. Arm ONLY the nearest upcoming deadline via `ServiceContext.schedule`.
   */
  drain(): readonly ReservedLease[] {
    if (this.#disposed || this.#deps.db() === undefined) return [];
    const now = this.now();
    const newlyReserved: ReservedLease[] = [];
    const backgroundReady: ReservedLease[] = [];
    const changedScopes = new Set<string>();
    const changedOps = new Set<string>();

    this.#deps.transaction((client) => {
      this.ensureConfiguredScopes(client);

      // (a) Reclaim expired pre-dispatch reservations.
      const reclaimed = this.#reclaimExpiredReservationsTx(client, now);
      for (const opId of reclaimed.ops) changedOps.add(opId);
      for (const scopeId of reclaimed.scopes) changedScopes.add(scopeId);

      // (b) Promote `retry_due` operations whose due time has arrived.
      const dueRetries = client
        .select()
        .from(sessionOperationTable)
        .where(and(eq(sessionOperationTable.state, "retry_due"), lte(sessionOperationTable.due, now)))
        .orderBy(asc(sessionOperationTable.due), asc(sessionOperationTable.op))
        .all();

      for (const op of dueRetries) {
        const retryRoute = JSON.parse(op.route) as RouteSnapshot;
        changedOps.add(op.op);
        for (const s of retryRoute.scopes) changedScopes.add(s);
        const stop = client.select().from(sessionStopTable).where(eq(sessionStopTable.op, op.op)).get();
        if (stop !== undefined) {
          this.#markCancelledTx(client, op, stop.reason, now);
          continue;
        }
        if (op.deadline !== null && now > op.deadline) {
          this.#markExpiredTx(client, op, now);
          continue;
        }
        const plan = client
          .select()
          .from(sessionRetryPlanTable)
          .where(and(eq(sessionRetryPlanTable.op, op.op), eq(sessionRetryPlanTable.state, "scheduled")))
          .get();
        const route = retryRoute;
        const nextRev = op.rev + 1;
        const eligibleAt = Math.max(now, plan?.localDue ?? op.due ?? now);
        if (plan !== undefined) {
          client
            .update(sessionRetryPlanTable)
            .set({ state: "eligible" })
            .where(and(eq(sessionRetryPlanTable.op, op.op), eq(sessionRetryPlanTable.failedAttempt, plan.failedAttempt)))
            .run();
          this.enqueueOutbox(client, op.op, nextRev, SessionRetryChanged, {
            op: op.op,
            attempt: op.attempt,
            class: plan.class as RetryClass,
            state: "eligible" as RetryState,
            ordinal: plan.ordinal,
            nextDue: eligibleAt,
            originKind: op.originKind as OriginKind,
          });
        }
        client
          .update(sessionOperationTable)
          .set({ state: "queued", phase: "queued", rev: nextRev })
          .where(eq(sessionOperationTable.op, op.op))
          .run();
        // Retries take a FRESH ticket at eligibility ordered by due time then original id!
        client
          .insert(sessionQueueTable)
          .values({
            op: op.op,
            sessionOrder: op.sessionOrder,
            eligibleAt,
            routeHash: route.policyHash,
          })
          .onConflictDoUpdate({
            target: sessionQueueTable.op,
            set: { eligibleAt, routeHash: route.policyHash },
          })
          .run();
      }

      // (c) Transition elapsed `gated` scopes to `half-open` so FIFO candidates can claim them (ZERO journal writes).
      const elapsedScopes = client
        .select()
        .from(sessionQuotaScopeTable)
        .where(and(eq(sessionQuotaScopeTable.gate, "gated"), lte(sessionQuotaScopeTable.untilMs, now)))
        .all();
      for (const scopeRow of elapsedScopes) {
        const nextRev = scopeRow.rev + 1;
        this.#globalRev = Math.max(this.#globalRev, nextRev);
        client
          .update(sessionQuotaScopeTable)
          .set({ gate: "half-open", probeOp: null, rev: nextRev })
          .where(eq(sessionQuotaScopeTable.scope, scopeRow.scope))
          .run();
        changedScopes.add(scopeRow.scope);
      }

      // (d) Scan eligible FIFO tickets ascending across the host.
      const { counts: activeCounts, holders: activeSessionsByScope } = this.#activeScopeStateTx(client, now);
      const tickets = client
        .select()
        .from(sessionQueueTable)
        .where(lte(sessionQueueTable.eligibleAt, now))
        .orderBy(asc(sessionQueueTable.eligibleAt), asc(sessionQueueTable.ticket))
        .all();

      // Track lowest non-running blocking `session_order` per session so later turns never leapfrog
      // queued ops, sleeping retries (`retry_due`), or `uncertain` ops.
      const sessionHeadOrder = this.#sessionHeadOrderTx(client);

      for (const ticket of tickets) {
        const op = client.select().from(sessionOperationTable).where(eq(sessionOperationTable.op, ticket.op)).get();
        if (op === undefined || op.state !== "queued") {
          client.delete(sessionQueueTable).where(eq(sessionQueueTable.ticket, ticket.ticket)).run();
          continue;
        }

        // Honor tombstones and deadlines.
        const stop = client.select().from(sessionStopTable).where(eq(sessionStopTable.op, op.op)).get();
        if (stop !== undefined) {
          const r = JSON.parse(op.route) as RouteSnapshot;
          changedOps.add(op.op);
          for (const s of r.scopes) changedScopes.add(s);
          this.#markCancelledTx(client, op, stop.reason, now);
          continue;
        }
        if (op.deadline !== null && now > op.deadline) {
          const r = JSON.parse(op.route) as RouteSnapshot;
          changedOps.add(op.op);
          for (const s of r.scopes) changedScopes.add(s);
          this.#markExpiredTx(client, op, now);
          continue;
        }

        // Skip operations belonging to a held workflow run.
        if (op.run !== null && this.#deps.isRunHeld?.(op.run) === true) continue;

        // Enforce per-session FIFO head ordering: later turns cannot leapfrog active turns or sleeping retries.
        if (op.session !== null) {
          const headOrder = sessionHeadOrder.get(op.session);
          if (headOrder !== undefined && op.sessionOrder > headOrder) continue;
        }

        const route = JSON.parse(op.route) as RouteSnapshot;
        // Fence queued jobs whose route or account epoch changed until revalidated.
        const routeValid = this.#deps.policy.matchesSnapshot(route);
        if (!routeValid.ok) continue;

        // Check ALL required gating scopes (capacity scopes + matching smoothing scopes) atomically.
        const gatingScopes = this.#allGatingScopesFor(client, route);
        let blocked = false;
        const probeScopes: string[] = [];

        for (const scopeId of gatingScopes) {
          const scopeRow = client
            .select()
            .from(sessionQuotaScopeTable)
            .where(eq(sessionQuotaScopeTable.scope, scopeId))
            .get();
          if (scopeRow !== undefined) {
            if (scopeRow.gate === "held") {
              blocked = true;
              break;
            }
            if (scopeRow.gate === "gated") {
              if (scopeRow.untilMs !== null && now < scopeRow.untilMs) {
                blocked = true;
                break;
              }
              probeScopes.push(scopeId);
            } else if (scopeRow.gate === "half-open") {
              if (scopeRow.probeOp !== null && scopeRow.probeOp !== op.op) {
                blocked = true;
                break;
              }
              probeScopes.push(scopeId);
            }
          }
        }
        if (blocked) continue;

        // Check capacity across EVERY scope in `route.scopes` (NO partial parent acquisition!).
        // A session that already holds an active slot on a scope does not double-charge that scope.
        let hasRoom = true;
        for (const scopeId of route.scopes) {
          const cap = this.#deps.policy.scopeOf(scopeId)?.cap;
          if (cap === undefined) continue;
          const alreadyHeldBySession =
            op.session !== null && (activeSessionsByScope.get(scopeId)?.has(op.session) ?? false);
          if (!alreadyHeldBySession && (activeCounts.get(scopeId) ?? 0) >= cap) {
            hasRoom = false;
            break;
          }
        }
        if (!hasRoom) continue;

        // Atomically reserve ALL scopes and claim any half-open probes together!
        const nextAttempt = op.attempt + 1;
        const nextRev = op.rev + 1;
        const fence = nextRev;
        const expires = now + RESERVATION_TTL_MS;

        client.delete(sessionQueueTable).where(eq(sessionQueueTable.ticket, ticket.ticket)).run();
        client
          .update(sessionOperationTable)
          .set({
            state: "reserved",
            phase: "reserved",
            attempt: nextAttempt,
            due: null,
            rev: nextRev,
          })
          .where(eq(sessionOperationTable.op, op.op))
          .run();

        client
          .insert(sessionAttemptTable)
          .values({
            op: op.op,
            n: nextAttempt,
            fence,
            state: "reserved",
            route: op.route,
            adapterId: null,
            sentAt: null,
            receiptRef: null,
            failure: null,
            delivery: null,
            ended: null,
          })
          .run();

        for (const scopeId of route.scopes) {
          client
            .insert(sessionChargeTable)
            .values({
              op: op.op,
              n: nextAttempt,
              scope: scopeId,
              fence,
              expires,
            })
            .run();
          let sessionSet = activeSessionsByScope.get(scopeId);
          if (sessionSet === undefined) {
            sessionSet = new Set();
            activeSessionsByScope.set(scopeId, sessionSet);
          }
          const chargeIdentity = op.session ?? op.op;
          if (!sessionSet.has(chargeIdentity)) {
            sessionSet.add(chargeIdentity);
            activeCounts.set(scopeId, (activeCounts.get(scopeId) ?? 0) + 1);
          }
        }

        // Update session head so another queued op on the same session cannot also reserve in this drain!
        if (op.session !== null) {
          sessionHeadOrder.set(op.session, Math.min(sessionHeadOrder.get(op.session) ?? op.sessionOrder, op.sessionOrder));
        }

        for (const scopeId of probeScopes) {
          this.#claimProbeIfNeededTx(client, scopeId, op.op, now);
        }

        // If a retry plan was eligible, mark it admitted and emit SessionRetryChanged.
        const eligiblePlan = client
          .select()
          .from(sessionRetryPlanTable)
          .where(and(eq(sessionRetryPlanTable.op, op.op), eq(sessionRetryPlanTable.state, "eligible")))
          .get();
        if (eligiblePlan !== undefined) {
          client
            .update(sessionRetryPlanTable)
            .set({ state: "admitted", nextAttempt })
            .where(
              and(
                eq(sessionRetryPlanTable.op, op.op),
                eq(sessionRetryPlanTable.failedAttempt, eligiblePlan.failedAttempt),
              ),
            )
            .run();
          this.enqueueOutbox(client, op.op, nextRev, SessionRetryChanged, {
            op: op.op,
            attempt: nextAttempt,
            class: eligiblePlan.class as RetryClass,
            state: "admitted" as RetryState,
            ordinal: eligiblePlan.ordinal,
            originKind: op.originKind as OriginKind,
          });
        }

        const policy = parseJson<StoredOperationPolicy>(op.policy);
        if (this.#shouldEmitAdmissionEvents(policy, route) || eligiblePlan !== undefined) {
          this.enqueueOutbox(client, op.op, nextRev, SessionAdmissionChanged, {
            op: op.op,
            attempt: nextAttempt,
            state: "reserved",
            scopeIds: [...route.scopes],
            fence,
          });
        }

        for (const scopeId of route.scopes) {
          this.#emitPoolChangedTx(client, scopeId, now, activeCounts.get(scopeId) ?? 0);
        }

        const lease: ReservedLease = {
          op: op.op,
          attempt: nextAttempt,
          fence,
          route,
          scopes: [...route.scopes],
          expires,
        };
        newlyReserved.push(lease);
        changedOps.add(lease.op);
        for (const s of lease.scopes) changedScopes.add(s);

        if (policy?.driverMode === "background" || eligiblePlan !== undefined) {
          this.enqueueOutbox(client, op.op, nextRev, SessionDispatchDue, {
            op: op.op,
            generation: fence,
            due: now,
          });
          backgroundReady.push(lease);
        }
      }
    });

    // Wake in-process callers awaiting reservation.
    for (const lease of newlyReserved) {
      const waiters = this.#reservationWaiters.get(lease.op);
      if (waiters !== undefined) {
        this.#reservationWaiters.delete(lease.op);
        for (const waiter of waiters) waiter.resolve(lease);
      }
    }

    if (backgroundReady.length > 0) {
      this.#deps.onDispatchReady?.(backgroundReady);
    }

    this.#scheduleNearestWake();
    if (newlyReserved.length > 0) {
      void this.flushOutbox();
    }
    if (changedScopes.size > 0 || changedOps.size > 0 || newlyReserved.length > 0) {
      this.#notifyListeners({ scopes: [...changedScopes], ops: [...changedOps] });
    }
    return newlyReserved;
  }

  /**
   * Pre-dispatch CAS (Section 2.2 step 3):
   * Atomically verifies fence, cancellation tombstone, signal, deadline, route validity,
   * current cooldowns, and caller authorization BEFORE persisting `dispatching`.
   */
  beginDispatch(
    lease: ReservedLease,
    opts?: {
      readonly signal?: AbortSignal;
      readonly checkAuthority?: () => void;
    },
  ):
    | { readonly status: "dispatched"; readonly fence: number }
    | { readonly status: "requeued"; readonly reason: string }
    | { readonly status: "cancelled"; readonly reason: string }
    | { readonly status: "expired"; readonly reason: string } {
    const now = this.now();
    const outcome = this.#deps.transaction((client) => {
      const op = client.select().from(sessionOperationTable).where(eq(sessionOperationTable.op, lease.op)).get();
      if (op === undefined) {
        return { status: "cancelled" as const, reason: "operation missing" };
      }

      // 1. Check durable tombstone and caller AbortSignal BEFORE committing dispatch!
      const stop = client.select().from(sessionStopTable).where(eq(sessionStopTable.op, lease.op)).get();
      if (stop !== undefined || op.state === "cancelled") {
        if (op.state !== "cancelled") {
          this.#markCancelledTx(client, op, stop?.reason ?? "cancelled before dispatch", now);
        }
        return { status: "cancelled" as const, reason: stop?.reason ?? op.reason ?? "cancelled" };
      }
      if (opts?.signal?.aborted) {
        const reason = makeAbortError(opts.signal.reason, lease.op).message;
        client
          .insert(sessionStopTable)
          .values({ op: lease.op, actor: op.actor, reason, at: now, grantRef: op.grantRef })
          .onConflictDoNothing()
          .run();
        this.#markCancelledTx(client, op, reason, now);
        return { status: "cancelled" as const, reason };
      }

      // 2. CAS reservation state + attempt + fence + expiry.
      const attempt = client
        .select()
        .from(sessionAttemptTable)
        .where(and(eq(sessionAttemptTable.op, lease.op), eq(sessionAttemptTable.n, lease.attempt)))
        .get();
      if (op.state !== "reserved" || op.attempt !== lease.attempt || attempt === undefined || attempt.fence !== lease.fence) {
        return { status: "requeued" as const, reason: "reservation fence superseded" };
      }
      const charge = client
        .select()
        .from(sessionChargeTable)
        .where(and(eq(sessionChargeTable.op, lease.op), eq(sessionChargeTable.n, lease.attempt)))
        .get();
      if (charge === undefined || (charge.expires !== null && charge.expires <= now)) {
        this.#returnReservedToQueueTx(client, op, lease.route, now, "reservation-expired");
        return { status: "requeued" as const, reason: "pre-dispatch reservation expired" };
      }

      // 3. Check deadline.
      if (op.deadline !== null && now > op.deadline) {
        this.#markExpiredTx(client, op, now);
        return { status: "expired" as const, reason: "operation deadline exceeded before dispatch" };
      }

      // 4. Recheck run hold, route snapshot, and fresh cooldowns.
      if (op.run !== null && this.#deps.isRunHeld?.(op.run) === true) {
        this.#returnReservedToQueueTx(client, op, lease.route, now, "run-held");
        return { status: "requeued" as const, reason: "owning run is held" };
      }
      const routeCheck = this.#deps.policy.matchesSnapshot(lease.route);
      if (!routeCheck.ok) {
        this.#returnReservedToQueueTx(client, op, lease.route, now, "route-changed");
        return { status: "requeued" as const, reason: routeCheck.reason };
      }
      for (const scopeId of this.#allGatingScopesFor(client, lease.route)) {
        const scopeRow = client
          .select()
          .from(sessionQuotaScopeTable)
          .where(eq(sessionQuotaScopeTable.scope, scopeId))
          .get();
        if (scopeRow === undefined) continue;
        if (scopeRow.gate === "held") {
          this.#returnReservedToQueueTx(client, op, lease.route, now, "scope-held");
          return { status: "requeued" as const, reason: `scope "${scopeId}" entered operator hold` };
        }
        if (scopeRow.gate === "gated" && scopeRow.untilMs !== null && now < scopeRow.untilMs) {
          this.#returnReservedToQueueTx(client, op, lease.route, now, "new-cooldown");
          return { status: "requeued" as const, reason: `scope "${scopeId}" entered cooldown before dispatch` };
        }
        if (scopeRow.gate === "half-open" && scopeRow.probeOp !== null && scopeRow.probeOp !== lease.op) {
          this.#returnReservedToQueueTx(client, op, lease.route, now, "probe-claimed-elsewhere");
          return { status: "requeued" as const, reason: `scope "${scopeId}" half-open probe belongs to another op` };
        }
      }

      // 5. Recheck caller/run authority before persisting `dispatching`.
      if (opts?.checkAuthority !== undefined) {
        try {
          opts.checkAuthority();
        } catch (error) {
          this.#releaseChargesAndProbeTx(client, lease.op, now);
          const nextRev = op.rev + 1;
          const msg = error instanceof Error ? error.message : String(error);
          client
            .update(sessionOperationTable)
            .set({ state: "failed", phase: "done", due: null, reason: msg, rev: nextRev })
            .where(eq(sessionOperationTable.op, lease.op))
            .run();
          client
            .update(sessionAttemptTable)
            .set({ state: "failed", delivery: "not-sent", ended: now })
            .where(and(eq(sessionAttemptTable.op, lease.op), eq(sessionAttemptTable.n, lease.attempt)))
            .run();
          throw error;
        }
      }

      // 6. Commit `dispatching` and remove pre-dispatch TTL from charges (active process never auto-expires!).
      const nextRev = op.rev + 1;
      client
        .update(sessionOperationTable)
        .set({ state: "dispatching", phase: "dispatching", rev: nextRev })
        .where(eq(sessionOperationTable.op, lease.op))
        .run();
      client
        .update(sessionAttemptTable)
        .set({ state: "dispatching", sentAt: now })
        .where(and(eq(sessionAttemptTable.op, lease.op), eq(sessionAttemptTable.n, lease.attempt)))
        .run();
      client
        .update(sessionChargeTable)
        .set({ expires: null })
        .where(and(eq(sessionChargeTable.op, lease.op), eq(sessionChargeTable.n, lease.attempt)))
        .run();
      const dispatchPolicy = parseJson<StoredOperationPolicy>(op.policy);
      if (this.#shouldEmitAdmissionEvents(dispatchPolicy, lease.route)) {
        this.enqueueOutbox(client, lease.op, nextRev, SessionAdmissionChanged, {
          op: lease.op,
          attempt: lease.attempt,
          state: "dispatching",
          scopeIds: [...lease.scopes],
          fence: lease.fence,
        });
      }

      return { status: "dispatched" as const, fence: lease.fence };
    });

    if (outcome.status === "requeued" || outcome.status === "cancelled" || outcome.status === "expired") {
      this.drain();
    }
    void this.flushOutbox();
    this.#notifyListeners({ scopes: [...lease.scopes], ops: [lease.op] });
    return outcome;
  }

  /**
   * Transition a dispatched operation to `running`, atomically binding its provisional session
   * to the real `SessionRef` without double-counting, and optionally recording a `receipt` milestone.
   */
  markRunning(args: {
    readonly op: string;
    readonly attempt: number;
    readonly session?: SessionRef;
    readonly adapterId?: string;
    readonly receiptPayload?: unknown;
    readonly milestone?: OperationMilestone;
  }): void {
    if (this.#disposed || this.#deps.db() === undefined) return;
    const now = this.now();
    const touchedScopes: string[] = [];
    this.#deps.transaction((client) => {
      const op = client.select().from(sessionOperationTable).where(eq(sessionOperationTable.op, args.op)).get();
      if (op === undefined || TERMINAL_STATES.includes(op.state as OperationState)) return;
      // An attempt that is not the operation's current one does not speak for it: a late attempt
      // neither marks it running nor binds a session to it.
      if (op.attempt !== args.attempt) return;
      const route = JSON.parse(op.route) as RouteSnapshot;
      touchedScopes.push(...route.scopes);
      const nextRev = op.rev + 1;
      const receiptStored =
        args.receiptPayload === undefined ? undefined : this.storePayload(client, "receipt", args.receiptPayload, now);
      const nextState: OperationState = op.state === "cancelling" ? "cancelling" : "running";
      client
        .update(sessionOperationTable)
        .set({
          state: nextState,
          phase: "running",
          ...(args.session === undefined ? {} : { session: args.session }),
          rev: nextRev,
        })
        .where(eq(sessionOperationTable.op, args.op))
        .run();
      client
        .update(sessionAttemptTable)
        .set({
          state: "running",
          ...(args.adapterId === undefined ? {} : { adapterId: args.adapterId }),
          ...(receiptStored === undefined ? {} : { receiptRef: receiptStored.ref }),
        })
        .where(and(eq(sessionAttemptTable.op, args.op), eq(sessionAttemptTable.n, args.attempt)))
        .run();
      const runningPolicy = parseJson<StoredOperationPolicy>(op.policy);
      if (this.#shouldEmitAdmissionEvents(runningPolicy, route)) {
        this.enqueueOutbox(client, args.op, nextRev, SessionAdmissionChanged, {
          op: args.op,
          attempt: args.attempt,
          state: nextState,
          scopeIds: [...route.scopes],
          fence: nextRev,
        });
      }

      if (args.milestone !== undefined && receiptStored !== undefined) {
        this.#recordMilestoneResultTx(client, args.op, args.milestone, receiptStored, nextRev, now, "ok");
      }
    });
    void this.flushOutbox();
    this.#notifyListeners({ scopes: touchedScopes, ops: [args.op] });
  }

  /**
   * Release a reservation synchronously when the caller refuses/aborts BEFORE any provider send occurred
   * (or when an immediate non-tracked send completed cleanly).
   */
  releaseBeforeDelivery(op: string, attempt: number, reason = "released-before-delivery"): void {
    if (this.#disposed || this.#deps.db() === undefined) return;
    const now = this.now();
    const touchedScopes: string[] = [];
    this.#deps.transaction((client) => {
      const row = client.select().from(sessionOperationTable).where(eq(sessionOperationTable.op, op)).get();
      if (row === undefined || TERMINAL_STATES.includes(row.state as OperationState)) return;
      const route = JSON.parse(row.route) as RouteSnapshot;
      touchedScopes.push(...route.scopes);
      this.#releaseChargesAndProbeTx(client, op, now);
      const nextRev = row.rev + 1;
      client
        .update(sessionOperationTable)
        .set({ state: "cancelled", phase: "done", due: null, reason, rev: nextRev })
        .where(eq(sessionOperationTable.op, op))
        .run();
      client
        .update(sessionAttemptTable)
        .set({ state: "cancelled", delivery: "not-sent", ended: now })
        .where(and(eq(sessionAttemptTable.op, op), eq(sessionAttemptTable.n, attempt)))
        .run();
    });
    this.#activeProbeOps.delete(op);
    this.drain();
    void this.flushOutbox();
    this.#notifyListeners({ scopes: touchedScopes, ops: [op] });
  }

  #ensureProbeOpsHydrated(db: DrizzleDb): void {
    if (this.#probeOpsHydrated) return;
    const rows = db
      .select({ probeOp: sessionQuotaScopeTable.probeOp })
      .from(sessionQuotaScopeTable)
      .where(sql`${sessionQuotaScopeTable.probeOp} IS NOT NULL`)
      .all();
    for (const row of rows) {
      if (row.probeOp !== null) this.#activeProbeOps.add(row.probeOp);
    }
    this.#probeOpsHydrated = true;
  }

  /**
   * Confirm verified provider-side mid-turn progress for an active attempt:
   * - Fast-paths out with zero DB work when `op` is not probing any `half-open` scope.
   * - Atomically verifies the attempt is still active (`running` or `dispatching`, matching
   *   `attempt`) and transitions any `half-open` scopes probed by `op` back to `"open"`.
   * - Emits `SessionProviderObserved` (`kind: "recovered"`, `confidence: "verified"`) and
   *   `SessionPoolChanged`, while keeping `session_charge` intact so the probe occupies its
   *   concurrency slot until terminal completion.
   * - Calls `drain()` so queued sibling operations start immediately without waiting for a
   *   long-running multi-step probe turn to finish.
   */
  recordProgress(args: {
    readonly op: string;
    readonly attempt: number;
    readonly session?: SessionRef;
    readonly evidence: string;
  }): boolean {
    if (this.#disposed) return false;
    const db = this.#deps.db();
    if (db === undefined) return false;
    this.#ensureProbeOpsHydrated(db);
    if (!this.#activeProbeOps.has(args.op)) return false;

    const now = this.now();
    const openedScopes: string[] = [];
    let shouldPruneHint = false;

    this.#deps.transaction((client) => {
      const row = client
        .select()
        .from(sessionOperationTable)
        .where(eq(sessionOperationTable.op, args.op))
        .get();
      if (row === undefined) {
        shouldPruneHint = true;
        return;
      }
      if ((row.state !== "running" && row.state !== "dispatching") || row.attempt !== args.attempt) {
        if (TERMINAL_STATES.includes(row.state as OperationState)) {
          shouldPruneHint = true;
        }
        return;
      }

      const attemptRow = client
        .select()
        .from(sessionAttemptTable)
        .where(and(eq(sessionAttemptTable.op, args.op), eq(sessionAttemptTable.n, args.attempt)))
        .get();
      if (attemptRow === undefined || (attemptRow.state !== "running" && attemptRow.state !== "dispatching")) {
        return;
      }

      const probedScopes = client
        .select()
        .from(sessionQuotaScopeTable)
        .where(and(eq(sessionQuotaScopeTable.probeOp, args.op), eq(sessionQuotaScopeTable.gate, "half-open")))
        .all();

      if (probedScopes.length === 0) {
        const anyProbed = client
          .select({ scope: sessionQuotaScopeTable.scope })
          .from(sessionQuotaScopeTable)
          .where(eq(sessionQuotaScopeTable.probeOp, args.op))
          .get();
        if (anyProbed === undefined) {
          shouldPruneHint = true;
        }
        return;
      }

      for (const s of probedScopes) {
        const nextScopeRev = s.rev + 1;
        const nextGen = s.generation + 1;
        this.#globalRev = Math.max(this.#globalRev, nextScopeRev);
        client
          .update(sessionQuotaScopeTable)
          .set({
            gate: "open",
            untilMs: null,
            probeOp: null,
            streak: 0,
            generation: nextGen,
            rev: nextScopeRev,
          })
          .where(eq(sessionQuotaScopeTable.scope, s.scope))
          .run();
        this.enqueueOutbox(client, s.scope, nextScopeRev, SessionProviderObserved, {
          pool: s.pool,
          scope: s.scope,
          attemptRef: `${args.op}#${String(args.attempt)}`,
          kind: "recovered",
          observedAt: now,
          confidence: "verified",
        });
        openedScopes.push(s.scope);
      }

      const remaining = client
        .select({ scope: sessionQuotaScopeTable.scope })
        .from(sessionQuotaScopeTable)
        .where(eq(sessionQuotaScopeTable.probeOp, args.op))
        .get();
      if (remaining === undefined) {
        shouldPruneHint = true;
      }

      // Keep `session_charge` intact so the probe keeps its concurrency slot until terminal completion.
      const activeCounts = this.#activeCountsByScopeTx(client, now);
      for (const scopeId of openedScopes) {
        this.#emitPoolChangedTx(client, scopeId, now, activeCounts.get(scopeId) ?? 0);
      }
    });

    if (shouldPruneHint) {
      this.#activeProbeOps.delete(args.op);
    }
    if (openedScopes.length === 0) return false;

    this.drain();
    void this.flushOutbox();
    this.#notifyListeners({ scopes: openedScopes, ops: [args.op] });
    return true;
  }

  /**
   * Commit definitive terminal success for an operation attempt:
   * - Clears any half-open probe scopes tested by this operation back to `"open"`.
   * - Deletes all `session_charge` rows atomically.
   * - Stores durable milestone result and emits `SessionOperationReady`.
   * - Runs `drain()` to refill waiting FIFO operations.
   */
  recordSuccess(args: {
    readonly op: string;
    readonly attempt: number;
    readonly session?: SessionRef;
    readonly milestone?: OperationMilestone;
    readonly resultPayload?: unknown;
  }): void {
    if (this.#disposed || this.#deps.db() === undefined) return;
    const now = this.now();
    const touchedScopes: string[] = [];
    this.#deps.transaction((client) => {
      const row = client.select().from(sessionOperationTable).where(eq(sessionOperationTable.op, args.op)).get();
      if (row === undefined) return;
      // A cancelled operation stays cancelled: an outcome that arrives after the stop is history,
      // not a success. And an attempt that is no longer the operation's current one is history too.
      if (row.state === "cancelled") return;
      if (row.attempt !== args.attempt) return;
      const route = JSON.parse(row.route) as RouteSnapshot;
      touchedScopes.push(...route.scopes);

      // Clear ONLY the half-open scopes this operation actually probed!
      const probedScopes = client
        .select()
        .from(sessionQuotaScopeTable)
        .where(eq(sessionQuotaScopeTable.probeOp, args.op))
        .all();
      for (const s of probedScopes) {
        const nextScopeRev = s.rev + 1;
        const nextGen = s.generation + 1;
        client
          .update(sessionQuotaScopeTable)
          .set({
            gate: "open",
            untilMs: null,
            probeOp: null,
            streak: 0,
            generation: nextGen,
            rev: nextScopeRev,
          })
          .where(eq(sessionQuotaScopeTable.scope, s.scope))
          .run();
        this.enqueueOutbox(client, s.scope, nextScopeRev, SessionProviderObserved, {
          pool: s.pool,
          scope: s.scope,
          attemptRef: `${args.op}#${String(args.attempt)}`,
          kind: "recovered",
          observedAt: now,
          confidence: "verified",
        });
      }

      // Delete charges for this attempt.
      client
        .delete(sessionChargeTable)
        .where(and(eq(sessionChargeTable.op, args.op), eq(sessionChargeTable.n, args.attempt)))
        .run();
      client.delete(sessionQueueTable).where(eq(sessionQueueTable.op, args.op)).run();

      const nextRev = row.rev + 1;
      client
        .update(sessionOperationTable)
        .set({
          state: "succeeded",
          phase: "done",
          due: null,
          ...(args.session === undefined ? {} : { session: args.session }),
          rev: nextRev,
        })
        .where(eq(sessionOperationTable.op, args.op))
        .run();
      client
        .update(sessionAttemptTable)
        .set({ state: "succeeded", ended: now })
        .where(and(eq(sessionAttemptTable.op, args.op), eq(sessionAttemptTable.n, args.attempt)))
        .run();

      // Reconcile any admitted retry plan as completed.
      client
        .update(sessionRetryPlanTable)
        .set({ state: "reconciled" })
        .where(and(eq(sessionRetryPlanTable.op, args.op), eq(sessionRetryPlanTable.state, "admitted")))
        .run();

      const milestone = args.milestone ?? (row.untilMilestone as OperationMilestone | null) ?? undefined;
      if (milestone !== undefined && args.resultPayload !== undefined) {
        const stored = this.storePayload(client, "result", args.resultPayload, now);
        this.#recordMilestoneResultTx(client, args.op, milestone, stored, nextRev, now, "ok");
      }

      const successPolicy = parseJson<StoredOperationPolicy>(row.policy);
      if (this.#shouldEmitAdmissionEvents(successPolicy, route)) {
        this.enqueueOutbox(client, args.op, nextRev, SessionAdmissionChanged, {
          op: args.op,
          attempt: args.attempt,
          state: "succeeded",
          scopeIds: [...route.scopes],
          fence: nextRev,
        });
      }

      const activeCounts = this.#activeCountsByScopeTx(client, now);
      for (const scopeId of new Set([...route.scopes, ...probedScopes.map((s) => s.scope)])) {
        touchedScopes.push(scopeId);
        this.#emitPoolChangedTx(client, scopeId, now, activeCounts.get(scopeId) ?? 0);
      }
    });

    this.#activeProbeOps.delete(args.op);
    this.drain();
    void this.flushOutbox();
    this.#notifyListeners({ scopes: touchedScopes, ops: [args.op] });
  }

  /**
   * Apply a provider observation / failure to an attempt through the single pure `decide(...)`
   * transition function inside ONE serialized SQLite transaction.
   *
   * - Updates shared scope protection FIRST (even if this attempt stops or is uncertain).
   * - Deduplicates on `(sourceId)` when present.
   * - Persists immutable retry plan with fixed jitter (never redrawn on restart!) OR settles
   *   terminal failure / `uncertain` delivery.
   */
  recordFailure(args: {
    readonly op: string;
    readonly attempt: number;
    readonly failure: ExtendedTurnFailure;
    readonly delivery?: TurnFailureDelivery;
    readonly sourceId?: string;
    readonly resumeRef?: string;
    readonly hasCommittedSideEffects?: boolean;
    readonly adapterWaiting?: boolean;
    readonly errorMessage?: string;
    /** The caller's own code for the failure, when it has one (a refusal kind the reader can trust). */
    readonly errorCode?: string;
    readonly observedAt?: number;
    readonly randomUnit?: () => number;
  }): ResilienceDecision {
    const now = this.now();
    const observedAt = args.observedAt ?? now;
    const randomUnit = args.randomUnit ?? this.#deps.randomUnit ?? Math.random;

    const failureScopes: string[] = [];
    const decision = this.#deps.transaction((client): ResilienceDecision => {
      const row = client.select().from(sessionOperationTable).where(eq(sessionOperationTable.op, args.op)).get();
      if (row === undefined) {
        throw new CallError({ code: "NOT_FOUND", retryable: false, message: `operation "${args.op}" not found` });
      }
      const route = JSON.parse(row.route) as RouteSnapshot;
      failureScopes.push(...route.scopes);
      // Never overwrite an already-terminal (e.g. cancelled via `session.operation.stop`) operation!
      if (TERMINAL_STATES.includes(row.state as OperationState)) {
        return {
          retryClass: "none",
          disposition: "stop",
          delivery: args.delivery ?? args.failure.delivery ?? "unknown",
          gateUpdates: [],
          jitterMs: 0,
          ordinal: 0,
          stopReason: `already-${row.state}`,
          observation: {
            scope: route.scopes[0] ?? `pool:${route.pool}`,
            pool: route.pool,
            kind: "unknown",
            confidence: "hint",
            observedAt,
          },
        };
      }
      const policy = parseJson<StoredOperationPolicy>(row.policy) ?? { driverMode: "caller" };
      const attemptRow = client
        .select()
        .from(sessionAttemptTable)
        .where(and(eq(sessionAttemptTable.op, args.op), eq(sessionAttemptTable.n, args.attempt)))
        .get();

      // 1. Dedupe observation by `(sourceId)` when provided.
      const payloadHash = sha256Hex(args.failure);
      if (args.sourceId !== undefined) {
        const seen = client
          .select()
          .from(sessionLimitSeenTable)
          .where(eq(sessionLimitSeenTable.sourceId, args.sourceId))
          .get();
        if (seen !== undefined && seen.payloadHash === payloadHash) {
          // Already processed identically — return a non-mutating decision reflecting current plan.
          const existingPlan = client
            .select()
            .from(sessionRetryPlanTable)
            .where(and(eq(sessionRetryPlanTable.op, args.op), eq(sessionRetryPlanTable.failedAttempt, args.attempt)))
            .get();
          return {
            retryClass: (existingPlan?.class as RetryClass) ?? "none",
            disposition:
              existingPlan === undefined
                ? row.state === "uncertain"
                  ? "uncertain"
                  : "stop"
                : (existingPlan.disposition as ResilienceDecision["disposition"]),
            delivery: args.delivery ?? args.failure.delivery ?? "unknown",
            gateUpdates: [],
            ...(existingPlan?.localDue == null ? {} : { nextDue: existingPlan.localDue, localDue: existingPlan.localDue }),
            jitterMs: existingPlan?.jitterMs ?? 0,
            ordinal: existingPlan?.ordinal ?? 0,
            observation: {
              scope: route.scopes[0] ?? `pool:${route.pool}`,
              pool: route.pool,
              kind: "unknown",
              confidence: "hint",
              observedAt,
            },
          };
        }
        client
          .insert(sessionLimitSeenTable)
          .values({
            sourceId: args.sourceId,
            op: args.op,
            n: args.attempt,
            observedAt,
            payloadHash,
          })
          .onConflictDoUpdate({
            target: sessionLimitSeenTable.sourceId,
            set: { observedAt, payloadHash },
          })
          .run();
      }

      // 2. Record rolling 10s sibling failure evidence for overloaded / transient classes.
      let siblingSessionsInWindow = 1;
      if (args.failure.kind === "overloaded" || args.failure.kind === "transient") {
        const smoothKind = args.failure.kind === "overloaded" ? "overload" : "transient";
        const smoothScope = smoothingScopeId(route.pool, route.accountEpoch, smoothKind, route.modelFamily);
        const sessionKey = row.session ?? args.op;
        const windowStart = observedAt - SIBLING_WINDOW_MS;
        // Prune expired evidence outside rolling 10s window.
        client
          .delete(sessionSiblingFailureTable)
          .where(
            and(
              eq(sessionSiblingFailureTable.scope, smoothScope),
              eq(sessionSiblingFailureTable.class, smoothKind),
              lt(sessionSiblingFailureTable.at, windowStart),
            ),
          )
          .run();
        client
          .insert(sessionSiblingFailureTable)
          .values({
            scope: smoothScope,
            class: smoothKind,
            op: args.op,
            n: args.attempt,
            session: sessionKey,
            at: observedAt,
          })
          .onConflictDoNothing()
          .run();
        const distinctRow = client
          .select({ c: sql<number>`count(distinct session)` })
          .from(sessionSiblingFailureTable)
          .where(
            and(
              eq(sessionSiblingFailureTable.scope, smoothScope),
              eq(sessionSiblingFailureTable.class, smoothKind),
            ),
          )
          .get();
        siblingSessionsInWindow = Math.max(1, distinctRow?.c ?? 1);
      }

      // 3. Load prior retry plan counts and scope gate snapshots.
      const priorPlans = client
        .select()
        .from(sessionRetryPlanTable)
        .where(eq(sessionRetryPlanTable.op, args.op))
        .all();
      const retriesUsed: RetryUsageCounters = {
        total: priorPlans.length,
        transient: priorPlans.filter((p) => p.class === "transient").length,
        overloaded: priorPlans.filter((p) => p.class === "overloaded").length,
        rateLimit: priorPlans.filter((p) => p.class === "rate-limit").length,
        quota: priorPlans.filter((p) => p.class === "quota").length,
      };

      const scopeStates: Record<string, ScopeGateSnapshot> = {};
      for (const scopeId of this.#allGatingScopesFor(client, route)) {
        const s = client
          .select()
          .from(sessionQuotaScopeTable)
          .where(eq(sessionQuotaScopeTable.scope, scopeId))
          .get();
        if (s !== undefined) {
          scopeStates[scopeId] = {
            scope: s.scope,
            gate: s.gate as PoolGate,
            ...(s.untilMs === null ? {} : { untilMs: s.untilMs }),
            generation: s.generation,
            streak: s.streak,
          };
        }
      }

      const evidence = this.storePayload(client, "evidence", {
        op: args.op,
        attempt: args.attempt,
        failure: args.failure,
        observedAt,
        delivery: args.delivery ?? args.failure.delivery ?? "unknown",
      }, now);

      const poolSpec = this.#deps.policy.scopeOf(route.scopes[0] ?? "");
      const attemptState: AttemptState = {
        op: args.op,
        n: args.attempt,
        ...(row.session === null ? {} : { session: row.session as SessionRef }),
        createdAt: row.created,
        ...(attemptRow?.sentAt == null ? {} : { sentAt: attemptRow.sentAt }),
        delivery: args.delivery ?? args.failure.delivery ?? (attemptRow?.delivery as TurnFailureDelivery | undefined) ?? "unknown",
        ...(args.resumeRef === undefined ? {} : { resumeRef: args.resumeRef }),
        ...(args.hasCommittedSideEffects === undefined ? {} : { hasCommittedSideEffects: args.hasCommittedSideEffects }),
        ...(args.adapterWaiting === undefined ? {} : { adapterWaiting: args.adapterWaiting }),
        retriesUsed,
      };
      const obs: ResilienceObservation = {
        failure: args.failure,
        observedAt,
        ...(args.sourceId === undefined ? {} : { sourceId: args.sourceId }),
        evidenceRef: evidence.ref,
        siblingSessionsInWindow,
        scopeStates,
      };
      const budget: ResilienceBudget = {
        ...(row.deadline === null ? {} : { deadline: row.deadline }),
        ...(policy.effect === undefined ? {} : { effect: policy.effect }),
        ...(policy.autoRetry === false ? { maxTotalRetries: 0 } : {}),
        ...(this.#deps.retryOffer?.() === undefined ? {} : { offer: this.#deps.retryOffer?.() }),
      };

      // 4. Invoke single pure transition function `decide(...)`.
      const result = decide(
        attemptState,
        obs,
        {
          snapshot: route,
          ...(poolSpec?.burstBaseMs === undefined ? {} : { burstBaseMs: poolSpec.burstBaseMs }),
          ...(poolSpec?.burstMaxMs === undefined ? {} : { burstMaxMs: poolSpec.burstMaxMs }),
          ...(poolSpec?.overloadSmoothing === undefined ? {} : { overloadSmoothing: poolSpec.overloadSmoothing }),
          ...(poolSpec?.transientBreaker === undefined ? {} : { transientBreaker: poolSpec.transientBreaker }),
        },
        budget,
        now,
        randomUnit,
      );

      // 5. Apply ALL shared scope gate updates FIRST (independent of operation disposition!).
      const scopeGenerations: Record<string, number> = {};
      for (const update of result.gateUpdates) {
        const appliedGen = this.#applyGateUpdateTx(client, update, `${args.op}#${String(args.attempt)}`, now);
        scopeGenerations[update.scope] = appliedGen;
      }

      // Emit provider observation even when no gate was tripped (for visibility/audit).
      if (result.gateUpdates.length === 0 && (args.failure.limit !== undefined || args.failure.kind === "quota")) {
        const obsRev = row.rev + 1;
        this.enqueueOutbox(client, result.observation.scope, obsRev, SessionProviderObserved, {
          pool: result.observation.pool,
          scope: result.observation.scope,
          attemptRef: `${args.op}#${String(args.attempt)}`,
          kind: result.observation.kind,
          observedAt: result.observation.observedAt,
          ...(result.observation.resetAtMs === undefined ? {} : { resetAtMs: result.observation.resetAtMs }),
          ...(result.observation.remaining === undefined ? {} : { remaining: result.observation.remaining }),
          ...(result.observation.unit === undefined ? {} : { unit: result.observation.unit }),
          confidence: result.observation.confidence,
        });
      }

      // Check cancellation tombstone before scheduling any retry.
      const stop = client.select().from(sessionStopTable).where(eq(sessionStopTable.op, args.op)).get();
      if (stop !== undefined && (result.disposition === "retry_resend" || result.disposition === "retry_checkpoint")) {
        this.#markCancelledTx(client, row, stop.reason, now);
        return {
          ...result,
          disposition: "stop",
          stopReason: "cancelled",
        };
      }

      // 6. Apply operation-local disposition atomically.
      const nextRev = row.rev + 1;

      if (result.disposition === "adapter_wait") {
        // Stay charged while adapter handles its own wait; never race with host retry!
        client
          .update(sessionOperationTable)
          .set({ phase: "adapter-wait", rev: nextRev })
          .where(eq(sessionOperationTable.op, args.op))
          .run();
        return result;
      }

      if (result.disposition === "uncertain") {
        // Retain capacity charge until reconciled or owner-resolved; release half-open probe pointer.
        this.#releaseProbeOnlyTx(client, args.op, now);
        const reason = args.errorMessage ?? result.stopReason ?? "delivery outcome uncertain";
        client
          .update(sessionOperationTable)
          .set({ state: "uncertain", phase: "reconcile", reason, rev: nextRev })
          .where(eq(sessionOperationTable.op, args.op))
          .run();
        client
          .update(sessionAttemptTable)
          .set({
            state: "uncertain",
            failure: JSON.stringify(args.failure),
            delivery: result.delivery,
            ended: now,
          })
          .where(and(eq(sessionAttemptTable.op, args.op), eq(sessionAttemptTable.n, args.attempt)))
          .run();
        this.enqueueOutbox(client, args.op, nextRev, SessionOperationUncertain, {
          op: args.op,
          attempt: args.attempt,
          reason,
          ...(row.session === null ? {} : { session: row.session }),
        });
        this.enqueueOutbox(client, args.op, nextRev, SessionAdmissionChanged, {
          op: args.op,
          attempt: args.attempt,
          state: "uncertain",
          scopeIds: [...route.scopes],
          reason,
          fence: nextRev,
        });
        const milestone = row.untilMilestone as OperationMilestone | null;
        if (milestone !== null) {
          const errStored = this.storePayload(client, "error", {
            code: "UNKNOWN_DELIVERY",
            message: reason,
            retryable: false,
            effectPossible: true,
            failure: args.failure,
          } satisfies StoredOperationError, now);
          this.#recordMilestoneResultTx(client, args.op, milestone, errStored, nextRev, now, "uncertain");
        }
        return result;
      }

      if (result.disposition === "retry_resend" || result.disposition === "retry_checkpoint") {
        // Free capacity charges & probe during retry sleep! (No leases held across sleeps.)
        this.#releaseChargesAndProbeTx(client, args.op, now);
        const due = result.nextDue ?? now;
        // Enforce single pending plan invariant per operation.
        const existingPending = client
          .select()
          .from(sessionRetryPlanTable)
          .where(
            and(
              eq(sessionRetryPlanTable.op, args.op),
              inArray(sessionRetryPlanTable.state, ["scheduled", "eligible"]),
            ),
          )
          .get();
        if (existingPending === undefined) {
          client
            .insert(sessionRetryPlanTable)
            .values({
              op: args.op,
              failedAttempt: args.attempt,
              class: result.retryClass,
              ordinal: result.ordinal,
              disposition: result.disposition,
              evidenceRef: evidence.ref,
              resumeRef: result.resumeRef ?? null,
              observedAt,
              jitterMs: result.jitterMs,
              floorMs: result.providerFloorMs ?? null,
              localDue: result.localDue ?? due,
              scopeGenerations: JSON.stringify(scopeGenerations),
              state: "scheduled",
              nextAttempt: null,
            })
            .onConflictDoNothing()
            .run();
        }
        client
          .update(sessionAttemptTable)
          .set({
            state: "failed",
            failure: JSON.stringify(args.failure),
            delivery: result.delivery,
            ended: now,
          })
          .where(and(eq(sessionAttemptTable.op, args.op), eq(sessionAttemptTable.n, args.attempt)))
          .run();
        client
          .update(sessionOperationTable)
          .set({
            state: "retry_due",
            phase: "waiting-retry",
            due,
            reason: args.failure.code ?? args.failure.kind,
            rev: nextRev,
          })
          .where(eq(sessionOperationTable.op, args.op))
          .run();

        this.enqueueOutbox(client, args.op, nextRev, SessionRetryChanged, {
          op: args.op,
          attempt: args.attempt,
          class: result.retryClass,
          state: "scheduled" as RetryState,
          ordinal: result.ordinal,
          nextDue: due,
          ...(result.gateUpdate?.scope === undefined ? {} : { scope: result.gateUpdate.scope }),
          ...(result.gateUpdate?.scope !== undefined && scopeGenerations[result.gateUpdate.scope] !== undefined
            ? { generation: scopeGenerations[result.gateUpdate.scope] }
            : {}),
          originKind: row.originKind as OriginKind,
        });
        this.enqueueOutbox(client, args.op, nextRev, SessionAdmissionChanged, {
          op: args.op,
          attempt: args.attempt,
          state: "retry_due",
          scopeIds: [...route.scopes],
          reason: result.retryClass,
          eligibleAt: due,
          fence: nextRev,
        });

        const activeCounts = this.#activeCountsByScopeTx(client, now);
        for (const scopeId of route.scopes) {
          this.#emitPoolChangedTx(client, scopeId, now, activeCounts.get(scopeId) ?? 0);
        }
        return result;
      }

      // Disposition === "stop": release charges and probe, settle failed!
      this.#releaseChargesAndProbeTx(client, args.op, now);
      const reason = args.errorMessage ?? result.stopReason ?? args.failure.code ?? args.failure.kind;
      client
        .update(sessionAttemptTable)
        .set({
          state: "failed",
          failure: JSON.stringify(args.failure),
          delivery: result.delivery,
          ended: now,
        })
        .where(and(eq(sessionAttemptTable.op, args.op), eq(sessionAttemptTable.n, args.attempt)))
        .run();
      client
        .update(sessionOperationTable)
        .set({
          state: "failed",
          phase: "done",
          due: null,
          reason,
          rev: nextRev,
        })
        .where(eq(sessionOperationTable.op, args.op))
        .run();

      if (retriesUsed.total > 0 || result.stopReason?.includes("budget") || result.stopReason === "deadline-exceeded") {
        this.enqueueOutbox(client, args.op, nextRev, SessionRetryChanged, {
          op: args.op,
          attempt: args.attempt,
          class: result.retryClass,
          state: "exhausted" as RetryState,
          ordinal: result.ordinal,
          originKind: row.originKind as OriginKind,
        });
      }
      this.enqueueOutbox(client, args.op, nextRev, SessionAdmissionChanged, {
        op: args.op,
        attempt: args.attempt,
        state: "failed",
        scopeIds: [...route.scopes],
        reason,
        fence: nextRev,
      });

      const milestone = row.untilMilestone as OperationMilestone | null;
      const errPayload: StoredOperationError = {
        code:
          args.errorCode ??
          (args.failure.kind === "quota" || args.failure.kind === "rate-limit" ? "LIMIT" : "UNAVAILABLE"),
        message: reason,
        retryable: false,
        ...(args.failure.retryAfterMs === undefined ? {} : { retryAfterMs: args.failure.retryAfterMs }),
        effectPossible: result.delivery !== "not-sent" && result.delivery !== "rejected",
        failure: args.failure,
      };
      const errStored = this.storePayload(client, "error", errPayload, now);
      if (milestone !== null) {
        this.#recordMilestoneResultTx(client, args.op, milestone, errStored, nextRev, now, "error");
      }

      const activeCounts = this.#activeCountsByScopeTx(client, now);
      for (const scopeId of route.scopes) {
        this.#emitPoolChangedTx(client, scopeId, now, activeCounts.get(scopeId) ?? 0);
      }
      for (const u of result.gateUpdates) failureScopes.push(u.scope);
      return result;
    });

    if (decision.disposition !== "adapter_wait") {
      this.#activeProbeOps.delete(args.op);
    }
    this.drain();
    void this.flushOutbox();
    this.#notifyListeners({ scopes: failureScopes, ops: [args.op] });
    return decision;
  }

  /**
   * Record an unmanaged / passive provider rate/quota observation (e.g. from `follow()` or a live
   * `account/rateLimits/updated` notification) to protect siblings without creating delivery authority.
   */
  recordPassiveObservation(args: {
    readonly route: RouteSnapshot;
    readonly failure: ExtendedTurnFailure;
    readonly attemptRef: string;
    readonly sourceId?: string;
    readonly observedAt?: number;
  }): readonly GateUpdate[] {
    if (this.#disposed || this.#deps.db() === undefined) return [];
    const now = this.now();
    const observedAt = args.observedAt ?? now;
    const updates = this.#deps.transaction((client) => {
      this.ensureConfiguredScopes(client);
      const scopeStates: Record<string, ScopeGateSnapshot> = {};
      for (const scopeId of this.#allGatingScopesFor(client, args.route)) {
        const s = client
          .select()
          .from(sessionQuotaScopeTable)
          .where(eq(sessionQuotaScopeTable.scope, scopeId))
          .get();
        if (s !== undefined) {
          scopeStates[scopeId] = {
            scope: s.scope,
            gate: s.gate as PoolGate,
            ...(s.untilMs === null ? {} : { untilMs: s.untilMs }),
            generation: s.generation,
            streak: s.streak,
          };
        }
      }
      const poolSpec = this.#deps.policy.scopeOf(args.route.scopes[0] ?? "");
      const dec = decide(
        {
          op: args.attemptRef,
          n: 1,
          createdAt: observedAt,
          delivery: "unknown",
          retriesUsed: { total: 0, transient: 0, overloaded: 0, rateLimit: 0, quota: 0 },
        },
        { failure: args.failure, observedAt, scopeStates },
        {
          snapshot: args.route,
          ...(poolSpec?.burstBaseMs === undefined ? {} : { burstBaseMs: poolSpec.burstBaseMs }),
          ...(poolSpec?.burstMaxMs === undefined ? {} : { burstMaxMs: poolSpec.burstMaxMs }),
          ...(poolSpec?.overloadSmoothing === undefined ? {} : { overloadSmoothing: poolSpec.overloadSmoothing }),
          ...(poolSpec?.transientBreaker === undefined ? {} : { transientBreaker: poolSpec.transientBreaker }),
        },
        { maxTotalRetries: 0 },
        now,
      );
      for (const update of dec.gateUpdates) {
        this.#applyGateUpdateTx(client, update, args.attemptRef, now);
      }
      return dec.gateUpdates;
    });

    if (updates.length > 0) {
      this.#scheduleNearestWake();
      void this.flushOutbox();
      this.#notifyListeners({ scopes: updates.map((u) => u.scope), ops: [] });
    }
    return updates;
  }

  /**
   * Cancel an operation (or write a durable cancel-before-prepare tombstone if `op` doesn't exist yet!).
   * - Pre-dispatch (`prepared`, `queued`, `reserved`, `retry_due`): transitions immediately to `cancelled`
   *   and can NEVER launch later.
   * - In-flight (`dispatching`, `running`): transitions to `cancelling` (caller/host interrupts & reconciles).
   */
  cancel(op: string, actor: string, reason: string, grantRef = actor): { readonly state: OperationState; readonly stopped: boolean } {
    if (this.#deps.db() === undefined) {
      return { state: "cancelled", stopped: true };
    }
    const now = this.now();
    const cancelScopes: string[] = [];
    const res = this.#deps.transaction((client) => {
      client
        .insert(sessionStopTable)
        .values({ op, actor, reason, at: now, grantRef })
        .onConflictDoNothing()
        .run();

      const row = client.select().from(sessionOperationTable).where(eq(sessionOperationTable.op, op)).get();
      if (row === undefined) {
        return { state: "cancelled" as OperationState, stopped: true };
      }
      const route = JSON.parse(row.route) as RouteSnapshot;
      cancelScopes.push(...route.scopes);
      const currentState = row.state as OperationState;
      if (TERMINAL_STATES.includes(currentState)) {
        return { state: currentState, stopped: currentState === "cancelled" };
      }

      if (currentState === "dispatching" || currentState === "running") {
        // Committed dispatch wins a simultaneous cancel: transition to `cancelling` until stop evidence arrives!
        const nextRev = row.rev + 1;
        client
          .update(sessionOperationTable)
          .set({ state: "cancelling", cancelAt: now, reason, rev: nextRev })
          .where(eq(sessionOperationTable.op, op))
          .run();
        this.enqueueOutbox(client, op, nextRev, SessionAdmissionChanged, {
          op,
          attempt: row.attempt,
          state: "cancelling",
          scopeIds: [...route.scopes],
          reason,
          fence: nextRev,
        });
        return { state: "cancelling" as OperationState, stopped: true };
      }

      this.#markCancelledTx(client, row, reason, now);
      return { state: "cancelled" as OperationState, stopped: true };
    });

    // Reject any in-process waiter for this operation immediately.
    const waiters = this.#reservationWaiters.get(op);
    if (waiters !== undefined) {
      this.#reservationWaiters.delete(op);
      const err = makeAbortError(reason, op);
      for (const waiter of waiters) waiter.reject(err);
    }

    this.drain();
    void this.flushOutbox();
    this.#notifyListeners({ scopes: cancelScopes, ops: [op] });
    return res;
  }

  /** Finalize an in-flight `cancelling` operation after adapter stop evidence is observed. */
  confirmCancelled(op: string, reason?: string): void {
    if (this.#disposed || this.#deps.db() === undefined) return;
    const now = this.now();
    const cancelScopes: string[] = [];
    this.#deps.transaction((client) => {
      const row = client.select().from(sessionOperationTable).where(eq(sessionOperationTable.op, op)).get();
      if (row === undefined || TERMINAL_STATES.includes(row.state as OperationState)) return;
      const route = JSON.parse(row.route) as RouteSnapshot;
      cancelScopes.push(...route.scopes);
      this.#markCancelledTx(client, row, reason ?? row.reason ?? "cancelled", now);
    });
    this.drain();
    void this.flushOutbox();
    this.#notifyListeners({ scopes: cancelScopes, ops: [op] });
  }

  /**
   * Inspect an operation's durable state, milestone result, or terminal outcome
   * (backs `session.operation.inspect`).
   */
  inspect(op: string, until?: OperationMilestone, ack = false): OperationInspectResult {
    const db = this.#deps.db();
    if (db === undefined) return { status: "missing", op };
    const row = db.select().from(sessionOperationTable).where(eq(sessionOperationTable.op, op)).get();
    if (row === undefined) {
      const stop = db.select().from(sessionStopTable).where(eq(sessionStopTable.op, op)).get();
      if (stop !== undefined) {
        return { status: "cancelled", op, reason: stop.reason };
      }
      return { status: "missing", op };
    }

    // The session the operation belongs to, when it named one: a composite's ask names the session
    // it started, so whoever reads a failure knows which session it was for.
    const owner = row.session === null ? {} : { session: row.session };
    const targetMilestone = until ?? (row.untilMilestone as OperationMilestone | null) ?? undefined;
    if (targetMilestone !== undefined) {
      const resultRow = db
        .select()
        .from(sessionResultTable)
        .where(and(eq(sessionResultTable.op, op), eq(sessionResultTable.milestone, targetMilestone)))
        .get();
      if (resultRow !== undefined) {
        if (ack && resultRow.ackAt === null) {
          this.#deps.transaction((tx) => {
            tx.update(sessionResultTable)
              .set({ ackAt: this.now() })
              .where(and(eq(sessionResultTable.op, op), eq(sessionResultTable.milestone, targetMilestone)))
              .run();
          });
        }
        const payload = this.readPayload<unknown>(db, resultRow.resultRef);
        if (row.state === "failed" || row.state === "expired") {
          const err = (payload ?? {}) as Partial<StoredOperationError>;
          return {
            status: "failed",
            op,
            state: row.state as OperationState,
            code: err.code ?? (row.state === "expired" ? "LIMIT" : "UNAVAILABLE"),
            message: err.message ?? row.reason ?? "operation failed",
            ...(err.retryable === undefined ? {} : { retryable: err.retryable }),
            ...(err.retryAfterMs === undefined ? {} : { retryAfterMs: err.retryAfterMs }),
            ...(err.effectPossible === undefined ? {} : { effectPossible: err.effectPossible }),
            ...owner,
          };
        }
        if (row.state === "uncertain") {
          return { status: "uncertain", op, reason: row.reason ?? "delivery outcome uncertain", ...owner };
        }
        if (row.state === "cancelled") {
          return { status: "cancelled", op, reason: row.reason ?? "operation cancelled", ...owner };
        }
        return {
          status: "ready",
          op,
          milestone: resultRow.milestone as OperationMilestone,
          resultRef: resultRow.resultRef,
          digest: resultRow.digest,
          result: payload,
          ...owner,
        };
      }
    }

    if (row.state === "cancelled") {
      return { status: "cancelled", op, reason: row.reason ?? "operation cancelled", ...owner };
    }
    if (row.state === "uncertain") {
      return { status: "uncertain", op, reason: row.reason ?? "delivery outcome uncertain", ...owner };
    }
    if (row.state === "failed" || row.state === "expired") {
      return {
        status: "failed",
        op,
        state: row.state as OperationState,
        code: row.state === "expired" ? "LIMIT" : "UNAVAILABLE",
        message: row.reason ?? "operation failed",
        retryable: false,
        ...owner,
      };
    }

    return {
      status: "pending",
      op,
      state: row.state as OperationState,
      ...(row.due === null ? {} : { due: row.due }),
      ...owner,
    };
  }

  /**
   * Privileged operator probe (`session.pool.probe`):
   * Evaluates the next eligible FIFO operation under an elapsed gate's half-open fence.
   * NEVER bypasses a provider floor, local backoff, operator hold, grant, or cancellation.
   * NEVER creates a synthetic paid dummy turn!
   */
  probeScope(args: {
    readonly actor: string;
    readonly scope: string;
    readonly expectedGeneration: number;
    readonly key: string;
    readonly reason: string;
  }): { readonly state: PoolProbeOutcome; readonly eligibleAt?: number; readonly generation: number } {
    const now = this.now();
    const digest = sha256Hex({ verb: "probe", scope: args.scope, expectedGeneration: args.expectedGeneration, reason: args.reason });

    const out = this.#deps.transaction((client) => {
      this.ensureConfiguredScopes(client);
      const prev = this.#checkControlIdempotencyTx<{ state: PoolProbeOutcome; eligibleAt?: number; generation: number }>(
        client,
        args.actor,
        args.key,
        digest,
      );
      if (prev !== undefined) return { result: prev, shouldDrain: false };

      const scopeRow = client
        .select()
        .from(sessionQuotaScopeTable)
        .where(eq(sessionQuotaScopeTable.scope, args.scope))
        .get();
      if (scopeRow === undefined) {
        throw new CallError({ code: "NOT_FOUND", retryable: false, message: `quota scope "${args.scope}" not found` });
      }
      if (scopeRow.generation !== args.expectedGeneration) {
        throw new CallError({
          code: "REVISION",
          retryable: true,
          currentRev: scopeRow.generation + 1,
          message: `scope "${args.scope}" generation changed (expected ${String(args.expectedGeneration)}, actual ${String(scopeRow.generation)})`,
        });
      }

      let outcome: { state: PoolProbeOutcome; eligibleAt?: number; generation: number };
      let shouldDrain = false;

      if (scopeRow.gate === "held") {
        outcome = { state: "held", generation: scopeRow.generation };
      } else if (scopeRow.gate === "gated" && scopeRow.untilMs !== null && now < scopeRow.untilMs) {
        outcome = { state: "too-early", eligibleAt: scopeRow.untilMs, generation: scopeRow.generation };
      } else if (scopeRow.gate === "half-open" && scopeRow.probeOp !== null) {
        outcome = { state: "in-flight", generation: scopeRow.generation };
      } else {
        // Check whether there is any eligible FIFO work targeting this scope (never invent a paid dummy turn!).
        const hasEligibleWork = this.#hasEligibleWorkForScopeTx(client, args.scope, now);
        if (!hasEligibleWork) {
          outcome = { state: "no-work", generation: scopeRow.generation };
        } else {
          const nextRev = scopeRow.rev + 1;
          if (scopeRow.gate === "gated") {
            client
              .update(sessionQuotaScopeTable)
              .set({ gate: "half-open", probeOp: null, rev: nextRev })
              .where(eq(sessionQuotaScopeTable.scope, args.scope))
              .run();
          }
          outcome = { state: "claimed", generation: scopeRow.generation };
          shouldDrain = true;
        }
      }

      this.#recordControlAuditTx(client, {
        actor: args.actor,
        key: args.key,
        digest,
        scope: args.scope,
        generation: scopeRow.generation,
        verb: "probe",
        reason: args.reason,
        result: outcome,
        outcomeLabel: outcome.state,
        at: now,
      });

      return { result: outcome, shouldDrain };
    });

    if (out.shouldDrain) {
      this.drain();
    }
    void this.flushOutbox();
    this.#notifyListeners({ scopes: [args.scope], ops: [] });
    return out.result;
  }

  /**
   * Privileged operator hold release (`session.pool.release`):
   * Accepts verified remediation evidence, transitions `"held"` -> `"half-open"` (or `"gated"` if a
   * timed provider floor is still active — never bypasses timed floors!), bumping generation + auditing.
   */
  releaseScopeHold(args: {
    readonly actor: string;
    readonly scope: string;
    readonly expectedGeneration: number;
    readonly key: string;
    readonly reason: string;
    readonly evidenceRef: string;
  }): { readonly state: PoolGate; readonly generation: number } {
    const now = this.now();
    const digest = sha256Hex({
      verb: "release",
      scope: args.scope,
      expectedGeneration: args.expectedGeneration,
      reason: args.reason,
      evidenceRef: args.evidenceRef,
    });

    const out = this.#deps.transaction((client) => {
      this.ensureConfiguredScopes(client);
      const prev = this.#checkControlIdempotencyTx<{ state: PoolGate; generation: number }>(
        client,
        args.actor,
        args.key,
        digest,
      );
      if (prev !== undefined) return prev;

      const scopeRow = client
        .select()
        .from(sessionQuotaScopeTable)
        .where(eq(sessionQuotaScopeTable.scope, args.scope))
        .get();
      if (scopeRow === undefined) {
        throw new CallError({ code: "NOT_FOUND", retryable: false, message: `quota scope "${args.scope}" not found` });
      }
      if (scopeRow.generation !== args.expectedGeneration) {
        throw new CallError({
          code: "REVISION",
          retryable: true,
          currentRev: scopeRow.generation + 1,
          message: `scope "${args.scope}" generation changed (expected ${String(args.expectedGeneration)}, actual ${String(scopeRow.generation)})`,
        });
      }
      if (scopeRow.gate !== "held") {
        throw new CallError({
          code: "INVALID",
          retryable: false,
          message: `scope "${args.scope}" is in gate "${scopeRow.gate}", not under an operator hold`,
        });
      }

      // Preserve any timed provider floor if still in the future!
      const nextGate: PoolGate = scopeRow.untilMs !== null && now < scopeRow.untilMs ? "gated" : "half-open";
      const nextGen = scopeRow.generation + 1;
      const nextRev = scopeRow.rev + 1;
      client
        .update(sessionQuotaScopeTable)
        .set({
          gate: nextGate,
          probeOp: null,
          generation: nextGen,
          rev: nextRev,
        })
        .where(eq(sessionQuotaScopeTable.scope, args.scope))
        .run();

      const result = { state: nextGate, generation: nextGen };
      this.#recordControlAuditTx(client, {
        actor: args.actor,
        key: args.key,
        digest,
        scope: args.scope,
        generation: nextGen,
        verb: "release",
        reason: args.reason,
        evidenceRef: args.evidenceRef,
        result,
        outcomeLabel: nextGate,
        at: now,
      });

      const activeCounts = this.#activeCountsByScopeTx(client, now);
      this.#emitPoolChangedTx(client, args.scope, now, activeCounts.get(args.scope) ?? 0);
      return result;
    });

    this.drain();
    void this.flushOutbox();
    this.#notifyListeners({ scopes: [args.scope], ops: [] });
    return out;
  }

  /**
   * Owner-only audited resolution of an `uncertain` operation (`session.operation.resolve`):
   * - `attach`: verify receipt evidence and settle `succeeded` (freeing charge).
   * - `absent`: certify provider absence and requeue cleanly within policy (freeing charge).
   * - `abandon`: certify stop/abandonment and settle `failed` (freeing charge).
   */
  resolveUncertain(args: {
    readonly actor: string;
    readonly operation: string;
    readonly key: string;
    readonly reason: string;
    readonly expectedRev: number;
    readonly evidenceRef: string;
    readonly decision: OperationResolveDecision;
  }): { readonly state: OperationState; readonly revision: number } {
    const now = this.now();
    const digest = sha256Hex({
      verb: "resolve",
      operation: args.operation,
      expectedRev: args.expectedRev,
      evidenceRef: args.evidenceRef,
      decision: args.decision,
      reason: args.reason,
    });

    const resolvedScopes: string[] = [];
    const out = this.#deps.transaction((client) => {
      const prev = this.#checkControlIdempotencyTx<{ state: OperationState; revision: number }>(
        client,
        args.actor,
        args.key,
        digest,
      );
      if (prev !== undefined) return prev;

      const row = client
        .select()
        .from(sessionOperationTable)
        .where(eq(sessionOperationTable.op, args.operation))
        .get();
      if (row === undefined) {
        throw new CallError({ code: "NOT_FOUND", retryable: false, message: `operation "${args.operation}" not found` });
      }
      if (row.rev !== args.expectedRev) {
        throw new CallError({
          code: "REVISION",
          retryable: true,
          currentRev: row.rev,
          message: `operation "${args.operation}" revision changed (expected ${String(args.expectedRev)}, actual ${String(row.rev)})`,
        });
      }
      if (row.state !== "uncertain") {
        throw new CallError({
          code: "INVALID",
          retryable: false,
          message: `operation "${args.operation}" is "${row.state}", not uncertain`,
        });
      }

      const route = JSON.parse(row.route) as RouteSnapshot;
      const nextRev = row.rev + 1;
      this.#releaseChargesAndProbeTx(client, row.op, now);

      let nextState: OperationState;
      if (args.decision === "attach") {
        nextState = "succeeded";
        client
          .update(sessionOperationTable)
          .set({ state: nextState, phase: "done", due: null, reason: args.reason, rev: nextRev })
          .where(eq(sessionOperationTable.op, row.op))
          .run();
        if (row.attempt > 0) {
          client
            .update(sessionAttemptTable)
            .set({ state: "succeeded", receiptRef: args.evidenceRef, ended: now })
            .where(and(eq(sessionAttemptTable.op, row.op), eq(sessionAttemptTable.n, row.attempt)))
            .run();
        }
        const milestone = (row.untilMilestone as OperationMilestone | null) ?? "settled";
        const stored = this.storePayload(client, "result", { resolved: "attached", evidenceRef: args.evidenceRef }, now);
        this.#recordMilestoneResultTx(client, row.op, milestone, stored, nextRev, now, "ok");
      } else if (args.decision === "absent") {
        nextState = "queued";
        client
          .update(sessionOperationTable)
          .set({ state: nextState, phase: "queued", due: now, reason: args.reason, rev: nextRev })
          .where(eq(sessionOperationTable.op, row.op))
          .run();
        if (row.attempt > 0) {
          client
            .update(sessionAttemptTable)
            .set({ state: "failed", delivery: "not-sent", ended: now })
            .where(and(eq(sessionAttemptTable.op, row.op), eq(sessionAttemptTable.n, row.attempt)))
            .run();
        }
        client
          .insert(sessionQueueTable)
          .values({
            op: row.op,
            sessionOrder: row.sessionOrder,
            eligibleAt: now,
            routeHash: route.policyHash,
          })
          .onConflictDoUpdate({
            target: sessionQueueTable.op,
            set: { eligibleAt: now, routeHash: route.policyHash },
          })
          .run();
      } else {
        nextState = "failed";
        client
          .update(sessionOperationTable)
          .set({ state: nextState, phase: "done", due: null, reason: args.reason, rev: nextRev })
          .where(eq(sessionOperationTable.op, row.op))
          .run();
        if (row.attempt > 0) {
          client
            .update(sessionAttemptTable)
            .set({ state: "failed", delivery: "unknown", ended: now })
            .where(and(eq(sessionAttemptTable.op, row.op), eq(sessionAttemptTable.n, row.attempt)))
            .run();
        }
        const milestone = row.untilMilestone as OperationMilestone | null;
        if (milestone !== null) {
          const errStored = this.storePayload(client, "error", {
            code: "UNAVAILABLE",
            message: args.reason,
            retryable: false,
            effectPossible: true,
          } satisfies StoredOperationError, now);
          this.#recordMilestoneResultTx(client, row.op, milestone, errStored, nextRev, now, "error");
        }
      }

      this.enqueueOutbox(client, row.op, nextRev, SessionAdmissionChanged, {
        op: row.op,
        attempt: row.attempt,
        state: nextState,
        scopeIds: [...route.scopes],
        reason: `resolved:${args.decision}`,
        fence: nextRev,
      });
      this.enqueueOutbox(client, row.op, nextRev, SessionRetryChanged, {
        op: row.op,
        attempt: row.attempt,
        class: "none",
        state: "reconciled",
        ordinal: row.attempt,
        originKind: row.originKind as OriginKind,
      });

      const result = { state: nextState, revision: nextRev };
      this.#recordControlAuditTx(client, {
        actor: args.actor,
        key: args.key,
        digest,
        scope: route.scopes[0] ?? `pool:${route.pool}`,
        generation: nextRev,
        verb: "resolve",
        reason: args.reason,
        evidenceRef: args.evidenceRef,
        result,
        outcomeLabel: `${args.decision}:${nextState}`,
        at: now,
      });

      const activeCounts = this.#activeCountsByScopeTx(client, now);
      for (const scopeId of route.scopes) {
        resolvedScopes.push(scopeId);
        this.#emitPoolChangedTx(client, scopeId, now, activeCounts.get(scopeId) ?? 0);
      }

      return result;
    });

    this.drain();
    void this.flushOutbox();
    this.#notifyListeners({ scopes: resolvedScopes, ops: [args.operation] });
    return out;
  }

  /** Persist durable structured-ask metadata (native `control.ask` and emulated `submit-answer`). */
  upsertQuestion(args: {
    readonly op: string;
    readonly nonce: string;
    readonly schema: unknown;
    readonly prompt: unknown;
    readonly mode: "native" | "emulated";
  }): void {
    const now = this.now();
    this.#deps.transaction((client) => {
      const schemaStored = this.storePayload(client, "ask-schema", args.schema, now);
      const promptStored = this.storePayload(client, "ask-prompt", args.prompt, now);
      client
        .insert(sessionQuestionTable)
        .values({
          op: args.op,
          nonce: args.nonce,
          schemaRef: schemaStored.ref,
          promptRef: promptStored.ref,
          mode: args.mode,
          answerRef: null,
        })
        .onConflictDoNothing()
        .run();
    });
  }

  /** Durably record a validated ask answer BEFORE resolving the caller or acknowledging `submit-answer`. */
  recordQuestionAnswer(nonceOrOp: string, answer: unknown): { readonly op: string; readonly answerRef: string } | undefined {
    const now = this.now();
    return this.#deps.transaction((client) => {
      const row =
        client.select().from(sessionQuestionTable).where(eq(sessionQuestionTable.nonce, nonceOrOp)).get() ??
        client.select().from(sessionQuestionTable).where(eq(sessionQuestionTable.op, nonceOrOp)).get();
      if (row === undefined) return undefined;
      if (row.answerRef !== null) {
        return { op: row.op, answerRef: row.answerRef };
      }
      const stored = this.storePayload(client, "ask-answer", answer, now);
      client
        .update(sessionQuestionTable)
        .set({ answerRef: stored.ref })
        .where(eq(sessionQuestionTable.op, row.op))
        .run();
      return { op: row.op, answerRef: stored.ref };
    });
  }

  /** Read a previously stored structured ask answer (for crash recovery / replay deduplication). */
  readQuestionAnswer(nonceOrOp: string): { readonly op: string; readonly nonce: string; readonly answer?: unknown } | undefined {
    const db = this.#deps.db();
    if (db === undefined) return undefined;
    const row =
      db.select().from(sessionQuestionTable).where(eq(sessionQuestionTable.nonce, nonceOrOp)).get() ??
      db.select().from(sessionQuestionTable).where(eq(sessionQuestionTable.op, nonceOrOp)).get();
    if (row === undefined) return undefined;
    const answer = row.answerRef === null ? undefined : this.readPayload(db, row.answerRef);
    return { op: row.op, nonce: row.nonce, ...(answer === undefined ? {} : { answer }) };
  }

  /** Increment durable validation repair counter independently of transport retry budget. */
  incrementValidationRepair(op: string): number {
    return this.#deps.transaction((client) => {
      const row = client
        .select({ validation: sessionOperationTable.validation })
        .from(sessionOperationTable)
        .where(eq(sessionOperationTable.op, op))
        .get();
      if (row === undefined) return 0;
      const next = row.validation + 1;
      client
        .update(sessionOperationTable)
        .set({ validation: next })
        .where(eq(sessionOperationTable.op, op))
        .run();
      return next;
    });
  }

  /** Read one operation row by id (for `session.operation.get` and internal lookup). */
  getOperation(op: string) {
    const db = this.#deps.db();
    if (db === undefined) return undefined;
    return db.select().from(sessionOperationTable).where(eq(sessionOperationTable.op, op)).get();
  }

  /** Look up an operation by `(session, clientKey)` or `op` (so pending handles are recognized before turn start!). */
  findOperationForHandle(session: SessionRef, operation: string) {
    const db = this.#deps.db();
    if (db === undefined) return undefined;
    const compositeKey = `${session}\0${operation}`;
    return (
      db
        .select()
        .from(sessionOperationTable)
        .where(and(eq(sessionOperationTable.op, operation), eq(sessionOperationTable.session, session)))
        .get() ??
      db
        .select()
        .from(sessionOperationTable)
        .where(and(eq(sessionOperationTable.clientKey, compositeKey), eq(sessionOperationTable.session, session)))
        .get() ??
      db
        .select()
        .from(sessionOperationTable)
        .where(and(eq(sessionOperationTable.clientKey, operation), eq(sessionOperationTable.session, session)))
        .get() ??
      db.select().from(sessionOperationTable).where(eq(sessionOperationTable.op, operation)).get()
    );
  }

  /** Check whether a session currently has an unresolved operation (queued, running, retrying, uncertain). */
  hasUnresolvedForSession(session: SessionRef): boolean {
    const db = this.#deps.db();
    if (db === undefined) return false;
    const row = db
      .select({ op: sessionOperationTable.op })
      .from(sessionOperationTable)
      .where(
        and(
          eq(sessionOperationTable.session, session),
          inArray(sessionOperationTable.state, [...UNRESOLVED_STATES]),
        ),
      )
      .get();
    return row !== undefined;
  }

  /**
   * Check whether a session has work that has not settled: prepared or queued intent, an admitted
   * reservation, a dispatch or turn in flight, a scheduled retry (`retry_due`, the phase the ledger
   * calls `waiting-retry` — there is no separate `waiting` state), a cancellation being confirmed,
   * or an `uncertain` delivery still to be reconciled with the harness. A warm process that such
   * work waits on is never evicted: the outcome of a queued or uncertain turn can only be settled
   * against the process that holds it.
   */
  hasPendingWorkForSession(session: SessionRef): boolean {
    const db = this.#deps.db();
    if (db === undefined) return false;
    const row = db
      .select({ op: sessionOperationTable.op })
      .from(sessionOperationTable)
      .where(
        and(
          eq(sessionOperationTable.session, session),
          inArray(sessionOperationTable.state, [...UNRESOLVED_STATES]),
        ),
      )
      .get();
    return row !== undefined;
  }

  /**
   * Check whether a live steer (`into: "turn"`) can safely borrow the currently running attempt's
   * exact route and lease (Section 2.2: "Bypass only with proof that the adapter inserts into the
   * exact running attempt, same route and lease. No bypass for a merely busy session.").
   */
  canBorrowRunningAttempt(session: SessionRef, route: RouteSnapshot): { readonly op: string; readonly attempt: number } | undefined {
    const db = this.#deps.db();
    if (db === undefined) return undefined;
    const running = db
      .select()
      .from(sessionOperationTable)
      .where(and(eq(sessionOperationTable.session, session), eq(sessionOperationTable.state, "running")))
      .get();
    if (running === undefined) return undefined;
    const activeRoute = JSON.parse(running.route) as RouteSnapshot;
    if (
      activeRoute.pool !== route.pool ||
      activeRoute.lane !== route.lane ||
      activeRoute.accountEpoch !== route.accountEpoch
    ) {
      return undefined;
    }
    const charge = db
      .select({ op: sessionChargeTable.op })
      .from(sessionChargeTable)
      .where(and(eq(sessionChargeTable.op, running.op), eq(sessionChargeTable.n, running.attempt)))
      .get();
    if (charge === undefined) return undefined;
    return { op: running.op, attempt: running.attempt };
  }

  // -------------------------------------------------------------------------
  // Private transactional helpers
  // -------------------------------------------------------------------------

  #allGatingScopesFor(client: DrizzleDb, route: RouteSnapshot): string[] {
    const scopes = [...route.scopes];
    const overloadScope = smoothingScopeId(route.pool, route.accountEpoch, "overload", route.modelFamily);
    const transientScope = smoothingScopeId(route.pool, route.accountEpoch, "transient", route.modelFamily);
    for (const candidate of [overloadScope, transientScope]) {
      const exists = client
        .select({ scope: sessionQuotaScopeTable.scope })
        .from(sessionQuotaScopeTable)
        .where(and(eq(sessionQuotaScopeTable.scope, candidate), ne(sessionQuotaScopeTable.gate, "open")))
        .get();
      if (exists !== undefined) scopes.push(candidate);
    }
    return scopes;
  }

  #activeCountsByScopeTx(client: DrizzleDb, now: number): Map<string, number> {
    return this.#activeScopeStateTx(client, now).counts;
  }

  #activeScopeStateTx(client: DrizzleDb, now: number): {
    readonly counts: Map<string, number>;
    readonly holders: Map<string, Set<string>>;
  } {
    const counts = new Map<string, number>();
    const holders = new Map<string, Set<string>>();
    const chargedSessions = new Set<string>();

    const charges = client
      .select({
        op: sessionChargeTable.op,
        n: sessionChargeTable.n,
        scope: sessionChargeTable.scope,
        expires: sessionChargeTable.expires,
      })
      .from(sessionChargeTable)
      .all();

    // Count distinct `(session ?? op)` per scope so one session never double-charges a scope.
    const opSessions = new Map<string, string | null>();

    for (const c of charges) {
      if (c.expires !== null && c.expires <= now) continue;
      if (!opSessions.has(c.op)) {
        const s =
          client
            .select({ session: sessionOperationTable.session })
            .from(sessionOperationTable)
            .where(eq(sessionOperationTable.op, c.op))
            .get()?.session ?? null;
        opSessions.set(c.op, s);
        if (s !== null) chargedSessions.add(s);
      }
      const identity = opSessions.get(c.op) ?? `${c.op}#${String(c.n)}`;
      let set = holders.get(c.scope);
      if (set === undefined) {
        set = new Set();
        holders.set(c.scope, set);
      }
      set.add(identity);
    }

    // Add reconciled live DB turns on sessions that lack a `session_charge` row (zero double-counting).
    const legacy = this.#deps.legacyRunningSessions?.() ?? [];
    for (const item of legacy) {
      if (chargedSessions.has(item.session)) continue;
      chargedSessions.add(item.session);
      for (const scopeId of item.route.scopes) {
        let set = holders.get(scopeId);
        if (set === undefined) {
          set = new Set();
          holders.set(scopeId, set);
        }
        set.add(item.session);
      }
    }

    for (const [scope, set] of holders) {
      counts.set(scope, set.size);
    }

    return { counts, holders };
  }

  #sessionHeadOrderTx(client: DrizzleDb): Map<string, number> {
    const heads = new Map<string, number>();
    // Later turns cannot leapfrog queued, reserved, dispatching, sleeping retries (`retry_due`),
    // cancelling, or uncertain operations on the same session.
    const blockingStates: OperationState[] = [
      "prepared",
      "queued",
      "reserved",
      "dispatching",
      "retry_due",
      "cancelling",
      "uncertain",
    ];
    const rows = client
      .select({
        session: sessionOperationTable.session,
        minOrder: sql<number>`min(session_order)`,
      })
      .from(sessionOperationTable)
      .where(inArray(sessionOperationTable.state, blockingStates))
      .groupBy(sessionOperationTable.session)
      .all();
    for (const r of rows) {
      if (r.session !== null && r.minOrder !== null) {
        heads.set(r.session, r.minOrder);
      }
    }
    return heads;
  }

  #reclaimExpiredReservationsTx(client: DrizzleDb, now: number): { readonly ops: string[]; readonly scopes: string[] } {
    const expired = client
      .select({ op: sessionChargeTable.op })
      .from(sessionChargeTable)
      .where(lte(sessionChargeTable.expires, now))
      .all();
    const seenOps = new Set<string>();
    const ops: string[] = [];
    const scopes: string[] = [];
    for (const row of expired) {
      if (seenOps.has(row.op)) continue;
      seenOps.add(row.op);
      const op = client.select().from(sessionOperationTable).where(eq(sessionOperationTable.op, row.op)).get();
      if (op === undefined || op.state !== "reserved") {
        // Clean up any stray expired charge on non-reserved op.
        client.delete(sessionChargeTable).where(and(eq(sessionChargeTable.op, row.op), lte(sessionChargeTable.expires, now))).run();
        continue;
      }
      const route = JSON.parse(op.route) as RouteSnapshot;
      this.#returnReservedToQueueTx(client, op, route, now, "reservation-expired");
      ops.push(op.op);
      scopes.push(...route.scopes);
    }
    return { ops, scopes };
  }

  #returnReservedToQueueTx(
    client: DrizzleDb,
    op: typeof sessionOperationTable.$inferSelect,
    route: RouteSnapshot,
    now: number,
    reason: string,
  ): void {
    this.#releaseChargesAndProbeTx(client, op.op, now);
    const nextRev = op.rev + 1;
    client
      .update(sessionOperationTable)
      .set({ state: "queued", phase: "queued", rev: nextRev })
      .where(eq(sessionOperationTable.op, op.op))
      .run();
    if (op.attempt > 0) {
      client
        .update(sessionAttemptTable)
        .set({ state: "cancelled", delivery: "not-sent", ended: now })
        .where(and(eq(sessionAttemptTable.op, op.op), eq(sessionAttemptTable.n, op.attempt)))
        .run();
    }
    client
      .insert(sessionQueueTable)
      .values({
        op: op.op,
        sessionOrder: op.sessionOrder,
        eligibleAt: now,
        routeHash: route.policyHash,
      })
      .onConflictDoNothing()
      .run();
    this.enqueueOutbox(client, op.op, nextRev, SessionAdmissionChanged, {
      op: op.op,
      attempt: op.attempt,
      state: "queued",
      scopeIds: [...route.scopes],
      reason,
      eligibleAt: now,
      fence: nextRev,
    });
  }

  #claimProbeIfNeededTx(client: DrizzleDb, scopeId: string, opId: string, now: number): void {
    const scopeRow = client
      .select()
      .from(sessionQuotaScopeTable)
      .where(eq(sessionQuotaScopeTable.scope, scopeId))
      .get();
    if (scopeRow === undefined) return;
    if (scopeRow.gate === "gated" && (scopeRow.untilMs === null || now >= scopeRow.untilMs)) {
      client
        .update(sessionQuotaScopeTable)
        .set({ gate: "half-open", probeOp: opId, rev: scopeRow.rev + 1 })
        .where(eq(sessionQuotaScopeTable.scope, scopeId))
        .run();
      this.#activeProbeOps.add(opId);
    } else if (scopeRow.gate === "half-open" && scopeRow.probeOp === null) {
      client
        .update(sessionQuotaScopeTable)
        .set({ probeOp: opId, rev: scopeRow.rev + 1 })
        .where(eq(sessionQuotaScopeTable.scope, scopeId))
        .run();
      this.#activeProbeOps.add(opId);
    }
  }

  #applyGateUpdateTx(client: DrizzleDb, update: GateUpdate, attemptRef: string, now: number): number {
    const existing = client
      .select()
      .from(sessionQuotaScopeTable)
      .where(eq(sessionQuotaScopeTable.scope, update.scope))
      .get();

    const nextGen = existing === undefined ? 1 : update.bumpGeneration ? existing.generation + 1 : existing.generation;
    const nextStreak = existing === undefined ? (update.incrementStreak ? 1 : 0) : update.incrementStreak ? existing.streak + 1 : existing.streak;
    const nextRev = existing === undefined ? 1 : existing.rev + 1;
    // Preserve an existing operator hold unless explicitly released via `session.pool.release`.
    const effectiveGate: PoolGate = existing?.gate === "held" ? "held" : update.gate;
    const effectiveUntil =
      update.untilMs === undefined
        ? existing?.untilMs ?? null
        : existing?.untilMs != null
          ? Math.max(existing.untilMs, update.untilMs)
          : update.untilMs;

    const observationPayload: PoolObservation = {
      kind: update.observationKind,
      source: update.source,
      confidence: update.confidence,
      observedAt: update.observedAt,
      ...(update.resetAtMs === undefined ? {} : { resetAtMs: update.resetAtMs }),
      ...(update.remaining === undefined ? {} : { remaining: update.remaining }),
      ...(update.unit === undefined ? {} : { unit: update.unit }),
      ...(update.marginMs === undefined ? {} : { marginMs: update.marginMs }),
    };

    if (existing === undefined) {
      client
        .insert(sessionQuotaScopeTable)
        .values({
          scope: update.scope,
          pool: update.pool,
          epoch: update.epoch,
          kind: update.kind,
          gate: effectiveGate,
          untilMs: effectiveUntil,
          generation: nextGen,
          probeOp: null,
          streak: nextStreak,
          source: update.source,
          observedAt: update.observedAt,
          observation: JSON.stringify(observationPayload),
          rev: nextRev,
        })
        .run();
    } else {
      client
        .update(sessionQuotaScopeTable)
        .set({
          epoch: update.epoch,
          gate: effectiveGate,
          untilMs: effectiveUntil,
          generation: nextGen,
          probeOp: null,
          streak: nextStreak,
          source: update.source,
          observedAt: update.observedAt,
          observation: JSON.stringify(observationPayload),
          rev: nextRev,
        })
        .where(eq(sessionQuotaScopeTable.scope, update.scope))
        .run();
    }

    this.enqueueOutbox(client, update.scope, nextRev, SessionProviderObserved, {
      pool: update.pool,
      scope: update.scope,
      attemptRef,
      kind: update.observationKind,
      observedAt: update.observedAt,
      ...(update.resetAtMs === undefined ? {} : { resetAtMs: update.resetAtMs }),
      ...(update.remaining === undefined ? {} : { remaining: update.remaining }),
      ...(update.unit === undefined ? {} : { unit: update.unit }),
      confidence: update.confidence,
    });

    const activeCounts = this.#activeCountsByScopeTx(client, now);
    this.#emitPoolChangedTx(client, update.scope, now, activeCounts.get(update.scope) ?? 0);
    return nextGen;
  }

  #releaseChargesAndProbeTx(client: DrizzleDb, opId: string, now: number): void {
    client.delete(sessionChargeTable).where(eq(sessionChargeTable.op, opId)).run();
    this.#releaseProbeOnlyTx(client, opId, now);
  }

  #releaseProbeOnlyTx(client: DrizzleDb, opId: string, now: number): void {
    const probed = client
      .select()
      .from(sessionQuotaScopeTable)
      .where(eq(sessionQuotaScopeTable.probeOp, opId))
      .all();
    for (const s of probed) {
      // Bounded release delay prevents probe thrash while leaving unrelated gates intact.
      const nextUntil = s.gate === "half-open" ? Math.max(s.untilMs ?? 0, now + PROBE_RELEASE_GRACE_MS) : s.untilMs;
      client
        .update(sessionQuotaScopeTable)
        .set({
          probeOp: null,
          ...(s.gate === "half-open" ? { gate: "gated", untilMs: nextUntil } : {}),
          rev: s.rev + 1,
        })
        .where(eq(sessionQuotaScopeTable.scope, s.scope))
        .run();
    }
  }

  #markCancelledTx(
    client: DrizzleDb,
    row: typeof sessionOperationTable.$inferSelect,
    reason: string,
    now: number,
  ): void {
    this.#releaseChargesAndProbeTx(client, row.op, now);
    client.delete(sessionQueueTable).where(eq(sessionQueueTable.op, row.op)).run();
    const nextRev = row.rev + 1;
    const route = JSON.parse(row.route) as RouteSnapshot;
    client
      .update(sessionOperationTable)
      .set({
        state: "cancelled",
        phase: "done",
        due: null,
        cancelAt: row.cancelAt ?? now,
        reason,
        rev: nextRev,
      })
      .where(eq(sessionOperationTable.op, row.op))
      .run();
    if (row.attempt > 0) {
      client
        .update(sessionAttemptTable)
        .set({ state: "cancelled", ended: now })
        .where(and(eq(sessionAttemptTable.op, row.op), eq(sessionAttemptTable.n, row.attempt)))
        .run();
    }
    // Cancel any pending retry plan.
    const pendingPlan = client
      .select()
      .from(sessionRetryPlanTable)
      .where(
        and(
          eq(sessionRetryPlanTable.op, row.op),
          inArray(sessionRetryPlanTable.state, ["scheduled", "eligible", "admitted"]),
        ),
      )
      .get();
    if (pendingPlan !== undefined) {
      client
        .update(sessionRetryPlanTable)
        .set({ state: "cancelled" })
        .where(
          and(
            eq(sessionRetryPlanTable.op, row.op),
            eq(sessionRetryPlanTable.failedAttempt, pendingPlan.failedAttempt),
          ),
        )
        .run();
      this.enqueueOutbox(client, row.op, nextRev, SessionRetryChanged, {
        op: row.op,
        attempt: row.attempt,
        class: pendingPlan.class as RetryClass,
        state: "cancelled" as RetryState,
        ordinal: pendingPlan.ordinal,
        originKind: row.originKind as OriginKind,
      });
    }
    this.enqueueOutbox(client, row.op, nextRev, SessionOperationCancelled, {
      op: row.op,
      attempt: row.attempt,
      reason,
      ...(row.session === null ? {} : { session: row.session }),
    });
    this.enqueueOutbox(client, row.op, nextRev, SessionAdmissionChanged, {
      op: row.op,
      attempt: row.attempt,
      state: "cancelled",
      scopeIds: [...route.scopes],
      reason,
      fence: nextRev,
    });
    const milestone = row.untilMilestone as OperationMilestone | null;
    if (milestone !== null) {
      const errStored = this.storePayload(client, "error", {
        code: "CANCELLED",
        message: reason,
        retryable: false,
        effectPossible: false,
      } satisfies StoredOperationError, now);
      this.#recordMilestoneResultTx(client, row.op, milestone, errStored, nextRev, now, "cancelled");
    }
    const activeCounts = this.#activeCountsByScopeTx(client, now);
    for (const scopeId of route.scopes) {
      this.#emitPoolChangedTx(client, scopeId, now, activeCounts.get(scopeId) ?? 0);
    }
  }

  #markExpiredTx(client: DrizzleDb, row: typeof sessionOperationTable.$inferSelect, now: number): void {
    this.#releaseChargesAndProbeTx(client, row.op, now);
    client.delete(sessionQueueTable).where(eq(sessionQueueTable.op, row.op)).run();
    const nextRev = row.rev + 1;
    const route = JSON.parse(row.route) as RouteSnapshot;
    const reason = "operation deadline exceeded";
    client
      .update(sessionOperationTable)
      .set({ state: "expired", phase: "done", due: null, reason, rev: nextRev })
      .where(eq(sessionOperationTable.op, row.op))
      .run();
    client
      .update(sessionRetryPlanTable)
      .set({ state: "exhausted" })
      .where(and(eq(sessionRetryPlanTable.op, row.op), inArray(sessionRetryPlanTable.state, ["scheduled", "eligible"])))
      .run();
    this.enqueueOutbox(client, row.op, nextRev, SessionAdmissionChanged, {
      op: row.op,
      attempt: row.attempt,
      state: "expired",
      scopeIds: [...route.scopes],
      reason,
      fence: nextRev,
    });
    const milestone = row.untilMilestone as OperationMilestone | null;
    if (milestone !== null) {
      const errStored = this.storePayload(client, "error", {
        code: "LIMIT",
        message: reason,
        retryable: false,
        effectPossible: false,
      } satisfies StoredOperationError, now);
      this.#recordMilestoneResultTx(client, row.op, milestone, errStored, nextRev, now, "error");
    }
  }

  #recordMilestoneResultTx(
    client: DrizzleDb,
    op: string,
    milestone: OperationMilestone,
    stored: { ref: string; digest: string },
    rev: number,
    at: number,
    outcome: "ok" | "error" | "cancelled" | "uncertain",
  ): void {
    client
      .insert(sessionResultTable)
      .values({
        op,
        milestone,
        digest: stored.digest,
        resultRef: stored.ref,
        at,
        ackAt: null,
      })
      .onConflictDoNothing()
      .run();
    this.enqueueOutbox(
      client,
      op,
      rev,
      SessionOperationReady,
      {
        op,
        milestone,
        resultRef: stored.ref,
        digest: stored.digest,
        outcome,
      },
      milestone,
    );
  }

  #shouldEmitAdmissionEvents(policy: StoredOperationPolicy | undefined, route: RouteSnapshot): boolean {
    if (this.#deps.policy.hasQuotas) return true;
    if (route.unbounded !== true) return true;
    if (policy?.driverMode === "background") return true;
    return false;
  }

  #emitPoolChangedTx(client: DrizzleDb, scopeId: string, now: number, active: number): void {
    const scopeRow = client
      .select()
      .from(sessionQuotaScopeTable)
      .where(eq(sessionQuotaScopeTable.scope, scopeId))
      .get();
    if (scopeRow === undefined) return;
    const cap = this.#deps.policy.scopeOf(scopeId)?.cap;
    const queued = this.#queuedCountForScopeTx(client, scopeId);
    if (
      !this.#deps.policy.hasQuotas &&
      cap === undefined &&
      scopeRow.gate === "open" &&
      scopeRow.generation === 0 &&
      scopeRow.streak === 0 &&
      queued === 0
    ) {
      return;
    }
    this.enqueueOutbox(client, scopeId, scopeRow.rev, SessionPoolChanged, {
      pool: scopeRow.pool,
      scope: scopeRow.scope,
      gate: scopeRow.gate as PoolGate,
      ...(scopeRow.untilMs === null ? {} : { untilMs: scopeRow.untilMs }),
      ...(scopeRow.source === null ? {} : { source: scopeRow.source }),
      generation: scopeRow.generation,
      active,
      queued,
      ...(cap === undefined ? {} : { cap }),
      asOf: now,
    });
  }

  #queuedCountForScopeTx(client: DrizzleDb, scopeId: string): number {
    const queuedOps = client
      .select({ route: sessionOperationTable.route })
      .from(sessionOperationTable)
      .where(inArray(sessionOperationTable.state, ["queued", "retry_due"]))
      .all();
    let count = 0;
    for (const row of queuedOps) {
      const route = JSON.parse(row.route) as RouteSnapshot;
      if (route.scopes.includes(scopeId)) count += 1;
    }
    return count;
  }

  #hasEligibleWorkForScopeTx(client: DrizzleDb, scopeId: string, now: number): boolean {
    const tickets = client
      .select({ op: sessionQueueTable.op })
      .from(sessionQueueTable)
      .where(lte(sessionQueueTable.eligibleAt, now))
      .all();
    for (const t of tickets) {
      const op = client.select().from(sessionOperationTable).where(eq(sessionOperationTable.op, t.op)).get();
      if (op === undefined || op.state !== "queued") continue;
      const route = JSON.parse(op.route) as RouteSnapshot;
      if (this.#allGatingScopesFor(client, route).includes(scopeId)) return true;
    }
    const dueRetries = client
      .select()
      .from(sessionOperationTable)
      .where(and(eq(sessionOperationTable.state, "retry_due"), lte(sessionOperationTable.due, now)))
      .all();
    for (const op of dueRetries) {
      const route = JSON.parse(op.route) as RouteSnapshot;
      if (this.#allGatingScopesFor(client, route).includes(scopeId)) return true;
    }
    return false;
  }

  #checkControlIdempotencyTx<T>(
    client: DrizzleDb,
    actor: string,
    key: string,
    digest: string,
  ): T | undefined {
    const existing = client
      .select()
      .from(sessionPoolControlTable)
      .where(and(eq(sessionPoolControlTable.actor, actor), eq(sessionPoolControlTable.key, key)))
      .get();
    if (existing === undefined) return undefined;
    if (existing.digest !== digest) {
      throw new CallError({
        code: "IDEMPOTENCY",
        retryable: false,
        message: `control key "${key}" was already used with different arguments`,
      });
    }
    return JSON.parse(existing.result) as T;
  }

  #recordControlAuditTx(
    client: DrizzleDb,
    args: {
      readonly actor: string;
      readonly key: string;
      readonly digest: string;
      readonly scope: string;
      readonly generation: number;
      readonly verb: "probe" | "release" | "resolve";
      readonly reason: string;
      readonly evidenceRef?: string;
      readonly result: unknown;
      readonly outcomeLabel: string;
      readonly at: number;
    },
  ): void {
    client
      .insert(sessionPoolControlTable)
      .values({
        actor: args.actor,
        key: args.key,
        digest: args.digest,
        scope: args.scope,
        generation: args.generation,
        verb: args.verb,
        reason: args.reason,
        evidenceRef: args.evidenceRef ?? null,
        result: JSON.stringify(args.result),
        at: args.at,
      })
      .run();
    const auditRev = this.currentRev() + 1;
    this.#globalRev = auditRev;
    this.enqueueOutbox(client, `control:${args.scope}`, auditRev, SessionPoolControlled, {
      scope: args.scope,
      generation: args.generation,
      verb: args.verb,
      actorRef: args.actor,
      ...(args.evidenceRef === undefined ? {} : { evidenceRef: args.evidenceRef }),
      outcome: args.outcomeLabel,
    }, args.key);
  }

  /** Compute the nearest future deadline across retries, queue tickets, cooling scopes, and reservations. */
  nextWakeAt(): number | undefined {
    const db = this.#deps.db();
    if (db === undefined) return undefined;
    const now = this.now();
    const candidates: number[] = [];

    const retryDue = db
      .select({ m: sql<number | null>`min(due)` })
      .from(sessionOperationTable)
      .where(and(eq(sessionOperationTable.state, "retry_due"), gt(sessionOperationTable.due, now)))
      .get()?.m;
    if (retryDue !== null && retryDue !== undefined) candidates.push(retryDue);

    const queueDue = db
      .select({ m: sql<number | null>`min(eligible_at)` })
      .from(sessionQueueTable)
      .where(gt(sessionQueueTable.eligibleAt, now))
      .get()?.m;
    if (queueDue !== null && queueDue !== undefined) candidates.push(queueDue);

    const scopeDue = db
      .select({ m: sql<number | null>`min(until_ms)` })
      .from(sessionQuotaScopeTable)
      .where(and(eq(sessionQuotaScopeTable.gate, "gated"), gt(sessionQuotaScopeTable.untilMs, now)))
      .get()?.m;
    if (scopeDue !== null && scopeDue !== undefined) candidates.push(scopeDue);

    const leaseDue = db
      .select({ m: sql<number | null>`min(expires)` })
      .from(sessionChargeTable)
      .where(gt(sessionChargeTable.expires, now))
      .get()?.m;
    if (leaseDue !== null && leaseDue !== undefined) candidates.push(leaseDue);

    if (candidates.length === 0) return undefined;
    return Math.min(...candidates);
  }

  #scheduleNearestWake(): void {
    if (this.#disposed || this.#scheduleFn === undefined) return;
    const nearest = this.nextWakeAt();
    if (nearest === undefined) {
      this.#cancelWake?.();
      this.#cancelWake = undefined;
      this.#scheduledAt = undefined;
      return;
    }
    const now = this.now();
    const bounded = Math.min(nearest, now + MAX_SCHEDULE_CHUNK_MS);
    if (this.#scheduledAt !== undefined && this.#scheduledAt <= bounded) {
      return;
    }
    this.#cancelWake?.();
    this.#scheduledAt = bounded;
    this.#cancelWake = this.#scheduleFn(bounded, () => {
      this.#cancelWake = undefined;
      this.#scheduledAt = undefined;
      if (this.#disposed) return;
      this.drain();
    });
  }
}
