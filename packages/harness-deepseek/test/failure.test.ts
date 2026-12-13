import { describe, expect, test } from "bun:test";

import { deepseekRpcFailure, deepseekTurnFailure } from "../src/failure.ts";

describe("deepseekRpcFailure", () => {
  test("maps ACP auth-required code (-32000) to auth", () => {
    expect(deepseekRpcFailure({ ok: false, code: -32000, error: "Authentication required", dispatch: "uncertain" })).toEqual({
      kind: "auth",
      code: "acp:-32000",
    });
  });

  test.each([
    ["RATE_LIMIT with providerRetryAfterMs", { code: "RATE_LIMIT", providerRetryAfterMs: 2500 }, { kind: "rate-limit", retryAfterMs: 2500, code: "RATE_LIMIT" }],
    ["RATE_LIMIT with retryable: false", { code: "RATE_LIMIT", retryable: false }, { kind: "provider", code: "RATE_LIMIT" }],
    ["QUOTA", { code: "QUOTA" }, { kind: "quota", code: "QUOTA" }],
    ["ACCOUNT_QUOTA", { code: "ACCOUNT_QUOTA" }, { kind: "quota", code: "ACCOUNT_QUOTA" }],
    ["AUTH", { code: "AUTH" }, { kind: "auth", code: "AUTH" }],
    ["ACCOUNT_SIGN_IN_REQUIRED", { code: "ACCOUNT_SIGN_IN_REQUIRED" }, { kind: "auth", code: "ACCOUNT_SIGN_IN_REQUIRED" }],
    ["ACCOUNT_TOKEN_INVALID", { code: "ACCOUNT_TOKEN_INVALID" }, { kind: "auth", code: "ACCOUNT_TOKEN_INVALID" }],
    ["INVALID_CREDENTIAL", { code: "INVALID_CREDENTIAL" }, { kind: "auth", code: "INVALID_CREDENTIAL" }],
    ["MISSING_CREDENTIAL", { code: "MISSING_CREDENTIAL" }, { kind: "auth", code: "MISSING_CREDENTIAL" }],
    ["CONTEXT_WINDOW_EXCEEDED", { code: "CONTEXT_WINDOW_EXCEEDED" }, { kind: "context-limit", code: "CONTEXT_WINDOW_EXCEEDED" }],
    ["SERVER", { code: "SERVER", status: 503 }, { kind: "overloaded", code: "SERVER" }],
    ["STREAM_CLOSED", { code: "STREAM_CLOSED" }, { kind: "overloaded", code: "STREAM_CLOSED" }],
    ["TIMEOUT", { code: "TIMEOUT" }, { kind: "overloaded", code: "TIMEOUT" }],
    ["TRANSPORT", { code: "TRANSPORT" }, { kind: "overloaded", code: "TRANSPORT" }],
    ["EMPTY_RESPONSE", { code: "EMPTY_RESPONSE" }, { kind: "overloaded", code: "EMPTY_RESPONSE" }],
    ["CONTENT_REFUSED", { code: "CONTENT_REFUSED" }, { kind: "provider", code: "CONTENT_REFUSED" }],
    ["INVALID_REQUEST", { code: "INVALID_REQUEST" }, { kind: "provider", code: "INVALID_REQUEST" }],
    ["HTTP_429", { code: "HTTP_429", providerRetryAfterMs: 1200 }, { kind: "rate-limit", retryAfterMs: 1200, code: "HTTP_429" }],
    ["HTTP_503", { code: "HTTP_503" }, { kind: "overloaded", code: "HTTP_503" }],
    ["nested failure object", { failure: { code: "ACCOUNT_QUOTA" } }, { kind: "quota", code: "ACCOUNT_QUOTA" }],
    ["generic status 429 preserves acp fallback code", { status: 429, retryAfterMs: 1500 }, { kind: "rate-limit", retryAfterMs: 1500, code: "acp:-32603" }],
  ] as const)("classifies structured dsh-llm data: %s", (_label, data, expected) => {
    expect(deepseekRpcFailure({ ok: false, code: -32603, error: "Internal error", data, dispatch: "uncertain" })).toEqual(expected);
  });

  test.each([
    ["HTTP 429 fallback", "Internal error: turn failed: DeepSeek Messages request failed (429)", { kind: "rate-limit", code: "http:429" }],
    ["HTTP 401 fallback", "Internal error: turn failed: DeepSeek Messages request failed (401)", { kind: "auth", code: "http:401" }],
    ["HTTP 402 fallback", "Internal error: turn failed: DeepSeek Messages request failed (402)", { kind: "quota", code: "http:402" }],
    ["HTTP 403 fallback", "Internal error: turn failed: DeepSeek Messages request failed (403)", { kind: "auth", code: "http:403" }],
    ["HTTP 503 fallback", "Internal error: turn failed: DeepSeek Messages request failed (503)", { kind: "overloaded", code: "http:503" }],
    ["HTTP 529 fallback", "Internal error: turn failed: DeepSeek Messages request failed (529)", { kind: "overloaded", code: "http:529" }],
    ["HTTP 500 fallback", "Internal error: turn failed: DeepSeek Messages request failed (500)", { kind: "transient", code: "http:500" }],
    ["HTTP 502 fallback", "Internal error: turn failed: DeepSeek Messages request failed (502)", { kind: "transient", code: "http:502" }],
    ["HTTP 504 fallback", "Internal error: turn failed: DeepSeek Messages request failed (504)", { kind: "transient", code: "http:504" }],
    ["account sign-in required", "Internal error: turn failed: Sign in to DeepSeek to use the account provider.", { kind: "auth", code: "ACCOUNT_SIGN_IN_REQUIRED" }],
    ["content refused", "Internal error: turn failed: DeepSeek refused to answer under its content safety review: policy", { kind: "provider", code: "CONTENT_REFUSED" }],
    ["stream closed", "Internal error: turn failed: DeepSeek Messages stream ended before message_stop", { kind: "overloaded", code: "STREAM_CLOSED" }],
    ["empty response", "Internal error: turn failed: DeepSeek Messages returned no content", { kind: "overloaded", code: "EMPTY_RESPONSE" }],
    ["insufficient balance", "Internal error: turn failed: Insufficient Balance", { kind: "quota", code: "QUOTA" }],
    ["authentication fails", "Internal error: turn failed: Authentication Fails, Your api key is invalid", { kind: "auth", code: "AUTH" }],
    ["rate limit reached", "Internal error: turn failed: Rate limit reached for requests", { kind: "rate-limit", code: "RATE_LIMIT" }],
    ["rate limit message with number never guesses sleep", "Internal error: turn failed: Rate limit reached, retry in 90 seconds", { kind: "rate-limit", code: "RATE_LIMIT" }],
    ["quota message with date never guesses reset", "Internal error: turn failed: Insufficient Balance; resets at 2027-01-01T00:00:00Z", { kind: "quota", code: "QUOTA" }],
    ["context length exceeded", "Internal error: turn failed: This model's maximum context length is 131072 tokens.", { kind: "context-limit", code: "CONTEXT_WINDOW_EXCEEDED" }],
    ["server busy", "Internal error: turn failed: Server is busy, please try again later", { kind: "overloaded", code: "SERVER" }],
    ["plain internal error stays harness", "Internal error", { kind: "harness", code: "acp:-32603" }],
    ["arbitrary turn failed stays harness", "Internal error: turn failed: boom", { kind: "harness", code: "acp:-32603" }],
    ["bare rate limit noun in config error stays harness", "Internal error: turn failed: failed to read rate limit config", { kind: "harness", code: "acp:-32603" }],
  ] as const)("classifies dsh-acp -32603 message envelope: %s", (_label, error, expected) => {
    const result = deepseekRpcFailure({ ok: false, code: -32603, error, dispatch: "uncertain" });
    expect(result).toEqual(expected);
    expect(result.retryAfterMs).toBeUndefined();
    expect(result.limit).toBeUndefined();
  });

  test("ignores negative structured retryAfterMs and keeps unknown data conservative", () => {
    expect(
      deepseekRpcFailure({
        ok: false,
        code: -32603,
        error: "Internal error",
        data: { code: "RATE_LIMIT", providerRetryAfterMs: -500 },
        dispatch: "uncertain",
      }),
    ).toEqual({ kind: "rate-limit", code: "RATE_LIMIT" });

    expect(
      deepseekRpcFailure({
        ok: false,
        code: -32603,
        error: "Internal error: turn failed: Rate limit reached for requests",
        data: { note: "unclassified structured payload" },
        dispatch: "uncertain",
      }),
    ).toEqual({ kind: "harness", code: "acp:-32603" });
  });
});

describe("deepseekTurnFailure", () => {
  test("maps non-completion stopReason via acpStopFailure", () => {
    expect(deepseekTurnFailure({ ok: true, result: { stopReason: "max_tokens" } }, "max_tokens")).toEqual({
      kind: "context-limit",
      code: "max_tokens",
    });
    expect(deepseekTurnFailure({ ok: true, result: { stopReason: "refusal" } }, "refusal")).toEqual({
      kind: "provider",
      code: "refusal",
    });
    expect(deepseekTurnFailure({ ok: true, result: { stopReason: "cancelled" } }, "cancelled")).toEqual({
      kind: "harness",
      code: "cancelled",
    });
  });
});
