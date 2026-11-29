import { expect, test } from "bun:test";

import { SuspendSignal, isSuspend } from "../src/invocation-scope.ts";

test("isSuspend recognizes SuspendSignal instances and cross-instance branded signals", () => {
  const native = new SuspendSignal();
  expect(isSuspend(native)).toBe(true);

  // Simulate a SuspendSignal thrown by a second copy of @niwa-labs/core.
  const foreign = Object.assign(new Error("waiting"), {
    name: "SuspendSignal",
    [Symbol.for("niwa.core.suspend-signal")]: true,
  });
  expect(foreign instanceof SuspendSignal).toBe(false);
  expect(isSuspend(foreign)).toBe(true);

  expect(isSuspend(new Error("waiting"))).toBe(false);
  expect(isSuspend(null)).toBe(false);
  expect(isSuspend(undefined)).toBe(false);
});
