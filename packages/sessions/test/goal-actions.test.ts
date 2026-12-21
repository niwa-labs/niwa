import { describe, expect, test } from "bun:test";

import { action, grant, principalOf, record, timestamp } from "@niwa-labs/core";
import { Unsupported, GoalSchema, LifeEventHub, harnessId, harnessKind, machineId, sessionId } from "@niwa-labs/harness";
import type {
  AskAnswer,
  AskOptions,
  DeliveryReceipt,
  Goal,
  GoalControl,
  GoalCreateOptions,
  GoalPatchOptions,
  Harness,
  LifeEvent,
  ResumeOptions,
  SendOptions,
  SessionControl,
  SessionId,
  SessionState,
  StartOptions,
  StartedSession,
} from "@niwa-labs/harness";
import { connect, createNiwa, eventually, openBoxes, tempHome } from "@niwa-labs/testing";
import { plugin } from "@niwa-labs/plugin";
import { z } from "zod";

import {
  SessionDetached,
  SessionEnded,
  SessionGoal,
  SessionRetryScheduled,
  sessionEnd,
  sessionGet,
  sessionGoalClear,
  sessionGoalCreate,
  sessionGoalGet,
  sessionGoalPatch,
  sessionInterrupt,
  sessionList,
  sessionOverview,
  sessionReopen,
  sessionResume,
  sessionSend,
  sessionSleep,
  sessionStart,
  sessionTurn,
  sessionTurnSend,
  sessionTurnWait,
  sessions,
} from "../src/index.ts";

/** A control side that serves goals, carrying them as the harness reports them as signs of life. */
class GoalCapableControl implements SessionControl {
  readonly goals = new Map<string, Goal>();
  readonly goalCalls: string[] = [];
  readonly closedIds: string[] = [];
  readonly hubs = new Map<string, LifeEventHub>();
  readonly alive = new Set<string>();
  lastStartOptions: StartOptions | undefined;
  lastSendOptions: SendOptions | undefined;
  lastResumeOptions: ResumeOptions | undefined;
  emitOnStart = true;
  autoKickoff = false;
  pauseOnRestart = false;
  holdTurns = false;
  readonly turns = new Map<string, number>();
  readonly running = new Set<string>();
  private counter = 0;
  private goalCounter = 0;
  private clock = 10_000;

  constructor(private readonly harnessName: string) {}

  private tick(): number {
    this.clock += 1_000;
    return this.clock;
  }

  build(native: string, overrides: Partial<Goal> = {}): Goal {
    const at = this.tick();
    return GoalSchema.parse({
      goalId: `g-${++this.goalCounter}`,
      sessionId: `${this.harnessName} ${native}`,
      objective: "Goal",
      status: "active",
      statusReason: null,
      createdAt: at,
      updatedAt: at,
      tokensUsed: 0,
      turnsUsed: 0,
      timeUsedSeconds: 0,
      tokenBudget: null,
      turnBudget: null,
      timeBudgetSeconds: null,
      verifyCommand: null,
      verifyTimeoutSeconds: null,
      verificationMode: null,
      hasKickoffAttachments: false,
      executionWait: null,
      ...overrides,
    });
  }

  pushGoal(native: string, goal: Goal | null, at = this.tick(), goalId?: string): void {
    this.hubs.get(native)?.emit({
      kind: "goal",
      at,
      goal,
      ...(goalId === undefined ? {} : { goalId }),
    });
  }

  private createGoal(native: string, options: GoalCreateOptions | GoalPatchOptions): Goal {
    const existing = this.goals.get(native);
    const fields = options as Partial<GoalCreateOptions>;
    const goal = this.build(native, {
      ...(existing === undefined ? {} : { goalId: existing.goalId, createdAt: existing.createdAt }),
      ...(fields.objective === undefined ? {} : { objective: fields.objective }),
      ...(fields.tokenBudget === undefined ? {} : { tokenBudget: fields.tokenBudget }),
      ...(fields.turnBudget === undefined ? {} : { turnBudget: fields.turnBudget }),
      ...(fields.timeBudgetSeconds === undefined ? {} : { timeBudgetSeconds: fields.timeBudgetSeconds }),
      ...(fields.verifyCommand === undefined ? {} : { verifyCommand: fields.verifyCommand }),
      ...(fields.verifyTimeoutSeconds === undefined ? {} : { verifyTimeoutSeconds: fields.verifyTimeoutSeconds }),
      ...(fields.verificationMode === undefined ? {} : { verificationMode: fields.verificationMode }),
      ...("status" in options && options.status !== undefined ? { status: options.status } : {}),
    });
    this.goals.set(native, goal);
    if (this.emitOnStart) this.pushGoal(native, goal);
    return goal;
  }

  readonly goal: GoalControl = {
    get: async (id: SessionId) => {
      this.goalCalls.push(`get:${id.native}`);
      return { goal: this.goals.get(id.native) ?? null };
    },
    create: async (id: SessionId, options: GoalCreateOptions) => {
      this.goalCalls.push(`create:${id.native}`);
      return { goal: this.createGoal(id.native, options) };
    },
    patch: async (id: SessionId, options: GoalPatchOptions) => {
      this.goalCalls.push(`patch:${id.native}`);
      return { goal: this.createGoal(id.native, options) };
    },
    clear: async (id: SessionId) => {
      this.goalCalls.push(`clear:${id.native}`);
      this.goals.delete(id.native);
      return { cleared: true };
    },
  };

  async start(options: StartOptions): Promise<StartedSession> {
    this.lastStartOptions = options;
    const native = `s-${++this.counter}`;
    const hub = new LifeEventHub();
    this.hubs.set(native, hub);
    this.alive.add(native);
    if (options.goal !== undefined) {
      const goal = this.createGoal(native, { objective: options.goal.objective ?? "Goal", ...options.goal });
      if (!this.emitOnStart && this.autoKickoff) this.pushGoal(native, goal);
    }
    const id = sessionId(harnessId(this.harnessName), native);
    const text = options.prompt.sections.map((section) => section.text).join("\n").trim();
    if (text === "") return { session: id };
    this.turns.set(native, 1);
    if (this.holdTurns) {
      this.running.add(native);
      queueMicrotask(() => {
        hub.emit({ kind: "turn-started", turn: 1, at: Date.now() });
      });
      return { session: id, first: { status: "started", turn: 1, at: timestamp(Date.now()) } };
    }
    queueMicrotask(() => {
      hub.emit({ kind: "turn-started", turn: 1, at: Date.now() });
      hub.emit({ kind: "turn-ended", turn: 1, at: Date.now(), outcome: "completed", answer: `start:${text}` });
    });
    return { session: id, first: { status: "started", turn: 1, at: timestamp(Date.now()) } };
  }

  async resume(id: SessionId, options?: ResumeOptions): Promise<void> {
    this.lastResumeOptions = options;
    this.alive.add(id.native);
    if (!this.hubs.has(id.native)) this.hubs.set(id.native, new LifeEventHub());
    if (this.pauseOnRestart && options?.goal === undefined) {
      const existing = this.goals.get(id.native);
      if (existing !== undefined && existing.status === "active") {
        const paused = this.build(id.native, {
          goalId: existing.goalId,
          createdAt: existing.createdAt,
          objective: existing.objective,
          status: "paused",
          statusReason: { status: "paused", reason: "restarted" },
        });
        this.goals.set(id.native, paused);
        this.pushGoal(id.native, paused);
      }
    }
    if (options?.goal !== undefined) {
      this.pushGoal(id.native, this.createGoal(id.native, { objective: options.goal.objective ?? "Goal", ...options.goal }));
    }
  }

  async send(id: SessionId, _message: string, options?: SendOptions): Promise<DeliveryReceipt> {
    this.lastSendOptions = options;
    if (options?.goal !== undefined) {
      this.pushGoal(id.native, this.createGoal(id.native, { objective: options.goal.objective ?? "Goal", ...options.goal }));
    }
    const turn = (this.turns.get(id.native) ?? 0) + 1;
    this.turns.set(id.native, turn);
    const hub = this.hubs.get(id.native);
    if (hub === undefined) throw new Error(`process for ${id.native} is not attached`);
    if (this.holdTurns) {
      this.running.add(id.native);
      queueMicrotask(() => {
        hub.emit({ kind: "turn-started", turn, at: Date.now() });
      });
    } else {
      queueMicrotask(() => {
        hub.emit({ kind: "turn-started", turn, at: Date.now() });
        hub.emit({ kind: "turn-ended", turn, at: Date.now(), outcome: "completed", answer: `echo:${String(turn)}` });
      });
    }
    return { status: "started", turn, at: timestamp(Date.now()) };
  }

  async interrupt(id: SessionId): Promise<boolean> {
    if (!this.running.has(id.native)) return false;
    this.running.delete(id.native);
    const hub = this.hubs.get(id.native);
    const turn = this.turns.get(id.native) ?? 1;
    // A cancel ends the active goal as a clean pause by the user, then ends the turn interrupted.
    const existing = this.goals.get(id.native);
    if (existing !== undefined && existing.status === "active") {
      const paused = this.build(id.native, {
        goalId: existing.goalId,
        createdAt: existing.createdAt,
        objective: existing.objective,
        status: "paused",
        statusReason: { status: "paused", reason: "user_requested" },
      });
      this.goals.set(id.native, paused);
      this.pushGoal(id.native, paused);
    }
    hub?.emit({ kind: "turn-ended", turn, at: Date.now(), outcome: "interrupted" });
    return true;
  }

  async ask<T>(_id: SessionId, _options: AskOptions<T>): Promise<AskAnswer<T>> {
    throw new Error("not used");
  }

  async state(id: SessionId): Promise<SessionState> {
    if (this.running.has(id.native)) return "running";
    return this.alive.has(id.native) ? "idle" : "unknown";
  }

  life(id: SessionId): AsyncIterable<LifeEvent> {
    const hub = this.hubs.get(id.native);
    if (hub === undefined) throw new Error(`no life hub for ${id.native}`);
    return hub.stream();
  }

  async close(id: SessionId): Promise<void> {
    this.closedIds.push(id.native);
    this.alive.delete(id.native);
    this.running.delete(id.native);
    this.hubs.get(id.native)?.close();
    this.hubs.delete(id.native);
  }

  async dispose(): Promise<void> {
    for (const [, hub] of this.hubs) hub.close();
    this.alive.clear();
  }
}

function makeHarness(id: string, goal: boolean, reading = false): Harness {
  return {
    id: harnessId(id),
    kind: harnessKind(`${id}-kind`),
    machine: machineId("local"),
    home: `/tmp/${id}-home`,
    sides: {
      ...(reading ? { reading: { list: true, read: true, watch: false } } : {}),
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: true,
        ask: true,
        structuredOutput: false,
        ...(goal ? { goal: true } : {}),
        launch: { model: true, effort: [], modes: ["auto", "full"] },
      },
    },
  };
}

/** A trusted-shaped `workflow.run.requested` record, declared by a probe plugin (no workflow plugin here). */
const TestRunRequested = record(
  "workflow.run.requested",
  z.object({
    run: z.string(),
    file: z.string(),
    allow: z.object({ rules: z.array(z.string()), version: z.string() }).optional(),
  }),
);

const testRunRequestedAction = action("test.run.requested", {
  description: "Emits a workflow.run.requested as the calling principal (trusted only when the caller is host or owner).",
  input: z.object({ run: z.string(), rules: z.array(z.string()).optional() }),
  output: z.object({ run: z.string() }),
  recovery: "repeat",
  effect: "write",
  world: "niwa",
  run: async (input, ctx) => {
    await ctx.emit(TestRunRequested, {
      run: input.run,
      file: "/tmp/test-flow.ts",
      ...(input.rules === undefined ? {} : { allow: { rules: input.rules, version: "v1" } }),
    });
    return { run: input.run };
  },
});

function testOperatorPlugin() {
  return plugin("test-operator-run", (api) => {
    api.declare(TestRunRequested);
    api.action(testRunRequestedAction);
  });
}

/** A handler calling a goal action: its caller is a handler, never an operator. */
const GoalProbeTrigger = record("goal-probe.trigger", z.object({ session: z.string() }));
const GoalProbeResult = record("goal-probe.result", z.object({ ok: z.boolean(), message: z.string().optional() }));

function goalProbePlugin() {
  return plugin("goal-probe", (api) => {
    api.declare(GoalProbeTrigger, GoalProbeResult);
    api.on(GoalProbeTrigger, async (data, ctx) => {
      try {
        await ctx.call(sessionGoalCreate, { session: data.session, objective: "handler goal" });
        await ctx.emit(GoalProbeResult, { ok: true });
      } catch (error) {
        await ctx.emit(GoalProbeResult, { ok: false, message: error instanceof Error ? error.message : String(error) });
      }
    });
  });
}

describe("session goals", () => {
  test("an operator creates, reads, patches and clears a goal, and every snapshot is persisted", async () => {
    const home = await tempHome();
    const control = new GoalCapableControl("goal-harness");
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness("goal-harness", true), control }] }));
    await host.serve();
    try {
      const started = await host.call(sessionStart, { harness: "goal-harness", prompt: "" });
      // A read of a session that has no goal writes nothing.
      expect(await host.call(sessionGoalGet, { session: started.session })).toEqual({ goal: null });
      expect(await host.records.read({ types: [SessionGoal] })).toHaveLength(0);
      const created = await host.call(sessionGoalCreate, {
        session: started.session,
        objective: "Ship Session Goals",
        tokenBudget: 100_000,
        turnBudget: 12,
        verifyCommand: "bun test",
        verifyTimeoutSeconds: 90,
        verificationMode: "evaluator",
      });
      expect(created.goal.status).toBe("active");
      expect(created.goal.objective).toBe("Ship Session Goals");
      expect(created.goal.verifyCommand).toBe("bun test");
      expect(created.goal.verificationMode).toBe("evaluator");
      await eventually(async () => (await host.records.read({ types: [SessionGoal] })).length === 1);

      expect(await host.call(sessionGoalGet, { session: started.session })).toEqual({ goal: created.goal });

      const patched = await host.call(sessionGoalPatch, {
        session: started.session,
        status: "paused",
        tokenBudget: null,
      });
      expect(patched.goal.status).toBe("paused");
      expect(patched.goal.tokenBudget).toBeNull();

      const cleared = await host.call(sessionGoalClear, { session: started.session });
      expect(cleared).toEqual({ cleared: true });
      expect(await host.call(sessionGoalGet, { session: started.session })).toEqual({ goal: null });

      const records = await host.records.read({ types: [SessionGoal] });
      expect(records.map((row) => (row.data as { goal: Goal | null }).goal?.status ?? null)).toContain("paused");
      expect(records.at(-1)?.data).toMatchObject({ session: started.ref, goal: null });
      // The clear carries the cleared goal's server epoch, never a host clock: a late snapshot of
      // that goal can never revive it.
      expect(records.at(-1)?.data).toMatchObject({
        goalId: patched.goal.goalId,
        updatedAt: patched.goal.updatedAt,
      });
      await host.call(sessionEnd, { session: started.session, reason: "done" });
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("out-of-order goal updates never overwrite a newer snapshot and a clear cannot be revived", async () => {
    const home = await tempHome();
    const control = new GoalCapableControl("goal-order");
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness("goal-order", true), control }] }));
    await host.serve();
    try {
      const started = await host.call(sessionStart, { harness: "goal-order", prompt: "" });
      const older = control.build("s-1", { objective: "v1", updatedAt: 20_000, createdAt: 19_000 });
      const newer = control.build("s-1", { goalId: older.goalId, objective: "v2", updatedAt: 30_000, createdAt: 19_000 });

      control.pushGoal("s-1", newer, 30_000);
      await eventually(async () => (await host.call(sessionGet, { id: started.session })).goal?.objective === "v2");

      // A late snapshot from before the newest one is journaled only if newer; the projection keeps v2.
      control.pushGoal("s-1", older, 20_000);
      await Bun.sleep(30);
      expect((await host.call(sessionGet, { id: started.session })).goal?.objective).toBe("v2");

      control.pushGoal("s-1", null, 40_000, newer.goalId);
      await eventually(async () => (await host.call(sessionGet, { id: started.session })).goal === null);

      // A late snapshot of the cleared goal cannot revive it, even with a higher epoch: its id is retired.
      control.pushGoal(
        "s-1",
        control.build("s-1", { goalId: newer.goalId, createdAt: 19_000, objective: "v2-late", updatedAt: 45_000 }),
        45_000,
      );
      await Bun.sleep(30);
      expect((await host.call(sessionGet, { id: started.session })).goal).toBeNull();

      // A different goal created afterwards revives the projection even with a lower epoch.
      const low = control.build("s-1", { objective: "v-low", updatedAt: 25_000, createdAt: 24_000 });
      control.pushGoal("s-1", low, 25_000);
      await eventually(async () => (await host.call(sessionGet, { id: started.session })).goal?.objective === "v-low");

      // A replaced goal id is retired too: a late snapshot of it with a higher epoch is ignored.
      const later = control.build("s-1", { objective: "v3", updatedAt: 50_000, createdAt: 45_000 });
      control.pushGoal("s-1", later, 50_000);
      await eventually(async () => (await host.call(sessionGet, { id: started.session })).goal?.objective === "v3");
      control.pushGoal(
        "s-1",
        control.build("s-1", { goalId: low.goalId, createdAt: low.createdAt, objective: "v-low-late", updatedAt: 60_000 }),
        60_000,
      );
      await Bun.sleep(30);
      expect((await host.call(sessionGet, { id: started.session })).goal?.objective).toBe("v3");

      // A late clear for another goal id never clears the goal the session holds now.
      control.pushGoal("s-1", null, 70_000, "g-stale-other");
      await Bun.sleep(30);
      expect((await host.call(sessionGet, { id: started.session })).goal?.objective).toBe("v3");
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("managed worker sessions cannot create, patch or clear goals, or start a session with one", async () => {
    const home = await tempHome();
    const control = new GoalCapableControl("goal-gate");
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness("goal-gate", true), control }] }));
    await host.serve();
    const secret = host.issueToken(principalOf("session", "worker-mark"), {
      grant: grant([
        "session.goal.get",
        "session.goal.create",
        "session.goal.patch",
        "session.goal.clear",
        "session.start@goal-gate",
      ]),
    });
    const worker = await connect({ home: home.path, id: "worker", token: secret });
    try {
      const started = await host.call(sessionStart, { harness: "goal-gate", prompt: "" });
      await expect(worker.call(sessionGoalGet, { session: started.session })).rejects.toThrow(/only the operator/i);
      await expect(worker.call(sessionGoalCreate, { session: started.session, objective: "self goal" })).rejects.toThrow(
        /only the operator/i,
      );
      await expect(worker.call(sessionGoalPatch, { session: started.session, status: "paused" })).rejects.toThrow(
        /only the operator/i,
      );
      await expect(worker.call(sessionGoalClear, { session: started.session })).rejects.toThrow(/only the operator/i);
      await expect(
        worker.call(sessionStart, { harness: "goal-gate", prompt: "", goal: { objective: "self goal" }, visible: { actions: [] } }),
      ).rejects.toThrow(/only the operator/i);
      // Nothing reached the harness.
      expect(control.goalCalls).toEqual([]);
      expect(control.goals.size).toBe(0);
    } finally {
      await worker.close();
      await host.close();
      await home.cleanup();
    }
  });

  test("a harness without control.goal refuses goal actions and goal options with Unsupported", async () => {
    const home = await tempHome();
    const control = new GoalCapableControl("no-goal");
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness("no-goal", false), control }] }));
    await host.serve();
    try {
      const started = await host.call(sessionStart, { harness: "no-goal", prompt: "" });
      await expect(host.call(sessionGoalGet, { session: started.session })).rejects.toBeInstanceOf(Unsupported);
      await expect(
        host.call(sessionGoalCreate, { session: started.session, objective: "nope" }),
      ).rejects.toBeInstanceOf(Unsupported);
      await expect(
        host.call(sessionGoalPatch, { session: started.session, status: "paused" }),
      ).rejects.toBeInstanceOf(Unsupported);
      await expect(host.call(sessionGoalClear, { session: started.session })).rejects.toBeInstanceOf(Unsupported);
      await expect(
        host.call(sessionStart, { harness: "no-goal", prompt: "", goal: { objective: "nope" } }),
      ).rejects.toBeInstanceOf(Unsupported);
      expect(control.goalCalls).toEqual([]);
      expect(control.lastStartOptions?.goal).toBeUndefined();
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("an active goal is never idle-evicted and is reported running; a paused goal evicts after the timeout", async () => {
    const home = await tempHome();
    const control = new GoalCapableControl("goal-pool");
    const sessPlugin = sessions({
      sandbox: openBoxes(),
      pool: { idleTimeoutMs: 40 },
      harnesses: [{ instance: makeHarness("goal-pool", true), control }],
    });
    const host = createNiwa({ home: home.path });
    host.use(sessPlugin);
    await host.serve();
    try {
      const started = await host.call(sessionStart, { harness: "goal-pool", prompt: "" });
      const created = await host.call(sessionGoalCreate, { session: started.session, objective: "Long night" });
      expect(created.goal.status).toBe("active");

      // Well past idleTimeoutMs: the active goal holds the warm process.
      await Bun.sleep(140);
      expect(control.closedIds).toEqual([]);
      expect(sessPlugin.pool.has(started.ref as never)).toBe(true);
      // The session is working its goal even while no turn runs: never reported idle.
      expect((await host.call(sessionGet, { id: started.session })).state).toBe("running");
      expect((await host.call(sessionList, {})).sessions.find((s) => s.id === started.session)?.state).toBe("running");

      // Pausing the goal releases the process to idle eviction.
      await expect(host.call(sessionSleep, { session: started.session })).rejects.toThrow(/active goal/i);
      expect(sessPlugin.pool.has(started.ref as never)).toBe(true);
      await host.call(sessionGoalPatch, { session: started.session, status: "paused" });
      await eventually(() => control.closedIds.includes("s-1"), 2_000, "a paused goal no longer holds the process");
      expect(sessPlugin.pool.has(started.ref as never)).toBe(false);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("a start carries its goal on the start options, persists the projection and resumes it with the resume options", async () => {
    const home = await tempHome();
    const control = new GoalCapableControl("goal-start");
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness("goal-start", true), control }] }));
    await host.serve();
    try {
      const started = await host.call(sessionStart, {
        harness: "goal-start",
        prompt: "",
        goal: { objective: "Night run", turnBudget: 12, timeBudgetSeconds: 3600 },
      });
      const overview = await host.call(sessionOverview, {});
      expect(overview.harnesses.find((h) => h.name === "goal-start")?.control).toMatchObject({ goal: true });
      expect(control.lastStartOptions?.goal).toEqual({ objective: "Night run", turnBudget: 12, timeBudgetSeconds: 3600 });
      await eventually(async () => (await host.call(sessionGet, { id: started.session })).goal?.objective === "Night run");
      const entry = await host.call(sessionGet, { id: started.session });
      expect(entry.goal?.status).toBe("active");
      expect(entry.goal?.turnBudget).toBe(12);
      expect(entry.state).toBe("running");

      // A prompt's goal may be budgets alone: the objective is inferred from the prompt.
      const budgeted = await host.call(sessionStart, {
        harness: "goal-start",
        prompt: "Work on the release",
        goal: { tokenBudget: 50_000, turnBudget: 5 },
      });
      expect(control.lastStartOptions?.goal).toEqual({ tokenBudget: 50_000, turnBudget: 5 });
      await eventually(async () => (await host.call(sessionGet, { id: budgeted.session })).goal?.tokenBudget === 50_000);
      expect((await host.call(sessionGet, { id: budgeted.session })).goal?.objective).toBe("Goal");
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("a cold reconnect surfaces the restarted pause and an explicit patch resumes the goal", async () => {
    const home = await tempHome();
    const control = new GoalCapableControl("goal-restart");
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness("goal-restart", true), control }] }));
    await host.serve();
    try {
      const started = await host.call(sessionStart, { harness: "goal-restart", prompt: "" });
      const created = await host.call(sessionGoalCreate, { session: started.session, objective: "Survive restart" });
      expect(created.goal.status).toBe("active");

      // The process goes away on its own (the next resume is cold); the harness reports the goal paused(restarted).
      control.pauseOnRestart = true;
      await control.close(sessionId(harnessId("goal-restart"), "s-1"));
      await eventually(
        async () => (await host.records.read({ types: [SessionDetached] })).length >= 1,
        2_000,
        "the lost process is recorded as detached",
      );
      await host.call(sessionResume, { session: started.session });
      await eventually(
        async () => (await host.call(sessionGet, { id: started.session })).goal?.status === "paused",
        2_000,
        "the reconcile after a cold resume surfaces paused(restarted)",
      );
      const paused = await host.call(sessionGet, { id: started.session });
      expect(paused.goal?.statusReason).toEqual({ status: "paused", reason: "restarted" });
      expect(paused.state).toBe("idle");

      // The operator resumes it explicitly; the goal is active again and holds the process.
      const resumed = await host.call(sessionGoalPatch, { session: started.session, status: "active" });
      expect(resumed.goal.status).toBe("active");
      expect((await host.call(sessionGet, { id: started.session })).state).toBe("running");
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("an operator-delegated workflow run with exact allow rules may read and change its own session's goal", async () => {
    const home = await tempHome();
    const control = new GoalCapableControl("goal-deleg");
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness("goal-deleg", true), control }] }));
    host.use(testOperatorPlugin());
    await host.serve();
    const ruled = {
      start: "session.start@goal-deleg",
      get: "session.goal.get",
      create: "session.goal.create",
      patch: "session.goal.patch",
      clear: "session.goal.clear",
    };
    const rules = [ruled.start, ruled.get, ruled.create, ruled.patch, ruled.clear];
    await host.emit(TestRunRequested, {
      run: "run-op",
      file: "/tmp/flow.ts",
      allow: { rules, version: "v1" },
    });
    const runClient = await connect({
      home: home.path,
      id: "run-op-client",
      token: host.issueToken(principalOf("run", "run-op"), { grant: grant(rules) }),
    });
    try {
      // One-shot goal on start: explicit goal.create allow plus the ordinary start rule.
      const started = await runClient.call(sessionStart, {
        harness: "goal-deleg",
        prompt: "",
        goal: { objective: "Delegated" },
        visible: { actions: [] },
      });
      expect(control.lastStartOptions?.goal).toEqual({ objective: "Delegated" });
      const got = await runClient.call(sessionGoalGet, { session: started.session });
      expect(got.goal?.objective).toBe("Delegated");
      expect(got.goal?.status).toBe("active");

      const patched = await runClient.call(sessionGoalPatch, { session: started.session, status: "paused" });
      expect(patched.goal.status).toBe("paused");
      const cleared = await runClient.call(sessionGoalClear, { session: started.session });
      expect(cleared).toEqual({ cleared: true });
      const created = await runClient.call(sessionGoalCreate, { session: started.session, objective: "Second" });
      expect(created.goal.status).toBe("active");
      expect(created.goal.objective).toBe("Second");
    } finally {
      await runClient.close();
      await host.close();
      await home.cleanup();
    }
  });

  test("a run without trusted operator delegation, a wildcard allow rule, a missing exact grant or a handler origin is refused", async () => {
    const home = await tempHome();
    const control = new GoalCapableControl("goal-deny");
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness("goal-deny", true), control }] }));
    host.use(testOperatorPlugin());
    host.use(goalProbePlugin());
    await host.serve();
    const exactRules = [
      "session.start@goal-deny",
      "session.goal.get",
      "session.goal.create",
      "session.goal.patch",
      "session.goal.clear",
    ];
    const connectRun = (run: string, rules: string[]) =>
      connect({
        home: home.path,
        id: `${run}-client`,
        token: host.issueToken(principalOf("run", run), { grant: grant(rules) }),
      });
    try {
      // 1. A plain run with the rules but no trusted RunRequested allow: refused.
      const plain = await connectRun("run-plain", exactRules);
      const plainSession = await plain.call(sessionStart, { harness: "goal-deny", prompt: "", visible: { actions: [] } });
      await expect(plain.call(sessionGoalGet, { session: plainSession.session })).rejects.toThrow(/only the operator/i);
      await expect(
        plain.call(sessionGoalCreate, { session: plainSession.session, objective: "self goal" }),
      ).rejects.toThrow(/only the operator/i);
      await expect(
        plain.call(sessionStart, { harness: "goal-deny", prompt: "", goal: { objective: "self goal" }, visible: { actions: [] } }),
      ).rejects.toThrow(/only the operator/i);
      await plain.close();

      // 2. Trusted allow names the exact rule, but the live grant covers it only by wildcard: refused.
      await host.emit(TestRunRequested, { run: "run-wild", file: "/tmp/flow.ts", allow: { rules: exactRules, version: "v1" } });
      const wild = await connectRun("run-wild", ["session.start@goal-deny", "session.goal.*"]);
      const wildSession = await wild.call(sessionStart, { harness: "goal-deny", prompt: "", visible: { actions: [] } });
      await expect(
        wild.call(sessionGoalCreate, { session: wildSession.session, objective: "wildcard grant" }),
      ).rejects.toThrow(/only the operator/i);
      await wild.close();

      // 3. The live grant holds the exact rule, but allow.rules names only a wildcard: refused.
      await host.emit(TestRunRequested, {
        run: "run-allow-wild",
        file: "/tmp/flow.ts",
        allow: { rules: ["session.start@goal-deny", "session.goal.*"], version: "v1" },
      });
      const allowWild = await connectRun("run-allow-wild", exactRules);
      const allowWildSession = await allowWild.call(sessionStart, { harness: "goal-deny", prompt: "", visible: { actions: [] } });
      await expect(
        allowWild.call(sessionGoalCreate, { session: allowWildSession.session, objective: "wildcard allow" }),
      ).rejects.toThrow(/only the operator/i);
      await allowWild.close();

      // 4. A one-shot goal on start needs the explicit goal.create allow, not only the ordinary start rule.
      await host.emit(TestRunRequested, {
        run: "run-get-only",
        file: "/tmp/flow.ts",
        allow: { rules: ["session.start@goal-deny", "session.goal.get"], version: "v1" },
      });
      const getOnly = await connectRun("run-get-only", exactRules);
      const getOnlySession = await getOnly.call(sessionStart, { harness: "goal-deny", prompt: "", visible: { actions: [] } });
      await expect(getOnly.call(sessionGoalGet, { session: getOnlySession.session })).resolves.toEqual({ goal: null });
      await expect(
        getOnly.call(sessionStart, { harness: "goal-deny", prompt: "", goal: { objective: "not allowed" }, visible: { actions: [] } }),
      ).rejects.toThrow(/only the operator/i);
      await getOnly.close();

      // 5. A RunRequested emitted by a run (a child run's request) is not issued by the owner or host: refused.
      const child = await connectRun("run-child", [...exactRules, "test.run.requested"]);
      await child.call(testRunRequestedAction, { run: "run-child", rules: exactRules });
      const childSession = await child.call(sessionStart, { harness: "goal-deny", prompt: "", visible: { actions: [] } });
      await expect(
        child.call(sessionGoalCreate, { session: childSession.session, objective: "child goal" }),
      ).rejects.toThrow(/only the operator/i);
      await child.close();

      // 6. A handler calling the action is never an operator, and nothing reached the harness.
      const started = await host.call(sessionStart, { harness: "goal-deny", prompt: "" });
      await host.emit(GoalProbeTrigger, { session: started.session });
      await eventually(async () => (await host.records.read({ types: [GoalProbeResult] })).length >= 1);
      const probe = (await host.records.read({ types: [GoalProbeResult] }))[0]?.data as { ok: boolean; message?: string };
      expect(probe.ok).toBe(false);
      expect(probe.message ?? "").toMatch(/only the operator/i);

      expect(control.goalCalls.filter((call) => call.startsWith("create"))).toEqual([]);
      expect(control.goals.size).toBe(0);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("an active goal waiting in executionWait holds past stuckAfter and the idle deadline, then releases when the wait clears", async () => {
    const home = await tempHome();
    const control = new GoalCapableControl("goal-wait");
    const sessPlugin = sessions({
      sandbox: openBoxes(),
      pool: { idleTimeoutMs: 40 },
      harnesses: [{ instance: makeHarness("goal-wait", true), control }],
    });
    const host = createNiwa({ home: home.path });
    host.use(sessPlugin);
    await host.serve();
    try {
      const started = await host.call(sessionStart, { harness: "goal-wait", prompt: "", stuckAfter: 30 });
      const created = await host.call(sessionGoalCreate, { session: started.session, objective: "Waiting on verification" });
      control.pushGoal(
        "s-1",
        control.build("s-1", {
          goalId: created.goal.goalId,
          createdAt: created.goal.createdAt,
          objective: "Waiting on verification",
          status: "active",
          executionWait: { reason: "verification", sinceMs: 1 },
        }),
      );
      await eventually(
        async () => (await host.call(sessionGet, { id: started.session })).goal?.executionWait?.reason === "verification",
      );

      // Past both stuckAfter and idleTimeoutMs: waiting by design, never stalled, evicted or cancelled.
      await Bun.sleep(160);
      expect(control.closedIds).toEqual([]);
      expect(sessPlugin.pool.has(started.ref as never)).toBe(true);
      const waiting = await host.call(sessionGet, { id: started.session });
      expect(waiting.goal?.status).toBe("active");
      expect(waiting.goal?.executionWait?.reason).toBe("verification");
      expect(waiting.state).toBe("running");
      expect(await host.records.read({ types: [SessionEnded] })).toHaveLength(0);
      expect(await host.records.read({ types: [SessionRetryScheduled] })).toHaveLength(0);

      // The wait clears and the goal completes: now the idle deadline evicts the process cleanly.
      control.pushGoal(
        "s-1",
        control.build("s-1", {
          goalId: created.goal.goalId,
          createdAt: created.goal.createdAt,
          objective: "Waiting on verification",
          status: "complete",
          statusReason: { status: "complete", reason: "met" },
        }),
      );
      await eventually(() => control.closedIds.includes("s-1"), 2_000, "a completed goal releases the warm process");
      const done = await host.call(sessionGet, { id: started.session });
      expect(done.goal?.status).toBe("complete");
      expect(done.state).toBe("idle");
      expect(await host.records.read({ types: [SessionEnded] })).toHaveLength(0);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("every one-shot goal option is operator-only at its dispatch site", async () => {
    const home = await tempHome();
    const control = new GoalCapableControl("goal-sites");
    const host = createNiwa({ home: home.path });
    host.use(
      sessions({
        sandbox: openBoxes(),
        harnesses: [
          {
            instance: makeHarness("goal-sites", true, true),
            control,
            reading: {
              async *list() {},
              async *read() {},
              raw: async () => undefined,
              rawSchema: z.unknown(),
              coverage: async () => ({ status: "empty" as const }),
            },
          },
        ],
      }),
    );
    await host.serve();
    const rules = [
      "session.start@goal-sites",
      "session.send",
      "session.turn",
      "session.turn-send",
      "session.resume",
      "session.reopen",
      "session.read",
      "session.end",
      "session.goal.create",
    ];
    const run = await connect({
      home: home.path,
      id: "run-sites-client",
      token: host.issueToken(principalOf("run", "run-sites"), { grant: grant(rules) }),
    });
    try {
      // A run-prepared start with a goal is refused at dispatch (the provider grant alone is not authority).
      await expect(
        run.call(sessionStart, { harness: "goal-sites", prompt: "", goal: { objective: "dispatch goal" }, visible: { actions: [] } }),
      ).rejects.toThrow(/only the operator/i);
      const started = await run.call(sessionStart, { harness: "goal-sites", prompt: "", visible: { actions: [] } });

      await expect(
        run.call(sessionSend, { session: started.session, message: "send", goal: { objective: "g" } }),
      ).rejects.toThrow(/only the operator/i);
      await expect(
        run.call(sessionTurn, { session: started.session, prompt: "turn", goal: { objective: "g" } }),
      ).rejects.toThrow(/only the operator/i);
      await expect(
        run.call(sessionTurnSend, { session: started.session, message: "turn-send", goal: { objective: "g" } }),
      ).rejects.toThrow(/only the operator/i);
      // Resume with and without a prompt.
      await expect(
        run.call(sessionResume, { session: started.session, goal: { objective: "g" } }),
      ).rejects.toThrow(/only the operator/i);
      await expect(
        run.call(sessionResume, { session: started.session, prompt: "again", goal: { objective: "g" } }),
      ).rejects.toThrow(/only the operator/i);

      await run.call(sessionEnd, { session: started.session, reason: "done" });
      await expect(
        run.call(sessionReopen, { session: started.session, goal: { objective: "reopened goal" } }),
      ).rejects.toThrow(/only the operator/i);

      expect(control.goals.size).toBe(0);
      expect(control.goalCalls).toEqual([]);
    } finally {
      await run.close();
      await host.close();
      await home.cleanup();
    }
  });

  test("a host restart reads the goal back from the persisted journal and table", async () => {
    const home = await tempHome();
    const first = createNiwa({ home: home.path });
    const control = new GoalCapableControl("goal-host-restart");
    first.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness("goal-host-restart", true), control }] }));
    await first.serve();
    const started = await first.call(sessionStart, { harness: "goal-host-restart", prompt: "" });
    const created = await first.call(sessionGoalCreate, { session: started.session, objective: "Across restart" });
    await first.close();

    // The new host has a fresh control object; the goal survives in the journal and sessions table.
    const second = createNiwa({ home: home.path });
    const control2 = new GoalCapableControl("goal-host-restart");
    control2.goals.set("s-1", created.goal);
    second.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness("goal-host-restart", true), control2 }] }));
    await second.serve();
    try {
      const entry = await second.call(sessionGet, { id: started.session });
      expect(entry.goal).toEqual(created.goal);
      expect(entry.state).toBe("running");
      const listed = await second.call(sessionList, {});
      expect(listed.sessions.find((row) => row.id === started.session)?.goal).toEqual(created.goal);
      expect(await second.call(sessionGoalGet, { session: started.session })).toEqual({ goal: created.goal });
      expect(await second.records.read({ types: [SessionGoal] })).toHaveLength(1);
    } finally {
      await second.close();
      await home.cleanup();
    }
  });

  test("interrupting a running session pauses its active goal as user_requested and ends the turn interrupted", async () => {
    const home = await tempHome();
    const control = new GoalCapableControl("goal-cancel");
    control.holdTurns = true;
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), pool: { idleTimeoutMs: 400 }, harnesses: [{ instance: makeHarness("goal-cancel", true), control }] }));
    await host.serve();
    try {
      const started = await host.call(sessionStart, { harness: "goal-cancel", prompt: "" });
      await host.call(sessionGoalCreate, { session: started.session, objective: "Cancel me" });
      const sent = await host.call(sessionTurnSend, { session: started.session, message: "work" });
      await eventually(async () => control.running.has("s-1"), 2_000, "the turn is running");

      await host.call(sessionInterrupt, { session: started.session });
      expect(await host.call(sessionTurnWait, { ...sent.handle, timeoutMs: 2_000 })).toEqual({
        status: "ended",
        how: "interrupted",
      });
      await eventually(
        async () => (await host.call(sessionGet, { id: started.session })).goal?.status === "paused",
        2_000,
        "the cancelled goal is persisted as a clean pause",
      );
      const entry = await host.call(sessionGet, { id: started.session });
      expect(entry.goal?.statusReason).toEqual({ status: "paused", reason: "user_requested" });
      expect(entry.state).toBe("idle");
      expect(await host.records.read({ types: [SessionEnded] })).toHaveLength(0);
      expect(await host.records.read({ types: [SessionRetryScheduled] })).toHaveLength(0);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });
});
