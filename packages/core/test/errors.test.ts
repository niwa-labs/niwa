// Core error classes use standard Error subclassing and native prototype-based instanceof checks.

import { expect, test } from "bun:test";

import {
  CallError,
  CatchableError,
  DeniedError,
  FaultSchema,
  IntegrityError,
  NotSent,
  RecordRefused,
  StepCancelled,
  effectPossibleAfter,
  recordId,
  recordTypeName,
} from "../src/index.ts";
import type { StoredRecord } from "../src/index.ts";

class CustomCatchable extends CatchableError {
  override name = "CustomCatchable";
}

class CustomNotSent extends NotSent {
  override name = "CustomNotSent";
}

test("core error subclasses keep standard instanceof inheritance", () => {
  const base = new CatchableError("base");
  expect(base instanceof CatchableError).toBe(true);
  expect(base instanceof RecordRefused).toBe(false);
  expect(base instanceof StepCancelled).toBe(false);
  expect(base instanceof CustomCatchable).toBe(false);

  const custom = new CustomCatchable("custom");
  expect(custom instanceof CustomCatchable).toBe(true);
  expect(custom instanceof CatchableError).toBe(true);
  expect(custom instanceof RecordRefused).toBe(false);

  const refused = new RecordRefused("bad", "why", "e-1", recordTypeName("demo.x"), {} as StoredRecord, false);
  expect(refused instanceof RecordRefused).toBe(true);
  expect(refused instanceof CatchableError).toBe(true);
  expect(refused instanceof StepCancelled).toBe(false);

  const cancelled = new StepCancelled("s1", "stopped");
  expect(cancelled instanceof StepCancelled).toBe(true);
  expect(cancelled instanceof CatchableError).toBe(true);
  expect(cancelled instanceof RecordRefused).toBe(false);

  const notSent = new NotSent("nope");
  expect(notSent instanceof NotSent).toBe(true);
  expect(notSent instanceof CustomNotSent).toBe(false);
  expect(new CustomNotSent("nope") instanceof NotSent).toBe(true);

  const conflict = new IntegrityError(recordId("rec-1"));
  expect(conflict instanceof IntegrityError).toBe(true);
  expect(conflict instanceof CatchableError).toBe(false);
});

test("plain errors stamped with global symbols are not spoofed as core errors", () => {
  const spoofed = Object.assign(new Error("denied"), {
    [Symbol.for("@niwa-labs/core/DeniedError")]: true,
  });
  expect(spoofed instanceof DeniedError).toBe(false);
});

test("CallError validates strict Fault details and sets effectPossible semantics", () => {
  const rev = new CallError({
    code: "REVISION",
    retryable: true,
    currentRev: 3,
    message: "stale target revision",
  });
  expect(rev instanceof CallError).toBe(true);
  expect(rev.code).toBe("REVISION");
  expect(rev.message).toBe("stale target revision");
  expect(rev.details).toEqual({
    code: "REVISION",
    retryable: true,
    currentRev: 3,
    message: "stale target revision",
  });
  expect(effectPossibleAfter(rev)).toBe(false);

  const uncertain = new CallError({
    code: "UNKNOWN_DELIVERY",
    retryable: false,
    message: "delivery status unknown",
  });
  expect(effectPossibleAfter(uncertain)).toBe(true);

  const limited = new CallError({
    code: "LIMIT",
    retryable: true,
    retryAfterMs: 12_500,
    message: "account cooling down",
  });
  expect(limited.code).toBe("LIMIT");
  expect(limited.details).toEqual({
    code: "LIMIT",
    retryable: true,
    retryAfterMs: 12_500,
    message: "account cooling down",
  });
  expect(effectPossibleAfter(limited)).toBe(false);
  expect(FaultSchema.parse(JSON.parse(JSON.stringify(limited.details)))).toEqual(limited.details);

  const zeroDelay = new CallError({
    code: "BUSY",
    retryable: true,
    retryAfterMs: 0,
    message: "pool busy",
  });
  expect(zeroDelay.details.retryAfterMs).toBe(0);
  expect(FaultSchema.parse(JSON.parse(JSON.stringify(zeroDelay.details)))).toEqual(zeroDelay.details);

  expect(FaultSchema.safeParse({ code: "REVISION", retryable: true, message: "ok", extra: 1 }).success).toBe(false);
  expect(FaultSchema.safeParse({ code: "REVISION", retryable: true, currentRev: 0, message: "ok" }).success).toBe(false);
  expect(FaultSchema.safeParse({ code: "LIMIT", retryable: true, retryAfterMs: -1, message: "ok" }).success).toBe(false);
  expect(FaultSchema.safeParse({ code: "LIMIT", retryable: true, retryAfterMs: 1.5, message: "ok" }).success).toBe(false);
  expect(FaultSchema.safeParse({ code: "LIMIT", retryable: true, retryAfterMs: Number.NaN, message: "ok" }).success).toBe(false);
  expect(
    FaultSchema.safeParse({ code: "LIMIT", retryable: true, retryAfterMs: Number.POSITIVE_INFINITY, message: "ok" }).success,
  ).toBe(false);
});
