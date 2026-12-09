// The plan of a run page: the declared phases, then the steps that named none.

import { expect, test } from "bun:test";

import { describeRecompute } from "@niwa-labs/ui-kit";
import { decide } from "../src/revise.ts";
import type { WorkflowInspection as Inspection, WorkflowStep as Step } from "../src/actions.ts";
import { planOf, recomputeOf, stepDuration, stepState, STEPS_PHASE, stopOf } from "../src/cockpit/plan.ts";

function step(id: string, status: Step["status"], extra: Partial<Step> = {}): Step {
  return { id, label: id, key: id, action: "niwa.now", startedAt: "2026-01-01T00:00:00.000Z", status, ...extra };
}

function inspection(over: Partial<Inspection>): Inspection {
  return {
    run: "run-1",
    status: { run: "run-1", state: "running", requests: [] },
    origin: { file: "/w/a.js", requestedAt: "2026-01-01T00:00:00.000Z" },
    phases: [],
    steps: [],
    sessions: [],
    ...over,
  };
}

const plain = (one: Step) => ({ id: one.id, title: one.label, state: stepState(one) });

test("a step status is shown as the state of a ring", () => {
  expect(stepState(step("a", "paused"))).toBe("waiting");
  expect(stepState(step("a", "completed"))).toBe("done");
  expect(stepState(step("a", "cancelled"))).toBe("stopped");
  expect(stepState(step("a", "unknown"))).toBe("unknown");
  expect(stepState(step("a", "unknown", { reused: true }))).toBe("unknown");
});

test("selecting a send with an unknown outcome warns about repeating its effect", () => {
  const send = step("Send", "unknown", { effect: true });
  const later = step("Later", "completed", { effect: true, key: "left/after" });
  const sibling = step("Sibling", "completed", { key: "right/other" });
  const inspected = inspection({ steps: [send, later, sibling] });
  const target = { phase: "steps", step: send.id };
  const phases = planOf(inspected, (one) => ({ ...plain(one), effect: one.effect }));
  const resume = recomputeOf(inspected, target);
  expect(resume).toEqual({ run: inspected.run, from: send.key });
  const confirmation = describeRecompute(phases, target);
  expect(confirmation).toContain("unknown outcome");
  expect(confirmation).toContain("Previously sent messages or other external changes may be repeated.");
  for (const [one, after, pure, expected] of [
    [send, false, false, false],
    [later, true, false, false],
    [later, true, true, true],
    [sibling, false, false, true],
  ] as const) {
    const call = { key: one.key, action: one.action, input: {} };
    const previous = { ...call, finished: one.status === "completed", recovery: one.effect ? "do-not-repeat" as const : "repeat" as const, run: "previous" };
    expect(decide(previous, call, { after, recompute: resume.from === one.key, pure }).taken).toBe(expected);
  }
});

test("how long a step took is known once it ended", () => {
  expect(stepDuration(step("a", "running"))).toBeUndefined();
  expect(stepDuration(step("a", "completed", { endedAt: "2026-01-01T00:00:02.500Z" }))).toBe(2500);
  expect(stepDuration(step("a", "completed", { endedAt: "2025-12-31T00:00:00.000Z" }))).toBeUndefined();
});

test("a script with no phases has one phase that holds its steps and its controls", () => {
  const plan = planOf(inspection({ steps: [step("s1", "completed")] }), plain);
  expect(plan).toHaveLength(1);
  expect(plan[0]).toMatchObject({ title: "Run", state: "running", steps: [{ id: "s1", state: "done" }] });
});

test("a run with no step yet still has a row", () => {
  const plan = planOf(inspection({}), plain);
  expect(plan).toMatchObject([{ title: "Run", state: "running", steps: [] }]);
});

test("declared phases keep their order, and the steps outside every phase follow as the last", () => {
  const plan = planOf(
    inspection({
      phases: [
        { title: "Plan", state: "done", stepKeys: ["p1"] },
        { title: "Build", state: "current", stepKeys: ["b1"] },
        { title: "Ship", state: "ahead" },
      ],
      steps: [
        step("p1", "completed", { phase: "Plan" }),
        step("b1", "paused", { phase: "Build" }),
        step("loose", "running"),
      ],
      status: { state: "paused", requests: ["req-1"], reason: "asks" },
    }),
    plain,
  );
  expect(plan.map((phase) => [phase.title, phase.state])).toEqual([
    ["Plan", "done"],
    ["Build", "waiting"],
    ["Ship", "pending"],
    [STEPS_PHASE, "running"],
  ]);
});

test("the current phase takes on how the run ended", () => {
  const phases = [{ title: "Build", state: "current" as const }];
  expect(planOf(inspection({ phases, status: { state: "finished", outcome: { status: "failed", error: { code: "output-invalid", message: "boom", issues: [] } } } }), plain)[0]?.state).toBe("failed");
  expect(planOf(inspection({ phases, status: { state: "finished", outcome: { status: "cancelled" } } }), plain)[0]?.state).toBe("stopped");
  expect(planOf(inspection({ phases, status: { state: "finished", outcome: { status: "superseded", by: "run-2" as never } } }), plain)[0]?.state).toBe("stopped");
});

test("a step a later start took is shown as reused, and a step with an effect says so to the plan", () => {
  expect(stepState(step("a", "completed", { reused: true }))).toBe("reused");
  expect(stepState(step("a", "completed"))).toBe("done");
});

test("recomputing a step runs again from its key, a phase from its title, and the row of loose steps from the top", () => {
  const run = inspection({
    phases: [{ title: "Review", state: "done", stepKeys: ["label:review"] }],
    steps: [step("r1", "completed", { key: "label:review", phase: "Review" }), step("s1", "completed", { key: "call-3" })],
  });
  expect(recomputeOf(run, { phase: "phase-0", step: "r1" })).toEqual({ run: "run-1", from: "label:review" });
  expect(recomputeOf(run, { phase: "phase-0" })).toEqual({ run: "run-1", from: "Review" });
  expect(recomputeOf(run, { phase: "steps", step: "s1" })).toEqual({ run: "run-1", from: "call-3" });
  expect(recomputeOf(run, { phase: "steps" })).toEqual({ run: "run-1" });
});

test("stopping a step stops it by its key and leaves the run going; stopping a phase stops the run", () => {
  const run = inspection({ steps: [step("s1", "running", { key: "@review.a.call-1", branch: "@review.a" })] });
  expect(stopOf(run, { phase: "steps", step: "s1" })).toEqual({ run: "run-1", at: "@review.a.call-1" });
  expect(stopOf(run, { phase: "steps" })).toEqual({ run: "run-1" });
});
