import { expect, test } from "bun:test";

import { testClock } from "../src/index.ts";

test("the clock reports its pending work and the next moment due", async () => {
  const clock = testClock(1_000);
  expect(clock.nextDueAt()).toBeUndefined();
  expect(clock.pendingCount()).toBe(0);

  const cancelLate = clock.schedule(1_500, () => {});
  clock.schedule(1_200, () => {});
  clock.schedule(1_200, () => {});
  expect(clock.pendingCount()).toBe(3);
  expect(clock.nextDueAt()).toBe(1_200);

  cancelLate();
  cancelLate();
  expect(clock.pendingCount()).toBe(2);
  expect(clock.nextDueAt()).toBe(1_200);

  await clock.advance(200);
  expect(clock.now()).toBe(1_200);
  expect(clock.pendingCount()).toBe(0);
  expect(clock.nextDueAt()).toBeUndefined();
});

test("advance runs work due at the same moment in the order it was scheduled", async () => {
  const clock = testClock(0);
  const order: string[] = [];
  clock.schedule(20, () => {
    order.push("late");
  });
  clock.schedule(10, () => {
    order.push("first");
  });
  clock.schedule(10, () => {
    order.push("second");
  });
  clock.schedule(10, () => {
    order.push("third");
  });

  await clock.advance(20);
  expect(order).toEqual(["first", "second", "third", "late"]);
  expect(clock.now()).toBe(20);
});

test("advanceUntil does not move the clock when its predicate already holds", async () => {
  const clock = testClock(5_000);
  let calls = 0;
  await clock.advanceUntil(() => {
    calls += 1;
    return true;
  });
  expect(calls).toBe(1);
  expect(clock.now()).toBe(5_000);
  expect(clock.pendingCount()).toBe(0);
});

test("advanceUntil stops at the first due moment where the predicate holds", async () => {
  const clock = testClock(1_000);
  const seen: string[] = [];
  clock.schedule(1_100, () => {
    seen.push("first");
  });
  clock.schedule(1_200, () => {
    seen.push("second");
  });
  clock.schedule(1_500, () => {
    seen.push("late");
  });

  await clock.advanceUntil(() => seen.includes("first"));
  expect(seen).toEqual(["first"]);
  expect(clock.now()).toBe(1_100);
  expect(clock.pendingCount()).toBe(2);
  expect(clock.nextDueAt()).toBe(1_200);
});

test("advanceUntil accepts an async predicate and checks it as failures happen", async () => {
  const clock = testClock(0);
  const seen: string[] = [];
  clock.schedule(5, () => {
    throw new Error("boom");
  });
  clock.schedule(10, () => {
    seen.push("ok");
  });

  await clock.advanceUntil(async () => seen.length > 0, { timeoutMs: 50 });
  expect(seen).toEqual(["ok"]);
  expect(clock.now()).toBe(10);
  expect(clock.failures().map((error) => error.message)).toEqual(["boom"]);
});

test("advanceUntil with stepMs moves in bounded chunks and stops at a due callback", async () => {
  const clock = testClock(0);
  const seen: number[] = [];
  clock.schedule(25, () => {
    seen.push(clock.now());
  });
  clock.schedule(70, () => {
    seen.push(clock.now());
  });

  await clock.advanceUntil(() => seen.length === 1, { stepMs: 10, timeoutMs: 100 });
  expect(seen).toEqual([25]);
  expect(clock.now()).toBe(25);
  expect(clock.pendingCount()).toBe(1);
  expect(clock.nextDueAt()).toBe(70);
});

test("advanceUntil with stepMs stops at the chunk boundary that makes the predicate hold", async () => {
  const clock = testClock(0);
  await clock.advanceUntil(() => clock.now() >= 25, { stepMs: 10, timeoutMs: 100 });
  expect(clock.now()).toBe(30);
});

test("advanceUntil is bounded by timeoutMs and reports why it stopped", async () => {
  const clock = testClock(0);
  clock.schedule(10, () => {});

  let failure: Error | undefined;
  try {
    await clock.advanceUntil(() => false, { timeoutMs: 25 });
  } catch (error) {
    failure = error as Error;
  }
  expect(failure).toBeInstanceOf(Error);
  expect(failure?.message).toContain("25 ms timeout");
  expect(failure?.message).toContain("pending 0");
  expect(clock.now()).toBe(25);
  expect(clock.pendingCount()).toBe(0);
});

test("advanceUntil stops work that reschedules itself at the same moment", async () => {
  const clock = testClock(0);
  let runs = 0;
  const again = (): void => {
    runs += 1;
    clock.schedule(clock.now(), again);
  };
  clock.schedule(0, again);

  await expect(
    clock.advanceUntil(() => runs >= 100_000, { maxSteps: 5, timeoutMs: 1_000 }),
  ).rejects.toThrow("5-step budget");
  expect(runs).toBe(5);
  expect(clock.now()).toBe(0);
  expect(clock.pendingCount()).toBe(1);
});

test("advanceUntil rejects invalid bounds and a non-function predicate", async () => {
  const clock = testClock(0);
  await expect(clock.advanceUntil(() => true, { timeoutMs: -1 })).rejects.toThrow(TypeError);
  await expect(clock.advanceUntil(() => true, { timeoutMs: Number.POSITIVE_INFINITY })).rejects.toThrow(TypeError);
  await expect(clock.advanceUntil(() => true, { maxSteps: 0 })).rejects.toThrow(TypeError);
  await expect(clock.advanceUntil(() => true, { maxSteps: 1.5 })).rejects.toThrow(TypeError);
  await expect(clock.advanceUntil(() => true, { stepMs: 0 })).rejects.toThrow(TypeError);
  await expect(clock.advanceUntil(null as unknown as () => boolean)).rejects.toThrow(TypeError);
});
