// Host execution resilience engine: pure `decide(...)` math, fake-clock timed quota cooldowns
// across restarts, half-open probe fence, sibling overload smoothing, internal runner port
// (`session.operation.{prepare,inspect,stop}`), unified native & emulated `session.ask` retries,
// `SESSION_RETRY` offer bounds, and `session.retry.adopt` v1 migration.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";

import {
  CallError,
  TOKEN_ENV,
  actionName,
  grant,
  principalOf,
  timestamp,
} from "@niwa-labs/core";
import {
  LifeEventHub,
  harnessId,
  harnessKind,
  machineId,
  sessionId,
} from "@niwa-labs/harness";
import type {
  AskAnswer,
  AskOptions,
  DeliveryReceipt,
  Harness,
  LifeEvent,
  SessionControl,
  SessionId,
  SessionState,
  StartOptions,
  StartedSession,
} from "@niwa-labs/harness";
import type { Plugin } from "@niwa-labs/plugin";
import type { DrizzleDb } from "@niwa-labs/plugin";
import {
  connect,
  createNiwa,
  eventually,
  openBoxes,
  tempHome,
  testClock,
} from "@niwa-labs/testing";

import {
  SESSION_RETRY,
  SessionProviderObserved,
  SessionRetryScheduled,
  sessionAsk,
  sessionOperationInspect,
  sessionOperationPrepare,
  sessionOperationResolve,
  sessionOperationStop,
  sessionPoolList,
  sessionPoolOperations,
  sessionPoolProbe,
  sessionPoolSummary,
  sessionRetryAdopt,
  sessionStart,
  sessionTurn,
  sessionTurnSubmit,
  sessionTurnWait,
  sessions,
} from "../src/index.ts";
import type { RouteSnapshot } from "../src/index.ts";
import { SESSIONS_MIGRATIONS } from "../src/db.ts";
import { OperationsLedger } from "../src/operations.ts";
import { QuotaPolicy } from "../src/quota.ts";
import { decide } from "../src/resilience.ts";
import type { AttemptState, ExtendedTurnFailure, ResilienceObservation, ResilienceRoute } from "../src/resilience.ts";

function makeRoute(overrides?: Partial<RouteSnapshot>): RouteSnapshot {
  return {
    binding: "claude-main",
    model: "claude-opus-4-6",
    pool: "anth-main",
    lane: "opus",
    scopes: ["pool:anth-main", "lane:anth-main:opus"],
    policyHash: "hash-v1",
    accountEpoch: 1,
    routeLabel: "anth-main/opus",
    modelFamily: "claude-opus-4-6",
    ...overrides,
  };
}

function makeAttempt(overrides?: Partial<AttemptState>): AttemptState {
  return {
    op: "op-1",
    n: 1,
    createdAt: 1_000_000,
    delivery: "rejected",
    retriesUsed: { total: 0, transient: 0, overloaded: 0, rateLimit: 0, quota: 0 },
    ...overrides,
  };
}

function makeHarness(id: string, kind: string, opts?: { readonly nativeAsk?: boolean }): Harness {
  const nativeAsk = opts?.nativeAsk ?? true;
  return {
    id: harnessId(id),
    kind: harnessKind(kind),
    machine: machineId("machine-1"),
    home: `/tmp/${id}-home`,
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: true,
        ask: true,
        structuredOutput: nativeAsk,
        launch: { model: true, effort: [], modes: ["auto", "full"] },
        tools: { niwaOnly: true, allow: true },
      },
    },
  };
}

interface PendingTurn {
  readonly nativeId: string;
  readonly turn: number;
  readonly message: string;
  finish: (outcome?: {
    readonly kind?: "completed" | "failed" | "interrupted" | "unknown";
    readonly answer?: string;
    readonly failure?: ExtendedTurnFailure;
  }) => void;
}

class ResilienceControl implements SessionControl {
  readonly hubs = new Map<string, LifeEventHub>();
  readonly turns = new Map<string, number>();
  readonly alive = new Set<string>();
  readonly sends: Array<{ nativeId: string; message: string; turn: number }> = [];
  readonly asks: Array<{ nativeId: string; prompt: string }> = [];
  readonly tokens = new Map<string, string>();
  readonly pending: PendingTurn[] = [];
  disposeClosesLife = true;
  onAsk?: (id: SessionId, options: AskOptions<unknown>, callNum: number) => Promise<AskAnswer<unknown>>;
  onSend?: (id: SessionId, message: string, turn: number, hub: LifeEventHub) => void;
  #seq = 0;
  #askSeq = 0;

  constructor(readonly hId: string, readonly fixedNativeIds?: string[]) {}

  #hubOf(nativeId: string): LifeEventHub {
    let hub = this.hubs.get(nativeId);
    if (hub === undefined) {
      hub = new LifeEventHub();
      this.hubs.set(nativeId, hub);
    }
    return hub;
  }

  async start(options: StartOptions): Promise<StartedSession> {
    const idx = this.#seq++;
    const nativeId = this.fixedNativeIds?.[idx] ?? `res-${String(idx + 1)}`;
    this.alive.add(nativeId);
    if (options.env?.[TOKEN_ENV] !== undefined) {
      this.tokens.set(nativeId, options.env[TOKEN_ENV]!);
    }
    this.hubs.set(nativeId, new LifeEventHub());
    const id = sessionId(harnessId(this.hId), nativeId);
    const promptText = options.prompt.sections.map((s) => s.text).join("\n").trim();
    if (promptText.length === 0) return { session: id };
    const t = (this.turns.get(nativeId) ?? 0) + 1;
    this.turns.set(nativeId, t);
    this.#recordPending(nativeId, t, promptText);
    return { session: id, first: { status: "started", turn: t, at: timestamp(Date.now()) } };
  }

  async resume(id: SessionId, options?: { env?: Readonly<Record<string, string>> }): Promise<void> {
    this.alive.add(id.native);
    if (options?.env?.[TOKEN_ENV] !== undefined) {
      this.tokens.set(id.native, options.env[TOKEN_ENV]!);
    }
    this.hubs.set(id.native, new LifeEventHub());
  }

  async send(id: SessionId, message: string): Promise<DeliveryReceipt> {
    const t = (this.turns.get(id.native) ?? 0) + 1;
    this.turns.set(id.native, t);
    this.sends.push({ nativeId: id.native, message, turn: t });
    const hub = this.#hubOf(id.native);
    if (this.onSend !== undefined) {
      this.onSend(id, message, t, hub);
    } else {
      this.#recordPending(id.native, t, message);
    }
    return { status: "started", turn: t, at: timestamp(Date.now()) };
  }

  async ask<T>(id: SessionId, options: AskOptions<T>): Promise<AskAnswer<T>> {
    const callNum = ++this.#askSeq;
    const promptText = options.prompt.sections.map((s) => s.text).join("\n");
    this.asks.push({ nativeId: id.native, prompt: promptText });
    if (this.onAsk !== undefined) {
      return (await this.onAsk(id, options as AskOptions<unknown>, callNum)) as AskAnswer<T>;
    }
    return { session: id, value: options.schema.parse({ ok: true }), at: timestamp(Date.now()) };
  }

  #recordPending(nativeId: string, turn: number, message: string): void {
    const hub = this.#hubOf(nativeId);
    const finish: PendingTurn["finish"] = (outcome) => {
      const kind = outcome?.kind ?? "completed";
      hub.emit({
        kind: "turn-ended",
        turn,
        at: Date.now(),
        outcome: kind,
        ...(kind === "completed" ? { answer: outcome?.answer ?? `ok:${message}` } : {}),
        ...(outcome?.failure === undefined ? {} : { failure: outcome.failure as never }),
      });
    };
    queueMicrotask(() => {
      hub.emit({ kind: "turn-started", turn, at: Date.now() });
    });
    this.pending.push({ nativeId, turn, message, finish });
  }

  async interrupt(): Promise<void> {}

  async close(id: SessionId): Promise<void> {
    this.alive.delete(id.native);
    this.hubs.get(id.native)?.close();
  }

  async dispose(): Promise<void> {
    this.alive.clear();
    if (this.disposeClosesLife) {
      for (const hub of this.hubs.values()) hub.close();
    }
  }

  life(id: SessionId): AsyncIterable<LifeEvent> {
    return this.#hubOf(id.native).stream();
  }

  async state(id: SessionId): Promise<SessionState> {
    return this.alive.has(id.native) ? "idle" : "unknown";
  }
}

describe("Pure resilience transition engine decide(...)", () => {
  const NOW = 1_000_000;
  const route: ResilienceRoute = {
    snapshot: makeRoute(),
    burstBaseMs: 2_000,
    burstMaxMs: 120_000,
    overloadSmoothing: true,
    transientBreaker: false,
  };

  test("transient (500/502/504): 4 local retries with equal jitter 500ms-8s, no default shared gate, opt-in 3-session breaker", () => {
    const obs: ResilienceObservation = {
      failure: { kind: "transient", code: "http:502", delivery: "rejected" },
      observedAt: NOW,
    };

    // k=0..3 with deterministic randomUnit=0 (lower bound ceil(d/2)) and randomUnit=0.999 (upper bound d).
    const low0 = decide(makeAttempt(), obs, route, {}, NOW, () => 0);
    const high0 = decide(makeAttempt(), obs, route, {}, NOW, () => 0.999);
    expect(low0.disposition).toBe("retry_resend");
    expect(low0.retryClass).toBe("transient");
    expect(low0.jitterMs).toBe(250);
    expect(low0.nextDue).toBe(NOW + 250);
    expect(high0.jitterMs).toBe(500);
    expect(low0.gateUpdates).toHaveLength(0);

    // 4th retry (k=3 -> d = 500 * 8 = 4000 -> [2000..4000]) is allowed; 5th (transient=4) stops!
    const retry4 = decide(
      makeAttempt({ retriesUsed: { total: 3, transient: 3, overloaded: 0, rateLimit: 0, quota: 0 } }),
      obs,
      route,
      {},
      NOW,
      () => 0.999999,
    );
    expect(retry4.disposition).toBe("retry_resend");
    expect(retry4.jitterMs).toBe(4_000);
    expect(retry4.ordinal).toBe(4);

    const stop5 = decide(
      makeAttempt({ retriesUsed: { total: 4, transient: 4, overloaded: 0, rateLimit: 0, quota: 0 } }),
      obs,
      route,
      {},
      NOW,
      () => 0.5,
    );
    expect(stop5.disposition).toBe("stop");
    expect(stop5.stopReason).toBe("class-retry-budget-exhausted:transient");

    // Opt-in transient breaker trips ONLY when transientBreaker=true AND siblingSessionsInWindow >= 3.
    const breakerRoute: ResilienceRoute = { ...route, transientBreaker: true };
    expect(decide(makeAttempt(), { ...obs, siblingSessionsInWindow: 2 }, breakerRoute, {}, NOW, () => 0).gateUpdates).toHaveLength(0);
    const tripped = decide(makeAttempt(), { ...obs, siblingSessionsInWindow: 3 }, breakerRoute, {}, NOW, () => 0);
    expect(tripped.gateUpdates).toHaveLength(1);
    expect(tripped.gateUpdates[0]).toMatchObject({
      kind: "smoothing",
      gate: "gated",
      untilMs: NOW + 1_000,
    });
    expect(tripped.nextDue).toBe(NOW + 1_000);
  });

  test("overloaded (503/529): 3 retries 2s-30s equal jitter, local Retry-After, and default-on 3-session smoothing", () => {
    const obs: ResilienceObservation = {
      failure: { kind: "overloaded", code: "http:529", delivery: "rejected" },
      observedAt: NOW,
      siblingSessionsInWindow: 1,
    };

    // Single session NEVER trips shared smoothing.
    const single = decide(makeAttempt(), obs, route, {}, NOW, () => 0);
    expect(single.disposition).toBe("retry_resend");
    expect(single.jitterMs).toBe(1_000); // ceil(2000 / 2)
    expect(single.gateUpdates).toHaveLength(0);

    // Local Retry-After is respected without lowering floor.
    const withRa = decide(
      makeAttempt(),
      { ...obs, failure: { ...obs.failure, retryAfterMs: 12_000 } },
      route,
      {},
      NOW,
      () => 0,
    );
    expect(withRa.nextDue).toBe(NOW + 12_000);

    // 3 distinct sessions in 10s trip smoothing (2s -> 4s on failed probe).
    const smoothed = decide(makeAttempt(), { ...obs, siblingSessionsInWindow: 3 }, route, {}, NOW, () => 0);
    expect(smoothed.gateUpdates).toHaveLength(1);
    const smoothScope = smoothed.gateUpdates[0]!.scope;
    expect(smoothed.gateUpdates[0]).toMatchObject({ kind: "smoothing", gate: "gated", untilMs: NOW + 2_000 });
    expect(smoothed.nextDue).toBe(NOW + 2_000);

    // Failed half-open probe doubles smoothing window to 4s.
    const failedProbe = decide(
      makeAttempt(),
      {
        ...obs,
        siblingSessionsInWindow: 3,
        scopeStates: {
          [smoothScope]: { scope: smoothScope, gate: "half-open", untilMs: NOW, generation: 1, streak: 1 },
        },
      },
      route,
      {},
      NOW,
      () => 0,
    );
    expect(failedProbe.gateUpdates[0]?.untilMs).toBe(NOW + 4_000);

    // 4th overload attempt (overloaded=3) stops.
    const stopped = decide(
      makeAttempt({ retriesUsed: { total: 3, transient: 0, overloaded: 3, rateLimit: 0, quota: 0 } }),
      obs,
      route,
      {},
      NOW,
      () => 0.5,
    );
    expect(stopped.disposition).toBe("stop");
  });

  test("rate-limit (429): shared burst gate 2s-120s, Retry-After floor, 0-250ms post-floor spread, and verified model lane narrowing", () => {
    // Verified model-scoped 429 narrows to lane scope ONLY when route has a lane.
    const model429 = decide(
      makeAttempt(),
      {
        failure: {
          kind: "rate-limit",
          code: "http:429",
          retryAfterMs: 5_000,
          delivery: "rejected",
          limit: { class: "burst", scope: "model", source: "http:retry-after", confidence: "verified" },
        },
        observedAt: NOW,
      },
      route,
      {},
      NOW,
      () => 0.5,
    );
    expect(model429.disposition).toBe("retry_resend");
    expect(model429.gateUpdates[0]?.scope).toBe("lane:anth-main:opus");
    expect(model429.gateUpdates[0]?.untilMs).toBe(NOW + 5_000);
    expect(model429.jitterMs).toBeGreaterThanOrEqual(0);
    expect(model429.jitterMs).toBeLessThanOrEqual(250);
    expect(model429.nextDue).toBe(NOW + 5_000 + model429.jitterMs);

    // Unverified/hint or account-scoped 429 falls back to account pool scope.
    const account429 = decide(
      makeAttempt(),
      {
        failure: {
          kind: "rate-limit",
          code: "http:429",
          delivery: "rejected",
          limit: { class: "burst", scope: "model", source: "heuristic", confidence: "hint" },
        },
        observedAt: NOW,
      },
      route,
      {},
      NOW,
      () => 0,
    );
    expect(account429.gateUpdates[0]?.scope).toBe("pool:anth-main");
    expect(account429.gateUpdates[0]?.untilMs).toBe(NOW + 2_000);

    // Sibling failure inside the same already-gated generation does NOT double-increment streak.
    const siblingSameGen = decide(
      makeAttempt(),
      {
        failure: { kind: "rate-limit", code: "http:429", delivery: "rejected" },
        observedAt: NOW + 100,
        scopeStates: {
          "pool:anth-main": { scope: "pool:anth-main", gate: "gated", untilMs: NOW + 2_000, generation: 1, streak: 1 },
        },
      },
      route,
      {},
      NOW + 100,
      () => 0,
    );
    expect(siblingSameGen.gateUpdates[0]?.incrementStreak).toBe(false);
    expect(siblingSameGen.gateUpdates[0]?.bumpGeneration).toBe(false);
  });

  test("verified timed quota (+1000ms margin, 3 cycles) vs untimed 402/text (0 retries) vs account suspension (held)", () => {
    const resetAt = NOW + 45 * 60_000;
    const verifiedQuota = decide(
      makeAttempt(),
      {
        failure: {
          kind: "quota",
          code: "rate_limit_exceeded",
          delivery: "rejected",
          limit: { class: "quota", scope: "account", resetAtMs: resetAt, source: "codex:rate-limits", confidence: "verified" },
        },
        observedAt: NOW,
      },
      route,
      {},
      NOW,
      () => 0.9,
    );
    expect(verifiedQuota.retryClass).toBe("quota");
    expect(verifiedQuota.disposition).toBe("retry_resend");
    expect(verifiedQuota.jitterMs).toBe(0);
    expect(verifiedQuota.nextDue).toBe(resetAt + 1_000);
    expect(verifiedQuota.gateUpdates[0]).toMatchObject({
      scope: "pool:anth-main",
      gate: "gated",
      untilMs: resetAt + 1_000,
      marginMs: 1_000,
    });

    // Untimed 402 / billing / text-only quota MUST NOT retry or guess a reset!
    const untimed = decide(
      makeAttempt(),
      {
        failure: {
          kind: "quota",
          code: "insufficient_credits",
          delivery: "rejected",
          limit: { class: "quota", scope: "account", resetAtMs: resetAt, source: "text", confidence: "unverified" },
        },
        observedAt: NOW,
      },
      route,
      {},
      NOW,
    );
    expect(untimed.retryClass).toBe("none");
    expect(untimed.disposition).toBe("stop");
    expect(untimed.gateUpdates).toHaveLength(0);

    // Confirmed account suspension sets `held` gate even though operation stops!
    const suspended = decide(
      makeAttempt(),
      {
        failure: {
          kind: "quota",
          code: "account_suspended",
          delivery: "rejected",
        },
        observedAt: NOW,
      },
      route,
      {},
      NOW,
    );
    expect(suspended.disposition).toBe("stop");
    expect(suspended.gateUpdates[0]).toMatchObject({ scope: "pool:anth-main", gate: "held" });
  });

  test("safety before replay, combined cap 8, 24h/deadline bounds, and SESSION_RETRY offer constraints", () => {
    const rateLimitObs: ResilienceObservation = {
      failure: { kind: "rate-limit", code: "http:429", retryAfterMs: 10_000, delivery: "unknown" },
      observedAt: NOW,
    };

    // Unknown delivery -> uncertain, NEVER auto-resends, yet STILL updates shared burst gate!
    const uncertain = decide(makeAttempt({ delivery: "unknown" }), rateLimitObs, route, {}, NOW);
    expect(uncertain.disposition).toBe("uncertain");
    expect(uncertain.gateUpdates[0]).toMatchObject({ gate: "gated", untilMs: NOW + 10_000 });

    // Committed side-effects even with rejected delivery -> uncertain!
    const withEffects = decide(
      makeAttempt({ delivery: "rejected", hasCommittedSideEffects: true }),
      { ...rateLimitObs, failure: { ...rateLimitObs.failure, delivery: "rejected" } },
      route,
      {},
      NOW,
    );
    expect(withEffects.disposition).toBe("uncertain");

    // A live harness settled the failed turn itself (`delivered`): stop at once — never a resend of a
    // turn whose effects are final, never uncertain — while the shared burst gate still stands.
    const delivered = decide(
      makeAttempt({ delivery: "delivered", hasCommittedSideEffects: true }),
      { ...rateLimitObs, failure: { ...rateLimitObs.failure, delivery: "delivered" } },
      route,
      {},
      NOW,
    );
    expect(delivered.disposition).toBe("stop");
    expect(delivered.stopReason).toBe("delivered-failed-turn:rate-limit");
    expect(delivered.nextDue).toBeUndefined();
    expect(delivered.gateUpdates[0]).toMatchObject({ gate: "gated", untilMs: NOW + 10_000 });

    // Delivered also wins over a verified reset it would otherwise wait for, and over the policy offer.
    const deliveredQuota = decide(
      makeAttempt({ delivery: "delivered" }),
      {
        failure: {
          kind: "quota",
          code: "usage_limit_reached",
          delivery: "delivered",
          limit: {
            class: "quota",
            scope: "account",
            resetAtMs: NOW + 60_000,
            observedAtMs: NOW,
            source: "provider:usage",
            confidence: "verified",
          },
        },
        observedAt: NOW,
      },
      route,
      { offer: { delay: () => ({ delayMs: 1 }) } },
      NOW,
    );
    expect(deliveredQuota.disposition).toBe("stop");
    expect(deliveredQuota.gateUpdates[0]).toMatchObject({ gate: "gated", untilMs: NOW + 61_000 });

    // A turn the harness settled is over even when the adapter also asked to be waited for: a
    // settled failure stops instead of parking the operation in an adapter-owned wait.
    const deliveredWhileWaiting = decide(
      makeAttempt({ delivery: "delivered", adapterWaiting: true, hasCommittedSideEffects: true }),
      { ...rateLimitObs, failure: { ...rateLimitObs.failure, delivery: "delivered" } },
      route,
      {},
      NOW,
    );
    expect(deliveredWhileWaiting.disposition).toBe("stop");
    expect(deliveredWhileWaiting.stopReason).toBe("delivered-failed-turn:rate-limit");
    expect(deliveredWhileWaiting.gateUpdates[0]).toMatchObject({ gate: "gated", untilMs: NOW + 10_000 });

    // Without a settled delivery the adapter-owned wait still holds the charge as before.
    const waiting = decide(
      makeAttempt({ delivery: "unknown", adapterWaiting: true }),
      { ...rateLimitObs, failure: { ...rateLimitObs.failure, delivery: "unknown" } },
      route,
      {},
      NOW,
    );
    expect(waiting.disposition).toBe("adapter_wait");

    // Verified checkpoint + resumeRef -> retry_checkpoint!
    const checkpoint = decide(
      makeAttempt({ delivery: "checkpoint", resumeRef: "ckpt-42" }),
      { ...rateLimitObs, failure: { ...rateLimitObs.failure, delivery: "checkpoint" } },
      route,
      {},
      NOW,
      () => 0,
    );
    expect(checkpoint.disposition).toBe("retry_checkpoint");
    expect(checkpoint.resumeRef).toBe("ckpt-42");

    // Adapter-owned wait -> adapter_wait!
    const adapterWait = decide(
      makeAttempt({ adapterWaiting: true }),
      { ...rateLimitObs, failure: { ...rateLimitObs.failure, delivery: "rejected" } },
      route,
      {},
      NOW,
    );
    expect(adapterWait.disposition).toBe("adapter_wait");

    // Combined cap of 8 retries across classes stops even if class cap isn't exhausted.
    const cap8 = decide(
      makeAttempt({ retriesUsed: { total: 8, transient: 3, overloaded: 2, rateLimit: 3, quota: 0 } }),
      { ...rateLimitObs, failure: { ...rateLimitObs.failure, delivery: "rejected" } },
      route,
      {},
      NOW,
    );
    expect(cap8.disposition).toBe("stop");
    expect(cap8.stopReason).toBe("total-retry-budget-exhausted");

    // Caller deadline exceeded -> stop without reopening shared gate.
    const pastDeadline = decide(
      makeAttempt(),
      { ...rateLimitObs, failure: { ...rateLimitObs.failure, delivery: "rejected" } },
      route,
      { deadline: NOW + 5_000 },
      NOW,
      () => 0,
    );
    expect(pastDeadline.disposition).toBe("stop");
    expect(pastDeadline.stopReason).toBe("deadline-exceeded");
    expect(pastDeadline.gateUpdates[0]?.untilMs).toBe(NOW + 10_000);

    // Optional SESSION_RETRY offer: legacy 2-arg provider can delay longer, NEVER lower provider floor!
    const lowerFloorOffer = decide(
      makeAttempt(),
      { ...rateLimitObs, failure: { ...rateLimitObs.failure, delivery: "rejected" } },
      route,
      { offer: { delay: () => 500 } },
      NOW,
      () => 0,
    );
    expect(lowerFloorOffer.disposition).toBe("retry_resend");
    expect(lowerFloorOffer.nextDue).toBe(NOW + 10_000);

    const longerOffer = decide(
      makeAttempt(),
      { ...rateLimitObs, failure: { ...rateLimitObs.failure, delivery: "rejected" } },
      route,
      { offer: { delay: (_f, _a, ctx) => (ctx?.pool === "anth-main" ? 25_000 : 1_000) } },
      NOW,
      () => 0,
    );
    expect(longerOffer.nextDue).toBe(NOW + 25_000);

    const stopOffer = decide(
      makeAttempt(),
      { ...rateLimitObs, failure: { ...rateLimitObs.failure, delivery: "rejected" } },
      route,
      { offer: { delay: () => undefined, decide: () => "stop" } },
      NOW,
      () => 0,
    );
    expect(stopOffer.disposition).toBe("stop");
    expect(stopOffer.stopReason).toBe("policy-offer-stopped");
  });

  test("Ncode subscription_exhausted and usage_limit failures classify as account quota, never burst or harness", () => {
    const route = {
      snapshot: {
        pool: "ncode",
        scopes: ["pool:ncode"],
        accountEpoch: 1,
        modelFamily: "minimax",
      },
    };
    const timed = decide(
      makeAttempt(),
      {
        failure: {
          kind: "quota",
          code: "subscription_exhausted",
          retryAfterMs: 60_000,
          limit: {
            class: "quota",
            scope: "account",
            observedAtMs: NOW,
            resetAtMs: NOW + 60_000,
            confidence: "verified",
            source: "provider:subscription",
          },
        },
        observedAt: NOW,
      },
      route,
      {},
      NOW,
    );
    expect(timed.retryClass).toBe("quota");
    expect(timed.observation.kind).toBe("quota");
    expect(timed.observation.confidence).toBe("verified");
    expect(timed.gateUpdates[0]).toMatchObject({
      scope: "pool:ncode",
      gate: "gated",
      observationKind: "quota",
      untilMs: NOW + 61_000,
    });

    const untimed = decide(
      makeAttempt(),
      {
        failure: {
          kind: "quota",
          code: "usage_limit",
          limit: {
            class: "quota",
            scope: "account",
            observedAtMs: NOW,
            confidence: "verified",
            source: "provider:subscription",
          },
        },
        observedAt: NOW,
      },
      route,
      {},
      NOW,
    );
    expect(untimed.retryClass).toBe("none");
    expect(untimed.observation.kind).toBe("quota");
    expect(untimed.observation.confidence).toBe("verified");
    expect(untimed.disposition).toBe("stop");
  });
});

describe("End-to-end host resilience, fake-clock cooldowns across restart, runner port, ask & adoption", () => {
  test("45-minute timed quota cooldown survives host restart, enforces single half-open probe, and refills FIFO queue", async () => {
    const home = await tempHome();
    const startMs = 1_760_000_000_000;
    const clock = testClock(startMs);
    const resetAtMs = startMs + 45 * 60_000;
    const expectedOpenAt = resetAtMs + 1_000;

    const makeQuotas = () => ({
      strict: true,
      pools: { "openai-main": { concurrency: 2 } },
      routes: { "codex-main": { default: { pool: "openai-main" } } },
    });

    const control1 = new ResilienceControl("codex-main", ["conv-a", "conv-b"]);
    const host1 = createNiwa({ home: home.path, clock });
    host1.use(
      sessions({
        harnesses: [{ instance: makeHarness("codex-main", "codex"), control: control1 }],
        sandbox: openBoxes(),
        quotas: makeQuotas(),
      }),
    );
    await host1.serve();

    let sA: { session: string; ref: string };
    let sB: { session: string; ref: string };
    let subA: { handle: { session: string; operation: string } };
    let subB: { handle: { session: string; operation: string } };

    try {
      sA = await host1.call(sessionStart, { harness: "codex-main", prompt: "", cwd: home.path });
      sB = await host1.call(sessionStart, { harness: "codex-main", prompt: "", cwd: home.path });

      subA = await host1.call(sessionTurnSubmit, { session: sA.session, operation: "op-a", message: "task-a" });
      await eventually(async () => control1.pending.length === 1);

      // Fail task-a with a verified 45-minute timed quota reset -> closes openai-main until resetAtMs + 1000ms!
      control1.pending[0]!.finish({
        kind: "failed",
        failure: {
          kind: "quota",
          code: "rate_limit_exceeded",
          delivery: "rejected",
          limit: {
            class: "quota",
            scope: "account",
            resetAtMs,
            source: "codex:rate-limits",
            confidence: "verified",
          },
        },
      });

      await eventually(async () => (await host1.call(sessionPoolSummary, {})).retrying === 1);
      const summary1 = await host1.call(sessionPoolSummary, {});
      expect(summary1.coolingAccounts).toBe(1);
      expect(summary1.retrying).toBe(1);

      // Submit task-b while pool is cooling -> MUST stay queued, ZERO provider calls!
      subB = await host1.call(sessionTurnSubmit, { session: sB.session, operation: "op-b", message: "task-b" });
      const retryingOps = await host1.call(sessionPoolOperations, { tab: "retrying" });
      expect(retryingOps.items).toHaveLength(1);
      expect(retryingOps.items[0]?.ticket).toBeUndefined(); // Sleeping retry holds no FIFO ticket!
      expect(retryingOps.items[0]?.effectiveDue).toBe(expectedOpenAt);

      // Operator probe before cooldown expires MUST return `too-early` and dispatch ZERO synthetic turns!
      const poolRow = (await host1.call(sessionPoolList, {})).items[0]!;
      expect(poolRow.gate).toBe("gated");
      expect(poolRow.untilMs).toBe(expectedOpenAt);
      const earlyProbe = await host1.call(sessionPoolProbe, {
        scope: poolRow.scope,
        expectedGeneration: poolRow.generation,
        key: "probe-early",
        reason: "check early",
      });
      expect(earlyProbe.state).toBe("too-early");
      expect(earlyProbe.eligibleAt).toBe(expectedOpenAt);
      expect(control1.sends).toHaveLength(1);

      // Advance fake clock 20 minutes mid-cooldown -> STILL gated, zero dispatch.
      await clock.advance(20 * 60_000);
      expect(control1.sends).toHaveLength(1);
    } finally {
      await host1.close();
    }

    // Boot host2 on the SAME temp home and fake clock mid-cooldown!
    const control2 = new ResilienceControl("codex-main");
    const host2 = createNiwa({ home: home.path, clock });
    host2.use(
      sessions({
        harnesses: [{ instance: makeHarness("codex-main", "codex"), control: control2 }],
        sandbox: openBoxes(),
        quotas: makeQuotas(),
      }),
    );
    await host2.serve();
    try {
      // Persisted cooldown & due timestamp MUST survive unchanged (NOT redrawn!).
      const poolAfterRestart = (await host2.call(sessionPoolList, {})).items[0]!;
      expect(poolAfterRestart.gate).toBe("gated");
      expect(poolAfterRestart.untilMs).toBe(expectedOpenAt);
      expect(control2.sends).toHaveLength(0);

      // Advance fake clock right past resetAtMs + 1000ms -> EXACTLY ONE half-open probe dispatches!
      await clock.advance(25 * 60_000 + 1_000);
      await eventually(async () => control2.pending.length === 1);
      // Allow a brief tick to verify the second waiting session stays behind the half-open fence!
      await Bun.sleep(40);
      expect(control2.pending).toHaveLength(1);
      const halfOpenPool = (await host2.call(sessionPoolList, {})).items[0]!;
      expect(halfOpenPool.gate).toBe("half-open");

      // Complete the probe -> gate opens & automatically dispatches the second waiting session!
      const firstProbe = control2.pending[0]!;
      firstProbe.finish({ answer: `done:${firstProbe.message}` });
      await eventually(async () => control2.pending.length === 2);
      const secondTurn = control2.pending[1]!;
      secondTurn.finish({ answer: `done:${secondTurn.message}` });

      const [resA, resB] = await Promise.all([
        host2.call(sessionTurnWait, { ...subA.handle, timeoutMs: 5_000 }),
        host2.call(sessionTurnWait, { ...subB.handle, timeoutMs: 5_000 }),
      ]);
      expect(resA).toMatchObject({ status: "completed", value: "done:task-a" });
      expect(resB).toMatchObject({ status: "completed", value: "done:task-b" });

      const openedPool = (await host2.call(sessionPoolList, {})).items[0]!;
      expect(openedPool.gate).toBe("open");
    } finally {
      await host2.close();
      await home.cleanup();
    }
  });

  test("coordinated 3-session overload smoothing trips only on 3rd distinct session and never affects unrelated pools", async () => {
    const home = await tempHome();
    const clock = testClock(1_760_000_000_000);
    const controlAnth = new ResilienceControl("claude-ov");
    const controlOther = new ResilienceControl("codex-other");
    const host = createNiwa({ home: home.path, clock });
    host.use(
      sessions({
        harnesses: [
          { instance: makeHarness("claude-ov", "claude"), control: controlAnth },
          { instance: makeHarness("codex-other", "codex"), control: controlOther },
        ],
        sandbox: openBoxes(),
        quotas: {
          strict: true,
          pools: {
            "anth-main": { concurrency: 3 },
            "openai-other": { concurrency: 2 },
          },
          routes: {
            "claude-ov": { default: { pool: "anth-main" } },
            "codex-other": { default: { pool: "openai-other" } },
          },
        },
      }),
    );
    await host.serve();
    try {
      const s1 = await host.call(sessionStart, { harness: "claude-ov", prompt: "", cwd: home.path });
      const s2 = await host.call(sessionStart, { harness: "claude-ov", prompt: "", cwd: home.path });
      const s3 = await host.call(sessionStart, { harness: "claude-ov", prompt: "", cwd: home.path });
      const sOther = await host.call(sessionStart, { harness: "codex-other", prompt: "", cwd: home.path });

      await host.call(sessionTurnSubmit, { session: s1.session, operation: "ov-1", message: "m1" });
      await host.call(sessionTurnSubmit, { session: s2.session, operation: "ov-2", message: "m2" });
      await host.call(sessionTurnSubmit, { session: s3.session, operation: "ov-3", message: "m3" });
      await eventually(async () => controlAnth.pending.length === 3);

      // Fail session 1 and 2 with 529 overloaded -> NO shared smoothing yet!
      controlAnth.pending[0]!.finish({ kind: "failed", failure: { kind: "overloaded", code: "http:529", delivery: "rejected" } });
      controlAnth.pending[1]!.finish({ kind: "failed", failure: { kind: "overloaded", code: "http:529", delivery: "rejected" } });
      await eventually(async () => (await host.call(sessionPoolSummary, {})).retrying === 2);
      const listBefore3 = await host.call(sessionPoolList, {});
      expect(listBefore3.items.find((p) => p.id === "anth-main")?.protections ?? []).toHaveLength(0);

      // Fail 3rd distinct session within 10s -> trips overload smoothing protection!
      controlAnth.pending[2]!.finish({ kind: "failed", failure: { kind: "overloaded", code: "http:529", delivery: "rejected" } });
      await eventually(async () => {
        const list = await host.call(sessionPoolList, {});
        return (list.items.find((p) => p.id === "anth-main")?.protections?.length ?? 0) >= 1;
      });
      const listAfter3 = await host.call(sessionPoolList, {});
      const anthPool = listAfter3.items.find((p) => p.id === "anth-main")!;
      expect(anthPool.protections?.[0]).toMatchObject({ kind: "overload", gate: "gated", affectedSessions: 3 });

      // Unrelated pool (`openai-other`) MUST stay completely open and unaffected!
      const otherPool = listAfter3.items.find((p) => p.id === "openai-other")!;
      expect(otherPool.gate).toBe("open");
      expect(otherPool.protections ?? []).toHaveLength(0);
      await host.call(sessionTurnSubmit, { session: sOther.session, operation: "other-1", message: "unblocked" });
      await eventually(async () => controlOther.pending.length === 1);
      controlOther.pending[0]!.finish({ answer: "other-ok" });
      expect(
        await host.call(sessionTurnWait, { session: sOther.ref, operation: "other-1", timeoutMs: 3_000 }),
      ).toMatchObject({ status: "completed", value: "other-ok" });
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("internal runner port (prepare/inspect/stop), non-host FORBIDDEN, cancel-before-prepare tombstone, and crash recovery", async () => {
    const home = await tempHome();
    const clock = testClock(1_760_000_000_000);
    const control1 = new ResilienceControl("claude-runner");
    control1.disposeClosesLife = false;
    const host1 = createNiwa({ home: home.path, clock });
    host1.use(
      sessions({
        harnesses: [{ instance: makeHarness("claude-runner", "claude"), control: control1 }],
        sandbox: openBoxes(),
      }),
    );
    await host1.serve();

    const nonHost = await connect({
      home: home.path,
      id: "client-non-host",
      token: host1.issueToken(principalOf("run", "run-ext"), { grant: grant(["call:*"]) }),
    });

    let sessionIdStr: string;
    try {
      // External clients MUST be refused FORBIDDEN on internal runner actions.
      await expect(
        nonHost.call(sessionOperationPrepare, {
          op: "ext-op",
          action: sessionTurn.name,
          input: {},
          digest: "d1",
          until: "settled",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(nonHost.call(sessionOperationInspect, { op: "ext-op" })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        nonHost.call(sessionOperationStop, { op: "ext-op", reason: "nope" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      const started = await host1.call(sessionStart, { harness: "claude-runner", prompt: "", cwd: home.path });
      sessionIdStr = started.session;

      // 1. Cancel-before-prepare tombstone prevents late prepare from ever launching!
      const tomb = await host1.call(sessionOperationStop, {
        op: "wf-op-tomb",
        reason: "run cancelled early",
        run: "run-1",
      });
      expect(tomb.state).toBe("cancelled");
      const latePrep = await host1.call(sessionOperationPrepare, {
        op: "wf-op-tomb",
        action: sessionTurn.name,
        input: { session: sessionIdStr, prompt: "must-never-run", wait: true },
        digest: "d-tomb",
        until: "settled",
        run: "run-1",
      });
      expect(latePrep.state).toBe("cancelled");
      expect(control1.sends).toHaveLength(0);

      // 2. Prepared operation completes -> inspect returns committed milestone result!
      const prepOk = await host1.call(sessionOperationPrepare, {
        op: "wf-op-ok",
        action: sessionTurn.name,
        input: { session: sessionIdStr, prompt: "do-work", wait: true },
        digest: "d-ok",
        until: "settled",
        run: "run-1",
      });
      expect(["queued", "reserved", "dispatching", "running"]).toContain(prepOk.state);
      await eventually(async () => control1.pending.some((p) => p.message === "do-work"));
      control1.pending.find((p) => p.message === "do-work")!.finish({ answer: "runner-result" });
      await eventually(async () => (await host1.call(sessionOperationInspect, { op: "wf-op-ok", until: "settled" })).status === "ready");
      const ready = await host1.call(sessionOperationInspect, { op: "wf-op-ok", until: "settled", ack: true });
      expect(ready.status).toBe("ready");
      if (ready.status === "ready") {
        expect(ready.result).toMatchObject({ result: { status: "completed", value: "runner-result" } });
      }

      // 3. Prepare a 2nd op and crash host1 mid-flight -> host2 startup recovery marks it `uncertain`!
      await host1.call(sessionOperationPrepare, {
        op: "wf-op-crash",
        action: sessionTurn.name,
        input: { session: sessionIdStr, prompt: "crash-mid-turn", wait: true },
        digest: "d-crash",
        until: "settled",
        run: "run-1",
      });
      await eventually(async () => control1.pending.some((p) => p.message === "crash-mid-turn"));
    } finally {
      await nonHost.close();
      await host1.close();
    }

    const control2 = new ResilienceControl("claude-runner");
    const host2 = createNiwa({ home: home.path, clock });
    host2.use(
      sessions({
        harnesses: [{ instance: makeHarness("claude-runner", "claude"), control: control2 }],
        sandbox: openBoxes(),
      }),
    );
    await host2.serve();
    try {
      // Completed result survives restart idempotently.
      const reInspected = await host2.call(sessionOperationInspect, { op: "wf-op-ok", until: "settled" });
      expect(reInspected.status).toBe("ready");

      // Mid-flight background op recovered as `uncertain` (never silently resent!).
      const crashed = await host2.call(sessionOperationInspect, { op: "wf-op-crash" });
      expect(crashed.status).toBe("uncertain");
      expect(control2.sends).toHaveLength(0);

      // Owner resolves with `absent` -> requeues and completes cleanly!
      const resolveTab = await host2.call(sessionPoolOperations, { tab: "resolve" });
      const row = resolveTab.items.find((r) => r.operation === "wf-op-crash")!;
      expect(row).toBeDefined();
      await host2.call(sessionOperationResolve, {
        operation: row.operation,
        key: "res-absent-1",
        reason: "verified provider never received turn",
        expectedRev: row.revision,
        evidenceRef: "trace:absent",
        decision: "absent",
      });
      await eventually(async () => control2.pending.some((p) => p.message === "crash-mid-turn"));
      control2.pending.find((p) => p.message === "crash-mid-turn")!.finish({ answer: "recovered-ok" });
      await eventually(async () => (await host2.call(sessionOperationInspect, { op: "wf-op-crash", until: "settled" })).status === "ready");
    } finally {
      await host2.close();
      await home.cleanup();
    }
  });

  test("unified session.ask retries both native control.ask and emulated submit-answer with independent 3 validation repairs", async () => {
    const home = await tempHome();
    const clock = testClock(1_760_000_000_000);
    const nativeControl = new ResilienceControl("native-ask");
    const emulatedControl = new ResilienceControl("emulated-ask");

    const ANSWER_SCHEMA = {
      type: "object",
      properties: { verdict: { type: "string" } },
      required: ["verdict"],
    } as const;

    // Native control.ask: fails twice with 429 (transport retry), then returns 2 schema-invalid answers
    // (validation repairs 1 & 2), then returns valid JSON on call 5!
    nativeControl.onAsk = async (id, _opts, callNum) => {
      if (callNum <= 2) {
        const err = Object.assign(new Error("rate limited"), {
          status: 429,
          retryAfterMs: 2_000,
          effectPossible: false,
        });
        throw err;
      }
      if (callNum <= 4) {
        return { session: id, value: { wrongField: callNum } as never, at: timestamp(clock.now()) };
      }
      return { session: id, value: { verdict: "native-approved" }, at: timestamp(clock.now()) };
    };

    const host = createNiwa({ home: home.path, clock });
    host.use(
      sessions({
        harnesses: [
          { instance: makeHarness("native-ask", "claude", { nativeAsk: true }), control: nativeControl },
          { instance: makeHarness("emulated-ask", "opencode", { nativeAsk: false }), control: emulatedControl },
        ],
        niwaMcp: { command: "niwa", args: ["mcp"] },
        sandbox: openBoxes(),
      }),
    );
    await host.serve();
    try {
      // 1. Native control.ask path.
      const sNative = await host.call(sessionStart, { harness: "native-ask", prompt: "", cwd: home.path });
      const nativeAskPromise = host.call(sessionAsk, {
        session: sNative.session,
        prompt: "decide natively",
        schema: ANSWER_SCHEMA,
      });
      await eventually(async () => nativeControl.asks.length === 1);
      await clock.advance(3_000);
      await eventually(async () => nativeControl.asks.length === 2);
      await clock.advance(5_000);
      const nativeResult = await nativeAskPromise;
      expect(nativeResult.value).toEqual({ verdict: "native-approved" });
      expect(nativeControl.asks).toHaveLength(5);

      // 2. Emulated submit-answer path: turn 1 fails with 429 (rejected), retries via host clock,
      // then submits answer via session.submit-answer AND rejects replayed stale nonce!
      let emulatedSendCount = 0;
      let capturedNonce = "";
      let sessionClientPromise: Promise<void> | undefined;
      emulatedControl.onSend = (id, message, turn, hub) => {
        emulatedSendCount += 1;
        queueMicrotask(() => {
          hub.emit({ kind: "turn-started", turn, at: clock.now() });
          if (emulatedSendCount === 1) {
            hub.emit({
              kind: "turn-ended",
              turn,
              at: clock.now(),
              outcome: "failed",
              failure: {
                kind: "rate-limit",
                code: "http:429",
                retryAfterMs: 2_000,
                delivery: "rejected",
              } as never,
            });
            return;
          }
          const match = /nonce[^\w-]+([A-Za-z0-9_-]+)/i.exec(message) ?? /(ask-[0-9a-f-]+)/i.exec(message);
          capturedNonce = match?.[1] ?? "";
          const tok = emulatedControl.tokens.get(id.native)!;
          sessionClientPromise = (async () => {
            const client = await connect({ home: home.path, id: `em-${String(turn)}`, token: tok });
            try {
              // First submit invalid schema payload -> rejected cleanly without consuming the question!
              await expect(
                client.call(actionName("submit-answer"), { question: capturedNonce, value: { wrong: 1 } }),
              ).rejects.toThrow();
              // Now submit valid payload -> resolves ask durably!
              await client.call(actionName("submit-answer"), {
                question: capturedNonce,
                value: { verdict: "emulated-approved" },
              });
              // Replaying the same nonce MUST be refused cleanly!
              await expect(
                client.call(actionName("submit-answer"), {
                  question: capturedNonce,
                  value: { verdict: "replay" },
                }),
              ).rejects.toThrow();
            } finally {
              await client.close();
              hub.emit({ kind: "turn-ended", turn, at: clock.now(), outcome: "completed", answer: "done" });
            }
          })();
        });
      };

      const sEm = await host.call(sessionStart, { harness: "emulated-ask", prompt: "", cwd: home.path });
      const emAskPromise = host.call(sessionAsk, {
        session: sEm.session,
        prompt: "decide emulated",
        schema: ANSWER_SCHEMA,
      });
      await eventually(async () => emulatedSendCount === 1);
      // Advance fake clock past 429 retryAfterMs (2s + <=250ms spread).
      await clock.advance(3_000);
      const emResult = await emAskPromise;
      await sessionClientPromise;
      expect(emResult.value).toEqual({ verdict: "emulated-approved" });
      expect(emulatedSendCount).toBe(2);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("rejects >1 SESSION_RETRY policy offers on boot and adopts provably pending v1 entries via session.retry.adopt", async () => {
    // 1. Installing 2 SESSION_RETRY policy offers MUST refuse session execution (>1 forbidden)!
    const homeBad = await tempHome();
    const offerPlugin = (name: string): Plugin => ({
      name,
      setup(api) {
        api.offer(SESSION_RETRY, { delay: () => 5_000 });
      },
    });
    const badHost = createNiwa({ home: homeBad.path });
    const badControl = new ResilienceControl("bad-retry-h");
    badHost.use(
      sessions({
        harnesses: [{ instance: makeHarness("bad-retry-h", "codex"), control: badControl }],
        sandbox: openBoxes(),
      }),
    );
    badHost.use(offerPlugin("retry-offer-1"));
    badHost.use(offerPlugin("retry-offer-2"));
    await badHost.serve();
    try {
      await expect(
        badHost.call(sessionStart, { harness: "bad-retry-h", prompt: "", cwd: homeBad.path }),
      ).rejects.toThrow(/at most one retry policy provider/i);
    } finally {
      await badHost.close().catch(() => undefined);
      await homeBad.cleanup();
    }

    // 2. session.retry.adopt adopts pending v1 retry entry & skips not-found/cancelled entries!
    const home = await tempHome();
    const clock = testClock(1_760_000_000_000);
    const control = new ResilienceControl("codex-adopt");
    const host = createNiwa({ home: home.path, clock });
    host.use(
      sessions({
        harnesses: [{ instance: makeHarness("codex-adopt", "codex"), control }],
        sandbox: openBoxes(),
      }),
    );
    await host.serve();

    const nonHost = await connect({
      home: home.path,
      id: "non-host-adopt",
      token: host.issueToken(principalOf("run", "r1"), { grant: grant(["call:*"]) }),
    });
    try {
      await expect(
        nonHost.call(sessionRetryAdopt, { entries: [] }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      const started = await host.call(sessionStart, { harness: "codex-adopt", prompt: "", cwd: home.path });
      const opKey = "session-retry:v1-adopt-1";
      await host.emit(SessionRetryScheduled, {
        session: started.ref,
        logicalTurn: 1,
        previousTurn: 1,
        attempt: 2,
        operation: opKey,
        dueAt: clock.now() + 5_000,
        failure: { kind: "rate-limit", code: "http:429" },
      });

      const adopted = await host.call(sessionRetryAdopt, {
        entries: [
          { key: "k-valid", session: started.ref, operation: opKey, dueAt: clock.now() + 5_000 },
          { key: "k-missing", session: started.ref, operation: "session-retry:missing" },
        ],
      });
      expect(adopted.adopted).toEqual(["k-valid"]);
      expect(adopted.skipped).toEqual([{ key: "k-missing", reason: "not-found" }]);
    } finally {
      await nonHost.close();
      await host.close();
      await home.cleanup();
    }
  });

  test("half-open pool unlocks on first verified mid-turn progress, drains siblings while keeping probe charge, ignores non-progress events, and emits one recovered observation", async () => {
    const home = await tempHome();
    const startMs = 1_760_000_000_000;
    const clock = testClock(startMs);
    const resetAtMs = startMs + 60_000;
    const expectedOpenAt = resetAtMs + 1_000;

    const control = new ResilienceControl("claude-midturn", ["conv-a", "conv-b", "conv-c"]);
    const host = createNiwa({ home: home.path, clock });
    host.use(
      sessions({
        harnesses: [{ instance: makeHarness("claude-midturn", "claude"), control }],
        sandbox: openBoxes(),
        quotas: {
          strict: true,
          pools: { "anthropic-main": { concurrency: 2 } },
          routes: { "claude-midturn": { default: { pool: "anthropic-main" } } },
        },
      }),
    );
    await host.serve();
    try {
      const sA = await host.call(sessionStart, { harness: "claude-midturn", prompt: "", cwd: home.path });
      const sB = await host.call(sessionStart, { harness: "claude-midturn", prompt: "", cwd: home.path });
      const sC = await host.call(sessionStart, { harness: "claude-midturn", prompt: "", cwd: home.path });

      const subA = await host.call(sessionTurnSubmit, { session: sA.session, operation: "mid-a", message: "task-a" });
      await eventually(async () => control.pending.length === 1);

      // Fail task-a with a verified timed quota reset -> gates anthropic-main.
      control.pending[0]!.finish({
        kind: "failed",
        failure: {
          kind: "quota",
          code: "rate_limit_exceeded",
          delivery: "rejected",
          limit: {
            class: "quota",
            scope: "account",
            resetAtMs,
            observedAtMs: clock.now(),
            source: "claude:rate-limits",
            confidence: "verified",
          },
        },
      });
      await eventually(async () => (await host.call(sessionPoolList, {})).items[0]?.gate === "gated");

      // Queue two siblings behind the gate.
      const subB = await host.call(sessionTurnSubmit, { session: sB.session, operation: "mid-b", message: "task-b" });
      const subC = await host.call(sessionTurnSubmit, { session: sC.session, operation: "mid-c", message: "task-c" });
      expect(control.sends).toHaveLength(1);

      // Advance past reset -> EXACTLY ONE half-open probe dispatches.
      await clock.advance(61_000);
      await eventually(async () => control.pending.length === 2);
      const probeTurn = control.pending[1]!;
      const probeHub = control.hubs.get(probeTurn.nativeId)!;

      // Non-progress local/generic events MUST NOT unlock half-open.
      probeHub.emit({ kind: "model", model: "claude-opus-4-6" as never });
      probeHub.emit({ kind: "activity", at: clock.now(), detail: "system:init" });
      probeHub.emit({ kind: "activity", at: clock.now(), detail: "rate_limit_event" });
      probeHub.emit({ kind: "activity", at: clock.now(), detail: "text" });
      probeHub.emit({ kind: "mcp-status", at: clock.now(), server: "niwa", status: "connected" });
      probeHub.emit({ kind: "compaction", at: clock.now() });
      await Bun.sleep(40);
      expect(control.pending).toHaveLength(2);
      const stillHalfOpen = (await host.call(sessionPoolList, {})).items[0]!;
      expect(stillHalfOpen.gate).toBe("half-open");
      expect(stillHalfOpen.active).toBe(1);

      // First verified provider-side mid-turn progress unlocks half-open immediately while probe is STILL running!
      probeHub.emit({
        kind: "tool-call",
        at: clock.now(),
        callId: "tc-1",
        name: "read",
        category: "read",
      });
      await eventually(async () => control.pending.length === 3);
      const openedMidTurn = (await host.call(sessionPoolList, {})).items[0]!;
      expect(openedMidTurn.gate).toBe("open");
      // Probe STILL holds its 1 concurrency charge, so cap=2 runs probe + 1 sibling while 3rd stays queued!
      expect(openedMidTurn.active).toBe(2);
      expect(openedMidTurn.queued).toBe(1);
      await Bun.sleep(40);
      expect(control.pending).toHaveLength(3);

      // Repeated mid-turn progress events are idempotent and MUST NOT emit extra recovery observations.
      probeHub.emit({
        kind: "tool-result",
        at: clock.now(),
        callId: "tc-1",
        name: "read",
        category: "read",
        ok: true,
      });
      probeHub.emit({
        kind: "tool-call",
        at: clock.now(),
        callId: "tc-2",
        name: "edit",
        category: "edit",
      });
      probeHub.emit({ kind: "assistant", at: clock.now(), text: "working on step 2" });
      probeHub.emit({ kind: "thinking", at: clock.now(), text: "checking tests", redacted: false });

      // Completing the probe frees its concurrency slot and drains the 3rd queued sibling.
      probeTurn.finish({ answer: `done:${probeTurn.message}` });
      await eventually(async () => control.pending.length === 4);
      control.pending[2]!.finish({ answer: `done:${control.pending[2]!.message}` });
      control.pending[3]!.finish({ answer: `done:${control.pending[3]!.message}` });

      const [resA, resB, resC] = await Promise.all([
        host.call(sessionTurnWait, { ...subA.handle, timeoutMs: 5_000 }),
        host.call(sessionTurnWait, { ...subB.handle, timeoutMs: 5_000 }),
        host.call(sessionTurnWait, { ...subC.handle, timeoutMs: 5_000 }),
      ]);
      expect(resA).toMatchObject({ status: "completed", value: "done:task-a" });
      expect(resB).toMatchObject({ status: "completed", value: "done:task-b" });
      expect(resC).toMatchObject({ status: "completed", value: "done:task-c" });

      // Verify exactly ONE verified `recovered` observation was emitted across progress + terminal completion.
      await eventually(async () => {
        const obs = await host.records.read({ types: [SessionProviderObserved.name] });
        return obs.some((r) => (r.data as { kind?: string }).kind === "recovered");
      });
      const observed = await host.records.read({ types: [SessionProviderObserved.name] });
      const recovered = observed.filter(
        (r) =>
          (r.data as { scope?: string; kind?: string }).scope === "pool:anthropic-main" &&
          (r.data as { kind?: string }).kind === "recovered",
      );
      expect(recovered).toHaveLength(1);
      expect(recovered[0]?.data).toMatchObject({
        pool: "anthropic-main",
        scope: "pool:anthropic-main",
        kind: "recovered",
        confidence: "verified",
      });
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("probe that unlocked half-open mid-turn re-gates cleanly with a new generation on a later-round quota error", async () => {
    const home = await tempHome();
    const startMs = 1_760_000_000_000;
    const clock = testClock(startMs);
    const resetAtMs1 = startMs + 60_000;

    const control = new ResilienceControl("claude-regate", ["conv-a", "conv-b", "conv-c"]);
    const host = createNiwa({ home: home.path, clock });
    host.use(
      sessions({
        harnesses: [{ instance: makeHarness("claude-regate", "claude"), control }],
        sandbox: openBoxes(),
        quotas: {
          strict: true,
          pools: { "anthropic-main": { concurrency: 2 } },
          routes: { "claude-regate": { default: { pool: "anthropic-main" } } },
        },
      }),
    );
    await host.serve();
    try {
      const sA = await host.call(sessionStart, { harness: "claude-regate", prompt: "", cwd: home.path });
      const sB = await host.call(sessionStart, { harness: "claude-regate", prompt: "", cwd: home.path });
      const sC = await host.call(sessionStart, { harness: "claude-regate", prompt: "", cwd: home.path });

      const subA = await host.call(sessionTurnSubmit, { session: sA.session, operation: "rg-a", message: "task-a" });
      await eventually(async () => control.pending.length === 1);
      control.pending[0]!.finish({
        kind: "failed",
        failure: {
          kind: "quota",
          code: "rate_limit_exceeded",
          delivery: "rejected",
          limit: {
            class: "quota",
            scope: "account",
            resetAtMs: resetAtMs1,
            observedAtMs: clock.now(),
            source: "claude:rate-limits",
            confidence: "verified",
          },
        },
      });
      await eventually(async () => (await host.call(sessionPoolList, {})).items[0]?.gate === "gated");

      const subB = await host.call(sessionTurnSubmit, { session: sB.session, operation: "rg-b", message: "task-b" });
      const handlesByMsg = new Map([
        ["task-a", subA.handle],
        ["task-b", subB.handle],
      ]);

      // Advance past first cooldown -> probe dispatches, unlocks on first mid-turn assistant output, sibling starts.
      await clock.advance(61_000);
      await eventually(async () => control.pending.length === 2);
      const probeTurn = control.pending[1]!;
      control.hubs.get(probeTurn.nativeId)!.emit({ kind: "assistant", at: clock.now(), text: "round 1 complete" });
      await eventually(async () => control.pending.length === 3);
      const siblingTurn = control.pending[2]!;

      const openedPool = (await host.call(sessionPoolList, {})).items[0]!;
      expect(openedPool.gate).toBe("open");
      const openGeneration = openedPool.generation;

      // Later round in the SAME probe turn hits a fresh quota error -> pool re-gates with a bumped generation!
      const resetAtMs2 = clock.now() + 120_000;
      probeTurn.finish({
        kind: "failed",
        failure: {
          kind: "quota",
          code: "rate_limit_exceeded",
          delivery: "rejected",
          limit: {
            class: "quota",
            scope: "account",
            resetAtMs: resetAtMs2,
            observedAtMs: clock.now(),
            source: "claude:rate-limits",
            confidence: "verified",
          },
        },
      });
      await eventually(async () => {
        const p = (await host.call(sessionPoolList, {})).items[0]!;
        return p.gate === "gated" && p.generation > openGeneration;
      });
      const regated = (await host.call(sessionPoolList, {})).items[0]!;
      expect(regated.gate).toBe("gated");
      expect(regated.untilMs).toBe(resetAtMs2 + 1_000);
      expect(regated.generation).toBeGreaterThan(openGeneration);

      // A newly queued 3rd session stays behind the fresh gate even after the already-running sibling completes.
      const subC = await host.call(sessionTurnSubmit, { session: sC.session, operation: "rg-c", message: "task-c" });
      siblingTurn.finish({ answer: `done:${siblingTurn.message}` });
      expect(
        await host.call(sessionTurnWait, { ...handlesByMsg.get(siblingTurn.message)!, timeoutMs: 5_000 }),
      ).toMatchObject({
        status: "completed",
        value: `done:${siblingTurn.message}`,
      });
      await Bun.sleep(40);
      expect(control.pending).toHaveLength(3);

      // Advance past second cooldown -> queued work resumes and completes cleanly.
      await clock.advance(121_000);
      await eventually(async () => control.pending.length === 4);
      control.pending[3]!.finish({ answer: `done:${control.pending[3]!.message}` });
      await eventually(async () => control.pending.length === 5);
      control.pending[4]!.finish({ answer: `done:${control.pending[4]!.message}` });
      const [probeRes, resC] = await Promise.all([
        host.call(sessionTurnWait, { ...handlesByMsg.get(probeTurn.message)!, timeoutMs: 5_000 }),
        host.call(sessionTurnWait, { ...subC.handle, timeoutMs: 5_000 }),
      ]);
      expect(probeRes).toMatchObject({ status: "completed", value: `done:${probeTurn.message}` });
      expect(resC).toMatchObject({ status: "completed", value: "done:task-c" });
      expect((await host.call(sessionPoolList, {})).items[0]?.gate).toBe("open");
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("flushOutbox drains rows enqueued during an active flush and stays reusable after an empty flush", async () => {
    const sqlite = new Database(":memory:");
    for (const migration of SESSIONS_MIGRATIONS) {
      if (migration.sql) sqlite.exec(migration.sql);
    }
    const client = drizzle(sqlite) as unknown as DrizzleDb;
    const emitted: string[] = [];
    let releaseFirst!: () => void;
    const firstEmitStarted = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let resumeFirst!: () => void;
    const firstEmitGate = new Promise<void>((resolve) => {
      resumeFirst = resolve;
    });

    const ledger = new OperationsLedger({
      db: () => client,
      transaction: (fn) => fn(client),
      policy: new QuotaPolicy({}),
      now: () => 1_760_000_000_000,
      emitRecord: async (_type, _data, id) => {
        emitted.push(id);
        if (emitted.length === 1) {
          releaseFirst();
          await firstEmitGate;
        }
      },
    });

    try {
      // An empty flush must not leave the single-flight guard stuck.
      expect(await ledger.flushOutbox()).toBe(0);

      const id1 = ledger.enqueueOutbox(client, "pool:a", 1, SessionProviderObserved, {
        pool: "a",
        scope: "pool:a",
        attemptRef: "op-1#1",
        kind: "recovered",
        observedAt: 1_760_000_000_000,
        confidence: "verified",
      });
      const flush1 = ledger.flushOutbox();
      await firstEmitStarted;

      // Enqueue a second row and trigger a concurrent flush while flush1 is in flight.
      const id2 = ledger.enqueueOutbox(client, "pool:a", 2, SessionProviderObserved, {
        pool: "a",
        scope: "pool:a",
        attemptRef: "op-2#1",
        kind: "recovered",
        observedAt: 1_760_000_000_001,
        confidence: "verified",
      });
      const flush2 = ledger.flushOutbox();
      resumeFirst();
      await Promise.all([flush1, flush2]);

      expect(emitted).toEqual([id1, id2]);
      const unsent = sqlite.query<{ c: number }, []>("SELECT count(*) AS c FROM session_quota_outbox WHERE sent_at IS NULL").get();
      expect(unsent?.c).toBe(0);

      // A third row enqueued right after flush1/flush2 complete must still flush cleanly.
      const id3 = ledger.enqueueOutbox(client, "pool:a", 3, SessionProviderObserved, {
        pool: "a",
        scope: "pool:a",
        attemptRef: "op-3#1",
        kind: "recovered",
        observedAt: 1_760_000_000_002,
        confidence: "verified",
      });
      expect(await ledger.flushOutbox()).toBe(1);
      expect(emitted).toEqual([id1, id2, id3]);
    } finally {
      ledger.dispose();
      sqlite.close();
    }
  });
});
