/**
 * The ACP dialect of Ncode (the owner's fork of MiniMax Code, Ncode 0.1.4 / MCode 0.7.10 port),
 * over the official ACP snapshot (`@agentclientprotocol/sdk` 1.3.0, generated).
 *
 * Hand-written, since Ncode publishes no schema, from its sources (the ACP layer:
 * agent, updates, extensions and interactions; the runtime port):
 *
 * - extension advertisement in the `initialize` reply (`minimax-code/extensions`) and its
 *   extension methods and notifications;
 * - region-aware `authMethods` (`cn` / `global` x `terminal` / `env_var` via `MCODE_PROVIDER_API_KEY`);
 * - the working mode of a session, `_meta["minimax-code/permissionMode"]` on `session/new`,
 *   `session/load` and `session/resume`, and the -32603 refusal of a daemon that cannot take it;
 * - the built-in tools a session may use, `_meta["minimax-code/toolPolicy"]` on the same three
 *   requests (the exact names it keeps), with the -32603 refusal of a daemon that cannot take it
 *   and the method `mcode/session/tools` that lists the catalog and the session's effective set;
 * - `session/prompt` response `usage` and `_meta["minimax-code/turn"]`, plus structured `-32603`
 *   busy / queue-paused `error.data`;
 * - the decision on a tool call, `_meta["minimax-code/permission"]`, and the parent tool call of a
 *   delegated one, `_meta["minimax-code/parentToolCallId"]`, on `tool_call` and `tool_call_update`;
 * - service speech, `_meta.informational`, on `agent_message_chunk` (compaction stages, subscription wait);
 * - the `deny-always` option (`reject_always`) of a permission request, an ACP kind niwa never picks;
 * - the methods `mcode/session/turn_status`, `mcode/session/turn_result`, `session/history`,
 *   and strict-param delegation methods (`mcode/session/delegation/{get,stop,message,transcript}`).
 */

import { z } from "zod";

import { Acp13 as Acp } from "@niwa-labs/acp";
import { assertNever } from "@niwa-labs/core";
import { ProtocolNameSchema, modelName, turnFailure } from "@niwa-labs/harness";
import type { ModelName, TurnFailure, TurnUsage } from "@niwa-labs/harness";

export { Acp };

/** The name niwa gives Ncode's protocol in the unknowns it records. */
export const NCODE_ACP_PROTOCOL = ProtocolNameSchema.parse(`acp-${Acp.ACP_SDK_VERSION}/ncode`);

/** The `_meta` key of the extensions, in the client's capabilities and in the `initialize` reply. */
export const EXTENSIONS_META = "minimax-code/extensions";

/** What the `initialize` reply says of the extensions it serves. */
export const NcodeExtensions = z.object({
  version: z.number().int(),
  methods: z.array(z.string()),
  notifications: z.array(z.string()),
});

/** The `_meta` of the `initialize` reply. */
export const NcodeInitializeMeta = z.object({ [EXTENSIONS_META]: NcodeExtensions });

/** The core extension methods Ncode shares with upstream (goal methods only while goals are on). */
export const NCODE_METHODS = [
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
export type NcodeMethod = (typeof NCODE_METHODS)[number];

/** The values of the `permissionMode` config option. */
export const NcodePermissionMode = z.enum(["default", "auto", "bypassPermissions"]);
export type NcodePermissionMode = z.output<typeof NcodePermissionMode>;

/** The extension notifications, sent to a client that opted in to them. */
const NcodeExtNotification = [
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

/** A notification Ncode sends the client: the snapshot's own and its extensions. */
export const NcodeAgentNotification = z.discriminatedUnion("method", [
  ...Acp.AgentToClientNotification.options,
  ...NcodeExtNotification,
]);
export type NcodeAgentNotification = z.output<typeof NcodeAgentNotification>;

/** A request Ncode sends the client: the snapshot's own. */
export const NcodeAgentRequest = Acp.AgentToClientRequest;
export type NcodeAgentRequest = z.output<typeof NcodeAgentRequest>;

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
 * and optional `toolPolicy` beside it. A session that names no tool policy keeps its previous mode
 * (every built-in tool when it never had one).
 */
export const NcodeSessionMeta = z.object({
  [PERMISSION_MODE_META]: NcodePermissionMode,
  [TOOL_POLICY_META]: NcodeToolPolicy.optional(),
});
export type NcodeSessionMeta = z.output<typeof NcodeSessionMeta>;

/**
 * The refusal of a daemon too old to take the mode of a session: -32603 with this message (the
 * SDK puts "Internal error: " before it), and no data.
 */
export const MODE_UNSUPPORTED = { code: -32603, message: "runtime does not support per-session permissionMode; restart mcoded" } as const;

/** Whether a refusal of `session/new`, `session/load` or `session/resume` is that of a daemon too old for the mode. */
export function refusesSessionMode(code: number | undefined, message: string): boolean {
  return code === MODE_UNSUPPORTED.code && message.includes(MODE_UNSUPPORTED.message);
}

/**
 * The refusal of a daemon too old to take the tool policy of a session: -32603 with this message,
 * and no data.
 */
export const TOOL_POLICY_UNSUPPORTED = { code: -32603, message: "runtime does not support per-session tool policy; restart mcoded" } as const;

/** Whether a refusal of `session/new`, `session/load` or `session/resume` is that of a daemon too old for the policy. */
export function refusesToolPolicy(code: number | undefined, message: string): boolean {
  return code === TOOL_POLICY_UNSUPPORTED.code && message.includes(TOOL_POLICY_UNSUPPORTED.message);
}

/** `mcode/session/tools`: the built-in tool surface of one session, as Ncode serves it. */
export const SESSION_TOOLS = "mcode/session/tools";

/** The stable catalog entry of one built-in tool: its name and where it comes from. */
export const NcodeSessionTool = z.object({ name: z.string().min(1), source: z.enum(["builtin", "builtin-matrix"]) });

/**
 * The answer of `mcode/session/tools`: the policy (the supplied MCP server names beside the
 * allow-list), the stable catalog, the basis `effective` was computed on, and the effective set.
 * `basis` is optional so an older Ncode build's answer (before the field existed) still parses.
 */
export const SessionToolsResult = z.object({
  policy: z.union([
    z.object({ mode: z.literal("legacy") }).strict(),
    z
      .object({
        mode: z.literal("allow"),
        allow: z.array(z.string().min(1)),
        /** The MCP server names the session's client supplied; other servers' tools are off. */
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
  /** `null` when no rule decided; a build before the key existed sends none. */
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

/** The `_meta` of service speech: a subscription wait, or a compaction. */
export const NcodeInformationalMeta = z.object({
  informational: z.literal(true),
  severity: z.enum(["warning", "info"]).optional().catch(undefined),
  subscriptionStatus: z.enum(["waiting", "recovered", "exhausted", "cancelled"]).optional().catch(undefined),
  nextRetryAtMs: z.number().optional().catch(undefined),
  compactionStage: z.enum(["preparing", "installed", "failed"]).optional().catch(undefined),
});

type UpdateOption = (typeof Acp.SessionUpdate.options)[number];
type UpdateVariant<K extends Acp.SessionUpdate["sessionUpdate"]> = Extract<UpdateOption, z.ZodObject<{ sessionUpdate: z.ZodLiteral<K> }>>;

/** The snapshot's own schema of one kind of update. */
function variantOf<K extends Acp.SessionUpdate["sessionUpdate"]>(kind: K): UpdateVariant<K> {
  const found = Acp.SessionUpdate.options.find((option): option is UpdateVariant<K> => option.shape.sessionUpdate.value === kind);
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
export const TURN_META = "minimax-code/turn";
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

/** Token usage reported on `session/prompt` results (`totalTokens` includes cache buckets). */
export const NcodePromptUsage = z.object({
  totalTokens: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  thoughtTokens: z.number().int().nonnegative().nullish().catch(undefined),
  cachedReadTokens: z.number().int().nonnegative().nullish().catch(undefined),
  cachedWriteTokens: z.number().int().nonnegative().nullish().catch(undefined),
});
export type NcodePromptUsage = z.output<typeof NcodePromptUsage>;

/** Model attribution reported under `_meta["minimax-code/turn"].model`. */
export const NcodeTurnModel = z.object({
  providerId: z.string().optional(),
  modelId: z.string().optional(),
  variant: z.string().nullish(),
  providerSource: z.string().optional(),
  providerKind: z.string().optional(),
});
export type NcodeTurnModel = z.output<typeof NcodeTurnModel>;

/** Turn metadata reported under `session/prompt` `_meta["minimax-code/turn"]`. */
export const NcodeTurnMeta = z.object({
  runId: z.string().optional(),
  turnId: z.string().optional(),
  continuationTurnIds: z.array(z.string()).optional(),
  model: NcodeTurnModel.optional().catch(undefined),
  durationMs: z.number().nonnegative().optional(),
  usageIncomplete: z.boolean().optional(),
});
export type NcodeTurnMeta = z.output<typeof NcodeTurnMeta>;

/** The `_meta` block on a `session/prompt` result. */
export const NcodePromptMeta = z.object({
  [TURN_META]: NcodeTurnMeta.optional().catch(undefined),
});

/** Forward-compatible `session/prompt` result schema: accepts optional `usage` and `_meta["minimax-code/turn"]`. */
export const NcodePromptResponse = z.object({
  stopReason: Acp.StopReason,
  usage: NcodePromptUsage.nullish().catch(undefined),
  _meta: NcodePromptMeta.nullish().catch(undefined),
});
export type NcodePromptResponse = z.output<typeof NcodePromptResponse>;

/** Parsed fields of a `session/prompt` reply, tolerating unknown/new fields and malformed optional metadata. */
export interface ParsedPromptResponse {
  readonly stopReason: Acp.StopReason | "unknown";
  readonly usage?: NcodePromptUsage;
  readonly turn?: NcodeTurnMeta;
}

/** Parse a `session/prompt` result without throwing on unknown or extra fields. */
export function parseNcodePromptResponse(raw: unknown): ParsedPromptResponse {
  const result = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const stop = Acp.StopReason.safeParse(result["stopReason"]);
  const usage = NcodePromptUsage.safeParse(result["usage"]);
  const meta = NcodePromptMeta.safeParse(result["_meta"]);
  const turn = meta.success ? meta.data[TURN_META] : undefined;
  return {
    stopReason: stop.success ? stop.data : "unknown",
    ...(usage.success ? { usage: usage.data } : {}),
    ...(turn === undefined ? {} : { turn }),
  };
}

/** Convert parsed `NcodePromptUsage` and `_meta["minimax-code/turn"]` into normalized `TurnUsage`. */
export function ncodeTurnUsage(
  usage: NcodePromptUsage | undefined,
  turn: NcodeTurnMeta | undefined,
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

/** Parse structured busy / queue-paused `error.data` from a JSON-RPC `-32603` error. */
export function parseNcodeSessionError(code: number | undefined, data: unknown): NcodeSessionErrorData | undefined {
  if (code !== -32603) return undefined;
  const parsed = NcodeSessionErrorData.safeParse(data);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Whether a `mcode/session/steer` refusal guarantees that nothing was queued and the caller may
 * safely fall back to sending a new `session/prompt`.
 */
export function isSteerNotTakenError(error: NcodeSessionErrorData | undefined): boolean {
  return (
    error?.code === "local_session_busy" &&
    (error.reason === "prompt-turn-stopping" || error.reason === "prompt-turn-settling")
  );
}

/** Map a structured Ncode session error into a `TurnFailure` (transient `overloaded` vs non-retryable `harness`). */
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

/**
 * Classify Ncode-specific structured RPC `error.data` codes that generic
 * `classifyStructuredError` does not name (`INTERACTIVE_AUTH_REQUIRED`, `SESSION_BUSY`, etc.).
 */
export function classifyNcodeRpcError(data: unknown): TurnFailure | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const raw = data as Record<string, unknown>;
  const code = typeof raw["code"] === "string" ? raw["code"].trim() : "";
  if (code === "") return undefined;
  const norm = code.toLowerCase().replace(/[\s-]+/g, "_");
  if (NCODE_AUTH_ERROR_CODES.has(norm)) return turnFailure("auth", { code });
  if (norm === "session_busy") {
    return raw["retryable"] === false
      ? turnFailure("harness", { code })
      : turnFailure("overloaded", { code });
  }
  return undefined;
}

/** Safe, machine-derived diagnostic text for a structured Ncode session error. */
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
