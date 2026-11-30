import { describe, expect, test } from "bun:test";
import type { SDKAssistantMessageError } from "@anthropic-ai/claude-agent-sdk";

import {
  claudeAccessFailure,
  claudeAssistantFailure,
  claudeRateLimitFailure,
  claudeResultFailure,
  retryAfterFromResetsAt,
} from "../src/failure.ts";

describe("retryAfterFromResetsAt", () => {
  const now = 1_700_000_000_000;

  test("converts Unix seconds (< 1e12) into remaining milliseconds", () => {
    expect(retryAfterFromResetsAt(1_700_000_060, now)).toBe(60_000);
  });

  test("uses Unix milliseconds (>= 1e12) directly", () => {
    expect(retryAfterFromResetsAt(1_700_000_045_500, now)).toBe(45_500);
    expect(retryAfterFromResetsAt(1_700_000_001_500.6, now)).toBe(1_501);
  });

  test("clamps past timestamps in seconds or milliseconds to 0", () => {
    expect(retryAfterFromResetsAt(1_699_999_990, now)).toBe(0);
    expect(retryAfterFromResetsAt(1_699_999_990_000, now)).toBe(0);
  });

  test("returns undefined for undefined or non-finite values", () => {
    expect(retryAfterFromResetsAt(undefined, now)).toBeUndefined();
    expect(retryAfterFromResetsAt(Number.NaN, now)).toBeUndefined();
    expect(retryAfterFromResetsAt(Number.POSITIVE_INFINITY, now)).toBeUndefined();
    expect(retryAfterFromResetsAt(Number.NEGATIVE_INFINITY, now)).toBeUndefined();
  });
});

describe("claudeRateLimitFailure", () => {
  const now = 1_700_000_000_000;

  test("returns undefined unless status is rejected", () => {
    expect(claudeRateLimitFailure({ status: "allowed" }, now)).toBeUndefined();
    expect(claudeRateLimitFailure({ status: "allowed_warning" }, now)).toBeUndefined();
    expect(claudeRateLimitFailure({}, now)).toBeUndefined();
  });

  test("maps rejected snapshot with resetsAt to rate-limit", () => {
    expect(
      claudeRateLimitFailure({ status: "rejected", resetsAt: 1_700_000_030 }, now),
    ).toEqual({
      kind: "rate-limit",
      retryAfterMs: 30_000,
      code: "rate_limit",
    });

    const withoutReset = claudeRateLimitFailure({ status: "rejected" }, now);
    expect(withoutReset).toEqual({ kind: "rate-limit", code: "rate_limit" });
    expect("retryAfterMs" in withoutReset!).toBe(false);
  });

  test("maps credits_required and out_of_credits to quota", () => {
    expect(
      claudeRateLimitFailure({ status: "rejected", errorCode: "credits_required", resetsAt: 1_700_000_030 }, now),
    ).toEqual({
      kind: "quota",
      code: "credits_required",
    });

    expect(
      claudeRateLimitFailure({ status: "rejected", overageDisabledReason: "out_of_credits" }, now),
    ).toEqual({
      kind: "quota",
      code: "out_of_credits",
    });
  });
});

describe("claudeAssistantFailure", () => {
  const now = 1_700_000_000_000;

  test("maps rate_limit using rateLimit snapshot and treats quota snapshots as quota", () => {
    expect(
      claudeAssistantFailure("rate_limit", { status: "rejected", resetsAt: 1_700_000_012 }, now),
    ).toEqual({
      kind: "rate-limit",
      retryAfterMs: 12_000,
      code: "rate_limit",
    });

    expect(claudeAssistantFailure("rate_limit", undefined, now)).toEqual({
      kind: "rate-limit",
      code: "rate_limit",
    });

    expect(
      claudeAssistantFailure("rate_limit", { status: "rejected", errorCode: "credits_required" }, now),
    ).toEqual({
      kind: "quota",
      code: "credits_required",
    });

    expect(
      claudeAssistantFailure("rate_limit", { status: "rejected", overageDisabledReason: "out_of_credits" }, now),
    ).toEqual({
      kind: "quota",
      code: "out_of_credits",
    });
  });

  test.each([
    ["overloaded", "overloaded"],
    ["server_error", "overloaded"],
    ["billing_error", "quota"],
    ["account_on_hold", "quota"],
    ["authentication_failed", "auth"],
    ["oauth_org_not_allowed", "auth"],
    ["verification_required", "auth"],
    ["cloud_credential_error", "auth"],
    ["max_output_tokens", "context-limit"],
    ["invalid_request", "provider"],
    ["model_not_found", "provider"],
    ["unknown", "provider"],
  ] as const satisfies ReadonlyArray<readonly [SDKAssistantMessageError, string]>)(
    "maps %s to %s",
    (error, expectedKind) => {
      expect(claudeAssistantFailure(error, undefined, now)).toEqual({
        kind: expectedKind,
        code: error,
      });
    },
  );
});

describe("claudeAccessFailure", () => {
  test.each([
    ["not signed in", "auth"],
    ["authentication rejected", "auth"],
    ["host API key unavailable", "auth"],
    ["network denied", "provider"],
    ["network failure", "provider"],
  ] as const)("maps %s to %s", (label, expectedKind) => {
    expect(claudeAccessFailure(label)).toEqual({
      kind: expectedKind,
      code: label,
    });
  });

  test("returns undefined for unknown or missing labels", () => {
    expect(claudeAccessFailure(undefined)).toBeUndefined();
    expect(claudeAccessFailure("something else")).toBeUndefined();
  });

  test("handles multi-label comma-joined strings and prefers auth over provider", () => {
    expect(claudeAccessFailure("not signed in, network denied")).toEqual({
      kind: "auth",
      code: "not signed in",
    });
    expect(claudeAccessFailure("network denied, authentication rejected")).toEqual({
      kind: "auth",
      code: "authentication rejected",
    });
    expect(claudeAccessFailure("network denied, network failure")).toEqual({
      kind: "provider",
      code: "network denied",
    });
    expect(claudeAccessFailure("host API key unavailable, authentication rejected")).toEqual({
      kind: "auth",
      code: "host API key unavailable",
    });
    expect(claudeAccessFailure("unrecognized, network failure")).toEqual({
      kind: "provider",
      code: "network failure",
    });
    expect(claudeAccessFailure("unrecognized, also unrecognized")).toBeUndefined();
  });
});

describe("claudeResultFailure", () => {
  test("maps error_max_budget_usd to quota", () => {
    expect(claudeResultFailure({ subtype: "error_max_budget_usd", is_error: true })).toEqual({
      kind: "quota",
      code: "error_max_budget_usd",
    });
  });

  test("maps error_max_turns and error_max_structured_output_retries to harness", () => {
    expect(claudeResultFailure({ subtype: "error_max_turns", is_error: true })).toEqual({
      kind: "harness",
      code: "error_max_turns",
    });
    expect(claudeResultFailure({ subtype: "error_max_structured_output_retries", is_error: true })).toEqual({
      kind: "harness",
      code: "error_max_structured_output_retries",
    });
  });

  test("falls back to accessLabel before defaulting to harness", () => {
    expect(claudeResultFailure({ subtype: "error_during_execution", is_error: true }, "not signed in")).toEqual({
      kind: "auth",
      code: "not signed in",
    });
    expect(claudeResultFailure({ subtype: "error_during_execution", is_error: true }, "network denied")).toEqual({
      kind: "provider",
      code: "network denied",
    });
    expect(claudeResultFailure({ subtype: "error_during_execution", is_error: true }, "unrecognized")).toEqual({
      kind: "harness",
      code: "error_during_execution",
    });
    expect(claudeResultFailure({ subtype: "error_during_execution", is_error: true })).toEqual({
      kind: "harness",
      code: "error_during_execution",
    });
  });

  test("classifies structured api_error_status, terminal_reason, startup_failure_reason, and stop_reason", () => {
    expect(claudeResultFailure({ subtype: "success", is_error: true, api_error_status: 429 })).toEqual({
      kind: "rate-limit",
      code: "http:429",
    });
    expect(claudeResultFailure({ subtype: "success", is_error: true, api_error_status: 529 })).toEqual({
      kind: "overloaded",
      code: "http:529",
    });
    expect(claudeResultFailure({ subtype: "success", is_error: true, api_error_status: 401 })).toEqual({
      kind: "auth",
      code: "http:401",
    });
    expect(claudeResultFailure({ subtype: "success", is_error: true, api_error_status: 402 })).toEqual({
      kind: "quota",
      code: "http:402",
    });
    expect(claudeResultFailure({ subtype: "success", is_error: true, api_error_status: 500 })).toEqual({
      kind: "provider",
      code: "http:500",
    });
    expect(claudeResultFailure({ subtype: "error_during_execution", is_error: true, terminal_reason: "prompt_too_long" })).toEqual({
      kind: "context-limit",
      code: "prompt_too_long",
    });
    expect(claudeResultFailure({ subtype: "error_during_execution", is_error: true, terminal_reason: "blocking_limit" })).toEqual({
      kind: "context-limit",
      code: "blocking_limit",
    });
    expect(claudeResultFailure({ subtype: "error_during_execution", is_error: true, terminal_reason: "budget_exhausted" })).toEqual({
      kind: "quota",
      code: "budget_exhausted",
    });
    expect(claudeResultFailure({ subtype: "error_during_execution", is_error: true, terminal_reason: "rapid_refill_breaker" })).toEqual({
      kind: "rate-limit",
      code: "rapid_refill_breaker",
    });
    expect(claudeResultFailure({ subtype: "error_during_execution", is_error: true, terminal_reason: "model_error" })).toEqual({
      kind: "provider",
      code: "model_error",
    });
    expect(claudeResultFailure({ subtype: "error_during_execution", is_error: true, terminal_reason: "turn_setup_failed" })).toEqual({
      kind: "harness",
      code: "turn_setup_failed",
    });
    expect(
      claudeResultFailure({ subtype: "success", is_error: true, api_error_status: 529, terminal_reason: "api_error" }),
    ).toEqual({
      kind: "overloaded",
      code: "http:529",
    });
    expect(
      claudeResultFailure({ subtype: "error_during_execution", is_error: true, startup_failure_reason: "org_config_refused" }),
    ).toEqual({
      kind: "auth",
      code: "org_config_refused",
    });
    expect(
      claudeResultFailure({
        subtype: "error_during_execution",
        is_error: true,
        startup_failure_reason: "org_config_required_unavailable",
      }),
    ).toEqual({
      kind: "provider",
      code: "org_config_required_unavailable",
    });
    expect(
      claudeResultFailure({
        subtype: "error_during_execution",
        is_error: true,
        startup_failure_reason: "sandbox_required_unavailable",
      }),
    ).toEqual({
      kind: "harness",
      code: "sandbox_required_unavailable",
    });
    expect(claudeResultFailure({ subtype: "success", is_error: true, stop_reason: "max_tokens" })).toEqual({
      kind: "context-limit",
      code: "max_tokens",
    });
    expect(claudeResultFailure({ subtype: "success", is_error: true, stop_reason: "refusal" })).toEqual({
      kind: "provider",
      code: "refusal",
    });
  });
});
