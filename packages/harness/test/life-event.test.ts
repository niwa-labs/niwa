import { expect, test } from "bun:test";

import { ContextChannelsSchema, LifeEventSchema, TurnUsageSchema, modelName } from "@niwa-labs/harness";

test("the end of a turn may say how it ended, in the three words the harness has for it", () => {
  for (const outcome of ["completed", "failed", "unknown"]) {
    expect(LifeEventSchema.safeParse({ kind: "turn-ended", turn: 1, outcome }).success).toBe(true);
  }
  expect(LifeEventSchema.safeParse({ kind: "turn-ended", turn: 1 }).success).toBe(true);
  expect(LifeEventSchema.safeParse({ kind: "turn-ended", turn: 1, outcome: "done" }).success).toBe(false);
});

test("TurnUsageSchema validates token counts, context window, cost, model, and scope", () => {
  const full = {
    input: 1200,
    output: 350,
    cachedRead: 800,
    cachedWrite: 100,
    thought: 200,
    total: 1550,
    contextWindow: 200_000,
    costUsd: 0.0125,
    model: modelName("claude-sonnet-4-6"),
    incomplete: false,
    scope: "turn" as const,
  };
  expect(TurnUsageSchema.parse(full)).toEqual(full);
  expect(TurnUsageSchema.parse({ input: 0, output: 0 })).toEqual({ input: 0, output: 0 });
  expect(TurnUsageSchema.safeParse({ input: 10, output: 5, scope: "cumulative" }).success).toBe(true);

  expect(TurnUsageSchema.safeParse({ input: -1, output: 0 }).success).toBe(false);
  expect(TurnUsageSchema.safeParse({ input: 1.5, output: 0 }).success).toBe(false);
  expect(TurnUsageSchema.safeParse({ input: 1, output: 1, contextWindow: 0 }).success).toBe(false);
  expect(TurnUsageSchema.safeParse({ input: 1, output: 1, costUsd: -0.01 }).success).toBe(false);
  expect(TurnUsageSchema.safeParse({ input: 1, output: 1, scope: "session" }).success).toBe(false);

  expect(
    LifeEventSchema.safeParse({ kind: "turn-ended", turn: 1, outcome: "completed", usage: full }).success,
  ).toBe(true);
});

test("LifeEventSchema accepts compaction events with optional summary, trigger, and token counts", () => {
  expect(LifeEventSchema.safeParse({ kind: "compaction", at: 1000 }).success).toBe(true);
  for (const trigger of ["auto", "manual", "overflow"] as const) {
    expect(
      LifeEventSchema.safeParse({
        kind: "compaction",
        at: 1000,
        summary: "Condensed earlier work.",
        trigger,
        tokensBefore: 120_000,
        tokensAfter: 18_000,
      }).success,
    ).toBe(true);
  }
  expect(LifeEventSchema.safeParse({ kind: "compaction", at: 1000, trigger: "unknown" }).success).toBe(false);
  expect(LifeEventSchema.safeParse({ kind: "compaction", at: 1000, tokensBefore: -5 }).success).toBe(false);
});

test("ContextChannelsSchema validates turnContext, emptyStart, and optional systemAppend", () => {
  expect(ContextChannelsSchema.parse({ turnContext: true, emptyStart: true })).toEqual({
    turnContext: true,
    emptyStart: true,
  });
  expect(
    ContextChannelsSchema.parse({
      turnContext: true,
      emptyStart: false,
      systemAppend: { start: true, coldResume: true },
    }),
  ).toEqual({
    turnContext: true,
    emptyStart: false,
    systemAppend: { start: true, coldResume: true },
  });
  expect(ContextChannelsSchema.safeParse({ turnContext: true }).success).toBe(false);
});
