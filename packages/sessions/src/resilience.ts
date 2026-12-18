/**
 * Pure host execution resilience engine.
 *
 * Unifies transient errors (500/502/504 & pre-send network failures), upstream overload (503/529
 * with coordinated 3-session/10s sibling smoothing), rate-limit bursts (429 with shared burst
 * gate and Retry-After respect), and verified timed quota resets (close scope until resetAtMs +
 * 1000ms, one half-open probe per generation, 3 reset cycles) into ONE deterministic transition
 * function `decide(...)`.
 *
 * Enforces two strictly independent decisions per observation:
 * 1. Shared scope protection updated from trusted evidence even if this attempt cannot retry.
 * 2. Operation-local safety & retry disposition (clean resend only on `not-sent`/`rejected` with
 *    no committed side effects, verified checkpoint continuation, never a resend of a turn a live
 *    harness settled as `delivered`, else `uncertain` requiring reconciliation or owner
 *    resolution; never automatic cross-provider failover).
 */

import type { TurnFailure } from "@niwa-labs/harness";

import type {
  ObservationConfidence,
  PoolGate,
  ProviderObservationKind,
  RetryClass,
  TurnFailureDelivery,
  TurnFailureLimit,
} from "./contracts.ts";
import type { SessionRef } from "./identity.ts";
import {
  DEFAULT_BURST_BASE_MS,
  DEFAULT_BURST_MAX_MS,
  laneScopeId,
  poolScopeId,
  smoothingScopeId,
} from "./quota.ts";
import type { RouteSnapshot } from "./quota.ts";
import type { RetryEffectSchema, SessionRetryContext, SessionRetryDecision, SessionRetryProvider } from "./retry.ts";
import type { z } from "zod";

/** Clock margin added once to verified raw provider reset timestamps. */
export const RESET_MARGIN_MS = 1_000;

/** Rolling window for coordinated sibling overload / opt-in transient smoothing. */
export const SIBLING_WINDOW_MS = 10_000;

/** Distinct affected sessions within `SIBLING_WINDOW_MS` required to trip sibling smoothing. */
export const SIBLING_THRESHOLD = 3;

/** Maximum combined retries across all classes per logical operation. */
export const MAX_TOTAL_RETRIES = 8;

/** Maximum total operation lifetime for automatic retries (24 hours). */
export const MAX_RETRY_WINDOW_MS = 24 * 60 * 60 * 1_000;

/** Default per-class additional retry caps. */
export const CLASS_RETRY_LIMITS: Readonly<Record<Exclude<RetryClass, "none">, number>> = {
  transient: 4,
  overloaded: 3,
  "rate-limit": 5,
  quota: 3,
};

export const TRANSIENT_BASE_MS = 500;
export const TRANSIENT_CAP_MS = 8_000;
export const OVERLOAD_BASE_MS = 2_000;
export const OVERLOAD_CAP_MS = 30_000;
export const TRANSIENT_BREAKER_BASE_MS = 1_000;
export const TRANSIENT_BREAKER_CAP_MS = 8_000;
export const OVERLOAD_SMOOTH_BASE_MS = 2_000;
export const OVERLOAD_SMOOTH_CAP_MS = 30_000;
export const BURST_SPREAD_MAX_MS = 250;

/** Maximum implausible future reset horizon (30 days) to guard against unit/corrupt clock bugs. */
const MAX_PLAUSIBLE_RESET_HORIZON_MS = 30 * 24 * 60 * 60 * 1_000;

const SUSPENDED_ACCOUNT_CODES = new Set([
  "account_suspended",
  "subscription_suspended",
  "billing_disabled",
  "organization_suspended",
  "account_deactivated",
]);

/** Failure enriched with optional extended fields (safe with both old and new `@niwa-labs/harness`). */
export type ExtendedTurnFailure = TurnFailure & {
  readonly retryable?: boolean;
  readonly limit?: TurnFailureLimit;
  readonly delivery?: TurnFailureDelivery;
};

/** Per-class retry counts already consumed by an operation prior to this failure. */
export interface RetryUsageCounters {
  readonly total: number;
  readonly transient: number;
  readonly overloaded: number;
  readonly rateLimit: number;
  readonly quota: number;
}

/** Attempt metadata passed to `decide(...)`. */
export interface AttemptState {
  readonly op: string;
  readonly n: number;
  readonly session?: SessionRef;
  readonly createdAt: number;
  readonly sentAt?: number;
  readonly delivery: TurnFailureDelivery;
  readonly resumeRef?: string;
  readonly hasCommittedSideEffects?: boolean;
  readonly adapterWaiting?: boolean;
  readonly retriesUsed: RetryUsageCounters;
}

/** Current durable gate snapshot of a scope needed to compute monotonic extensions. */
export interface ScopeGateSnapshot {
  readonly scope: string;
  readonly gate: PoolGate;
  readonly untilMs?: number;
  readonly generation: number;
  readonly streak: number;
}

/** Normalized failure observation fed into `decide(...)`. */
export interface ResilienceObservation {
  readonly failure: ExtendedTurnFailure;
  readonly observedAt: number;
  readonly sourceId?: string;
  readonly evidenceRef?: string;
  /** Distinct sessions failing with this class on `(pool, epoch, modelFamily)` in the last 10s, including this session. */
  readonly siblingSessionsInWindow?: number;
  /** Current gate snapshots keyed by scope id. */
  readonly scopeStates?: Readonly<Record<string, ScopeGateSnapshot>>;
  /** Optional provider-reported remaining units (if known). */
  readonly remaining?: number | null;
  readonly unit?: string;
}

/** Route + pool timing parameters passed to `decide(...)`. */
export interface ResilienceRoute {
  readonly snapshot: RouteSnapshot;
  readonly burstBaseMs?: number;
  readonly burstMaxMs?: number;
  readonly overloadSmoothing?: boolean;
  readonly transientBreaker?: boolean;
}

/** Budget and policy constraints for this operation. */
export interface ResilienceBudget {
  readonly deadline?: number;
  readonly maxTotalRetries?: number;
  readonly effect?: z.output<typeof RetryEffectSchema>;
  readonly offer?: SessionRetryProvider;
}

/** Shared scope gate mutation emitted by `decide(...)`. */
export interface GateUpdate {
  readonly scope: string;
  readonly pool: string;
  readonly epoch: number;
  readonly kind: "pool" | "lane" | "harness" | "smoothing";
  readonly gate: PoolGate;
  readonly untilMs?: number;
  readonly incrementStreak: boolean;
  readonly bumpGeneration: boolean;
  readonly source: string;
  readonly observedAt: number;
  readonly observationKind: ProviderObservationKind;
  readonly confidence: ObservationConfidence;
  readonly resetAtMs?: number;
  readonly remaining?: number | null;
  readonly unit?: string;
  readonly marginMs?: number;
  readonly reason: string;
}

/** Disposition of the failed attempt itself. */
export type ResilienceDisposition =
  | "retry_resend"
  | "retry_checkpoint"
  | "uncertain"
  | "adapter_wait"
  | "stop";

/** Output of the single pure transition function `decide(...)`. */
export interface ResilienceDecision {
  readonly retryClass: RetryClass;
  readonly disposition: ResilienceDisposition;
  readonly delivery: TurnFailureDelivery;
  readonly gateUpdates: readonly GateUpdate[];
  /** Primary gate update (convenience alias for `gateUpdates[0]`). */
  readonly gateUpdate?: GateUpdate;
  /** Persisted deterministic retry plan timing when `disposition` is `retry_resend` or `retry_checkpoint`. */
  readonly nextDue?: number;
  readonly localDue?: number;
  readonly providerFloorMs?: number;
  readonly jitterMs: number;
  readonly ordinal: number;
  readonly resumeRef?: string;
  readonly evidenceRef?: string;
  readonly stopReason?: string;
  readonly observation: {
    readonly scope: string;
    readonly pool: string;
    readonly kind: ProviderObservationKind;
    readonly confidence: ObservationConfidence;
    readonly observedAt: number;
    readonly resetAtMs?: number;
    readonly remaining?: number | null;
    readonly unit?: string;
    readonly source?: string;
  };
}

/** Deterministic integer in `[min, max]` inclusive from a `[0, 1)` random draw. */
export function drawIntInclusive(min: number, max: number, randomUnit: () => number): number {
  if (max <= min) return min;
  const r = Math.min(0.999999999999, Math.max(0, randomUnit()));
  return min + Math.floor(r * (max - min + 1));
}

/** Compute exponential delay `min(cap, base * 2^k)` safely. */
export function expBackoff(base: number, cap: number, k: number): number {
  const safeK = Math.max(0, Math.min(20, Math.floor(k)));
  return Math.min(cap, Math.round(base * 2 ** safeK));
}

/** Equal jitter draw in `[ceil(d / 2), d]` inclusive. */
export function equalJitterMs(base: number, cap: number, k: number, randomUnit: () => number): number {
  const d = expBackoff(base, cap, k);
  const low = Math.ceil(d / 2);
  return drawIntInclusive(low, d, randomUnit);
}

/** Validate a provider-reported absolute reset timestamp against observation time and plausibility bounds. */
export function verifiedResetMsOf(failure: ExtendedTurnFailure, observedAt: number): number | undefined {
  const limit = failure.limit;
  if (limit === undefined || limit.resetAtMs === undefined) return undefined;
  if (limit.confidence === "unverified") return undefined;
  if (!Number.isSafeInteger(limit.resetAtMs)) return undefined;
  if (limit.resetAtMs <= observedAt) return undefined;
  if (limit.resetAtMs - observedAt > MAX_PLAUSIBLE_RESET_HORIZON_MS) return undefined;
  // Require an explicit non-empty machine source; text-only / unknown sources cannot establish a reset.
  const src = limit.source.trim().toLowerCase();
  if (src.length === 0 || src === "text" || src === "heuristic" || src === "free-text" || src === "unknown") {
    return undefined;
  }
  return limit.resetAtMs;
}

/** Validate a provider-reported `retryAfterMs` relative delay. */
export function validRetryAfterMsOf(failure: ExtendedTurnFailure): number | undefined {
  const val = failure.retryAfterMs;
  if (val === undefined || !Number.isFinite(val) || val < 0) return undefined;
  const rounded = Math.round(val);
  if (!Number.isSafeInteger(rounded) || rounded > MAX_PLAUSIBLE_RESET_HORIZON_MS) return undefined;
  return rounded;
}

function accountScopeFor(snapshot: RouteSnapshot): { scope: string; kind: "pool" | "harness" } {
  const first = snapshot.scopes[0];
  if (first !== undefined && first.startsWith("harness:")) {
    return { scope: first, kind: "harness" };
  }
  return { scope: poolScopeId(snapshot.pool), kind: "pool" };
}

function targetLimitScopeFor(
  snapshot: RouteSnapshot,
  limit: TurnFailureLimit | undefined,
): { scope: string; kind: "pool" | "lane" | "harness" } {
  // Narrow to a lane ONLY when verified model-scoped limit matches an explicit lane on this route.
  if (
    limit !== undefined &&
    limit.scope === "model" &&
    limit.confidence === "verified" &&
    snapshot.lane !== undefined
  ) {
    return { scope: laneScopeId(snapshot.pool, snapshot.lane), kind: "lane" };
  }
  return accountScopeFor(snapshot);
}

function isAccountSuspension(failure: ExtendedTurnFailure): boolean {
  if (failure.kind !== "quota") return false;
  const code = failure.code?.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return code !== undefined && SUSPENDED_ACCOUNT_CODES.has(code);
}

function normalizeOfferDecision(
  offer: SessionRetryProvider,
  context: SessionRetryContext,
): "stop" | { readonly delayMs: number } {
  const raw: SessionRetryDecision =
    offer.decide !== undefined
      ? offer.decide(context)
      : offer.delay(context.failure, context.attempt, context);
  if (raw === undefined || raw === "stop") return "stop";
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return "stop";
    return { delayMs: Math.round(raw) };
  }
  if (!Number.isFinite(raw.delayMs) || raw.delayMs < 0) return "stop";
  return { delayMs: Math.round(raw.delayMs) };
}

/**
 * Pure single-entry resilience transition function.
 *
 * No caller name, mission id, or wall-clock `Date.now()` participates.
 */
export function decide(
  attempt: AttemptState,
  observation: ResilienceObservation,
  route: ResilienceRoute,
  budget: ResilienceBudget,
  now: number,
  randomUnit: () => number = Math.random,
): ResilienceDecision {
  const failure = observation.failure;
  const observedAt = observation.observedAt;
  const delivery: TurnFailureDelivery = failure.delivery ?? attempt.delivery ?? "unknown";
  const account = accountScopeFor(route.snapshot);
  const scopeStates = observation.scopeStates ?? {};

  const verifiedResetMs = verifiedResetMsOf(failure, observedAt);
  const retryAfterMs = validRetryAfterMsOf(failure);
  const isVerifiedTimedQuota =
    (failure.kind === "quota" || failure.kind === "rate-limit") &&
    failure.limit?.class === "quota" &&
    verifiedResetMs !== undefined;

  // Step 1: Classify the failure into one resilience class (or "none").
  let retryClass: RetryClass = "none";
  let observationKind: ProviderObservationKind = "unknown";
  let confidence: ObservationConfidence = failure.limit?.confidence ?? "hint";

  if (failure.retryable === false) {
    retryClass = "none";
    observationKind = failure.kind === "quota" ? "quota" : "unknown";
  } else if (isVerifiedTimedQuota) {
    retryClass = "quota";
    observationKind = "quota";
    confidence = "verified";
  } else {
    switch (failure.kind) {
      case "transient":
        retryClass = "transient";
        observationKind = "transient";
        break;
      case "overloaded":
        retryClass = "overloaded";
        observationKind = "overload";
        break;
      case "rate-limit":
        retryClass = "rate-limit";
        observationKind = "burst";
        break;
      case "quota":
        // Untimed 402, billing, credit exhaustion, or unverified text: NEVER retry or guess a reset!
        retryClass = "none";
        observationKind = "quota";
        confidence = failure.limit?.confidence ?? "unverified";
        break;
      case "auth":
      case "context-limit":
      case "box-refused":
      case "provider":
      case "harness":
        retryClass = "none";
        observationKind = "unknown";
        break;
    }
  }

  // Step 2: Shared scope protection decision (independent of whether this attempt can retry!).
  const gateUpdates: GateUpdate[] = [];
  let sharedFloorMs: number | undefined;
  let primaryScope = account.scope;

  if (retryClass === "quota" && verifiedResetMs !== undefined) {
    const target = targetLimitScopeFor(route.snapshot, failure.limit);
    primaryScope = target.scope;
    const prev = scopeStates[target.scope];
    const resetWithMargin = verifiedResetMs + RESET_MARGIN_MS;
    const nextUntil = Math.max(prev?.untilMs ?? 0, resetWithMargin);
    sharedFloorMs = nextUntil;
    gateUpdates.push({
      scope: target.scope,
      pool: route.snapshot.pool,
      epoch: route.snapshot.accountEpoch,
      kind: target.kind,
      gate: "gated",
      untilMs: nextUntil,
      incrementStreak: true,
      bumpGeneration: prev === undefined || prev.gate === "open" || prev.gate === "half-open" || nextUntil > (prev.untilMs ?? 0),
      source: failure.limit?.source ?? failure.code ?? "quota",
      observedAt,
      observationKind: "quota",
      confidence: "verified",
      resetAtMs: verifiedResetMs,
      remaining: failure.limit?.remaining ?? observation.remaining,
      unit: failure.limit?.unit ?? observation.unit,
      marginMs: RESET_MARGIN_MS,
      reason: `verified quota exhaustion until ${String(verifiedResetMs)} (+${String(RESET_MARGIN_MS)}ms margin)`,
    });
  } else if (failure.kind === "quota" && isAccountSuspension(failure)) {
    const prev = scopeStates[account.scope];
    gateUpdates.push({
      scope: account.scope,
      pool: route.snapshot.pool,
      epoch: route.snapshot.accountEpoch,
      kind: account.kind,
      gate: "held",
      incrementStreak: false,
      bumpGeneration: prev?.gate !== "held",
      source: failure.limit?.source ?? failure.code ?? "account-suspended",
      observedAt,
      observationKind: "quota",
      confidence: "verified",
      remaining: failure.limit?.remaining ?? observation.remaining,
      unit: failure.limit?.unit ?? observation.unit,
      reason: `confirmed account suspension (${failure.code ?? "quota"}) requires operator remediation`,
    });
  } else if (retryClass === "rate-limit") {
    const target = targetLimitScopeFor(route.snapshot, failure.limit);
    primaryScope = target.scope;
    const prev = scopeStates[target.scope];
    const burstBaseMs = route.burstBaseMs ?? DEFAULT_BURST_BASE_MS;
    const burstMaxMs = Math.max(burstBaseMs, route.burstMaxMs ?? DEFAULT_BURST_MAX_MS);
    const isFreshGeneration = prev === undefined || prev.gate === "open" || prev.gate === "half-open";
    const streak = isFreshGeneration ? (prev?.streak ?? 0) : Math.max(0, (prev?.streak ?? 1) - 1);
    const fallbackDelay = expBackoff(burstBaseMs, burstMaxMs, streak);

    // Local request-scoped Retry-After constrains only this operation, not the shared account floor.
    const sharedProviderDelay =
      failure.limit?.scope === "request" ? undefined : retryAfterMs;
    const candidateSharedUntil =
      sharedProviderDelay !== undefined
        ? observedAt + sharedProviderDelay
        : observedAt + fallbackDelay;
    const nextUntil = Math.max(prev?.untilMs ?? 0, candidateSharedUntil);
    sharedFloorMs = nextUntil;

    gateUpdates.push({
      scope: target.scope,
      pool: route.snapshot.pool,
      epoch: route.snapshot.accountEpoch,
      kind: target.kind,
      gate: "gated",
      untilMs: nextUntil,
      incrementStreak: isFreshGeneration,
      bumpGeneration: isFreshGeneration,
      source: failure.limit?.source ?? failure.code ?? "http:429",
      observedAt,
      observationKind: "burst",
      confidence: sharedProviderDelay !== undefined ? "verified" : "hint",
      remaining: failure.limit?.remaining ?? observation.remaining,
      unit: failure.limit?.unit ?? observation.unit,
      reason: `rate-limit burst gate until ${String(nextUntil)}`,
    });
  } else if (retryClass === "overloaded" && (route.overloadSmoothing ?? true)) {
    const affected = observation.siblingSessionsInWindow ?? 1;
    if (affected >= SIBLING_THRESHOLD) {
      const smoothScope = smoothingScopeId(
        route.snapshot.pool,
        route.snapshot.accountEpoch,
        "overload",
        route.snapshot.modelFamily,
      );
      const prev = scopeStates[smoothScope];
      const isFreshGeneration = prev === undefined || prev.gate === "open" || prev.gate === "half-open";
      const streak = isFreshGeneration ? (prev?.streak ?? 0) : Math.max(0, (prev?.streak ?? 1) - 1);
      const delay = expBackoff(OVERLOAD_SMOOTH_BASE_MS, OVERLOAD_SMOOTH_CAP_MS, streak);
      const nextUntil = Math.max(prev?.untilMs ?? 0, observedAt + delay);
      sharedFloorMs = nextUntil;
      gateUpdates.push({
        scope: smoothScope,
        pool: route.snapshot.pool,
        epoch: route.snapshot.accountEpoch,
        kind: "smoothing",
        gate: "gated",
        untilMs: nextUntil,
        incrementStreak: isFreshGeneration,
        bumpGeneration: isFreshGeneration,
        source: failure.code ?? "overload-smoothing",
        observedAt,
        observationKind: "overload",
        confidence: "verified",
        reason: `overload smoothing (${String(affected)} sessions in ${String(SIBLING_WINDOW_MS)}ms)`,
      });
    }
  } else if (retryClass === "transient" && route.transientBreaker === true) {
    const affected = observation.siblingSessionsInWindow ?? 1;
    if (affected >= SIBLING_THRESHOLD) {
      const smoothScope = smoothingScopeId(
        route.snapshot.pool,
        route.snapshot.accountEpoch,
        "transient",
        route.snapshot.modelFamily,
      );
      const prev = scopeStates[smoothScope];
      const isFreshGeneration = prev === undefined || prev.gate === "open" || prev.gate === "half-open";
      const streak = isFreshGeneration ? (prev?.streak ?? 0) : Math.max(0, (prev?.streak ?? 1) - 1);
      const delay = expBackoff(TRANSIENT_BREAKER_BASE_MS, TRANSIENT_BREAKER_CAP_MS, streak);
      const nextUntil = Math.max(prev?.untilMs ?? 0, observedAt + delay);
      sharedFloorMs = nextUntil;
      gateUpdates.push({
        scope: smoothScope,
        pool: route.snapshot.pool,
        epoch: route.snapshot.accountEpoch,
        kind: "smoothing",
        gate: "gated",
        untilMs: nextUntil,
        incrementStreak: isFreshGeneration,
        bumpGeneration: isFreshGeneration,
        source: failure.code ?? "transient-breaker",
        observedAt,
        observationKind: "transient",
        confidence: "verified",
        reason: `opt-in transient breaker (${String(affected)} sessions in ${String(SIBLING_WINDOW_MS)}ms)`,
      });
    }
  }

  const baseObservation = {
    scope: primaryScope,
    pool: route.snapshot.pool,
    kind: observationKind,
    confidence,
    observedAt,
    ...(verifiedResetMs === undefined ? {} : { resetAtMs: verifiedResetMs }),
    ...(failure.limit?.remaining !== undefined
      ? { remaining: failure.limit.remaining }
      : observation.remaining !== undefined
        ? { remaining: observation.remaining }
        : {}),
    ...(failure.limit?.unit !== undefined
      ? { unit: failure.limit.unit }
      : observation.unit !== undefined
        ? { unit: observation.unit }
        : {}),
    ...(failure.limit?.source !== undefined
      ? { source: failure.limit.source }
      : failure.code !== undefined
        ? { source: failure.code }
        : {}),
  };

  // Step 3: Operation-local safety & retry disposition (independent of gate updates).
  const makeResult = (
    fields: Pick<
      ResilienceDecision,
      "disposition" | "jitterMs" | "ordinal" | "nextDue" | "localDue" | "providerFloorMs" | "resumeRef" | "stopReason"
    >,
  ): ResilienceDecision => ({
    retryClass,
    disposition: fields.disposition,
    delivery,
    gateUpdates,
    ...(gateUpdates[0] === undefined ? {} : { gateUpdate: gateUpdates[0] }),
    ...(fields.nextDue === undefined ? {} : { nextDue: fields.nextDue }),
    ...(fields.localDue === undefined ? {} : { localDue: fields.localDue }),
    ...(fields.providerFloorMs === undefined ? {} : { providerFloorMs: fields.providerFloorMs }),
    jitterMs: fields.jitterMs,
    ordinal: fields.ordinal,
    ...(fields.resumeRef === undefined ? {} : { resumeRef: fields.resumeRef }),
    ...(observation.evidenceRef === undefined ? {} : { evidenceRef: observation.evidenceRef }),
    ...(fields.stopReason === undefined ? {} : { stopReason: fields.stopReason }),
    observation: baseObservation,
  });

  // A live harness ran the turn and its own protocol settled it as failed: the prompt was delivered
  // and the turn is over. Stop at once, never resending (its side effects are final) and never
  // leaving the operation `uncertain` (nothing is left to reconcile), so the pool charge and the
  // per-session FIFO queue release. A settled turn is over even if the adapter also asked to be
  // waited for, so this stands before the adapter-owned wait. Scope gate updates from step 2 stand
  // whatever the disposition.
  if (delivery === "delivered") {
    return makeResult({
      disposition: "stop",
      jitterMs: 0,
      ordinal: 0,
      stopReason: `delivered-failed-turn:${failure.kind}`,
    });
  }

  // Adapter-owned wait: stay charged and never race it with a host retry.
  if (attempt.adapterWaiting === true) {
    return makeResult({
      disposition: "adapter_wait",
      jitterMs: 0,
      ordinal: 0,
      stopReason: "adapter-owned-wait",
    });
  }

  // Non-retryable failure class: stop immediately (or uncertain if effects ambiguous after send).
  if (retryClass === "none") {
    if (delivery === "unknown" && attempt.hasCommittedSideEffects === true) {
      return makeResult({
        disposition: "uncertain",
        jitterMs: 0,
        ordinal: 0,
        stopReason: "permanent-failure-with-ambiguous-effects",
      });
    }
    return makeResult({
      disposition: "stop",
      jitterMs: 0,
      ordinal: 0,
      stopReason: failure.retryable === false ? "explicit-nonretryable" : `nonretryable:${failure.kind}`,
    });
  }

  // Safety before replay: clean resend ONLY on proven not-sent / rejected without side effects,
  // or verified checkpoint continuation binding session, operation, and attempt.
  let plannedDisposition: "retry_resend" | "retry_checkpoint";
  let resumeRef: string | undefined;
  if ((delivery === "not-sent" || delivery === "rejected") && attempt.hasCommittedSideEffects !== true) {
    plannedDisposition = "retry_resend";
  } else if (delivery === "checkpoint" && attempt.resumeRef !== undefined) {
    plannedDisposition = "retry_checkpoint";
    resumeRef = attempt.resumeRef;
  } else {
    return makeResult({
      disposition: "uncertain",
      jitterMs: 0,
      ordinal: 0,
      stopReason: `unsafe-delivery:${delivery}`,
    });
  }

  // Enforce total combined retry budget (max 8, or narrowed by explicit RetryEffect).
  const effectCap = budget.effect !== undefined ? Math.max(0, budget.effect.maxAttempts - 1) : MAX_TOTAL_RETRIES;
  const maxTotal = Math.min(budget.maxTotalRetries ?? MAX_TOTAL_RETRIES, effectCap, MAX_TOTAL_RETRIES);
  if (attempt.retriesUsed.total >= maxTotal) {
    return makeResult({
      disposition: "stop",
      jitterMs: 0,
      ordinal: attempt.retriesUsed.total,
      stopReason: "total-retry-budget-exhausted",
    });
  }

  // Enforce per-class retry budget.
  const classCount =
    retryClass === "transient"
      ? attempt.retriesUsed.transient
      : retryClass === "overloaded"
        ? attempt.retriesUsed.overloaded
        : retryClass === "rate-limit"
          ? attempt.retriesUsed.rateLimit
          : attempt.retriesUsed.quota;
  const classLimit = CLASS_RETRY_LIMITS[retryClass];
  if (classCount >= classLimit) {
    return makeResult({
      disposition: "stop",
      jitterMs: 0,
      ordinal: classCount,
      stopReason: `class-retry-budget-exhausted:${retryClass}`,
    });
  }

  // Step 4: Exact deterministic timing for this class (k = classCount, starting at 0).
  const k = classCount;
  let providerFloorMs: number | undefined;
  if (retryAfterMs !== undefined) {
    providerFloorMs = Math.max(providerFloorMs ?? 0, observedAt + retryAfterMs);
  }
  if (verifiedResetMs !== undefined) {
    providerFloorMs = Math.max(providerFloorMs ?? 0, verifiedResetMs + RESET_MARGIN_MS);
  }

  let localDue: number;
  let jitterMs = 0;

  if (retryClass === "transient") {
    jitterMs = equalJitterMs(TRANSIENT_BASE_MS, TRANSIENT_CAP_MS, k, randomUnit);
    localDue = Math.max(now, observedAt + jitterMs, providerFloorMs ?? 0);
  } else if (retryClass === "overloaded") {
    jitterMs = equalJitterMs(OVERLOAD_BASE_MS, OVERLOAD_CAP_MS, k, randomUnit);
    localDue = Math.max(now, observedAt + jitterMs, providerFloorMs ?? 0);
  } else if (retryClass === "rate-limit") {
    jitterMs = drawIntInclusive(0, BURST_SPREAD_MAX_MS, randomUnit);
    const floor = Math.max(now, providerFloorMs ?? 0, sharedFloorMs ?? observedAt + (route.burstBaseMs ?? DEFAULT_BURST_BASE_MS));
    localDue = floor + jitterMs;
  } else {
    // Verified timed quota reset: wait strictly until floor (resetAtMs + 1000ms), no synthetic short probe.
    jitterMs = 0;
    const floor = Math.max(now, providerFloorMs ?? 0, sharedFloorMs ?? 0);
    localDue = floor;
  }

  let nextDue = Math.max(localDue, providerFloorMs ?? 0, sharedFloorMs ?? 0);
  if (retryClass === "rate-limit") {
    // Spread sits strictly after the floor.
    const floor = Math.max(now, providerFloorMs ?? 0, sharedFloorMs ?? 0);
    nextDue = Math.max(nextDue, floor + jitterMs);
  }

  // Step 5: Optional `SESSION_RETRY` policy offer may narrow (stop) or delay, NEVER lower a floor.
  if (budget.offer !== undefined) {
    const offerContext: SessionRetryContext = {
      failure,
      attempt: attempt.n,
      harness: route.snapshot.binding,
      ...(attempt.session === undefined ? {} : { session: attempt.session }),
      ...(route.snapshot.model === undefined ? {} : { model: route.snapshot.model }),
      pool: route.snapshot.pool,
      ...(route.snapshot.lane === undefined ? {} : { lane: route.snapshot.lane }),
      operation: attempt.op,
      delivery,
      elapsedMs: Math.max(0, now - attempt.createdAt),
      ...(budget.effect === undefined ? {} : { effect: budget.effect }),
    };
    const offerDecision = normalizeOfferDecision(budget.offer, offerContext);
    if (offerDecision === "stop") {
      return makeResult({
        disposition: "stop",
        jitterMs,
        ordinal: classCount,
        providerFloorMs,
        stopReason: "policy-offer-stopped",
      });
    }
    const offerDue = now + offerDecision.delayMs;
    if (offerDue > nextDue) {
      nextDue = offerDue;
      localDue = Math.max(localDue, offerDue);
    }
  }

  // Step 6: Enforce 24h ceiling and caller deadline (never reopens gates or affects siblings).
  const maxAllowedAt = Math.min(
    attempt.createdAt + MAX_RETRY_WINDOW_MS,
    budget.deadline ?? Number.POSITIVE_INFINITY,
  );
  if (nextDue > maxAllowedAt) {
    return makeResult({
      disposition: "stop",
      jitterMs,
      ordinal: classCount,
      providerFloorMs,
      stopReason: "deadline-exceeded",
    });
  }

  return makeResult({
    disposition: plannedDisposition,
    nextDue,
    localDue,
    providerFloorMs,
    jitterMs,
    ordinal: classCount + 1,
    resumeRef,
  });
}

/**
 * Normalize a synchronous dispatch error thrown before `follow()` sees a turn outcome
 * into a structured `ExtendedTurnFailure` preserving transport provenance and safety.
 */
export function normalizeDispatchError(error: unknown, observedAt: number): ExtendedTurnFailure | undefined {
  if (error === null || error === undefined || typeof error !== "object") return undefined;
  const record = error as {
    readonly failure?: unknown;
    readonly code?: unknown;
    readonly status?: unknown;
    readonly statusCode?: unknown;
    readonly retryAfterMs?: unknown;
    readonly retryable?: unknown;
    readonly effectPossible?: unknown;
    readonly message?: unknown;
    readonly cause?: unknown;
  };
  const delivery: TurnFailureDelivery = record.effectPossible === false ? "not-sent" : "unknown";

  if (record.failure !== undefined && typeof record.failure === "object" && record.failure !== null) {
    const f = record.failure as ExtendedTurnFailure;
    if (typeof f.kind === "string") {
      return {
        ...f,
        delivery: f.delivery ?? delivery,
      };
    }
  }

  const status =
    typeof record.status === "number"
      ? record.status
      : typeof record.statusCode === "number"
        ? record.statusCode
        : undefined;
  const retryAfterMs =
    typeof record.retryAfterMs === "number" && Number.isFinite(record.retryAfterMs) && record.retryAfterMs >= 0
      ? Math.round(record.retryAfterMs)
      : undefined;
  const retryable = typeof record.retryable === "boolean" ? record.retryable : undefined;
  const code = typeof record.code === "string" && record.code.trim().length > 0 ? record.code.trim().slice(0, 120) : undefined;

  if (status !== undefined && Number.isInteger(status)) {
    if (status === 429) {
      return {
        kind: retryable === false ? "provider" : "rate-limit",
        code: code ?? "http:429",
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        ...(retryable === undefined ? {} : { retryable }),
        delivery: record.effectPossible === false ? "rejected" : delivery,
      };
    }
    if (status === 503 || status === 529) {
      return {
        kind: retryable === false ? "provider" : "overloaded",
        code: code ?? `http:${String(status)}`,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        ...(retryable === undefined ? {} : { retryable }),
        delivery: record.effectPossible === false ? "rejected" : delivery,
      };
    }
    if (status === 500 || status === 502 || status === 504) {
      return {
        kind: retryable === false ? "provider" : "transient",
        code: code ?? `http:${String(status)}`,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        ...(retryable === undefined ? {} : { retryable }),
        delivery: record.effectPossible === false ? "rejected" : delivery,
      };
    }
    if (status === 402) {
      return {
        kind: "quota",
        code: code ?? "http:402",
        delivery: record.effectPossible === false ? "rejected" : delivery,
      };
    }
    if (status === 401 || status === 403) {
      return {
        kind: "auth",
        code: code ?? `http:${String(status)}`,
        delivery: record.effectPossible === false ? "rejected" : delivery,
      };
    }
  }

  // Confirmed pre-send network transport errors (connection refused / DNS / reset before send).
  const netCodes = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"]);
  const causeCode =
    record.cause !== undefined && typeof record.cause === "object" && record.cause !== null
      ? (record.cause as { code?: unknown }).code
      : undefined;
  const effectiveCode = typeof code === "string" && netCodes.has(code)
    ? code
    : typeof causeCode === "string" && netCodes.has(causeCode)
      ? causeCode
      : undefined;
  if (effectiveCode !== undefined) {
    const preConnect =
      effectiveCode === "ECONNREFUSED" ||
      effectiveCode === "ENOTFOUND" ||
      effectiveCode === "EAI_AGAIN" ||
      effectiveCode === "EHOSTUNREACH" ||
      effectiveCode === "ENETUNREACH" ||
      effectiveCode === "UND_ERR_CONNECT_TIMEOUT";
    return {
      kind: "transient",
      code: effectiveCode,
      delivery: preConnect || record.effectPossible === false ? "not-sent" : "unknown",
      limit: {
        class: "unknown",
        scope: "request",
        observedAtMs: observedAt,
        source: `network:${effectiveCode}`,
        confidence: "verified",
      },
    };
  }

  return undefined;
}
