import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { AccessClosed, grant, principalOf, record, timestamp } from "@niwa-labs/core";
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
  ProcessModel,
  ResumeOptions,
  SessionControl,
  SessionId,
  SessionState,
  StartOptions,
  StartedSession,
} from "@niwa-labs/harness";
import { plugin } from "@niwa-labs/plugin";
import { connect, createNiwa, eventually, openBoxes, tempHome } from "@niwa-labs/testing";
import { z } from "zod";

import {
  SessionDetached,
  SessionStarted,
  defineProfiles,
  sessionOverview,
  sessionSleep,
  sessionReopen,
  SessionEnded,
  SessionMarked,
  openSession,
  sessionEnd,
  sessionGet,
  sessionResume,
  sessionStart,
  sessionTurn,
  sessionTurnWait,
  sessions,
} from "../src/index.ts";

function makeHarness(id: string, processModel: ProcessModel = "per-session"): Harness {
  return {
    id: harnessId(id),
    kind: harnessKind(`${id}-kind`),
    machine: machineId("local"),
    home: `/tmp/${id}-home`,
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: true,
        ask: true,
        structuredOutput: true,
        processModel,
        launch: { model: true, effort: [], modes: ["auto", "full"] },
      },
    },
  };
}

class MultiSessionControl implements SessionControl {
  readonly sessions = new Map<string, { alive: boolean; hub: LifeEventHub; turn: number }>();
  readonly closedIds: string[] = [];
  readonly resumedIds: string[] = [];
  autoFinish = true;
  counter = 0;
  nextStartStatus: "started" | "handled" = "started";
  keepOldHubOnResume = false;
  readonly oldHubs: LifeEventHub[] = [];

  constructor(private readonly harnessName: string) {}

  async start(options: StartOptions): Promise<StartedSession> {
    const native = `s-${++this.counter}`;
    const id = sessionId(harnessId(this.harnessName), native);
    const hub = new LifeEventHub();
    const state = { alive: true, hub, turn: 0 };
    this.sessions.set(native, state);
    const text = options.prompt.sections.map((s) => s.text).join("\n").trim();
    if (text === "") return { session: id };
    if (this.nextStartStatus === "handled") {
      this.nextStartStatus = "started";
      return { session: id, first: { status: "handled", at: timestamp(Date.now()) } };
    }
    state.turn += 1;
    const t = state.turn;
    if (this.autoFinish) {
      queueMicrotask(() => {
        hub.emit({ kind: "turn-started", turn: t, at: Date.now() });
        hub.emit({ kind: "turn-ended", turn: t, at: Date.now(), outcome: "completed", answer: `start:${text}` });
      });
    } else {
      queueMicrotask(() => {
        hub.emit({ kind: "turn-started", turn: t, at: Date.now() });
      });
    }
    return { session: id, first: { status: "started", turn: t, at: timestamp(Date.now()) } };
  }

  async resume(id: SessionId, options?: ResumeOptions): Promise<void> {
    this.resumedIds.push(id.native);
    const prev = this.sessions.get(id.native);
    if (prev && this.keepOldHubOnResume) {
      this.oldHubs.push(prev.hub);
    }
    const existingLive = prev !== undefined && prev.alive;
    const state = existingLive ? prev : { alive: true, hub: new LifeEventHub(), turn: 0 };
    this.sessions.set(id.native, state);
    const text = options?.prompt?.sections.map((s) => s.text).join("\n").trim() ?? "";
    if (text !== "") {
      state.turn += 1;
      const t = state.turn;
      if (this.autoFinish) {
        // Emit synchronously so warm resume sees turn-started/turn-ended during dispatch.
        state.hub.emit({ kind: "turn-started", turn: t, at: Date.now() });
        state.hub.emit({ kind: "turn-ended", turn: t, at: Date.now(), outcome: "completed", answer: `resumed:${text}` });
      }
    }
  }

  async send(id: SessionId, message: string): Promise<DeliveryReceipt> {
    const s = this.sessions.get(id.native);
    if (!s || !s.alive) throw new Error(`process for ${id.native} is not attached`);
    s.turn += 1;
    const t = s.turn;
    const answer = message.includes("JSON Schema") ? JSON.stringify({ reply: message.split("\n")[0] }) : `echo:${message}`;
    if (this.autoFinish) {
      queueMicrotask(() => {
        s.hub.emit({ kind: "turn-started", turn: t, at: Date.now() });
        s.hub.emit({ kind: "turn-ended", turn: t, at: Date.now(), outcome: "completed", answer });
      });
    } else {
      queueMicrotask(() => {
        s.hub.emit({ kind: "turn-started", turn: t, at: Date.now() });
      });
    }
    return { status: "started", turn: t, at: timestamp(Date.now()) };
  }

  finishTurn(native: string, answer = "done"): void {
    const s = this.sessions.get(native);
    if (!s) return;
    s.hub.emit({ kind: "turn-ended", turn: s.turn, at: Date.now(), outcome: "completed", answer });
  }

  async ask<T>(id: SessionId, options: AskOptions<T>): Promise<AskAnswer<T>> {
    const s = this.sessions.get(id.native);
    if (!s || !s.alive) throw new Error("not attached");
    return { session: id, value: options.schema.parse({ ok: true }), at: timestamp(Date.now()) };
  }

  async interrupt(): Promise<void> {}

  async close(id: SessionId): Promise<void> {
    const s = this.sessions.get(id.native);
    if (!s) return;
    s.alive = false;
    this.closedIds.push(id.native);
    s.hub.close();
  }

  async dispose(): Promise<void> {
    for (const [, s] of this.sessions) {
      s.alive = false;
      s.hub.close();
    }
  }

  life(id: SessionId): AsyncIterable<LifeEvent> {
    return this.sessions.get(id.native)!.hub.stream();
  }

  async state(id: SessionId): Promise<SessionState> {
    const s = this.sessions.get(id.native);
    return s?.alive ? "idle" : "unknown";
  }
}

describe("SessionProcessPool, worktree eviction, unified session.turn, and await using SessionHandle", () => {
  test("1:1 per-session pool evicts idle process on timeout, keeps logical session & grant open, and transparently resumes on next turn", async () => {
    const home = await tempHome();
    const control = new MultiSessionControl("pool-1to1");
    const sessPlugin = sessions({
      harnesses: [{ instance: makeHarness("pool-1to1", "per-session"), control }],
      pool: { idleTimeoutMs: 60 },
      sandbox: openBoxes(),
    });
    const host = createNiwa({ home: home.path });
    host.use(sessPlugin);
    await host.serve();
    try {
      const started = await host.call(sessionStart, { harness: "pool-1to1", prompt: "", cwd: home.path });
      expect(sessPlugin.pool.has(started.ref as never)).toBe(true);

      // Idle timeout evicts OS process automatically without ending logical session or closing its grant.
      await eventually(() => control.closedIds.includes("s-1"), 2_000, "idle session should be evicted");
      expect(sessPlugin.pool.has(started.ref as never)).toBe(false);
      await eventually(async () => (await host.records.read({ types: [SessionDetached] })).length >= 1, 2_000);
      // Verify SessionDetached is emitted exactly once (never duplicated between follow() and onEvicted()).
      await Bun.sleep(30);
      expect(await host.records.read({ types: [SessionDetached] })).toHaveLength(1);
      expect(await host.records.read({ types: [SessionEnded] })).toHaveLength(0);
      expect((await host.call(sessionGet, { id: started.session })).state).toBe("idle");

      // Next unified session.turn transparently resumes the evicted session under the exact same grant!
      const turn = await host.call(sessionTurn, { session: started.session, prompt: "after eviction" });
      expect(turn.result).toEqual({ status: "completed", value: "echo:after eviction" });
      expect(control.resumedIds).toEqual(["s-1"]);
      expect((await host.records.read({ types: [SessionMarked] })).filter((r) => r.data.session === started.ref)).toHaveLength(1);
      expect((await host.records.read({ types: [AccessClosed] })).filter((r) => r.data.principal.kind === "session")).toHaveLength(0);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("active turns are NEVER evicted even after idleTimeoutMs elapses", async () => {
    const home = await tempHome();
    const control = new MultiSessionControl("pool-active");
    control.autoFinish = false;
    const sessPlugin = sessions({
      harnesses: [{ instance: makeHarness("pool-active", "per-session"), control }],
      pool: { idleTimeoutMs: 40 },
      sandbox: openBoxes(),
    });
    const host = createNiwa({ home: home.path });
    host.use(sessPlugin);
    await host.serve();
    try {
      const started = await host.call(sessionStart, { harness: "pool-active", prompt: "long work", cwd: home.path });
      await eventually(() => sessPlugin.pool.activeTurnsOf(started.ref as never) > 0, 2_000);

      // Sleep well past idleTimeoutMs: process must NOT be evicted while the turn is active!
      await Bun.sleep(120);
      expect(control.closedIds).toEqual([]);
      expect(sessPlugin.pool.has(started.ref as never)).toBe(true);

      // Once the turn finishes, idle timeout evicts the process cleanly.
      control.finishTurn("s-1", "finished");
      await eventually(() => control.closedIds.includes("s-1"), 2_000, "idle eviction after turn ends");
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("1:N shared harness keeps daemon sessions warm while any peer has an active turn, evicting once all peers are idle", async () => {
    const home = await tempHome();
    const control = new MultiSessionControl("pool-shared");
    control.autoFinish = false;
    const sessPlugin = sessions({
      harnesses: [{ instance: makeHarness("pool-shared", "shared"), control }],
      pool: { idleTimeoutMs: 50 },
      sandbox: openBoxes(),
    });
    const host = createNiwa({ home: home.path });
    host.use(sessPlugin);
    await host.serve();
    try {
      // s-1 is idle; s-2 has an active turn on the same shared-process harness.
      await host.call(sessionStart, { harness: "pool-shared", prompt: "", cwd: home.path });
      const s2 = await host.call(sessionStart, { harness: "pool-shared", prompt: "busy peer", cwd: home.path });
      await eventually(() => sessPlugin.pool.activeTurnsOf(s2.ref as never) > 0, 2_000);

      await Bun.sleep(120);
      // Shared daemon stays alive because s-2 is active — neither s-1 nor s-2 was evicted!
      expect(control.closedIds).toEqual([]);
      expect(sessPlugin.pool.warmCount("pool-shared")).toBe(2);

      // Finish s-2's turn -> now ALL sessions on the shared harness are idle -> both evict after idleTimeoutMs.
      control.finishTurn("s-2", "done");
      await eventually(() => control.closedIds.length === 2, 2_000, "all shared sessions evict when all idle");
      expect(sessPlugin.pool.warmCount("pool-shared")).toBe(0);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("maxWarm cap evicts least-recently-used idle session first and skips active sessions", async () => {
    const home = await tempHome();
    let now = 1_000;
    const control = new MultiSessionControl("pool-lru");
    const sessPlugin = sessions({
      harnesses: [{ instance: makeHarness("pool-lru", "per-session"), control }],
      pool: { idleTimeoutMs: 0, maxWarm: 2, clock: () => now },
      sandbox: openBoxes(),
    });
    const host = createNiwa({ home: home.path });
    host.use(sessPlugin);
    await host.serve();
    try {
      const s1 = await host.call(sessionStart, { harness: "pool-lru", prompt: "", cwd: home.path });
      now += 100;
      const s2 = await host.call(sessionStart, { harness: "pool-lru", prompt: "", cwd: home.path });
      now += 100;
      // Touch s1 with a turn so s2 becomes the least recently used idle session.
      await host.call(sessionTurn, { session: s1.session, prompt: "bump s1" });
      await eventually(() => sessPlugin.pool.isIdle(s1.ref as never), 2_000);
      now += 100;

      // Starting s3 exceeds maxWarm=2 -> s2 (LRU) is evicted, s1 and s3 stay warm!
      const s3 = await host.call(sessionStart, { harness: "pool-lru", prompt: "", cwd: home.path });
      expect(control.closedIds).toEqual(["s-2"]);
      expect(sessPlugin.pool.has(s1.ref as never)).toBe(true);
      expect(sessPlugin.pool.has(s2.ref as never)).toBe(false);
      expect(sessPlugin.pool.has(s3.ref as never)).toBe(true);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("git.worktree.removed evicts idle warm sessions pinned to that worktree cwd without interrupting active turns", async () => {
    const home = await tempHome();
    const wt1 = join(home.path, "wt-1");
    const wt2 = join(home.path, "wt-2");
    mkdirSync(wt1, { recursive: true });
    mkdirSync(wt2, { recursive: true });

    const FakeWorktreeCreated = record("git.worktree.created", z.object({ id: z.string(), path: z.string() }));
    const FakeWorktreeRemoved = record("git.worktree.removed", z.object({ id: z.string(), forced: z.boolean() }));

    const control = new MultiSessionControl("pool-wt");
    control.autoFinish = false;
    const sessPlugin = sessions({
      harnesses: [{ instance: makeHarness("pool-wt", "per-session"), control }],
      pool: { idleTimeoutMs: 0 },
      sandbox: openBoxes(),
    });
    const host = createNiwa({ home: home.path });
    host.use(
      plugin("fake-git", (api) => {
        api.declare(FakeWorktreeCreated, FakeWorktreeRemoved);
      }),
    );
    host.use(sessPlugin);
    await host.serve();
    try {
      const idleInWt1 = await host.call(sessionStart, { harness: "pool-wt", prompt: "", cwd: wt1 });
      const busyInWt1 = await host.call(sessionStart, { harness: "pool-wt", prompt: "active in wt1", cwd: wt1 });
      const idleInWt2 = await host.call(sessionStart, { harness: "pool-wt", prompt: "", cwd: wt2 });
      await eventually(() => sessPlugin.pool.activeTurnsOf(busyInWt1.ref as never) > 0, 2_000);

      await host.emit(FakeWorktreeCreated, { id: "wt-id-1", path: wt1 });
      await host.emit(FakeWorktreeRemoved, { id: "wt-id-1", forced: false });

      await eventually(() => control.closedIds.includes("s-1"), 2_000, "idle process in removed worktree evicted");
      // Active session in wt1 and idle session in wt2 stay warm!
      expect(control.closedIds).toEqual(["s-1"]);
      expect(sessPlugin.pool.has(idleInWt1.ref as never)).toBe(false);
      expect(sessPlugin.pool.has(busyInWt1.ref as never)).toBe(true);
      expect(sessPlugin.pool.has(idleInWt2.ref as never)).toBe(true);

      control.finishTurn("s-2", "done");
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("SessionHandle supports await using (idempotent logical end) and unified session.turn (wait: true & wait: false)", async () => {
    const home = await tempHome();
    const control = new MultiSessionControl("pool-handle");
    const sessPlugin = sessions({
      harnesses: [{ instance: makeHarness("pool-handle", "per-session"), control }],
      pool: { idleTimeoutMs: 0 },
      sandbox: openBoxes(),
    });
    const host = createNiwa({ home: home.path });
    host.use(sessPlugin);
    await host.serve();
    try {
      let disposedId!: string;
      let disposedRef!: string;
      {
        await using session = await openSession(host, {
          harness: "pool-handle",
          prompt: "",
          cwd: home.path,
          context: "project",
        });
        disposedId = session.id;
        disposedRef = session.ref;
        expect(session.context).toBe("project");

        // Immediate wait (default wait: true)
        const immediate = await session.turn("hello world");
        expect(immediate.result).toEqual({ status: "completed", value: "echo:hello world" });

        // Structured schema validation via unified turn
        const structured = await session.turn("summarize", {
          schema: { type: "object", properties: { reply: { type: "string" } }, required: ["reply"] },
        });
        expect(structured.result).toEqual({ status: "completed", value: { reply: "summarize" } });

        // Split start + wait (`wait: false`)
        const split = await session.turn("split turn", { wait: false });
        expect(split.result).toBeUndefined();
        const waited = await session.wait(split.handle, 5_000);
        expect(waited).toEqual({ status: "completed", value: "echo:split turn" });
        expect(session.ended).toBe(false);
      }

      // Leaving the `await using` block ended the logical session, closed its grant, and released its pool slot!
      expect((await host.call(sessionGet, { id: disposedId })).state).toBe("ended");
      expect(sessPlugin.pool.has(disposedRef as never)).toBe(false);
      await expect(host.call(sessionTurn, { session: disposedId, prompt: "after end" })).rejects.toThrow(/ended/);

      // Explicit end() before exiting `await using` is idempotent.
      {
        await using second = await openSession(host, { harness: "pool-handle", prompt: "", cwd: home.path });
        const firstEnd = await second.end("explicitly done");
        expect(firstEnd).toEqual({ ended: true });
        expect(second.ended).toBe(true);
        // Exiting block invokes [Symbol.asyncDispose]() -> no-op, no error.
      }
      // Also verify direct session.turnWait works with handles from session.turn({ wait: false }).
      const manual = await host.call(sessionStart, { harness: "pool-handle", prompt: "", cwd: home.path });
      const asyncTurn = await host.call(sessionTurn, { session: manual.session, prompt: "manual", wait: false });
      const manualResult = await host.call(sessionTurnWait, { ...asyncTurn.handle, timeoutMs: 5_000 });
      expect(manualResult).toEqual({ status: "completed", value: "echo:manual" });
      await host.call(sessionEnd, { session: manual.session, reason: "cleanup" });
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("handled start receipt and warm resume with prompt never leak activeTurns in the pool", async () => {
    const home = await tempHome();
    const control = new MultiSessionControl("pool-no-leak");
    const sessPlugin = sessions({
      harnesses: [{ instance: makeHarness("pool-no-leak", "per-session"), control }],
      pool: { idleTimeoutMs: 50 },
      sandbox: openBoxes(),
    });
    const host = createNiwa({ home: home.path });
    host.use(sessPlugin);
    await host.serve();
    try {
      // 1. Start with first.status === "handled" must leave activeTurns = 0 so idle eviction fires.
      control.nextStartStatus = "handled";
      const s1 = await host.call(sessionStart, { harness: "pool-no-leak", prompt: "/help", cwd: home.path });
      expect(sessPlugin.pool.activeTurnsOf(s1.ref as never)).toBe(0);
      await eventually(() => control.closedIds.includes("s-1"), 2_000, "handled start should evict when idle");

      // 2. Warm resume with prompt whose turn completes during dispatch must not leak activeTurns = 1.
      const s2 = await host.call(sessionStart, { harness: "pool-no-leak", prompt: "", cwd: home.path });
      await host.call(sessionResume, { session: s2.session, prompt: "warm prompt" });
      await eventually(() => sessPlugin.pool.activeTurnsOf(s2.ref as never) === 0, 2_000, "warm resume activeTurns returns to 0");
      await eventually(() => control.closedIds.includes("s-2"), 2_000, "warm resumed session should evict when idle");
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("stale follow() exit after cold resume never clobbers the newly resumed pool entry", async () => {
    const home = await tempHome();
    const control = new MultiSessionControl("pool-stale-follow");
    control.keepOldHubOnResume = true;
    const sessPlugin = sessions({
      harnesses: [{ instance: makeHarness("pool-stale-follow", "per-session"), control }],
      pool: { idleTimeoutMs: 0 },
      sandbox: openBoxes(),
    });
    const host = createNiwa({ home: home.path });
    host.use(sessPlugin);
    await host.serve();
    try {
      const started = await host.call(sessionStart, { harness: "pool-stale-follow", prompt: "", cwd: home.path });
      // Simulate process 1 disappearing (state() -> "unknown") while its old life stream closes slightly later.
      control.sessions.get("s-1")!.alive = false;

      // Cold resume launches process 2 BEFORE process 1's old hub finishes closing!
      const resumed = await host.call(sessionResume, { session: started.session });
      expect(resumed.coldLaunch).toBe(true);
      expect(control.oldHubs).toHaveLength(1);
      expect(sessPlugin.pool.has(started.ref as never)).toBe(true);

      // Now close process 1's stale stream -> must NOT remove process 2 from pool or emit stale SessionDetached!
      control.oldHubs[0]!.close();
      await Bun.sleep(50);
      expect(sessPlugin.pool.has(started.ref as never)).toBe(true);
      expect(await host.records.read({ types: [SessionDetached] })).toHaveLength(0);

      // Process 2 continues serving turns cleanly.
      const turn = await host.call(sessionTurn, { session: started.session, prompt: "alive on gen 2" });
      expect(turn.result).toEqual({ status: "completed", value: "echo:alive on gen 2" });
    } finally {
      await host.close();
      await home.cleanup();
    }
  });
});

test("profile launch, explicit sleep and reopening isolate managed lifetimes", async () => {
  const home = await tempHome();
  const control = new MultiSessionControl("local");
  const host = createNiwa({ home: home.path });
  const profiles = defineProfiles({
    writer: {
      harness: "local", description: "Local writer", vendor: "Example", model: "model-a", mode: "auto",
      options: { local: { tier: "core" } },
    },
  });
  const instance = makeHarness("local");
  host.use(sessions({
    profiles,
    harnesses: [{
      instance: { ...instance, sides: { ...instance.sides, reading: { list: true, read: true, watch: false } } },
      control,
      options: { block: "local", schema: z.strictObject({ tier: z.string() }) },
      reading: {
        async *list() {},
        async *read(id) {
          expect(id.native).toBe("s-1");
          yield { kind: "assistant", text: "prior answer", locator: "loc" as never, incomplete: false };
        },
        raw: async () => undefined,
        rawSchema: z.unknown(),
        coverage: async () => ({ status: "empty" }),
      },
    }],
    sandbox: openBoxes(),
  }));
  await host.serve();
  try {
    expect((await host.call(sessionOverview, {})).profiles).toEqual([
      { name: "writer", description: "Local writer", vendor: "Example", harness: "local" },
    ]);
    expect((await host.call(sessionOverview, { detail: "full" })).profiles).toEqual([
      { name: "writer", description: "Local writer", vendor: "Example", harness: "local", model: "model-a" },
    ]);
    const start = { profile: "writer", cwd: home.path, prompt: "" };
    for (const override of [{ model: "other" }, { effort: "high" }, { harness: "other" }, { profile: "missing" }]) {
      await expect(host.call(sessionStart, { ...start, ...override })).rejects.toThrow(/profile/);
    }
    const original = await host.call(sessionStart, start);
    expect((await host.records.read({ types: [SessionStarted] }))[0]?.data).toMatchObject({
      profile: "writer", requestedModel: "model-a", mode: "auto", options: profiles.writer.options,
    });
    const session = original.session;
    await expect(host.call(sessionReopen, { session })).rejects.toThrow(/ended/);
    expect(await host.call(sessionSleep, { session })).toEqual({ evicted: true });
    expect(control.closedIds).toEqual(["s-1"]);
    expect((await host.call(sessionTurn, { session, prompt: "again" })).result).toEqual({ status: "completed", value: "echo:again" });
    expect(control.resumedIds).toEqual(["s-1"]);
    expect(await host.records.read({ types: [SessionMarked] })).toHaveLength(1);
    await host.call(sessionEnd, { session, reason: "finished" });
    for (const [id, right] of [["reader", "session.read"], ["starter", "session.start@local"]] as const) {
      const limited = await connect({
        home: home.path, id,
        token: host.issueToken(principalOf("client", id), {
          grant: grant(["call:session.reopen", `call:${right}`]),
        }),
      });
      try {
        await expect(limited.call(sessionReopen, { session })).rejects.toThrow();
        expect(control.counter).toBe(1);
      } finally {
        await limited.close();
      }
    }
    const next = await host.call(sessionReopen, { session, prompt: "continue", waitMs: 2000 });
    expect(next.session).not.toBe(session);
    expect(next.result).toMatchObject({ status: "completed", value: expect.stringContaining("prior answer") });
    expect((await host.call(sessionGet, { id: session })).state).toBe("ended");
    const marks = await host.records.read({ types: [SessionMarked] });
    expect(marks).toHaveLength(2);
    expect(marks[0]?.data.mark).not.toBe(marks[1]?.data.mark);
  } finally {
    await host.close();
    await home.cleanup();
  }
});
