// Reactive subscriptions: persisted cursors, boot catch-up, filtering, concurrency, multi-type,
// handler failure isolation, and own-chain reentry protection.

import { expect, test } from "bun:test";

import { CORE_TYPES, action, grant, principalOf, record } from "@niwa-labs/core";
import type { Handler, RecordType, StoredRecord } from "@niwa-labs/core";
import { createNiwa } from "@niwa-labs/host";
import { plugin } from "@niwa-labs/plugin";
import type { HandlerOptions, Plugin } from "@niwa-labs/plugin";
import { eventually, tempHome } from "@niwa-labs/testing";
import { z } from "zod";

const Item = record("sub-test.item", z.object({ n: z.number(), kind: z.string().optional() }));
const ItemV2 = record("sub-test.item", z.object({ n: z.number(), kind: z.string().optional() }), { version: 2 });
const Answer = record("sub-test.answer", z.object({ n: z.number() }));
const Echo = record("sub-test.echo", z.object({ n: z.number() }));

const producer = (): Plugin => plugin("sub-producer", (api) => api.declare(Item, Answer));

function consumer(
  handler: Handler<{ n: number; kind?: string }>,
  opts: HandlerOptions = {},
  type: RecordType<any> = Item,
): Plugin {
  return plugin("sub-consumer", (api) => {
    api.declare(Echo);
    api.on(type, opts, handler);
  });
}

type Host = ReturnType<typeof createNiwa>;

async function serving(home: string, plugins: Plugin[]): Promise<Host> {
  const niwa = createNiwa({ home });
  for (const one of plugins) niwa.use(one);
  await niwa.serve();
  return niwa;
}

const recordsOf = (niwa: Host, type?: string): Promise<StoredRecord[]> =>
  niwa.records.read().then((rows) => (type === undefined ? rows : rows.filter((row) => row.type === type)));

test("a new subscription starts at the position it was installed at", async () => {
  const home = await tempHome();
  try {
    const before = await serving(home.path, [producer()]);
    await before.emit(Item, { n: 1 });
    await before.emit(Item, { n: 2 });
    await before.close();

    const seen: number[] = [];
    const after = await serving(home.path, [producer(), consumer((data) => void seen.push(data.n))]);
    await after.emit(Item, { n: 3 });
    await eventually(() => seen.length > 0);
    await Bun.sleep(50);
    expect(seen).toEqual([3]);
    await after.close();
  } finally {
    await home.cleanup();
  }
});

test("a subscription that asks for history starts at the beginning", async () => {
  const home = await tempHome();
  try {
    const before = await serving(home.path, [producer()]);
    await before.emit(Item, { n: 1 });
    await before.close();
    const seen: number[] = [];
    const after = await serving(home.path, [producer(), consumer((data) => void seen.push(data.n), { from: "start" })]);
    await eventually(() => seen.length === 1);
    expect(seen).toEqual([1]);
    await after.close();
  } finally {
    await home.cleanup();
  }
});

test("a subscription resumes from its persisted cursor and catches up missed events on boot", async () => {
  const home = await tempHome();
  try {
    const seen: number[] = [];
    const first = await serving(home.path, [producer(), consumer((data) => void seen.push(data.n))]);
    await first.emit(Item, { n: 1 });
    await eventually(() => seen.length === 1);
    await Bun.sleep(20);
    await first.close();

    const away = await serving(home.path, [producer()]);
    await away.emit(Item, { n: 2 });
    await away.emit(Item, { n: 3 });
    await away.close();

    const again = await serving(home.path, [producer(), consumer((data) => void seen.push(data.n))]);
    await eventually(() => seen.length === 3);
    expect(seen).toEqual([1, 2, 3]);
    await again.close();
  } finally {
    await home.cleanup();
  }
});

test("filtered and schema-mismatched records are skipped without waking the handler", async () => {
  const home = await tempHome();
  try {
    const seen: number[] = [];
    const first = await serving(home.path, [
      producer(),
      consumer((data) => void seen.push(data.n), { filter: { kind: "wanted" } }),
    ]);
    await first.emit(Item, { n: 1, kind: "other" });
    await first.emit(Item, { n: 2, kind: "wanted" });
    await first.emit(Item, { n: 3, kind: "other" });
    await eventually(() => seen.length === 1);
    await Bun.sleep(40);
    expect(seen).toEqual([2]);
    await first.close();

    const v2Seen: number[] = [];
    const second = await serving(home.path, [
      producer(),
      consumer((data) => void v2Seen.push(data.n), { id: "v2-only", from: "start" }, ItemV2),
    ]);
    await Bun.sleep(50);
    expect(v2Seen).toEqual([]);
    await second.close();
  } finally {
    await home.cleanup();
  }
});

test("default concurrency 1 delivers records sequentially in ascending seq order", async () => {
  const home = await tempHome();
  try {
    const order: string[] = [];
    let releaseFirst = () => {};
    const firstGate = new Promise<void>((r) => (releaseFirst = r));
    const niwa = await serving(home.path, [
      producer(),
      consumer(async (data) => {
        order.push(`start:${data.n}`);
        if (data.n === 1) await firstGate;
        order.push(`end:${data.n}`);
      }),
    ]);
    await niwa.emit(Item, { n: 1 });
    await niwa.emit(Item, { n: 2 });
    await eventually(() => order.includes("start:1"));
    await Bun.sleep(40);
    expect(order).toEqual(["start:1"]);
    releaseFirst();
    await eventually(() => order.length === 4);
    expect(order).toEqual(["start:1", "end:1", "start:2", "end:2"]);
    await niwa.close();
  } finally {
    await home.cleanup();
  }
});

test("keyed concurrency serializes per key while running distinct keys in parallel", async () => {
  const home = await tempHome();
  try {
    const order: string[] = [];
    let releaseA1 = () => {};
    const gateA1 = new Promise<void>((r) => (releaseA1 = r));
    const niwa = await serving(home.path, [
      producer(),
      consumer(
        async (data) => {
          order.push(`start:${data.kind}:${data.n}`);
          if (data.n === 1) await gateA1;
          order.push(`end:${data.kind}:${data.n}`);
        },
        { concurrency: { by: (data) => data.kind ?? "default" } },
      ),
    ]);
    await niwa.emit(Item, { n: 1, kind: "a" });
    await niwa.emit(Item, { n: 2, kind: "a" });
    await niwa.emit(Item, { n: 3, kind: "b" });
    await eventually(() => order.includes("end:b:3"));
    expect(order).toContain("start:a:1");
    expect(order).not.toContain("start:a:2");
    releaseA1();
    await eventually(() => order.includes("end:a:2"));
    expect(order.indexOf("end:a:1")).toBeLessThan(order.indexOf("start:a:2"));
    await niwa.close();
  } finally {
    await home.cleanup();
  }
});

test("an uncaught handler error records handlerFailed and advances to subsequent records", async () => {
  const home = await tempHome();
  try {
    const seen: number[] = [];
    const niwa = await serving(home.path, [
      producer(),
      consumer(async (data) => {
        if (data.n === 1) throw new Error("boom on 1");
        seen.push(data.n);
      }),
    ]);
    await niwa.emit(Item, { n: 1 });
    await niwa.emit(Item, { n: 2 });
    await eventually(() => seen.includes(2));
    const failures = await recordsOf(niwa, CORE_TYPES.handlerFailed);
    expect(failures).toHaveLength(1);
    expect((failures[0]?.data as { error: string }).error).toContain("boom on 1");
    await niwa.close();
  } finally {
    await home.cleanup();
  }
});

test("multi-type api.on delivers multiple record types in ascending seq order", async () => {
  const home = await tempHome();
  try {
    const seen: string[] = [];
    const niwa = await serving(home.path, [
      producer(),
      plugin("multi-consumer", (api) => {
        api.on([Item, Answer], { id: "both", concurrency: 1 }, (event) => {
          seen.push(`${event.type}:${(event.data as { n: number }).n}`);
        });
      }),
    ]);
    await niwa.emit(Item, { n: 1 });
    await niwa.emit(Answer, { n: 2 });
    await niwa.emit(Item, { n: 3 });
    await eventually(() => seen.length === 3);
    expect(seen).toEqual(["sub-test.item:1", "sub-test.answer:2", "sub-test.item:3"]);
    await niwa.close();
  } finally {
    await home.cleanup();
  }
});

test("ownChain prevents self-reentry by default and respects reentrant.depth", async () => {
  const home = await tempHome();
  try {
    const seen: number[] = [];
    const niwa = await serving(home.path, [
      plugin("reentrant-test", (api) => {
        api.declare(Echo);
        api.on(Echo, { reentrant: { depth: 2 } }, async (data, ctx) => {
          seen.push(data.n);
          await ctx.emit(Echo, { n: data.n + 1 });
        });
      }),
    ]);
    await niwa.emit(Echo, { n: 0 });
    await eventually(() => seen.length === 3);
    await Bun.sleep(50);
    expect(seen).toEqual([0, 1, 2]);
    await niwa.close();
  } finally {
    await home.cleanup();
  }
});

test("ownChain still blocks reentry when a handler emits via an action called as another principal", async () => {
  const home = await tempHome();
  try {
    const seen: number[] = [];
    const caller = principalOf("client", "worker");
    const niwa = createNiwa({ home: home.path });
    const emitEcho = action("sub-as.echo", {
      description: "Emit Echo as caller.",
      input: z.object({ n: z.number() }),
      output: z.object({}),
      recovery: "repeat",
      effect: "record",
      run: async (input, ctx) => {
        await ctx.emit(Echo, { n: input.n });
        return {};
      },
    });
    niwa.use(
      plugin("sub-as", (api) => {
        api.declare(Echo);
        api.action(emitEcho);
        api.on(Echo, async (data, ctx) => {
          seen.push(data.n);
          await ctx.call(emitEcho, { n: data.n + 1 }, { as: caller });
        });
      }),
    );
    await niwa.serve();
    niwa.issueToken(caller, { grant: grant(["sub-as.echo"]) });
    await niwa.emit(Echo, { n: 1 });
    await eventually(() => seen.length === 1);
    await Bun.sleep(60);
    expect(seen).toEqual([1]);
    await niwa.close();
  } finally {
    await home.cleanup();
  }
});

test("handler redelivery after restart reuses the same deterministic operationId for ctx.call", async () => {
  const home = await tempHome();
  try {
    const operations: string[] = [];
    let holdFirstRun = true;
    let entered = false;
    const never = new Promise<void>(() => {});

    const recordOp = action("sub-dedup.call", {
      description: "Record the operationId passed to the action.",
      input: z.object({ n: z.number() }),
      output: z.object({ ok: z.boolean() }),
      recovery: "repeat",
      effect: "record",
      run: async (_input, ctx) => {
        operations.push(String(ctx.operationId));
        return { ok: true };
      },
    });

    const dedupPlugin = (): Plugin =>
      plugin("sub-dedup", (api) => {
        api.action(recordOp);
        api.on(Item, { id: "dedup" }, async (data, ctx) => {
          await ctx.call(recordOp, { n: data.n });
          if (holdFirstRun) {
            entered = true;
            await never;
          }
        });
      });

    const first = await serving(home.path, [producer(), dedupPlugin()]);
    const emitted = await first.emit(Item, { n: 42 });
    await eventually(() => entered);
    await first.close();

    holdFirstRun = false;
    const second = await serving(home.path, [producer(), dedupPlugin()]);
    await eventually(() => operations.length === 2);
    expect(operations[0]).toBe(`sub-dedup/dedup:${String(emitted.id)}:sub-dedup.call:1`);
    expect(operations[1]).toBe(operations[0]);
    await second.close();
  } finally {
    await home.cleanup();
  }
});

test("shutdown leaves pending records for the next boot and never re-enters an active handler", async () => {
  const home = await tempHome();
  const seen: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const reader = () => consumer(async (item, ctx) => {
    seen.push(item.n);
    if (item.n === 1) {
      await gate;
      await ctx.emit(Echo, { n: item.n });
    }
  }, { id: "drain" });
  const source = plugin("sub-producer", (api) => {
    api.declare(Item, Answer);
    api.service(() => async () => {
      // A completion can append a record while services are still shutting down.
      // Waking subscribers here would run them without their dependencies.
      release();
      await new Promise<void>((done) => setImmediate(done));
    });
  });
  const first = await serving(home.path, [source, reader()]);
  try {
    await first.emit(Item, { n: 1 });
    await eventually(() => seen.length > 0);
    await first.emit(Item, { n: 2 });
    await first.close();
    expect(seen).toEqual([1]);
    const second = await serving(home.path, [producer(), reader()]);
    try {
      await eventually(() => seen.includes(2));
      expect(seen).toEqual([1, 2]);
      expect(await recordsOf(second, CORE_TYPES.handlerFailed)).toHaveLength(0);
    } finally { await second.close(); }
  } finally { release(); await first.close(); await home.cleanup(); }
});
