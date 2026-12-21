/**
 * The ACP dialect of MiniMax Code (`@minimax-ai/code` 0.7.1–0.8.3, `mcode acp`) and Ncode 0.4.2,
 * over the official ACP snapshot it serves (`@agentclientprotocol/sdk` 1.3.0, generated).
 *
 * Hand-written, since MiniMax Code publishes no schema for its extensions, from its bundle
 * (`chunks/run-acp-command-*.js`): the extension advertisement in the `initialize` reply, the
 * extension methods and notifications, canonical model discovery (`models`, `_meta["minimax-code/model"]`,
 * `session/set_model`), `thinkingEffort` aliases/suppression, informational service chunks, and
 * the delegation methods.
 */

import { z } from "zod";

import { Acp13 as Acp } from "@niwa-labs/acp";
import {
  GoalCapabilitiesSchema,
  GoalClearResultSchema,
  GoalCreateOptionsSchema,
  GoalGetResultSchema,
  GoalPatchOptionsSchema,
  GoalPromptSchema,
  GoalResultSchema,
  GoalSchema,
  GoalStatusSchema,
  GoalVerificationModeSchema,
  ProtocolNameSchema,
  modelName,
} from "@niwa-labs/harness";
import type {
  Goal,
  GoalCapabilities,
  GoalClearResult,
  GoalCreateOptions,
  GoalGetResult,
  GoalPatchOptions,
  GoalPrompt,
  GoalResult,
  ModelName,
  TurnUsage,
} from "@niwa-labs/harness";

export { Acp };

/** The name niwa gives this protocol in the unknowns it records. */
export const MCODE_ACP_PROTOCOL = ProtocolNameSchema.parse(`acp-${Acp.ACP_SDK_VERSION}/mcode`);

/** The `_meta` key of the extensions, in the client's capabilities and in the `initialize` reply. */
export const EXTENSIONS_META = "minimax-code/extensions";

/** What the `initialize` reply says of the extensions it serves. */
export const McodeExtensions = z.object({
  version: z.number().int(),
  methods: z.array(z.string()),
  notifications: z.array(z.string()),
});

/** The `_meta` of the `initialize` reply. */
export const McodeInitializeMeta = z.object({ [EXTENSIONS_META]: McodeExtensions });

/** The extension methods upstream serves (the goal methods only while goals are on). */
export const MCODE_METHODS = [
  "session/activate",
  "mcode/session/activate",
  "mcode/session/steer",
  "mcode/session/queue/list",
  "mcode/session/queue/enqueue",
  "mcode/session/queue/update",
  "mcode/session/queue/delete",
  "mcode/session/queue/steer",
  "mcode/session/goal/get",
  "mcode/session/goal/create",
  "mcode/session/goal/patch",
  "mcode/session/goal/clear",
  "mcode/session/delegation/get",
  "mcode/session/delegation/stop",
  "mcode/session/delegation/message",
  "mcode/session/delegation/transcript",
] as const;
export type McodeMethod = (typeof MCODE_METHODS)[number];

/** The values of the `permissionMode` config option. */
export const McodePermissionMode = z.enum(["default", "auto", "bypassPermissions"]);
export type McodePermissionMode = z.output<typeof McodePermissionMode>;

/** The `_meta` of service speech (`agent_message_chunk` with `informational: true`). */
export const McodeInformationalMeta = z.object({
  informational: z.literal(true),
  severity: z.enum(["warning", "info"]).optional().catch(undefined),
  subscriptionStatus: z.enum(["waiting", "recovered", "exhausted", "cancelled"]).optional().catch(undefined),
  nextRetryAtMs: z.number().optional().catch(undefined),
  compactionStage: z.enum(["preparing", "installed", "failed"]).optional().catch(undefined),
});

export type McodeInformationalMeta = z.output<typeof McodeInformationalMeta>;

/** Parse service-speech metadata on an `agent_message_chunk`, or return `undefined` for ordinary text. */
export function informationalMetaOf(update: Acp.SessionUpdate): McodeInformationalMeta | undefined {
  if (update.sessionUpdate !== "agent_message_chunk") return undefined;
  const parsed = McodeInformationalMeta.safeParse(update._meta);
  return parsed.success ? parsed.data : undefined;
}

/** Whether an `agent_message_chunk` is service speech rather than model answer text. */
export function isInformationalChunk(update: Acp.SessionUpdate): boolean {
  return informationalMetaOf(update) !== undefined;
}

export const TURN_META = "minimax-code/turn";

/** Token usage reported on `session/prompt` results (`totalTokens` includes cache buckets). */
export const McodePromptUsage = z.object({
  totalTokens: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  thoughtTokens: z.number().int().nonnegative().nullish().catch(undefined),
  cachedReadTokens: z.number().int().nonnegative().nullish().catch(undefined),
  cachedWriteTokens: z.number().int().nonnegative().nullish().catch(undefined),
});
export type McodePromptUsage = z.output<typeof McodePromptUsage>;

/** Model attribution reported under `_meta["minimax-code/turn"].model`. */
export const McodeTurnModel = z.object({
  providerId: z.string().optional(),
  modelId: z.string().optional(),
  variant: z.string().nullish(),
  providerSource: z.string().optional(),
  providerKind: z.string().optional(),
});
export type McodeTurnModel = z.output<typeof McodeTurnModel>;

/** Turn metadata reported under `session/prompt` `_meta["minimax-code/turn"]`. */
export const McodeTurnMeta = z.object({
  runId: z.string().optional(),
  turnId: z.string().optional(),
  continuationTurnIds: z.array(z.string()).optional(),
  model: McodeTurnModel.optional().catch(undefined),
  durationMs: z.number().nonnegative().optional(),
  usageIncomplete: z.boolean().optional(),
});
export type McodeTurnMeta = z.output<typeof McodeTurnMeta>;

/** The `_meta` block on a `session/prompt` result. */
export const McodePromptMeta = z.object({
  [TURN_META]: McodeTurnMeta.optional().catch(undefined),
});

/** Parsed fields of a `session/prompt` reply, tolerating unknown/new fields and malformed optional metadata. */
export interface ParsedMcodePromptResponse {
  readonly stopReason: Acp.StopReason | "unknown";
  readonly usage?: McodePromptUsage;
  readonly turn?: McodeTurnMeta;
}

/** Parse a `session/prompt` result without throwing on unknown or extra fields. */
export function parseMcodePromptResponse(raw: unknown): ParsedMcodePromptResponse {
  const result = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const stop = Acp.StopReason.safeParse(result["stopReason"]);
  const usage = McodePromptUsage.safeParse(result["usage"]);
  const meta = McodePromptMeta.safeParse(result["_meta"]);
  const turn = meta.success ? meta.data[TURN_META] : undefined;
  return {
    stopReason: stop.success ? stop.data : "unknown",
    ...(usage.success ? { usage: usage.data } : {}),
    ...(turn === undefined ? {} : { turn }),
  };
}

/** Convert parsed `McodePromptUsage` and `_meta["minimax-code/turn"]` into normalized `TurnUsage`. */
export function mcodeTurnUsage(
  usage: McodePromptUsage | undefined,
  turn: McodeTurnMeta | undefined,
  fallbackModel?: ModelName,
): TurnUsage | undefined {
  if (usage === undefined) return undefined;
  const providerId = turn?.model?.providerId?.trim();
  const modelId = turn?.model?.modelId?.trim();
  const resolvedModel =
    modelId !== undefined && modelId !== ""
      ? modelName(
          providerId !== undefined && providerId !== "" && !modelId.includes("/")
            ? `${providerId}/${modelId}`
            : modelId,
        )
      : fallbackModel;
  return {
    input: usage.inputTokens,
    output: usage.outputTokens,
    ...(typeof usage.cachedReadTokens === "number" ? { cachedRead: usage.cachedReadTokens } : {}),
    ...(typeof usage.cachedWriteTokens === "number" ? { cachedWrite: usage.cachedWriteTokens } : {}),
    ...(typeof usage.thoughtTokens === "number" ? { thought: usage.thoughtTokens } : {}),
    total: usage.totalTokens,
    ...(resolvedModel === undefined ? {} : { model: resolvedModel }),
    ...(turn?.usageIncomplete === undefined ? {} : { incomplete: turn.usageIncomplete }),
    scope: "turn",
  };
}

/** The extension notifications, sent to a client that opted in to them. */
const McodeExtNotification = [
  z.object({
    jsonrpc: z.literal("2.0").optional(),
    method: z.literal("mcode/session/current_session_update"),
    params: z.object({ sessionId: Acp.SessionId.nullable() }),
  }),
  z.object({
    jsonrpc: z.literal("2.0").optional(),
    method: z.literal("mcode/session/queue_update"),
    params: z.object({ sessionId: Acp.SessionId, items: z.array(z.unknown()) }),
  }),
  z.object({
    jsonrpc: z.literal("2.0").optional(),
    method: z.literal("mcode/session/goal_update"),
    params: z.object({ sessionId: Acp.SessionId, goal: z.unknown(), goalId: z.string().optional() }),
  }),
  z.object({
    jsonrpc: z.literal("2.0").optional(),
    method: z.literal("mcode/session/delegation_update"),
    params: z.object({ sessionId: Acp.SessionId, snapshot: z.unknown() }),
  }),
] as const;

/** A notification upstream sends the client: the snapshot's own and its extensions. */
export const McodeAgentNotification = z.discriminatedUnion("method", [
  ...Acp.AgentToClientNotification.options,
  ...McodeExtNotification,
]);
export type McodeAgentNotification = z.output<typeof McodeAgentNotification>;

/** A request upstream sends the client: the snapshot's own; it has none of its own. */
export const McodeAgentRequest = Acp.AgentToClientRequest;
export type McodeAgentRequest = z.output<typeof McodeAgentRequest>;

/** Delegation extension method names (all enforce strict top-level parameter allowlists). */
export const DELEGATION_GET = "mcode/session/delegation/get";
export const DELEGATION_STOP = "mcode/session/delegation/stop";
export const DELEGATION_MESSAGE = "mcode/session/delegation/message";
export const DELEGATION_TRANSCRIPT = "mcode/session/delegation/transcript";

const OptionalMeta = z.record(z.string(), z.unknown()).optional();

/** Strict params for `mcode/session/delegation/get`. */
export const DelegationGetParams = z
  .object({
    sessionId: z.string().min(1),
    _meta: OptionalMeta,
  })
  .strict();
export type DelegationGetParams = z.output<typeof DelegationGetParams>;

/** Strict params for `mcode/session/delegation/stop` (omit `targetSessionId` to stop the whole tree). */
export const DelegationStopParams = z
  .object({
    sessionId: z.string().min(1),
    targetSessionId: z.string().min(1).optional(),
    _meta: OptionalMeta,
  })
  .strict();
export type DelegationStopParams = z.output<typeof DelegationStopParams>;

/** Strict params for `mcode/session/delegation/message`. */
export const DelegationMessageParams = z
  .object({
    sessionId: z.string().min(1),
    targetSessionId: z.string().min(1),
    text: z.string(),
    clientRequestId: z.string().min(1).optional(),
    _meta: OptionalMeta,
  })
  .strict();
export type DelegationMessageParams = z.output<typeof DelegationMessageParams>;

/** Strict params for `mcode/session/delegation/transcript` (`limit` integer 1..100). */
export const DelegationTranscriptParams = z
  .object({
    sessionId: z.string().min(1),
    targetSessionId: z.string().min(1),
    limit: z.number().int().min(1).max(100).optional(),
    before: z.string().min(1).optional(),
    _meta: OptionalMeta,
  })
  .strict();
export type DelegationTranscriptParams = z.output<typeof DelegationTranscriptParams>;

/** Build a strictly allowlisted payload for `mcode/session/delegation/get`. */
export function delegationGetParams(input: DelegationGetParams): DelegationGetParams {
  return DelegationGetParams.parse({
    sessionId: input.sessionId,
    ...(input._meta === undefined ? {} : { _meta: input._meta }),
  });
}

/** Build a strictly allowlisted payload for `mcode/session/delegation/stop`. */
export function delegationStopParams(input: DelegationStopParams): DelegationStopParams {
  return DelegationStopParams.parse({
    sessionId: input.sessionId,
    ...(input.targetSessionId === undefined ? {} : { targetSessionId: input.targetSessionId }),
    ...(input._meta === undefined ? {} : { _meta: input._meta }),
  });
}

/** Build a strictly allowlisted payload for `mcode/session/delegation/message`. */
export function delegationMessageParams(input: DelegationMessageParams): DelegationMessageParams {
  return DelegationMessageParams.parse({
    sessionId: input.sessionId,
    targetSessionId: input.targetSessionId,
    text: input.text,
    ...(input.clientRequestId === undefined ? {} : { clientRequestId: input.clientRequestId }),
    ...(input._meta === undefined ? {} : { _meta: input._meta }),
  });
}

/** Build a strictly allowlisted payload for `mcode/session/delegation/transcript`. */
export function delegationTranscriptParams(input: DelegationTranscriptParams): DelegationTranscriptParams {
  return DelegationTranscriptParams.parse({
    sessionId: input.sessionId,
    targetSessionId: input.targetSessionId,
    ...(input.limit === undefined ? {} : { limit: input.limit }),
    ...(input.before === undefined ? {} : { before: input.before }),
    ...(input._meta === undefined ? {} : { _meta: input._meta }),
  });
}

/** Response of `mcode/session/delegation/get`. */
export const DelegationSnapshot = z.object({
  schemaVersion: z.number().int(),
  rootSessionId: z.string().min(1),
  members: z.array(z.unknown()),
});
export const DelegationGetResult = z.object({
  snapshot: DelegationSnapshot,
});
export type DelegationGetResult = z.output<typeof DelegationGetResult>;

/** Response of `mcode/session/delegation/stop`. */
export const DelegationStopReceipt = z.object({
  schemaVersion: z.number().int(),
  rootSessionId: z.string().min(1),
  targetSessionId: z.string().min(1).optional(),
  stoppedSessionIds: z.array(z.string().min(1)),
  failedSessionIds: z.array(z.string().min(1)),
});
export const DelegationStopResult = z.object({
  receipt: DelegationStopReceipt,
});
export type DelegationStopResult = z.output<typeof DelegationStopResult>;

/** Response of `mcode/session/delegation/message`. */
export const DelegationMessageResult = z.object({
  targetSessionId: z.string().min(1),
  turnId: z.string().min(1),
  mode: z.enum(["steered", "duplicate"]),
});
export type DelegationMessageResult = z.output<typeof DelegationMessageResult>;

/** Response of `mcode/session/delegation/transcript`. */
export const DelegationTranscriptResult = z.object({
  targetSessionId: z.string().min(1),
  updates: z.array(Acp.SessionUpdate),
  hasMore: z.boolean(),
  nextCursor: z.string().min(1).optional(),
});
export type DelegationTranscriptResult = z.output<typeof DelegationTranscriptResult>;

// ---------------------------------------------------------------------------
// Session Goals (Ncode extended ACP goal contract)
// ---------------------------------------------------------------------------

/** Goal method names advertised in the `minimax-code/extensions` initialize metadata. */
export const GOAL_GET = "mcode/session/goal/get";
export const GOAL_CREATE = "mcode/session/goal/create";
export const GOAL_PATCH = "mcode/session/goal/patch";
export const GOAL_CLEAR = "mcode/session/goal/clear";

/** The `_meta` key of the goal capabilities advertised in the `initialize` reply. */
export const GOAL_CAPABILITIES_META = "minimax-code/goalCapabilities";

/** The `_meta` key of the one-shot goal carried by `session/prompt` (and its Ncode alias). */
export const GOAL_PROMPT_META = "minimax-code/goal";
export const GOAL_PROMPT_META_ALIAS = "ncode/goal";

export {
  GoalCapabilitiesSchema,
  GoalClearResultSchema,
  GoalCreateOptionsSchema,
  GoalGetResultSchema,
  GoalPatchOptionsSchema,
  GoalPromptSchema,
  GoalResultSchema,
  GoalSchema,
  GoalStatusSchema,
  GoalVerificationModeSchema,
};
export type {
  Goal,
  GoalCapabilities,
  GoalClearResult,
  GoalCreateOptions,
  GoalGetResult,
  GoalPatchOptions,
  GoalPrompt,
  GoalResult,
};

/** Parse the goal capabilities advertised under `_meta["minimax-code/goalCapabilities"]` (version 1 only). */
export function goalCapabilitiesOf(initialized: Record<string, unknown>): GoalCapabilities | undefined {
  const meta = initialized["_meta"];
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return undefined;
  const raw = (meta as Record<string, unknown>)[GOAL_CAPABILITIES_META];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  // Fail closed: a missing or non-1 capability version is not negotiable, despite schema defaults.
  if ((raw as Record<string, unknown>)["version"] !== 1) return undefined;
  const parsed = GoalCapabilitiesSchema.safeParse(raw);
  return parsed.success && parsed.data.version === 1 ? parsed.data : undefined;
}

/** Parse one canonical goal snapshot; malformed payloads read as none rather than throwing. */
export function parseGoalSnapshot(raw: unknown): Goal | undefined {
  const parsed = GoalSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

const GoalBudgetParam = z.number().int().positive().nullable().optional();
const GoalVerifyCommandParam = z.string().min(1).nullable().optional();
const GoalVerifyTimeoutParam = z.number().int().positive().nullable().optional();
const GoalVerificationModeParam = GoalVerificationModeSchema.nullable().optional();

/** Strict params for `mcode/session/goal/get`. */
export const GoalGetParams = z
  .object({
    sessionId: z.string().min(1),
    _meta: OptionalMeta,
  })
  .strict();
export type GoalGetParams = z.output<typeof GoalGetParams>;

/** Strict params for `mcode/session/goal/create`. */
export const GoalCreateParams = z
  .object({
    sessionId: z.string().min(1),
    objective: z.string().min(1),
    tokenBudget: GoalBudgetParam,
    turnBudget: GoalBudgetParam,
    timeBudgetSeconds: GoalBudgetParam,
    verifyCommand: GoalVerifyCommandParam,
    verifyTimeoutSeconds: GoalVerifyTimeoutParam,
    verificationMode: GoalVerificationModeParam,
    deferKickoff: z.boolean().optional(),
    _meta: OptionalMeta,
  })
  .strict();
export type GoalCreateParams = z.output<typeof GoalCreateParams>;

/** Strict params for `mcode/session/goal/patch` (null clears an optional setting or cap). */
export const GoalPatchParams = z
  .object({
    sessionId: z.string().min(1),
    status: GoalStatusSchema.optional(),
    objective: z.string().min(1).optional(),
    tokenBudget: GoalBudgetParam,
    turnBudget: GoalBudgetParam,
    timeBudgetSeconds: GoalBudgetParam,
    verifyCommand: GoalVerifyCommandParam,
    verifyTimeoutSeconds: GoalVerifyTimeoutParam,
    verificationMode: GoalVerificationModeParam,
    _meta: OptionalMeta,
  })
  .strict();
export type GoalPatchParams = z.output<typeof GoalPatchParams>;

/** Strict params for `mcode/session/goal/clear`. */
export const GoalClearParams = z
  .object({
    sessionId: z.string().min(1),
    _meta: OptionalMeta,
  })
  .strict();
export type GoalClearParams = z.output<typeof GoalClearParams>;

/** Build a strictly allowlisted payload for `mcode/session/goal/get`. */
export function goalGetParams(input: { readonly sessionId: string; readonly _meta?: Record<string, unknown> }): GoalGetParams {
  return GoalGetParams.parse({
    sessionId: input.sessionId,
    ...(input._meta === undefined ? {} : { _meta: input._meta }),
  });
}

/** Build a strictly allowlisted payload for `mcode/session/goal/create`. */
export function goalCreateParams(
  input: { readonly sessionId: string; readonly _meta?: Record<string, unknown> } & GoalCreateOptions,
): GoalCreateParams {
  return GoalCreateParams.parse({
    sessionId: input.sessionId,
    objective: input.objective,
    ...(input.tokenBudget === undefined ? {} : { tokenBudget: input.tokenBudget }),
    ...(input.turnBudget === undefined ? {} : { turnBudget: input.turnBudget }),
    ...(input.timeBudgetSeconds === undefined ? {} : { timeBudgetSeconds: input.timeBudgetSeconds }),
    ...(input.verifyCommand === undefined ? {} : { verifyCommand: input.verifyCommand }),
    ...(input.verifyTimeoutSeconds === undefined ? {} : { verifyTimeoutSeconds: input.verifyTimeoutSeconds }),
    ...(input.verificationMode === undefined ? {} : { verificationMode: input.verificationMode }),
    ...(input.deferKickoff === undefined ? {} : { deferKickoff: input.deferKickoff }),
    ...(input._meta === undefined ? {} : { _meta: input._meta }),
  });
}

/** Build a strictly allowlisted payload for `mcode/session/goal/patch`. */
export function goalPatchParams(
  input: { readonly sessionId: string; readonly _meta?: Record<string, unknown> } & GoalPatchOptions,
): GoalPatchParams {
  return GoalPatchParams.parse({
    sessionId: input.sessionId,
    ...(input.status === undefined ? {} : { status: input.status }),
    ...(input.objective === undefined ? {} : { objective: input.objective }),
    ...(input.tokenBudget === undefined ? {} : { tokenBudget: input.tokenBudget }),
    ...(input.turnBudget === undefined ? {} : { turnBudget: input.turnBudget }),
    ...(input.timeBudgetSeconds === undefined ? {} : { timeBudgetSeconds: input.timeBudgetSeconds }),
    ...(input.verifyCommand === undefined ? {} : { verifyCommand: input.verifyCommand }),
    ...(input.verifyTimeoutSeconds === undefined ? {} : { verifyTimeoutSeconds: input.verifyTimeoutSeconds }),
    ...(input.verificationMode === undefined ? {} : { verificationMode: input.verificationMode }),
    ...(input._meta === undefined ? {} : { _meta: input._meta }),
  });
}

/** Build a strictly allowlisted payload for `mcode/session/goal/clear`. */
export function goalClearParams(input: { readonly sessionId: string; readonly _meta?: Record<string, unknown> }): GoalClearParams {
  return GoalClearParams.parse({
    sessionId: input.sessionId,
    ...(input._meta === undefined ? {} : { _meta: input._meta }),
  });
}

// ---------------------------------------------------------------------------
// Model discovery, canonical IDs, session/set_model, and thinkingEffort
// (MiniMax Code 0.8.3 / Ncode 0.4.2 contract)
// ---------------------------------------------------------------------------

/** Dedicated JSON-RPC method for switching a session's model (`mcode 0.8.3` / `ncode 0.4.2`). */
export const SESSION_SET_MODEL = "session/set_model";

/** Structured model metadata key on `models.availableModels[]` and `configOptions[id="model"].options[]`. */
export const MODEL_META = "minimax-code/model";

/** Existing context metadata key preserved alongside `minimax-code/model` on model config options. */
export const MODEL_CONTEXT_META = "minimax-code/context";

/** Canonical config option id for reasoning effort, plus aliases accepted by `session/set_config_option`. */
export const THINKING_EFFORT_CONFIG_ID = "thinkingEffort";
export const THINKING_EFFORT_CONFIG_ALIASES = ["thinkingEffort", "effort", "thought_level"] as const;
export type ThinkingEffortConfigId = (typeof THINKING_EFFORT_CONFIG_ALIASES)[number];

/** Canonical variant suffix used for non-thinking (`""`) when a model advertises multiple variants. */
export const NONE_THINKING_VARIANT = "none-thinking";

/** Whether a config option id names the thinking-effort option (canonical or alias). */
export function isThinkingEffortConfigId(id: unknown): id is ThinkingEffortConfigId {
  return (
    id === "thinkingEffort" ||
    id === "effort" ||
    id === "thought_level"
  );
}

/** Thinking configuration advertised under `_meta["minimax-code/model"].thinking`. */
export const McodeModelThinking = z.object({
  mode: z.string().optional(),
  defaultEffort: z.string().optional(),
  effortOptions: z.array(z.string()).optional(),
});
export type McodeModelThinking = z.output<typeof McodeModelThinking>;

/** Structured model metadata under `_meta["minimax-code/model"]`. */
export const McodeModelMeta = z.object({
  providerId: z.string().min(1),
  modelId: z.string().min(1),
  providerName: z.string().optional(),
  variant: z.string().optional(),
  contextLimit: z.number().int().positive().optional(),
  thinking: McodeModelThinking.optional().catch(undefined),
});
export type McodeModelMeta = z.output<typeof McodeModelMeta>;

/** One entry in `models.availableModels`. */
export const McodeAvailableModel = z.object({
  modelId: z.string().min(1),
  name: z.string(),
  description: z.string().nullish().catch(undefined),
  _meta: z
    .object({
      [MODEL_META]: McodeModelMeta.optional().catch(undefined),
    })
    .nullish()
    .catch(undefined),
});
export type McodeAvailableModel = z.output<typeof McodeAvailableModel>;

/** The `models` state returned by `session/new`, `load`, `resume`, `fork`, and `set_model`. */
export const McodeSessionModels = z.object({
  currentModelId: z.string().min(1),
  availableModels: z.array(McodeAvailableModel),
});
export type McodeSessionModels = z.output<typeof McodeSessionModels>;

/** Canonical request params for `session/set_model`. */
export const SetSessionModelParams = z
  .object({
    sessionId: z.string().trim().min(1),
    modelId: z.string().trim().min(1),
  })
  .strict();
export type SetSessionModelParams = z.output<typeof SetSessionModelParams>;

/** Response of `session/set_model`: carries optional `models` and updated `configOptions`. */
export const McodeSetModelResponse = z.object({
  models: McodeSessionModels.nullish().catch(undefined),
  configOptions: z.array(Acp.SessionConfigOption).nullish().catch(undefined),
});
export type McodeSetModelResponse = z.output<typeof McodeSetModelResponse>;

/** Normalize a variant string (`""` and `"none-thinking"` both normalize to `""`). */
export function normalizeModelVariant(variant: string | undefined): string | undefined {
  if (variant === undefined) return undefined;
  const trimmed = variant.trim();
  return trimmed === "" || trimmed === NONE_THINKING_VARIANT ? "" : trimmed;
}

/** Format a canonical model ID: `<providerId>/<modelId>` or `<providerId>/<modelId>#<variant>` when multi-variant. */
export function formatCanonicalModelId(
  providerId: string,
  modelId: string,
  variant?: string,
  multiVariant = false,
): string {
  const base = providerId !== "" ? `${providerId}/${modelId}` : modelId;
  if (!multiVariant || variant === undefined) return base;
  const normalized = normalizeModelVariant(variant);
  return normalized === "" ? `${base}#${NONE_THINKING_VARIANT}` : `${base}#${normalized}`;
}

/** Parsed components of a model selector (`m:...`, `<provider>/<model>[#<variant>]`, or `<model>[#<variant>]`). */
export interface ParsedModelSelector {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant: string | undefined;
  readonly legacy: boolean;
  readonly canonical: string;
}

/** Parse any accepted model selector input, returning an error string if malformed. */
export function parseModelSelector(
  input: string,
): { readonly ok: true; readonly selector: ParsedModelSelector } | { readonly ok: false; readonly error: string } {
  const trimmed = input.trim();
  if (trimmed === "") {
    return { ok: false, error: "Model selection must not be empty." };
  }

  if (trimmed.startsWith("m:")) {
    const rest = trimmed.slice(2);
    const first = rest.indexOf(":");
    const second = first === -1 ? -1 : rest.indexOf(":", first + 1);
    if (first === -1 || second === -1) {
      return { ok: false, error: `Invalid legacy model selection '${trimmed}'.` };
    }
    const rawProvider = rest.slice(0, first);
    const rawModel = rest.slice(first + 1, second);
    const tail = rest.slice(second + 1);
    let variant: string | undefined;
    if (tail === "u") {
      variant = undefined;
    } else if (tail.startsWith("v:")) {
      let decodedVariant: string;
      try {
        decodedVariant = decodeURIComponent(tail.slice(2));
      } catch {
        return { ok: false, error: `Invalid legacy model selection '${trimmed}'.` };
      }
      variant = normalizeModelVariant(decodedVariant);
    } else {
      return { ok: false, error: `Invalid legacy model selection '${trimmed}'.` };
    }
    let providerId: string;
    let modelId: string;
    try {
      providerId = decodeURIComponent(rawProvider).trim();
      modelId = decodeURIComponent(rawModel).trim();
    } catch {
      return { ok: false, error: `Invalid legacy model selection '${trimmed}'.` };
    }
    if (modelId === "") {
      return { ok: false, error: `Invalid legacy model selection '${trimmed}'.` };
    }
    const canonical = formatCanonicalModelId(providerId, modelId, variant, variant !== undefined);
    return {
      ok: true,
      selector: { providerId, modelId, variant, legacy: true, canonical },
    };
  }

  const hash = trimmed.indexOf("#");
  let base = trimmed;
  let variant: string | undefined;
  if (hash !== -1) {
    base = trimmed.slice(0, hash);
    const rawVariant = trimmed.slice(hash + 1);
    if (rawVariant === "") {
      return { ok: false, error: `Invalid model selection '${trimmed}': empty variant after '#'.` };
    }
    variant = normalizeModelVariant(rawVariant);
  }

  if (base === "" || base.startsWith("/") || base.endsWith("/")) {
    return { ok: false, error: `Invalid model selection '${trimmed}'.` };
  }

  const slash = base.indexOf("/");
  const providerId = slash === -1 ? "" : base.slice(0, slash);
  const modelId = slash === -1 ? base : base.slice(slash + 1);
  if (modelId === "" || (slash !== -1 && providerId === "")) {
    return { ok: false, error: `Invalid model selection '${trimmed}'.` };
  }

  const canonical = formatCanonicalModelId(providerId, modelId, variant, variant !== undefined);
  return {
    ok: true,
    selector: { providerId, modelId, variant, legacy: false, canonical },
  };
}

/** One advertised model option extracted from `models.availableModels` or `configOptions[id="model"]`. */
export interface AdvertisedModelOption {
  readonly value: string;
  readonly name?: string;
  readonly description?: string;
  readonly meta?: McodeModelMeta;
  readonly contextMeta?: Record<string, unknown>;
}

/** Extract `McodeSessionModels` from any session lifecycle or `session/set_model` reply. */
export function parseSessionModels(raw: unknown): McodeSessionModels | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const models = (raw as Record<string, unknown>)["models"];
  if (models === undefined || models === null) return undefined;
  const parsed = McodeSessionModels.safeParse(models);
  return parsed.success ? parsed.data : undefined;
}

/** Flatten flat or grouped `SessionConfigSelectOptions` entries from a `configOptions` item. */
function selectOptionsOf(rawOptions: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(rawOptions)) return [];
  const flat: Array<Record<string, unknown>> = [];
  for (const item of rawOptions) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (Array.isArray(record["options"])) {
      for (const nested of record["options"]) {
        if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) {
          flat.push(nested as Record<string, unknown>);
        }
      }
    } else {
      flat.push(record);
    }
  }
  return flat;
}

/**
 * Extract the advertised model catalog from a session response (`session/new`, `load`, `resume`,
 * `fork`, `set_model`, or `config_option_update`), combining `models.availableModels` and
 * `configOptions[id="model"].options` with `_meta["minimax-code/model"]` and `_meta["minimax-code/context"]`.
 */
export function parseSessionModelCatalog(raw: unknown): AdvertisedModelOption[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
  const record = raw as Record<string, unknown>;
  const byValue = new Map<string, AdvertisedModelOption>();

  const models = parseSessionModels(record);
  if (models !== undefined) {
    for (const entry of models.availableModels) {
      const meta = entry._meta?.[MODEL_META];
      byValue.set(entry.modelId, {
        value: entry.modelId,
        name: entry.name,
        ...(entry.description === undefined || entry.description === null ? {} : { description: entry.description }),
        ...(meta === undefined ? {} : { meta }),
      });
    }
  }

  const configOptions = record["configOptions"];
  if (Array.isArray(configOptions)) {
    for (const option of configOptions) {
      if (typeof option !== "object" || option === null || Array.isArray(option)) continue;
      const opt = option as Record<string, unknown>;
      if (opt["id"] !== "model" && opt["configId"] !== "model") continue;
      for (const choice of selectOptionsOf(opt["options"])) {
        const value = typeof choice["value"] === "string" ? choice["value"] : "";
        if (value === "") continue;
        const metaObj =
          typeof choice["_meta"] === "object" && choice["_meta"] !== null && !Array.isArray(choice["_meta"])
            ? (choice["_meta"] as Record<string, unknown>)
            : undefined;
        const parsedMeta = metaObj !== undefined ? McodeModelMeta.safeParse(metaObj[MODEL_META]) : undefined;
        const modelMeta = parsedMeta?.success ? parsedMeta.data : undefined;
        const rawContext = metaObj?.[MODEL_CONTEXT_META];
        const contextMeta =
          typeof rawContext === "object" && rawContext !== null && !Array.isArray(rawContext)
            ? (rawContext as Record<string, unknown>)
            : undefined;
        const existing = byValue.get(value);
        const name = typeof choice["name"] === "string" ? choice["name"] : existing?.name;
        const description = typeof choice["description"] === "string" ? choice["description"] : existing?.description;
        byValue.set(value, {
          value,
          ...(name === undefined ? {} : { name }),
          ...(description === undefined ? {} : { description }),
          ...(existing?.meta !== undefined ? { meta: existing.meta } : modelMeta !== undefined ? { meta: modelMeta } : {}),
          ...(contextMeta === undefined ? {} : { contextMeta }),
        });
      }
    }
  }

  return [...byValue.values()];
}

export type ModelSelectionResolution =
  | { readonly ok: true; readonly modelId: string; readonly matched?: AdvertisedModelOption }
  | { readonly ok: false; readonly error: string; readonly ambiguous?: true };

function candidateIdentity(option: AdvertisedModelOption): {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant: string | undefined;
  readonly hasExplicitVariantSuffix: boolean;
} | undefined {
  const parsed = parseModelSelector(option.value);
  if (option.meta !== undefined) {
    return {
      providerId: option.meta.providerId,
      modelId: option.meta.modelId,
      variant: normalizeModelVariant(option.meta.variant),
      hasExplicitVariantSuffix: parsed.ok && parsed.selector.variant !== undefined,
    };
  }
  if (!parsed.ok) return undefined;
  return {
    providerId: parsed.selector.providerId,
    modelId: parsed.selector.modelId,
    variant: parsed.selector.variant,
    hasExplicitVariantSuffix: parsed.selector.variant !== undefined,
  };
}

/**
 * Resolve a caller's model selector against the session's advertised model catalog following the
 * Ncode 0.4.2 / MiniMax Code 0.8.3 contract:
 * 1. Accepts legacy `m:<provider>:<model>:u|v:<variant>`, canonical `<provider>/<model>[#<variant>]`,
 *    and short `<model>[#<variant>]`.
 * 2. Matches exact advertised IDs first, then structured/parsed `(providerId, modelId, variant)`.
 * 3. Rejects ambiguous short `<modelId>` selectors that match multiple providers with a clear error.
 * 4. Produces canonical `<providerId>/<modelId>[#<variant>]` output (never emitting `m:` unless
 *    matching an older server's `m:` advertised option).
 */
export function resolveModelSelection(
  input: string,
  advertised?: readonly AdvertisedModelOption[],
): ModelSelectionResolution {
  const parsed = parseModelSelector(input);
  if (!parsed.ok) return parsed;
  const { selector } = parsed;
  const trimmed = input.trim();

  if (advertised !== undefined && advertised.length > 0) {
    const exact = advertised.find((option) => option.value === trimmed || option.value === selector.canonical);
    if (exact !== undefined) {
      return { ok: true, modelId: exact.value, matched: exact };
    }

    const candidates = advertised
      .map((option) => ({ option, id: candidateIdentity(option) }))
      .filter(
        (entry): entry is { readonly option: AdvertisedModelOption; readonly id: NonNullable<ReturnType<typeof candidateIdentity>> } =>
          entry.id !== undefined &&
          entry.id.modelId === selector.modelId &&
          (selector.providerId === "" || entry.id.providerId === selector.providerId),
      );

    if (selector.providerId === "" && candidates.length > 0) {
      const providers = [...new Set(candidates.map((c) => c.id.providerId).filter((p) => p !== ""))];
      if (providers.length > 1) {
        const qualified = providers.map((provider) => `${provider}/${selector.modelId}`).join(", ");
        return {
          ok: false,
          ambiguous: true,
          error: `Ambiguous model selection '${selector.modelId}'; specify a provider (${qualified}).`,
        };
      }
    }

    if (selector.variant !== undefined) {
      const exactVariant = candidates.find((c) => c.id.variant === selector.variant);
      if (exactVariant !== undefined) {
        return { ok: true, modelId: exactVariant.option.value, matched: exactVariant.option };
      }
      // Named variant not advertised: preserve the requested variant for the agent to refuse.
      return { ok: true, modelId: selector.canonical };
    }

    if (candidates.length > 0) {
      // Single-variant folded canonical option (no `#variant` suffix) wins immediately.
      const singleFolded = candidates.find((c) => !c.id.hasExplicitVariantSuffix);
      if (singleFolded !== undefined) {
        return { ok: true, modelId: singleFolded.option.value, matched: singleFolded.option };
      }
      // Single matching candidate with an explicit suffix has no ambiguity to resolve.
      if (candidates.length === 1) {
        const only = candidates[0]!;
        return { ok: true, modelId: only.option.value, matched: only.option };
      }
      // For canonical 0.4.2 / 0.8.3 multi-variant catalogs, send the bare selector so the
      // server chooses the model's configured default variant (spec §4.3) rather than forcing
      // `#thinking` locally. Keep legacy `m:` fallback only for pre-0.4.2 `m:` catalogs.
      const allLegacy = candidates.every((c) => c.option.value.startsWith("m:"));
      if (!allLegacy) {
        return { ok: true, modelId: selector.canonical };
      }
      const thinking = candidates.find((c) => c.id.variant === "thinking");
      if (thinking !== undefined) {
        return { ok: true, modelId: thinking.option.value, matched: thinking.option };
      }
      const nonEmpty = candidates.find((c) => c.id.variant !== undefined && c.id.variant !== "");
      if (nonEmpty !== undefined) {
        return { ok: true, modelId: nonEmpty.option.value, matched: nonEmpty.option };
      }
      const first = candidates[0]!;
      return { ok: true, modelId: first.option.value, matched: first.option };
    }
  }

  return { ok: true, modelId: selector.canonical };
}

/**
 * Whether `thinkingEffort` is suppressed (hidden) for the active session/model per Ncode 0.4.2 /
 * MiniMax Code 0.8.3 rules:
 * - `thinking.mode === "forced_off"` or empty `thinking.effortOptions`
 * - non-thinking variant (`""` / `#none-thinking`) on a `switchable` or multi-variant model
 * - non-empty `configOptions` that omit `thinkingEffort` (and its aliases `effort` / `thought_level`)
 */
export function isThinkingEffortSuppressed(
  configOptions: unknown,
  modelMeta?: McodeModelMeta,
  multiVariant = false,
): boolean {
  if (modelMeta !== undefined) {
    const mode = modelMeta.thinking?.mode;
    const effortOptions = modelMeta.thinking?.effortOptions;
    const variant = normalizeModelVariant(modelMeta.variant);
    if (mode === "forced_off") return true;
    if (effortOptions !== undefined && effortOptions.length === 0) return true;
    if (variant === "" && (mode === "switchable" || multiVariant)) return true;
  }
  if (Array.isArray(configOptions) && configOptions.length > 0) {
    const hasEffort = configOptions.some((option) => {
      if (typeof option !== "object" || option === null || Array.isArray(option)) return false;
      const opt = option as Record<string, unknown>;
      return isThinkingEffortConfigId(opt["id"]) || isThinkingEffortConfigId(opt["configId"]);
    });
    if (!hasEffort) return true;
  }
  return false;
}

/**
 * Whether a buffered `thinkingEffort` on a lazy (pending) session survives switching from `prev`
 * to `next` per Ncode 0.4.2 Section 5:
 * - same `(providerId, modelId)` pair,
 * - new variant is thinking (not `""` / `none-thinking`), and
 * - `bufferedEffort` is permitted by the new variant's `thinking.effortOptions` (when advertised).
 */
export function shouldPreserveBufferedEffort(
  prev: McodeModelMeta | undefined,
  next: McodeModelMeta | undefined,
  bufferedEffort: string | undefined,
): boolean {
  if (bufferedEffort === undefined || bufferedEffort === "") return false;
  if (prev === undefined || next === undefined) return false;
  if (prev.providerId !== next.providerId || prev.modelId !== next.modelId) return false;
  const nextVariant = normalizeModelVariant(next.variant);
  if (nextVariant === "") return false;
  if (next.thinking?.mode === "forced_off") return false;
  const allowed = next.thinking?.effortOptions;
  if (allowed !== undefined) {
    if (allowed.length === 0) return false;
    return allowed.includes(bufferedEffort);
  }
  return true;
}
