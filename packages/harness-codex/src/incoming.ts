/**
 * What a notification of `codex app-server` means to the session that reads it.
 *
 * Every notification the schemas know, and every item an `item/*` notification carries, is
 * mapped here on purpose: to the start or the end of a turn, to something the control side
 * remembers, or to a sign of life. What says nothing about the work of the session is ignored, and
 * the reason is written where it is ignored. The switches end in `assertNever`, so a variant that
 * the next generation of the schemas adds does not compile until it is given a meaning.
 */

import { z } from "zod";

import { assertNever, optionalJsonOf } from "@niwa-labs/core";
import type { JsonValue } from "@niwa-labs/core";
import { classifyHttpStatus, classifyStructuredError, deliveredFailure, turnFailure } from "@niwa-labs/harness";
import type { McpServerState, SubagentPhase, ToolCategory, TurnFailure, TurnUsage } from "@niwa-labs/harness";

import type {
  RateLimitReachedType,
  RateLimitSnapshot,
  RequestId,
  ServerNotification,
  ThreadItem,
  ThreadTokenUsage,
  TokenUsageBreakdown,
} from "./protocol/generated/app-server.ts";
import { RateLimitReachedTypeSchema } from "./protocol/generated/app-server.ts";
import { codexToolShape } from "./tools.ts";

/** A turn as it ended: Codex's id of it when it gave one, the status Codex gave it, the reason when it gave one, and its structured failure when it failed or stopped. */
export interface EndedTurn {
  readonly id: string | undefined;
  readonly status: string;
  readonly message: string | undefined;
  readonly failure?: TurnFailure;
}

const HTTP_ERROR_VARIANTS = [
  "httpConnectionFailed",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
  "responseTooManyFailedAttempts",
] as const;

/** Map Codex's `turn/completed` status and `codexErrorInfo` into a structured TurnFailure. */
export function codexTurnFailure(
  status: string | undefined,
  error: { readonly codexErrorInfo?: unknown } | null | undefined,
): TurnFailure | undefined {
  if (status === "completed") return undefined;
  if (status === "interrupted") return turnFailure("harness", { code: "interrupted" });
  if (status !== "failed") return undefined;

  const info = error?.codexErrorInfo;
  if (typeof info === "string") {
    switch (info) {
      case "rateLimitExceeded":
        return turnFailure("rate-limit", { code: info });
      case "serverOverloaded":
      case "policyCapacityUnavailable":
      case "internalServerError":
        return turnFailure("overloaded", { code: info });
      case "usageLimitExceeded":
      case "sessionBudgetExceeded":
      case "apiKeySpendLimitExceeded":
      case "projectSpendLimitExceeded":
      case "organizationSpendLimitExceeded":
        return turnFailure("quota", { code: info });
      case "unauthorized":
        return turnFailure("auth", { code: info });
      case "contextWindowExceeded":
        return turnFailure("context-limit", { code: info });
      case "modelNotFound":
      case "badRequest":
      case "flexUnavailable":
      case "cyberPolicy":
      case "bioPolicy":
      case "misalignmentPolicyViolation":
        return turnFailure("provider", { code: info });
      case "sandboxError":
      case "tooManyDenials":
      case "threadRollbackFailed":
      case "inferenceHookDenied":
      case "other":
      default:
        return turnFailure("harness", { code: info });
    }
  }
  if (typeof info === "object" && info !== null && !Array.isArray(info)) {
    const record = info as Record<string, unknown>;
    for (const key of HTTP_ERROR_VARIANTS) {
      if (!Object.hasOwn(record, key)) continue;
      const details = record[key];
      const httpStatusCode =
        typeof details === "object" && details !== null && !Array.isArray(details)
          ? (details as Record<string, unknown>)["httpStatusCode"]
          : undefined;
      if (typeof httpStatusCode === "number" && Number.isInteger(httpStatusCode)) {
        return classifyHttpStatus(httpStatusCode, { code: `${key}:${httpStatusCode}` }) ?? turnFailure("provider", { code: key });
      }
      return turnFailure("provider", { code: key });
    }
    if (Object.hasOwn(record, "activeTurnNotSteerable")) {
      return turnFailure("harness", { code: "activeTurnNotSteerable" });
    }
    return classifyStructuredError(info) ?? turnFailure("harness");
  }
  return turnFailure("harness");
}

/** One subagent lifecycle event extracted from a Codex `collabAgentToolCall` item. */
export interface SubagentSign {
  readonly phase: SubagentPhase;
  readonly childId: string;
  readonly parentCallId?: string;
  readonly role?: string;
  readonly status?: string;
}

/** Normalized rate-limit window from Codex `account/rateLimits/updated` (`resetsAtSec` stays in protocol Unix seconds). */
export interface CodexRateLimitWindow {
  readonly usedPercent: number;
  readonly resetsAtSec?: number;
  readonly windowDurationMins?: number;
}

/** Normalized spend-control limit from Codex `account/rateLimits/updated` (`resetsAtSec` stays in protocol Unix seconds). */
export interface CodexSpendControlLimit {
  readonly limit: string;
  readonly used: string;
  readonly remainingPercent: number;
  readonly resetsAtSec: number;
}

/** Typed internal representation of Codex `account/rateLimits/updated` payload. */
export interface CodexRateLimitSnapshot {
  readonly limitId?: string;
  readonly limitName?: string;
  readonly normalModelSlug?: string;
  readonly planType?: string;
  readonly primary?: CodexRateLimitWindow;
  readonly secondary?: CodexRateLimitWindow;
  readonly individualLimit?: CodexSpendControlLimit;
  readonly spendControlReached?: boolean;
  readonly rateLimitReachedType?: RateLimitReachedType;
}

/** What the control side does with a notification. */
export type Incoming =
  | { readonly kind: "turn-started"; readonly turnId: string }
  | { readonly kind: "turn-ended"; readonly turn: EndedTurn }
  /** An item that changes files was announced: an approval of it names no path, so the paths are kept. */
  | { readonly kind: "file-change"; readonly detail: string; readonly itemId: string; readonly paths: readonly string[] }
  /** A tool call started inside a turn. */
  | {
      readonly kind: "tool-call";
      readonly detail: string;
      readonly callId?: string;
      readonly name: string;
      readonly category: ToolCategory;
      readonly target?: string;
      readonly paths?: readonly string[];
      readonly input?: JsonValue;
    }
  /** A tool call completed inside a turn. */
  | {
      readonly kind: "tool-result";
      readonly detail: string;
      readonly callId?: string;
      readonly name?: string;
      readonly category?: ToolCategory;
      readonly ok?: boolean;
      readonly output?: JsonValue;
    }
  /** The final answer of the turn, as it stands. */
  | { readonly kind: "answer"; readonly detail: string; readonly text: string; readonly turnId?: string }
  /** Token usage reported for a turn (`thread/tokenUsage/updated`). */
  | { readonly kind: "usage"; readonly detail: string; readonly turnId: string; readonly usage: TurnUsage }
  /** Context compaction occurred (`thread/compacted`). */
  | { readonly kind: "compacted"; readonly detail: string }
  /** Subagent lifecycle events extracted from `collabAgentToolCall`. */
  | { readonly kind: "subagent"; readonly detail: string; readonly events: readonly SubagentSign[] }
  /** MCP server startup status update (`mcpServer/startupStatus/updated`). */
  | {
      readonly kind: "mcp-status";
      readonly detail: string;
      readonly server: string;
      readonly status: McpServerState;
      readonly error?: string;
      readonly reason?: string;
    }
  /** Account rate-limit snapshot (`account/rateLimits/updated`). */
  | {
      readonly kind: "rate-limits";
      readonly detail: string;
      readonly snapshot: CodexRateLimitSnapshot;
      readonly emittedAtMs?: number;
    }
  /** Account auth or plan change (`account/updated`, `account/login/completed`, `account/gatewayOAuth/changed`). */
  | {
      readonly kind: "auth-changed";
      readonly detail: string;
      readonly authMode?: string | null;
      readonly planType?: string | null;
    }
  /** Codex answered a request of its own, or stopped waiting for it: nobody waits for an answer any more. */
  | { readonly kind: "request-resolved"; readonly detail: string; readonly requestId: RequestId }
  /** Codex moved the turn to another model: the model the session runs from now on. */
  | { readonly kind: "rerouted"; readonly detail: string; readonly toModel: string }
  /** The session is at work: nothing to keep, only a sign of life. */
  | { readonly kind: "sign"; readonly detail: string }
  /** Not about the work of this session. */
  | { readonly kind: "ignored" };

const IGNORED: Incoming = { kind: "ignored" };

function sign(detail: string): Incoming {
  return { kind: "sign", detail };
}

function nonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
}

function posInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
}

function hasTokens(breakdown: TokenUsageBreakdown | undefined): boolean {
  if (breakdown === undefined) return false;
  return breakdown.totalTokens > 0 || breakdown.inputTokens > 0 || breakdown.outputTokens > 0;
}

function codexTurnUsage(tokenUsage: ThreadTokenUsage): TurnUsage {
  const useTotal = hasTokens(tokenUsage.total) || !hasTokens(tokenUsage.last);
  const breakdown = useTotal ? tokenUsage.total : tokenUsage.last;
  const input = nonNegInt(breakdown.inputTokens) ?? 0;
  const output = nonNegInt(breakdown.outputTokens) ?? 0;
  const cachedRead = nonNegInt(breakdown.cachedInputTokens);
  const cachedWrite = nonNegInt(breakdown.cacheWriteInputTokens);
  const thought = nonNegInt(breakdown.reasoningOutputTokens);
  const total = nonNegInt(breakdown.totalTokens);
  const contextWindow = posInt(tokenUsage.modelContextWindow);
  return {
    input,
    output,
    ...(cachedRead !== undefined && cachedRead > 0 ? { cachedRead } : {}),
    ...(cachedWrite !== undefined && cachedWrite > 0 ? { cachedWrite } : {}),
    ...(thought !== undefined && thought > 0 ? { thought } : {}),
    ...(total === undefined ? {} : { total }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    scope: useTotal ? "cumulative" : "turn",
  };
}

const TERMINAL_AGENT_STATUSES = new Set(["completed", "errored", "shutdown", "interrupted", "notFound", "failed"]);

function collabPhaseOf(
  method: "item/started" | "item/completed",
  tool: string | undefined,
  itemStatus: string | undefined,
  agentStatus: string | undefined,
): SubagentPhase {
  if (agentStatus !== undefined && TERMINAL_AGENT_STATUSES.has(agentStatus)) return "finished";
  if (tool === "spawnAgent") {
    if (itemStatus === "failed" || itemStatus === "interrupted") return "finished";
    return "started";
  }
  if (tool === "closeAgent" && method === "item/completed") return "finished";
  if (agentStatus === "pendingInit") return "started";
  if (agentStatus === undefined && method === "item/completed" && itemStatus !== undefined && TERMINAL_AGENT_STATUSES.has(itemStatus)) {
    return "finished";
  }
  return method === "item/started" && agentStatus === undefined ? "started" : "updated";
}

function collabSubagentSigns(
  method: "item/started" | "item/completed",
  item: {
    readonly id?: string;
    readonly tool?: string;
    readonly status?: string;
    readonly receiverThreadIds?: readonly string[];
    readonly agentsStates?: Readonly<Record<string, { readonly status?: string } | undefined>>;
  },
): SubagentSign[] {
  const parentCallId = item.id !== undefined && item.id !== "" ? item.id : undefined;
  const role = item.tool !== undefined && item.tool !== "" ? item.tool : undefined;
  const childIds = new Set<string>();
  for (const id of item.receiverThreadIds ?? []) {
    if (id !== "") childIds.add(id);
  }
  for (const id of Object.keys(item.agentsStates ?? {})) {
    if (id !== "") childIds.add(id);
  }
  if (childIds.size === 0) {
    if (parentCallId === undefined) return [];
    const status = item.status !== undefined && item.status !== "" ? item.status : undefined;
    return [
      {
        phase: collabPhaseOf(method, role, status, undefined),
        childId: parentCallId,
        parentCallId,
        ...(role === undefined ? {} : { role }),
        ...(status === undefined ? {} : { status }),
      },
    ];
  }
  const events: SubagentSign[] = [];
  for (const childId of childIds) {
    const agentStatus = item.agentsStates?.[childId]?.status;
    const status = agentStatus ?? item.status;
    events.push({
      phase: collabPhaseOf(method, role, item.status, agentStatus),
      childId,
      ...(parentCallId === undefined ? {} : { parentCallId }),
      ...(role === undefined ? {} : { role }),
      ...(status !== undefined && status !== "" ? { status } : {}),
    });
  }
  return events;
}

function nonEmptyText(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function normalizeRateLimitWindow(
  window: { readonly usedPercent: number; readonly resetsAt?: number | null; readonly windowDurationMins?: number | null } | null | undefined,
): CodexRateLimitWindow | undefined {
  if (window == null || !Number.isFinite(window.usedPercent)) return undefined;
  const resetsAtSec =
    typeof window.resetsAt === "number" && Number.isFinite(window.resetsAt) ? window.resetsAt : undefined;
  const windowDurationMins =
    typeof window.windowDurationMins === "number" && Number.isFinite(window.windowDurationMins) && window.windowDurationMins > 0
      ? Math.trunc(window.windowDurationMins)
      : undefined;
  return {
    usedPercent: window.usedPercent,
    ...(resetsAtSec === undefined ? {} : { resetsAtSec }),
    ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
  };
}

function normalizeSpendControlLimit(
  individual: { readonly limit: string; readonly used: string; readonly remainingPercent: number; readonly resetsAt: number } | null | undefined,
): CodexSpendControlLimit | undefined {
  if (individual == null || !Number.isFinite(individual.remainingPercent) || !Number.isFinite(individual.resetsAt)) {
    return undefined;
  }
  return {
    limit: individual.limit,
    used: individual.used,
    remainingPercent: individual.remainingPercent,
    resetsAtSec: individual.resetsAt,
  };
}

function normalizeRateLimitSnapshot(raw: RateLimitSnapshot): CodexRateLimitSnapshot {
  const limitId = nonEmptyText(raw.limitId);
  const limitName = nonEmptyText(raw.limitName);
  const normalModelSlug = nonEmptyText(raw.normalModelSlug);
  const planType = nonEmptyText(raw.planType);
  const primary = normalizeRateLimitWindow(raw.primary);
  const secondary = normalizeRateLimitWindow(raw.secondary);
  const individualLimit = normalizeSpendControlLimit(raw.individualLimit);
  const spendControlReached = typeof raw.spendControlReached === "boolean" ? raw.spendControlReached : undefined;
  const rateLimitReachedType = raw.rateLimitReachedType ?? undefined;
  return {
    ...(limitId === undefined ? {} : { limitId }),
    ...(limitName === undefined ? {} : { limitName }),
    ...(normalModelSlug === undefined ? {} : { normalModelSlug }),
    ...(planType === undefined ? {} : { planType }),
    ...(primary === undefined ? {} : { primary }),
    ...(secondary === undefined ? {} : { secondary }),
    ...(individualLimit === undefined ? {} : { individualLimit }),
    ...(spendControlReached === undefined ? {} : { spendControlReached }),
    ...(rateLimitReachedType === undefined ? {} : { rateLimitReachedType }),
  };
}

function compactText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** The meaning of an item that was announced (`started`) or is done (`completed`). */
function incomingOfItem(method: "item/started" | "item/completed", item: ThreadItem, turnId: string): Incoming {
  const detail = `${method} ${item.type}`;
  const callId = item.id !== "" ? item.id : undefined;
  switch (item.type) {
    case "agentMessage":
      // Only the final answer of a turn is its answer: a commentary or a partial message is not.
      // An item that does not say which it is, is the answer.
      if (method === "item/completed" && (item.phase === null || item.phase === "final_answer") && item.text !== "") {
        return { kind: "answer", detail, text: item.text, turnId };
      }
      return sign(detail);
    case "fileChange":
      if (method === "item/started") {
        return { kind: "file-change", detail, itemId: item.id, paths: item.changes.map((change) => change.path) };
      }
      return {
        kind: "tool-result",
        detail,
        ...(callId === undefined ? {} : { callId }),
        name: "apply_patch",
        category: "edit",
        ok: item.status === "completed",
      };
    case "commandExecution": {
      if (method === "item/started") {
        const target = compactText(item.command);
        return {
          kind: "tool-call",
          detail,
          ...(callId === undefined ? {} : { callId }),
          name: "exec_command",
          category: "shell",
          ...(target === undefined ? {} : { target }),
        };
      }
      const output = item.aggregatedOutput != null ? item.aggregatedOutput : undefined;
      return {
        kind: "tool-result",
        detail,
        ...(callId === undefined ? {} : { callId }),
        name: "exec_command",
        category: "shell",
        ok: item.status === "completed" && (item.exitCode == null || item.exitCode === 0),
        ...(output === undefined ? {} : { output }),
      };
    }
    case "mcpToolCall": {
      const name = item.server !== "" ? `${item.server}__${item.tool}` : item.tool;
      if (method === "item/started") {
        const input = optionalJsonOf(item.arguments);
        return {
          kind: "tool-call",
          detail,
          ...(callId === undefined ? {} : { callId }),
          name,
          category: "mcp",
          ...(input === undefined ? {} : { input }),
        };
      }
      const output = optionalJsonOf(item.result ?? item.error ?? undefined);
      return {
        kind: "tool-result",
        detail,
        ...(callId === undefined ? {} : { callId }),
        name,
        category: "mcp",
        ok: item.status === "completed" && item.error == null,
        ...(output === undefined ? {} : { output }),
      };
    }
    case "dynamicToolCall": {
      const shape = codexToolShape(item.tool, item.arguments);
      if (method === "item/started") {
        const input = optionalJsonOf(item.arguments);
        return {
          kind: "tool-call",
          detail,
          ...(callId === undefined ? {} : { callId }),
          name: item.tool,
          category: shape.category,
          ...(shape.target === undefined ? {} : { target: shape.target }),
          ...(shape.paths === undefined ? {} : { paths: shape.paths }),
          ...(input === undefined ? {} : { input }),
        };
      }
      return {
        kind: "tool-result",
        detail,
        ...(callId === undefined ? {} : { callId }),
        name: item.tool,
        category: shape.category,
        ok: item.success ?? item.status === "completed",
      };
    }
    case "webSearch": {
      if (method === "item/started") {
        const target = compactText(item.query);
        return {
          kind: "tool-call",
          detail,
          ...(callId === undefined ? {} : { callId }),
          name: "web_search",
          category: "web",
          ...(target === undefined ? {} : { target }),
        };
      }
      return {
        kind: "tool-result",
        detail,
        ...(callId === undefined ? {} : { callId }),
        name: "web_search",
        category: "web",
      };
    }
    case "imageView": {
      if (method === "item/started") {
        const target = item.path !== "" ? item.path : undefined;
        return {
          kind: "tool-call",
          detail,
          ...(callId === undefined ? {} : { callId }),
          name: "view_image",
          category: "read",
          ...(target === undefined ? {} : { target }),
        };
      }
      return {
        kind: "tool-result",
        detail,
        ...(callId === undefined ? {} : { callId }),
        name: "view_image",
        category: "read",
      };
    }
    case "collabAgentToolCall": {
      const events = collabSubagentSigns(method, item);
      return events.length > 0 ? { kind: "subagent", detail, events } : sign(detail);
    }
    // The rest of the items are non-tool steps of the turn.
    case "userMessage":
    case "hookPrompt":
    case "functionCallOutput":
    case "plan":
    case "reasoning":
    case "subAgentActivity":
    case "sleep":
    case "imageGeneration":
    case "enteredReviewMode":
    case "exitedReviewMode":
    case "contextCompaction":
      return sign(detail);
    default:
      return assertNever(item, "codex thread item");
  }
}

/** The meaning of a notification the schemas read. */
export function incomingOf(notification: ServerNotification): Incoming {
  switch (notification.method) {
    case "turn/started":
      return { kind: "turn-started", turnId: notification.params.turn.id };
    case "turn/completed": {
      const { id, status, error } = notification.params.turn;
      // Codex itself reported how the turn ended: a failed or interrupted turn is settled, so
      // the prompt was delivered and its effects, if any, are final.
      const ended = codexTurnFailure(status, error);
      const failure = ended === undefined ? undefined : deliveredFailure(ended);
      return {
        kind: "turn-ended",
        turn: {
          id,
          status,
          message: error?.message,
          ...(failure === undefined ? {} : { failure }),
        },
      };
    }
    case "item/started":
    case "item/completed":
      return incomingOfItem(notification.method, notification.params.item, notification.params.turnId);
    case "serverRequest/resolved":
      return { kind: "request-resolved", detail: notification.method, requestId: notification.params.requestId };
    case "model/rerouted":
      return { kind: "rerouted", detail: notification.method, toModel: notification.params.toModel };
    case "error":
      return sign(`error: ${notification.params.error.message}`);
    case "warning":
    case "guardianWarning":
      return sign(`${notification.method}: ${notification.params.message}`);

    case "thread/tokenUsage/updated":
      return {
        kind: "usage",
        detail: notification.method,
        turnId: notification.params.turnId,
        usage: codexTurnUsage(notification.params.tokenUsage),
      };
    case "thread/compacted":
      return { kind: "compacted", detail: notification.method };

    // The thread is working, or what it did is told: each is a sign of life.
    case "thread/started":
    case "thread/status/changed":
    case "thread/closed":
    case "thread/goal/updated":
    case "thread/goal/cleared":
    case "turn/diff/updated":
    case "turn/plan/updated":
    case "hook/started":
    case "hook/completed":
    case "item/autoApprovalReview/started":
    case "item/autoApprovalReview/completed":
    case "autoApprovalReview/strictReviewRequired":
    case "item/agentMessage/delta":
    case "item/plan/delta":
    case "command/exec/outputDelta":
    case "process/outputDelta":
    case "process/exited":
    case "item/commandExecution/outputDelta":
    case "item/commandExecution/terminalInteraction":
    case "item/fileChange/outputDelta":
    case "item/fileChange/patchUpdated":
    case "item/mcpToolCall/progress":
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/summaryPartAdded":
    case "item/reasoning/textDelta":
    case "model/verification":
    case "modelProvider/authRecoveryStarted":
    case "modelProvider/authRecoveryCompleted":
    case "turn/moderationMetadata":
    case "model/safetyBuffering/updated":
    case "mcpServer/event/stream/notification":
      return sign(notification.method);

    case "mcpServer/startupStatus/updated": {
      const { name, status: rawStatus, error, failureReason } = notification.params;
      if (name === "") return sign(notification.method);
      const status: McpServerState =
        rawStatus === "starting"
          ? "pending"
          : rawStatus === "ready"
            ? "connected"
            : rawStatus === "cancelled"
              ? "disabled"
              : failureReason === "reauthenticationRequired"
                ? "needs-auth"
                : "failed";
      const cleanError = typeof error === "string" && error.trim() !== "" ? error.trim() : undefined;
      const reason =
        failureReason !== null && failureReason !== undefined
          ? failureReason
          : rawStatus === "cancelled"
            ? "cancelled"
            : undefined;
      return {
        kind: "mcp-status",
        detail: `${notification.method}:${name}:${status}`,
        server: name,
        status,
        ...(cleanError === undefined ? {} : { error: cleanError }),
        ...(reason === undefined ? {} : { reason }),
      };
    }

    // The bookkeeping of a thread, for the screens that list threads: it says nothing about the work.
    case "thread/readState/changed":
    case "thread/archived":
    case "thread/deleted":
    case "thread/unarchived":
    case "thread/reverted":
    case "thread/search/partial":
    case "thread/name/updated":
    case "thread/section/changed":
    case "thread/attachment/updated":
    case "thread/prediction/updated":
    case "thread/queue/changed":
    case "thread/settings/updated":
    case "thread/environment/connected":
    case "thread/environment/disconnected":
    case "project/changed":
    case "thread/project/updated":
      return IGNORED;

    // Account rate-limit and authentication updates tracked by the control side (never noisy signs of life).
    case "account/rateLimits/updated":
      return {
        kind: "rate-limits",
        detail: notification.method,
        snapshot: normalizeRateLimitSnapshot(notification.params.rateLimits),
        ...(notification.emittedAtMs === undefined ? {} : { emittedAtMs: notification.emittedAtMs }),
      };
    case "account/updated":
      return {
        kind: "auth-changed",
        detail: notification.method,
        authMode: notification.params.authMode ?? null,
        planType: notification.params.planType ?? null,
      };
    case "account/gatewayOAuth/changed":
      return { kind: "auth-changed", detail: notification.method };
    case "account/login/completed":
      return notification.params.success ? { kind: "auth-changed", detail: notification.method } : IGNORED;

    // The installation, the account and the machine, not the session: a sign of life of the
    // process at most, and an idle session gets them as well.
    case "skills/changed":
    case "mcpServer/oauthLogin/completed":
    case "app/list/updated":
    case "remoteControl/status/changed":
    case "externalAgentConfig/import/progress":
    case "externalAgentConfig/import/completed":
    case "fs/changed":
    case "deprecationNotice":
    case "configWarning":
    case "fuzzyFileSearch/sessionUpdated":
    case "fuzzyFileSearch/sessionCompleted":
    case "windows/worldWritableWarning":
    case "windowsSandbox/setupCompleted":
      return IGNORED;

    // A realtime (voice) conversation is a thread of its own kind; niwa starts none, so none is a turn of this session.
    case "thread/realtime/started":
    case "thread/realtime/itemAdded":
    case "thread/realtime/item/started":
    case "thread/realtime/item/transcript/delta":
    case "thread/realtime/item/completed":
    case "thread/realtime/transcript/delta":
    case "thread/realtime/transcript/done":
    case "thread/realtime/outputAudio/delta":
    case "thread/realtime/sdp":
    case "thread/realtime/error":
    case "thread/realtime/closed":
      return IGNORED;
    default:
      return assertNever(notification, "codex notification");
  }
}

/** What the books of a turn need from a notification of it that the schemas no longer read. */
const DriftedTurnSchema = z.looseObject({
  turn: z.looseObject({
    id: z.string().optional(),
    status: z.string().optional(),
    error: z.looseObject({ message: z.string().optional(), codexErrorInfo: z.unknown().nullish() }).nullish(),
  }),
});

const DriftedReroutedSchema = z.looseObject({ toModel: z.string() });

const DriftedResolvedSchema = z.looseObject({ requestId: z.union([z.string(), z.number()]) });

const DriftedBreakdownSchema = z.looseObject({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cachedInputTokens: z.number().default(0),
  cacheWriteInputTokens: z.number().default(0),
  reasoningOutputTokens: z.number().default(0),
  totalTokens: z.number().default(0),
});

const DriftedTokenUsageSchema = z.looseObject({
  turnId: z.string(),
  tokenUsage: z.looseObject({
    last: DriftedBreakdownSchema.optional(),
    total: DriftedBreakdownSchema.optional(),
    modelContextWindow: z.number().nullish(),
  }),
});

const DriftedRateLimitWindowSchema = z.looseObject({
  usedPercent: z.number(),
  resetsAt: z.number().nullish(),
  windowDurationMins: z.number().nullish(),
});

const DriftedSpendControlLimitSchema = z.looseObject({
  limit: z.string(),
  used: z.string(),
  remainingPercent: z.number(),
  resetsAt: z.number(),
});

const DriftedRateLimitsSchema = z.looseObject({
  rateLimits: z.looseObject({
    limitId: z.string().nullish(),
    limitName: z.string().nullish(),
    normalModelSlug: z.string().nullish(),
    planType: z.string().nullish(),
    primary: DriftedRateLimitWindowSchema.nullish(),
    secondary: DriftedRateLimitWindowSchema.nullish(),
    individualLimit: DriftedSpendControlLimitSchema.nullish(),
    spendControlReached: z.boolean().nullish(),
    rateLimitReachedType: z.string().nullish(),
  }),
});

const DriftedAccountUpdatedSchema = z.looseObject({
  authMode: z.string().nullish(),
  planType: z.string().nullish(),
});

const DriftedAccountLoginSchema = z.looseObject({
  success: z.boolean().optional(),
});

/** What the control side keeps of an item: the agent's words, and the paths of a change of files. */
const DriftedItemSchema = z.looseObject({
  turnId: z.string().optional(),
  item: z.looseObject({
    type: z.string(),
    id: z.string().optional(),
    text: z.string().optional(),
    phase: z.string().nullish(),
    changes: z.array(z.looseObject({ path: z.string() })).optional(),
    tool: z.string().optional(),
    status: z.string().optional(),
    receiverThreadIds: z.array(z.string()).optional(),
    agentsStates: z.record(z.string(), z.looseObject({ status: z.string().optional() })).optional(),
  }),
});

/**
 * The meaning of a notification that is not in the snapshot, as far as a turn's books need it.
 *
 * A turn that began or ended must be known to have, whatever else about the message changed: a
 * turn whose end is lost waits for its timeout. An end that cannot be read is not a success. The
 * answer of the turn and the paths of a file change are kept the same way: a field a newer Codex
 * adds to an item must not leave a turn without its answer.
 */
export function incomingOfDrifted(method: string, params: JsonValue | undefined): Incoming | undefined {
  switch (method) {
    case "turn/started": {
      const turn = DriftedTurnSchema.safeParse(params);
      return turn.success && turn.data.turn.id !== undefined ? { kind: "turn-started", turnId: turn.data.turn.id } : undefined;
    }
    case "turn/completed": {
      const turn = DriftedTurnSchema.safeParse(params);
      const read = turn.success ? turn.data.turn : undefined;
      // A drifted frame that still names how the turn ended is Codex's own answer for it.
      const ended = codexTurnFailure(read?.status, read?.error);
      const failure = ended === undefined ? undefined : deliveredFailure(ended);
      return {
        kind: "turn-ended",
        turn: {
          id: read?.id,
          status: read?.status ?? "was not readable",
          message: read?.error?.message,
          ...(failure === undefined ? {} : { failure }),
        },
      };
    }
    case "item/started":
    case "item/completed": {
      const read = DriftedItemSchema.safeParse(params);
      if (!read.success) return undefined;
      const { item } = read.data;
      const detail = `${method} ${item.type}`;
      if (method === "item/completed" && item.type === "agentMessage" && (item.phase == null || item.phase === "final_answer") && item.text !== undefined && item.text !== "") {
        return { kind: "answer", detail, text: item.text, ...(read.data.turnId === undefined ? {} : { turnId: read.data.turnId }) };
      }
      if (method === "item/started" && item.type === "fileChange" && item.id !== undefined && item.changes !== undefined) {
        return { kind: "file-change", detail, itemId: item.id, paths: item.changes.map((change) => change.path) };
      }
      if (item.type === "collabAgentToolCall") {
        const events = collabSubagentSigns(method, item);
        if (events.length > 0) return { kind: "subagent", detail, events };
      }
      return sign(detail);
    }
    case "thread/tokenUsage/updated": {
      const parsed = DriftedTokenUsageSchema.safeParse(params);
      if (!parsed.success) return undefined;
      const { total, last, modelContextWindow } = parsed.data.tokenUsage;
      if (total === undefined && last === undefined) return undefined;
      const fallback = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };
      return {
        kind: "usage",
        detail: method,
        turnId: parsed.data.turnId,
        usage: codexTurnUsage({ total: total ?? fallback, last: last ?? fallback, modelContextWindow }),
      };
    }
    case "thread/compacted":
      return { kind: "compacted", detail: method };
    case "model/rerouted": {
      const rerouted = DriftedReroutedSchema.safeParse(params);
      return rerouted.success ? { kind: "rerouted", detail: method, toModel: rerouted.data.toModel } : undefined;
    }
    case "serverRequest/resolved": {
      const resolved = DriftedResolvedSchema.safeParse(params);
      return resolved.success ? { kind: "request-resolved", detail: method, requestId: resolved.data.requestId } : undefined;
    }
    case "account/rateLimits/updated": {
      const parsed = DriftedRateLimitsSchema.safeParse(params);
      if (!parsed.success) return undefined;
      const raw = parsed.data.rateLimits;
      const reachedType =
        raw.rateLimitReachedType != null
          ? RateLimitReachedTypeSchema.safeParse(raw.rateLimitReachedType).data
          : undefined;
      const limitId = nonEmptyText(raw.limitId);
      const limitName = nonEmptyText(raw.limitName);
      const normalModelSlug = nonEmptyText(raw.normalModelSlug);
      const planType = nonEmptyText(raw.planType);
      const primary = normalizeRateLimitWindow(raw.primary);
      const secondary = normalizeRateLimitWindow(raw.secondary);
      const individualLimit = normalizeSpendControlLimit(raw.individualLimit);
      const spendControlReached = typeof raw.spendControlReached === "boolean" ? raw.spendControlReached : undefined;
      return {
        kind: "rate-limits",
        detail: method,
        snapshot: {
          ...(limitId === undefined ? {} : { limitId }),
          ...(limitName === undefined ? {} : { limitName }),
          ...(normalModelSlug === undefined ? {} : { normalModelSlug }),
          ...(planType === undefined ? {} : { planType }),
          ...(primary === undefined ? {} : { primary }),
          ...(secondary === undefined ? {} : { secondary }),
          ...(individualLimit === undefined ? {} : { individualLimit }),
          ...(spendControlReached === undefined ? {} : { spendControlReached }),
          ...(reachedType === undefined ? {} : { rateLimitReachedType: reachedType }),
        },
      };
    }
    case "account/updated": {
      const parsed = DriftedAccountUpdatedSchema.safeParse(params);
      return {
        kind: "auth-changed",
        detail: method,
        ...(parsed.success ? { authMode: parsed.data.authMode ?? null, planType: parsed.data.planType ?? null } : {}),
      };
    }
    case "account/gatewayOAuth/changed":
      return { kind: "auth-changed", detail: method };
    case "account/login/completed": {
      const parsed = DriftedAccountLoginSchema.safeParse(params);
      return parsed.success && parsed.data.success === false ? IGNORED : { kind: "auth-changed", detail: method };
    }
    default:
      return undefined;
  }
}
