// Core error classes use standard Error subclassing and native prototype-based instanceof checks.

import { expect, test } from "bun:test";

import {
  CatchableError,
  DeniedError,
  IntegrityError,
  NotSent,
  RecordRefused,
  StepCancelled,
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
