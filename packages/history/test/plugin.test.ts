// The history plugin against a host the test controls: what the host does with the records a watch
// writes (a write that fails, one that is slow) and what the Drizzle store says is on.

import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { recordTypeName, seq } from "@niwa-labs/core";
import type { Action, RecordType, StoredRecord } from "@niwa-labs/core";
import { LocatorSchema, harnessId, sessionId } from "@niwa-labs/harness";
import type { Harness, SessionReading, SessionRecord } from "@niwa-labs/harness";
import type { PluginApi, PluginDb, PluginDbTransaction, PluginMigration } from "@niwa-labs/plugin";

import { HistoryStore, history } from "../src/index.ts";
import type { HistoryOptions } from "../src/index.ts";
import { HistorySessionSeen, SessionProgress } from "../src/records.ts";

const H = harnessId("h");
const ID = sessionId(H, "s1");
const at = (n: number) => LocatorSchema.parse(`L${String(n)}`);
const checklist = (n: number, done: number, total: number): SessionRecord => ({
  kind: "checklist",
  items: Array.from({ length: total }, (_, index) => ({ text: `item ${String(index)}`, state: index < done ? "done" : "pending" })),
  locator: at(n),
  incomplete: false,
});

const instance: Harness = { id: H, kind: "k" as never, machine: "m" as never, home: "/tmp/h", sides: { reading: { list: true, read: true, watch: false } } };

function reading(records: SessionRecord[], onRead?: () => Promise<void> | void): SessionReading {
  return {
    async *list() {
      yield { id: ID, cwd: "/work" };
    },
    async *read(_id, from) {
      await onRead?.();
      const start = from === undefined ? 0 : records.findIndex((record) => record.locator === from) + 1;
      yield* records.slice(start);
    },
    raw: async () => undefined,
    rawSchema: { parse: (value: unknown) => value } as never,
    coverage: async () => ({ status: "not-scanned" }),
  };
}

type Run = (input: unknown, ctx: { emit: Emit; db: PluginDb }) => Promise<unknown>;
type Emit = (type: RecordType<any>, data: unknown) => Promise<StoredRecord>;

/** A host with an in-memory SQLite DB and journal: the plugin is installed, and its actions are called by name. */
function host(options: HistoryOptions, preset: ReadonlyArray<{ type: RecordType<any>; data: unknown }> = []) {
  const sqlite = new Database(":memory:");
  const client = drizzle(sqlite);
  const journal: StoredRecord[] = [];
  const listeners: Array<(records: readonly StoredRecord[]) => void> = [];
  const publish = (rows: readonly StoredRecord[]): void => {
    for (const fn of listeners) fn(rows);
  };
  /** Called synchronously before each write lands: a throw refuses it and rolls back the transaction. */
  const gate: { write?: (type: string) => void } = {};
  const appendSync = (type: RecordType<any>, data: unknown): StoredRecord => {
    gate.write?.(type.name);
    const stored = { id: `r${String(journal.length)}`, seq: seq(journal.length + 1), type: recordTypeName(type.name), data, actor: { kind: "host" } } as unknown as StoredRecord;
    journal.push(stored);
    return stored;
  };
  const append: Emit = async (type, data) => {
    const stored = appendSync(type, data);
    publish([stored]);
    return stored;
  };
  const db: PluginDb = {
    migrate: (migrations: readonly PluginMigration[]) => {
      for (const m of migrations) {
        if (m.sql) sqlite.exec(m.sql);
        m.up?.({ client, sqlite });
      }
    },
    client,
    drizzle: client,
    sqlite,
    open: true,
    appliedMigrations: () => [],
    transaction: <T>(fn: (tx: PluginDbTransaction) => T): T => {
      const committed: StoredRecord[] = [];
      const tx = Object.assign(Object.create(client), {
        client,
        sqlite,
        emit: (type: RecordType<any>, data: unknown) => {
          const row = appendSync(type, data);
          committed.push(row);
          return row;
        },
      }) as PluginDbTransaction;
      sqlite.exec("BEGIN IMMEDIATE");
      let result: T;
      try {
        result = fn(tx);
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        // Discard any records buffered during the rolled-back transaction.
        journal.splice(journal.length - committed.length, committed.length);
        throw error;
      }
      if (committed.length > 0) publish(committed);
      return result;
    },
  };
  /** How many records the plugin has been given by `since`, in all. */
  const scanned = { records: 0 };
  const reader = {
    since: (from: number, types?: string[]) => {
      const found = journal.filter((stored) => stored.seq > from && (types === undefined || types.includes(stored.type)));
      scanned.records += found.length;
      return found;
    },
    find: (query: { type: string; field: string; equals: unknown }) =>
      journal.filter((stored) => stored.type === query.type && (stored.data as Record<string, unknown>)[query.field] === query.equals),
    last: () => seq(journal.length),
  };
  const actions = new Map<string, Run>();
  let startService: (() => () => void) | undefined;
  let stopService: (() => void) | undefined;
  const api = {
    db,
    declare() {},
    action(declared: Action<any, any, any>) {
      actions.set(declared.name, declared.run as Run);
    },
    onCommit(fn: (records: readonly StoredRecord[]) => void) {
      listeners.push(fn);
      return () => {};
    },
    subscribers() {},
    service(start: () => () => void) {
      startService = start;
    },
    journal: () => reader,
    emit: append,
  };
  history(options).setup(api as unknown as PluginApi);
  const store = new HistoryStore(db);
  for (const { type, data } of preset) {
    const stored = { id: `p${String(journal.length)}`, seq: seq(journal.length + 1), type: recordTypeName(type.name), data, actor: { kind: "host" } } as unknown as StoredRecord;
    journal.push(stored);
    if (type.name === HistorySessionSeen.name) {
      const parsed = HistorySessionSeen.schema.parse(data);
      store.recordSeen(client, parsed.session, parsed.pid);
    } else if (type.name === SessionProgress.name) {
      const parsed = SessionProgress.schema.parse(data);
      store.recordProgress(client, parsed.session, parsed.done, parsed.total, parsed.at);
    }
  }
  stopService = startService?.();
  return {
    journal,
    scanned,
    gate,
    call: (name: string, input: unknown) => actions.get(name)!(input, { emit: append, db }),
    types: () => journal.map((stored) => stored.type as string).filter((type) => type !== "history.session.seen"),
    stop: () => {
      stopService?.();
      sqlite.close();
    },
  };
}

const open: Array<() => void> = [];
afterEach(() => {
  for (const stop of open.splice(0)) stop();
});

async function until(condition: () => boolean): Promise<void> {
  for (let waited = 0; waited < 5_000 && !condition(); waited += 5) await Bun.sleep(5);
  if (!condition()) throw new Error("it did not come to pass");
}

const timing = { pollMs: 5, pauseMs: 60_000, endMs: 120_000 };

test("a write that fails while the host runs is tried again, and the watch stays on until it is stopped", async () => {
  const h = host({ harnesses: [{ instance, reading: reading([checklist(1, 1, 2)]) }], timing });
  open.push(h.stop);
  let refused = 0;
  h.gate.write = (type) => {
    if (type === "session.progress" && refused++ < 3) throw new Error("the journal is busy");
  };
  await h.call("history.watch", { session: ID });
  await until(() => h.types().includes("session.progress"));
  expect(refused).toBe(4);
  expect(await h.call("history.unwatch", { session: ID })).toEqual({ stopped: true });
  expect(h.types()).toEqual(["session.progress", "history.session.unwatched"]);
});

test("an end signal waits for an active watch loop to stop before writing the end", async () => {
  let release: () => void = () => {};
  let held = false;
  const h = host({
    harnesses: [
      {
        instance,
        reading: reading([checklist(1, 1, 2)], async () => {
          if (held) return;
          held = true;
          await new Promise<void>((resolve) => (release = resolve));
        }),
      },
    ],
    timing,
  });
  open.push(h.stop);
  await h.call("history.watch", { session: ID });
  await until(() => held);
  const ending = h.call("history.signal", { session: ID, signal: "end-hook" });
  await Bun.sleep(30);
  expect(h.types()).toEqual([]);
  release();
  expect(await ending).toEqual({ ended: true });
  expect(h.types()).toEqual(["history.session.ended"]);
});

test("a watch the store says is on, whose task is gone, is stopped by unwatch", async () => {
  // The installation is not served now, so the watch could not be taken up again at the start.
  const h = host({ harnesses: [] }, [{ type: HistorySessionSeen, data: { session: ID, harness: H } }]);
  open.push(h.stop);
  expect(await h.call("history.unwatch", { session: ID })).toEqual({ stopped: true });
  expect(h.types()).toEqual(["history.session.unwatched"]);
  expect(await h.call("history.unwatch", { session: ID })).toEqual({ stopped: false });
});

test("watches are read from indexed SQLite tables without scanning the journal", async () => {
  // A host that has written a long history of other sessions' progress.
  const others = Array.from({ length: 200 }, (_, n) => ({
    type: SessionProgress as RecordType<any>,
    data: { session: sessionId(H, `other-${String(n)}`), done: n, total: 300 },
  }));
  const h = host({ harnesses: [{ instance, reading: reading([checklist(1, 1, 2)]) }], timing }, others);
  open.push(h.stop);
  for (let n = 0; n < 30; n += 1) await h.call("history.signal", { session: ID, signal: "end-hook" });
  await h.call("history.watch", { session: ID });
  await until(() => h.types().includes("session.progress"));
  expect(await h.call("history.unwatch", { session: ID })).toEqual({ stopped: true });
  expect(h.scanned.records).toBe(0);
});
