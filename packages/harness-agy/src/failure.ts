import { acpRpcFailure, acpStopFailure } from "@niwa-labs/acp";
import type { RpcOutcome } from "@niwa-labs/acp";
import { turnFailure } from "@niwa-labs/harness";
import type { TurnFailure } from "@niwa-labs/harness";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface AgyStructuredData {
  resourceExhausted: boolean;
  retryable?: boolean;
  retryAfterMs?: number;
}

function readAgyStructuredData(raw: unknown, depth = 0, out: AgyStructuredData = { resourceExhausted: false }): AgyStructuredData {
  if (!isRecord(raw) || depth > 2) return out;
  for (const key of ["providerErrorCode", "errorCode", "reason", "code", "status", "type"] as const) {
    const val = raw[key];
    if (typeof val === "string" && val.trim().toUpperCase() === "RESOURCE_EXHAUSTED") {
      out.resourceExhausted = true;
    }
  }
  if (out.retryable === undefined && typeof raw["retryable"] === "boolean") {
    out.retryable = raw["retryable"];
  }
  for (const key of ["retryAfterMs", "providerRetryAfterMs"] as const) {
    const val = raw[key];
    if (out.retryAfterMs === undefined && typeof val === "number" && Number.isFinite(val) && val >= 0) {
      out.retryAfterMs = val;
    }
  }
  for (const nested of ["attribution", "error", "data"] as const) {
    if (isRecord(raw[nested])) readAgyStructuredData(raw[nested], depth + 1, out);
  }
  return out;
}

/**
 * Map a failed ACP `session/prompt` RPC outcome for AGY into a conservative `TurnFailure`.
 *
 * Prefers structured ACP `error.data` (preserving structured delays and `retryable: false`).
 * Treats text-only quota messages as unverified `"quota"` with no inferred reset or sleep,
 * and never parses arbitrary numbers or dates from free text into `retryAfterMs`.
 */
export function agyRpcFailure(outcome: Extract<RpcOutcome, { ok: false }>): TurnFailure {
  const standard = acpRpcFailure(outcome);
  if (standard.kind !== "harness") return standard;

  if (outcome.data !== undefined) {
    const structured = readAgyStructuredData(outcome.data);
    if (structured.resourceExhausted) {
      return structured.retryable === false
        ? turnFailure("provider", { code: "RESOURCE_EXHAUSTED" })
        : turnFailure("rate-limit", {
            code: "RESOURCE_EXHAUSTED",
            ...(structured.retryAfterMs === undefined ? {} : { retryAfterMs: structured.retryAfterMs }),
          });
    }
  }

  if (outcome.code === -32602) return turnFailure("harness", { code: "invalid-request" });

  const message = outcome.error;
  if (/authentication required/i.test(message)) return turnFailure("auth");
  if (/response exceeded the output token limit/i.test(message)) return acpStopFailure("max_tokens");
  if (/\b(?:quota|billing|insufficient[\s_-]+credits?)\b/i.test(message)) {
    return turnFailure("quota", { code: "unverified-quota" });
  }
  if (
    /\b(?:http\s*)?429\b|\bresource_exhausted\b|\brate[\s_-]+limit(?:ed|[\s_-]+(?:exceeded|reached))\b|\btoo many requests\b/i.test(
      message,
    )
  ) {
    return turnFailure("rate-limit");
  }
  if (/\b(?:http\s*)?(?:503|529)\b|\bservice[\s_-]+unavailable\b|\boverloaded\b/i.test(message)) {
    return turnFailure("overloaded");
  }
  if (/\bconnection reset\b|\beconnreset\b|\betimedout\b|\bsocket hang up\b/i.test(message)) {
    return turnFailure("transient");
  }
  return standard;
}

export function agyTurnFailure(outcome: RpcOutcome, stopReason?: string): TurnFailure {
  return outcome.ok ? acpStopFailure(stopReason) : agyRpcFailure(outcome);
}
