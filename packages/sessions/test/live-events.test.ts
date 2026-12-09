import { describe, expect, test } from "bun:test";

import {
  LifeEventHub,
  StoredSessionEventSchema,
  harnessId,
  harnessKind,
  machineId,
  sessionId,
  toolSummary,
} from "@niwa-labs/harness";
import type {
  DeliveryReceipt,
  Harness,
  SessionControl,
  SessionEvent,
  SessionId,
  SessionRecord,
  SessionState,
  StartedSession,
} from "@niwa-labs/harness";
import { SIGNAL_HANDLER, plugin } from "@niwa-labs/plugin";
import { createNiwa, eventually, openBoxes, tempHome } from "@niwa-labs/testing";

import {
  SessionActivity,
  SessionEventBus,
  SessionEventObserved,
  sessionRef,
  sessionStart,
  sessions,
} from "../src/index.ts";
import type { LiveSessionEvent, SessionEventObservedPayload } from "../src/index.ts";

const HARNESS = "events-harness";

function makeHarness(id = HARNESS): Harness {
  return {
    id: harnessId(id),
    kind: harnessKind("events-kind"),
    machine: machineId("m1"),
    home: "/tmp/events-home",
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: false,
        ask: false,
        structuredOutput: false,
        launch: { model: false, effort: [], modes: ["auto"] },
        tools: { niwaOnly: false, allow: false },
      },
    },
  };
}

class MultiSessionControl implements SessionControl {
  private seq = 0;
  private readonly hubs = new Map<string, LifeEventHub>();

  async start(): Promise<StartedSession> {
    this.seq += 1;
    const id = sessionId(harnessId(HARNESS), `native-${this.seq}`);
    this.hubs.set(id.native, new LifeEventHub({ bufferActivity: true }));
    return { session: id };
  }

  async resume(): Promise<void> {}

  async send(): Promise<DeliveryReceipt> {
    return { status: "started", turn: 1 };
  }

  async interrupt(): Promise<void> {}

  async ask(): Promise<never> {
    throw new Error("not used");
  }

  life(id: SessionId): AsyncIterable<SessionEvent> {
    const hub = this.hubs.get(id.native);
    if (hub === undefined) throw new Error(`unknown session ${id.native}`);
    return hub.stream();
  }

  async state(): Promise<SessionState> {
    return "idle";
  }

  emit(native: string, event: SessionEvent): void {
    this.hubs.get(native)?.emit(event);
  }

  async dispose(): Promise<void> {
    for (const hub of this.hubs.values()) hub.close();
  }
}

describe("SessionEventBus", () => {
  test("supports global, per-session, per-turn, and kind-filtered subscriptions plus stream teardown and error isolation", async () => {
    const bus = new SessionEventBus();
    const idA = sessionId(harnessId(HARNESS), "a");
    const idB = sessionId(harnessId(HARNESS), "b");
    const refA = sessionRef(idA);
    const refB = sessionRef(idB);

    const all: LiveSessionEvent[] = [];
    const onlyA: LiveSessionEvent[] = [];
    const onlyTurn2Tools: LiveSessionEvent[] = [];

    const offAll = bus.subscribe((entry) => all.push(entry));
    bus.subscribe(() => {
      throw new Error("broken subscriber");
    });
    const offA = bus.subscribe((entry) => onlyA.push(entry), { session: refA });
    const offTurn2 = bus.subscribe((entry) => onlyTurn2Tools.push(entry), {
      session: refA,
      turn: 2,
      kinds: ["tool-call"],
    });

    const controller = new AbortController();
    const streamed: LiveSessionEvent[] = [];
    const streaming = (async () => {
      for await (const entry of bus.stream({ session: refA }, { signal: controller.signal })) {
        streamed.push(entry);
      }
    })();

    const call1: SessionEvent = { kind: "tool-call", at: 1, callId: "c1", name: "Read", category: "read", target: "a.ts" };
    const call2: SessionEvent = { kind: "tool-call", at: 2, callId: "c2", name: "Bash", category: "shell", target: "ls" };
    const res2: SessionEvent = { kind: "tool-result", at: 3, callId: "c2", name: "Bash", category: "shell", ok: true };

    bus.publish({ session: refA, id: idA, turn: 1, event: call1 });
    bus.publish({ session: refB, id: idB, turn: 1, event: call1 });
    bus.publish({ session: refA, id: idA, turn: 2, event: call2 });
    bus.publish({ session: refA, id: idA, turn: 2, event: res2 });

    controller.abort();
    await streaming;

    expect(all).toHaveLength(4);
    expect(onlyA).toHaveLength(3);
    expect(onlyTurn2Tools.map((entry) => entry.event)).toEqual([call2]);
    expect(streamed.map((entry) => entry.event)).toEqual([call1, call2, res2]);

    offAll();
    offAll();
    offA();
    offTurn2();
    expect(bus.size).toBe(1);
    bus.close();
    expect(bus.closed).toBe(true);
    expect(bus.size).toBe(0);
  });

  test("bounds stream() queue with drop-oldest + dropped counter and reopens cleanly after close()", async () => {
    const bus = new SessionEventBus();
    const id = sessionId(harnessId(HARNESS), "bounded");
    const ref = sessionRef(id);

    const dropCounts: number[] = [];
    const controller = new AbortController();
    const stream = bus.stream({ session: ref }, { signal: controller.signal, highWaterMark: 2, onDrop: (n) => dropCounts.push(n) });
    const iter = stream[Symbol.asyncIterator]();

    // Start consuming (primes subscription) then publish a synchronous burst of 4 events before draining.
    const firstPromise = iter.next();
    for (let i = 1; i <= 4; i += 1) {
      bus.publish({
        session: ref,
        id,
        turn: 1,
        event: { kind: "tool-call", at: i, callId: `c${i}`, name: "Read", category: "read", target: `f${i}.ts` },
      });
    }
    // Events 1..4 arrived synchronously before the consumer resumed: highWaterMark=2 drops 1 & 2, keeps 3 & 4!
    expect(stream.dropped).toBe(2);
    expect(dropCounts).toEqual([1, 2]);

    const first = await firstPromise;
    const second = await iter.next();
    controller.abort();
    const done = await iter.next();

    expect(first.done).toBe(false);
    expect(second.done).toBe(false);
    expect(done.done).toBe(true);
    const targets = [first.value, second.value].map((entry) =>
      entry?.event.kind === "tool-call" ? entry.event.target : undefined,
    );
    expect(targets).toEqual(["f3.ts", "f4.ts"]);

    // Close then reopen: new subscribers receive events again cleanly.
    bus.close();
    expect(bus.closed).toBe(true);
    bus.reopen();
    expect(bus.closed).toBe(false);
    const afterReopen: LiveSessionEvent[] = [];
    const off = bus.subscribe((entry) => afterReopen.push(entry), { session: ref });
    bus.publish({
      session: ref,
      id,
      turn: 2,
      event: { kind: "activity", at: 10 },
    });
    off();
    expect(afterReopen).toHaveLength(1);
    expect(afterReopen[0]?.turn).toBe(2);
  });
});

describe("sessions live ephemeral event stream", () => {
  test("delivers unified SessionEvents in memory to bus and plugin observers without persisting tool chunks to journal.db", async () => {
    const home = await tempHome();
    const control = new MultiSessionControl();
    const sessionsPlugin = sessions({
      sandbox: openBoxes(),
      harnesses: [{ instance: makeHarness(), control }],
    });

    const signalObserved: SessionEventObservedPayload[] = [];
    const postProcessor = plugin("tool-counter", (api) => {
      api.offer(SIGNAL_HANDLER, {
        signal: SessionEventObserved,
        run: (payload) => {
          signalObserved.push(payload);
        },
      });
    });

    const host = createNiwa({ home: home.path });
    host.use(postProcessor);
    host.use(sessionsPlugin);

    try {
      await host.serve();
      const s1 = await host.call(sessionStart, { harness: HARNESS, prompt: "" });
      const s2 = await host.call(sessionStart, { harness: HARNESS, prompt: "" });

      const globalSeen: LiveSessionEvent[] = [];
      const s1Turn1Seen: LiveSessionEvent[] = [];
      const offGlobal = sessionsPlugin.events.subscribe((entry) => globalSeen.push(entry));
      const offTurn1 = sessionsPlugin.events.subscribe((entry) => s1Turn1Seen.push(entry), {
        session: s1.ref,
        turn: 1,
      });

      const controller = new AbortController();
      const streamedTools: LiveSessionEvent[] = [];
      const streamDone = (async () => {
        for await (const entry of sessionsPlugin.events.stream(
          { session: s1.ref, kinds: ["tool-call", "tool-result"] },
          { signal: controller.signal },
        )) {
          streamedTools.push(entry);
          if (streamedTools.length === 6) controller.abort();
        }
      })();

      // Emit a burst of tool calls & results on session 1 turn 1, plus one on session 2.
      control.emit("native-1", { kind: "turn-started", turn: 1, at: 100 });
      control.emit("native-1", { kind: "tool-call", at: 101, callId: "c1", name: "Read", category: "read", target: "README.md" });
      control.emit("native-1", { kind: "tool-result", at: 102, callId: "c1", name: "Read", category: "read", ok: true, output: "ok" });
      control.emit("native-1", { kind: "tool-call", at: 103, callId: "c2", name: "Edit", category: "edit", target: "src/app.ts" });
      control.emit("native-1", { kind: "tool-result", at: 104, callId: "c2", name: "Edit", category: "edit", ok: true });
      control.emit("native-1", { kind: "tool-call", at: 105, callId: "c3", name: "Bash", category: "shell", target: "bun test" });
      control.emit("native-1", { kind: "tool-result", at: 106, callId: "c3", name: "Bash", category: "shell", ok: false, output: "fail" });
      control.emit("native-1", {
        kind: "turn-ended",
        turn: 1,
        at: 110,
        outcome: "completed",
        answer: "done",
        readAnswer: async () => "fallback",
      });

      control.emit("native-2", { kind: "turn-started", turn: 1, at: 120 });
      control.emit("native-2", { kind: "tool-call", at: 121, callId: "x1", name: "Grep", category: "search", target: "foo" });
      control.emit("native-2", { kind: "turn-ended", turn: 1, at: 125, outcome: "completed" });

      await streamDone;
      await eventually(
        () =>
          globalSeen.some((e) => e.session === s1.ref && e.event.kind === "turn-ended") &&
          globalSeen.some((e) => e.session === s2.ref && e.event.kind === "turn-ended") &&
          signalObserved.filter((e) => e.session === s1.ref).length >= 8,
      );

      offGlobal();
      offTurn1();

      // Stream and per-turn subscriber got every live tool event with normalized categories.
      expect(streamedTools).toHaveLength(6);
      expect(s1Turn1Seen.map((e) => e.event.kind)).toEqual([
        "turn-started",
        "tool-call",
        "tool-result",
        "tool-call",
        "tool-result",
        "tool-call",
        "tool-result",
        "turn-ended",
      ]);

      // Internal readAnswer callback is stripped from published live turn-ended events.
      const ended = s1Turn1Seen.find((e) => e.event.kind === "turn-ended")?.event;
      expect(ended?.kind === "turn-ended" && "readAnswer" in ended).toBe(false);

      // Post-processing plugin using toolSummary gets identical results on live vs offline events.
      const liveS1Summary = toolSummary(
        signalObserved.filter((entry) => entry.session === s1.ref).map((entry) => entry.event),
      );
      const offlineEquivalent: SessionRecord[] = [
        StoredSessionEventSchema.parse({ kind: "tool-call", callId: "c1", name: "Read", category: "read", target: "README.md", locator: "1" }),
        StoredSessionEventSchema.parse({ kind: "tool-result", callId: "c1", name: "Read", ok: true, output: "ok", locator: "2" }),
        StoredSessionEventSchema.parse({ kind: "tool-call", callId: "c2", name: "Edit", category: "edit", target: "src/app.ts", locator: "3" }),
        StoredSessionEventSchema.parse({ kind: "tool-result", callId: "c2", name: "Edit", ok: true, locator: "4" }),
        StoredSessionEventSchema.parse({ kind: "tool-call", callId: "c3", name: "Bash", category: "shell", target: "bun test", locator: "5" }),
        StoredSessionEventSchema.parse({ kind: "tool-result", callId: "c3", name: "Bash", ok: false, output: "fail", locator: "6" }),
      ];
      expect(liveS1Summary).toEqual({
        total: 3,
        byCategory: { read: 1, edit: 1, shell: 1 },
        byName: { Read: 1, Edit: 1, Bash: 1 },
        results: { total: 3, succeeded: 2, failed: 1 },
      });
      expect(toolSummary(offlineEquivalent)).toEqual(liveS1Summary);

      // SQLite journal.db MUST NOT contain per-tool-call records — only throttled activity + lifecycle.
      const activities = await host.records.read({ types: [SessionActivity] });
      const s1Activities = activities.filter((r) => r.data.session === s1.ref);
      expect(s1Activities.length).toBeLessThanOrEqual(1);
    } finally {
      await host.close();
      await control.dispose();
      await home.cleanup();
    }
  });
});
