import { expect, test } from "bun:test";

import { ACP_AUTH_REQUIRED, acpRpcFailure, acpSettledStopReason, acpStopFailure } from "../src/index.ts";
import type { RpcOutcome } from "../src/index.ts";

type FailedRpcOutcome = Extract<RpcOutcome, { ok: false }>;

test("ACP_AUTH_REQUIRED matches JSON-RPC auth error code -32000", () => {
  expect(ACP_AUTH_REQUIRED).toBe(-32000);
});

test("acpStopFailure maps ACP stop reasons to structured TurnFailure", () => {
  expect(acpStopFailure("max_tokens")).toEqual({ kind: "context-limit", code: "max_tokens" });
  expect(acpStopFailure("refusal")).toEqual({ kind: "provider", code: "refusal" });
  expect(acpStopFailure("max_turn_requests")).toEqual({ kind: "harness", code: "max_turn_requests" });
  expect(acpStopFailure("cancelled")).toEqual({ kind: "harness", code: "cancelled" });
  expect(acpStopFailure("unknown")).toEqual({ kind: "harness", code: "unknown" });
  expect(acpStopFailure(undefined)).toEqual({ kind: "harness", code: "unknown" });
});

test("acpRpcFailure maps auth code, structured data, plain RPC codes, timeouts, and transport failures", () => {
  const authOutcome: FailedRpcOutcome = {
    ok: false,
    error: "authentication required",
    code: ACP_AUTH_REQUIRED,
    dispatch: "uncertain",
  };
  expect(acpRpcFailure(authOutcome)).toEqual({ kind: "auth", code: "acp:-32000" });

  const rateLimitedOutcome: FailedRpcOutcome = {
    ok: false,
    error: "too many requests",
    code: -32603,
    data: { status: 429, retryAfterMs: 1500 },
    dispatch: "uncertain",
  };
  expect(acpRpcFailure(rateLimitedOutcome)).toEqual({
    kind: "rate-limit",
    retryAfterMs: 1500,
    code: "acp:-32603",
  });

  const quotaOutcome: FailedRpcOutcome = {
    ok: false,
    error: "quota exceeded",
    code: -32603,
    data: { type: "quota_exceeded", status: 429 },
    dispatch: "uncertain",
  };
  expect(acpRpcFailure(quotaOutcome)).toEqual({ kind: "quota", code: "quota_exceeded" });

  const plainRpcOutcome: FailedRpcOutcome = {
    ok: false,
    error: "HTTP 429 rate limit exceeded",
    code: -32603,
    dispatch: "uncertain",
  };
  expect(acpRpcFailure(plainRpcOutcome)).toEqual({ kind: "harness", code: "acp:-32603" });

  const timedOutOutcome: FailedRpcOutcome = {
    ok: false,
    error: "the call session/prompt timed out",
    dispatch: "uncertain",
    timedOut: true,
  };
  expect(acpRpcFailure(timedOutOutcome)).toEqual({ kind: "harness", code: "timeout" });

  const transportOutcome: FailedRpcOutcome = {
    ok: false,
    error: "the request was not written",
    dispatch: "unsent",
  };
  expect(acpRpcFailure(transportOutcome)).toEqual({ kind: "harness", code: "transport" });
});

test("acpSettledStopReason knows a turn the agent ended without an answer from one that settled nothing", () => {
  // Terminal stop reasons a `session/prompt` answer names itself.
  for (const stopReason of ["max_tokens", "max_turn_requests", "refusal", "cancelled"]) {
    expect(acpSettledStopReason(stopReason)).toBe(true);
  }
  // A completed turn, an unrecognized or missing stop reason, and a name that is not a stop reason
  // at all settle nothing a caller can trust.
  for (const stopReason of ["end_turn", "unknown", "", undefined, "invalid fixture"]) {
    expect(acpSettledStopReason(stopReason)).toBe(false);
  }
});

test("the ACP mappers never settle a turn: delivery is the dialect's to stamp only on terminal evidence", () => {
  for (const stopReason of ["max_tokens", "max_turn_requests", "refusal", "cancelled", "unknown", undefined]) {
    expect(acpStopFailure(stopReason).delivery).toBeUndefined();
  }
  expect(acpRpcFailure({ ok: false, error: "refused", dispatch: "refused", code: -32602 }).delivery).toBeUndefined();
  expect(acpRpcFailure({ ok: false, error: "lost", dispatch: "uncertain", code: -32603 }).delivery).toBeUndefined();
});
