import { expect, test } from "bun:test";

import { ReplaySettleOrder } from "../src/replay-order.ts";

test("replays Promise.all continuations strictly in ascending settledSeq order (3 -> 1 -> 2)", async () => {
  const settledSeq = new Map<string, number>([
    ["k3", 1],
    ["k1", 2],
    ["k2", 3],
  ]);
  const order = new ReplaySettleOrder(settledSeq);
  expect(order.recorded()).toEqual(["k3", "k1", "k2"]);

  const completed: string[] = [];
  const results = await Promise.all([
    order.resolve("k1", "v1").then((v) => {
      completed.push("k1");
      return v;
    }),
    order.resolve("k2", "v2").then((v) => {
      completed.push("k2");
      return v;
    }),
    order.resolve("k3", "v3").then((v) => {
      completed.push("k3");
      return v;
    }),
  ]);

  expect(results).toEqual(["v1", "v2", "v3"]);
  expect(completed).toEqual(["k3", "k1", "k2"]);
  expect(order.pendingCount()).toBe(0);
});

test("replays Promise.race winner deterministically by lowest settledSeq (k3 beats k1 and k2)", async () => {
  const settledSeq = new Map<string, number>([
    ["k3", 10],
    ["k1", 20],
    ["k2", 30],
  ]);
  const order = new ReplaySettleOrder(settledSeq);

  const winner = await Promise.race([
    order.resolve("k1", { key: "k1", value: 1 }),
    order.resolve("k2", { key: "k2", value: 2 }),
    order.resolve("k3", { key: "k3", value: 3 }),
  ]);

  expect(winner).toEqual({ key: "k3", value: 3 });
});

test("preserves ordering across nested post-join continuations (k3 -> k4 -> k1 -> k2)", async () => {
  const order = ReplaySettleOrder.fromSteps([
    { key: "k2", settledSeq: 40 },
    { key: "k4", settledSeq: 20 },
    { key: "k1", settledSeq: 30 },
    { key: "k3", settledSeq: 10 },
    { key: "unrecorded-running" },
  ]);

  expect(order.recorded()).toEqual(["k3", "k4", "k1", "k2"]);
  expect(order.settledSeqOf("k4")).toBe(20);
  expect(order.positionOf("unrecorded-running")).toBeUndefined();

  const trace: string[] = [];
  const branchA = order.resolve("k1", "v1").then(() => trace.push("k1"));
  const branchB = order.resolve("k2", "v2").then(() => trace.push("k2"));
  const branchC = order.resolve("k3", "v3").then(async () => {
    trace.push("k3");
    await order.resolve("k4", "v4");
    trace.push("k4");
  });

  await Promise.all([branchA, branchB, branchC]);
  expect(trace).toEqual(["k3", "k4", "k1", "k2"]);
});

test("never blocks live steps or unsequenced steps behind cached parked steps", async () => {
  const order = new ReplaySettleOrder(
    new Map([
      ["k3", 1],
      ["k1", 2],
    ]),
    { deadlockTimeoutMs: null },
  );

  // k1 is parked waiting for k3, which has not arrived yet.
  let k1Resolved = false;
  const k1Promise = order.resolve("k1", "cached-1").then(() => {
    k1Resolved = true;
  });
  expect(order.pendingCount()).toBe(1);

  // A live / unsequenced step resolves immediately without waiting for k3.
  const liveValue = await order.resolve("live-step", "live-ok");
  expect(liveValue).toBe("live-ok");
  expect(k1Resolved).toBe(false);

  // Now k3 arrives: releases k3 then k1.
  await order.resolve("k3", "cached-3");
  await k1Promise;
  expect(k1Resolved).toBe(true);
});

test("does not deadlock when a branch skips an earlier cached step (automatic timeout)", async () => {
  const order = new ReplaySettleOrder(
    new Map([
      ["k3", 1],
      ["k4", 2],
      ["k1", 3],
      ["k2", 4],
    ]),
    { deadlockTimeoutMs: 20 },
  );

  // k3 and k4 are never reached on replay; k1 and k2 must still unblock in 3 -> 4 order.
  const settledOrder: string[] = [];
  const [v1, v2] = await Promise.all([
    order.resolve("k2", "v2").then((v) => {
      settledOrder.push("k2");
      return v;
    }),
    order.resolve("k1", "v1").then((v) => {
      settledOrder.push("k1");
      return v;
    }),
  ]);

  expect([v1, v2]).toEqual(["v2", "v1"]);
  expect(settledOrder).toEqual(["k1", "k2"]);
  expect(order.pendingCount()).toBe(0);
});

test("skip() and flushStalled() unblock downstream steps immediately in settledSeq order", async () => {
  const order = new ReplaySettleOrder(
    new Map([
      ["k3", 1],
      ["k1", 2],
      ["k2", 3],
    ]),
    { deadlockTimeoutMs: null },
  );

  const trace: string[] = [];
  const p = Promise.all([
    order.resolve("k2", "v2").then(() => trace.push("k2")),
    order.resolve("k1", "v1").then(() => trace.push("k1")),
  ]);

  expect(order.pendingCount()).toBe(2);
  expect(order.skip("k3")).toBe(true);
  await p;
  expect(trace).toEqual(["k1", "k2"]);

  // flushStalled jumps past multiple missing keys at once.
  const stalledOrder = new ReplaySettleOrder(
    [
      ["missing-a", 1],
      ["missing-b", 2],
      ["k1", 3],
      ["k2", 4],
    ],
    { deadlockTimeoutMs: null },
  );
  const stalledTrace: string[] = [];
  const stalledPromise = Promise.all([
    stalledOrder.resolve("k2", "v2").then(() => stalledTrace.push("k2")),
    stalledOrder.resolve("k1", "v1").then(() => stalledTrace.push("k1")),
  ]);
  expect(stalledOrder.flushStalled()).toBe(4);
  await stalledPromise;
  expect(stalledTrace).toEqual(["k1", "k2"]);
});

test("open() releases all parked promises in settledSeq order and keeps gate open", async () => {
  const order = new ReplaySettleOrder(
    new Map([
      ["k3", 1],
      ["k1", 2],
      ["k2", 3],
    ]),
    { deadlockTimeoutMs: null },
  );

  const trace: string[] = [];
  const p2 = order.resolve("k2", "v2").then(() => trace.push("k2"));
  const p1 = order.resolve("k1", "v1").then(() => trace.push("k1"));
  expect(order.isOpened()).toBe(false);
  expect(order.pendingCount()).toBe(2);

  order.open();
  expect(order.isOpened()).toBe(true);
  expect(order.pendingCount()).toBe(0);

  await Promise.all([p1, p2]);
  expect(trace).toEqual(["k1", "k2"]);

  // Calls after open() resolve immediately even for k3.
  expect(await order.resolve("k3", "v3")).toBe("v3");
});

test("reject() and throwing settle() callbacks respect settledSeq order and duplicate holds do not drop waiters", async () => {
  const order = new ReplaySettleOrder(
    new Map([
      ["k0", 1],
      ["k1", 2],
      ["k2", 3],
    ]),
    { deadlockTimeoutMs: null },
  );

  const events: string[] = [];
  const p2 = order.reject("k2", new Error("boom-2")).catch((err: Error) => {
    events.push(`err:${err.message}`);
  });
  const p1a = order.resolve("k1", "ok-1a").then((v) => events.push(v));
  const p1b = order
    .settle("k1", () => {
      throw new Error("sync-throw");
    })
    .catch((err: Error) => {
      events.push(`err:${err.message}`);
    });
  expect(order.pendingCount()).toBe(2);

  const p0 = order.resolve("k0", "ok-0").then((v) => events.push(v));
  await Promise.all([p0, p2, p1a, p1b]);
  expect(events).toEqual(["ok-0", "ok-1a", "err:sync-throw", "err:boom-2"]);
});
