/**
 * The ACP dialect of the published MiniMax Code (`@minimax-ai/code` 0.7.1–0.8.0, `mcode acp`),
 * over the official ACP snapshot it serves (`@agentclientprotocol/sdk` 1.3.0, generated).
 *
 * Hand-written, since MiniMax Code publishes no schema for its extensions, from its bundle
 * (`chunks/run-acp-command-*.js`): the extension advertisement in the `initialize` reply, the
 * extension methods and notifications, informational service chunks, and the delegation methods.
 */

import { z } from "zod";

import { Acp13 as Acp } from "@niwa-labs/acp";
import { ProtocolNameSchema, modelName } from "@niwa-labs/harness";
import type { ModelName, TurnUsage } from "@niwa-labs/harness";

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
