// Standalone @niwa-labs/kv plugin: CRUD actions, optimistic concurrency, prefix listing,
// restart durability, and synchronous transactional KvService inside another plugin's tx.

import { afterEach, expect, test } from "bun:test";
import { z } from "zod";

import { action, actionName, record } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import { createNiwa, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import { kv, KvConflictError, kvDelete, kvGet, kvList, kvService, kvSet } from "../src/index.ts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

async function makeHost(clock?: () => number): Promise<{ home: string; host: Host }> {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  host.use(kv(clock ? { clock } : {}));
  await host.serve();
  cleanups.push(async () => {
    await host.close().catch(() => {});
    await home.cleanup();
  });
  return { home: home.path, host };
}

test("kv.get, kv.set, kv.delete, and kv.list handle versioning, conflicts, and literal prefixes", async () => {
  let now = 1_700_000_000_000;
  const { host } = await makeHost(() => now);

  // Missing key
  expect(await host.call(kvGet, { namespace: "prefs", key: "theme" })).toEqual({ entry: null });

  // Create-only with expectedVersion: 0
  const first = await host.call(kvSet, {
    namespace: "prefs",
    key: "theme",
    value: { mode: "dark" },
    expectedVersion: 0,
  });
  expect(first.entry).toEqual({
    namespace: "prefs",
    key: "theme",
    value: { mode: "dark" },
    version: 1,
    updatedAt: now,
  });

  // Create-only conflict when key already exists
  await expect(
    host.call(kvSet, { namespace: "prefs", key: "theme", value: { mode: "light" }, expectedVersion: 0 }),
  ).rejects.toThrow(KvConflictError);

  // Matching expectedVersion succeeds and bumps version
  now += 500;
  const second = await host.call(kvSet, {
    namespace: "prefs",
    key: "theme",
    value: { mode: "light" },
    expectedVersion: 1,
  });
  expect(second.entry.version).toBe(2);
  expect(second.entry.updatedAt).toBe(now);

  // Stale expectedVersion fails
  await expect(
    host.call(kvSet, { namespace: "prefs", key: "theme", value: { mode: "auto" }, expectedVersion: 1 }),
  ).rejects.toThrow(KvConflictError);

  // Unconditional upsert bumps version
  now += 500;
  const third = await host.call(kvSet, { namespace: "prefs", key: "theme", value: { mode: "auto" } });
  expect(third.entry.version).toBe(3);

  // Rejects undefined value
  await expect(
    host.call(kvSet, { namespace: "prefs", key: "undef", value: undefined }),
  ).rejects.toThrow(/JSON-serializable/);

  // Prefix listing treats SQL LIKE wildcards (% and _) literally and isolates namespaces
  await host.call(kvSet, { namespace: "prefs", key: "user%1/a", value: 1 });
  await host.call(kvSet, { namespace: "prefs", key: "user%1/b", value: 2 });
  await host.call(kvSet, { namespace: "prefs", key: "userX1/c", value: 3 });
  await host.call(kvSet, { namespace: "other", key: "user%1/d", value: 4 });

  const prefixed = await host.call(kvList, { namespace: "prefs", prefix: "user%1/" });
  expect(prefixed.entries.map((e) => [e.key, e.value])).toEqual([
    ["user%1/a", 1],
    ["user%1/b", 2],
  ]);

  // UTF-8 boundary prefixes: U+D7FF (before surrogate gap), U+FFFF (before 4-byte UTF-8), and emoji (surrogate pair)
  await host.call(kvSet, { namespace: "utf8", key: "\ud7ff/a", value: 1 });
  await host.call(kvSet, { namespace: "utf8", key: "\ue000/b", value: 2 });
  await host.call(kvSet, { namespace: "utf8", key: "\uffff/a", value: 3 });
  await host.call(kvSet, { namespace: "utf8", key: "🚀/a", value: 4 });
  await host.call(kvSet, { namespace: "utf8", key: "🚀/b", value: 5 });
  await host.call(kvSet, { namespace: "utf8", key: "🚁/c", value: 6 });
  await host.call(kvSet, { namespace: "utf8", key: "\u{10ffff}/max", value: 7 });

  expect((await host.call(kvList, { namespace: "utf8", prefix: "\ud7ff" })).entries.map((e) => e.key)).toEqual([
    "\ud7ff/a",
  ]);
  expect((await host.call(kvList, { namespace: "utf8", prefix: "\uffff" })).entries.map((e) => e.key)).toEqual([
    "\uffff/a",
  ]);
  expect((await host.call(kvList, { namespace: "utf8", prefix: "🚀" })).entries.map((e) => e.key)).toEqual([
    "🚀/a",
    "🚀/b",
  ]);
  expect((await host.call(kvList, { namespace: "utf8", prefix: "\u{10ffff}" })).entries.map((e) => e.key)).toEqual([
    "\u{10ffff}/max",
  ]);

  const limited = await host.call(kvList, { namespace: "prefs", limit: 2 });
  expect(limited.entries.map((e) => e.key)).toEqual(["theme", "user%1/a"]);

  // Delete with wrong expectedVersion fails
  await expect(host.call(kvDelete, { namespace: "prefs", key: "theme", expectedVersion: 2 })).rejects.toThrow(
    KvConflictError,
  );
  // Delete with matching expectedVersion succeeds
  expect(await host.call(kvDelete, { namespace: "prefs", key: "theme", expectedVersion: 3 })).toEqual({
    deleted: true,
    previousVersion: 3,
  });
  // Delete missing key returns deleted: false
  expect(await host.call(kvDelete, { namespace: "prefs", key: "theme" })).toEqual({
    deleted: false,
    previousVersion: null,
  });
});

test("kv entries persist across host restart in <home>/journal.db", async () => {
  const home = await tempHome();
  cleanups.push(() => home.cleanup());

  const first = createNiwa({ home: home.path });
  first.use(kv());
  await first.serve();
  await first.call(kvSet, { namespace: "app", key: "cursor", value: { seq: 42 } });
  await first.close();

  const second = createNiwa({ home: home.path });
  second.use(kv());
  await second.serve();
  try {
    const read = await second.call(kvGet, { namespace: "app", key: "cursor" });
    expect(read.entry).toMatchObject({ namespace: "app", key: "cursor", value: { seq: 42 }, version: 1 });
  } finally {
    await second.close();
  }
});

test("another plugin can use synchronous kvService(api) atomically inside api.db.transaction with tx.emit", async () => {
  const CounterBumped = record("counter.bumped", z.object({ next: z.number() }));
  const home = await tempHome();
  const host = createNiwa({ home: home.path, database: ":memory:" });
  const committed: number[] = [];

  host.use(
    kv(),
    plugin("counter", (api) => {
      api.declare(CounterBumped);
      api.needs({ actions: [kvGet, kvSet] });
      api.onCommit((records) => {
        for (const r of records) {
          if (r.type === CounterBumped.name) committed.push((r.data as { next: number }).next);
        }
      });
      api.action(
        action("counter.bump", {
          description: "Atomically increment counter in KV and emit a record.",
          input: z.object({ fail: z.boolean().optional() }),
          output: z.object({ next: z.number() }),
          recovery: "repeat",
          effect: "record",
          world: "niwa",
          run: ({ fail }) => {
            const store = kvService(api);
            return api.db.transaction((tx) => {
              const prev = store.get("counter", "n", tx);
              const next = (typeof prev?.value === "number" ? prev.value : 0) + 1;
              store.set("counter", "n", next, { expectedVersion: prev?.version ?? 0, tx });
              tx.emit(CounterBumped, { next });
              if (fail) throw new Error("abort atomic bump");
              return { next };
            });
          },
        }),
      );
    }),
  );

  await host.serve();
  cleanups.push(async () => {
    await host.close().catch(() => {});
    await home.cleanup();
  });

  // Rolled-back transaction writes neither KV entry nor journal record nor onCommit.
  await expect(host.call(actionName("counter.bump"), { fail: true })).rejects.toThrow("abort atomic bump");
  expect((await host.call(kvGet, { namespace: "counter", key: "n" })).entry).toBeNull();
  expect(committed).toEqual([]);

  // Committed transaction writes both atomically and publishes once.
  expect(await host.call(actionName("counter.bump"), {})).toEqual({ next: 1 });
  expect((await host.call(kvGet, { namespace: "counter", key: "n" })).entry).toMatchObject({ value: 1, version: 1 });
  expect(committed).toEqual([1]);

  expect(await host.call(actionName("counter.bump"), {})).toEqual({ next: 2 });
  expect((await host.call(kvGet, { namespace: "counter", key: "n" })).entry).toMatchObject({ value: 2, version: 2 });
  expect(committed).toEqual([1, 2]);
});
