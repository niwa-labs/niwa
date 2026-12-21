import { expect, test } from "bun:test";

import {
  ADMITTED,
  ControlCapabilitiesSchema,
  DEFAULT_VERIFY_TIMEOUT_SECONDS,
  GoalCapabilitiesSchema,
  GoalCreateOptionsSchema,
  GoalEventSchema,
  GoalPatchOptionsSchema,
  GoalPromptSchema,
  GoalSchema,
  GoalStatusReasonSchema,
  KindCapabilitiesSchema,
  NO_INSERT,
  NO_READING,
  SessionEventSchema,
  UNSUPPORTED,
  VERIFIED,
  excessOf,
  normalizeGoalStatusReason,
  sidesOf,
} from "../src/index.ts";

const baseGoal = {
  goalId: "goal-1",
  sessionId: "session-1",
  objective: "ship the feature",
  status: "active",
  statusReason: null,
  createdAt: 1_000,
  updatedAt: 2_000,
  tokensUsed: 12_345,
  turnsUsed: 4,
  timeUsedSeconds: 90,
  tokenBudget: 1_000_000,
  turnBudget: null,
  timeBudgetSeconds: 86_400,
  verifyCommand: "bun test",
  verifyTimeoutSeconds: 60,
  verificationMode: "evaluator",
  hasKickoffAttachments: false,
  executionWait: null,
};

test("GoalSchema reads a full flat snapshot and preserves every field", () => {
  const goal = GoalSchema.parse({
    ...baseGoal,
    status: "paused",
    statusReason: { status: "paused", reason: "restarted" },
    lastVerification: {
      backend: "command",
      verdict: "not_met",
      reason: "3 tests failed",
      missing: ["test a", "test b"],
      notMetStreak: 2,
      at: 3_000,
      commandCheck: {
        command: "bun test",
        exitCode: 1,
        timedOut: false,
        durationMs: 1_234,
        passed: false,
        outputExcerpt: "… 12 failing",
        fullOutputRef: "artifact:cmd-output-7",
        totalChars: 98_765,
      },
    },
    executionWait: { reason: "questionnaire", sinceMs: 2_500 },
  });
  expect(goal).toEqual({
    ...baseGoal,
    status: "paused",
    statusReason: { status: "paused", reason: "restarted" },
    lastVerification: expect.objectContaining({
      backend: "command",
      verdict: "not_met",
      missing: ["test a", "test b"],
      notMetStreak: 2,
      commandCheck: expect.objectContaining({
        exitCode: 1,
        passed: false,
        fullOutputRef: "artifact:cmd-output-7",
        totalChars: 98_765,
      }),
    }),
    executionWait: { reason: "questionnaire", sinceMs: 2_500 },
  });
});

test("GoalSchema defaults optional fields and keeps future status reasons gracefully", () => {
  const goal = GoalSchema.parse({
    goalId: "g",
    sessionId: "s",
    objective: "o",
    status: "budget_limited",
    statusReason: { status: "budget_limited", reason: "future_budget_reason" },
    createdAt: 1,
    updatedAt: 2,
  });
  expect(goal.statusReason).toEqual({ status: "budget_limited", reason: "future_budget_reason" });
  expect(goal.tokensUsed).toBe(0);
  expect(goal.turnsUsed).toBe(0);
  expect(goal.timeUsedSeconds).toBe(0);
  expect(goal.tokenBudget).toBeNull();
  expect(goal.verifyTimeoutSeconds).toBe(DEFAULT_VERIFY_TIMEOUT_SECONDS);
  expect(goal.verificationMode).toBeNull();
  expect(goal.hasKickoffAttachments).toBe(false);
  expect(goal.executionWait).toBeNull();
  expect(goal.lastVerification).toBeUndefined();
});

test("GoalSchema tolerates nested usage, malformed reasons and unknown execution wait values", () => {
  const nested = GoalSchema.parse({
    goalId: "g",
    sessionId: "s",
    objective: "o",
    status: "active",
    statusReason: { status: "not-a-status", reason: "x" },
    createdAt: 1,
    updatedAt: 2,
    usage: { tokensUsed: 5, turnsUsed: 2, timeUsedSeconds: 3 },
    executionWait: { reason: "future_wait_reason", sinceMs: 9 },
  });
  expect(nested.tokensUsed).toBe(5);
  expect(nested.turnsUsed).toBe(2);
  expect(nested.timeUsedSeconds).toBe(3);
  expect(nested.statusReason).toBeNull();
  expect(nested.executionWait).toEqual({ reason: "unknown", sinceMs: 9 });
  const badWait = GoalSchema.parse({
    goalId: "g",
    sessionId: "s",
    objective: "o",
    status: "active",
    createdAt: 1,
    updatedAt: 2,
    executionWait: { reason: "questionnaire", sinceMs: "soon" },
  });
  expect(badWait.executionWait).toBeNull();
});

test("GoalStatusReasonSchema accepts object and status:reason text forms", () => {
  expect(normalizeGoalStatusReason({ status: "complete", reason: "verifier_met" })).toEqual({
    status: "complete",
    reason: "verifier_met",
  });
  expect(normalizeGoalStatusReason("paused:user_requested")).toEqual({
    status: "paused",
    reason: "user_requested",
  });
  expect(GoalStatusReasonSchema.parse({ kind: "blocked", reason: "safety_policy" })).toEqual({
    status: "blocked",
    reason: "safety_policy",
  });
  expect(GoalStatusReasonSchema.parse("not a reason")).toBeNull();
  expect(GoalStatusReasonSchema.parse(null)).toBeNull();
});

test("GoalCapabilitiesSchema parses the advertised capability shape with conservative defaults", () => {
  expect(
    GoalCapabilitiesSchema.parse({
      version: 1,
      perGoalLimits: ["tokenBudget", "turnBudget", "timeBudgetSeconds"],
      verifyCommand: true,
      verificationModes: ["none", "evaluator", "subagent"],
      promptMetaKeys: ["minimax-code/goal", "ncode/goal"],
      deferKickoff: true,
      pauseOnRestart: true,
      cancelPausesGoal: true,
    }),
  ).toMatchObject({ version: 1, verifyCommand: true, deferKickoff: true });
  expect(GoalCapabilitiesSchema.parse({ version: 1 })).toEqual({
    version: 1,
    perGoalLimits: [],
    verifyCommand: false,
    verificationModes: [],
    promptMetaKeys: [],
    deferKickoff: false,
    pauseOnRestart: false,
    cancelPausesGoal: false,
  });
  expect(GoalCapabilitiesSchema.safeParse({}).success).toBe(false);
  expect(GoalCapabilitiesSchema.safeParse({ version: 0 }).success).toBe(false);
  expect(GoalCapabilitiesSchema.safeParse({ version: "1" }).success).toBe(false);
  expect(GoalCapabilitiesSchema.safeParse({ version: 2 }).success).toBe(true);
});

test("the goal sign of life carries a snapshot or a clear, and is a known SessionEvent", () => {
  const snapshot = GoalEventSchema.parse({ kind: "goal", at: 10, goal: baseGoal });
  expect(SessionEventSchema.parse(snapshot)).toEqual(snapshot);
  const clear = SessionEventSchema.parse({ kind: "goal", at: 11, goal: null, goalId: "goal-1" });
  expect(clear).toEqual({ kind: "goal", at: 11, goal: null, goalId: "goal-1" });
});

test("goal option schemas reject invalid budgets, verify settings and modes while null clears", () => {
  expect(GoalCreateOptionsSchema.safeParse({ objective: "" }).success).toBe(false);
  for (const field of ["tokenBudget", "turnBudget", "timeBudgetSeconds"] as const) {
    expect(GoalCreateOptionsSchema.safeParse({ objective: "o", [field]: 0 }).success).toBe(false);
    expect(GoalCreateOptionsSchema.safeParse({ objective: "o", [field]: -1 }).success).toBe(false);
    expect(GoalCreateOptionsSchema.safeParse({ objective: "o", [field]: 1.5 }).success).toBe(false);
  }
  expect(GoalCreateOptionsSchema.safeParse({ objective: "o", verifyCommand: "" }).success).toBe(false);
  expect(GoalCreateOptionsSchema.safeParse({ objective: "o", verifyTimeoutSeconds: 0 }).success).toBe(false);
  expect(GoalCreateOptionsSchema.safeParse({ objective: "o", verifyTimeoutSeconds: 1.5 }).success).toBe(false);
  expect(GoalCreateOptionsSchema.safeParse({ objective: "o", verificationMode: "bad" }).success).toBe(false);
  expect(
    GoalCreateOptionsSchema.parse({
      objective: "o",
      tokenBudget: null,
      turnBudget: null,
      timeBudgetSeconds: null,
      verifyCommand: null,
      verifyTimeoutSeconds: null,
      verificationMode: null,
    }),
  ).toMatchObject({
    objective: "o",
    tokenBudget: null,
    turnBudget: null,
    timeBudgetSeconds: null,
    verifyCommand: null,
    verifyTimeoutSeconds: null,
    verificationMode: null,
  });

  expect(GoalPatchOptionsSchema.safeParse({ status: "bogus" }).success).toBe(false);
  expect(GoalPatchOptionsSchema.safeParse({ objective: "" }).success).toBe(false);
  expect(GoalPatchOptionsSchema.safeParse({ tokenBudget: 0 }).success).toBe(false);
  expect(GoalPatchOptionsSchema.safeParse({ verifyCommand: "" }).success).toBe(false);
  expect(GoalPatchOptionsSchema.safeParse({ verifyTimeoutSeconds: 0 }).success).toBe(false);
  expect(GoalPatchOptionsSchema.safeParse({ verificationMode: "bad" }).success).toBe(false);
  expect(
    GoalPatchOptionsSchema.parse({
      status: "active",
      tokenBudget: null,
      verifyCommand: null,
      verifyTimeoutSeconds: null,
      verificationMode: null,
    }),
  ).toMatchObject({
    status: "active",
    tokenBudget: null,
    verifyCommand: null,
    verifyTimeoutSeconds: null,
    verificationMode: null,
  });

  expect(GoalPromptSchema.safeParse({ objective: "" }).success).toBe(false);
  expect(GoalPromptSchema.safeParse({ tokenBudget: 0 }).success).toBe(false);
  expect(GoalPromptSchema.safeParse({ verifyCommand: "" }).success).toBe(false);
  expect(GoalPromptSchema.safeParse({ verifyTimeoutSeconds: 0 }).success).toBe(false);
  expect(GoalPromptSchema.safeParse({ verificationMode: "bad" }).success).toBe(false);
  expect(GoalPromptSchema.parse({ objective: "o", tokenBudget: null, verificationMode: null })).toMatchObject({
    objective: "o",
    tokenBudget: null,
    verificationMode: null,
  });
  expect(GoalPromptSchema.parse({})).toEqual({});
});

test("sidesOf and excessOf carry control.goal", () => {
  const declared = KindCapabilitiesSchema.parse({
    reading: NO_READING,
    insert: NO_INSERT,
    control: {
      start: VERIFIED,
      resume: VERIFIED,
      send: VERIFIED,
      interrupt: VERIFIED,
      ask: VERIFIED,
      structuredOutput: UNSUPPORTED,
      launch: { model: VERIFIED, effort: [], modes: ["auto"] },
      tools: { niwaOnly: UNSUPPORTED, allow: UNSUPPORTED },
      goal: ADMITTED,
    },
  });
  const sides = sidesOf(declared);
  expect(sides.control?.goal).toBe(true);
  expect(ControlCapabilitiesSchema.parse(sides.control).goal).toBe(true);

  const plain = KindCapabilitiesSchema.parse({
    reading: NO_READING,
    insert: NO_INSERT,
    control: {
      start: VERIFIED,
      resume: VERIFIED,
      send: VERIFIED,
      interrupt: VERIFIED,
      ask: VERIFIED,
      structuredOutput: UNSUPPORTED,
      launch: { model: UNSUPPORTED, effort: [], modes: ["auto"] },
      tools: { niwaOnly: UNSUPPORTED, allow: UNSUPPORTED },
    },
  });
  expect(sidesOf(plain).control?.goal).toBeUndefined();
  expect(
    excessOf(
      { control: { ...sidesOf(plain).control!, goal: true } },
      plain,
      { reading: false, control: true, insert: false },
    ),
  ).toEqual(["control.goal"]);
  expect(
    excessOf(
      { control: { ...sidesOf(declared).control!, goal: false } },
      declared,
      { reading: false, control: true, insert: false },
    ),
  ).toEqual([]);
});
