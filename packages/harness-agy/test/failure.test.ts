import { describe, expect, test } from "bun:test";

import { agyRpcFailure, agyTurnFailure } from "../src/failure.ts";

describe("agyRpcFailure conservative classification", () => {
  test("prefers structured ACP error data and preserves structured retryAfterMs and retryable=false", () => {
    expect(
      agyRpcFailure({
        ok: false,
        code: -32603,
        error: "Internal error",
        data: { status: 429, retryAfterMs: 4200 },
        dispatch: "refused",
      }),
    ).toEqual({
      kind: "rate-limit",
      retryAfterMs: 4200,
      code: "acp:-32603",
    });

    expect(
      agyRpcFailure({
        ok: false,
        code: -32603,
        error: "RESOURCE_EXHAUSTED",
        data: { code: "RESOURCE_EXHAUSTED", providerRetryAfterMs: 7500 },
        dispatch: "refused",
      }),
    ).toEqual({
      kind: "rate-limit",
      retryAfterMs: 7500,
      code: "RESOURCE_EXHAUSTED",
    });

    expect(
      agyRpcFailure({
        ok: false,
        code: -32603,
        error: "RESOURCE_EXHAUSTED",
        data: { code: "RESOURCE_EXHAUSTED", retryable: false, retryAfterMs: 5000 },
        dispatch: "refused",
      }),
    ).toEqual({
      kind: "provider",
      code: "RESOURCE_EXHAUSTED",
    });
  });

  test("treats text-only quota messages as unverified quota with no inferred reset or retryAfterMs", () => {
    for (const error of [
      "Daily quota exceeded, resets at 2027-01-01T00:00:00Z",
      "You have exceeded your quota; try again in 300 seconds",
      "RESOURCE_EXHAUSTED: billing quota depleted",
      "insufficient credits remaining on plan",
    ]) {
      const failure = agyRpcFailure({ ok: false, code: -32603, error, dispatch: "refused" });
      expect(failure).toEqual({ kind: "quota", code: "unverified-quota" });
      expect(failure.retryAfterMs).toBeUndefined();
      expect(failure.limit).toBeUndefined();
    }
  });

  test("does not guess resets from free-text rate-limit messages or bare -32603 errors", () => {
    const rl = agyRpcFailure({
      ok: false,
      code: -32603,
      error: "HTTP 429 Too Many Requests: please retry in 120 seconds",
      dispatch: "refused",
    });
    expect(rl).toEqual({ kind: "rate-limit" });
    expect(rl.retryAfterMs).toBeUndefined();
    expect(rl.limit).toBeUndefined();

    // Bare -32603 and unrelated text stay harness errors.
    for (const error of [
      "Internal error",
      "unexpected failure mentioning rate limit config",
      "model unavailable in this region",
      "retry after 60 seconds because local parser crashed",
    ]) {
      expect(agyRpcFailure({ ok: false, code: -32603, error, dispatch: "uncertain" })).toEqual({
        kind: "harness",
        code: "acp:-32603",
      });
    }

    // Never regex stringified outcome.data free text into a rate-limit or quota.
    expect(
      agyRpcFailure({
        ok: false,
        code: -32603,
        error: "Internal error",
        data: { note: "user prompt contained words quota and 429 and overloaded" },
        dispatch: "uncertain",
      }),
    ).toEqual({
      kind: "harness",
      code: "acp:-32603",
    });
  });

  test("handles overloaded, transient, auth, invalid-request, and stopReason failures", () => {
    expect(agyRpcFailure({ ok: false, code: -32000, error: "Authentication required", dispatch: "refused" })).toEqual({
      kind: "auth",
      code: "acp:-32000",
    });
    expect(agyRpcFailure({ ok: false, code: -32602, error: "bad params", dispatch: "refused" })).toEqual({
      kind: "harness",
      code: "invalid-request",
    });
    expect(agyRpcFailure({ ok: false, code: -32001, error: "HTTP 529 overloaded", dispatch: "refused" })).toEqual({
      kind: "overloaded",
    });
    expect(agyRpcFailure({ ok: false, code: -32001, error: "connection reset by peer", dispatch: "uncertain" })).toEqual({
      kind: "transient",
    });
    expect(agyTurnFailure({ ok: true, result: {} }, "max_tokens")).toEqual({
      kind: "context-limit",
      code: "max_tokens",
    });
  });
});
