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
});
