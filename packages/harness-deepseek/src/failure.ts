/**
 * Turn failure classification for the DeepSeek Harness ACP bridge.
 *
 * `dsh-llm` classifies provider failures into structured `LlmFailure` codes (`RATE_LIMIT`,
 * `QUOTA`, `ACCOUNT_QUOTA`, `AUTH`, `CONTEXT_WINDOW_EXCEEDED`, `SERVER`, `STREAM_CLOSED`, etc.)
 * with optional `status` and `providerRetryAfterMs`. In `dsh 0.2.2-rc.5`, `@deepseek-ai/dsh-acp`
 * currently collapses those failures into JSON-RPC `-32603` (`Internal error: turn failed: ...`)
 * without populating `error.data`.
 *
 * This module classifies structured ACP / `dsh-llm` error data first, and falls back to exact
 * `dsh-acp` `"turn failed:"` diagnostic signatures only when `error.data` is absent, keeping
 * arbitrary internal errors as `{ kind: "harness", code: "acp:-32603" }`.
 */

import { ACP_AUTH_REQUIRED, acpRpcFailure, acpStopFailure } from "@niwa-labs/acp";
import type { RpcOutcome } from "@niwa-labs/acp";
import { classifyHttpStatus, turnFailure } from "@niwa-labs/harness";
import type { TurnFailure } from "@niwa-labs/harness";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const DSH_QUOTA_CODES = new Set([
  "QUOTA",
  "ACCOUNT_QUOTA",
]);

const DSH_AUTH_CODES = new Set([
  "AUTH",
  "ACCOUNT_SIGN_IN_REQUIRED",
  "ACCOUNT_TOKEN_INVALID",
  "INVALID_CREDENTIAL",
  "MISSING_CREDENTIAL",
]);

const DSH_RATE_LIMIT_CODES = new Set([
  "RATE_LIMIT",
]);

const DSH_OVERLOADED_CODES = new Set([
  "SERVER",
  "TIMEOUT",
  "TRANSPORT",
  "STREAM_CLOSED",
  "EMPTY_RESPONSE",
]);

const DSH_CONTEXT_LIMIT_CODES = new Set([
  "CONTEXT_WINDOW_EXCEEDED",
]);

const DSH_PROVIDER_CODES = new Set([
  "CONTENT_REFUSED",
  "INVALID_REQUEST",
  "INVALID_RESPONSE",
  "MALFORMED_RESPONSE",
  "MODEL_UNSUPPORTED",
  "UNKNOWN_MODEL",
  "UNSUPPORTED_CONTENT",
  "UNSUPPORTED_OPTION",
  "UNSUPPORTED_REASONING_EFFORT",
]);

interface DshStructuredFields {
  code?: string;
  status?: number;
  retryable?: boolean;
  retryAfterMs?: number;
}

function readDshFields(raw: unknown, depth = 0, out: DshStructuredFields = {}): DshStructuredFields {
  if (!isRecord(raw) || depth > 2) return out;
  if (out.code === undefined && typeof raw["code"] === "string" && raw["code"].trim() !== "") {
    out.code = raw["code"].trim();
  }
  for (const key of ["status", "statusCode", "httpStatusCode"] as const) {
    const value = raw[key];
    if (out.status === undefined && typeof value === "number" && Number.isInteger(value)) {
      out.status = value;
    }
  }
  if (out.retryable === undefined && typeof raw["retryable"] === "boolean") {
    out.retryable = raw["retryable"];
  }
  for (const key of ["providerRetryAfterMs", "retryAfterMs"] as const) {
    const value = raw[key];
    if (out.retryAfterMs === undefined && typeof value === "number" && Number.isFinite(value)) {
      out.retryAfterMs = value;
    }
  }
  for (const nested of ["failure", "error", "data"] as const) {
    if (isRecord(raw[nested])) readDshFields(raw[nested], depth + 1, out);
  }
  return out;
}

function classifyDshData(data: unknown, fallbackCode?: string): TurnFailure | undefined {
  const fields = readDshFields(data);
  if (fields.code === undefined && fields.status === undefined) return undefined;

  const upper = fields.code?.toUpperCase();
  if (upper !== undefined) {
    if (DSH_QUOTA_CODES.has(upper)) return turnFailure("quota", { code: fields.code });
    if (DSH_AUTH_CODES.has(upper)) return turnFailure("auth", { code: fields.code });
    if (DSH_RATE_LIMIT_CODES.has(upper)) {
      return fields.retryable === false
        ? turnFailure("provider", { code: fields.code })
        : turnFailure("rate-limit", { retryAfterMs: fields.retryAfterMs, code: fields.code });
    }
    if (DSH_OVERLOADED_CODES.has(upper)) {
      return fields.retryable === false
        ? turnFailure("provider", { code: fields.code })
        : turnFailure("overloaded", { retryAfterMs: fields.retryAfterMs, code: fields.code });
    }
    if (DSH_CONTEXT_LIMIT_CODES.has(upper)) return turnFailure("context-limit", { code: fields.code });
    if (DSH_PROVIDER_CODES.has(upper)) return turnFailure("provider", { code: fields.code });
    const httpMatch = /^HTTP_(\d{3})$/.exec(upper);
    if (httpMatch?.[1] !== undefined) {
      const classified = classifyHttpStatus(Number(httpMatch[1]), {
        retryable: fields.retryable,
        retryAfterMs: fields.retryAfterMs,
        code: fields.code,
      });
      if (classified !== undefined) return classified;
    }
  }

  if (fields.status !== undefined) {
    return classifyHttpStatus(fields.status, {
      retryable: fields.retryable,
      retryAfterMs: fields.retryAfterMs,
      code: fields.code ?? fallbackCode,
    });
  }

  return undefined;
}

const TURN_FAILED_PREFIX = /(?:^|:\s*)turn failed:\s*(.+)$/i;

/**
 * Fallback classification for `@deepseek-ai/dsh-acp` `-32603` internal errors when the bridge
 * omits `error.data` and places `LlmError.message` inside `"turn failed: <detail>"`.
 * Matches only unambiguous `dsh-llm-deepseek` and DeepSeek API diagnostic signatures.
 */
function classifyTurnFailedMessage(message: string): TurnFailure | undefined {
  const match = TURN_FAILED_PREFIX.exec(message.trim());
  const detail = match?.[1]?.trim();
  if (!detail) return undefined;

  // Exact `dsh-llm-deepseek` non-JSON HTTP error envelope: `DeepSeek Messages request failed (429)`.
  const statusMatch = /^DeepSeek Messages request failed \((\d{3})\)(?:$|[\s:.,;])/i.exec(detail);
  if (statusMatch?.[1] !== undefined) {
    const status = Number(statusMatch[1]);
    if (status >= 500 && status <= 599) {
      return turnFailure("overloaded", { code: `http:${status}` });
    }
    return classifyHttpStatus(status);
  }

  // Exact `dsh-llm-deepseek` / `dsh-llm-deepseek-account` diagnostic messages.
  if (/^Sign in to DeepSeek to use the account provider\b/i.test(detail)) {
    return turnFailure("auth", { code: "ACCOUNT_SIGN_IN_REQUIRED" });
  }
  if (/^DeepSeek refused to answer under its content safety review\b/i.test(detail)) {
    return turnFailure("provider", { code: "CONTENT_REFUSED" });
  }
  if (/^DeepSeek Messages stream ended before message_stop\b/i.test(detail)) {
    return turnFailure("overloaded", { code: "STREAM_CLOSED" });
  }
  if (/^DeepSeek Messages returned no content\b/i.test(detail)) {
    return turnFailure("overloaded", { code: "EMPTY_RESPONSE" });
  }
  if (/^DeepSeek model ".+" is not supported\b/i.test(detail)) {
    return turnFailure("provider", { code: "MODEL_UNSUPPORTED" });
  }

  // DeepSeek official API error messages surfaced verbatim by `dsh-llm-deepseek/src/transport.ts`.
  if (/\binsufficient[\s_-]+(?:balance|quota|credits?)\b/i.test(detail) || /\bquota[\s_-]+(?:exceeded|exhausted)\b/i.test(detail)) {
    return turnFailure("quota", { code: "QUOTA" });
  }
  if (/\bauthentication[\s_-]+fails?\b/i.test(detail) || /\binvalid[\s_-]+api[\s_-]+key\b/i.test(detail)) {
    return turnFailure("auth", { code: "AUTH" });
  }
  if (/\brate[\s_-]+limit(?:ed|[\s_-]+(?:reached|exceeded))?\b/i.test(detail) || /\btoo many requests\b/i.test(detail)) {
    return turnFailure("rate-limit", { code: "RATE_LIMIT" });
  }
  if (
    /\bcontext[\s_-]+(?:length|window)[\s_-]+exceeded\b/i.test(detail) ||
    /\bmaximum context length\b/i.test(detail)
  ) {
    return turnFailure("context-limit", { code: "CONTEXT_WINDOW_EXCEEDED" });
  }
  if (/\b(?:server(?:\s+is)?\s+(?:busy|overloaded)|service unavailable|overloaded_error)\b/i.test(detail)) {
    return turnFailure("overloaded", { code: "SERVER" });
  }

  return undefined;
}

/** Map a failed DeepSeek ACP `session/prompt` RPC outcome into a structured TurnFailure. */
export function deepseekRpcFailure(outcome: Extract<RpcOutcome, { ok: false }>): TurnFailure {
  if (outcome.code === ACP_AUTH_REQUIRED) {
    return turnFailure("auth", { code: `acp:${ACP_AUTH_REQUIRED}` });
  }
  if (outcome.data !== undefined) {
    const fallbackCode = outcome.code !== undefined ? `acp:${outcome.code}` : undefined;
    const fromDsh = classifyDshData(outcome.data, fallbackCode);
    if (fromDsh !== undefined) return fromDsh;
    return acpRpcFailure(outcome);
  }
  if (outcome.code === -32603) {
    const fromMessage = classifyTurnFailedMessage(outcome.error);
    if (fromMessage !== undefined) return fromMessage;
  }
  return acpRpcFailure(outcome);
}

/** Map a failed DeepSeek ACP turn (non-completion stopReason or RPC failure) into a TurnFailure. */
export function deepseekTurnFailure(
  outcome: RpcOutcome,
  stopReason: string | undefined,
): TurnFailure {
  return outcome.ok ? acpStopFailure(stopReason) : deepseekRpcFailure(outcome);
}
