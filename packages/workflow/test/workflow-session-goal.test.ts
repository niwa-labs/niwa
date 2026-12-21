// The workflow session SDK forwards Session Goal options on start and turn, and exposes the four
// operator goal actions as typed session handle methods.

import { afterEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { action, actionName } from "@niwa-labs/core";
import type { ActionName } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import { createNiwa, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import { workflow } from "../src/index.ts";

const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const home of homes.splice(0)) await home.cleanup();
});

async function setup() {
  const home = await tempHome();
  homes.push(home);
  const calls: Array<{ action: string; input: Record<string, unknown> }> = [];

  const sessionStart = action("session.start.fake", {
    description: "Fake session start for workflow goal tests",
    input: z.object({
      harness: z.string().optional(),
      prompt: z.unknown().optional(),
      model: z.string().optional(),
      goal: z.unknown().optional(),
    }),
    output: z.object({ session: z.string(), ref: z.string() }),
    recovery: "do-not-repeat",
    effect: "write",
    run: async (input) => {
      calls.push({ action: "session.start", input: input as Record<string, unknown> });
      return { session: "sess-1", ref: "fake sess-1" };
    },
  });

  const goalGet = action("session.goal.get", {
    description: "Read the goal",
    input: z.object({ session: z.string() }),
    output: z.object({ goal: z.unknown().nullable() }),
    recovery: "repeat",
    effect: "read",
    run: async (input) => {
      calls.push({ action: "session.goal.get", input: input as Record<string, unknown> });
      return { goal: { goalId: "g-1", objective: "Root goal", status: "active" } };
    },
  });

  const goalCreate = action("session.goal.create", {
    description: "Create a goal",
    input: z.object({
      session: z.string(),
      objective: z.string(),
      turnBudget: z.number().int().positive().nullable().optional(),
      timeBudgetSeconds: z.number().int().positive().nullable().optional(),
      verifyCommand: z.string().nullable().optional(),
    }),
    output: z.object({ goal: z.unknown() }),
    recovery: "repeat-with-key",
    effect: "write",
    run: async (input) => {
      calls.push({ action: "session.goal.create", input: input as Record<string, unknown> });
      return { goal: { goalId: "g-2", objective: input.objective, status: "active" } };
    },
  });

  const goalPatch = action("session.goal.patch", {
    description: "Patch a goal",
    input: z.object({
      session: z.string(),
      status: z.string().optional(),
      turnBudget: z.number().int().positive().nullable().optional(),
    }),
    output: z.object({ goal: z.unknown() }),
    recovery: "repeat-with-key",
    effect: "write",
    run: async (input) => {
      calls.push({ action: "session.goal.patch", input: input as Record<string, unknown> });
      return { goal: { goalId: "g-2", objective: "Second goal", status: input.status ?? "active" } };
    },
  });

  const goalClear = action("session.goal.clear", {
    description: "Clear a goal",
    input: z.object({ session: z.string() }),
    output: z.object({ cleared: z.boolean() }),
    recovery: "repeat",
    effect: "write",
    run: async (input) => {
      calls.push({ action: "session.goal.clear", input: input as Record<string, unknown> });
      return { cleared: true };
    },
  });

  const sessionTurnSend = action("session.turn-send", {
    description: "Fake turn send",
    input: z.object({
      session: z.string(),
      message: z.string(),
      goal: z.unknown().optional(),
    }),
    output: z.object({
      receipt: z.object({ status: z.literal("started"), turn: z.number().optional() }),
      handle: z.object({ session: z.string(), operation: z.string(), turn: z.number().optional() }),
    }),
    recovery: "do-not-repeat",
    effect: "write",
    run: async (input) => {
      calls.push({ action: "session.turn-send", input: input as Record<string, unknown> });
      return { receipt: { status: "started", turn: 1 }, handle: { session: input.session, operation: "op-1", turn: 1 } };
    },
  });

  const sessionTurnWait = action("session.turn-wait", {
    description: "Fake turn wait",
    input: z.object({
      session: z.string(),
      operation: z.string(),
      turn: z.number().optional(),
      timeoutMs: z.number().optional(),
    }),
    output: z.object({ status: z.literal("completed"), value: z.string() }),
    recovery: "repeat",
    effect: "read",
    run: async (input) => {
      calls.push({ action: "session.turn-wait", input: input as Record<string, unknown> });
      return { status: "completed", value: "done" };
    },
  });

  const sessionEnd = action("session.end", {
    description: "Fake session end",
    input: z.object({ session: z.string(), reason: z.string() }),
    output: z.object({ ended: z.boolean() }),
    recovery: "repeat",
    effect: "write",
    run: async (input) => {
      calls.push({ action: "session.end", input: input as Record<string, unknown> });
      return { ended: true };
    },
  });

  const host = createNiwa({ home: home.path });
  host.use(
    plugin("goaltest", (api) => {
      api.action(sessionStart);
      api.action(goalGet);
      api.action(goalCreate);
      api.action(goalPatch);
      api.action(goalClear);
      api.action(sessionTurnSend);
      api.action(sessionTurnWait);
      api.action(sessionEnd);
    }),
  );
  host.use(workflow({ agentAction: sessionStart, parkAfterMs: 25 }));
  await host.serve();
  hosts.push(host);

  const wf = (name: string) => actionName(`workflow.${name}`) as ActionName;
  return { home, host, calls, wf };
}

test("sessions.open forwards goal on start and send, and goal handle methods call all four actions", async () => {
  const { home, host, calls, wf } = await setup();
  const file = join(home.path, "session-goal.ts");
  await writeFile(
    file,
    `export default workflow(
      {
        description: "session goal options and controls",
        output: z.object({
          started: z.string(),
          initial: z.string(),
          created: z.string(),
          patched: z.string(),
          cleared: z.boolean(),
          reply: z.string(),
        }),
      },
      async () => {
        const s = await sessions.open({
          harness: "fake",
          model: "model-a",
          goal: { objective: "Root goal", turnBudget: 10, verifyCommand: "bun test" },
        });
        const initial = await s.goal.get();
        const created = await s.goal.create({ objective: "Second goal", timeBudgetSeconds: 600, verifyCommand: "bun test" });
        const patched = await s.goal.patch({ status: "paused", turnBudget: 5 });
        const cleared = await s.goal.clear();
        const turn = await s.send("next step", { goal: { objective: "Turn goal" } });
        const reply = await turn.wait();
        await s.end();
        return {
          started: s.id,
          initial: initial.goal?.objective ?? "none",
          created: created.goal.objective,
          patched: patched.goal.status,
          cleared: cleared.cleared,
          reply,
        };
      },
    );
`,
  );

  const started = (await host.call(wf("start"), { file })) as { run: string };
  const done = (await host.call(wf("wait"), { run: started.run, timeoutMs: 10_000 })) as {
    state: string;
    outcome?: { status: string; result?: Record<string, unknown> };
  };
  expect(done.state).toBe("finished");
  expect(done.outcome?.status).toBe("done");
  expect(done.outcome?.result).toEqual({
    started: "sess-1",
    initial: "Root goal",
    created: "Second goal",
    patched: "paused",
    cleared: true,
    reply: "done",
  });

  const startCall = calls.find((call) => call.action === "session.start");
  expect(startCall?.input.goal).toEqual({
    objective: "Root goal",
    turnBudget: 10,
    verifyCommand: "bun test",
  });
  expect(calls.find((call) => call.action === "session.goal.get")?.input).toEqual({ session: "sess-1" });
  expect(calls.find((call) => call.action === "session.goal.create")?.input).toEqual({
    session: "sess-1",
    objective: "Second goal",
    timeBudgetSeconds: 600,
    verifyCommand: "bun test",
  });
  expect(calls.find((call) => call.action === "session.goal.patch")?.input).toEqual({
    session: "sess-1",
    status: "paused",
    turnBudget: 5,
  });
  expect(calls.find((call) => call.action === "session.goal.clear")?.input).toEqual({ session: "sess-1" });
  expect(calls.find((call) => call.action === "session.turn-send")?.input.goal).toEqual({ objective: "Turn goal" });
});

test("the lazy global session handle exposes goal controls and the start goal", async () => {
  const { home, host, calls, wf } = await setup();
  const file = join(home.path, "lazy-session-goal.ts");
  await writeFile(
    file,
    `export default workflow(
      { description: "lazy session goal", output: z.object({ objective: z.string(), cleared: z.boolean() }) },
      async () => {
        const s = session({ harness: "fake", goal: { objective: "Lazy goal" } });
        const created = await s.goal.create({ objective: "Lazy second", turnBudget: 3 });
        const cleared = await s.goal.clear();
        await s.end();
        return { objective: created.goal.objective, cleared: cleared.cleared };
      },
    );
`,
  );

  const started = (await host.call(wf("start"), { file })) as { run: string };
  const done = (await host.call(wf("wait"), { run: started.run, timeoutMs: 10_000 })) as {
    state: string;
    outcome?: { status: string; result?: Record<string, unknown> };
  };
  expect(done.state).toBe("finished");
  expect(done.outcome?.status).toBe("done");
  expect(done.outcome?.result).toEqual({ objective: "Lazy second", cleared: true });
  expect(calls.find((call) => call.action === "session.start")?.input.goal).toEqual({ objective: "Lazy goal" });
  expect(calls.find((call) => call.action === "session.goal.clear")?.input).toEqual({ session: "sess-1" });
});
