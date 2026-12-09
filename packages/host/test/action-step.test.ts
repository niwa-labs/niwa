// An action may call another action directly via `ctx.step` or `ctx.step.outcome`.

import { expect, test } from "bun:test";

import { action, actionName, record } from "@niwa-labs/core";
import { createNiwa } from "@niwa-labs/host";
import { plugin } from "@niwa-labs/plugin";
import { eventually, tempHome } from "@niwa-labs/testing";
import { z } from "zod";

const Start = record("action-step.start", z.object({ n: z.number(), mode: z.enum(["outer", "outcome"]).optional() }), { open: true });
const Answered = record("action-step.answered", z.object({ n: z.number() }));

const INNER = actionName("inner");
const NOBODY = actionName("nobody");

function makePlugin(calls: number[]) {
  const inner = action("inner", {
    description: "Returns its input.",
    input: z.object({ n: z.number() }),
    output: z.number(),
    recovery: "repeat",
    effect: "write",
    run: async (input) => {
      calls.push(input.n);
      return input.n;
    },
  });

  const outer = action("outer", {
    description: "Calls another action via ctx.step by name.",
    input: z.object({ n: z.number() }),
    output: z.object({ n: z.number() }),
    recovery: "repeat",
    effect: "write",
    run: async (input, ctx) => {
      const value = await ctx.step(INNER, { n: input.n });
      return { n: value as number };
    },
  });

  const outcome = action("outcome", {
    description: "Asks for the outcome of an action nobody serves.",
    input: z.object({ n: z.number() }),
    output: z.object({ n: z.number() }),
    recovery: "repeat",
    effect: "write",
    run: async (input, ctx) => {
      const answer = await ctx.step.outcome(NOBODY, { n: input.n });
      return { n: answer.status === "failed" ? input.n : -1 };
    },
  });

  return plugin("action-step", (api) => {
    api.declare(Start, Answered);
    api.action(inner);
    api.action(outer);
    api.action(outcome);
    api.on(Start, async (data, ctx) => {
      const target = data.mode === "outcome" ? outcome : outer;
      const result = await ctx.call(target, { n: data.n });
      await ctx.emit(Answered, { n: result.n });
    });
  });
}

test("an action called from a handler or directly can call another action via ctx.step", async () => {
  const home = await tempHome();
  const calls: number[] = [];
  const host = createNiwa({ home: home.path });
  host.use(makePlugin(calls));
  await host.serve();
  try {
    const direct = await host.call(actionName("outer"), { n: 5 });
    expect(direct).toEqual({ n: 5 });
    expect(calls).toEqual([5]);

    await host.emit(Start, { n: 7 });
    await eventually(
      async () => (await host.records.read({ types: [Answered] })).length === 1,
      5_000,
      "the handler should have written the answer",
    );
    expect((await host.records.read({ types: [Answered] }))[0]?.data).toEqual({ n: 7 });
    expect(calls).toEqual([5, 7]);
  } finally {
    await host.close();
    await home.cleanup();
  }
});

test("ctx.step.outcome on an unknown action returns failed without throwing", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  host.use(makePlugin([]));
  await host.serve();
  try {
    await host.emit(Start, { n: 11, mode: "outcome" });
    await eventually(
      async () => (await host.records.read({ types: [Answered] })).length === 1,
      5_000,
      "the handler should have written the answer",
    );
    expect((await host.records.read({ types: [Answered] }))[0]?.data).toEqual({ n: 11 });
  } finally {
    await host.close();
    await home.cleanup();
  }
});
