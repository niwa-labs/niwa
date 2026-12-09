// What the store reads from SQLite: which request a text names, and how provider provenance gates ends.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { owner, recordId, seq, streamId } from "@niwa-labs/core";
import type { StoredRecord } from "@niwa-labs/core";
import type { PluginDb, PluginDbTransaction } from "@niwa-labs/plugin";

import { RequestCancelledRecord, RequestCreated, RequestId } from "../src/records.ts";
import { REQUESTS_MIGRATIONS, RequestStore } from "../src/store.ts";

function testStore(rows: ReadonlyArray<{ type: string; data: unknown; actor?: StoredRecord["actor"] }>): RequestStore {
  const sqlite = new Database(":memory:");
  for (const migration of REQUESTS_MIGRATIONS) {
    if (migration.sql) sqlite.exec(migration.sql);
  }
  const client = drizzle(sqlite);
  const db: PluginDb = {
    migrate: () => undefined,
    client,
    drizzle: client,
    sqlite,
    open: true,
    appliedMigrations: () => [],
    transaction: <T>(fn: (tx: PluginDbTransaction) => T) =>
      fn(Object.assign(Object.create(client), { client, sqlite }) as PluginDbTransaction),
  };
  const store = new RequestStore(db, () => undefined);
  const stored = rows.map(
    (row, index): StoredRecord => ({
      id: recordId(`r${String(index + 1)}`),
      seq: seq(index + 1),
      stream: streamId("test"),
      type: row.type as StoredRecord["type"],
      schema: 1,
      data: row.data,
      actor: row.actor ?? { kind: "host" },
      cause: null,
      root: recordId(`r${String(index + 1)}`),
      at: 0 as StoredRecord["at"],
    }),
  );
  store.applyRecords(stored);
  return store;
}

const created = (id: string) => ({
  type: RequestCreated.name,
  data: { id, to: owner, question: "q.q", input: { kind: "text", title: "Which one?" } },
});

test("the full id of an ended request names it, though a longer open id starts with the same text", () => {
  const store = testStore([created("req-123456"), { type: RequestCancelledRecord.name, data: { id: "req-123456" } }, created("req-1234567")]);
  expect(store.named({ id: "req-123456" })).toBe(RequestId.parse("req-123456"));
  // A short form still prefers what is open.
  expect(store.named({ id: "req-12345" })).toBe(RequestId.parse("req-1234567"));
});

test("the full id of a request the caller may not see is not turned into another request", () => {
  const store = testStore([created("req-123456"), created("req-1234567")]);
  // Only the longer one is the caller's: the exact id still names the first, which it may not act on.
  expect(store.named({ id: "req-123456" }, (request) => request.id === "req-1234567")).toBe(RequestId.parse("req-123456"));
});

test("rebuilding a request ignores an unissued end and keeps the provider's end", () => {
  const birth = created("req-123456");
  const end = { type: RequestCancelledRecord.name, data: { id: birth.data.id } };
  const writer: StoredRecord["actor"] = { kind: "client", id: "reader" as never };
  const store = testStore([birth, { ...end, actor: writer }]);
  expect(store.getById(RequestId.parse(birth.data.id))?.status).toBe("open");
  const finalized = testStore([birth, { ...end, actor: writer }, { ...end, actor: { ...writer, issuedBy: "requests" } }]);
  expect(finalized.getById(RequestId.parse(birth.data.id))?.status).toBe("cancelled");
});
