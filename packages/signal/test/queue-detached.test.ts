import { describe, expect, test } from "bun:test";

import { BoundedQueue, DetachedRuns } from "../src/index.ts";
import type { QueueDropEvent } from "../src/index.ts";

describe("BoundedQueue", () => {
  test("preserves FIFO order and tracks drop-oldest overflow with telemetry", () => {
    const drops: QueueDropEvent<string>[] = [];
    const q = new BoundedQueue<string>({
      capacity: 2,
      policy: "drop-oldest",
      onDrop: (event) => drops.push(event),
    });

    expect(q.push("a")).toBe(true);
    expect(q.push("b")).toBe(true);
    expect(q.push("c")).toBe(true);
    expect(q.size).toBe(2);
    expect(q.dropped).toBe(1);
    expect(drops).toEqual([{ policy: "drop-oldest", totalDropped: 1, capacity: 2, item: "a" }]);
    expect(q.peek()).toBe("b");
    expect(q.drain()).toEqual(["b", "c"]);
    expect(q.size).toBe(0);
    expect(q.shift()).toBeUndefined();
  });

  test("drops incoming items under drop-newest policy", () => {
    const drops: QueueDropEvent<number>[] = [];
    const q = new BoundedQueue<number>({
      capacity: 2,
      policy: "drop-newest",
      onDrop: (event) => drops.push(event),
    });

    expect(q.push(1)).toBe(true);
    expect(q.push(2)).toBe(true);
    expect(q.push(3)).toBe(false);
    expect(q.dropped).toBe(1);
    expect(drops[0]?.item).toBe(3);
    expect(q.drain()).toEqual([1, 2]);
  });

  test("handles ring-buffer wraparound across push/shift cycles", () => {
    const q = new BoundedQueue<number>({ capacity: 3 });
    q.push(0);
    q.push(1);
    for (let i = 2; i < 20; i += 1) {
      q.push(i);
      expect(q.shift()).toBe(i - 2);
    }
    expect(q.dropped).toBe(0);
    expect(q.size).toBe(2);
    expect(q.drain()).toEqual([18, 19]);
  });

  test("rejects non-positive or non-integer capacity", () => {
    expect(() => new BoundedQueue({ capacity: 0 })).toThrow(RangeError);
    expect(() => new BoundedQueue({ capacity: -1 })).toThrow(RangeError);
    expect(() => new BoundedQueue({ capacity: 1.5 })).toThrow(RangeError);
  });
});

describe("DetachedRuns", () => {
  test("drains multi-wave async continuations until quiescence and contains rejections", async () => {
    const runs = new DetachedRuns();
    const order: string[] = [];

    runs.track(
      Promise.resolve().then(async () => {
        order.push("wave-1");
        runs.track(
          new Promise<void>((resolve) => setTimeout(resolve, 10)).then(() => {
            order.push("wave-2");
            runs.track(
              Promise.resolve().then(() => {
                order.push("wave-3");
              }),
            );
          }),
        );
      }),
    );

    const rejected = runs.track(Promise.reject(new Error("boom")));
    rejected.catch(() => undefined);

    expect(runs.pending).toBe(2);
    await runs.drain();
    expect(runs.pending).toBe(0);
    expect(order).toEqual(["wave-1", "wave-2", "wave-3"]);
  });
});
