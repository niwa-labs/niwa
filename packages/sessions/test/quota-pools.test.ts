// Subscription pools, nested lanes, multi-provider routing, durable FIFO admission,
// fail-fast tryAdmit, process-pool decoupling, host pool projections/controls, and sanitized telemetry.

import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";

import {
  CallError,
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
  CompactResult,
  DeliveryReceipt,
  Harness,
  HarnessBinding,
  LifeEvent,
  SessionControl,
  SessionId,
  SessionState,
  StartOptions,
  StartedSession,
} from "@niwa-labs/harness";
import {
  connect,
  createNiwa,
  eventually,
  openBoxes,
  ownerTokenOf,
  tempHome,
  testClock,
} from "@niwa-labs/testing";

import {
  QuotaConfigError,
  QuotaPolicy,
  QuotaRouteError,
  SessionPoolControlled,
  SessionToolDelta,
  SessionTurnSettled,
  sessionCompact,
  sessionEnd,
  sessionInterrupt,
  sessionMessageSend,
  sessionMessageTarget,
  sessionOperationCancel,
  sessionOperationGet,
  sessionOperationResolve,
  sessionPoolList,
  sessionPoolOperations,
  sessionPoolProbe,
  sessionPoolRelease,
  sessionPoolResolve,
  sessionPoolSummary,
  sessionSend,
  sessionStart,
  sessionTurnSubmit,
  sessionTurnWait,
  sessions,
} from "../src/index.ts";
import type { Quotas } from "../src/index.ts";

function makeHarness(
  id: string,
  kind: string,
  opts?: { readonly model?: string; readonly quotaPool?: string; readonly compact?: boolean },
): Harness {
  return {
    id: harnessId(id),
    kind: harnessKind(kind),
    machine: machineId("machine-1"),
    home: `/tmp/${id}-home`,
    ...(opts?.model === undefined ? {} : { model: opts.model }),
    ...(opts?.quotaPool === undefined ? {} : { quotaPool: opts.quotaPool }),
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: true,
        ask: true,
        compact: opts?.compact ?? true,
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
    readonly failure?: Record<string, unknown>;
  }) => void;
}

class ControlledHarness implements SessionControl {
  readonly hubs = new Map<string, LifeEventHub>();
  readonly turns = new Map<string, number>();
  readonly alive = new Set<string>();
  readonly starts: StartOptions[] = [];
  readonly resumes: Array<{ nativeId: string }> = [];
  readonly sends: Array<{ nativeId: string; message: string; turn: number }> = [];
  readonly compacts: string[] = [];
  readonly interrupts: string[] = [];
  readonly closes: string[] = [];
  readonly pending: PendingTurn[] = [];
  autoComplete = false;
  nextSendError?: Error;
  #seq = 0;

  constructor(readonly hId: string) {}

  #hubOf(nativeId: string): LifeEventHub {
    let hub = this.hubs.get(nativeId);
    if (hub === undefined) {
      hub = new LifeEventHub();
      this.hubs.set(nativeId, hub);
    }
    return hub;
  }

  async start(options: StartOptions): Promise<StartedSession> {
    this.starts.push(options);
    const nativeId = `n-${String(++this.#seq)}`;
    this.alive.add(nativeId);
    const hub = new LifeEventHub();
    this.hubs.set(nativeId, hub);
    const id = sessionId(harnessId(this.hId), nativeId);
    const promptText = options.prompt.sections.map((s) => s.text).join("\n").trim();
    if (promptText.length === 0) return { session: id };
    const t = (this.turns.get(nativeId) ?? 0) + 1;
    this.turns.set(nativeId, t);
    const receipt: DeliveryReceipt = { status: "started", turn: t, at: timestamp(Date.now()) };
    this.#scheduleTurn(nativeId, t, promptText);
    return { session: id, first: receipt };
  }

  async resume(id: SessionId): Promise<void> {
    this.resumes.push({ nativeId: id.native });
    this.alive.add(id.native);
    this.hubs.set(id.native, new LifeEventHub());
  }

  async send(id: SessionId, message: string): Promise<DeliveryReceipt> {
    if (this.nextSendError !== undefined) {
      const err = this.nextSendError;
      this.nextSendError = undefined;
      throw err;
    }
    const t = (this.turns.get(id.native) ?? 0) + 1;
    this.turns.set(id.native, t);
    this.sends.push({ nativeId: id.native, message, turn: t });
    this.#scheduleTurn(id.native, t, message);
    return { status: "started", turn: t, at: timestamp(Date.now()) };
  }

  #scheduleTurn(nativeId: string, turn: number, message: string): void {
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
    if (this.autoComplete) {
      queueMicrotask(() => {
        hub.emit({ kind: "turn-started", turn, at: Date.now() });
        finish();
      });
    } else {
      queueMicrotask(() => {
        hub.emit({ kind: "turn-started", turn, at: Date.now() });
      });
      this.pending.push({ nativeId, turn, message, finish });
    }
  }

  async compact(id: SessionId): Promise<CompactResult> {
    this.compacts.push(id.native);
    return { summary: `compacted:${id.native}` };
  }

  async interrupt(id: SessionId): Promise<void> {
    this.interrupts.push(id.native);
  }

  async close(id: SessionId): Promise<void> {
    this.closes.push(id.native);
    this.alive.delete(id.native);
    this.hubs.get(id.native)?.close();
  }

  async dispose(): Promise<void> {
    for (const hub of this.hubs.values()) hub.close();
    this.alive.clear();
  }

  life(id: SessionId): AsyncIterable<LifeEvent> {
    return this.#hubOf(id.native).stream();
  }

  async state(id: SessionId): Promise<SessionState> {
    if (!this.alive.has(id.native)) return "unknown";
    return "idle";
  }
}

describe("QuotaPolicy boot validation and multi-provider routing", () => {
  test("rejects strict unmapped harnesses, unknown pools/lanes, invalid ids/bounds, conflicts, ambiguity, and cyclic aliases", () => {
    const bindingA: HarnessBinding = { instance: makeHarness("claude-main", "claude") };
    const bindingB: HarnessBinding = { instance: makeHarness("codex-main", "codex", { quotaPool: "openai-a" }) };

    // Strict mode forbids unmapped bindings.
    expect(
      () =>
        new QuotaPolicy({
          bindings: [bindingA],
          quotas: {
            strict: true,
            pools: { "anth-main": { concurrency: 2 } },
            routes: {},
          },
        }),
    ).toThrow(QuotaConfigError);

    // Unknown pool in route.
    expect(
      () =>
        new QuotaPolicy({
          bindings: [bindingA],
          quotas: {
            strict: true,
            pools: { "anth-main": { concurrency: 2 } },
            routes: { "claude-main": { default: { pool: "missing-pool" } } },
          },
        }),
    ).toThrow(QuotaConfigError);

    // Unknown lane in route.
    expect(
      () =>
        new QuotaPolicy({
          bindings: [bindingA],
          quotas: {
            strict: true,
            pools: { "anth-main": { concurrency: 2, lanes: { opus: 1 } } },
            routes: { "claude-main": { default: { pool: "anth-main", lane: "missing-lane" } } },
          },
        }),
    ).toThrow(QuotaConfigError);

    // Invalid pool id & zero/unsafe concurrency & burstBaseMs > burstMaxMs.
    expect(
      () =>
        new QuotaPolicy({
          quotas: {
            strict: false,
            pools: { "bad pool id": { concurrency: 1 } },
            routes: {},
          },
        }),
    ).toThrow(QuotaConfigError);
    expect(
      () =>
        new QuotaPolicy({
          quotas: {
            strict: false,
            pools: { p: { concurrency: 0 } },
            routes: {},
          },
        }),
    ).toThrow(QuotaConfigError);
    expect(
      () =>
        new QuotaPolicy({
          quotas: {
            strict: false,
            pools: { p: { concurrency: 2, burstBaseMs: 10_000, burstMaxMs: 2_000 } },
            routes: {},
          },
        }),
    ).toThrow(QuotaConfigError);

    // Conflicting binding.instance.quotaPool vs central routes.default.
    expect(
      () =>
        new QuotaPolicy({
          bindings: [bindingB],
          quotas: {
            strict: true,
            pools: { "openai-a": { concurrency: 2 }, "openai-b": { concurrency: 2 } },
            routes: { "codex-main": { default: { pool: "openai-b" } } },
          },
        }),
    ).toThrow(QuotaConfigError);

    // Ambiguous normalized keys (case-insensitive collision).
    expect(
      () =>
        new QuotaPolicy({
          bindings: [bindingA],
          quotas: {
            strict: true,
            pools: { p: { concurrency: 2 } },
            routes: {
              "claude-main": {
                models: {
                  "Claude-Opus": { pool: "p" },
                  "claude-opus": { pool: "p" },
                },
              },
            },
          },
        }),
    ).toThrow(QuotaConfigError);

    // Cyclic model aliases.
    expect(
      () =>
        new QuotaPolicy({
          quotas: {
            strict: false,
            pools: { p: { concurrency: 2 } },
            routes: {},
            aliases: { a: "b", b: "a" },
          },
        }),
    ).toThrow(QuotaConfigError);
  });

  test("resolves alias -> exact -> longest literal prefix -> requireModelMatch -> default -> quotaPool -> compat & epoch fence", () => {
    const bindings: HarnessBinding[] = [
      { instance: makeHarness("claude-main", "claude", { model: "claude-sonnet-4-6" }) },
      { instance: makeHarness("opencode-main", "opencode") },
      { instance: makeHarness("codex-a", "codex", { quotaPool: "openai-a" }) },
      { instance: makeHarness("codex-b", "codex", { quotaPool: "openai-b" }) },
      { instance: makeHarness("legacy-unmapped", "custom") },
    ];

    const quotas: Quotas = {
      strict: false,
      pools: {
        "anthropic-main": { concurrency: 4, lanes: { opus: 1, sonnet: 3 } },
        "minimax-sub": { concurrency: 2 },
        "zai-sub": { concurrency: 2 },
        "zai-plan-sub": { concurrency: 1 },
        "openai-a": { concurrency: 2 },
        "openai-b": { concurrency: 2 },
      },
      aliases: {
        "opus-high": "claude-opus-4-6",
      },
      accountEpochs: {
        "anthropic-main": 2,
      },
      routes: {
        "claude-main": {
          default: { pool: "anthropic-main", lane: "sonnet" },
          models: {
            "claude-opus-4-6": { pool: "anthropic-main", lane: "opus" },
          },
          prefixes: {
            "minimax/": { pool: "minimax-sub" },
          },
        },
        "opencode-main": {
          requireModelMatch: true,
          prefixes: {
            "minimax/": { pool: "minimax-sub" },
            "zai/": { pool: "zai-sub" },
            "zai/coding-plan/": { pool: "zai-plan-sub" },
          },
        },
      },
    };

    const policy = new QuotaPolicy({ bindings, quotas, caps: { "claude-main": 3 } });

    // Compatibility mode emits explicit diagnostic for unmapped binding.
    expect(policy.diagnostics).toHaveLength(1);
    expect(policy.diagnostics[0]).toMatchObject({ harness: "legacy-unmapped", code: "unmapped-binding" });

    // Alias -> exact match + legacy cap intersection.
    const opus = policy.resolve("claude-main", "opus-high");
    expect(opus.pool).toBe("anthropic-main");
    expect(opus.lane).toBe("opus");
    expect(opus.model).toBe("claude-opus-4-6");
    expect(opus.accountEpoch).toBe(2);
    expect(opus.scopes).toEqual(["pool:anthropic-main", "lane:anthropic-main:opus", "cap:claude-main"]);

    // Default route when model is absent or unmatched without requireModelMatch.
    const sonnet = policy.resolve("claude-main");
    expect(sonnet.pool).toBe("anthropic-main");
    expect(sonnet.lane).toBe("sonnet");

    // Longest literal prefix wins (`zai/coding-plan/` over `zai/`).
    expect(policy.resolve("opencode-main", "zai/coding-plan/glm-5").pool).toBe("zai-plan-sub");
    expect(policy.resolve("opencode-main", "zai/glm-4.5").pool).toBe("zai-sub");

    // Two different harness kinds share the same MiniMax subscription pool.
    expect(policy.resolve("claude-main", "minimax/MiniMax-M2").pool).toBe("minimax-sub");
    expect(policy.resolve("opencode-main", "minimax/MiniMax-M2").pool).toBe("minimax-sub");

    // `requireModelMatch: true` refuses unmatched or omitted model.
    expect(() => policy.resolve("opencode-main", "unknown/model")).toThrow(QuotaRouteError);
    expect(() => policy.resolve("opencode-main")).toThrow(QuotaRouteError);

    // Two installations of the same kind route via `binding.instance.quotaPool` to distinct pools.
    expect(policy.resolve("codex-a").pool).toBe("openai-a");
    expect(policy.resolve("codex-b").pool).toBe("openai-b");

    // Unmapped harness in compat mode gets isolated harness scope.
    const compat = policy.resolve("legacy-unmapped");
    expect(compat.scopes).toEqual(["harness:legacy-unmapped"]);
    expect(compat.unbounded).toBe(true);

    // Account epoch rotation invalidates queued snapshots via `matchesSnapshot`.
    const rotatedPolicy = new QuotaPolicy({
      bindings,
      quotas: { ...quotas, accountEpochs: { "anthropic-main": 3 } },
      caps: { "claude-main": 3 },
    });
    expect(policy.matchesSnapshot(opus)).toEqual({ ok: true });
    expect(rotatedPolicy.matchesSnapshot(opus).ok).toBe(false);
  });
});

describe("Subscription pools, FIFO admission, process isolation, fail-fast, projections & telemetry", () => {
  test("atomic multi-scope reservation (parent + nested lane), FIFO fairness, and non-blocking empty start/interrupt/end", async () => {
    const home = await tempHome();
    const clock = testClock(1_760_000_000_000);
    const control = new ControlledHarness("claude-main");
    const host = createNiwa({ home: home.path, clock });
    host.use(
      sessions({
        harnesses: [{ instance: makeHarness("claude-main", "claude"), control }],
        sandbox: openBoxes(),
        quotas: {
          strict: true,
          pools: {
            "anth-main": { concurrency: 3, lanes: { opus: 1, sonnet: 3 } },
          },
          routes: {
            "claude-main": {
              default: { pool: "anth-main", lane: "sonnet" },
              models: { "claude-opus": { pool: "anth-main", lane: "opus" } },
            },
          },
        },
      }),
    );
    await host.serve();
    try {
      // Empty-prompt starts consume zero capacity even before any turns run.
      const sOpus1 = await host.call(sessionStart, { harness: "claude-main", model: "claude-opus", prompt: "", cwd: home.path });
      const sOpus2 = await host.call(sessionStart, { harness: "claude-main", model: "claude-opus", prompt: "", cwd: home.path });
      const sSonnet1 = await host.call(sessionStart, { harness: "claude-main", model: "claude-sonnet", prompt: "", cwd: home.path });
      const sSonnet2 = await host.call(sessionStart, { harness: "claude-main", model: "claude-sonnet", prompt: "", cwd: home.path });
      expect(control.pending).toHaveLength(0);

      // Submit 2 Opus + 2 Sonnet turns concurrently.
      // Parent cap = 3, Opus lane = 1: Opus 1 + Sonnet 1 + Sonnet 2 MUST run immediately (3/3);
      // Opus 2 MUST wait without holding a partial parent slot!
      const pOpus1 = host.call(sessionSend, { session: sOpus1.session, message: "opus-1", track: true });
      await eventually(async () => control.pending.length === 1);
      const pOpus2 = host.call(sessionSend, { session: sOpus2.session, message: "opus-2", track: true });
      // Give Opus 2 time to enqueue behind the saturated opus lane.
      await eventually(async () => (await host.call(sessionPoolSummary, {})).queued === 1);
      const pSonnet1 = host.call(sessionSend, { session: sSonnet1.session, message: "sonnet-1", track: true });
      const pSonnet2 = host.call(sessionSend, { session: sSonnet2.session, message: "sonnet-2", track: true });

      await Promise.all([pOpus1, pSonnet1, pSonnet2]);
      expect(control.pending.map((p) => p.message).sort()).toEqual(["opus-1", "sonnet-1", "sonnet-2"]);

      // Summary must count distinct finite root slots ONCE (3/3), NOT 3 parent + 3 lanes = 6!
      const summary = await host.call(sessionPoolSummary, {});
      expect(summary.activeFinite).toBe(3);
      expect(summary.capFinite).toBe(3);
      expect(summary.queued).toBe(1);

      const listed = await host.call(sessionPoolList, {});
      expect(listed.items).toHaveLength(1);
      expect(listed.items[0]?.active).toBe(3);
      expect(listed.items[0]?.cap).toBe(3);
      expect(listed.items[0]?.lanes.find((l) => l.id === "opus")).toMatchObject({ active: 1, cap: 1, queued: 1 });
      expect(listed.items[0]?.lanes.find((l) => l.id === "sonnet")).toMatchObject({ active: 2, cap: 3 });

      // While 3/3 saturated, empty start, interrupt, and end MUST NOT block!
      const sEmpty = await host.call(sessionStart, { harness: "claude-main", prompt: "", cwd: home.path });
      await host.call(sessionInterrupt, { session: sEmpty.session });
      await host.call(sessionEnd, { session: sEmpty.session, reason: "non-blocking-check" });

      // Finish Opus 1 -> Opus 2 wins the freed parent + opus lane atomically!
      control.pending.find((p) => p.message === "opus-1")!.finish();
      await pOpus2;
      await eventually(async () => control.pending.some((p) => p.message === "opus-2"));

      // Finish remaining turns and verify compact gates on admission when saturated.
      for (const p of control.pending) p.finish();
      await eventually(async () => (await host.call(sessionPoolSummary, {})).activeFinite === 0);

      // Provider-backed session.compact runs through admission cleanly.
      const compacted = await host.call(sessionCompact, { session: sSonnet1.session });
      expect(compacted.compacted).toBe(true);
      expect(control.compacts).toHaveLength(1);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("SessionProcessPool warm process LRU eviction is decoupled from quotas/caps concurrency", async () => {
    const home = await tempHome();
    const control = new ControlledHarness("claude-decoupled");
    control.autoComplete = true;
    const host = createNiwa({ home: home.path });
    host.use(
      sessions({
        harnesses: [{ instance: makeHarness("claude-decoupled", "claude"), control }],
        sandbox: openBoxes(),
        // API concurrency is 1, but warm process pool allows 4 idle processes!
        caps: { "claude-decoupled": 1 },
        pool: { maxWarm: 4, idleTimeoutMs: 60_000 },
      }),
    );
    await host.serve();
    try {
      const s1 = await host.call(sessionStart, { harness: "claude-decoupled", prompt: "turn-1", cwd: home.path, waitMs: 5_000 });
      const s2 = await host.call(sessionStart, { harness: "claude-decoupled", prompt: "turn-2", cwd: home.path, waitMs: 5_000 });
      const s3 = await host.call(sessionStart, { harness: "claude-decoupled", prompt: "turn-3", cwd: home.path, waitMs: 5_000 });
      expect(s1.result).toMatchObject({ status: "completed" });
      expect(s2.result).toMatchObject({ status: "completed" });
      expect(s3.result).toMatchObject({ status: "completed" });

      // Zero idle processes were evicted despite concurrency cap = 1!
      expect(control.closes).toHaveLength(0);
      expect(control.alive.size).toBe(3);

      // Follow-up send on the oldest session hits the still-warm process with ZERO cold resumes.
      const followUp = await host.call(sessionSend, { session: s1.session, message: "still-warm", waitMs: 5_000 });
      expect(followUp.result).toMatchObject({ status: "completed", value: "ok:still-warm" });
      expect(control.resumes).toHaveLength(0);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("fail-fast session.message.send returns BUSY on saturation and LIMIT + retryAfterMs over wire on cooldown", async () => {
    const home = await tempHome();
    const clock = testClock(1_760_000_000_000);
    const control = new ControlledHarness("codex-ff");
    const host = createNiwa({ home: home.path, clock });
    host.use(
      sessions({
        harnesses: [{ instance: makeHarness("codex-ff", "codex"), control }],
        sandbox: openBoxes(),
        quotas: {
          strict: true,
          pools: { "openai-main": { concurrency: 1 } },
          routes: { "codex-ff": { default: { pool: "openai-main" } } },
        },
      }),
    );
    await host.serve();
    const ownerClient = await connect({ home: home.path, id: "owner-cli", token: await ownerTokenOf(home.path) });
    try {
      const s1 = await host.call(sessionStart, { harness: "codex-ff", prompt: "", cwd: home.path });
      const s2 = await host.call(sessionStart, { harness: "codex-ff", prompt: "", cwd: home.path });
      const target2 = await ownerClient.call(sessionMessageTarget, { session: s2.session });
      expect(target2.canMessage).toBe(true);

      // Saturate the single pool slot with s1.
      await host.call(sessionSend, { session: s1.session, message: "hold-slot", track: true });
      await eventually(async () => control.pending.length === 1);

      // Fail-fast message send on idle s2 refuses immediately with BUSY and enqueues ZERO operations.
      let busyErr: unknown;
      try {
        await ownerClient.call(sessionMessageSend, {
          source: target2.source,
          messageRev: target2.messageRev,
          key: randomUUID(),
          text: "hello while busy",
        });
      } catch (err) {
        busyErr = err;
      }
      expect(busyErr).toBeInstanceOf(CallError);
      expect((busyErr as CallError).code).toBe("BUSY");
      expect((busyErr as CallError).details.retryable).toBe(true);
      expect((await host.call(sessionPoolSummary, {})).queued).toBe(0);

      // Fail s1 with a verified timed quota reset 60s in the future -> closes pool until reset + 1000ms.
      const resetAtMs = clock.now() + 60_000;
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
            source: "codex:rate-limits",
            confidence: "verified",
          },
        },
      });
      await eventually(async () => (await host.call(sessionPoolSummary, {})).coolingAccounts === 1);

      // Refresh target2 rev and attempt fail-fast message send over socket wire -> LIMIT + exact retryAfterMs!
      const target2After = await ownerClient.call(sessionMessageTarget, { session: s2.session });
      let limitErr: unknown;
      try {
        await ownerClient.call(sessionMessageSend, {
          source: target2After.source,
          messageRev: target2After.messageRev,
          key: randomUUID(),
          text: "hello while cooling",
        });
      } catch (err) {
        limitErr = err;
      }
      expect(limitErr).toBeInstanceOf(CallError);
      expect((limitErr as CallError).code).toBe("LIMIT");
      expect((limitErr as CallError).details.retryable).toBe(true);
      expect((limitErr as CallError).details.retryAfterMs).toBe(61_000);
    } finally {
      await ownerClient.close();
      await host.close();
      await home.cleanup();
    }
  });

  test("session.turn-submit returns handle before turn exists, queues FIFO, supports cancel & AbortSignal, and settles via turn-wait", async () => {
    const home = await tempHome();
    const clock = testClock(1_760_000_000_000);
    const control = new ControlledHarness("claude-submit");
    const host = createNiwa({ home: home.path, clock });
    host.use(
      sessions({
        harnesses: [{ instance: makeHarness("claude-submit", "claude"), control }],
        sandbox: openBoxes(),
        quotas: {
          strict: true,
          pools: { "anth-main": { concurrency: 1 } },
          routes: { "claude-submit": { default: { pool: "anth-main" } } },
        },
      }),
    );
    await host.serve();
    try {
      const s1 = await host.call(sessionStart, { harness: "claude-submit", prompt: "", cwd: home.path });
      const s2 = await host.call(sessionStart, { harness: "claude-submit", prompt: "", cwd: home.path });
      const s3 = await host.call(sessionStart, { harness: "claude-submit", prompt: "", cwd: home.path });
      const s4 = await host.call(sessionStart, { harness: "claude-submit", prompt: "", cwd: home.path });

      // Occupy slot 1/1 with s1.
      await host.call(sessionSend, { session: s1.session, message: "occupy", track: true });
      await eventually(async () => control.pending.length === 1);

      // 1. session.turn-submit on s2 returns durable handle immediately BEFORE any turn exists.
      const sub2 = await host.call(sessionTurnSubmit, {
        session: s2.session,
        operation: "submit-op-2",
        message: "queued-submit-2",
      });
      expect(sub2.handle.session).toBe(s2.ref);
      expect(sub2.handle.operation).toBe("submit-op-2");
      expect(sub2.handle.turn).toBeUndefined();

      const opGet2 = await host.call(sessionOperationGet, { session: s2.session, operation: "submit-op-2" });
      expect(opGet2.state).toBe("queued");

      // 2. session.turn-submit on s3 will be cancelled while queued -> MUST NEVER launch!
      const sub3 = await host.call(sessionTurnSubmit, {
        session: s3.session,
        operation: "submit-op-3",
        message: "will-cancel",
      });
      const cancelled3 = await host.call(sessionOperationCancel, {
        session: s3.session,
        operation: "submit-op-3",
        reason: "no longer needed",
      });
      expect(cancelled3.state).toBe("cancelled");
      const waited3 = await host.call(sessionTurnWait, { ...sub3.handle, timeoutMs: 2_000 });
      expect(waited3).toMatchObject({ status: "ended", how: "interrupted" });

      // 3. Direct session.send on s4 aborted via AbortSignal while queued -> MUST NEVER launch!
      const ac = new AbortController();
      const send4Promise = host.call(
        sessionSend,
        { session: s4.session, message: "aborted-send" },
        { signal: ac.signal },
      );
      await eventually(async () => (await host.call(sessionPoolSummary, {})).queued === 2);
      ac.abort();
      await expect(send4Promise).rejects.toThrow();

      // Release s1 -> s2 dispatches automatically, while s3 and s4 NEVER call control.send!
      control.pending[0]!.finish();
      await eventually(async () => control.pending.some((p) => p.message === "queued-submit-2"));
      control.pending.find((p) => p.message === "queued-submit-2")!.finish({ answer: "winner-2" });

      const waited2 = await host.call(sessionTurnWait, { ...sub2.handle, timeoutMs: 5_000 });
      expect(waited2).toMatchObject({ status: "completed", value: "winner-2" });

      // SessionTurnSettled is emitted for submit-op-2.
      await eventually(async () =>
        (await host.records.read({ types: [SessionTurnSettled] })).some((r) => r.data.operation === "submit-op-2"),
      );
      expect(control.sends.map((s) => s.message)).toEqual(["occupy", "queued-submit-2"]);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("host pool views, cursor staleness, ACL visibility, probe/release/resolve owner controls", async () => {
    const home = await tempHome();
    const clock = testClock(1_760_000_000_000);
    const control = new ControlledHarness("claude-ops");
    const host = createNiwa({ home: home.path, clock });
    host.use(
      sessions({
        harnesses: [{ instance: makeHarness("claude-ops", "claude"), control }],
        niwaMcp: { command: "niwa", args: ["mcp"] },
        sandbox: openBoxes(),
        quotas: {
          strict: true,
          pools: { "anth-main": { concurrency: 1 } },
          routes: { "claude-ops": { default: { pool: "anth-main" } } },
        },
      }),
    );
    await host.serve();

    const run1Client = await connect({
      home: home.path,
      id: "run-1-client",
      token: host.issueToken(principalOf("run", "run-1"), {
        grant: grant([
          "call:session.start",
          "call:session.turn-submit",
          "call:session.pool.list",
          "call:session.pool.summary",
          "call:session.pool.resolve",
          "call:session.pool.operations",
          "call:session.pool.probe",
          "call:session.pool.release",
          "call:session.operation.resolve",
        ]),
      }),
    });
    const run2Client = await connect({
      home: home.path,
      id: "run-2-client",
      token: host.issueToken(principalOf("run", "run-2"), {
        grant: grant(["call:session.pool.operations"]),
      }),
    });

    try {
      const resolved = await host.call(sessionPoolResolve, { harness: "claude-ops" });
      expect(resolved).toMatchObject({ pool: "anth-main", available: true });

      const s1 = await run1Client.call(sessionStart, { harness: "claude-ops", prompt: "", cwd: home.path });
      const s2 = await run1Client.call(sessionStart, { harness: "claude-ops", prompt: "", cwd: home.path });
      await run1Client.call(sessionTurnSubmit, {
        session: s1.session,
        operation: "run1-op-1",
        message: "cause-suspension",
      });
      await eventually(async () => control.pending.length === 1);

      // Non-owner run-2 cannot see run-1's active operation in session.pool.operations!
      const run1Ops = await run1Client.call(sessionPoolOperations, { tab: "active" });
      const run2Ops = await run2Client.call(sessionPoolOperations, { tab: "active" });
      expect(run1Ops.items).toHaveLength(1);
      expect(run2Ops.items).toHaveLength(0);

      // Enqueue a second run-1 op on s2 so it genuinely queues behind s1 on concurrency: 1.
      await run1Client.call(sessionTurnSubmit, {
        session: s2.session,
        operation: "run1-op-2",
        message: "waiting-op",
      });
      const page1 = await host.call(sessionPoolOperations, { limit: 1 });
      expect(page1.items).toHaveLength(1);
      expect(page1.next).toBeTruthy();

      // Reusing cursor with a different filter MUST fail with CURSOR_STALE!
      await expect(
        host.call(sessionPoolOperations, { pool: "anth-main", tab: "queue", cursor: page1.next }),
      ).rejects.toMatchObject({ code: "CURSOR_STALE" });

      // Account suspension puts scope into `held` gate AND leaves op with unknown delivery -> `uncertain` if ambiguous.
      control.pending[0]!.finish({
        kind: "failed",
        failure: {
          kind: "quota",
          code: "account_suspended",
          delivery: "rejected",
          limit: { class: "quota", scope: "account", source: "provider:billing", confidence: "verified" },
        },
      });
      await eventually(async () => (await host.call(sessionPoolList, {})).items[0]?.gate === "held");

      const heldPool = (await host.call(sessionPoolList, {})).items[0]!;
      expect(heldPool.gate).toBe("held");

      // Non-owner MUST get FORBIDDEN on probe & release!
      await expect(
        run1Client.call(sessionPoolProbe, {
          scope: heldPool.scope,
          expectedGeneration: heldPool.generation,
          key: "probe-non-owner",
          reason: "attempt",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        run1Client.call(sessionPoolRelease, {
          scope: heldPool.scope,
          expectedGeneration: heldPool.generation,
          key: "release-non-owner",
          reason: "attempt",
          evidenceRef: "ticket:123",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // Owner probing a held scope returns `held` without dispatching anything.
      const probeHeld = await host.call(sessionPoolProbe, {
        scope: heldPool.scope,
        expectedGeneration: heldPool.generation,
        key: "probe-held-1",
        reason: "check held state",
      });
      expect(probeHeld.state).toBe("held");

      // Wrong expectedGeneration fails CAS with REVISION.
      await expect(
        host.call(sessionPoolRelease, {
          scope: heldPool.scope,
          expectedGeneration: heldPool.generation + 99,
          key: "release-stale",
          reason: "stale gen",
          evidenceRef: "ticket:123",
        }),
      ).rejects.toMatchObject({ code: "REVISION" });

      // Owner releases hold with evidenceRef -> transitions to half-open, audits SessionPoolControlled,
      // and allows the waiting op (`run1-op-2`) to run as the single half-open probe!
      const released = await host.call(sessionPoolRelease, {
        scope: heldPool.scope,
        expectedGeneration: heldPool.generation,
        key: "release-ok-1",
        reason: "billing restored",
        evidenceRef: "invoice:2026-paid",
      });
      expect(["half-open", "open"]).toContain(released.state);

      // Idempotent repeat with same key returns same result without failing CAS.
      const releasedAgain = await host.call(sessionPoolRelease, {
        scope: heldPool.scope,
        expectedGeneration: heldPool.generation,
        key: "release-ok-1",
        reason: "billing restored",
        evidenceRef: "invoice:2026-paid",
      });
      expect(releasedAgain).toEqual(released);

      await eventually(async () =>
        (await host.records.read({ types: [SessionPoolControlled] })).some((r) => r.data.verb === "release"),
      );

      // Wait for waiting-op to be dispatched as the probe, then fail it with unknown delivery -> `uncertain`!
      await eventually(async () => control.pending.some((p) => p.message === "waiting-op"));
      control.pending.find((p) => p.message === "waiting-op")!.finish({
        kind: "failed",
        failure: { kind: "transient", delivery: "unknown" },
      });
      await eventually(async () => (await host.call(sessionPoolSummary, {})).uncertain === 1);

      const resolveTab = await host.call(sessionPoolOperations, { tab: "resolve" });
      expect(resolveTab.items).toHaveLength(1);
      const uncertainRow = resolveTab.items[0]!;
      expect(uncertainRow.state).toBe("uncertain");
      expect(uncertainRow.canResolve).toBe(true);

      // Non-owner cannot resolve uncertain ops.
      await expect(
        run1Client.call(sessionOperationResolve, {
          operation: uncertainRow.operation,
          key: "res-non-owner",
          reason: "try",
          expectedRev: uncertainRow.revision,
          evidenceRef: "ev:1",
          decision: "abandon",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // Wrong expectedRev fails CAS with REVISION.
      await expect(
        host.call(sessionOperationResolve, {
          operation: uncertainRow.operation,
          key: "res-stale",
          reason: "stale",
          expectedRev: uncertainRow.revision + 5,
          evidenceRef: "ev:1",
          decision: "abandon",
        }),
      ).rejects.toMatchObject({ code: "REVISION" });

      // Owner resolves uncertain op as `abandon` -> transitions to terminal `failed`, clears uncertain count & releases charge.
      const resolvedOp = await host.call(sessionOperationResolve, {
        operation: uncertainRow.operation,
        key: "res-ok-1",
        reason: "confirmed abandoned",
        expectedRev: uncertainRow.revision,
        evidenceRef: "audit:confirmed-absent",
        decision: "abandon",
      });
      expect(resolvedOp.state).toBe("failed");
      expect((await host.call(sessionPoolSummary, {})).uncertain).toBe(0);
    } finally {
      await run1Client.close();
      await run2Client.close();
      await host.close();
      await home.cleanup();
    }
  });

  test("sanitized SessionToolDelta captures deduplicated tool & round facts before activity throttle with zero raw payloads", async () => {
    const home = await tempHome();
    const control = new ControlledHarness("claude-telemetry");
    const host = createNiwa({ home: home.path });
    host.use(
      sessions({
        harnesses: [{ instance: makeHarness("claude-telemetry", "claude"), control }],
        sandbox: openBoxes(),
      }),
    );
    await host.serve();
    try {
      const started = await host.call(sessionStart, { harness: "claude-telemetry", prompt: "", cwd: home.path });
      await host.call(sessionSend, { session: started.session, message: "run-tools", track: true });
      await eventually(async () => control.pending.length === 1);
      const pending = control.pending[0]!;
      const hub = control.hubs.get(pending.nativeId)!;
      const now = Date.now();

      // Rapid burst of tool events inside 10ms (well below the 5s SessionActivity throttle),
      // including a duplicate callId and sensitive payloads that MUST NEVER appear in SessionToolDelta!
      const secretArg = "SUPER_SECRET_API_KEY_12345";
      const secretOutput = "TOP_SECRET_STDOUT_99999";
      const secretText = "CONFIDENTIAL_ASSISTANT_REPLY";

      hub.emit({
        kind: "tool-call",
        callId: "call-1",
        name: "read_file",
        category: "read",
        target: "/etc/shadow",
        paths: ["/etc/shadow"],
        input: { secret: secretArg },
        roundId: "resp-1",
        roundOrdinal: 1,
        at: now,
      } as LifeEvent);
      // Duplicate call-1 emission must be deduplicated cleanly.
      hub.emit({
        kind: "tool-call",
        callId: "call-1",
        name: "read_file",
        category: "read",
        input: { secret: secretArg },
        roundId: "resp-1",
        roundOrdinal: 1,
        at: now + 1,
      } as LifeEvent);
      hub.emit({
        kind: "tool-call",
        callId: "call-2",
        name: "run_shell",
        category: "exec",
        input: { cmd: secretArg },
        roundId: "resp-1",
        roundOrdinal: 1,
        at: now + 2,
      } as LifeEvent);
      hub.emit({
        kind: "tool-result",
        callId: "call-1",
        name: "read_file",
        ok: true,
        output: { stdout: secretOutput },
        roundId: "resp-1",
        at: now + 5,
      } as LifeEvent);
      hub.emit({
        kind: "tool-result",
        callId: "call-2",
        name: "run_shell",
        ok: false,
        output: { stderr: secretOutput },
        roundId: "resp-1",
        at: now + 6,
      } as LifeEvent);
      hub.emit({
        kind: "assistant",
        text: secretText,
        roundId: "resp-2",
        roundOrdinal: 2,
        final: true,
        at: now + 10,
      } as LifeEvent);

      pending.finish({ answer: secretText });

      await eventually(async () => {
        const deltas = await host.records.read({ types: [SessionToolDelta] });
        return deltas.some((r) => r.data.entries.some((e) => e.callId === "call-2" && e.status === "failed"));
      });

      const deltas = await host.records.read({ types: [SessionToolDelta] });
      expect(deltas.length).toBeGreaterThanOrEqual(1);

      // Merge all entries & rounds across emitted deltas.
      const finalEntries = new Map<string, { tool: string; status: string; roundId?: string }>();
      const finalRounds = new Map<string, { ordinal: number; final: boolean }>();
      for (const rec of deltas) {
        const serialized = JSON.stringify(rec.data);
        expect(serialized).not.toContain(secretArg);
        expect(serialized).not.toContain(secretOutput);
        expect(serialized).not.toContain(secretText);
        expect(serialized).not.toContain("/etc/shadow");
        expect(rec.data.entries.length).toBeLessThanOrEqual(64);
        expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(16_384);
        for (const e of rec.data.entries) {
          finalEntries.set(e.callId, { tool: e.tool, status: e.status, roundId: e.roundId });
        }
        for (const r of rec.data.rounds) {
          finalRounds.set(r.roundId, { ordinal: r.ordinal, final: r.final });
        }
      }

      expect(finalEntries.size).toBe(2);
      expect(finalEntries.get("call-1")).toMatchObject({ tool: "read_file", status: "done", roundId: "resp-1" });
      expect(finalEntries.get("call-2")).toMatchObject({ tool: "run_shell", status: "failed", roundId: "resp-1" });
      expect(finalRounds.get("resp-1")).toMatchObject({ ordinal: 1 });
      expect(finalRounds.get("resp-2")).toMatchObject({ ordinal: 2, final: true });
    } finally {
      await host.close();
      await home.cleanup();
    }
  });
});
