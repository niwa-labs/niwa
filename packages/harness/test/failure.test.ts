import { expect, test } from "bun:test";

import {
  TurnFailureDeliverySchema,
  TurnFailureKindSchema,
  TurnFailureLimitSchema,
  TurnFailureSchema,
  classifyHttpStatus,
  classifyStructuredError,
  deliveredFailure,
  turnFailure,
} from "@niwa-labs/harness";
import type { TurnFailureKind } from "@niwa-labs/harness";

const ALL_KINDS: readonly TurnFailureKind[] = [
  "rate-limit",
  "overloaded",
  "auth",
  "quota",
  "context-limit",
  "provider",
  "harness",
  "transient",
  "box-refused",
];

test("TurnFailureKindSchema accepts all nine failure kinds and rejects unknown ones", () => {
  expect(TurnFailureKindSchema.options).toEqual([...ALL_KINDS]);
  for (const kind of ALL_KINDS) {
    expect(TurnFailureKindSchema.safeParse(kind).success).toBe(true);
  }
  expect(TurnFailureKindSchema.safeParse("unknown").success).toBe(false);
  expect(TurnFailureKindSchema.safeParse("").success).toBe(false);
});

test("TurnFailureSchema validates code length and retryAfterMs bounds", () => {
  expect(TurnFailureSchema.safeParse({ kind: "rate-limit" }).success).toBe(true);
  expect(
    TurnFailureSchema.safeParse({ kind: "rate-limit", retryAfterMs: 0, code: "x".repeat(120) }).success,
  ).toBe(true);

  expect(TurnFailureSchema.safeParse({ kind: "provider", code: "" }).success).toBe(false);
  expect(TurnFailureSchema.safeParse({ kind: "provider", code: "x".repeat(121) }).success).toBe(false);
  expect(TurnFailureSchema.safeParse({ kind: "rate-limit", retryAfterMs: -1 }).success).toBe(false);
  expect(TurnFailureSchema.safeParse({ kind: "rate-limit", retryAfterMs: 1.5 }).success).toBe(false);
  expect(TurnFailureSchema.safeParse({ kind: "rate-limit", retryAfterMs: Number.NaN }).success).toBe(false);
  expect(TurnFailureSchema.safeParse({ kind: "rate-limit", retryAfterMs: Number.POSITIVE_INFINITY }).success).toBe(false);
});

test("turnFailure normalizes retryAfterMs, trims and truncates code, and omits undefined keys", () => {
  const bare = turnFailure("harness");
  expect(bare).toEqual({ kind: "harness" });
  expect(Object.hasOwn(bare, "retryAfterMs")).toBe(false);
  expect(Object.hasOwn(bare, "code")).toBe(false);

  expect(turnFailure("rate-limit", { retryAfterMs: -250 })).toEqual({ kind: "rate-limit", retryAfterMs: 0 });
  expect(turnFailure("rate-limit", { retryAfterMs: 149.6 })).toEqual({ kind: "rate-limit", retryAfterMs: 150 });
  expect(turnFailure("rate-limit", { retryAfterMs: 149.4 })).toEqual({ kind: "rate-limit", retryAfterMs: 149 });

  const nonFiniteNaN = turnFailure("overloaded", { retryAfterMs: Number.NaN, code: "   " });
  expect(nonFiniteNaN).toEqual({ kind: "overloaded" });
  expect(Object.hasOwn(nonFiniteNaN, "retryAfterMs")).toBe(false);
  expect(Object.hasOwn(nonFiniteNaN, "code")).toBe(false);

  const nonFiniteInf = turnFailure("overloaded", { retryAfterMs: Number.POSITIVE_INFINITY });
  expect(nonFiniteInf).toEqual({ kind: "overloaded" });
  expect(Object.hasOwn(nonFiniteInf, "retryAfterMs")).toBe(false);

  const longCode = `  ${"a".repeat(150)}  `;
  expect(turnFailure("provider", { code: longCode })).toEqual({
    kind: "provider",
    code: "a".repeat(120),
  });
});

test("classifyHttpStatus maps HTTP statuses and retryability flags", () => {
  expect(classifyHttpStatus(429, { retryAfterMs: 1200 })).toEqual({
    kind: "rate-limit",
    retryAfterMs: 1200,
    code: "http:429",
  });
  expect(classifyHttpStatus(429, { retryable: false, retryAfterMs: 1200 })).toEqual({
    kind: "provider",
    code: "http:429",
  });

  expect(classifyHttpStatus(401)).toEqual({ kind: "auth", code: "http:401" });
  expect(classifyHttpStatus(403)).toEqual({ kind: "auth", code: "http:403" });
  expect(classifyHttpStatus(402)).toEqual({ kind: "quota", code: "http:402" });
  expect(classifyHttpStatus(413)).toEqual({ kind: "context-limit", code: "http:413" });

  expect(classifyHttpStatus(503, { retryAfterMs: 500 })).toEqual({
    kind: "overloaded",
    retryAfterMs: 500,
    code: "http:503",
  });
  expect(classifyHttpStatus(529)).toEqual({ kind: "overloaded", code: "http:529" });
  expect(classifyHttpStatus(503, { retryable: false })).toEqual({ kind: "provider", code: "http:503" });
  expect(classifyHttpStatus(529, { retryable: false })).toEqual({ kind: "provider", code: "http:529" });

  for (const status of [500, 502, 504]) {
    expect(classifyHttpStatus(status, { retryAfterMs: 750 })).toEqual({
      kind: "transient",
      retryAfterMs: 750,
      code: `http:${status}`,
    });
    expect(classifyHttpStatus(status, { retryable: false })).toEqual({
      kind: "provider",
      code: `http:${status}`,
    });
  }

  expect(classifyHttpStatus(400)).toEqual({ kind: "provider", code: "http:400" });
  expect(classifyHttpStatus(501)).toEqual({ kind: "provider", code: "http:501" });

  for (const invalid of [200, 99, 600, Number.NaN, 429.5]) {
    expect(classifyHttpStatus(invalid)).toBeUndefined();
  }
});

test("classifyStructuredError prioritizes quota and auth over status 429", () => {
  for (const tag of ["quota_exceeded", "insufficient_quota", "billing_error", "credits_required"]) {
    expect(classifyStructuredError({ type: tag, status: 429 })).toEqual({
      kind: "quota",
      code: tag,
    });
  }

  for (const tag of ["unauthorized", "authentication_failed", "invalid_api_key"]) {
    expect(classifyStructuredError({ code: tag })).toEqual({
      kind: "auth",
      code: tag,
    });
  }
});

test("classifyStructuredError classifies rate-limit, overloaded, and context-limit tags", () => {
  for (const tag of ["rate_limit_exceeded", "model_rate_limited"]) {
    expect(classifyStructuredError({ reason: tag, retryAfterMs: 2500 })).toEqual({
      kind: "rate-limit",
      retryAfterMs: 2500,
      code: tag,
    });
    expect(classifyStructuredError({ reason: tag, retryAfterMs: 2500, retryable: false })).toEqual({
      kind: "provider",
      code: tag,
    });
  }

  expect(classifyStructuredError({ type: "overloaded_error", retryAfterMs: 800 })).toEqual({
    kind: "overloaded",
    retryAfterMs: 800,
    code: "overloaded_error",
  });
  expect(classifyStructuredError({ type: "overloaded_error", retryable: false })).toEqual({
    kind: "provider",
    code: "overloaded_error",
  });

  for (const tag of [
    "context_window_exceeded",
    "context_length_exceeded",
    "model_context_window_exceeded",
    "request_too_large",
    "max_output_tokens",
  ]) {
    expect(classifyStructuredError({ errorCode: tag })).toEqual({
      kind: "context-limit",
      code: tag,
    });
  }
});

test("classifyStructuredError supports providerRetryAfterMs and HTTP_<N> codes", () => {
  expect(classifyStructuredError({ code: "RATE_LIMIT", providerRetryAfterMs: 2500 })).toEqual({
    kind: "rate-limit",
    retryAfterMs: 2500,
    code: "RATE_LIMIT",
  });
  expect(classifyStructuredError({ code: "HTTP_429", providerRetryAfterMs: 1200 })).toEqual({
    kind: "rate-limit",
    retryAfterMs: 1200,
    code: "HTTP_429",
  });
  expect(classifyStructuredError({ code: "HTTP_413" })).toEqual({
    kind: "context-limit",
    code: "HTTP_413",
  });
  expect(classifyStructuredError({ code: "HTTP_502", providerRetryAfterMs: 900 })).toEqual({
    kind: "transient",
    retryAfterMs: 900,
    code: "HTTP_502",
  });
  expect(classifyStructuredError({ code: "HTTP_500", retryable: false })).toEqual({
    kind: "provider",
    code: "HTTP_500",
  });
  expect(classifyStructuredError({ type: "quota_exceeded", code: "HTTP_429" })).toEqual({
    kind: "quota",
    code: "quota_exceeded",
  });
});

test("classifyStructuredError traverses attribution, error, and data up to depth 2", () => {
  expect(classifyStructuredError({ attribution: { reason: "quota_exceeded" } })).toEqual({
    kind: "quota",
    code: "quota_exceeded",
  });
  expect(classifyStructuredError({ error: { code: "invalid_api_key" } })).toEqual({
    kind: "auth",
    code: "invalid_api_key",
  });
  expect(classifyStructuredError({ data: { type: "rate_limit_exceeded", retryAfterMs: 900 } })).toEqual({
    kind: "rate-limit",
    retryAfterMs: 900,
    code: "rate_limit_exceeded",
  });
  expect(classifyStructuredError({ error: { data: { reason: "overloaded_error" } }, retryAfterMs: 400 })).toEqual({
    kind: "overloaded",
    retryAfterMs: 400,
    code: "overloaded_error",
  });
  expect(classifyStructuredError({ attribution: { error: { statusCode: 503 } } })).toEqual({
    kind: "overloaded",
    code: "http:503",
  });
  // Depth 3 is beyond the traversal bound.
  expect(classifyStructuredError({ error: { data: { attribution: { reason: "quota_exceeded" } } } })).toBeUndefined();
});

test("classifyStructuredError never classifies free-text message alone", () => {
  expect(
    classifyStructuredError({ message: "HTTP 429 rate limit exceeded, unauthorized quota" }),
  ).toBeUndefined();
  expect(classifyStructuredError(null)).toBeUndefined();
  expect(classifyStructuredError("HTTP 429")).toBeUndefined();
  expect(classifyStructuredError(["rate_limit_exceeded"])).toBeUndefined();
});

test("TurnFailureSchema validates additive limit and delivery metadata and rejects raw-body sources", () => {
  const validLimit = {
    class: "quota" as const,
    scope: "account" as const,
    resetAtMs: 1_795_347_625_000,
    observedAtMs: 1_795_130_681_743,
    source: "codex:rate-limits",
    limitId: "codex",
    remaining: 0,
    unit: "percent",
    confidence: "verified" as const,
  };
  expect(TurnFailureLimitSchema.parse(validLimit)).toEqual(validLimit);
  expect(
    TurnFailureSchema.parse({
      kind: "rate-limit",
      retryAfterMs: 60_000,
      code: "rateLimitExceeded",
      limit: validLimit,
      delivery: "rejected",
    }),
  ).toEqual({
    kind: "rate-limit",
    retryAfterMs: 60_000,
    code: "rateLimitExceeded",
    limit: validLimit,
    delivery: "rejected",
  });

  for (const delivery of ["not-sent", "rejected", "checkpoint", "delivered", "interrupted", "unknown"] as const) {
    expect(TurnFailureDeliverySchema.safeParse(delivery).success).toBe(true);
  }
  expect(TurnFailureDeliverySchema.safeParse("delivered-to-model").success).toBe(false);

  // Reject free-text / raw provider body strings in allowlisted source field.
  expect(
    TurnFailureLimitSchema.safeParse({
      class: "quota",
      scope: "account",
      observedAtMs: 1000,
      source: "raw error body with spaces",
    }).success,
  ).toBe(false);
  expect(
    TurnFailureLimitSchema.safeParse({
      class: "quota",
      scope: "account",
      observedAtMs: 1000,
      resetAtMs: -1,
      source: "codex:rate-limits",
    }).success,
  ).toBe(false);
  expect(
    TurnFailureLimitSchema.safeParse({
      class: "quota",
      scope: "account",
      observedAtMs: 1.5,
      source: "codex:rate-limits",
    }).success,
  ).toBe(false);

  // turnFailure sanitizes invalid limit sources / NaN resets cleanly while preserving valid metadata.
  expect(
    turnFailure("rate-limit", {
      code: "rateLimitExceeded",
      retryAfterMs: 5000,
      limit: {
        class: "quota",
        scope: "model",
        resetAtMs: 10_000,
        observedAtMs: 5_000,
        source: "codex:rate-limits",
        limitId: "  bucket-1  ",
        confidence: "verified",
      },
      delivery: "not-sent",
    }),
  ).toEqual({
    kind: "rate-limit",
    retryAfterMs: 5000,
    code: "rateLimitExceeded",
    limit: {
      class: "quota",
      scope: "model",
      resetAtMs: 10_000,
      observedAtMs: 5_000,
      source: "codex:rate-limits",
      limitId: "bucket-1",
      confidence: "verified",
    },
    delivery: "not-sent",
  });

  expect(
    turnFailure("rate-limit", {
      limit: {
        class: "burst",
        scope: "request",
        observedAtMs: 5_000,
        source: "not a valid source token",
      },
    }),
  ).toEqual({ kind: "rate-limit" });

  // Structured 402 preserves independently verified reset metadata when supplied, never invents one otherwise.
  expect(classifyHttpStatus(402, { retryAfterMs: 30_000 })).toEqual({ kind: "quota", code: "http:402" });
  expect(
    classifyHttpStatus(402, {
      retryAfterMs: 30_000,
      limit: validLimit,
      delivery: "rejected",
    }),
  ).toEqual({
    kind: "quota",
    retryAfterMs: 30_000,
    code: "http:402",
    limit: validLimit,
    delivery: "rejected",
  });
});

test("deliveredFailure stamps a settled failed turn and keeps a more specific delivery", () => {
  // A live harness protocol-confirmed failed turn says nothing else about how far it got.
  expect(deliveredFailure(turnFailure("harness", { code: "turn_failed" }))).toEqual({
    kind: "harness",
    code: "turn_failed",
    delivery: "delivered",
  });
  // A failure that already says it was never sent, refused or resumable keeps that word.
  for (const delivery of ["not-sent", "rejected", "checkpoint", "interrupted", "unknown"] as const) {
    expect(deliveredFailure(turnFailure("harness", { delivery })).delivery).toBe(delivery);
  }
  // Stamping twice changes nothing.
  const once = deliveredFailure(turnFailure("provider", { code: "refusal" }));
  expect(deliveredFailure(once)).toEqual(once);
});
