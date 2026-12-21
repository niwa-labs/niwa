// A real operator-allowed workflow.run reaches the sessions plugin goal actions through the
// ordinary run identity (no owner forwarding), and a run without the exact allow rule is refused.

import { afterEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import {
  GoalSchema,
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
import { createNiwa, openBoxes, sessions, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import { workflow, workflowStart, workflowWait } from "../src/index.ts";

const HARNESS = "goal-deleg";

const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const home of homes.splice(0)) await home.cleanup();
});

class GoalControlSide implements SessionControl {
  readonly goals = new Map<string, Goal>();
  readonly goalCalls: string[] = [];
  readonly hubs = new Map<string, LifeEventHub>();
  readonly alive = new Set<string>();
  lastStartOptions: StartOptions | undefined;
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

  pushGoal(native: string, goal: Goal | null, at = this.tick()): void {
    this.hubs.get(native)?.emit({ kind: "goal", at, goal });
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
    this.pushGoal(native, goal);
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
      this.createGoal(native, { objective: options.goal.objective ?? "Goal", ...options.goal });
    }
    return { session: sessionId(harnessId(this.harnessName), native) };
  }

  async resume(id: SessionId, _options?: ResumeOptions): Promise<void> {
    this.alive.add(id.native);
    if (!this.hubs.has(id.native)) this.hubs.set(id.native, new LifeEventHub());
  }

  async send(_id: SessionId, _message: string, _options?: SendOptions): Promise<DeliveryReceipt> {
    return { status: "started", turn: 1 };
  }

  async interrupt(): Promise<void> {}

  async ask<T>(_id: SessionId, _options: AskOptions<T>): Promise<AskAnswer<T>> {
    throw new Error("not used");
  }

  async state(id: SessionId): Promise<SessionState> {
    return this.alive.has(id.native) ? "idle" : "unknown";
  }

  life(id: SessionId): AsyncIterable<LifeEvent> {
    const hub = this.hubs.get(id.native);
    if (hub === undefined) throw new Error(`no life hub for ${id.native}`);
    return hub.stream();
  }

  async close(id: SessionId): Promise<void> {
    this.alive.delete(id.native);
    this.hubs.get(id.native)?.close();
    this.hubs.delete(id.native);
  }

  async dispose(): Promise<void> {
    for (const [, hub] of this.hubs) hub.close();
    this.alive.clear();
  }
}

function makeHarness(): Harness {
  return {
    id: harnessId(HARNESS),
    kind: harnessKind(`${HARNESS}-kind`),
    machine: machineId("local"),
    home: `/tmp/${HARNESS}-home`,
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: true,
        ask: true,
        // A harness that answers natively needs no niwa MCP server for submit-answer.
        structuredOutput: true,
        goal: true,
        launch: { model: true, effort: [], modes: ["auto", "full"] },
      },
    },
  };
}

async function setup() {
  const home = await tempHome();
  homes.push(home);
  const control = new GoalControlSide(HARNESS);
  const host = createNiwa({ home: home.path });
  host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
  host.use(workflow({ harnesses: [HARNESS] }));
  await host.serve();
  hosts.push(host);
  return { home, host, control };
}

test("an operator-allowed workflow.run reaches goal get/create/patch/clear and a start goal", async () => {
  const { home, host, control } = await setup();
  const file = join(home.path, "operator-goal-run.ts");
  await writeFile(
    file,
    `export default workflow(
      {
        description: "operator-delegated session goal run",
        output: z.object({
          started: z.string(),
          read: z.string(),
          created: z.string(),
          patched: z.string(),
          cleared: z.boolean(),
        }),
      },
      async () => {
        const s = await sessions.open({
          harness: "goal-deleg",
          goal: { objective: "Delegated start", turnBudget: 10 },
        });
        const got = await s.goal.get();
        const created = await s.goal.create({ objective: "Second goal", turnBudget: 5, verifyCommand: "bun test" });
        const patched = await s.goal.patch({ status: "paused", turnBudget: 8 });
        const cleared = await s.goal.clear();
        await s.end();
        return {
          started: got.goal?.objective ?? "none",
          read: got.goal?.status ?? "none",
          created: created.goal.objective,
          patched: patched.goal.status,
          cleared: cleared.cleared,
        };
      },
    );
`,
  );

  const rules = [
    // The lowered workflow wrapper is authorized by its own action name; the host session.start
    // action it delegates to keeps the harness-targeted rule.
    `session.start.${HARNESS}`,
    `session.start@${HARNESS}`,
    "session.goal.get",
    "session.goal.create",
    "session.goal.patch",
    "session.goal.clear",
    "session.end",
  ];
  const started = (await host.call(workflowStart, { file, allow: rules })) as { run: string };
  const done = (await host.call(workflowWait, { run: started.run, timeoutMs: 20_000 })) as {
    state: string;
    outcome?: { status: string; result?: Record<string, unknown> };
  };
  expect(done.state).toBe("finished");
  expect(done.outcome?.status).toBe("done");
  expect(done.outcome?.result).toEqual({
    started: "Delegated start",
    read: "active",
    created: "Second goal",
    patched: "paused",
    cleared: true,
  });
  expect(control.lastStartOptions?.goal).toMatchObject({ objective: "Delegated start", turnBudget: 10 });
  for (const verb of ["get", "create", "patch", "clear"]) {
    expect(control.goalCalls.some((call) => call.startsWith(`${verb}:`))).toBe(true);
  }
}, 30_000);

test("a real workflow run without the exact goal.create allow rule is refused before the goal action runs", async () => {
  const { home, host, control } = await setup();
  const file = join(home.path, "operator-goal-denied.ts");
  await writeFile(
    file,
    `export default workflow(
      { description: "denied session goal run", output: z.object({ ok: z.boolean() }) },
      async () => {
        const s = await sessions.open({ harness: "goal-deleg" });
        await s.goal.get();
        await s.goal.create({ objective: "Denied goal" });
        await s.end();
        return { ok: true };
      },
    );
`,
  );

  const started = (await host.call(workflowStart, {
    file,
    allow: [`session.start.${HARNESS}`, `session.start@${HARNESS}`, "session.goal.get"],
  })) as { run: string };
  const paused = (await host.call(workflowWait, { run: started.run, timeoutMs: 20_000 })) as {
    state: string;
    reason?: string;
  };
  expect(paused.state).toBe("paused");
  expect(paused.reason ?? "").toMatch(/session\.goal\.create|denied|not allowed|only the operator/i);
  expect(control.goalCalls.some((call) => call.startsWith("get:"))).toBe(true);
  expect(control.goalCalls.some((call) => call.startsWith("create:"))).toBe(false);
  expect(control.goals.size).toBe(0);
}, 30_000);
