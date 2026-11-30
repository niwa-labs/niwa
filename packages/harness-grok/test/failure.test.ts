import { describe, expect, test } from "bun:test";

import { ACP_AUTH_REQUIRED } from "@niwa-labs/acp";
import type { RpcOutcome } from "@niwa-labs/acp";

import {
  FREE_USAGE_EXHAUSTED_CODE,
  GROK_OVERLOADED_MESSAGE,
  GROK_RATE_LIMITED_CODE,
  grokRpcFailure,
  grokTurnFailure,
} from "../src/failure.ts";

function err(
  partial: Partial<Extract<RpcOutcome, { ok: false }>> & { error: string },
): Extract<RpcOutcome, { ok: false }> {
  return { ok: false, dispatch: "refused", ...partial };
}

describe("grokRpcFailure", () => {
  test("classifies ACP auth required (-32000) as auth", () => {
    expect(grokRpcFailure(err({ code: ACP_AUTH_REQUIRED, error: "Auth required" }))).toEqual({
      kind: "auth",
      code: "acp:-32000",
    });
  });

  test("classifies Grok rate-limit code (-32003) as rate-limit", () => {
    expect(
      grokRpcFailure(
        err({
          code: GROK_RATE_LIMITED_CODE,
          error: "Rate limited",
          data: { message: "Too many requests", retryAfterMs: 4200 },
        }),
      ),
    ).toEqual({
      kind: "rate-limit",
      retryAfterMs: 4200,
      code: "acp:-32003",
    });
  });

  test("classifies Grok -32003 free-usage exhaustion as quota", () => {
    expect(
      grokRpcFailure(
        err({
          code: GROK_RATE_LIMITED_CODE,
          error: "Rate limited",
          data: `${FREE_USAGE_EXHAUSTED_CODE}: daily free cap reached`,
        }),
      ),
    ).toEqual({
      kind: "quota",
      code: FREE_USAGE_EXHAUSTED_CODE,
    });
  });

  test("classifies Grok structured error_kind and salvage_cause markers", () => {
    expect(
      grokRpcFailure(
        err({
          code: -32603,
          error: "Internal error",
          data: { error_kind: "max_tokens_truncation", message: "Truncated" },
        }),
      ),
    ).toEqual({ kind: "context-limit", code: "max_tokens_truncation" });

    expect(
      grokRpcFailure(
        err({
          code: -32603,
          error: "Internal error",
          data: { error_kind: "idle_timeout", message: "The model stopped responding after 120s." },
        }),
      ),
    ).toEqual({ kind: "transient", code: "idle_timeout" });

    expect(
      grokRpcFailure(
        err({
          code: -32603,
          error: "Internal error",
          data: { salvage_cause: "context_overflow" },
        }),
      ),
    ).toEqual({ kind: "context-limit", code: "context_overflow" });
  });

  test("classifies Grok snake_case http_status in error.data", () => {
    expect(
      grokRpcFailure(err({ code: -32603, error: "Internal error", data: { http_status: 503, message: "busy" } })),
    ).toEqual({ kind: "overloaded", code: "http:503" });

    expect(
      grokRpcFailure(err({ code: -32603, error: "Internal error", data: { http_status: 502, message: "bad gateway" } })),
    ).toEqual({ kind: "transient", code: "http:502" });

    expect(
      grokRpcFailure(err({ code: -32603, error: "Internal error", data: { http_status: 413, message: "too large" } })),
    ).toEqual({ kind: "context-limit", code: "http:413" });

    expect(
      grokRpcFailure(err({ code: -32603, error: "Internal error", data: { http_status: 402, message: "billing" } })),
    ).toEqual({ kind: "quota", code: "http:402" });
  });

  test("classifies Grok exact user-facing diagnostics", () => {
    expect(grokRpcFailure(err({ code: -32603, error: GROK_OVERLOADED_MESSAGE }))).toEqual({
      kind: "overloaded",
      code: "overloaded",
    });

    expect(
      grokRpcFailure(err({ code: -32603, error: "Internal error", data: "empty response from model (eof)" })),
    ).toEqual({ kind: "transient", code: "transient" });

    expect(
      grokRpcFailure(err({ code: -32603, error: "Internal error", data: "spawn EPERM: sandbox denied" })),
    ).toEqual({ kind: "box-refused", code: "box_refused" });

    expect(
      grokRpcFailure(err({ code: -32603, error: "Internal error", data: "blocked by content-safety" })),
    ).toEqual({ kind: "provider", code: "provider" });

    expect(
      grokRpcFailure(err({ code: -32602, error: "Invalid params", data: "bad input" })),
    ).toEqual({ kind: "provider", code: "acp:-32602" });
  });

  test("classifies transport timeout, sandbox stderr, and stop reasons", () => {
    expect(grokRpcFailure(err({ error: "timed out", timedOut: true, dispatch: "uncertain" }))).toEqual({
      kind: "transient",
      code: "timeout",
    });

    expect(
      grokRpcFailure(
        err({ error: "closed", dispatch: "uncertain" }),
        "sandbox-exec: Operation not permitted",
      ),
    ).toEqual({ kind: "box-refused", code: "box_refused" });

    expect(grokTurnFailure({ ok: true, result: {} }, "max_tokens")).toEqual({
      kind: "context-limit",
      code: "max_tokens",
    });
    expect(grokTurnFailure({ ok: true, result: {} }, "refusal")).toEqual({
      kind: "provider",
      code: "refusal",
    });
    expect(grokTurnFailure({ ok: true, result: {} }, "cancelled")).toEqual({
      kind: "harness",
      code: "cancelled",
    });
  });
});
