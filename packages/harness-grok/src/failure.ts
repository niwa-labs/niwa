/**
 * Turn failure classification for Grok Build's ACP server (`xai-grok-shell`).
 *
 * Maps `xai-grok-shell/src/sampling/error.rs` JSON-RPC error codes and structured `error.data`
 * payloads into Niwa's `TurnFailure` vocabulary:
 *
 * - `-32000` (`auth_required`) -> `auth`
 * - `-32003` (`RATE_LIMITED_ERROR_CODE`) -> `quota` when carrying `subscription:free-usage-exhausted`,
 *   else `rate-limit`
 * - `error.data.error_kind` (`max_tokens_truncation` -> `context-limit`, `idle_timeout` -> `transient`)
 * - `error.data.http_status` -> `classifyHttpStatus`
 * - `error.data.salvage_cause === "context_overflow"` -> `context-limit`
 * - Exact `xai-grok-shell` user-facing error strings (`OVERLOADED_USER_MESSAGE`, empty response,
 *   subscription paywall, sandbox EPERM) when structured fields are absent.
 */

import { ACP_AUTH_REQUIRED, acpRpcFailure, acpStopFailure } from "@niwa-labs/acp";
import type { RpcOutcome } from "@niwa-labs/acp";
import { classifyHttpStatus, classifyStructuredError, turnFailure } from "@niwa-labs/harness";
import type { TurnFailure } from "@niwa-labs/harness";

/** Grok ACP JSON-RPC error code for HTTP 429 rate-limited requests (`RATE_LIMITED_ERROR_CODE`). */
export const GROK_RATE_LIMITED_CODE = -32003;

/** Grok CCP free-tier paywall code embedded in 429 detail (`FREE_USAGE_EXHAUSTED_ERROR_CODE`). */
export const FREE_USAGE_EXHAUSTED_CODE = "subscription:free-usage-exhausted";

/** Exact `xai-grok-shell` capacity overload message (`OVERLOADED_USER_MESSAGE`). */
export const GROK_OVERLOADED_MESSAGE = "Model is temporarily overloaded. Try again in a moment.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function detailTextOf(data: unknown): string | undefined {
  if (typeof data === "string") {
    const trimmed = data.trim();
    return trimmed === "" ? undefined : trimmed;
  }
  if (!isRecord(data)) return undefined;
  for (const key of ["message", "detail", "error"] as const) {
    const val = data[key];
    if (typeof val === "string" && val.trim() !== "") return val.trim();
  }
  return undefined;
}

function readRetryAfterMs(data: unknown): number | undefined {
  if (!isRecord(data)) return undefined;
  for (const key of ["retryAfterMs", "retry_after_ms", "providerRetryAfterMs"] as const) {
    const val = data[key];
    if (typeof val === "number" && Number.isFinite(val)) return Math.max(0, Math.round(val));
  }
  return undefined;
}

function classifyGrokData(data: unknown, fallbackCode?: string): TurnFailure | undefined {
  if (!isRecord(data)) return undefined;

  const errorKind = typeof data["error_kind"] === "string" ? data["error_kind"].trim().toLowerCase() : undefined;
  if (errorKind === "max_tokens_truncation") {
    return turnFailure("context-limit", { code: "max_tokens_truncation" });
  }
  if (errorKind === "idle_timeout") {
    return turnFailure("transient", { code: "idle_timeout" });
  }

  const salvageCause = typeof data["salvage_cause"] === "string" ? data["salvage_cause"].trim().toLowerCase() : undefined;
  if (salvageCause === "context_overflow") {
    return turnFailure("context-limit", { code: "context_overflow" });
  }
  if (salvageCause === "empty_continuation") {
    return turnFailure("transient", { code: "empty_continuation" });
  }

  const retryAfterMs = readRetryAfterMs(data);
  const httpStatus = data["http_status"];
  if (typeof httpStatus === "number" && Number.isInteger(httpStatus)) {
    const classified = classifyHttpStatus(httpStatus, {
      retryAfterMs,
      code: typeof data["code"] === "string" && data["code"].trim() !== "" ? data["code"].trim() : `http:${httpStatus}`,
    });
    if (classified !== undefined) return classified;
  }

  return classifyStructuredError(data, fallbackCode);
}

function classifyGrokDiagnostic(text: string): TurnFailure | undefined {
  const detail = text.trim();
  if (detail === "") return undefined;

  if (detail.includes(FREE_USAGE_EXHAUSTED_CODE) || /free grok build usage limit/i.test(detail)) {
    return turnFailure("quota", { code: FREE_USAGE_EXHAUSTED_CODE });
  }
  if (
    /\brequires a grok subscription\b/i.test(detail) ||
    /\binsufficient[\s_-]+(?:balance|quota|credits?)\b/i.test(detail) ||
    /\bquota[\s_-]+(?:exceeded|exhausted)\b/i.test(detail)
  ) {
    return turnFailure("quota", { code: "quota" });
  }
  if (
    detail === GROK_OVERLOADED_MESSAGE ||
    /\b(?:model is temporarily overloaded|overloaded_error|server overloaded|service unavailable)\b/i.test(detail)
  ) {
    return turnFailure("overloaded", { code: "overloaded" });
  }
  if (
    /\b(?:rate[\s_-]+limit(?:ed|[\s_-]+(?:reached|exceeded))?|too many requests)\b/i.test(detail)
  ) {
    return turnFailure("rate-limit", { code: "rate_limited" });
  }
  if (
    /\brun `grok login`\b/i.test(detail) ||
    /\b(?:authentication required|authentication failed|invalid api key|unauthorized|session expired)\b/i.test(detail)
  ) {
    return turnFailure("auth", { code: "auth" });
  }
  if (
    /\b(?:context[\s_-]+(?:length|window)[\s_-]+exceeded|context_overflow|maximum context length|payload too large|request too large)\b/i.test(detail)
  ) {
    return turnFailure("context-limit", { code: "context_limit" });
  }
  if (
    /\b(?:sandbox[\s_-]+(?:denied|refused|violation|blocked)|spawn eperm|operation not permitted)\b/i.test(detail)
  ) {
    return turnFailure("box-refused", { code: "box_refused" });
  }
  if (
    /(?:^|\n)empty response from model\b/i.test(detail) ||
    /(?:^|\n)http client init failed:/i.test(detail) ||
    /(?:^|\n)the model stopped responding after \d+s\b/i.test(detail)
  ) {
    return turnFailure("transient", { code: "transient" });
  }
  if (/\b(?:content[- ]safety|policy refusal|not allowed by the model allowlist)\b/i.test(detail)) {
    return turnFailure("provider", { code: "provider" });
  }

  return undefined;
}

/** Map a failed Grok ACP `session/prompt` RPC outcome into a structured TurnFailure. */
export function grokRpcFailure(outcome: Extract<RpcOutcome, { ok: false }>, stderr?: string): TurnFailure {
  if (outcome.code === ACP_AUTH_REQUIRED) {
    return turnFailure("auth", { code: `acp:${ACP_AUTH_REQUIRED}` });
  }

  const dataText = detailTextOf(outcome.data);
  const combined = [outcome.error, dataText].filter((part): part is string => Boolean(part)).join("\n");

  if (outcome.code === GROK_RATE_LIMITED_CODE) {
    if (combined.includes(FREE_USAGE_EXHAUSTED_CODE) || /free grok build usage limit/i.test(combined)) {
      return turnFailure("quota", { code: FREE_USAGE_EXHAUSTED_CODE });
    }
    return turnFailure("rate-limit", {
      retryAfterMs: readRetryAfterMs(outcome.data),
      code: `acp:${GROK_RATE_LIMITED_CODE}`,
    });
  }

  const fallbackCode = outcome.code !== undefined ? `acp:${outcome.code}` : undefined;
  if (outcome.data !== undefined) {
    const fromData = classifyGrokData(outcome.data, fallbackCode);
    if (fromData !== undefined) return fromData;
  }

  const fromDiag = classifyGrokDiagnostic(combined);
  if (fromDiag !== undefined) return fromDiag;

  if (outcome.code === undefined) {
    if (outcome.timedOut === true) {
      return turnFailure("transient", { code: "timeout" });
    }
    if (stderr && /\b(?:sandbox|operation not permitted|eperm)\b/i.test(stderr)) {
      return turnFailure("box-refused", { code: "box_refused" });
    }
    return turnFailure("transient", { code: "transport" });
  }

  if (outcome.code === -32602) {
    return turnFailure("provider", { code: "acp:-32602" });
  }

  return acpRpcFailure(outcome);
}

/** Map a failed Grok ACP turn (non-completion stopReason or RPC failure) into a TurnFailure. */
export function grokTurnFailure(
  outcome: RpcOutcome,
  stopReason: string | undefined,
  stderr?: string,
): TurnFailure {
  return outcome.ok ? acpStopFailure(stopReason) : grokRpcFailure(outcome, stderr);
}
