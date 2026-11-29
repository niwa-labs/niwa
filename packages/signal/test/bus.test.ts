import { describe, expect, test } from "bun:test";
import { z } from "zod";

import {
  SignalError,
  bail,
  bindSignalOffers,
  continueSignal,
  createSignalBus,
  ephemeralSignal,
} from "../src/index.ts";
import type { SignalTelemetryEvent } from "../src/index.ts";

describe("SignalBus observe", () => {
  test("freezes payload once per dispatch and snapshots active listeners", async () => {
    const Event = ephemeralSignal({
      name: "test.snapshot",
      mode: "observe",
      payload: z.object({ nested: z.object({ count: z.number() }) }),
    });

    const bus = createSignalBus();
    const seenRefs: unknown[] = [];
    let lateCalled = false;

    bus.on(Event, (payload) => {
      seenRefs.push(payload);
      expect(Object.isFrozen(payload)).toBe(true);
      expect(Object.isFrozen(payload.nested)).toBe(true);
      // Registering a new listener during dispatch must not fire for this dispatch.
      bus.on(Event, () => {
        lateCalled = true;
      });
    });
    bus.on(Event, (payload) => {
      seenRefs.push(payload);
    });

    const input = { nested: { count: 1 } };
    const result = bus.observe(Event, input);
    expect(result).toEqual({ delivered: 2, dropped: 0 });
    // Caller's original object stays unfrozen.
    expect(Object.isFrozen(input)).toBe(false);

    await bus.drain();
    expect(seenRefs).toHaveLength(2);
    expect(seenRefs[0]).toBe(seenRefs[1]);
    expect(lateCalled).toBe(false);
    await bus.dispose();
  });

  test("contains handler errors without aborting sibling listeners and emits telemetry", async () => {
    const Ping = ephemeralSignal({
      name: "test.ping",
      mode: "observe",
      payload: z.object({ id: z.string() }),
    });

    const telemetry: SignalTelemetryEvent[] = [];
    const bus = createSignalBus({ onTelemetry: (e) => telemetry.push(e) });
    const received: string[] = [];

    bus.on(
      Ping,
      () => {
        throw new Error("sync boom");
      },
      { id: "bad-sync" },
    );
    bus.on(
      Ping,
      async () => {
        throw new Error("async boom");
      },
      { id: "bad-async" },
    );
    bus.on(
      Ping,
      (payload) => {
        received.push(payload.id);
      },
      { id: "good" },
    );

    const res = bus.observe(Ping, { id: "p1" });
    expect(res).toEqual({ delivered: 3, dropped: 0 });
    await bus.drain();

    expect(received).toEqual(["p1"]);
    expect(telemetry.filter((e) => e.kind === "handler-error").map((e) => e.handlerId)).toEqual(["bad-sync", "bad-async"]);
    await bus.dispose();
  });

  test("enforces bounded per-listener queues and reports drop telemetry", async () => {
    const Tick = ephemeralSignal({
      name: "test.tick",
      mode: "observe",
      payload: z.object({ n: z.number() }),
    });

    const telemetry: SignalTelemetryEvent[] = [];
    const bus = createSignalBus({ onTelemetry: (e) => telemetry.push(e) });
    const keptOldest: number[] = [];
    const keptNewest: number[] = [];

    bus.on(
      Tick,
      (p) => {
        keptOldest.push(p.n);
      },
      { id: "q-old", queueCapacity: 2, queuePolicy: "drop-oldest" },
    );
    bus.on(
      Tick,
      (p) => {
        keptNewest.push(p.n);
      },
      { id: "q-new", queueCapacity: 2, queuePolicy: "drop-newest" },
    );

    const r1 = bus.observe(Tick, { n: 1 });
    const r2 = bus.observe(Tick, { n: 2 });
    const r3 = bus.observe(Tick, { n: 3 });
    const r4 = bus.observe(Tick, { n: 4 });

    expect(r1).toEqual({ delivered: 2, dropped: 0 });
    expect(r2).toEqual({ delivered: 2, dropped: 0 });
    expect(r3).toEqual({ delivered: 1, dropped: 1 });
    expect(r4).toEqual({ delivered: 1, dropped: 1 });

    await bus.drain();
    expect(keptOldest).toEqual([3, 4]);
    expect(keptNewest).toEqual([1, 2]);
    const drops = telemetry.filter((e) => e.kind === "queue-drop");
    expect(drops).toHaveLength(4);
    await bus.dispose();
  });

  test("deduplicates alias lists so a matching handler fires at most once", async () => {
    const Event = ephemeralSignal({
      name: "test.alias",
      mode: "observe",
      payload: z.object({ names: z.array(z.string()) }),
    });

    const bus = createSignalBus();
    let count = 0;
    bus.on(
      Event,
      () => {
        count += 1;
      },
      { match: "alpha|beta", key: "names" },
    );

    bus.observe(Event, { names: ["alpha", "beta", "gamma"] });
    await bus.drain();
    expect(count).toBe(1);
    await bus.dispose();
  });
});

describe("SignalBus bail", () => {
  test("executes sequentially in (-priority, registrationOrder) and preserves falsy bail values", async () => {
    const Pick = ephemeralSignal({
      name: "test.pick",
      mode: "bail",
      payload: z.object({ want: z.union([z.literal(0), z.literal(""), z.literal(false), z.literal("none")]) }),
      result: z.union([z.number(), z.string(), z.boolean()]),
    });

    const bus = createSignalBus();
    const trace: string[] = [];

    bus.on(
      Pick,
      () => {
        trace.push("p0-first");
        return continueSignal();
      },
      { id: "p0-first", priority: 0 },
    );
    bus.on(
      Pick,
      async (payload) => {
        trace.push("p10");
        if (payload.want === 0) return bail(0);
        return continueSignal();
      },
      { id: "p10", priority: 10 },
    );
    bus.on(
      Pick,
      (payload) => {
        trace.push("p0-second");
        if (payload.want === "" || payload.want === false) return bail(payload.want);
        return undefined;
      },
      { id: "p0-second", priority: 0 },
    );
    bus.on(
      Pick,
      () => {
        trace.push("p-5");
        return bail("fallback");
      },
      { id: "p-5", priority: -5 },
    );

    const zero = await bus.bail(Pick, { want: 0 });
    expect(zero).toEqual({ bailed: true, value: 0, handlerId: "p10", owner: "root" });
    expect(trace).toEqual(["p10"]);

    trace.length = 0;
    const empty = await bus.bail(Pick, { want: "" });
    expect(empty).toEqual({ bailed: true, value: "", handlerId: "p0-second", owner: "root" });
    expect(trace).toEqual(["p10", "p0-first", "p0-second"]);

    trace.length = 0;
    const boolFalse = await bus.bail(Pick, { want: false });
    expect(boolFalse).toEqual({ bailed: true, value: false, handlerId: "p0-second", owner: "root" });
    expect(trace).toEqual(["p10", "p0-first", "p0-second"]);

    trace.length = 0;
    const none = await bus.bail(Pick, { want: "none" });
    expect(none).toEqual({ bailed: true, value: "fallback", handlerId: "p-5", owner: "root" });
    expect(trace).toEqual(["p10", "p0-first", "p0-second", "p-5"]);

    await bus.dispose();
  });

  test("validates bailed result schema and respects fail-closed vs drop-with-telemetry", async () => {
    const Strict = ephemeralSignal({
      name: "test.strict",
      mode: "bail",
      payload: z.object({}),
      result: z.object({ ok: z.boolean() }),
    });
    const Permissive = ephemeralSignal({
      name: "test.permissive",
      mode: "bail",
      payload: z.object({}),
      result: z.object({ ok: z.boolean() }),
      onError: "drop-with-telemetry",
    });

    const telemetry: SignalTelemetryEvent[] = [];
    const bus = createSignalBus({ onTelemetry: (e) => telemetry.push(e) });

    bus.on(Strict, () => bail({ ok: "not-a-bool" } as never), { id: "bad-result" });
    await expect(bus.bail(Strict, {})).rejects.toMatchObject({ code: "invalid-result" });

    bus.on(
      Permissive,
      () => {
        throw new Error("boom");
      },
      { id: "throws", priority: 10 },
    );
    bus.on(Permissive, () => bail({ ok: "bad" } as never), { id: "bad-shape", priority: 5 });
    bus.on(Permissive, () => bail({ ok: true }), { id: "good", priority: 1 });

    const res = await bus.bail(Permissive, {});
    expect(res).toEqual({ bailed: true, value: { ok: true }, handlerId: "good", owner: "root" });
    expect(telemetry.some((e) => e.kind === "handler-error" && e.handlerId === "throws")).toBe(true);
    expect(telemetry.some((e) => e.kind === "invalid-result" && e.handlerId === "bad-shape")).toBe(true);
    await bus.dispose();
  });

  test("detects bail cycles and enforces maxDepth <= 32 via AsyncLocalStorage", async () => {
    const Self = ephemeralSignal({
      name: "test.self",
      mode: "bail",
      payload: z.object({}),
      result: z.boolean(),
      onError: "drop-with-telemetry",
    });
    const bus = createSignalBus({ maxDepth: 4 });
    bus.on(Self, async () => {
      await bus.bail(Self, {});
      return continueSignal();
    });
    await expect(bus.bail(Self, {})).rejects.toMatchObject({ code: "signal-cycle" });

    const chain = Array.from({ length: 5 }, (_, i) =>
      ephemeralSignal({
        name: `test.chain.${i}`,
        mode: "bail",
        payload: z.object({}),
        result: z.number(),
      }),
    );
    for (let i = 0; i < chain.length - 1; i += 1) {
      const next = chain[i + 1]!;
      bus.on(chain[i]!, async () => {
        await bus.bail(next, {});
        return continueSignal();
      });
    }
    await expect(bus.bail(chain[0]!, {})).rejects.toMatchObject({ code: "signal-depth" });
    await bus.dispose();
  });

  test("isolates distinct signal tokens that share the same name", async () => {
    const TokenA = ephemeralSignal({
      name: "shared.name",
      mode: "observe",
      payload: z.object({ a: z.number() }),
    });
    const TokenB = ephemeralSignal({
      name: "shared.name",
      mode: "observe",
      payload: z.object({ b: z.string() }),
    });
    const BailA = ephemeralSignal({
      name: "shared.bail",
      mode: "bail",
      payload: z.object({ x: z.number() }),
      result: z.string(),
    });
    const BailB = ephemeralSignal({
      name: "shared.bail",
      mode: "bail",
      payload: z.object({ y: z.string() }),
      result: z.number(),
    });

    const bus = createSignalBus();
    const seenA: number[] = [];
    const seenB: string[] = [];

    bus.on(TokenA, (p) => {
      seenA.push(p.a);
    });
    bus.on(TokenB, (p) => {
      seenB.push(p.b);
    });
    bus.on(BailA, async () => {
      // Dispatching a distinct same-named bail token is not a cycle.
      const inner = await bus.bail(BailB, { y: "ok" });
      return inner.bailed ? bail(`got:${inner.value}`) : continueSignal();
    });
    bus.on(BailB, () => bail(99));

    bus.observe(TokenA, { a: 1 });
    await bus.drain();
    expect(seenA).toEqual([1]);
    expect(seenB).toEqual([]);

    const res = await bus.bail(BailA, { x: 7 });
    expect(res).toEqual({ bailed: true, value: "got:99", owner: "root" });
    await bus.dispose();
  });

  test("scope.dispose() drains in-flight async bail handlers before running LIFO disposers", async () => {
    const Gate = ephemeralSignal({
      name: "test.bail.drain",
      mode: "bail",
      payload: z.object({}),
      result: z.string(),
    });

    const bus = createSignalBus();
    const scope = bus.scope("worker");
    const events: string[] = [];

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });

    scope.onDispose(() => {
      events.push("disposer-ran");
    });
    scope.on(Gate, async () => {
      started();
      await gate;
      events.push("bail-settled");
      return bail("done");
    });

    const bailPromise = bus.bail(Gate, {});
    await startedPromise;

    const disposePromise = scope.dispose();
    await Promise.resolve();
    expect(events).toEqual([]);

    release();
    const [result] = await Promise.all([bailPromise, disposePromise]);
    expect(result).toEqual({ bailed: true, value: "done", owner: "worker" });
    expect(events).toEqual(["bail-settled", "disposer-ran"]);
    await bus.dispose();
  });
});

describe("SignalScope derive, leave-vs-settled LIFO teardown, and bindSignalOffers", () => {
  test("derived scopes propagate originTag, monotonically strip privileged keys, and enforce leave -> drain -> LIFO dispose", async () => {
    const Note = ephemeralSignal({
      name: "test.note",
      mode: "observe",
      payload: z.object({
        text: z.string(),
        trusted: z.boolean().optional(),
        customSecret: z.string().optional(),
      }),
    });

    const bus = createSignalBus();
    const seen: Array<{ text: string; trusted?: boolean; customSecret?: string; origin?: string }> = [];
    const lifecycle: string[] = [];

    let releaseWork!: () => void;
    const workGate = new Promise<void>((resolve) => {
      releaseWork = resolve;
    });
    let workStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      workStarted = resolve;
    });

    const parent = bus.scope("parent", { originTag: "sandbox", stripPrivileged: true });
    parent.onDispose(() => {
      lifecycle.push("parent-dispose-1");
    });

    const child = parent.derive({
      owner: "child",
      stripPrivileged: ["customSecret"],
    });
    child.onDispose(() => {
      lifecycle.push("child-dispose-1");
    });
    child.onDispose(() => {
      lifecycle.push("child-dispose-2");
    });
    parent.onDispose(() => {
      lifecycle.push("parent-dispose-2");
    });

    child.on(Note, async (payload, meta) => {
      workStarted();
      await workGate;
      seen.push({ ...payload, origin: meta.origin });
      lifecycle.push("handler-settled");
    });

    // Dispatch through child: both `trusted` (from parent) and `customSecret` (from child) are stripped.
    child.observe(Note, { text: "hello", trusted: true, customSecret: "shh" });
    await startedPromise;

    // Begin leave: stops new admissions immediately, but does not run disposers until drain completes.
    parent.leave();
    expect(parent.state).toBe("leaving");
    expect(child.state).toBe("leaving");
    expect(() => parent.observe(Note, { text: "after-leave" })).toThrow(SignalError);
    expect(() => child.on(Note, () => undefined)).toThrow(SignalError);
    // Dispatches from root ignore handlers belonging to leaving scopes.
    expect(bus.observe(Note, { text: "from-root" })).toEqual({ delivered: 0, dropped: 0 });

    const disposing = parent.dispose();
    // Disposers have not run yet because in-flight work is still blocked on workGate.
    await Promise.resolve();
    expect(lifecycle).toEqual([]);

    releaseWork();
    await disposing;

    expect(parent.state).toBe("disposed");
    expect(child.state).toBe("disposed");
    expect(seen).toEqual([{ text: "hello", origin: "sandbox" }]);
    // Handler settled first, then parent cleanup unwound in strict LIFO order:
    // parent-dispose-2 -> child (child-dispose-2 -> child-dispose-1) -> parent-dispose-1.
    expect(lifecycle).toEqual([
      "handler-settled",
      "parent-dispose-2",
      "child-dispose-2",
      "child-dispose-1",
      "parent-dispose-1",
    ]);

    await bus.dispose();
  });

  test("bindSignalOffers binds observe and bail offers and cleans up on dispose", async () => {
    const Obs = ephemeralSignal({ name: "bind.obs", mode: "observe", payload: z.object({ v: z.number() }) });
    const Gate = ephemeralSignal({ name: "bind.gate", mode: "bail", payload: z.object({ n: z.number() }), result: z.string() });

    const bus = createSignalBus();
    const seen: number[] = [];

    const unbind = bindSignalOffers(bus, [
      {
        plugin: "plugin-a",
        value: {
          signal: Obs,
          id: "obs-a",
          run: (p: { v: number }) => {
            seen.push(p.v);
          },
        },
      },
      {
        plugin: "plugin-b",
        value: {
          signal: Gate,
          id: "gate-b",
          priority: 5,
          match: { path: { n: 42 } },
          run: () => bail("matched-42"),
        },
      },
    ]);

    bus.observe(Obs, { v: 7 });
    await bus.drain();
    expect(seen).toEqual([7]);

    const hit = await bus.bail(Gate, { n: 42 });
    expect(hit).toEqual({ bailed: true, value: "matched-42", handlerId: "gate-b", owner: "plugin-b" });

    const miss = await bus.bail(Gate, { n: 1 });
    expect(miss).toEqual({ bailed: false });

    await unbind();
    expect(bus.observe(Obs, { v: 8 })).toEqual({ delivered: 0, dropped: 0 });
    expect(await bus.bail(Gate, { n: 42 })).toEqual({ bailed: false });
    await bus.dispose();
  });
});
