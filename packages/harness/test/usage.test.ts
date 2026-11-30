import { describe, expect, test } from "bun:test";

import { UsageAccumulator, UsageTotalsSchema } from "../src/index.ts";

describe("UsageAccumulator", () => {
  test("sums per-turn usage and computes total fallback when omitted", () => {
    const acc = new UsageAccumulator();
    expect(acc.snapshot()).toBeUndefined();

    const first = acc.add("h s1", {
      input: 1000,
      output: 250,
      cachedRead: 400,
      cachedWrite: 50,
      thought: 100,
      costUsd: 0.01,
    });
    expect(first).toEqual({
      turns: 1,
      input: 1000,
      output: 250,
      cachedRead: 400,
      cachedWrite: 50,
      thought: 100,
      total: 1800,
      costUsd: 0.01,
    });

    acc.add("h s1", {
      input: 500,
      output: 150,
      total: 650,
      costUsd: 0.02,
      scope: "turn",
    });

    expect(UsageTotalsSchema.parse(acc.snapshot())).toEqual({
      turns: 2,
      input: 1500,
      output: 400,
      cachedRead: 400,
      cachedWrite: 50,
      thought: 100,
      total: 2450,
      costUsd: 0.03,
    });
  });

  test("tracks cumulative session usage without double counting", () => {
    const acc = new UsageAccumulator();
    acc.add("h s1", { input: 100, output: 40, cachedRead: 20, costUsd: 0.01, scope: "cumulative" });
    acc.add("h s1", { input: 260, output: 90, cachedRead: 80, costUsd: 0.025, scope: "cumulative" });
    acc.add("h s2", { input: 50, output: 10, costUsd: 0.005, scope: "cumulative" });

    expect(acc.snapshot()).toEqual({
      turns: 3,
      input: 310,
      output: 100,
      cachedRead: 80,
      cachedWrite: 0,
      thought: 0,
      total: 490,
      costUsd: 0.03,
    });
  });

  test("treats cumulative counter drops (cold resume / compaction) as resets instead of clamping to zero", () => {
    const acc = new UsageAccumulator();
    acc.add("h s1", { input: 500, output: 100, cachedRead: 200, costUsd: 0.05, scope: "cumulative" });
    // Cold resume resets all counters to 0 in the new process.
    const afterResume = acc.add("h s1", { input: 120, output: 30, cachedRead: 50, costUsd: 0.01, scope: "cumulative" });
    expect(afterResume).toEqual({
      turns: 1,
      input: 120,
      output: 30,
      cachedRead: 50,
      cachedWrite: 0,
      thought: 0,
      total: 200,
      costUsd: 0.01,
    });
    // Compaction drops input/total while cumulative cost keeps rising monotonically.
    const afterCompact = acc.add("h s1", { input: 40, output: 60, cachedRead: 10, costUsd: 0.025, scope: "cumulative" });
    expect(afterCompact).toEqual({
      turns: 1,
      input: 40,
      output: 30,
      cachedRead: 10,
      cachedWrite: 0,
      thought: 0,
      total: 80,
      costUsd: 0.015,
    });

    expect(acc.snapshot()).toEqual({
      turns: 3,
      input: 660,
      output: 160,
      cachedRead: 260,
      cachedWrite: 0,
      thought: 0,
      total: 1080,
      costUsd: 0.075,
    });
  });

  test("prevents double-counting across mixed per-turn and cumulative turns in the same session", () => {
    const acc = new UsageAccumulator();
    // Turn 1 reports per-turn delta.
    acc.add("h s1", { input: 100, output: 40, costUsd: 0.01, scope: "turn" });
    // Turn 2 reports cumulative session totals (already including turn 1).
    const second = acc.add("h s1", { input: 250, output: 90, costUsd: 0.025, scope: "cumulative" });
    expect(second).toEqual({
      turns: 1,
      input: 150,
      output: 50,
      cachedRead: 0,
      cachedWrite: 0,
      thought: 0,
      total: 200,
      costUsd: 0.015,
    });
    // Turn 3 reports another per-turn delta.
    acc.add("h s1", { input: 50, output: 20, costUsd: 0.005, scope: "turn" });
    // Turn 4 reports cumulative totals (including turns 1-3).
    const fourth = acc.add("h s1", { input: 400, output: 150, costUsd: 0.04, scope: "cumulative" });
    expect(fourth).toEqual({
      turns: 1,
      input: 100,
      output: 40,
      cachedRead: 0,
      cachedWrite: 0,
      thought: 0,
      total: 140,
      costUsd: 0.01,
    });

    expect(acc.snapshot()).toEqual({
      turns: 4,
      input: 400,
      output: 150,
      cachedRead: 0,
      cachedWrite: 0,
      thought: 0,
      total: 550,
      costUsd: 0.04,
    });
  });

  test("preserves cumulative cost baseline when an intermediate cumulative turn omits costUsd", () => {
    const acc = new UsageAccumulator();
    acc.add("h s1", { input: 100, output: 50, costUsd: 0.01, scope: "cumulative" });
    acc.add("h s1", { input: 200, output: 80, scope: "cumulative" });
    const third = acc.add("h s1", { input: 300, output: 110, costUsd: 0.03, scope: "cumulative" });
    expect(third.costUsd).toBe(0.02);
    expect(acc.snapshot()?.costUsd).toBe(0.03);
  });
});
