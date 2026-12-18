/**
 * What the control side does with each message ZCode sends: a pure map from a message of the
 * snapshot (`protocol/`) to an action, with no process in it. Every notification, every session
 * event and every request of the snapshot is a case of an exhaustive `switch`: one the snapshot
 * gains does not compile until someone decides what niwa does with it.
 */

import { assertNever, optionalJsonOf } from "@niwa-labs/core";
import type { JsonValue } from "@niwa-labs/core";
import { deliveredFailure, turnFailure } from "@niwa-labs/harness";
import type { CompactionTrigger, SubagentPhase, ToolCategory, TurnFailure, TurnUsage } from "@niwa-labs/harness";
import { z } from "zod";

import type { Notification, RequestAnswer, RequestMethod, ServerRequest, SessionEvent } from "./protocol/index.ts";
import type { NotificationMcpTelemetry, NotificationSessionEventTurnCompleted, RequestPermissionParams, RequestUserInputParams } from "./protocol/generated/zcode-protocol.ts";
import { zcodeToolShape } from "./tools.ts";

/** How a turn ended, with the answer the server gave. */
export interface TurnEnd {
  readonly outcome: "completed" | "cancelled" | "failed";
  readonly response: string;
  readonly error?: string;
  readonly failure?: TurnFailure;
  readonly usage?: TurnUsage;
}

/** Token and cost accounting reported on one `step-finish` part, keyed by `partId`. */
export interface ZcodeStepUsage {
  readonly partId: string;
  readonly input: number;
  readonly output: number;
  readonly thought: number;
  readonly cachedRead: number;
  readonly cachedWrite: number;
  readonly total: number | undefined;
  readonly costUsd: number;
}

/** Structured compaction notice extracted from `compaction` or `timeline(context_compaction)` parts. */
export interface ZcodeCompactionNotice {
  readonly key: string;
  readonly trigger: CompactionTrigger;
  readonly summary?: string;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
}

/** Structured subagent lifecycle notice extracted from `part.subagent` events. */
export interface ZcodeSubagentNotice {
  readonly childId: string;
  readonly phase: SubagentPhase;
  readonly parentCallId?: string;
  readonly role?: string;
  readonly status?: string;
}

/** Structured tool call or result extracted from `part.started` / `part.upserted` (`tool`) or `tool.updated`. */
export interface ZcodeToolNotice {
  readonly callId: string;
  readonly name: string;
  readonly category: ToolCategory;
  readonly target?: string;
  readonly paths?: readonly string[];
  readonly input?: JsonValue;
  readonly phase: "pending" | "started" | "completed" | "error";
  readonly output?: JsonValue;
  readonly detail: string;
}

const ErrorDetails = z.object({
  type: z.string().optional(),
  code: z.string().optional(),
  retryable: z.boolean().optional(),
  retryAfterMs: z.number().nonnegative().optional().catch(undefined),
  attribution: z.object({
    source: z.string().optional(),
    reason: z.string().optional(),
    statusCode: z.number().optional(),
    providerErrorCode: z.string().optional(),
    retryable: z.boolean().optional(),
  }).optional(),
  data: z.object({ retryAfterMs: z.number().nonnegative().optional() }).optional().catch(undefined),
});

const CONTEXT_LIMIT_REASONS = new Set(["context_exceeded", "context_length_exceeded", "context_window_exceeded"]);
const CONTEXT_LIMIT_CODES = new Set(["1261", "model_context_exceeded", "context_length_exceeded", "context_window_exceeded"]);

const QUOTA_REASONS = new Set([
  "quota_exceeded",
  "billing_error",
  "insufficient_quota",
  "usage_limit_exceeded",
  "credit_limit_exceeded",
  "credits_required",
]);
// ZCode maps these provider business codes (Z.AI coding plan/account quota, MiniMax quota, etc.)
// to `code: "model_rate_limited"` with `retryable: false`, so check them before rate-limit rules.
const QUOTA_CODES = new Set([
  "1308",
  "1310",
  "1313",
  "1316",
  "1317",
  "1318",
  "1319",
  "1320",
  "1321",
  "2056",
  "20097",
  "insufficient_quota",
  "credit_balance_exhausted",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
  "exceeded_current_quota_error",
]);

const AUTH_REASONS = new Set(["auth_failed", "authentication", "authentication_failed", "unauthorized", "auth_required", "permission_denied"]);
const AUTH_CODES = new Set(["1006", "3007", "model_request_auth_missing", "authentication_error", "authentication_failed", "invalid_api_key"]);

const RATE_LIMIT_REASONS = new Set(["rate_limited", "rate_limit", "rate_limit_exceeded", "too_many_requests"]);
const RATE_LIMIT_CODES = new Set(["1302", "1303", "1305", "3002", "rate_limit_reached_error", "rate_limit_error"]);

const OVERLOADED_REASONS = new Set(["provider_overloaded", "overloaded", "overloaded_error", "server_overloaded", "service_unavailable"]);
const OVERLOADED_CODES = new Set(["1312", "engine_overloaded_error", "overloaded_error"]);

/** Translate ZCode's provider attribution and Z.AI / MiniMax model error codes. */
export function zcodeTurnFailure(error: unknown): TurnFailure {
  const parsed = ErrorDetails.safeParse(error);
  if (!parsed.success) return turnFailure("harness");
  const { attribution, code, type, retryable: retryableField, retryAfterMs: directRetryAfterMs, data } = parsed.data;
  const retryable = attribution?.retryable ?? retryableField;
  const retryAfterMs = data?.retryAfterMs ?? directRetryAfterMs;
  const providerCode = attribution?.providerErrorCode ?? "";
  const reason = attribution?.reason ?? "";
  const errorCode = code ?? "";
  const errorType = type ?? "";
  const machineCode =
    attribution?.providerErrorCode ??
    attribution?.reason ??
    (code !== undefined && code !== "execution" ? code : undefined) ??
    (attribution?.statusCode !== undefined ? `http:${attribution.statusCode}` : undefined);

  if (CONTEXT_LIMIT_CODES.has(providerCode) || CONTEXT_LIMIT_REASONS.has(reason) || CONTEXT_LIMIT_CODES.has(errorCode) || CONTEXT_LIMIT_CODES.has(errorType)) {
    return turnFailure("context-limit", { code: machineCode });
  }
  if (attribution?.statusCode === 402 || QUOTA_REASONS.has(reason) || QUOTA_CODES.has(providerCode) || QUOTA_CODES.has(errorCode)) {
    return turnFailure("quota", { code: machineCode });
  }
  if (
    attribution?.statusCode === 401 ||
    attribution?.statusCode === 403 ||
    AUTH_REASONS.has(reason) ||
    AUTH_CODES.has(providerCode) ||
    AUTH_CODES.has(errorCode) ||
    AUTH_CODES.has(errorType)
  ) {
    return turnFailure("auth", { code: machineCode });
  }
  const overloaded =
    attribution?.statusCode === 503 ||
    attribution?.statusCode === 529 ||
    OVERLOADED_REASONS.has(reason) ||
    OVERLOADED_CODES.has(providerCode) ||
    OVERLOADED_CODES.has(errorCode);
  if (overloaded) {
    return retryable !== false
      ? turnFailure("overloaded", { retryAfterMs, code: machineCode })
      : turnFailure("provider", { code: machineCode });
  }
  const rateLimit =
    attribution?.statusCode === 429 ||
    RATE_LIMIT_REASONS.has(reason) ||
    errorCode === "model_rate_limited" ||
    errorType === "model_rate_limited" ||
    RATE_LIMIT_CODES.has(providerCode) ||
    RATE_LIMIT_CODES.has(errorCode);
  if (rateLimit) {
    return retryable !== false
      ? turnFailure("rate-limit", { retryAfterMs, code: machineCode })
      : turnFailure("provider", { code: machineCode });
  }
  if (attribution?.source === "provider" || attribution?.source === "network" || attribution?.statusCode !== undefined) {
    return turnFailure("provider", { code: machineCode });
  }
  return turnFailure("harness", { code: machineCode });
}

/** What the control side does with a notification. */
export type EventAction =
  /** The turn is over. */
  | { readonly do: "end-turn"; readonly end: TurnEnd }
  /** The server stopped waiting for a request: what it asked is no longer wanted. */
  | { readonly do: "stop-asking"; readonly requestId: string | undefined; readonly toolCallId: string | undefined; readonly detail: string }
  /** A sign of life, told in the session's log by `detail`. */
  | { readonly do: "activity"; readonly detail: string; readonly tool?: string }
  /** Host-level MCP process/startup telemetry (`process/mcpTelemetry`). */
  | { readonly do: "mcp-telemetry"; readonly telemetry: NotificationMcpTelemetry }
  /** Nothing: it means nothing to a session's driver. */
  | { readonly do: "ignore" };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonnegIntOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

function nonnegNumOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function nonEmptyStringOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** Extract `TurnUsage` from a ZCode `turn.completed` payload when token usage was reported. */
export function extractZcodeTurnUsage(payload: NotificationSessionEventTurnCompleted["payload"]): TurnUsage | undefined {
  if (payload === undefined) return undefined;
  const raw = payload.usage;
  if (!isPlainRecord(raw)) return undefined;
  const cache = isPlainRecord(raw["cache"]) ? raw["cache"] : undefined;
  const input = nonnegIntOf(raw["inputTokens"]) ?? nonnegIntOf(raw["input"]);
  const output = nonnegIntOf(raw["outputTokens"]) ?? nonnegIntOf(raw["output"]);
  const cachedRead =
    nonnegIntOf(raw["cacheReadTokens"]) ??
    nonnegIntOf(raw["cacheRead"]) ??
    nonnegIntOf(cache?.["read"]) ??
    nonnegIntOf(payload.cacheStats?.cacheReadTokens);
  const cachedWrite =
    nonnegIntOf(raw["cacheWriteTokens"]) ??
    nonnegIntOf(raw["cacheWrite"]) ??
    nonnegIntOf(cache?.["write"]);
  const thought = nonnegIntOf(raw["reasoningTokens"]) ?? nonnegIntOf(raw["reasoning"]);
  const total = nonnegIntOf(raw["totalTokens"]) ?? nonnegIntOf(raw["total"]);
  const costUsd = nonnegNumOf(raw["costUsd"]) ?? nonnegNumOf(raw["cost"]);
  if (input === undefined && output === undefined && total === undefined) return undefined;
  return {
    input: input ?? 0,
    output: output ?? 0,
    ...(cachedRead === undefined ? {} : { cachedRead }),
    ...(cachedWrite === undefined ? {} : { cachedWrite }),
    ...(thought === undefined ? {} : { thought }),
    ...(total === undefined ? {} : { total }),
    ...(costUsd === undefined ? {} : { costUsd: Math.round(costUsd * 1_000_000_000) / 1_000_000_000 }),
    scope: "turn",
  };
}

/** The words a turn that ended in error says: what the server gave as the kind of result. */
function turnEndOf(
  resultType: NonNullable<NotificationSessionEventTurnCompleted["payload"]>["resultType"] | undefined,
  response: string,
  usage: TurnUsage | undefined,
): TurnEnd {
  const withUsage = usage === undefined ? {} : { usage };
  switch (resultType) {
    // A turn that says nothing of its result ended as turns do.
    case undefined:
    case "success":
      return { outcome: "completed", response, ...withUsage };
    // A stopped turn is a normal end of ZCode's, reported as a completion.
    case "cancelled":
      return { outcome: "cancelled", response, ...withUsage };
    // The turn ran out of turns, budget or tool calls, or broke while it ran: its words are not an answer.
    case "error_max_budget":
      return {
        outcome: "failed",
        response: "",
        error: `the turn ended with ${resultType}`,
        // ZCode's own turn report named the error it ended with: the turn is settled.
        failure: turnFailure("quota", { code: resultType, delivery: "delivered" }),
        ...withUsage,
      };
    case "error_max_turns":
    case "error_during_execution":
    case "error_max_tool_calls":
      return {
        outcome: "failed",
        response: "",
        error: `the turn ended with ${resultType}`,
        // ZCode's own turn report named the error it ended with: the turn is settled.
        failure: turnFailure("harness", { code: resultType, delivery: "delivered" }),
        ...withUsage,
      };
    default:
      return assertNever(resultType, "turn result type");
  }
}

const COMPACTION_DONE_STATUSES = new Set(["completed", "succeeded", "success", "done", "finished"]);
const SUBAGENT_FINISHED_STATUSES = new Set(["completed", "failed", "cancelled", "canceled", "error", "finished", "stopped"]);

/** Extract step-level token and cost usage from a `part.started` / `part.upserted` `step-finish` event. */
export function extractZcodeStepUsage(event: SessionEvent): ZcodeStepUsage | undefined {
  if (event.type !== "part.started" && event.type !== "part.upserted") return undefined;
  const part = event.payload?.part;
  if (part?.type !== "step-finish") return undefined;
  return {
    partId: part.partId,
    input: nonnegIntOf(part.tokens.input) ?? 0,
    output: nonnegIntOf(part.tokens.output) ?? 0,
    thought: nonnegIntOf(part.tokens.reasoning) ?? 0,
    cachedRead: nonnegIntOf(part.tokens.cache.read) ?? 0,
    cachedWrite: nonnegIntOf(part.tokens.cache.write) ?? 0,
    total: nonnegIntOf(part.tokens.total),
    costUsd: nonnegNumOf(part.cost) ?? 0,
  };
}

/** Extract a completed compaction notice from `compaction` or `timeline(context_compaction)` part events. */
export function extractZcodeCompaction(event: SessionEvent): ZcodeCompactionNotice | undefined {
  if (event.type !== "part.started" && event.type !== "part.upserted") return undefined;
  const part = event.payload?.part;
  if (part?.type === "compaction") {
    const meta = isPlainRecord(part.metadata) ? part.metadata : undefined;
    const summary = nonEmptyStringOf(meta?.["summary"]);
    const tokensBefore = nonnegIntOf(meta?.["tokensBefore"]) ?? nonnegIntOf(meta?.["preCompactTokenCount"]);
    const tokensAfter =
      nonnegIntOf(meta?.["tokensAfter"]) ??
      nonnegIntOf(meta?.["truePostCompactTokenCount"]) ??
      nonnegIntOf(meta?.["postCompactTokenCount"]);
    const trigger: CompactionTrigger = part.reason?.toLowerCase().includes("overflow")
      ? "overflow"
      : part.auto
        ? "auto"
        : "manual";
    return {
      key: part.partId,
      trigger,
      ...(summary === undefined ? {} : { summary }),
      ...(tokensBefore === undefined ? {} : { tokensBefore }),
      ...(tokensAfter === undefined ? {} : { tokensAfter }),
    };
  }
  if (part?.type === "timeline" && part.timelineType === "context_compaction") {
    const status = part.status?.trim().toLowerCase();
    const finished = status === undefined || status === "" || COMPACTION_DONE_STATUSES.has(status);
    if (!finished) return undefined;
    const trigger: CompactionTrigger =
      part.trigger === "manual"
        ? "manual"
        : part.trigger === "reactive" ||
            part.compactReason?.toLowerCase().includes("overflow") ||
            part.reason?.toLowerCase().includes("overflow")
          ? "overflow"
          : "auto";
    const tokensBefore = nonnegIntOf(part.preCompactTokenCount);
    const tokensAfter = nonnegIntOf(part.truePostCompactTokenCount) ?? nonnegIntOf(part.postCompactTokenCount);
    const key = part.operationId !== undefined && part.operationId !== "" ? part.operationId : part.partId;
    return {
      key,
      trigger,
      ...(tokensBefore === undefined ? {} : { tokensBefore }),
      ...(tokensAfter === undefined ? {} : { tokensAfter }),
    };
  }
  return undefined;
}

/** Extract a subagent lifecycle notice from a `part.started` / `part.upserted` `subagent` part event. */
export function extractZcodeSubagent(event: SessionEvent): ZcodeSubagentNotice | undefined {
  if (event.type !== "part.started" && event.type !== "part.upserted") return undefined;
  const part = event.payload?.part;
  if (part?.type !== "subagent") return undefined;
  const raw = part as Record<string, unknown>;
  const rawStatus = nonEmptyStringOf(raw["status"]);
  const normalizedStatus = rawStatus?.toLowerCase();
  const phase: SubagentPhase =
    normalizedStatus !== undefined && SUBAGENT_FINISHED_STATUSES.has(normalizedStatus)
      ? "finished"
      : event.type === "part.started"
        ? "started"
        : "updated";
  const childId =
    nonEmptyStringOf(raw["childSessionId"]) ??
    nonEmptyStringOf(raw["subagentSessionId"]) ??
    part.partId;
  const parentCallId = nonEmptyStringOf(raw["parentCallId"]) ?? nonEmptyStringOf(raw["toolCallId"]);
  return {
    childId,
    phase,
    ...(parentCallId === undefined ? {} : { parentCallId }),
    role: part.agent,
    ...(rawStatus === undefined ? (phase === "started" ? { status: "running" } : {}) : { status: rawStatus }),
  };
}

/** Extract a structured tool call or result notice from ZCode `part` (`tool`) or `tool.updated` events. */
export function extractZcodeTool(event: SessionEvent): ZcodeToolNotice | undefined {
  if (event.type === "part.started" || event.type === "part.upserted") {
    const part = event.payload?.part;
    if (part?.type !== "tool") return undefined;
    const shape = zcodeToolShape(part.tool, part.state.input);
    const input = optionalJsonOf(part.state.input);
    const phase: ZcodeToolNotice["phase"] =
      part.state.status === "completed"
        ? "completed"
        : part.state.status === "error"
          ? "error"
          : part.state.status === "running"
            ? "started"
            : "pending";
    const output =
      part.state.status === "completed"
        ? optionalJsonOf(part.state.output)
        : part.state.status === "error"
          ? optionalJsonOf(part.state.error)
          : undefined;
    return {
      callId: part.callId,
      name: part.tool,
      category: shape.category,
      ...(shape.target === undefined ? {} : { target: shape.target }),
      ...(shape.paths === undefined ? {} : { paths: shape.paths }),
      ...(input === undefined ? {} : { input }),
      phase,
      ...(output === undefined ? {} : { output }),
      detail: event.type,
    };
  }
  if (event.type === "tool.updated" && event.payload !== undefined && "toolCallId" in event.payload && "toolName" in event.payload) {
    const payload = event.payload as Record<string, unknown>;
    const callId = nonEmptyStringOf(payload["toolCallId"]);
    const name = nonEmptyStringOf(payload["toolName"]);
    const kind = nonEmptyStringOf(payload["kind"]);
    if (callId === undefined || name === undefined || kind === undefined) return undefined;
    if (kind === "scheduled" || kind === "started") {
      const rawInput = payload["input"];
      const shape = zcodeToolShape(name, rawInput);
      const input = optionalJsonOf(rawInput);
      return {
        callId,
        name,
        category: shape.category,
        ...(shape.target === undefined ? {} : { target: shape.target }),
        ...(shape.paths === undefined ? {} : { paths: shape.paths }),
        ...(input === undefined ? {} : { input }),
        phase: "started",
        detail: event.type,
      };
    }
    if (kind === "result" || kind === "error") {
      const shape = zcodeToolShape(name, undefined);
      const output = optionalJsonOf(kind === "result" ? (payload["output"] ?? payload["result"]) : payload["error"]);
      return {
        callId,
        name,
        category: shape.category,
        phase: kind === "result" ? "completed" : "error",
        ...(output === undefined ? {} : { output }),
        detail: event.type,
      };
    }
  }
  return undefined;
}

/** What a session event comes to. The event of a subagent is told apart by the caller, which knows the session. */
export function sessionEventAction(event: SessionEvent): EventAction {
  const sign: EventAction = { do: "activity", detail: event.type };
  switch (event.type) {
    case "turn.completed":
      return {
        do: "end-turn",
        end: turnEndOf(event.payload?.resultType, event.payload?.response ?? "", extractZcodeTurnUsage(event.payload)),
      };
    case "turn.failed":
      // The server reported the turn as failed itself: it ran and it is over.
      return { do: "end-turn", end: { outcome: "failed", response: "", error: event.payload?.error.message ?? "the turn failed", failure: deliveredFailure(zcodeTurnFailure(event.payload?.error)) } };
    // The server says it no longer waits for a request when it resolves it, by whom or why: that is all niwa sees of a cancel.
    case "permission.resolved":
      return { do: "stop-asking", requestId: event.payload?.requestId, toolCallId: event.payload?.toolCallId, detail: event.type };
    case "userInput.resolved":
      return { do: "stop-asking", requestId: event.payload?.requestId, toolCallId: undefined, detail: event.type };
    // The rest are signs of life. The request a `*.requested` event announces comes as a request of its own, which is answered there.
    case "part.started":
    case "part.upserted": {
      const part = event.payload?.part;
      if (part?.type === "tool") return { do: "activity", detail: event.type, tool: part.tool };
      if (part?.type === "compaction") return { do: "activity", detail: "compaction" };
      if (part?.type === "timeline" && part.timelineType === "context_compaction") {
        return { do: "activity", detail: part.status !== undefined && part.status !== "" ? `compaction:${part.status}` : "compaction" };
      }
      return sign;
    }
    case "tool.updated": {
      const tool = event.payload !== undefined && "toolName" in event.payload ? event.payload.toolName : undefined;
      return tool !== undefined && tool !== "" ? { do: "activity", detail: event.type, tool } : sign;
    }
    case "permission.requested": {
      const tool = event.payload?.toolName;
      return tool !== undefined && tool !== "" ? { do: "activity", detail: event.type, tool } : sign;
    }
    case "session.created":
    case "session.resumed":
    case "session.updated":
    case "session.titleUpdated":
    case "session.closed":
    case "turn.started":
    case "turn.steerQueued":
    case "turn.steerDrained":
    case "message.upserted":
    case "message.removed":
    case "part.delta":
    case "part.removed":
    case "model.streaming":
    case "userInput.requested":
    case "checkpoint.created":
    case "rewind.triggered":
    case "streamRecovery.updated":
      return sign;
    default:
      return assertNever(event, "session event");
  }
}

/** What a notification comes to. */
export function notificationAction(notification: Notification): EventAction {
  switch (notification.method) {
    case "session/event":
      return sessionEventAction(notification.params);
    case "process/mcpTelemetry":
      return { do: "mcp-telemetry", telemetry: notification.params };
    // The rest are not about a turn: the state of the process and the host's own views of it. A turn is seen by its events.
    case "state.updated": // a patch of the state the host mirrors
    case "session/lifecycle/changed": // the runtime of the session starting, stopping: the calls that wait for it say it
    case "startup/pluginsDegraded": // plugins that did not start in time: the session does not need them
    case "startup/storageState": // progress of the database migration before the session exists
    case "interaction/providerRuntimeHeadersCancelled": // the end of a refresh of provider headers niwa never took up
    case "process/mcpResourceSamples": // the host's resource view
    case "process/toolExecResource": // the host's resource view
    case "plugins/operationProgress": // the plugin manager's progress, of an operation niwa did not start
    case "process/resourceSample": // the host's resource view
    case "process/networkRequests": // the host's network capture
    case "computer-use/operation-event": // the host's computer-use hints
      return { do: "ignore" };
    default:
      return assertNever(notification, "notification");
  }
}

/** What the control side needs to know of its session to answer a request. */
export interface RequestContext {
  /** Whether a question goes to someone. A session with none has the server answer its questions itself, after a countdown. */
  readonly asksQuestions: boolean;
}

/** What goes back to a request: the answer ZCode takes for its method, or the empty one for a method it does not know. */
export type Answered = RequestAnswer<RequestMethod> | Readonly<Record<string, never>>;

/** What the control side does with a request: ZCode waits for every one of them, or its turn waits forever. */
export type RequestAction =
  | { readonly do: "answer"; readonly result: Answered }
  /** A JSON-RPC error: niwa does not serve this. */
  | { readonly do: "error"; readonly code: number; readonly message: string }
  /** A question for whoever answers for the session. */
  | { readonly do: "permission"; readonly params: RequestPermissionParams }
  | { readonly do: "user-input"; readonly params: RequestUserInputParams };

/** JSON-RPC's "method not found": what a request niwa does not serve is answered with. */
const NOT_SERVED = -32601;
const refuse = (method: string): RequestAction => ({ do: "error", code: NOT_SERVED, message: `niwa does not serve ${method}` });

/** What a permission request the client could not read is answered with: no leave. */
const PERMISSION_UNREADABLE = { decision: "deny", reason: "niwa could not read this permission request" } satisfies RequestAnswer<"interaction/requestPermission">;

/** What a user input request the client could not read is answered with: declined. */
const INPUT_UNREADABLE = { action: "decline", reason: "niwa could not read this question" } satisfies RequestAnswer<"interaction/requestUserInput">;

/** What a request with no value to configure (or an unknown method) is answered with: an empty object. */
const EMPTY: Answered = {};

/** What a request of ZCode comes to; `undefined` stands for a method the snapshot does not know. */
export function requestAction(request: ServerRequest | undefined, context: RequestContext): RequestAction {
  if (request === undefined) return { do: "answer", result: EMPTY };
  switch (request.method) {
    case "session/readReplyLanguage":
      // ZCode asks the host for a preferred reply language; niwa leaves the default unset.
      return { do: "answer", result: EMPTY };
    case "session/requestRuntimePreferences":
      return {
        do: "answer",
        result: {
          nativeSearchEnhancementsEnabled: false,
          memoryEnabled: false,
          // The server answers a question on its own after a countdown: a session whose questions are asked of someone gets no such answer.
          askUserQuestionAutoResolutionEnabled: !context.asksQuestions,
          modelContextBudgetStrategy: "preflight-v1",
        } satisfies RequestAnswer<"session/requestRuntimePreferences">,
      };
    case "interaction/requestPermission":
      return request.params === undefined ? { do: "answer", result: PERMISSION_UNREADABLE } : { do: "permission", params: request.params };
    case "interaction/requestUserInput":
      return request.params === undefined ? { do: "answer", result: INPUT_UNREADABLE } : { do: "user-input", params: request.params };
    // niwa holds no credentials of ZCode's account: each of these is told so in the words its own answer has.
    case "interaction/requestProviderRuntimeHeaders":
      return { do: "answer", result: { headersApplied: false } satisfies RequestAnswer<"interaction/requestProviderRuntimeHeaders"> };
    case "interaction/requestOfficialMcpAuthHeaders":
      return { do: "answer", result: { ok: false, reason: "official_auth_unavailable" } satisfies RequestAnswer<"interaction/requestOfficialMcpAuthHeaders"> };
    case "interaction/requestCredentialCipher":
      return request.params === undefined
        ? refuse(request.method)
        : {
            do: "answer",
            result: {
              requestId: request.params.requestId,
              result: { ok: false, error: { code: "unavailable", message: "niwa holds no credential cipher" } },
            } satisfies RequestAnswer<"interaction/requestCredentialCipher">,
          };
    // No browser is attached to a session niwa drives: an empty list says so, and a command has nowhere to go.
    case "interaction/browserList":
      return { do: "answer", result: { browsers: [] } satisfies RequestAnswer<"interaction/browserList"> };
    case "interaction/browserExecute":
      return refuse(request.method);
    // The host's own services: niwa is not a host. The app-control intents are only offered to a session whose
    // runtime preferences ask for them (`appControlEnabled`), and a bot's channel and topic resources are the host's.
    case "subagents/readRuntimeConfig":
    case "bot/channel/reply":
    case "topic/resource/read":
    case "appControl/listProjects":
    case "appControl/listSessions":
    case "appControl/readSession":
    case "appControl/createSession":
    case "appControl/forkSession":
    case "appControl/sendToSession":
    case "appControl/waitSessions":
    case "appControl/interruptSession":
    case "appControl/renameSession":
    case "appControl/openSession":
    case "appControl/setSessionArchived":
    case "appControl/setSessionPinned":
    case "appControl/cancel":
      return refuse(request.method);
    case "topic/resource/cancel":
      return { do: "answer", result: { cancelled: false } satisfies RequestAnswer<"topic/resource/cancel"> };
    default:
      return assertNever(request, "request");
  }
}
