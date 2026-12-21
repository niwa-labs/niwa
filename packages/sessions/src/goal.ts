/**
 * Session goals: the persisted projection over `session.goal` records, its monotonic merge, and who
 * may read or change a goal.
 *
 * The harness owns the goal: niwa keeps a projection of the latest snapshot it reported, so a host
 * that restarts, a cold process, or a caller that reads `session.goal.get` sees the goal without a
 * live process. The merge matches the adapters' own: a goal id is retired as soon as its goal is
 * cleared or replaced, and a retired id can never come back, whatever its epoch; a different goal
 * id replaces the current goal or revives a cleared one; and a snapshot of the current goal replaces
 * it only when its server `updatedAt` is strictly newer. A clear is stamped with the `updatedAt` of
 * the goal it clears, never with a host clock, and a clear for another goal id is stale and dropped.
 */

import { rule } from "@niwa-labs/core";
import type { Caller, Grant } from "@niwa-labs/core";
import { z } from "zod";

import { GoalSchema } from "./contracts.ts";
import type { Goal, GoalStatus } from "./contracts.ts";
import { SessionGoal } from "./records.ts";

/** The folded goal of one session: the latest snapshot, or a clear, with its epoch and tombstones. */
export interface GoalProjection {
  /** The goal, or null when the last snapshot was a clear. */
  readonly goal: Goal | null;
  /** The epoch of the snapshot: the server `updatedAt` of the goal, or of the goal a clear cleared. */
  readonly updatedAt: number;
  /** The id of the goal the snapshot belongs to, when known (the cleared goal's id for a clear). */
  readonly goalId?: string;
  /** Whether the latest snapshot was a clear rather than a goal. */
  readonly cleared: boolean;
  /** Goal ids that were cleared or replaced: a late snapshot of any of them is stale and dropped. */
  readonly retired?: readonly string[];
}

/** The persisted projection as kept in the sessions table. */
export const GoalProjectionSchema: z.ZodType<GoalProjection> = z.object({
  goal: GoalSchema.nullable(),
  updatedAt: z.number().finite(),
  goalId: z.string().optional(),
  cleared: z.boolean(),
  retired: z.array(z.string()).optional(),
});

/**
 * One snapshot to persist: a goal carries its own `updatedAt`, while a clear is stamped with the
 * server `updatedAt` of the goal it clears (never a host clock). A tombstone-only clear, naming a
 * goal id when no goal was known, carries an epoch of 0.
 */
export type GoalSnapshot =
  | { readonly goal: Goal; readonly goalId?: string; readonly updatedAt?: number }
  | { readonly goal: null; readonly goalId?: string; readonly updatedAt: number };

/** A candidate snapshot being compared against the projection. */
export interface GoalCandidate {
  readonly goal: Goal | null;
  readonly goalId?: string;
  readonly epoch: number;
}

/** A record-shaped row to fold: the journal gives `data`, and `at` when the record has a time. */
export interface GoalRecordRow {
  readonly data: unknown;
  readonly at?: number;
}

/** The epoch of a goal on the server's clock. */
export function goalEpochOf(goal: Goal | null | undefined): number {
  if (goal !== null && goal !== undefined && Number.isFinite(goal.updatedAt)) return goal.updatedAt;
  return 0;
}

/** The epoch a snapshot is persisted with: a goal's own `updatedAt`, or a clear's cleared-goal epoch. */
export function snapshotEpoch(snapshot: GoalSnapshot): number {
  if (snapshot.goal !== null) return goalEpochOf(snapshot.goal);
  return Number.isFinite(snapshot.updatedAt) ? snapshot.updatedAt : 0;
}

/**
 * Does an incoming snapshot replace the current projection?
 *
 * Mirrors the adapters' merge: a retired goal id never replaces anything; a different goal id
 * replaces the current goal or revives a cleared one at any epoch; the same goal id replaces only
 * with a strictly newer server `updatedAt`; and a clear applies only to the goal the session holds
 * (a clear naming another id is stale), tombstoning the cleared id. A clear with only a goal id and
 * no held goal still tombstones that id.
 */
export function goalReplaces(current: GoalProjection | undefined, incoming: GoalCandidate): boolean {
  const retired = current?.retired ?? [];
  if (incoming.goal !== null) {
    if (retired.includes(incoming.goal.goalId)) return false;
    const held = current?.goal ?? null;
    if (held !== null) {
      if (incoming.goal.goalId === held.goalId) return incoming.epoch > held.updatedAt;
      return true;
    }
    if (current?.cleared === true && incoming.goalId !== undefined && retired.includes(incoming.goalId)) return false;
    return true;
  }
  const held = current?.goal ?? null;
  if (held !== null) {
    if (incoming.goalId !== undefined && incoming.goalId !== held.goalId) return false;
    return true;
  }
  if (incoming.goalId === undefined) return false;
  return !retired.includes(incoming.goalId);
}

/**
 * Apply one snapshot to a projection, giving the next projection, or undefined when the snapshot is
 * stale or a repeat of what is already known. The tombstones of cleared and replaced goal ids are
 * carried forward.
 */
export function nextGoalProjection(current: GoalProjection | undefined, snapshot: GoalSnapshot): GoalProjection | undefined {
  const goal = snapshot.goal;
  const goalId = goal !== null ? goal.goalId : snapshot.goalId;
  const epoch = goal !== null ? goalEpochOf(goal) : snapshot.updatedAt;
  if (goal !== null) {
    if (!Number.isFinite(epoch)) return undefined;
  } else if (!Number.isFinite(epoch) || epoch < 0) {
    return undefined;
  }
  if (!goalReplaces(current, { goal, ...(goalId === undefined ? {} : { goalId }), epoch })) return undefined;
  const retired = new Set(current?.retired ?? []);
  if (goal !== null) {
    const held = current?.goal ?? null;
    if (held !== null && held.goalId !== goal.goalId) retired.add(held.goalId);
    return {
      goal,
      updatedAt: goal.updatedAt,
      goalId: goal.goalId,
      cleared: false,
      ...(retired.size === 0 ? {} : { retired: [...retired] }),
    };
  }
  const held = current?.goal ?? null;
  const clearedId = goalId ?? held?.goalId ?? current?.goalId;
  if (clearedId !== undefined) retired.add(clearedId);
  const clearEpoch = epoch > 0 ? epoch : (held?.updatedAt ?? current?.updatedAt ?? 0);
  return {
    goal: null,
    updatedAt: clearEpoch,
    ...(clearedId === undefined ? {} : { goalId: clearedId }),
    cleared: true,
    ...(retired.size === 0 ? {} : { retired: [...retired] }),
  };
}

/**
 * Fold the `session.goal` records of one session, oldest first, into its projection.
 *
 * Returns `undefined` for a session that never had a goal snapshot. Records that do not parse are
 * skipped: a corrupt row never hides a valid projection.
 */
export function foldGoal(records: Iterable<GoalRecordRow>): GoalProjection | undefined {
  let current: GoalProjection | undefined;
  for (const row of records) {
    const parsed = SessionGoal.schema.safeParse(row.data);
    if (!parsed.success) continue;
    const data = parsed.data;
    const snapshot: GoalSnapshot =
      data.goal === null
        ? { goal: null, ...(data.goalId === undefined ? {} : { goalId: data.goalId }), updatedAt: data.updatedAt }
        : { goal: data.goal };
    const next = nextGoalProjection(current, snapshot);
    if (next !== undefined) current = next;
  }
  return current;
}

/** The goal of a projection, or null when it was cleared or never existed. */
export function goalOf(projection: GoalProjection | undefined): Goal | null {
  return projection?.goal ?? null;
}

/** Statuses in which the harness is still working the goal, holding the session's process. */
export function goalStatusHolds(status: GoalStatus | undefined): boolean {
  return status === "active";
}

/**
 * Does this projection hold the session's process warm?
 *
 * An active goal is work the session is still doing even while no turn runs: the goal's own
 * deferred kickoff or a resumed goal must not be idle-evicted, and neither must a goal whose
 * execution is waiting on a questionnaire, permission or verification.
 */
export function goalHoldsProcess(projection: GoalProjection | undefined): boolean {
  return projection !== undefined && projection.goal !== null && goalStatusHolds(projection.goal.status);
}

/**
 * Is this caller an operator, the only caller that may read or change a goal?
 *
 * The host itself and the owner are operators. Nothing else is: not a workflow run, not a managed
 * session (even one holding a grant over its own niwa actions), not a profile-limited token, and
 * not a handler caller — a forwarded handler call is never a way for a managed caller to reach the
 * operator's goal rights. A goal and its verification settings stay the operator's own.
 */
export function isGoalOperator(caller: Caller): boolean {
  if (caller.kind === "host") return true;
  return caller.kind === "client" && caller.principal?.kind === "owner";
}

/**
 * The exact action name a rule text names, or undefined when it is not one exact call rule.
 *
 * A wildcard name, an ask rule, or a rule with a target is not an explicit permission for one
 * goal action: only an exact `session.goal.<verb>` rule counts as operator delegation.
 */
export function exactCallRule(spec: string): string | undefined {
  const parsed = rule(spec);
  if (parsed.verb !== "call" || parsed.ask === true || parsed.target !== undefined) return undefined;
  const name = String(parsed.name);
  if (name.includes("*") || name.includes("?")) return undefined;
  return name;
}

/**
 * Does a caller's live effective grant hold the exact rule for an action?
 *
 * An unlimited grant is never a delegated authority: only an explicit, limited rule counts, and a
 * wildcard, a rule with a target, or an ask rule does not.
 */
export function holdsExactCall(rights: Grant | "unlimited", actionName: string): boolean {
  if (rights === "unlimited") return false;
  return rights.rules.some(
    (entry) => entry.verb === "call" && entry.ask !== true && entry.target === undefined && String(entry.name) === actionName,
  );
}
