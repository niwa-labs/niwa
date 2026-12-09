// SQLite + Drizzle ORM foundation, PRAGMAs, in-memory lifecycle, migrations, and synchronous transactions.

import { afterAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { recordId, recordTypeName, streamId } from "../src/index.ts";
import { openJournal } from "../src/journal.ts";

const homes: string[] = [];

async function tempHome(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "niwa-db-test-"));
  homes.push(path);
  return path;
}

afterAll(async () => {
  await Promise.all(homes.map((path) => rm(path, { recursive: true, force: true })));
});

const items = sqliteTable("test_items", {
  id: text("id").primaryKey(),
  label: text("label").notNull(),
  count: integer("count").notNull(),
});

test("file journal configures WAL, synchronous=FULL, foreign_keys=ON, secure_delete=ON, and busy_timeout=5000", async () => {
  const home = await tempHome();
  const journal = openJournal(home);
  try {
    const mode = journal.sqlite.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get();
    const sync = journal.sqlite.query<{ synchronous: number }, []>("PRAGMA synchronous").get();
    const fk = journal.sqlite.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get();
    const secureDelete = journal.sqlite.query<{ secure_delete: number }, []>("PRAGMA secure_delete").get();
    const timeout = journal.sqlite.query<{ timeout: number }, []>("PRAGMA busy_timeout").get();
    expect(mode?.journal_mode.toLowerCase()).toBe("wal");
    expect(sync?.synchronous).toBe(2); // FULL
    expect(fk?.foreign_keys).toBe(1);
    expect(secureDelete?.secure_delete).toBe(1);
    expect(timeout?.timeout).toBe(5000);
  } finally {
    journal.close();
  }
});

test("in-memory journal supports Drizzle queries, append, and clean close", () => {
  const journal = openJournal(":memory:");
  journal.migratePlugin("demo", [
    {
      version: 1,
      name: "create_items",
      sql: "CREATE TABLE IF NOT EXISTS test_items (id TEXT PRIMARY KEY, label TEXT NOT NULL, count INTEGER NOT NULL);",
    },
  ]);

  journal.drizzle.insert(items).values({ id: "a", label: "alpha", count: 3 }).run();
  const rows = journal.drizzle.select().from(items).where(eq(items.id, "a")).all();
  expect(rows).toEqual([{ id: "a", label: "alpha", count: 3 }]);

  const rec = journal.append({
    id: recordId("r1"),
    stream: streamId("s"),
    type: recordTypeName("demo.item"),
    schema: 1,
    data: { id: "a" },
    actor: { kind: "host" },
    cause: null,
    root: recordId("r1"),
  });
  expect(journal.get(rec.id)?.id).toBe(rec.id);

  journal.close();
  expect(() => journal.drizzle).toThrow("the journal is closed");
  expect(() => journal.sqlite).toThrow("the journal is closed");
});

test("migratePlugin runs additive SQL + up migrations once, supports rollback safety, and rolls back on failure", () => {
  const journal = openJournal(":memory:");
  try {
    let upRuns = 0;
    const applied = journal.migratePlugin("notes", [
      {
        version: 2,
        name: "seed_and_index",
        sql: "CREATE INDEX IF NOT EXISTS test_items_label ON test_items (label);",
        up: ({ client }) => {
          upRuns += 1;
          client.insert(items).values({ id: "seed", label: "initial", count: 1 }).run();
        },
      },
      {
        version: 1,
        name: "init_items",
        sql: "CREATE TABLE IF NOT EXISTS test_items (id TEXT PRIMARY KEY, label TEXT NOT NULL, count INTEGER NOT NULL);",
      },
    ]);

    expect(applied.map((m) => [m.version, m.name])).toEqual([
      [1, "init_items"],
      [2, "seed_and_index"],
    ]);
    expect(upRuns).toBe(1);
    expect(journal.drizzle.select().from(items).all()).toEqual([{ id: "seed", label: "initial", count: 1 }]);

    // Idempotent repeat: nothing re-runs.
    expect(
      journal.migratePlugin("notes", [
        { version: 1, name: "init_items", sql: "SELECT 1;" },
        { version: 2, name: "seed_and_index", up: () => { upRuns += 1; } },
      ]),
    ).toEqual([]);
    expect(upRuns).toBe(1);

    // Rollback safety: older plugin build that only knows v1 starts cleanly over v2 schema.
    expect(journal.migratePlugin("notes", [{ version: 1, name: "init_items", sql: "SELECT 1;" }])).toEqual([]);
    expect(journal.appliedMigrations("notes").map((m) => m.version)).toEqual([1, 2]);

    // Failure in a batch rolls back earlier migrations in the same call.
    expect(() =>
      journal.migratePlugin("other", [
        { version: 1, name: "ok_step", sql: "CREATE TABLE other_t (id TEXT PRIMARY KEY);" },
        { version: 2, name: "bad_step", sql: "THIS IS NOT VALID SQL;" },
      ]),
    ).toThrow();
    expect(journal.appliedMigrations("other")).toEqual([]);
    const tableCheck = journal.sqlite
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'other_t'")
      .get();
    expect(tableCheck).toBeNull();

    // Async up callback is rejected and rolled back.
    expect(() =>
      journal.migratePlugin("async-plugin", [
        {
          version: 1,
          name: "async_bad",
          sql: "CREATE TABLE async_t (id TEXT PRIMARY KEY);",
          up: (async () => {}) as unknown as () => void,
        },
      ]),
    ).toThrow(/synchronous/i);
    expect(journal.appliedMigrations("async-plugin")).toEqual([]);
  } finally {
    journal.close();
  }
});

test("runInTransaction rejects async callbacks, rolls back errors, and supports nested savepoints", () => {
  const journal = openJournal(":memory:");
  try {
    journal.migratePlugin("tx-test", [
      {
        version: 1,
        name: "init",
        sql: "CREATE TABLE IF NOT EXISTS test_items (id TEXT PRIMARY KEY, label TEXT NOT NULL, count INTEGER NOT NULL);",
      },
    ]);

    // Async callback rejected & rolled back.
    expect(() =>
      journal.runInTransaction((async () => {
        journal.drizzle.insert(items).values({ id: "bad", label: "async", count: 1 }).run();
      }) as unknown as () => void),
    ).toThrow(/synchronous/i);
    expect(journal.drizzle.select().from(items).all()).toEqual([]);

    // Nested savepoint: inner rollback does not discard outer writes.
    journal.runInTransaction(() => {
      journal.drizzle.insert(items).values({ id: "outer", label: "kept", count: 1 }).run();
      expect(() =>
        journal.runInTransaction(() => {
          journal.drizzle.insert(items).values({ id: "inner", label: "dropped", count: 2 }).run();
          throw new Error("inner fail");
        }),
      ).toThrow("inner fail");
    });
    expect(journal.drizzle.select().from(items).all()).toEqual([{ id: "outer", label: "kept", count: 1 }]);
  } finally {
    journal.close();
  }
});
