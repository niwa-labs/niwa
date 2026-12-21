import { describe, expect, test } from "bun:test";

import { callerOf, grant, principalOf } from "@niwa-labs/core";
import { GoalSchema } from "@niwa-labs/harness";

import {
  GoalProjectionSchema,
  GoalRequestSchema,
  SessionGoal,
  exactCallRule,
  foldGoal,
  goalEpochOf,
  goalHoldsProcess,
  goalOf,
  goalReplaces,
  holdsExactCall,
  isGoalOperator,
  nextGoalProjection,
  sessionGoalClear,
  sessionGoalCreate,
  sessionGoalGet,
  sessionGoalPatch,
  snapshotEpoch,
} from "../src/index.ts";
import type { Goal, GoalProjection } from "../src/index.ts";

function goal(overrides: Partial<Goal> = {}): Goal {
  return GoalSchema.parse({
    goalId: "g-1",
    sessionId: "s-1",
    objective: "Ship the feature",
    status: "active",
    statusReason: null,
    createdAt: 1_000,
    updatedAt: 1_000,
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

const ref = "h s-1";

function recordOf(data: unknown, at: number): { data: unknown; at: number } {
  return { data, at };
}

function goalRecord(snapshot: Goal): { data: unknown; at: number } {
  return recordOf({ session: ref, goal: snapshot, updatedAt: snapshot.updatedAt }, snapshot.updatedAt);
}

function clearRecord(goalId: string | undefined, epoch: number, at = epoch): { data: unknown; at: number } {
  return recordOf(
    { session: ref, goal: null, ...(goalId === undefined ? {} : { goalId }), updatedAt: epoch },
    at,
  );
}

describe("session goal projection", () => {
  test("a goal snapshot replaces the current goal only when it is strictly newer", () => {
    const older = goal({ updatedAt: 1_000, turnsUsed: 1 });
    const newer = goal({
      updatedAt: 2_000,
      turnsUsed: 2,
      status: "paused",
      statusReason: { status: "paused", reason: "user_requested" },
    });
    const projection = foldGoal([goalRecord(newer), goalRecord(older)]);
    expect(projection?.goal?.updatedAt).toBe(2_000);
    expect(projection?.goal?.turnsUsed).toBe(2);
    expect(projection?.goal?.status).toBe("paused");
    expect(projection?.updatedAt).toBe(2_000);
    expect(projection?.cleared).toBe(false);
  });

  test("a clear tombstones the cleared goal id so no late snapshot of it can revive it", () => {
    const active = goal({ updatedAt: 5_000 });
    const cleared = foldGoal([
      goalRecord(active),
      clearRecord("g-1", 5_000, 9_999),
      // Late snapshots of the same goal: lower, equal and even higher epochs are all stale.
      goalRecord(goal({ updatedAt: 4_900 })),
      goalRecord(goal({ updatedAt: 5_000, turnsUsed: 3 })),
      goalRecord(goal({ updatedAt: 6_000 })),
    ]);
    expect(cleared?.goal).toBeNull();
    expect(cleared?.cleared).toBe(true);
    expect(cleared?.updatedAt).toBe(5_000);
    expect(cleared?.goalId).toBe("g-1");
    expect(cleared?.retired).toContain("g-1");
    expect(goalOf(cleared)).toBeNull();
  });

  test("a different goal id revives a clear at any epoch and retires the old id", () => {
    const revived = foldGoal([
      goalRecord(goal({ updatedAt: 5_000 })),
      clearRecord("g-1", 5_000),
      goalRecord(goal({ goalId: "g-2", updatedAt: 7_000 })),
    ]);
    expect(revived?.goal?.goalId).toBe("g-2");
    expect(revived?.cleared).toBe(false);
    expect(revived?.retired).toContain("g-1");

    // Even a lower epoch revives: the goal id decides, matching the adapters' merge.
    for (const epoch of [5_000, 4_000, 1]) {
      const replayed = foldGoal([
        goalRecord(goal({ updatedAt: 5_000 })),
        clearRecord("g-1", 5_000),
        goalRecord(goal({ goalId: "g-2", updatedAt: epoch })),
      ]);
      expect(replayed?.goal?.goalId).toBe("g-2");
      expect(replayed?.goal?.updatedAt).toBe(epoch);
    }

    // A full history: both cleared ids stay retired, a late snapshot of either is stale.
    const history = foldGoal([
      goalRecord(goal({ goalId: "g-1", updatedAt: 100 })),
      clearRecord("g-1", 100),
      goalRecord(goal({ goalId: "g-2", updatedAt: 200 })),
      clearRecord("g-2", 200),
      goalRecord(goal({ goalId: "g-1", updatedAt: 999 })),
      goalRecord(goal({ goalId: "g-2", updatedAt: 999 })),
    ]);
    expect(history?.goal).toBeNull();
    expect(history?.cleared).toBe(true);
    expect(history?.goalId).toBe("g-2");
    expect(history?.updatedAt).toBe(200);
    expect(history?.retired).toEqual(expect.arrayContaining(["g-1", "g-2"]));
  });

  test("a replaced goal id is retired: a late snapshot of it never overwrites the newer goal", () => {
    const replaced = foldGoal([
      goalRecord(goal({ goalId: "g-1", updatedAt: 100 })),
      goalRecord(goal({ goalId: "g-2", updatedAt: 50 })),
      // The old goal id with a higher epoch is still stale.
      goalRecord(goal({ goalId: "g-1", updatedAt: 900 })),
      // The current goal id moves forward normally.
      goalRecord(goal({ goalId: "g-2", updatedAt: 51, turnsUsed: 4 })),
    ]);
    expect(replaced?.goal?.goalId).toBe("g-2");
    expect(replaced?.goal?.turnsUsed).toBe(4);
    expect(replaced?.retired).toContain("g-1");

    // A different goal id replaces the current goal even with an equal or lower epoch.
    const equal = foldGoal([
      goalRecord(goal({ goalId: "g-1", updatedAt: 500 })),
      goalRecord(goal({ goalId: "g-2", updatedAt: 500 })),
    ]);
    expect(equal?.goal?.goalId).toBe("g-2");
  });

  test("a clear applies only to the goal the session holds; a clear for another id is stale", () => {
    const active = goal({ updatedAt: 5_000 });
    // Clear naming another id while g-1 is held: ignored.
    const other = foldGoal([goalRecord(active), clearRecord("g-9", 5_000)]);
    expect(other?.goal?.goalId).toBe("g-1");
    expect(other?.cleared).toBe(false);

    // A bare clear ends the held goal and tombstones it.
    const bare = foldGoal([goalRecord(active), clearRecord(undefined, 5_000)]);
    expect(bare?.goal).toBeNull();
    expect(bare?.goalId).toBe("g-1");
    expect(bare?.retired).toContain("g-1");

    // A tombstone-only clear (no held goal) still retires the named id.
    const tombstone = foldGoal([clearRecord("g-7", 0)]);
    expect(tombstone?.goal).toBeNull();
    expect(tombstone?.retired).toContain("g-7");
    expect(foldGoal([goalRecord(goal({ goalId: "g-7", updatedAt: 10 })), clearRecord("g-7", 0)])?.goal).toBeNull();
    // A bare clear with nothing held is not a fact of its own.
    expect(foldGoal([clearRecord(undefined, 0)])).toBeUndefined();
  });

  test("malformed rows are skipped and the same goal id is never replaced at an equal epoch", () => {
    const first = goal({ updatedAt: 4_000, turnsUsed: 1 });
    const sameEpoch = goal({ updatedAt: 4_000, turnsUsed: 2 });
    const newer = goal({ updatedAt: 4_001, turnsUsed: 3 });
    const projection = foldGoal([
      { data: { nonsense: true }, at: 3_999 },
      goalRecord(first),
      goalRecord(sameEpoch),
      goalRecord(newer),
      { data: { session: ref, goal: "bad" }, at: 1 },
    ]);
    expect(projection?.goal?.turnsUsed).toBe(3);
    expect(projection?.goal?.goalId).toBe("g-1");
    expect(foldGoal([])).toBeUndefined();
    expect(foldGoal([{ data: { session: ref, goal: "bad" }, at: 1 }])).toBeUndefined();
  });

  test("replacement and advancement follow the adapters' merge", () => {
    expect(goalEpochOf(goal({ updatedAt: 9_000 }))).toBe(9_000);
    expect(snapshotEpoch({ goal: goal({ updatedAt: 3_000 }), updatedAt: 99 })).toBe(3_000);
    expect(snapshotEpoch({ goal: null, updatedAt: 41 })).toBe(41);

    const current: GoalProjection = { goal: goal({ updatedAt: 5_000 }), updatedAt: 5_000, cleared: false };
    const candidate = (updatedAt: number, goalId = "g-1") => ({ goal: goal({ goalId, updatedAt }), goalId, epoch: updatedAt });

    expect(goalReplaces(undefined, candidate(1))).toBe(true);
    expect(goalReplaces(undefined, { goal: null, goalId: "g-1", epoch: 0 })).toBe(true);
    expect(goalReplaces(undefined, { goal: null, epoch: 0 })).toBe(false);

    expect(goalReplaces(current, candidate(4_999))).toBe(false);
    expect(goalReplaces(current, candidate(5_000))).toBe(false);
    expect(goalReplaces(current, candidate(5_001))).toBe(true);
    expect(goalReplaces(current, candidate(1, "g-2"))).toBe(true);
    expect(goalReplaces(current, candidate(5_000, "g-2"))).toBe(true);
    expect(goalReplaces(current, { goal: null, epoch: 5_000 })).toBe(true);
    expect(goalReplaces(current, { goal: null, goalId: "g-1", epoch: 5_000 })).toBe(true);
    expect(goalReplaces(current, { goal: null, goalId: "g-2", epoch: 5_000 })).toBe(false);

    const cleared: GoalProjection = { goal: null, updatedAt: 5_000, goalId: "g-1", cleared: true, retired: ["g-1"] };
    expect(goalReplaces(cleared, candidate(5_000))).toBe(false);
    expect(goalReplaces(cleared, candidate(9_000))).toBe(false);
    expect(goalReplaces(cleared, candidate(1, "g-2"))).toBe(true);
    expect(goalReplaces(cleared, { goal: null, goalId: "g-1", epoch: 9_000 })).toBe(false);
    expect(goalReplaces(cleared, { goal: null, goalId: "g-2", epoch: 0 })).toBe(true);
    expect(goalReplaces(cleared, { goal: null, epoch: 0 })).toBe(false);

    // Advancing to a new goal id retires the old one in the next projection.
    const next = nextGoalProjection(current, { goal: goal({ goalId: "g-2", updatedAt: 50 }) });
    expect(next?.goal?.goalId).toBe("g-2");
    expect(next?.retired).toContain("g-1");
    expect(nextGoalProjection(next, { goal: goal({ goalId: "g-1", updatedAt: 9_000 }) })).toBeUndefined();
    // A repeat of the same goal at the same epoch changes nothing.
    expect(nextGoalProjection(current, { goal: goal({ updatedAt: 5_000 }) })).toBeUndefined();
  });

  test("the persisted projection schema round-trips goals, clears and tombstones", () => {
    const projection: GoalProjection = {
      goal: goal({ updatedAt: 7_000 }),
      updatedAt: 7_000,
      goalId: "g-1",
      cleared: false,
    };
    expect(GoalProjectionSchema.parse(JSON.parse(JSON.stringify(projection)))).toEqual(projection);
    const cleared: GoalProjection = { goal: null, updatedAt: 8_000, goalId: "g-1", cleared: true, retired: ["g-1"] };
    expect(GoalProjectionSchema.parse(JSON.parse(JSON.stringify(cleared)))).toEqual(cleared);
    expect(GoalProjectionSchema.safeParse({ goal: null, updatedAt: "soon", cleared: true }).success).toBe(false);
  });

  test("an active goal holds the process", () => {
    const active = foldGoal([goalRecord(goal({ updatedAt: 10 }))]);
    expect(goalHoldsProcess(active)).toBe(true);

    const waiting = foldGoal([
      goalRecord(goal({ updatedAt: 11, executionWait: { reason: "verification", sinceMs: 1_100 } })),
    ]);
    expect(goalHoldsProcess(waiting)).toBe(true);

    for (const status of ["paused", "blocked", "complete", "budget_limited", "usage_limited"] as const) {
      const other = foldGoal([goalRecord(goal({ status, updatedAt: 20 }))]);
      expect(goalHoldsProcess(other)).toBe(false);
    }
    expect(goalHoldsProcess(undefined)).toBe(false);
  });

  test("folding compares server epochs only, whatever the record times or host clock say", () => {
    // Server far ahead of the host: a clear tombstones the id; a new lower-epoch id revives.
    const ahead = goal({ goalId: "g-ahead", updatedAt: 4_000_000_000_000 });
    const clearedAhead = foldGoal([
      recordOf({ session: ref, goal: ahead, updatedAt: ahead.updatedAt }, 1_000),
      clearRecord("g-ahead", ahead.updatedAt, 1_000),
      recordOf({ session: ref, goal: ahead, updatedAt: 9_000_000_000_000 }, 9_000_000_000_000),
      goalRecord(goal({ goalId: "g-next", updatedAt: 10 })),
    ]);
    expect(clearedAhead?.goal?.goalId).toBe("g-next");
    expect(clearedAhead?.updatedAt).toBe(10);

    // Server far behind the host: same rules; host record times never enter the comparison.
    const behind = goal({ goalId: "g-behind", updatedAt: 5 });
    const clearedBehind = foldGoal([
      recordOf({ session: ref, goal: behind, updatedAt: behind.updatedAt }, 9_000_000_000_000),
      clearRecord("g-behind", behind.updatedAt, 9_000_000_000_001),
      recordOf({ session: ref, goal: behind, updatedAt: 900 }, 9_000_000_000_002),
    ]);
    expect(clearedBehind?.goal).toBeNull();
    expect(clearedBehind?.updatedAt).toBe(5);
    expect(clearedBehind?.retired).toContain("g-behind");

    const revivedBehind = foldGoal([
      recordOf({ session: ref, goal: behind, updatedAt: behind.updatedAt }, 9_000_000_000_000),
      clearRecord("g-behind", behind.updatedAt, 9_000_000_000_001),
      recordOf({ session: ref, goal: goal({ goalId: "g-2", updatedAt: 6 }), updatedAt: 6 }, 9_000_000_000_002),
    ]);
    expect(revivedBehind?.goal?.goalId).toBe("g-2");
  });

  test("only the host and the owner are goal operators", () => {
    expect(isGoalOperator({ kind: "host" })).toBe(true);
    expect(isGoalOperator({ kind: "handler", handler: "sessions/run" as never })).toBe(false);
    expect(isGoalOperator(callerOf(principalOf("owner", "owner")))).toBe(true);
    expect(isGoalOperator(callerOf(principalOf("session", "mark-1")))).toBe(false);
    expect(isGoalOperator(callerOf(principalOf("run", "run-1")))).toBe(false);
    expect(isGoalOperator(callerOf(principalOf("client", "client-1")))).toBe(false);
  });

  test("operator delegation accepts only exact call rules in both the allow list and the live grant", () => {
    expect(exactCallRule("session.goal.create")).toBe("session.goal.create");
    expect(exactCallRule("call:session.goal.create")).toBe("session.goal.create");
    expect(exactCallRule("call:session.goal.*")).toBeUndefined();
    expect(exactCallRule("session.goal.*")).toBeUndefined();
    expect(exactCallRule("session.goal.create@some-target")).toBeUndefined();
    expect(exactCallRule("session.goal.create?")).toBeUndefined();
    expect(exactCallRule({ do: "session.goal.create", ask: true })).toBeUndefined();
    expect(exactCallRule("session.goal.?et")).toBeUndefined();

    expect(holdsExactCall("unlimited", "session.goal.create")).toBe(false);
    expect(holdsExactCall(grant(["session.goal.create", "session.start@h"]), "session.goal.create")).toBe(true);
    expect(holdsExactCall(grant(["session.goal.*"]), "session.goal.create")).toBe(false);
    expect(holdsExactCall(grant(["call:session.goal.*"]), "session.goal.create")).toBe(false);
    expect(holdsExactCall(grant(["session.goal.create@h"]), "session.goal.create")).toBe(false);
    expect(holdsExactCall(grant([{ do: "session.goal.create", ask: true }]), "session.goal.create")).toBe(false);
    expect(holdsExactCall(grant(["session.goal.get"]), "session.goal.create")).toBe(false);
  });

  test("the persisted record and the goal request schemas keep the operator fields", () => {
    const parsed = SessionGoal.schema.parse({ session: ref, goal: goal(), updatedAt: 1_000 });
    expect(parsed.goal?.goalId).toBe("g-1");
    expect(SessionGoal.name).toBe("session.goal");

    const create = sessionGoalCreate.input.parse({
      session: "s-1",
      objective: "Ship it",
      tokenBudget: 100_000,
      turnBudget: 12,
      timeBudgetSeconds: 600,
      verifyCommand: "bun test",
      verifyTimeoutSeconds: 90,
      verificationMode: "evaluator",
      deferKickoff: true,
    });
    expect(create.verifyCommand).toBe("bun test");
    expect(create.deferKickoff).toBe(true);

    const patch = sessionGoalPatch.input.parse({
      session: "s-1",
      status: "active",
      tokenBudget: null,
      verifyCommand: null,
    });
    expect(patch.tokenBudget).toBeNull();
    expect(patch.verifyCommand).toBeNull();

    expect(sessionGoalGet.input.parse({ session: "s-1" })).toEqual({ session: "s-1" });
    expect(sessionGoalClear.input.parse({ session: "s-1" })).toEqual({ session: "s-1" });

    const prompt = GoalRequestSchema.parse({ objective: "Finish", turnBudget: 3 });
    expect(prompt.objective).toBe("Finish");
    expect(GoalRequestSchema.parse({}).objective).toBeUndefined();
    expect(GoalRequestSchema.parse({ tokenBudget: 500 }).tokenBudget).toBe(500);
    expect(() => sessionGoalCreate.input.parse({ session: "s-1" })).toThrow();
  });

  test("goal snapshots preserve the verification command check and its full output pointer verbatim", () => {
    const parsed = GoalSchema.parse({
      goalId: "g-1",
      sessionId: "s-1",
      objective: "Verify",
      status: "complete",
      statusReason: { status: "complete", reason: "a_future_reason" },
      createdAt: 10,
      updatedAt: 20,
      lastVerification: {
        backend: "command",
        verdict: "met",
        reason: "exit 0",
        missing: [],
        notMetStreak: 0,
        at: 20,
        commandCheck: {
          command: "bun test",
          exitCode: 0,
          timedOut: false,
          durationMs: 1200,
          passed: true,
          outputExcerpt: "… truncated preview",
          fullOutputRef: "artifact://sha256:abcdef",
          totalBytes: 9_000_000,
          readHint: "session.read full",
        },
      },
      executionWait: { reason: "something_new", sinceMs: 5 },
    });
    expect(parsed.statusReason).toEqual({ status: "complete", reason: "a_future_reason" });
    expect(parsed.executionWait?.reason).toBe("unknown");
    expect(parsed.lastVerification?.commandCheck?.fullOutputRef).toBe("artifact://sha256:abcdef");
    expect(parsed.lastVerification?.commandCheck?.outputExcerpt).toBe("… truncated preview");
    expect(parsed.lastVerification?.commandCheck?.totalBytes).toBe(9_000_000);
  });
});
