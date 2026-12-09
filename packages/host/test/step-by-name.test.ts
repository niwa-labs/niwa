// Calling an action by name from a reactive handler: the host resolves the name.

import { expect, test } from "bun:test";

import { action, actionName, CORE_TYPES, record, UnknownAction } from "@niwa-labs/core";
import { createNiwa } from "@niwa-labs/host";
import { plugin } from "@niwa-labs/plugin";
import type { ActionName, RecordTypeName, StoredRecord } from "@niwa-labs/core";
import type { Host } from "@niwa-labs/host";
import { eventually, tempHome } from "@niwa-labs/testing";
import { z } from "zod";

const Trigger = record("sbn.trigger", z.object({ mode: z.enum(["found", "missing", "outcome"]) }));
const Result = record("sbn.result", z.object({ text: z.string() }));

const SERVED: ActionName = actionName("sbn.upper");
const MISSING: ActionName = actionName("sbn.nobody");

const upper = action("sbn.upper", {
  description: "Upper-cases a text.",
  input: z.object({ text: z.string() }),
  output: z.object({ text: z.string() }),
  recovery: "repeat",
  effect: "write",
  run: async (input) => ({ text: input.text.toUpperCase() }),
});

const start = action("sbn.start", {
  description: "Writes the trigger.",
  input: z.object({ mode: z.enum(["found", "missing", "outcome"]) }),
  output: z.object({}),
  recovery: "repeat",
  effect: "write",
  run: async (input, ctx) => {
    await ctx.emit(Trigger, { mode: input.mode });
    return {};
  },
});

const caller = plugin("sbn", (api) => {
  api.declare(Trigger, Result);
  api.action(upper);
  api.action(start);
  api.on(Trigger, async (trigger, ctx) => {
    if (trigger.mode === "found") {
      const answer = await ctx.call<{ text: string }, { text: string }>(SERVED, { text: "done" });
      await ctx.emit(Result, { text: answer.text });
    } else if (trigger.mode === "missing") {
      try {
        await ctx.call(MISSING, {});
      } catch (error) {
        await ctx.emit(Result, { text: error instanceof UnknownAction ? error.action : "other" });
      }
    } else {
      const outcome = await ctx.outcome(MISSING, {});
      const after = await ctx.call<{ text: string }, { text: string }>(SERVED, { text: outcome.status });
      await ctx.emit(Result, { text: after.text });
    }
  });
});

async function recordsOf(niwa: Host, type: RecordTypeName): Promise<StoredRecord[]> {
  return niwa.records.read({ types: [type] });
}

async function run(mode: "found" | "missing" | "outcome", then: (niwa: Host) => Promise<void>) {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });
  niwa.use(caller);
  await niwa.serve();
  try {
    await niwa.call(start, { mode });
    await then(niwa);
  } finally {
    await niwa.close();
    await home.cleanup();
  }
}

test("a call by name calls the action the host serves", async () => {
  await run("found", async (niwa) => {
    await eventually(async () => (await recordsOf(niwa, Result.name)).length === 1, 5_000, "the result");
    expect((await recordsOf(niwa, Result.name))[0]?.data).toEqual({ text: "DONE" });
  });
});

test("a name nobody serves throws typed UnknownAction which the handler can catch", async () => {
  await run("missing", async (niwa) => {
    await eventually(async () => (await recordsOf(niwa, Result.name)).length === 1, 5_000, "the result");
    const results = await recordsOf(niwa, Result.name);
    expect(results.map((r) => r.data)).toEqual([{ text: MISSING }]);
    expect(await recordsOf(niwa, CORE_TYPES.handlerFailed)).toHaveLength(0);
  });
});

test("an outcome by an unserved name is failed, and the handler continues", async () => {
  await run("outcome", async (niwa) => {
    await eventually(async () => (await recordsOf(niwa, Result.name)).length === 1, 5_000, "the result");
    expect((await recordsOf(niwa, Result.name))[0]?.data).toEqual({ text: "FAILED" });
  });
});
