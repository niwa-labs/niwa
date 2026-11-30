import type { SDKAssistantMessageError } from "@anthropic-ai/claude-agent-sdk";
import type { TurnFailure, TurnFailureKind } from "@niwa-labs/harness";

/** Structured rate-limit metadata captured from Claude SDK `rate_limit_event`. */
export interface ClaudeRateLimitSnapshot {
  readonly status?: string;
  readonly resetsAt?: number;
  readonly errorCode?: string;
  readonly overageDisabledReason?: string;
}

const CODE_MAX_LEN = 120;

// Kept self-contained with type-only external imports so `code/acp/adapter.ts`
// loads inside a boxed Claude process without requiring `@niwa-labs/harness` at runtime.
function makeFailure(
  kind: TurnFailureKind,
  options?: { readonly retryAfterMs?: number; readonly code?: string },
): TurnFailure {
  const rawDelay = options?.retryAfterMs;
  const retryAfterMs =
    rawDelay !== undefined && Number.isFinite(rawDelay) ? Math.max(0, Math.round(rawDelay)) : undefined;
  const trimmedCode = options?.code?.trim();
  const code = trimmedCode ? trimmedCode.slice(0, CODE_MAX_LEN) : undefined;
  return {
    kind,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(code === undefined ? {} : { code }),
  };
}

/** Convert Claude's `resetsAt` timestamp (Unix seconds or milliseconds) into remaining ms. */
export function retryAfterFromResetsAt(resetsAt: number | undefined, now = Date.now()): number | undefined {
  if (resetsAt === undefined || !Number.isFinite(resetsAt)) return undefined;
  const resetMs = resetsAt < 1e12 ? resetsAt * 1000 : resetsAt;
  return Math.max(0, Math.round(resetMs - now));
}

function isQuotaRateLimit(info: ClaudeRateLimitSnapshot | undefined): boolean {
  return info?.errorCode === "credits_required" || info?.overageDisabledReason === "out_of_credits";
}

/** Classify a rejected Claude `rate_limit_event` payload. */
export function claudeRateLimitFailure(
  info: ClaudeRateLimitSnapshot,
  now = Date.now(),
): TurnFailure | undefined {
  if (info.status !== "rejected") return undefined;
  if (isQuotaRateLimit(info)) {
    return makeFailure("quota", { code: info.errorCode ?? info.overageDisabledReason });
  }
  return makeFailure("rate-limit", {
    retryAfterMs: retryAfterFromResetsAt(info.resetsAt, now),
    code: "rate_limit",
  });
}

/** Classify Claude `SDKAssistantMessageError` paired with any preceding rejected `rate_limit_event`. */
export function claudeAssistantFailure(
  error: SDKAssistantMessageError,
  rateLimit?: ClaudeRateLimitSnapshot,
  now = Date.now(),
): TurnFailure {
  switch (error) {
    case "rate_limit":
      if (isQuotaRateLimit(rateLimit)) {
        return makeFailure("quota", { code: rateLimit?.errorCode ?? rateLimit?.overageDisabledReason });
      }
      return makeFailure("rate-limit", {
        retryAfterMs: retryAfterFromResetsAt(rateLimit?.resetsAt, now),
        code: "rate_limit",
      });
    case "overloaded":
    case "server_error":
      return makeFailure("overloaded", { code: error });
    case "billing_error":
    case "account_on_hold":
      return makeFailure("quota", { code: error });
    case "authentication_failed":
    case "oauth_org_not_allowed":
    case "verification_required":
    case "cloud_credential_error":
      return makeFailure("auth", { code: error });
    case "max_output_tokens":
      return makeFailure("context-limit", { code: error });
    case "invalid_request":
    case "model_not_found":
    case "unknown":
    default:
      return makeFailure("provider", { code: error });
  }
}

function singleAccessFailure(label: string): TurnFailure | undefined {
  switch (label) {
    case "not signed in":
    case "authentication rejected":
    case "host API key unavailable":
      return makeFailure("auth", { code: label });
    case "network denied":
    case "network failure":
      return makeFailure("provider", { code: label });
    default:
      return undefined;
  }
}

/** Map fixed startup/access diagnostic labels (single or comma-joined) into structured auth/provider failures. */
export function claudeAccessFailure(label: string | undefined): TurnFailure | undefined {
  if (label === undefined) return undefined;
  let providerMatch: TurnFailure | undefined;
  for (const part of label.split(",")) {
    const matched = singleAccessFailure(part.trim());
    if (matched === undefined) continue;
    if (matched.kind === "auth") return matched;
    providerMatch ??= matched;
  }
  return providerMatch;
}

function httpStatusFailure(status: number | null | undefined): TurnFailure | undefined {
  if (typeof status !== "number" || !Number.isInteger(status) || status < 400 || status > 599) return undefined;
  const code = `http:${status}`;
  if (status === 429) return makeFailure("rate-limit", { code });
  if (status === 401 || status === 403) return makeFailure("auth", { code });
  if (status === 402) return makeFailure("quota", { code });
  if (status === 503 || status === 529) return makeFailure("overloaded", { code });
  return makeFailure("provider", { code });
}

function startupFailureReason(reason: string | undefined): TurnFailure | undefined {
  if (reason === undefined || reason === "") return undefined;
  switch (reason) {
    case "gateway_signin_required":
    case "gateway_access_denied":
    case "org_verify_failed":
    case "org_pin_mismatch":
    case "org_pin_api_key_conflict":
    case "org_config_refused":
      return makeFailure("auth", { code: reason });
    case "org_config_required_unavailable":
    case "remote_settings_required_unavailable":
    case "provider_not_allowed":
      return makeFailure("provider", { code: reason });
    default:
      return makeFailure("harness", { code: reason });
  }
}

function specificTerminalFailure(reason: string | undefined): TurnFailure | undefined {
  switch (reason) {
    case "prompt_too_long":
    case "blocking_limit":
      return makeFailure("context-limit", { code: reason });
    case "budget_exhausted":
      return makeFailure("quota", { code: reason });
    case "rapid_refill_breaker":
      return makeFailure("rate-limit", { code: reason });
    default:
      return undefined;
  }
}

function fallbackTerminalFailure(reason: string | undefined): TurnFailure | undefined {
  switch (reason) {
    case "model_error":
    case "api_error":
    case "image_error":
      return makeFailure("provider", { code: reason });
    case "max_turns":
    case "structured_output_retry_exhausted":
    case "malformed_tool_use_exhausted":
    case "aborted_streaming":
    case "aborted_tools":
    case "stop_hook_prevented":
    case "hook_stopped":
    case "turn_setup_failed":
      return makeFailure("harness", { code: reason });
    default:
      return undefined;
  }
}

function stopReasonFailure(stopReason: string | null | undefined): TurnFailure | undefined {
  switch (stopReason) {
    case "max_tokens":
      return makeFailure("context-limit", { code: "max_tokens" });
    case "refusal":
      return makeFailure("provider", { code: "refusal" });
    default:
      return undefined;
  }
}

/** Classify a failed Claude SDK `result` message when no finer assistant/rate-limit error was recorded. */
export function claudeResultFailure(
  result: {
    readonly subtype: string;
    readonly is_error?: boolean;
    readonly api_error_status?: number | null;
    readonly terminal_reason?: string;
    readonly startup_failure_reason?: string;
    readonly stop_reason?: string | null;
  },
  accessLabel?: string,
): TurnFailure {
  if (result.subtype === "error_max_budget_usd") {
    return makeFailure("quota", { code: result.subtype });
  }
  if (result.subtype === "error_max_turns" || result.subtype === "error_max_structured_output_retries") {
    return makeFailure("harness", { code: result.subtype });
  }
  return (
    startupFailureReason(result.startup_failure_reason) ??
    specificTerminalFailure(result.terminal_reason) ??
    httpStatusFailure(result.api_error_status) ??
    claudeAccessFailure(accessLabel) ??
    fallbackTerminalFailure(result.terminal_reason) ??
    stopReasonFailure(result.stop_reason) ??
    makeFailure("harness", { code: result.subtype })
  );
}
