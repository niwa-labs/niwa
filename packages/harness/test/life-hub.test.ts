import { describe, expect, test } from "bun:test";

import { DEFAULT_LIFE_BUFFER_LIMIT, LifeEventHub, modelName } from "../src/index.ts";
import type { LifeEvent } from "../src/index.ts";

describe("LifeEventHub", () => {
  test("buffers non-activity events before first watcher and replays them once", async () => {
    const hub = new LifeEventHub();
    hub.emit({ kind: "model", model: modelName("claude-sonnet-4-6") });
    hub.emit({ kind: "activity", at: 100, detail: "ignored-early" });
    hub.emit({ kind: "turn-started", turn: 1, at: 110 });
    hub.emit({ kind: "turn-ended", turn: 1, at: 200, outcome: "completed" });

    expect(hub.bufferedCount).toBe(3);

    const firstSeen: (LifeEvent | undefined)[] = [];
    const unsub1 = hub.attach((event) => firstSeen.push(event));
    expect(hub.bufferedCount).toBe(0);
    expect(hub.watcherCount).toBe(1);
    expect(firstSeen.map((e) => e?.kind)).toEqual(["model", "turn-started", "turn-ended"]);

    const secondSeen: (LifeEvent | undefined)[] = [];
    const unsub2 = hub.attach((event) => secondSeen.push(event));
    expect(secondSeen).toEqual([]);
    expect(hub.watcherCount).toBe(2);

    hub.emit({ kind: "activity", at: 300, detail: "live-activity" });
    expect(firstSeen.at(-1)).toEqual({ kind: "activity", at: 300, detail: "live-activity" });
    expect(secondSeen).toEqual([{ kind: "activity", at: 300, detail: "live-activity" }]);

    unsub1();
    unsub1();
    expect(hub.watcherCount).toBe(1);
    hub.emit({ kind: "turn-started", turn: 2, at: 400 });
    expect(firstSeen.length).toBe(4);
    expect(secondSeen.length).toBe(2);

    unsub2();
    expect(hub.watcherCount).toBe(0);
  });

  test("enforces bounded buffer limit and optional bufferActivity", () => {
    expect(DEFAULT_LIFE_BUFFER_LIMIT).toBe(64);
    expect(() => new LifeEventHub({ bufferLimit: -1 })).toThrow(RangeError);
    expect(() => new LifeEventHub({ bufferLimit: 1.5 })).toThrow(RangeError);

    const bounded = new LifeEventHub({ bufferLimit: 2 });
    bounded.emit({ kind: "turn-started", turn: 1 });
    bounded.emit({ kind: "turn-ended", turn: 1, outcome: "completed" });
    bounded.emit({ kind: "turn-started", turn: 2 });
    expect(bounded.bufferedCount).toBe(2);

    const seen: (LifeEvent | undefined)[] = [];
    bounded.attach((e) => seen.push(e));
    expect(seen).toEqual([
      { kind: "turn-ended", turn: 1, outcome: "completed" },
      { kind: "turn-started", turn: 2 },
    ]);

    const withActivity = new LifeEventHub({ bufferActivity: true });
    withActivity.emit({ kind: "activity", at: 10, detail: "kept" });
    const activitySeen: (LifeEvent | undefined)[] = [];
    withActivity.attach((e) => activitySeen.push(e));
    expect(activitySeen).toEqual([{ kind: "activity", at: 10, detail: "kept" }]);
  });

  test("stream() yields buffered and live events in order, drains on close, and cleans up on break", async () => {
    const hub = new LifeEventHub();
    hub.emit({ kind: "turn-started", turn: 1 });

    const collected: LifeEvent[] = [];
    const reader = (async () => {
      for await (const event of hub.stream()) {
        collected.push(event);
      }
    })();

    await Promise.resolve();
    hub.emit({ kind: "activity", at: 50, detail: "working" });
    hub.emit({ kind: "turn-ended", turn: 1, outcome: "completed" });
    hub.close();
    hub.close();
    hub.emit({ kind: "turn-started", turn: 2 });

    await reader;
    expect(hub.closed).toBe(true);
    expect(hub.watcherCount).toBe(0);
    expect(collected).toEqual([
      { kind: "turn-started", turn: 1 },
      { kind: "activity", at: 50, detail: "working" },
      { kind: "turn-ended", turn: 1, outcome: "completed" },
    ]);
  });

  test("replays buffered pre-watch events even when closed before the first stream attaches", async () => {
    const hub = new LifeEventHub();
    hub.emit({ kind: "turn-started", turn: 1 });
    hub.emit({ kind: "turn-ended", turn: 1, outcome: "completed" });
    hub.close();

    const first: LifeEvent[] = [];
    for await (const event of hub.stream()) first.push(event);
    expect(first).toEqual([
      { kind: "turn-started", turn: 1 },
      { kind: "turn-ended", turn: 1, outcome: "completed" },
    ]);

    const second: LifeEvent[] = [];
    for await (const event of hub.stream()) second.push(event);
    expect(second).toEqual([]);
  });

  test("isolates broken watchers and cleans up early-breaking stream consumers", async () => {
    const hub = new LifeEventHub();
    const healthy: (LifeEvent | undefined)[] = [];
    hub.attach(() => {
      throw new Error("watcher boom");
    });
    hub.attach((e) => healthy.push(e));

    const early: LifeEvent[] = [];
    const consumer = (async () => {
      for await (const event of hub.stream()) {
        early.push(event);
        break;
      }
    })();

    await Promise.resolve();
    expect(hub.watcherCount).toBe(3);

    hub.emit({ kind: "turn-started", turn: 1 });
    await consumer;
    expect(early).toEqual([{ kind: "turn-started", turn: 1 }]);
    expect(hub.watcherCount).toBe(2);

    hub.emit({ kind: "turn-ended", turn: 1, outcome: "completed" });
    hub.close();
    expect(healthy).toEqual([
      { kind: "turn-started", turn: 1 },
      { kind: "turn-ended", turn: 1, outcome: "completed" },
      undefined,
    ]);
  });
});
