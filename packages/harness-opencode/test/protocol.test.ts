import { expect, test } from "bun:test";

import { eventAction, opencodeTurnFailure } from "../src/protocol.ts";
import type { ServerEvent, ToolNames } from "../src/protocol.ts";

type StructuredError = NonNullable<Parameters<typeof opencodeTurnFailure>[0]>;

const NO_TOOLS: ToolNames = {
  nameOf: () => undefined,
  remember: () => {},
};

const durable = { aggregateID: "agg_1", seq: 1, version: 1 as const };

test("opencodeTurnFailure maps undefined and non-provider errors to harness", () => {
  expect(opencodeTurnFailure(undefined)).toEqual({ kind: "harness" });
  expect(opencodeTurnFailure({ type: "execution", message: "boom" })).toEqual({
    kind: "harness",
    code: "execution",
  });
  expect(opencodeTurnFailure({ type: "Permission.DeclinedError", message: "denied" })).toEqual({
    kind: "harness",
    code: "Permission.DeclinedError",
  });
});

test("opencodeTurnFailure maps provider rate-limit, auth, overloaded, internal, and custom errors", () => {
  expect(
    opencodeTurnFailure({
      type: "provider.rate-limit",
      message: "slow down",
      status: 429,
      retryAfterMs: 1200,
    }),
  ).toEqual({ kind: "rate-limit", retryAfterMs: 1200, code: "provider.rate-limit" });

  expect(opencodeTurnFailure({ type: "provider.auth", message: "bad key", status: 401 })).toEqual({
    kind: "auth",
    code: "provider.auth",
  });

  expect(
    opencodeTurnFailure({ type: "provider.overloaded", message: "busy", retryAfterMs: 500 }),
  ).toEqual({ kind: "overloaded", retryAfterMs: 500, code: "provider.overloaded" });

  expect(
    opencodeTurnFailure({
      type: "provider.internal",
      message: "unavailable",
      status: 503,
      retryAfterMs: 700,
    }),
  ).toEqual({ kind: "overloaded", retryAfterMs: 700, code: "provider.internal" });

  expect(opencodeTurnFailure({ type: "provider.internal", message: "overloaded", status: 529 })).toEqual({
    kind: "overloaded",
    code: "provider.internal",
  });

  expect(opencodeTurnFailure({ type: "provider.internal", message: "server error", status: 500 })).toEqual({
    kind: "transient",
    code: "provider.internal",
  });

  expect(opencodeTurnFailure({ type: "provider.custom", message: "throttled", status: 429 })).toEqual({
    kind: "rate-limit",
    code: "provider.custom",
  });

  expect(opencodeTurnFailure({ type: "provider.custom", message: "bad input" })).toEqual({
    kind: "provider",
    code: "provider.custom",
  });
});

test("opencodeTurnFailure keeps OpenCode Zen quota types as quota even with HTTP 429", () => {
  const quotaTypes = [
    "provider.quota",
    "provider.free-limit",
    "provider.budget-limit",
    "provider.model-budget-limit",
    "provider.go-limit",
    "provider.chatgpt-limit",
  ];
  for (const type of quotaTypes) {
    const error: StructuredError = { type, message: "limit reached", status: 429, retryAfterMs: 5000 };
    expect(opencodeTurnFailure(error)).toEqual({ kind: "quota", code: type });
  }
});

test("eventAction maps session.execution.failed and session.execution.interrupted with structured failures", () => {
  const failedEvent: ServerEvent = {
    id: "evt_1",
    created: 1,
    type: "session.execution.failed",
    durable,
    data: {
      sessionID: "ses_1",
      error: {
        type: "provider.rate-limit",
        message: "too many requests",
        status: 429,
        retryAfterMs: 2500,
      },
    },
  };
  expect(eventAction(failedEvent, NO_TOOLS)).toEqual({
    do: "end-turn",
    end: {
      outcome: "failed",
      error: "provider.rate-limit: too many requests",
      failure: { kind: "rate-limit", retryAfterMs: 2500, code: "provider.rate-limit" },
    },
  });

  const emptyMessageFailedEvent: ServerEvent = {
    id: "evt_2",
    created: 2,
    type: "session.execution.failed",
    durable,
    data: {
      sessionID: "ses_1",
      error: {
        type: "provider.quota",
        message: "",
        status: 429,
      },
    },
  };
  expect(eventAction(emptyMessageFailedEvent, NO_TOOLS)).toEqual({
    do: "end-turn",
    end: {
      outcome: "failed",
      error: "provider.quota (no message)",
      failure: { kind: "quota", code: "provider.quota" },
    },
  });

  for (const reason of ["user", "shutdown", "superseded", "inactivity"] as const) {
    const interruptedEvent: ServerEvent = {
      id: "evt_3",
      created: 3,
      type: "session.execution.interrupted",
      durable,
      data: {
        sessionID: "ses_1",
        reason,
      },
    };
    expect(eventAction(interruptedEvent, NO_TOOLS)).toEqual({
      do: "end-turn",
      end: {
        outcome: "failed",
        error: `the turn was interrupted (${reason})`,
        failure: { kind: "harness", code: `interrupted:${reason}` },
      },
    });
  }
});

test("opencodeTurnFailure classifies context-limit from explicit types, HTTP 413, and structured provider bodies", () => {
  expect(opencodeTurnFailure({ type: "provider.context-limit", message: "too long" })).toEqual({
    kind: "context-limit",
    code: "provider.context-limit",
  });
  expect(opencodeTurnFailure({ type: "provider.context-overflow", message: "overflow" })).toEqual({
    kind: "context-limit",
    code: "provider.context-overflow",
  });
  expect(opencodeTurnFailure({ type: "provider.invalid-request", message: "payload too large", status: 413 })).toEqual({
    kind: "context-limit",
    code: "provider.invalid-request",
  });
  expect(
    opencodeTurnFailure({
      type: "provider.invalid-request",
      message: "bad request",
      status: 400,
      response: { body: JSON.stringify({ error: { code: "context_length_exceeded", message: "too many tokens" } }) },
    }),
  ).toEqual({ kind: "context-limit", code: "context_length_exceeded" });
  expect(
    opencodeTurnFailure({
      type: "provider.invalid-request",
      message: "bad request",
      status: 400,
      response: { body: JSON.stringify({ error: { type: "model_context_window_exceeded" } }) },
    }),
  ).toEqual({ kind: "context-limit", code: "model_context_window_exceeded" });
  expect(
    opencodeTurnFailure({
      type: "provider.invalid-request",
      message: "bad request",
      status: 400,
      response: { body: JSON.stringify({ error: { type: "request_too_large" } }) },
    }),
  ).toEqual({ kind: "context-limit", code: "request_too_large" });

  // Free-text messages without structured error codes are never regexed into context-limit.
  expect(
    opencodeTurnFailure({
      type: "provider.invalid-request",
      message: "prompt is too long",
      status: 400,
      response: { body: JSON.stringify({ error: { message: "prompt is too long" } }) },
    }),
  ).toEqual({ kind: "provider", code: "provider.invalid-request" });

  // Structured body classification preserves outer retryAfterMs when body omits it.
  expect(
    opencodeTurnFailure({
      type: "provider.unknown",
      message: "server busy",
      retryAfterMs: 3000,
      response: { body: JSON.stringify({ error: { type: "overloaded_error" } }) },
    }),
  ).toEqual({ kind: "overloaded", retryAfterMs: 3000, code: "overloaded_error" });
});

test("eventAction surfaces compaction lifecycle and retry backoff as activity signs", () => {
  expect(
    eventAction(
      {
        id: "evt_c1",
        created: 10,
        type: "session.compaction.started",
        durable,
        data: { sessionID: "ses_1", reason: "auto" },
      },
      NO_TOOLS,
    ),
  ).toEqual({ do: "activity", detail: "compaction started (auto)" });

  expect(
    eventAction(
      {
        id: "evt_c2",
        created: 11,
        type: "session.compaction.ended",
        durable,
        data: { sessionID: "ses_1", reason: "manual", text: "summary" },
      },
      NO_TOOLS,
    ),
  ).toEqual({ do: "activity", detail: "compaction ended (manual)" });

  expect(
    eventAction(
      {
        id: "evt_c3",
        created: 12,
        type: "session.compaction.failed",
        durable,
        data: {
          sessionID: "ses_1",
          reason: "auto",
          error: { type: "provider.timeout", message: "timed out" },
        },
      },
      NO_TOOLS,
    ),
  ).toEqual({ do: "activity", detail: "compaction failed (auto): provider.timeout: timed out" });

  expect(
    eventAction(
      {
        id: "evt_r1",
        created: 13,
        type: "session.retry.scheduled",
        durable,
        data: {
          sessionID: "ses_1",
          assistantMessageID: "msg_1",
          attempt: 2,
          at: 14,
          error: { type: "provider.rate-limit", message: "429" },
        },
      },
      NO_TOOLS,
    ),
  ).toEqual({ do: "activity", detail: "retry scheduled (attempt 2): provider.rate-limit: 429" });
});
