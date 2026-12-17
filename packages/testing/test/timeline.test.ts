import { expect, test } from "bun:test";

import { TimelineRunner, testClock } from "../src/index.ts";
import type { WorldContext, WorldEvent } from "../src/index.ts";

test("a timeline runner defaults to virtual time zero and advances its clock", async () => {
  const world = new TimelineRunner();
  expect(world.now()).toBe(0);
  expect(world.clock.now()).toBe(0);
  expect(world.hostGeneration()).toBe(0);
  expect(world.events()).toEqual([]);

  await world.advance(250);
  expect(world.now()).toBe(250);
  expect(world.clock.now()).toBe(250);
});

test("a timeline runner can drive a clock the test already holds", async () => {
  const clock = testClock(42);
  const world = new TimelineRunner({ clock, start: 999 });
  expect(world.clock).toBe(clock);
  expect(world.now()).toBe(42);

  await world.advance(8);
  expect(clock.now()).toBe(50);
});

test("callbacks at absolute moments run in time order and keep insertion order on ties", async () => {
  const world: WorldContext = new TimelineRunner({ start: 0 });
  const order: string[] = [];
  world.at(30, () => {
    order.push("late");
  });
  world.at(10, () => {
    order.push("first");
  });
  world.at(10, () => {
    order.push("second");
  });
  world.at(20, () => {
    order.push("middle");
  });

  await world.advance(30);
  expect(order).toEqual(["first", "second", "middle", "late"]);
  expect(world.now()).toBe(30);
});

test("at can be cancelled and refuses a moment in the past", async () => {
  const world = new TimelineRunner({ start: 100 });
  const ran: string[] = [];
  const cancel = world.at(150, () => {
    ran.push("cancelled");
  });
  world.at(150, () => {
    ran.push("kept");
  });
  cancel();

  await world.advance(100);
  expect(ran).toEqual(["kept"]);
  expect(() => world.at(199, () => {})).toThrow(RangeError);
  expect(() => world.at(Number.NaN, () => {})).toThrow(TypeError);
  expect(() => world.at(300, null as unknown as () => void)).toThrow(TypeError);
});

test("emit records events at the virtual moment with stable sequence order", async () => {
  const world = new TimelineRunner({ start: 500 });
  const heard: WorldEvent[] = [];
  const stop = world.on((event) => heard.push(event));

  await world.advance(25);
  const first = world.emit("clock.tick");
  const second = world.emit({ type: "job.done", data: { name: "alpha" } });
  await world.advance(10);
  const third = world.emit("clock.tick", { round: 2 });

  expect(first).toEqual({ seq: 1, at: 525, type: "clock.tick" });
  expect(second).toEqual({ seq: 2, at: 525, type: "job.done", data: { name: "alpha" } });
  expect(third).toEqual({ seq: 3, at: 535, type: "clock.tick", data: { round: 2 } });
  expect(world.events()).toEqual([first, second, third]);
  expect(heard).toEqual([first, second, third]);

  stop();
  world.emit("clock.tick");
  expect(heard).toHaveLength(3);
  expect(world.events()).toHaveLength(4);
});

test("events emitted by callbacks at the same moment follow callback order", async () => {
  const world = new TimelineRunner({ start: 0 });
  world.at(10, () => {
    world.emit("from.first");
  });
  world.at(10, () => {
    world.emit("from.second");
  });

  await world.advance(10);
  expect(world.events().map((event) => [event.at, event.seq, event.type])).toEqual([
    [10, 1, "from.first"],
    [10, 2, "from.second"],
  ]);
});

test("emit rejects an empty event type and on rejects a non-function", () => {
  const world = new TimelineRunner();
  expect(() => world.emit("")).toThrow(TypeError);
  expect(() => world.emit({ type: "   " })).toThrow(TypeError);
  expect(() => world.on(null as unknown as () => void)).toThrow(TypeError);
});

test("restartHost stops then starts the host and records its boundary in order", async () => {
  const calls: string[] = [];
  const world = new TimelineRunner({
    start: 1_000,
    host: {
      stop: async () => {
        calls.push("stop");
      },
      start: async () => {
        calls.push("start");
      },
    },
  });
  world.emit("before");

  await world.restartHost();
  world.emit("after");

  expect(calls).toEqual(["stop", "start"]);
  expect(world.hostGeneration()).toBe(1);
  expect(world.events().map((event) => [event.at, event.seq, event.type])).toEqual([
    [1_000, 1, "before"],
    [1_000, 2, "host.restart"],
    [1_000, 3, "after"],
  ]);
  expect(world.events()[1]?.data).toEqual({ generation: 1 });
});

test("restartHost accepts close and serve aliases and a single restart callback", async () => {
  const calls: string[] = [];
  const viaAliases = new TimelineRunner({
    host: {
      close: () => {
        calls.push("close");
      },
      serve: async () => {
        calls.push("serve");
      },
    },
  });
  await viaAliases.restartHost();
  expect(calls).toEqual(["close", "serve"]);
  expect(viaAliases.hostGeneration()).toBe(1);

  const viaCallback = new TimelineRunner({
    restartHost: async () => {
      calls.push("restart");
    },
  });
  await viaCallback.restartHost();
  await viaCallback.restartHost();
  expect(calls).toEqual(["close", "serve", "restart", "restart"]);
  expect(viaCallback.hostGeneration()).toBe(2);
});

test("restartHost without host hooks still records a deterministic boundary", async () => {
  const world = new TimelineRunner({ start: 0 });
  await world.restartHost();
  expect(world.hostGeneration()).toBe(1);
  expect(world.events()).toEqual([{ seq: 1, at: 0, type: "host.restart", data: { generation: 1 } }]);
});

test("a failing host restart records the attempt and surfaces the error", async () => {
  const world = new TimelineRunner({
    restartHost: async () => {
      throw new Error("host refused to start");
    },
  });
  await expect(world.restartHost()).rejects.toThrow("host refused to start");
  expect(world.hostGeneration()).toBe(1);
  expect(world.events().map((event) => event.type)).toEqual(["host.restart"]);
});

test("a failing callback stays in the clock failures while the timeline keeps moving", async () => {
  const world = new TimelineRunner({ start: 0 });
  const seen: string[] = [];
  world.at(5, () => {
    throw new Error("callback broke");
  });
  world.at(10, () => {
    seen.push("after");
  });

  await world.advance(10);
  expect(seen).toEqual(["after"]);
  expect(world.clock.failures().map((error) => error.message)).toEqual(["callback broke"]);
});
