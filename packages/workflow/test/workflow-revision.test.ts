// A run started again on an edited script takes the calls of its earlier start along the longest
// unchanged prefix. The first new or changed call runs, and so does everything after it in its
// branch, or after the scope that holds it; a call with an effect that was made before as the same
// call is taken all the same, never made twice. An agent call is its prompt and its harness. The
// owner may ask for the steps from one of them, a branch or a phase on to run again. Nothing is
// taken from another run, and the journal and workflow.inspect say which steps were taken.

import { afterEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { action } from "@niwa-labs/core";
import type { ActionName, StoredRecord } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import { createNiwa, eventually, requests, tempHome, testClock, timers } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import { workflow } from "../src/index.ts";
import type { WorkflowInspection } from "../src/inspect.ts";

const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const home of homes.splice(0)) await home.cleanup();
});

const Revision = z.object({
  reusedCount: z.number().int().nonnegative(),
  rerunCount: z.number().int().nonnegative(),
  reusedKeys: z.array(z.string()).optional(),
  rerunKeys: z.array(z.string()).optional(),
  reused: z.array(z.object({ key: z.string() })).optional(),
  rerun: z.array(z.object({ key: z.string(), reason: z.string() })).optional(),
});
const Resumed = z.object({ run: z.string(), superseded: z.string().optional(), revision: Revision.optional() });

async function setup() {
  const home = await tempHome();
  homes.push(home);
  const calls: string[] = [];
  const io = { input: z.object({ name: z.string() }), output: z.object({ name: z.string(), at: z.number() }) };
  const answer = (name: string) => {
    calls.push(name);
    return { name, at: calls.length };
  };
  const agent = action("rev.agent", {
    description: "An agent: it answers with its prompt.",
    input: z.object({ prompt: z.string(), harness: z.string().optional(), label: z.string().optional(), effort: z.string().optional() }),
    output: z.object({ answer: z.string(), at: z.number() }),
    // A session is started and asked: it has an effect.
    recovery: "do-not-repeat",
    effect: "write",
    run: async ({ prompt }) => {
      calls.push(`agent:${prompt}`);
      return { answer: prompt, at: calls.length };
    },
  });
  const niwa = createNiwa({ home: home.path, clock: testClock(1_700_000_000_000) });
  niwa.use(requests());
  niwa.use(timers([]));
  niwa.use(
    plugin("rev", (api) => {
      api.action(agent);
      api.action(action("rev.read", { ...io, description: "Reads: it may be made again.", recovery: "repeat", effect: "read", run: async ({ name }) => answer(`read:${name}`) }));
      api.action(action("rev.write", { ...io, description: "Writes: it is made once.", recovery: "do-not-repeat", effect: "write", run: async ({ name }) => answer(`write:${name}`) }));
    }),
  );
  niwa.use(workflow({ agentAction: agent }));
  await niwa.serve();
  hosts.push(niwa);
  const file = join(home.path, "script.js");
  const call = <T>(name: string, input: unknown): Promise<T> => niwa.call(name as ActionName, input as never) as Promise<T>;
  const records = (): Promise<StoredRecord[]> => niwa.records.read();
  const finished = async (run: string): Promise<unknown[]> =>
    (await records())
      .filter(
        (row) =>
          row.type === "workflow.run.finished" &&
          (row.data as { run: string; outcome?: { status?: string } }).run === run &&
          (row.data as { outcome?: { status?: string } }).outcome?.status === "done",
      )
      .map((row) => (row.data as { outcome: { result?: unknown } }).outcome.result);
  return {
    calls,
    records,
    write: (source: string) => writeFile(file, source),
    start: async (): Promise<string> => (await call<{ run: string }>("workflow.start", { file })).run,
    resume: async (run: string, from?: string, detail?: "summary" | "full") =>
      Resumed.parse(await call("workflow.resume", { run, ...(from === undefined ? {} : { from }), ...(detail === undefined ? {} : { detail }) })),
    inspect: (run: string, opts?: Record<string, unknown>) => call<WorkflowInspection>("workflow.inspect", { run, ...opts }),
    /** Wait for the run to finish and return its result. */
    ended: async (run: string): Promise<unknown> => {
      await eventually(async () => (await finished(run)).length >= 1, 15_000, `the run ${run} should end`);
      return (await finished(run))[0];
    },
    reusedKeys: async (run?: string): Promise<string[]> =>
      (await records())
        .filter((row) => row.type === "workflow.step.reused" && (run === undefined || (row.data as { run: string }).run === run))
        .map((row) => (row.data as { key: string }).key),
  };
}

const script = (second: string) => `export default workflow({ uses: ["rev.*"], output: z.json() }, async () => {
  const a = await ask({ label: "a" }, "first");
  const r1 = await niwa.rev.read({ name: "one" }, { label: "r1" });
  const b = await ask({ label: "b" }, "${second}");
  const r2 = await niwa.rev.read({ name: "two" }, { label: "r2" });
  const w = await niwa.rev.write({ name: "once" }, { label: "w" });
  return [a.answer, r1.name, b.answer, r2.name, w.name];
});`;

test("a changed mutating call flips the branch latch so subsequent world steps run live while unchanged prefix stays cached", async () => {
  const t = await setup();
  await t.write(script("second"));
  const run = await t.start();
  expect(await t.ended(run)).toEqual(["first", "read:one", "second", "read:two", "write:once"]);
  expect(t.calls).toEqual(["agent:first", "read:one", "agent:second", "read:two", "write:once"]);

  await t.write(script("second, changed"));
  const resumed = await t.resume(run);
  expect(resumed.superseded).toBe(run);
  // Default revision response is compact summary without heavy payloads.
  expect(resumed.revision?.reusedCount).toBe(2);
  expect(resumed.revision?.rerunCount).toBe(3);
  expect(resumed.revision?.reusedKeys).toEqual(["label:a", "label:r1"]);
  expect(resumed.revision?.rerunKeys).toEqual(["label:b", "label:r2", "label:w"]);
  expect(resumed.revision?.reused).toBeUndefined();
  expect(await t.ended(resumed.run)).toEqual(["first", "read:one", "second, changed", "read:two", "write:once"]);
  // Full revision details are readable via workflow.inspect({ section: "revision" }).
  const inspectedRev = await t.inspect(resumed.run, { section: "revision" });
  expect(inspectedRev.revision?.reused?.map((one) => one.key)).toEqual(["label:a", "label:r1"]);
  expect(inspectedRev.revision?.rerun?.map((one) => [one.key, one.reason])).toEqual([
    ["label:b", "changed"],
    ["label:r2", "after a change"],
    ["label:w", "after a change"],
  ]);
  // The changed mutating call flipped the branch latch, so both downstream world steps ran live.
  expect(t.calls.slice(5)).toEqual(["agent:second, changed", "read:two", "write:once"]);
  expect(await t.reusedKeys(resumed.run)).toEqual(["label:a", "label:r1"]);

  // workflow.inspect says which steps the revised run took, and which have an effect.
  const steps = (await t.inspect(resumed.run)).steps ?? [];
  const first = steps.filter((step) => step.key === "label:a");
  expect(first.map((step) => step.reused === true)).toEqual([true]);
  expect(steps.find((step) => step.key === "label:w")).toMatchObject({ effect: true });
  expect(steps.find((step) => step.key === "label:r1")?.effect).toBeUndefined();
}, 30_000);

test("an agent call is its prompt and its harness: another effort takes the recorded answer", async () => {
  const t = await setup();
  const source = (effort: string) => `export default workflow({ uses: ["rev.*"], output: z.json() }, async () => {
    return (await ask({ label: "only", effort: "${effort}" }, "same prompt")).answer;
  });`;
  await t.write(source("low"));
  const run = await t.start();
  expect(await t.ended(run)).toBe("same prompt");
  await t.write(source("high"));
  const resumed = await t.resume(run);
  expect(resumed.revision?.reusedKeys).toEqual(["label:only"]);
  expect(await t.ended(resumed.run)).toBe("same prompt");
  expect(t.calls).toEqual(["agent:same prompt"]);
}, 30_000);

test("the owner asks for the steps from one on to run again: prefix stays cached and mutating recompute runs downstream live", async () => {
  const t = await setup();
  await t.write(script("second"));
  const run = await t.start();
  await t.ended(run);
  const resumed = await t.resume(run, "label:b");
  expect(resumed.revision).toBeUndefined();
  expect(await t.ended(resumed.run)).toEqual(["first", "read:one", "second", "read:two", "write:once"]);
  expect(t.calls.slice(5)).toEqual(["agent:second", "read:two", "write:once"]);
  expect(await t.reusedKeys(resumed.run)).toEqual(["label:a", "label:r1"]);
}, 30_000);

test("workflow.resume --from matches bare explicit top-level and branched step keys", async () => {
  const t = await setup();
  await t.write(script("second"));
  const run = await t.start();
  await t.ended(run);

  // Bare top-level key "b" matches internal "label:b".
  const resumed = await t.resume(run, "b");
  expect(await t.ended(resumed.run)).toEqual(["first", "read:one", "second", "read:two", "write:once"]);
  expect(t.calls.slice(5)).toEqual(["agent:second", "read:two", "write:once"]);
  expect(await t.reusedKeys(resumed.run)).toEqual(["label:a", "label:r1"]);

  // Bare branched key "@s.x.check" matches internal "@s.x.label:check" while sibling branch stays cached.
  await t.write(`export default workflow({ uses: ["rev.*"], output: z.json() }, async () => {
    const got = await scope("s", undefined, async (s) => {
      s.start("x", async () => {
        await niwa.rev.read({ name: "x1" }, { key: "prep" });
        return (await niwa.rev.write({ name: "x2" }, { key: "check" })).at;
      });
      s.start("y", async () => (await niwa.rev.read({ name: "y1" }, { key: "keep" })).at);
      return await s.rest();
    });
    const after = await niwa.rev.read({ name: "after" }, { key: "done" });
    return [got.x.value, got.y.value, after.at];
  });`);
  const beforeScoped = t.calls.length;
  const scopedRun = await t.start();
  await t.ended(scopedRun);
  const afterFirst = t.calls.length;
  expect(t.calls.slice(beforeScoped, afterFirst).sort()).toEqual(["read:after", "read:x1", "read:y1", "write:x2"]);

  const scopedResumed = await t.resume(scopedRun, "@s.x.check");
  await t.ended(scopedResumed.run);
  expect(t.calls.slice(afterFirst).sort()).toEqual(["read:after", "write:x2"]);
  expect((await t.reusedKeys(scopedResumed.run)).sort()).toEqual(["@s.x.label:prep", "@s.y.label:keep"]);
}, 30_000);

test("workflow.resume --from refuses when no recorded step, branch, or phase matches", async () => {
  const t = await setup();
  await t.write(script("second"));
  const run = await t.start();
  await t.ended(run);
  const callsBefore = t.calls.length;

  await expect(t.resume(run, "no_such_step")).rejects.toThrow(/matched no recorded step, branch, or phase/);
  await expect(t.resume(run, "label:no_such_step")).rejects.toThrow(/matched no recorded step, branch, or phase/);
  expect(t.calls.length).toBe(callsBefore);
  // Prior run must remain untouched (not superseded).
  expect((await t.inspect(run)).status.supersededBy).toBeUndefined();
}, 30_000);

test("the owner asks for a phase to run again: its steps run, and the steps before it are taken", async () => {
  const t = await setup();
  await t.write(`export default workflow({ uses: ["rev.*"], phases: [{ title: "Gather" }, { title: "Judge" }], output: z.json() }, async () => {
    phase("Gather");
    const one = await niwa.rev.read({ name: "one" }, { label: "one" });
    phase("Judge");
    const two = await niwa.rev.read({ name: "two" }, { label: "two" });
    return [one.at, two.at];
  });`);
  const run = await t.start();
  expect(await t.ended(run)).toEqual([1, 2]);
  const resumed = await t.resume(run, "Judge");
  expect(await t.ended(resumed.run)).toEqual([1, 3]);
  expect(t.calls).toEqual(["read:one", "read:two", "read:two"]);
}, 30_000);

test("a change in one branch of a scope leaves the other branches taken, and what comes after the scope runs", async () => {
  const t = await setup();
  const source = (x: string) => `export default workflow({ uses: ["rev.*"], output: z.json() }, async () => {
    const got = await scope("s", undefined, async (s) => {
      s.start("x", async () => { await ask({}, "${x}"); return (await niwa.rev.read({ name: "x2" })).at; });
      s.start("y", async () => { await niwa.rev.read({ name: "y1" }); return (await niwa.rev.read({ name: "y2" })).at; });
      return await s.rest();
    });
    const after = await niwa.rev.read({ name: "after" });
    return [got.x.value, got.y.value, after.name];
  });`;
  await t.write(source("x1"));
  const run = await t.start();
  await t.ended(run);
  expect([...t.calls].sort()).toEqual(["agent:x1", "read:after", "read:x2", "read:y1", "read:y2"]);
  const before = t.calls.length;

  await t.write(source("x1, changed"));
  const resumed = await t.resume(run, undefined, "full");
  expect((resumed.revision?.reused ?? []).map((one) => one.key).sort()).toEqual(["@s.y.call-1", "@s.y.call-2"]);
  expect(Object.fromEntries((resumed.revision?.rerun ?? []).map((one) => [one.key, one.reason]))).toEqual({
    "@s.x.call-1": "changed",
    "@s.x.call-2": "after a change",
    "call-1": "after a change",
  });
  await t.ended(resumed.run);
  expect(t.calls.slice(before).sort()).toEqual(["agent:x1, changed", "read:after", "read:x2"]);
}, 30_000);

test("a new run of the same script takes nothing: only the starts of one run share their steps", async () => {
  const t = await setup();
  await t.write(script("second"));
  const one = await t.start();
  await t.ended(one);
  const two = await t.start();
  await t.ended(two);
  expect(t.calls).toEqual([
    "agent:first", "read:one", "agent:second", "read:two", "write:once",
    "agent:first", "read:one", "agent:second", "read:two", "write:once",
  ]);
  expect(await t.reusedKeys()).toEqual([]);
}, 30_000);
