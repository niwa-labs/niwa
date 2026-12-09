import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";

import { prefixCondition, prefixUpperBound, shortIdCondition } from "../src/db-helpers.ts";

test("prefixUpperBound steps UTF-8 scalar values safely across BMP and astral boundaries", () => {
  expect(prefixUpperBound("")).toBeUndefined();
  expect(prefixUpperBound("req-a")).toBe("req-b");
  expect(prefixUpperBound("a\uD7FF")).toBe("a\uE000");
  expect(prefixUpperBound("a\uFFFF")).toBe("a\u{10000}");
  expect(prefixUpperBound("a\u{10FFFF}")).toBe("b");
  expect(prefixUpperBound("\u{10FFFF}\u{10FFFF}")).toBeUndefined();
  expect(prefixUpperBound("\uD800a")).toBeUndefined();
  expect(prefixUpperBound("a\uDFFF")).toBeUndefined();
});

test("prefixCondition and shortIdCondition match expected SQLite rows", () => {
  const items = sqliteTable("items", { id: text("id").primaryKey() });
  const sqlite = new Database(":memory:");
  try {
    sqlite.exec("CREATE TABLE items (id TEXT PRIMARY KEY);");
    const db = drizzle(sqlite);
    for (const id of [
      "req-abc123",
      "req-abd999",
      "req-zzz123",
      "a\uFFFF/one",
      "a\u{10000}/two",
      "\u{10FFFF}/top",
      "\u{10FFFF}x",
    ]) {
      db.insert(items).values({ id }).run();
    }

    const byPrefix = (prefix: string) =>
      db
        .select({ id: items.id })
        .from(items)
        .where(prefixCondition(items.id, prefix))
        .all()
        .map((r) => r.id)
        .sort();

    expect(byPrefix("req-ab")).toEqual(["req-abc123", "req-abd999"]);
    expect(byPrefix("a\uFFFF")).toEqual(["a\uFFFF/one"]);
    expect(byPrefix("\u{10FFFF}")).toEqual(["\u{10FFFF}/top", "\u{10FFFF}x"]);

    const byShort = (query: string) =>
      db
        .select({ id: items.id })
        .from(items)
        .where(shortIdCondition(items.id, query))
        .all()
        .map((r) => r.id)
        .sort();

    expect(byShort("…123")).toEqual(["req-abc123", "req-zzz123"]);
    expect(byShort("req-abd")).toEqual(["req-abd999"]);
    expect(shortIdCondition(items.id, "…")).toBeUndefined();
  } finally {
    sqlite.close();
  }
});
