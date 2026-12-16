/**
 * Turn failure classification for OpenCode's ACP server (`opencode acp`).
 */

import { ACP_AUTH_REQUIRED, acpRpcFailure, acpStopFailure } from "@niwa-labs/acp";
import type { RpcOutcome } from "@niwa-labs/acp";
import { classifyHttpStatus, classifyStructuredError, turnFailure } from "@niwa-labs/harness";
import type { TurnFailure } from "@niwa-labs/harness";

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

function classifyDiagnostic(text: string): TurnFailure | undefined {
  const detail = text.trim();
  if (detail === "") return undefined;

  if (
    /\bopencode auth login\b/i.test(detail) ||
    /\b(?:authentication required|authentication failed|invalid api key|unauthorized|missing api key)\b/i.test(detail)
  ) {
    return turnFailure("auth", { code: "auth" });
  }
  if (
    /\b(?:insufficient[\s_-]+(?:balance|quota|credits?)|quota[\s_-]+(?:exceeded|exhausted)|billing)\b/i.test(detail)
  ) {
    return turnFailure("quota", { code: "quota" });
  }
  if (/\b(?:http\s*)?(?:503|529)\b|\b(?:overloaded|service unavailable)\b/i.test(detail)) {
    return turnFailure("overloaded", { code: "overloaded" });
  }
  if (/\b(?:http\s*)?429\b|\b(?:rate[\s_-]+limit(?:ed|[\s_-]+(?:reached|exceeded))?|too many requests)\b/i.test(detail)) {
    return turnFailure("rate-limit", { code: "rate_limited" });
  }
  if (
    /\b(?:context[\s_-]+(?:length|window)[\s_-]+exceeded|context_overflow|maximum context length|payload too large|request too large)\b/i.test(
      detail,
    )
  ) {
    return turnFailure("context-limit", { code: "context_limit" });
  }
  if (/\b(?:sandbox[\s_-]+(?:denied|refused|violation|blocked)|spawn eperm|operation not permitted)\b/i.test(detail)) {
    return turnFailure("box-refused", { code: "box_refused" });
  }
  if (/\b(?:econnreset|etimedout|connection reset|socket hang up)\b/i.test(detail)) {
    return turnFailure("transient", { code: "transient" });
  }
  if (/\b(?:model not found|provider not found)\b/i.test(detail)) {
    return turnFailure("provider", { code: "provider" });
  }
  return undefined;
}

/** Map a failed OpenCode ACP `session/prompt` RPC outcome into a structured `TurnFailure`. */
export function opencodeRpcFailure(outcome: Extract<RpcOutcome, { ok: false }>, stderr?: string): TurnFailure {
  if (outcome.code === ACP_AUTH_REQUIRED) {
    return turnFailure("auth", { code: `acp:${ACP_AUTH_REQUIRED}` });
  }

  const fallbackCode = outcome.code !== undefined ? `acp:${outcome.code}` : undefined;
  if (isRecord(outcome.data)) {
    const status = outcome.data["status"] ?? outcome.data["statusCode"] ?? outcome.data["http_status"];
    if (typeof status === "number" && Number.isInteger(status)) {
      const classified = classifyHttpStatus(status, {
        retryAfterMs: readRetryAfterMs(outcome.data),
        code: `http:${status}`,
      });
      if (classified !== undefined) return classified;
    }
    const structured = classifyStructuredError(outcome.data, fallbackCode);
    if (structured !== undefined) return structured;
  }

  const dataText = detailTextOf(outcome.data);
  const combined = [outcome.error, dataText].filter((part): part is string => Boolean(part)).join("\n");
  const fromDiag = classifyDiagnostic(combined);
  if (fromDiag !== undefined) return fromDiag;

  if (outcome.code === undefined) {
    if (outcome.timedOut === true) return turnFailure("transient", { code: "timeout" });
    if (stderr && /\b(?:sandbox|operation not permitted|eperm)\b/i.test(stderr)) {
      return turnFailure("box-refused", { code: "box_refused" });
    }
    return turnFailure("transient", { code: "transport" });
  }

  return acpRpcFailure(outcome);
}

/** Map a failed OpenCode ACP turn (non-completion `stopReason` or RPC failure) into a `TurnFailure`. */
export function opencodeTurnFailure(
  outcome: RpcOutcome,
  stopReason: string | undefined,
  stderr?: string,
): TurnFailure {
  return outcome.ok ? acpStopFailure(stopReason) : opencodeRpcFailure(outcome, stderr);
}
