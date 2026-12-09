import { expect, test } from "bun:test";

import {
  CatchableError,
  DeniedError,
  IntegrityError,
  RecordRefused,
  StepCancelled,
  recordId,
  recordTypeName,
} from "../src/index.ts";
import type { StoredRecord } from "../src/index.ts";

test("core error classes recognize cross-realm instances stamped with their global symbols", () => {
  const foreignDenied = Object.assign(new Error("denied"), {
    [Symbol.for("@niwa-labs/core/DeniedError")]: true,
  });
  expect(foreignDenied instanceof DeniedError).toBe(true);

  const foreignRefused = Object.assign(new Error("refused"), {
    [Symbol.for("@niwa-labs/core/CatchableError")]: true,
    [Symbol.for("@niwa-labs/core/RecordRefused")]: true,
  });
  expect(foreignRefused instanceof RecordRefused).toBe(true);
  expect(foreignRefused instanceof CatchableError).toBe(true);
  expect(foreignRefused instanceof StepCancelled).toBe(false);

  const foreignIntegrity = Object.assign(new Error("conflict"), {
    [Symbol.for("@niwa-labs/core/IntegrityError")]: true,
  });
  expect(foreignIntegrity instanceof IntegrityError).toBe(true);
  expect(foreignIntegrity instanceof DeniedError).toBe(false);
});

test("real subclasses keep normal instanceof behavior", () => {
  const refused = new RecordRefused("bad", "why", "e-1", recordTypeName("demo.x"), {} as StoredRecord, false);
  expect(refused instanceof RecordRefused).toBe(true);
  expect(refused instanceof CatchableError).toBe(true);
  expect(refused instanceof StepCancelled).toBe(false);

  const cancelled = new StepCancelled("s1", "stopped");
  expect(cancelled instanceof StepCancelled).toBe(true);
  expect(cancelled instanceof CatchableError).toBe(true);
  expect(cancelled instanceof RecordRefused).toBe(false);

  const conflict = new IntegrityError(recordId("rec-1"));
  expect(conflict instanceof IntegrityError).toBe(true);
  expect(conflict instanceof CatchableError).toBe(false);
});
