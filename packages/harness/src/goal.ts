/**
 * Session Goals: an optional capability of a control side.
 *
 * A goal is an objective a session keeps working towards across turns, with optional per-goal
 * budgets, operator-only verification, and a live snapshot carried as a `goal` sign of life.
 * The wire protocol of a harness decides how it is served; this module is the vocabulary every
 * kind and every caller shares.
 *
 * The schema is deliberately tolerant of what a newer harness may send: unknown fields are
 * dropped, unknown future status reasons are preserved as text, and an unrecognized
 * `executionWait.reason` reads as `unknown`. A goal snapshot that cannot be read at all never
 * crashes a stream.
 */

import { z } from "zod";

import type { SessionId } from "./events.ts";

/** The lifecycle state of a goal. */
export const GOAL_STATUSES = [
  "active",
  "paused",
  "blocked",
  "complete",
  "budget_limited",
  "usage_limited",
] as const;
export const GoalStatusSchema = z.enum(GOAL_STATUSES);
export type GoalStatus = z.output<typeof GoalStatusSchema>;

/** Known status reasons, grouped by the status they explain. Future reasons are kept as text. */
export const GOAL_STATUS_REASONS = {
  active: [],
  complete: ["worker_proposal", "verifier_met", "user_requested"],
  paused: [
    "user_requested",
    "restarted",
    "retracted",
    "message_undelivered",
    "infra_retryable",
    "accounting_unavailable",
    "questionnaire_failed",
    "verifier_unavailable",
    "route_unavailable",
    "verifier_timeout",
    "verifier_protocol",
    "verifier_runtime",
    "verifier_budget",
    "verifier_capability",
    "verifier_aborted",
    "no_progress",
    "no_progress_after_completion_claim",
  ],
  blocked: ["worker_reported", "safety_policy", "verifier_impossible"],
  budget_limited: ["token", "main_turn", "active_time"],
  usage_limited: ["provider_quota", "rate_limit"],
} as const satisfies Record<GoalStatus, readonly string[]>;

export type KnownGoalStatusReason<S extends GoalStatus> =
  (typeof GOAL_STATUS_REASONS)[S][number] & string;

/** The reason a goal has its status: its status plus a known reason or a future one as text. */
export type GoalStatusReason = {
  [S in GoalStatus]: {
    readonly status: S;
    readonly reason: KnownGoalStatusReason<S> | (string & {});
  };
}[GoalStatus];

/** The `executionWait.reason` sayable today; any future value reads as `"unknown"`. */
export const GOAL_EXECUTION_WAIT_REASONS = [
  "questionnaire",
  "permission",
  "plan",
  "required_background",
  "automation_owner_conflict",
  "dependency_unavailable",
  "verification",
  "unknown",
] as const;
export const GoalExecutionWaitReasonSchema = z.enum(GOAL_EXECUTION_WAIT_REASONS);
export type GoalExecutionWaitReason = z.output<typeof GoalExecutionWaitReasonSchema>;

/** The verifier sessions a goal capability may advertise. */
export const GOAL_LIMITS = ["tokenBudget", "turnBudget", "timeBudgetSeconds"] as const;
export const GoalLimitSchema = z.enum(GOAL_LIMITS);
export type GoalLimit = z.output<typeof GoalLimitSchema>;

export const GOAL_VERIFICATION_BACKENDS = ["command", "evaluator", "subagent"] as const;
export const GoalVerificationBackendSchema = z.enum(GOAL_VERIFICATION_BACKENDS);
export type GoalVerificationBackend = z.output<typeof GoalVerificationBackendSchema>;

export const GOAL_VERIFICATION_VERDICTS = ["met", "not_met", "impossible", "inconclusive"] as const;
export const GoalVerificationVerdictSchema = z.enum(GOAL_VERIFICATION_VERDICTS);
export type GoalVerificationVerdict = z.output<typeof GoalVerificationVerdictSchema>;

export const GOAL_VERIFICATION_MODES = ["none", "evaluator", "subagent"] as const;
export const GoalVerificationModeSchema = z.enum(GOAL_VERIFICATION_MODES);
export type GoalVerificationMode = z.output<typeof GoalVerificationModeSchema>;

/** The default timeout of a command verifier when none is set, in seconds. */
export const DEFAULT_VERIFY_TIMEOUT_SECONDS = 120;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Normalize a wire status reason (object or `status:reason` text) without failing on future values. */
export function normalizeGoalStatusReason(raw: unknown): GoalStatusReason | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return null;
    const at = trimmed.indexOf(":");
    if (at === -1) return null;
    const status = trimmed.slice(0, at);
    const reason = trimmed.slice(at + 1).trim();
    if (reason === "") return null;
    const parsed = GoalStatusSchema.safeParse(status);
    return parsed.success ? { status: parsed.data, reason } : null;
  }
  if (!isRecord(raw)) return null;
  const statusRaw = raw["status"] ?? raw["kind"] ?? raw["type"] ?? raw["category"];
  const reasonRaw = raw["reason"] ?? raw["detail"] ?? raw["code"];
  if (typeof statusRaw !== "string" || typeof reasonRaw !== "string") return null;
  const status = GoalStatusSchema.safeParse(statusRaw);
  const reason = reasonRaw.trim();
  if (!status.success || reason === "") return null;
  return { status: status.data, reason };
}

/** Parse a status reason of any supported wire form, or read a malformed one as none. */
export const GoalStatusReasonSchema = z
  .unknown()
  .transform((raw): GoalStatusReason | null => normalizeGoalStatusReason(raw));

function normalizeExecutionWaitReason(raw: unknown): GoalExecutionWaitReason {
  if (typeof raw === "string" && (GOAL_EXECUTION_WAIT_REASONS as readonly string[]).includes(raw)) {
    return raw as GoalExecutionWaitReason;
  }
  if (isRecord(raw)) {
    const nested = raw["reason"] ?? raw["kind"] ?? raw["type"];
    if (typeof nested === "string" && (GOAL_EXECUTION_WAIT_REASONS as readonly string[]).includes(nested)) {
      return nested as GoalExecutionWaitReason;
    }
  }
  return "unknown";
}

const GoalExecutionWaitReasonValue = z
  .unknown()
  .transform((raw): GoalExecutionWaitReason => normalizeExecutionWaitReason(raw));

/** Why the goal is not executing right now, and since when (Unix ms). */
export const GoalExecutionWaitSchema = z.object({
  reason: GoalExecutionWaitReasonValue,
  sinceMs: z.number().int().nonnegative(),
});
export type GoalExecutionWait = z.output<typeof GoalExecutionWaitSchema>;

/** The output check of a command verifier. A truncated preview keeps its full-output reference. */
export const GoalCommandCheckSchema = z.object({
  command: z.string(),
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  durationMs: z.number().nonnegative(),
  passed: z.boolean(),
  /** A preview of the output when the harness sends one; never the whole output by contract. */
  outputExcerpt: z.string().optional(),
  /** The exact reference the harness gave for the complete output; preserved verbatim. */
  fullOutputRef: z.string().min(1).optional(),
  /** Full size of the command output when the harness reports it beside a preview. */
  totalBytes: z.number().int().nonnegative().optional(),
  totalChars: z.number().int().nonnegative().optional(),
  /** Explicit retrieval pointer the harness supplied beside a truncated preview. */
  readHint: z.string().min(1).optional(),
  readFull: z.string().min(1).optional(),
});
export type GoalCommandCheck = z.output<typeof GoalCommandCheckSchema>;

/** The latest verification a goal received, whether from a command, an evaluator or a subagent. */
export const GoalLastVerificationSchema = z.object({
  backend: GoalVerificationBackendSchema,
  verdict: GoalVerificationVerdictSchema,
  reason: z.string().default(""),
  missing: z.array(z.string()).default([]),
  notMetStreak: z.number().int().nonnegative().default(0),
  at: z.number().int().nonnegative().default(0),
  commandCheck: GoalCommandCheckSchema.optional(),
});
export type GoalLastVerification = z.output<typeof GoalLastVerificationSchema>;
export const GoalVerificationSchema = GoalLastVerificationSchema;
export type GoalVerification = GoalLastVerification;

const PositiveBudgetSchema = z.number().int().positive().nullable();

/** A goal snapshot, as the control side reads it and the signs of life carry it. */
const GoalObjectSchema = z.object({
  goalId: z.string().min(1),
  sessionId: z.string().min(1),
  objective: z.string(),
  status: GoalStatusSchema,
  statusReason: GoalStatusReasonSchema.optional().transform((value) => value ?? null),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  tokensUsed: z.number().int().nonnegative().default(0),
  turnsUsed: z.number().int().nonnegative().default(0),
  timeUsedSeconds: z.number().nonnegative().default(0),
  tokenBudget: PositiveBudgetSchema.default(null),
  turnBudget: PositiveBudgetSchema.default(null),
  timeBudgetSeconds: PositiveBudgetSchema.default(null),
  verifyCommand: z.string().min(1).nullable().default(null),
  verifyTimeoutSeconds: z.number().int().positive().nullable().default(DEFAULT_VERIFY_TIMEOUT_SECONDS),
  verificationMode: GoalVerificationModeSchema.nullable().default(null),
  lastVerification: GoalLastVerificationSchema.optional(),
  hasKickoffAttachments: z.boolean().default(false),
  executionWait: GoalExecutionWaitSchema.nullable().catch(null).default(null),
});
/** Flatten an older/nested `usage` block when a server sends one, keeping top-level fields authoritative. */
function flattenGoalUsage(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const usage = raw["usage"];
  if (!isRecord(usage)) return raw;
  const { usage: _usage, ...rest } = raw;
  return {
    ...rest,
    tokensUsed: rest["tokensUsed"] ?? usage["tokensUsed"],
    turnsUsed: rest["turnsUsed"] ?? usage["turnsUsed"],
    timeUsedSeconds: rest["timeUsedSeconds"] ?? usage["timeUsedSeconds"],
  };
}

export const GoalSchema = z.preprocess(flattenGoalUsage, GoalObjectSchema);
export type Goal = z.output<typeof GoalSchema>;

/** What a harness advertises about the goals it can serve, under its own capabilities key. */
export const GoalCapabilitiesSchema = z.object({
  version: z.number().int().positive(),
  perGoalLimits: z.array(GoalLimitSchema).default([]),
  verifyCommand: z.boolean().default(false),
  verificationModes: z.array(GoalVerificationModeSchema).default([]),
  promptMetaKeys: z.array(z.string().min(1)).default([]),
  deferKickoff: z.boolean().default(false),
  pauseOnRestart: z.boolean().default(false),
  cancelPausesGoal: z.boolean().default(false),
});
export type GoalCapabilities = z.output<typeof GoalCapabilitiesSchema>;

/** Fields a caller may set when creating a goal, or attaching one to a prompt. */
export const GoalCreateOptionsSchema = z.object({
  objective: z.string().min(1),
  tokenBudget: PositiveBudgetSchema.optional(),
  turnBudget: PositiveBudgetSchema.optional(),
  timeBudgetSeconds: PositiveBudgetSchema.optional(),
  verifyCommand: z.string().min(1).nullable().optional(),
  verifyTimeoutSeconds: z.number().int().positive().nullable().optional(),
  verificationMode: GoalVerificationModeSchema.nullable().optional(),
  deferKickoff: z.boolean().optional(),
});
export type GoalCreateOptions = z.output<typeof GoalCreateOptionsSchema>;

/** Fields a caller may change on a goal; null clears an optional setting or budget. */
export const GoalPatchOptionsSchema = z.object({
  status: GoalStatusSchema.optional(),
  objective: z.string().min(1).optional(),
  tokenBudget: PositiveBudgetSchema.optional(),
  turnBudget: PositiveBudgetSchema.optional(),
  timeBudgetSeconds: PositiveBudgetSchema.optional(),
  verifyCommand: z.string().min(1).nullable().optional(),
  verifyTimeoutSeconds: z.number().int().positive().nullable().optional(),
  verificationMode: GoalVerificationModeSchema.nullable().optional(),
});
export type GoalPatchOptions = z.output<typeof GoalPatchOptionsSchema>;

/** The goal carried by a one-shot prompt (`_meta["minimax-code/goal"]` / alias). */
export const GoalPromptSchema = z.object({
  objective: z.string().min(1).optional(),
  tokenBudget: PositiveBudgetSchema.optional(),
  turnBudget: PositiveBudgetSchema.optional(),
  timeBudgetSeconds: PositiveBudgetSchema.optional(),
  verifyCommand: z.string().min(1).nullable().optional(),
  verifyTimeoutSeconds: z.number().int().positive().nullable().optional(),
  verificationMode: GoalVerificationModeSchema.nullable().optional(),
});
export type GoalPrompt = z.output<typeof GoalPromptSchema>;

/** Response of `goal/get`: the session's current goal, or null when it has none. */
export const GoalGetResultSchema = z.object({ goal: GoalSchema.nullable() });
export type GoalGetResult = z.output<typeof GoalGetResultSchema>;

/** Response of `goal/create` and `goal/patch`. */
export const GoalResultSchema = z.object({ goal: GoalSchema });
export type GoalResult = z.output<typeof GoalResultSchema>;

/** Response of `goal/clear`. */
export const GoalClearResultSchema = z.object({ cleared: z.boolean() });
export type GoalClearResult = z.output<typeof GoalClearResultSchema>;

/**
 * Optional live Session Goal control of a harness control side, following the delegation
 * pattern: absent means unsupported, and an unsupported call is refused with `Unsupported`
 * before anything is sent.
 */
export interface GoalControl {
  /** Read the session's current goal, or null when it has none. */
  get(id: SessionId): Promise<GoalGetResult>;
  /** Create a goal for the session; the harness decides whether a kickoff turn runs now or after a prompt. */
  create(id: SessionId, options: GoalCreateOptions): Promise<GoalResult>;
  /** Patch a goal's status, objective, budgets or verification. `complete` is terminal. */
  patch(id: SessionId, options: GoalPatchOptions): Promise<GoalResult>;
  /** Clear the session's goal. */
  clear(id: SessionId): Promise<GoalClearResult>;
  /** What the live session advertised about goals, when the side remembers it. */
  capabilities?(id: SessionId): GoalCapabilities | undefined;
}
