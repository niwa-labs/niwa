// What the store reads from SQLite: exact full IDs, short-ID prefix/suffix resolution, and visibility.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { owner, recordId } from "@niwa-labs/core";
import type { PluginDb, PluginDbTransaction } from "@niwa-labs/plugin";

import { RequestCreated, RequestId } from "../src/records.ts";
import { REQUESTS_MIGRATIONS, RequestStore } from "../src/store.ts";

function testStore(): { store: RequestStore; client: PluginDb["client"] } {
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
  return { store: new RequestStore(db, () => undefined), client };
}

const created = (id: string) =>
  RequestCreated.schema.parse({
    id,
    to: owner,
    question: "q.q",
    input: { kind: "text", title: "Which one?" },
  });

test("the full id of an ended request names it, though a longer open id starts with the same text", () => {
  const { store, client } = testStore();
  store.insertCreated(client, created("req-123456"), { seedRecordId: recordId("r1"), cause: null, seq: 1 });
  store.markCancelled(client, RequestId.parse("req-123456"));
  store.insertCreated(client, created("req-1234567"), { seedRecordId: recordId("r2"), cause: null, seq: 2 });
  expect(store.named({ id: "req-123456" })).toBe(RequestId.parse("req-123456"));
  // A short form still prefers what is open.
  expect(store.named({ id: "req-12345" })).toBe(RequestId.parse("req-1234567"));
});

test("the full id of a request the caller may not see is not turned into another request", () => {
  const { store, client } = testStore();
  store.insertCreated(client, created("req-123456"), { seedRecordId: recordId("r1"), cause: null, seq: 1 });
  store.insertCreated(client, created("req-1234567"), { seedRecordId: recordId("r2"), cause: null, seq: 2 });
  // Only the longer one is the caller's: the exact id still names the first, which it may not act on.
  expect(store.named({ id: "req-123456" }, (request) => request.id === "req-1234567")).toBe(RequestId.parse("req-123456"));
});

test("owner-only answers require operator authorization and first end wins", () => {
  const { store, client } = testStore();
  const id = RequestId.parse("req-123456");
  store.insertCreated(
    client,
    RequestCreated.schema.parse({ ...created(id), answerPolicy: "owner-only" }),
    { seedRecordId: recordId("r1"), cause: null, seq: 1 },
  );
  expect(store.markAnswered(client, id, { text: "forged" }, owner, false)).toBe(false);
  expect(store.getById(id)?.status).toBe("open");
  expect(store.markAnswered(client, id, { text: "real" }, owner, true)).toBe(true);
  expect(store.getById(id)?.status).toBe("answered");
  expect(store.markCancelled(client, id)).toBe(false);
  expect(store.getById(id)?.status).toBe("answered");
});
