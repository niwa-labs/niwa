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

  // Create-only with expectedVersion: 0 (compact receipt by default, no value echo)
  const first = await host.call(kvSet, {
    namespace: "prefs",
    key: "theme",
    value: { mode: "dark" },
    expectedVersion: 0,
  });
  expect(first).toEqual({
    key: "theme",
    version: 1,
    updatedAt: now,
  });
  expect("value" in first).toBe(false);

  // Create-only conflict when key already exists
  await expect(
    host.call(kvSet, { namespace: "prefs", key: "theme", value: { mode: "light" }, expectedVersion: 0 }),
  ).rejects.toThrow(KvConflictError);

  // Matching expectedVersion succeeds and bumps version; includeValue echoes value
  now += 500;
  const second = await host.call(kvSet, {
    namespace: "prefs",
    key: "theme",
    value: { mode: "light" },
    expectedVersion: 1,
    includeValue: true,
  });
  expect(second).toEqual({
    key: "theme",
    version: 2,
    updatedAt: now,
    value: { mode: "light" },
  });

  // Stale expectedVersion fails
  await expect(
    host.call(kvSet, { namespace: "prefs", key: "theme", value: { mode: "auto" }, expectedVersion: 1 }),
  ).rejects.toThrow(KvConflictError);

  // Unconditional upsert bumps version
  now += 500;
  const third = await host.call(kvSet, { namespace: "prefs", key: "theme", value: { mode: "auto" } });
  expect(third.version).toBe(3);

  // Rejects undefined value
  await expect(
    host.call(kvSet, { namespace: "prefs", key: "undef", value: undefined }),
  ).rejects.toThrow(/JSON-serializable/);

  // Prefix listing treats SQL LIKE wildcards (% and _) literally and isolates namespaces
  await host.call(kvSet, { namespace: "prefs", key: "user%1/a", value: 1 });
  await host.call(kvSet, { namespace: "prefs", key: "user%1/b", value: 2 });
  await host.call(kvSet, { namespace: "prefs", key: "userX1/c", value: 3 });
  await host.call(kvSet, { namespace: "other", key: "user%1/d", value: 4 });

  // Default kv.list omits values and lifts namespace to root
  const prefixedCompact = await host.call(kvList, { namespace: "prefs", prefix: "user%1/" });
  expect(prefixedCompact.namespace).toBe("prefs");
  expect(prefixedCompact.total).toBe(2);
  expect(prefixedCompact.entries.map((e) => [e.key, e.value, e.valueBytes])).toEqual([
    ["user%1/a", undefined, 1],
    ["user%1/b", undefined, 1],
  ]);

  const prefixed = await host.call(kvList, { namespace: "prefs", prefix: "user%1/", includeValues: true });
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
  expect(limited.hasMore).toBe(true);
  expect(limited.nextCursor).toBeDefined();
  const page2 = await host.call(kvList, { namespace: "prefs", limit: 2, cursor: limited.nextCursor });
  expect(page2.entries.map((e) => e.key)).toEqual(["user%1/b", "userX1/c"]);
  expect(page2.hasMore).toBeUndefined();
  expect(page2.nextCursor).toBeUndefined();
  // Cursor mismatch fails
  await expect(
    host.call(kvList, { namespace: "prefs", prefix: "user", limit: 2, cursor: limited.nextCursor }),
  ).rejects.toThrow(/cursor/);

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
    expect(read.entry).toMatchObject({ value: { seq: 42 }, version: 1 });
    expect("namespace" in (read.entry ?? {})).toBe(false);
    expect("key" in (read.entry ?? {})).toBe(false);
  } finally {
    await second.close();
  }
});

test("kv.get distinguishes missing, null, empty string, and chunks oversized values", async () => {
  expect(kv().summary).toBe("Versioned JSON key-value store by namespace");
  const { host } = await makeHost(() => 1_700_000_000_000);
  await host.call(kvSet, { namespace: "edge", key: "null-val", value: null });
  await host.call(kvSet, { namespace: "edge", key: "empty-str", value: "" });
  const bigValue = "x".repeat(70_000);
  await host.call(kvSet, { namespace: "edge", key: "big", value: bigValue });

  expect(await host.call(kvGet, { namespace: "edge", key: "missing" })).toEqual({ entry: null });
  expect(await host.call(kvGet, { namespace: "edge", key: "null-val" })).toEqual({
    entry: { value: null, version: 1, updatedAt: 1_700_000_000_000 },
  });
  expect(await host.call(kvGet, { namespace: "edge", key: "empty-str" })).toEqual({
    entry: { value: "", version: 1, updatedAt: 1_700_000_000_000 },
  });

  // Oversized summary returns preview + totalBytes + truncated:true + readHint
  const bigSummary = await host.call(kvGet, { namespace: "edge", key: "big" });
  expect(bigSummary.entry?.truncated).toBe(true);
  expect(bigSummary.entry?.totalBytes).toBeGreaterThan(64 * 1024);
  expect(bigSummary.entry?.value).toBeUndefined();
  expect(bigSummary.entry?.readHint).toContain('kv.get({ namespace: "edge", key: "big", detail: "full" })');
  expect(bigSummary.entry?.readHint).toContain('kv.get({ namespace: "edge", key: "big", field: "value", offsetBytes: 0 })');

  // Following readHint with detail: "full" returns the full value
  const bigFull = await host.call(kvGet, { namespace: "edge", key: "big", detail: "full" });
  expect(bigFull.entry?.value).toBe(bigValue);

  // Chunked read reassembles exact serialized JSON
  let assembled = "";
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    const res: { chunk?: { text: string; nextOffsetBytes?: number } } = await host.call(kvGet, {
      namespace: "edge",
      key: "big",
      field: "value",
      offsetBytes: offset,
      maxBytes: 16_384,
    });
    expect(res.chunk).toBeDefined();
    assembled += res.chunk!.text;
    offset = res.chunk!.nextOffsetBytes;
  }
  expect(JSON.parse(assembled)).toBe(bigValue);

  // includeValues byte-packing paginates large entries
  await host.call(kvSet, { namespace: "pack", key: "a", value: "a".repeat(10_000) });
  await host.call(kvSet, { namespace: "pack", key: "b", value: "b".repeat(10_000) });
  const p1 = await host.call(kvList, { namespace: "pack", includeValues: true });
  expect(p1.entries.map((e) => e.key)).toEqual(["a"]);
  expect(p1.hasMore).toBe(true);
  const p2 = await host.call(kvList, { namespace: "pack", includeValues: true, cursor: p1.nextCursor });
  expect(p2.entries.map((e) => e.key)).toEqual(["b"]);
  expect(p2.hasMore).toBeUndefined();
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
