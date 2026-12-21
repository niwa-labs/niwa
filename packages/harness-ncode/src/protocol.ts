/**
 * The ACP dialect of Ncode (the owner's fork of MiniMax Code), layered over the shared MiniMax
 * Code ACP protocol from `@niwa-labs/harness-mcode/shared`.
 */

import { z } from "zod";

import { assertNever } from "@niwa-labs/core";
import { ProtocolNameSchema, turnFailure } from "@niwa-labs/harness";
import type { TurnFailure } from "@niwa-labs/harness";
import {
  Acp,
  DELEGATION_GET,
  DELEGATION_MESSAGE,
  DELEGATION_STOP,
  DELEGATION_TRANSCRIPT,
  DelegationGetParams,
  DelegationGetResult,
  DelegationMessageParams,
  DelegationMessageResult,
  DelegationSnapshot,
  DelegationStopParams,
  DelegationStopReceipt,
  DelegationStopResult,
  DelegationTranscriptParams,
  DelegationTranscriptResult,
  EXTENSIONS_META,
  GOAL_CAPABILITIES_META,
  GOAL_CLEAR,
  GOAL_CREATE,
  GOAL_GET,
  GOAL_PATCH,
  GOAL_PROMPT_META,
  GOAL_PROMPT_META_ALIAS,
  GoalCapabilitiesSchema,
  GoalClearParams,
  GoalClearResultSchema,
  GoalCreateOptionsSchema,
  GoalCreateParams,
  GoalGetParams,
  GoalGetResultSchema,
  GoalPatchOptionsSchema,
  GoalPatchParams,
  GoalPromptSchema,
  GoalResultSchema,
  GoalSchema,
  GoalStatusSchema,
  GoalVerificationModeSchema,
  MCODE_METHODS as NCODE_METHODS,
  MODEL_CONTEXT_META,
  MODEL_META,
  McodeAgentNotification as NcodeAgentNotification,
  McodeAgentRequest as NcodeAgentRequest,
  McodeAvailableModel as NcodeAvailableModel,
  McodeExtensions as NcodeExtensions,
  McodeInformationalMeta as NcodeInformationalMeta,
  McodeInitializeMeta as NcodeInitializeMeta,
  McodeModelMeta as NcodeModelMeta,
  McodeModelThinking as NcodeModelThinking,
  McodePermissionMode as NcodePermissionMode,
  McodePromptMeta as NcodePromptMeta,
  McodePromptUsage as NcodePromptUsage,
  McodeSessionModels as NcodeSessionModels,
  McodeSetModelResponse as NcodeSetModelResponse,
  McodeTurnMeta as NcodeTurnMeta,
  McodeTurnModel as NcodeTurnModel,
  NONE_THINKING_VARIANT,
  SESSION_SET_MODEL,
  SetSessionModelParams,
  THINKING_EFFORT_CONFIG_ALIASES,
  THINKING_EFFORT_CONFIG_ID,
  TURN_META,
  delegationGetParams,
  delegationMessageParams,
  delegationStopParams,
  delegationTranscriptParams,
  formatCanonicalModelId,
  goalCapabilitiesOf,
  goalClearParams,
  goalCreateParams,
  goalGetParams,
  goalPatchParams,
  isThinkingEffortConfigId,
  isThinkingEffortSuppressed,
  mcodeTurnUsage as ncodeTurnUsage,
  normalizeModelVariant,
  parseMcodePromptResponse as parseNcodePromptResponse,
  parseGoalSnapshot,
  parseModelSelector,
  parseSessionModelCatalog,
  parseSessionModels,
  resolveModelSelection,
  shouldPreserveBufferedEffort,
} from "@niwa-labs/harness-mcode/shared";
import type {
  AdvertisedModelOption,
  Goal,
  GoalCapabilities,
  GoalClearResult,
  GoalCreateOptions,
  GoalGetResult,
  GoalPatchOptions,
  GoalPrompt,
  GoalResult,
  McodeMethod as NcodeMethod,
  ModelSelectionResolution,
  ParsedMcodePromptResponse as ParsedPromptResponse,
  ParsedModelSelector,
  ThinkingEffortConfigId,
} from "@niwa-labs/harness-mcode/shared";

export {
  Acp,
  DELEGATION_GET,
  DELEGATION_MESSAGE,
  DELEGATION_STOP,
  DELEGATION_TRANSCRIPT,
  DelegationGetParams,
  DelegationGetResult,
  DelegationMessageParams,
  DelegationMessageResult,
  DelegationSnapshot,
  DelegationStopParams,
  DelegationStopReceipt,
  DelegationStopResult,
  DelegationTranscriptParams,
  DelegationTranscriptResult,
  EXTENSIONS_META,
  GOAL_CAPABILITIES_META,
  GOAL_CLEAR,
  GOAL_CREATE,
  GOAL_GET,
  GOAL_PATCH,
  GOAL_PROMPT_META,
  GOAL_PROMPT_META_ALIAS,
  GoalCapabilitiesSchema,
  GoalClearParams,
  GoalClearResultSchema,
  GoalCreateOptionsSchema,
  GoalCreateParams,
  GoalGetParams,
  GoalGetResultSchema,
  GoalPatchOptionsSchema,
  GoalPatchParams,
  GoalPromptSchema,
  GoalResultSchema,
  GoalSchema,
  GoalStatusSchema,
  GoalVerificationModeSchema,
  MODEL_CONTEXT_META,
  MODEL_META,
  NCODE_METHODS,
  NONE_THINKING_VARIANT,
  NcodeAgentNotification,
  NcodeAgentRequest,
  NcodeAvailableModel,
  NcodeExtensions,
  NcodeInformationalMeta,
  NcodeInitializeMeta,
  NcodeModelMeta,
  NcodeModelThinking,
  NcodePermissionMode,
  NcodePromptMeta,
  NcodePromptUsage,
  NcodeSessionModels,
  NcodeSetModelResponse,
  NcodeTurnMeta,
  NcodeTurnModel,
  SESSION_SET_MODEL,
  SetSessionModelParams,
  THINKING_EFFORT_CONFIG_ALIASES,
  THINKING_EFFORT_CONFIG_ID,
  TURN_META,
  delegationGetParams,
  delegationMessageParams,
  delegationStopParams,
  delegationTranscriptParams,
  formatCanonicalModelId,
  goalCapabilitiesOf,
  goalClearParams,
  goalCreateParams,
  goalGetParams,
  goalPatchParams,
  isThinkingEffortConfigId,
  isThinkingEffortSuppressed,
  ncodeTurnUsage,
  normalizeModelVariant,
  parseModelSelector,
  parseNcodePromptResponse,
  parseGoalSnapshot,
  parseSessionModelCatalog,
  parseSessionModels,
  resolveModelSelection,
  shouldPreserveBufferedEffort,
};
export type {
  AdvertisedModelOption,
  Goal,
  GoalCapabilities,
  GoalClearResult,
  GoalCreateOptions,
  GoalGetResult,
  GoalPatchOptions,
  GoalPrompt,
  GoalResult,
  ModelSelectionResolution,
  NcodeMethod,
  ParsedModelSelector,
  ParsedPromptResponse,
  ThinkingEffortConfigId,
};

/** The name niwa gives Ncode's protocol in the unknowns it records. */
export const NCODE_ACP_PROTOCOL = ProtocolNameSchema.parse(`acp-${Acp.ACP_SDK_VERSION}/ncode`);

/** Environment variable read once at ACP startup for `env_var` API-key authentication. */
export const MCODE_PROVIDER_API_KEY_ENV = "MCODE_PROVIDER_API_KEY";

/** All four region-aware authentication method ids advertised by Ncode 0.1.4+. */
export const NCODE_AUTH_METHOD_IDS = [
  "minimax-code-login",
  "minimax-code-login-global",
  "minimax-code-api-key",
  "minimax-code-api-key-global",
] as const;
export const NcodeAuthMethodId = z.enum(NCODE_AUTH_METHOD_IDS);
export type NcodeAuthMethodId = z.output<typeof NcodeAuthMethodId>;

/** Region code corresponding to an Ncode authentication method id (`MAVIS_REGION`). */
export const NcodeAuthRegion = z.enum(["cn", "en"]);
export type NcodeAuthRegion = z.output<typeof NcodeAuthRegion>;

/** Terminal login auth method (`cn` or `global`). */
export const NcodeTerminalAuthMethod = z.object({
  type: z.literal("terminal"),
  id: z.enum(["minimax-code-login", "minimax-code-login-global"]),
  name: z.string(),
  description: z.string().nullish(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
});

/** Environment-variable API-key auth method (`cn` or `global`, via `MCODE_PROVIDER_API_KEY`). */
export const NcodeApiKeyAuthMethod = z.object({
  type: z.literal("env_var"),
  id: z.enum(["minimax-code-api-key", "minimax-code-api-key-global"]),
  name: z.string(),
  description: z.string().nullish(),
  vars: z.array(Acp.AuthEnvVar).optional(),
  link: z.string().nullish(),
});

/** One region-aware auth method advertised in Ncode's `initialize` response. */
export const NcodeAuthMethod = z.discriminatedUnion("type", [
  NcodeTerminalAuthMethod,
  NcodeApiKeyAuthMethod,
]);
export type NcodeAuthMethod = z.output<typeof NcodeAuthMethod>;

/** Map a known Ncode auth method id to its `MAVIS_REGION` (`cn` or `en`). */
export function ncodeAuthMethodRegion(methodId: NcodeAuthMethodId): NcodeAuthRegion {
  switch (methodId) {
    case "minimax-code-login":
    case "minimax-code-api-key":
      return "cn";
    case "minimax-code-login-global":
    case "minimax-code-api-key-global":
      return "en";
    default:
      return assertNever(methodId, "ncode auth method id");
  }
}

/**
 * Extract all recognized region-aware auth methods from an `initialize` reply.
 * Never assumes `authMethods.length === 1`; unrecognized future entries are ignored safely.
 */
export function ncodeAuthMethods(reply: Record<string, unknown>): NcodeAuthMethod[] {
  const raw = reply["authMethods"];
  if (!Array.isArray(raw)) return [];
  const methods: NcodeAuthMethod[] = [];
  for (const entry of raw) {
    const parsed = NcodeAuthMethod.safeParse(entry);
    if (parsed.success) methods.push(parsed.data);
  }
  return methods;
}

/** The `_meta` key of the working mode of a session. */
export const PERMISSION_MODE_META = "minimax-code/permissionMode";

/** The `_meta` key of the built-in tools a session may use: the exact names it keeps. */
export const TOOL_POLICY_META = "minimax-code/toolPolicy";

/**
 * An allow-list of Ncode's built-in tools, as `_meta` carries it. The empty list is valid (no
 * built-in tool at all); niwa's `niwa-only` mode is the same intent with the stronger launcher
 * gates, but the wire accepts what Ncode accepts.
 */
export const NcodeToolPolicy = z.object({ allow: z.array(z.string().min(1)) }).strict();
export type NcodeToolPolicy = z.output<typeof NcodeToolPolicy>;

/**
 * The `_meta` of `session/new`, `session/load` and `session/resume`: per-session `permissionMode`
 * and optional `toolPolicy` beside it.
 */
export const NcodeSessionMeta = z.object({
  [PERMISSION_MODE_META]: NcodePermissionMode,
  [TOOL_POLICY_META]: NcodeToolPolicy.optional(),
});
export type NcodeSessionMeta = z.output<typeof NcodeSessionMeta>;

/** The refusal of a daemon too old to take the mode of a session. */
export const MODE_UNSUPPORTED = {
  code: -32603,
  message: "runtime does not support per-session permissionMode; restart mcoded",
} as const;

export function refusesSessionMode(code: number | undefined, message: string): boolean {
  return code === MODE_UNSUPPORTED.code && message.includes(MODE_UNSUPPORTED.message);
}

/** The refusal of a daemon too old to take the tool policy of a session. */
export const TOOL_POLICY_UNSUPPORTED = {
  code: -32603,
  message: "runtime does not support per-session tool policy; restart mcoded",
} as const;

export function refusesToolPolicy(code: number | undefined, message: string): boolean {
  return code === TOOL_POLICY_UNSUPPORTED.code && message.includes(TOOL_POLICY_UNSUPPORTED.message);
}

/** `mcode/session/tools`: the built-in tool surface of one session, as Ncode serves it. */
export const SESSION_TOOLS = "mcode/session/tools";

export const NcodeSessionTool = z.object({ name: z.string().min(1), source: z.enum(["builtin", "builtin-matrix"]) });

export const SessionToolsResult = z.object({
  policy: z.union([
    z.object({ mode: z.literal("legacy") }).strict(),
    z
      .object({
        mode: z.literal("allow"),
        allow: z.array(z.string().min(1)),
        servers: z.array(z.string().min(1)).optional(),
      })
      .strict(),
  ]),
  catalog: z.array(NcodeSessionTool),
  basis: z.enum(["catalog", "external-tools-only"]).optional(),
  effective: z.array(z.string().min(1)),
});
export type SessionToolsResult = z.output<typeof SessionToolsResult>;

/** The decision Ncode marks a tool call with. */
export const NcodePermissionMark = z.object({
  decision: z.enum(["allow", "deny"]),
  decidedBy: z.enum(["classifier", "rule", "mode", "hook", "user"]),
  ruleKind: z.enum(["builtin", "session", "agent", "global"]).nullable().default(null),
  mode: z.enum(["default", "auto", "bypassPermissions", "acceptEdits", "dontAsk", "off"]),
  reason: z.string().min(1),
});
export type NcodePermissionMark = z.output<typeof NcodePermissionMark>;

/** The `_meta` of a tool call; a mark not of the shape reads as none, never as a lost update. */
export const NcodeToolMeta = z.object({
  "minimax-code/permission": NcodePermissionMark.optional().catch(undefined),
  "minimax-code/parentToolCallId": Acp.ToolCallId.optional().catch(undefined),
});

type UpdateOption = (typeof Acp.SessionUpdate.options)[number];
type UpdateVariant<K extends Acp.SessionUpdate["sessionUpdate"]> = Extract<
  UpdateOption,
  z.ZodObject<{ sessionUpdate: z.ZodLiteral<K> }>
>;

function variantOf<K extends Acp.SessionUpdate["sessionUpdate"]>(kind: K): UpdateVariant<K> {
  const found = Acp.SessionUpdate.options.find(
    (option): option is UpdateVariant<K> => option.shape.sessionUpdate.value === kind,
  );
  if (found === undefined) throw new Error(`the ACP snapshot has no session update ${kind}`);
  return found;
}

const toolMeta = { _meta: NcodeToolMeta.nullable().optional().catch(undefined) };

/** A session update of Ncode: ACP's, with Ncode's `_meta` where Ncode puts it. */
export const NcodeSessionUpdate = z
  .discriminatedUnion("sessionUpdate", [
    variantOf("user_message_chunk"),
    variantOf("agent_message_chunk").extend({ _meta: NcodeInformationalMeta.nullable().optional().catch(undefined) }),
    variantOf("agent_thought_chunk"),
    variantOf("tool_call").extend(toolMeta),
    variantOf("tool_call_update").extend(toolMeta),
    variantOf("plan"),
    variantOf("plan_update"),
    variantOf("plan_removed"),
    variantOf("available_commands_update"),
    variantOf("current_mode_update"),
    variantOf("config_option_update"),
    variantOf("session_info_update"),
    variantOf("usage_update"),
  ])
  .brand<"NcodeSessionUpdate">();
export type NcodeSessionUpdate = z.output<typeof NcodeSessionUpdate>;

/** What Ncode adds to an update: service speech, compaction stage, tool permission mark, and subscription retry state. */
export interface NcodeUpdateMarks {
  readonly informational: boolean;
  readonly permission: NcodePermissionMark | undefined;
  readonly severity?: "warning" | "info";
  readonly compactionStage?: "preparing" | "installed" | "failed";
  readonly subscription?: {
    readonly status: "waiting" | "recovered" | "exhausted" | "cancelled";
    readonly nextRetryAtMs?: number;
  };
}

/** Ncode's marks on an update ACP's reading already accepted. */
export function ncodeMarks(update: Acp.SessionUpdate): NcodeUpdateMarks {
  const fork = NcodeSessionUpdate.parse(update);
  switch (fork.sessionUpdate) {
    case "agent_message_chunk":
      return {
        informational: fork._meta?.informational === true,
        permission: undefined,
        ...(fork._meta?.severity === undefined ? {} : { severity: fork._meta.severity }),
        ...(fork._meta?.compactionStage === undefined ? {} : { compactionStage: fork._meta.compactionStage }),
        ...(fork._meta?.subscriptionStatus === undefined
          ? {}
          : {
              subscription: {
                status: fork._meta.subscriptionStatus,
                ...(fork._meta.nextRetryAtMs === undefined ? {} : { nextRetryAtMs: fork._meta.nextRetryAtMs }),
              },
            }),
      };
    case "tool_call":
    case "tool_call_update":
      return { informational: false, permission: fork._meta?.["minimax-code/permission"] };
    case "user_message_chunk":
    case "agent_thought_chunk":
    case "plan":
    case "plan_update":
    case "plan_removed":
    case "available_commands_update":
    case "current_mode_update":
    case "config_option_update":
    case "session_info_update":
    case "usage_update":
      return { informational: false, permission: undefined };
    default:
      return assertNever(fork, "ncode session update");
  }
}

/** `session/history`: read-only history page; returns an empty page on pending (lazy) sessions. */
export const SESSION_HISTORY = "session/history";
export const SessionHistoryResult = z.object({
  messages: z.array(z.unknown()).default([]),
  source: z.string().optional(),
  running: z.boolean().optional(),
  hasMore: z.boolean().optional(),
  nextCursor: z.string().optional(),
});
export type SessionHistoryResult = z.output<typeof SessionHistoryResult>;

/** `mcode/session/turn_status`: whether a session has an active turn, whoever started it. */
export const TURN_STATUS = "mcode/session/turn_status";
export const TurnStatusResult = z.object({
  activeTurn: z
    .object({ turnId: z.string(), busyReason: z.enum(["turn", "compaction"]), locallyOwned: z.boolean() })
    .nullable(),
  latestActivity: z
    .object({ turnId: z.string(), acceptedAtMs: z.number(), completedAtMs: z.number().optional(), activityAtMs: z.number() })
    .nullable(),
  queue: z.object({ pendingCount: z.number().int().nonnegative(), paused: z.boolean() }),
});
export type TurnStatusResult = z.output<typeof TurnStatusResult>;

export const TURN_RESULT = "mcode/session/turn_result";
export const TURN_ID_META = "minimax-code/turnId";
const NativeFailureReason = z.string().trim().min(1).max(1024).nullable();
export const NativeTurnFailure = z.object({
  code: z.literal("turn_failed"),
  turnId: z.string(),
  reason: NativeFailureReason,
});
export const NativeTurnResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("missing") }),
  z.object({ status: z.literal("completed"), answer: z.string().nullable() }),
  z.object({ status: z.literal("failed"), reason: NativeFailureReason }),
  z.object({ status: z.literal("aborted") }),
]);

/** Forward-compatible `session/prompt` result schema: accepts optional `usage` and `_meta["minimax-code/turn"]`. */
export const NcodePromptResponse = z.object({
  stopReason: Acp.StopReason,
  usage: NcodePromptUsage.nullish().catch(undefined),
  _meta: NcodePromptMeta.nullish().catch(undefined),
});
export type NcodePromptResponse = z.output<typeof NcodePromptResponse>;

/** Known structured busy reasons on `-32603` `error.data` (`session/prompt` and `mcode/session/steer`). */
export const NCODE_BUSY_REASONS = [
  "turn-wait-timeout",
  "turn-running-elsewhere",
  "runtime-busy",
  "turn-awaiting-decision",
  "prompt-turn-stopping",
  "prompt-turn-settling",
] as const;
export const NcodeBusyReason = z.enum(NCODE_BUSY_REASONS);
export type NcodeBusyReason = z.output<typeof NcodeBusyReason>;

/** Structured JSON-RPC `-32603` `error.data` for busy and queue-paused session refusals. */
export const NcodeSessionErrorData = z.discriminatedUnion("code", [
  z.object({
    code: z.literal("local_session_busy"),
    retryable: z.boolean(),
    reason: z.union([NcodeBusyReason, z.string().min(1)]).optional(),
  }),
  z.object({
    code: z.literal("local_session_queue_paused"),
    retryable: z.boolean().default(false),
  }),
]);
export type NcodeSessionErrorData = z.output<typeof NcodeSessionErrorData>;

export function parseNcodeSessionError(code: number | undefined, data: unknown): NcodeSessionErrorData | undefined {
  if (code !== -32603) return undefined;
  const parsed = NcodeSessionErrorData.safeParse(data);
  return parsed.success ? parsed.data : undefined;
}

export function isSteerNotTakenError(error: NcodeSessionErrorData | undefined): boolean {
  return (
    error?.code === "local_session_busy" &&
    (error.reason === "prompt-turn-stopping" || error.reason === "prompt-turn-settling")
  );
}

export function ncodeSessionErrorFailure(error: NcodeSessionErrorData): TurnFailure {
  if (error.code === "local_session_queue_paused") {
    return turnFailure("harness", { code: "local_session_queue_paused" });
  }
  const code = error.reason === undefined ? "local_session_busy" : `local_session_busy:${error.reason}`;
  if (error.retryable && error.reason !== "turn-awaiting-decision") {
    return turnFailure("overloaded", { code });
  }
  return turnFailure("harness", { code });
}

const NCODE_AUTH_ERROR_CODES = new Set([
  "interactive_auth_required",
  "content_review_auth_expired",
  "mcp_auth_required",
]);

const NCODE_QUOTA_ERROR_CODES = new Set([
  "usage_limit",
  "usage_limit_exceeded",
  "usage_limit_reached",
  "subscription_exhausted",
]);

function finiteNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  const rounded = Math.round(value);
  return Number.isSafeInteger(rounded) ? rounded : undefined;
}

export function classifyNcodeRpcError(data: unknown, nowMs = Date.now()): TurnFailure | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const raw = data as Record<string, unknown>;
  const code = typeof raw["code"] === "string" ? raw["code"].trim() : "";
  if (code === "") return undefined;
  const norm = code.toLowerCase().replace(/[\s-]+/g, "_");
  if (NCODE_AUTH_ERROR_CODES.has(norm)) return turnFailure("auth", { code });
  if (NCODE_QUOTA_ERROR_CODES.has(norm)) {
    const observedAtMs = Math.round(nowMs);
    const rawReset = finiteNonNegativeInt(raw["resetAtMs"]) ?? finiteNonNegativeInt(raw["nextRetryAtMs"]);
    const rawRetryAfter = finiteNonNegativeInt(raw["retryAfterMs"]);
    const resetAtMs =
      rawReset !== undefined && rawReset > observedAtMs
        ? rawReset
        : rawReset === undefined && rawRetryAfter !== undefined && rawRetryAfter > 0
          ? observedAtMs + rawRetryAfter
          : undefined;
    const retryAfterMs =
      rawRetryAfter !== undefined
        ? rawRetryAfter
        : resetAtMs !== undefined
          ? Math.max(0, resetAtMs - observedAtMs)
          : undefined;
    return turnFailure("quota", {
      code,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      limit: {
        class: "quota",
        scope: "account",
        observedAtMs,
        ...(resetAtMs === undefined ? {} : { resetAtMs }),
        confidence: "verified",
        source: "provider:subscription",
      },
    });
  }
  if (norm === "session_busy") {
    return raw["retryable"] === false
      ? turnFailure("harness", { code })
      : turnFailure("overloaded", { code });
  }
  return undefined;
}

export function ncodeSessionErrorDiagnostic(error: NcodeSessionErrorData): string {
  if (error.code === "local_session_queue_paused") return "Ncode session queue is paused";
  switch (error.reason) {
    case "turn-wait-timeout":
      return "Ncode session remained busy past the wait timeout";
    case "turn-running-elsewhere":
      return "Ncode session has an active turn owned by another process";
    case "runtime-busy":
      return "Ncode session remained busy after automatic retry";
    case "turn-awaiting-decision":
      return "Ncode session is waiting on a pending decision";
    case "prompt-turn-stopping":
      return "Ncode cancelled prompt turn is still stopping";
    case "prompt-turn-settling":
      return "Ncode previous prompt turn is still settling";
    default:
      return "Ncode session is busy";
  }
}

/** Built-in Ncode 0.5 task modes (`--mode <name>`), distinct from ACP permission modes. */
export const NCODE_BUILTIN_TASK_MODES = ["default", "build", "deep", "explore", "fast"] as const;
export const NcodeBuiltinTaskMode = z.enum(NCODE_BUILTIN_TASK_MODES);
export type NcodeBuiltinTaskMode = z.infer<typeof NcodeBuiltinTaskMode>;

/**
 * Ncode 0.5 task mode (`--mode <name>`): a built-in mode or a custom mode id from `config.yaml`.
 * Distinct from ACP permission modes (`default | plan | acceptEdits | dontAsk | bypassPermissions`).
 */
export const NcodeTaskMode = z.union([
  NcodeBuiltinTaskMode,
  z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "Ncode task mode must be a non-empty mode id"),
]);
export type NcodeTaskMode = z.infer<typeof NcodeTaskMode>;

/** Ncode 0.5 system prompt tiers (`--prompt <tier>`). */
export const NcodePromptTier = z.enum(["full", "core", "mini", "lightweight"]);
export type NcodePromptTier = z.infer<typeof NcodePromptTier>;
