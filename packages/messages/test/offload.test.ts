// What happens to a message larger than a record holds: it is kept as an artifact, read back
// whole by get, bounded by list, survives a restart, and old inline rows still decode.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { recordId } from "@niwa-labs/core";
import type { ArtifactRef } from "@niwa-labs/core";
import type { PluginDb, PluginDbTransaction } from "@niwa-labs/plugin";
import { createNiwa, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import { messageGetRef, messageListRef, messageSend, messages } from "../src/index.ts";
import { MESSAGES_MIGRATIONS, MessageStore } from "../src/store.ts";

const OWNER = { kind: "owner" as const };
const TO = { kind: "agent" as const, id: "rin" };
const BIG = 450_000;

async function serve(home: string): Promise<Host> {
  const niwa = createNiwa({ home });
  niwa.use(messages({ bind: () => OWNER }));
  await niwa.serve();
  return niwa;
}

test("a >400 KiB message body is kept as an artifact, read whole by get, bounded by list, and survives restart", async () => {
  const home = await tempHome();
  let niwa = await serve(home.path);
  try {
    const text = `start-${String(BIG)}-${`a`.repeat(BIG)}-end`;
    const receipt = await niwa.call(messageSend(), { to: TO, body: { type: "update", text } });
    expect("body" in receipt).toBe(false);

    const records = await niwa.records.read({ types: ["message.sent"] });
    expect(records).toHaveLength(1);
    const data = records[0]!.data as { body: { type: string; text: string }; bodyArtifact?: ArtifactRef };
    expect(data.bodyArtifact?.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(Buffer.byteLength(JSON.stringify(records[0]!.data))).toBeLessThan(16 * 1024);
    expect(data.body.type).toBe("update");
    expect(data.body.text).toContain(String(Buffer.byteLength(text)));

    const artifactBytes = niwa.artifacts.read(data.bodyArtifact!);
    expect((JSON.parse(new TextDecoder().decode(artifactBytes)) as { text: string }).text).toBe(text);

    const got = await niwa.call(messageGetRef, { id: receipt.id });
    expect(got.body.text).toBe(text);

    const list = await niwa.call(messageListRef, {});
    expect(list.items).toHaveLength(1);
    expect(list.items[0]!.description.length).toBeLessThanOrEqual(60);
    expect(Buffer.byteLength(JSON.stringify(list))).toBeLessThan(4096);

    const chunk = await niwa.call(messageGetRef, { id: receipt.id, field: "text", maxBytes: 4096 });
    expect(chunk.chunk?.totalBytes).toBe(Buffer.byteLength(text));
    expect(chunk.chunk?.text.startsWith("start-")).toBe(true);
    expect(chunk.chunk?.nextOffsetBytes).toBeDefined();

    await niwa.close();
    niwa = await serve(home.path);
    const after = await niwa.call(messageGetRef, { id: receipt.id });
    expect(after.body.text).toBe(text);
    const afterList = await niwa.call(messageListRef, {});
    expect(afterList.items[0]!.description).toBe(list.items[0]!.description);
  } finally {
    await niwa.close().catch(() => undefined);
    await home.cleanup();
  }
});

test("a >400 KiB message data field is kept whole while its small text stays in the summary", async () => {
  const home = await tempHome();
  const niwa = await serve(home.path);
  try {
    const blob = `blob-${`b`.repeat(BIG)}`;
    const data = { blob, count: 2 };
    const receipt = await niwa.call(messageSend(), {
      to: TO,
      body: { type: "result", text: "large report", data },
    });
    const records = await niwa.records.read({ types: ["message.sent"] });
    expect(Buffer.byteLength(JSON.stringify(records[0]!.data))).toBeLessThan(16 * 1024);
    const got = await niwa.call(messageGetRef, { id: receipt.id, detail: "full" });
    expect(got.body.data).toEqual(data);
    expect(got.body.text).toBe("large report");
    const list = await niwa.call(messageListRef, {});
    expect(list.items[0]!.description).toBe("large report");
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});

test("an offloaded assignment keeps type, task and addressee inline so task triggers still match", async () => {
  const home = await tempHome();
  const niwa = await serve(home.path);
  try {
    const receipt = await niwa.call(messageSend(), {
      to: { kind: "agent", id: "executor:fake-harness" },
      task: "task-111111",
      body: { type: "assignment", text: `assignment-${`a`.repeat(BIG)}` },
    });
    const records = await niwa.records.read({ types: ["message.sent"] });
    const data = records[0]!.data as {
      to: { kind: string; id: string };
      task?: string;
      body: { type: string; text: string };
      bodyArtifact?: ArtifactRef;
    };
    expect(data.to).toEqual({ kind: "agent", id: "executor:fake-harness" });
    expect(data.task).toBe("task-111111");
    expect(data.body.type).toBe("assignment");
    expect(data.bodyArtifact?.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(Buffer.byteLength(JSON.stringify(records[0]!.data))).toBeLessThan(16 * 1024);
    const got = await niwa.call(messageGetRef, { id: receipt.id });
    expect(got.body.text).toBe(`assignment-${`a`.repeat(BIG)}`);
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});

test("legacy inline message rows decode without an artifact store after the artifact column is added", () => {
  const sqlite = new Database(":memory:");
  sqlite.exec(MESSAGES_MIGRATIONS[0]!.sql!);
  sqlite
    .query(
      "INSERT INTO messages (id, seed_record_id, direction, seq, from_json, to_json, task, kind, reply_to_json, body_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      "msg-111111",
      recordId("r1"),
      "sent",
      1,
      JSON.stringify(OWNER),
      JSON.stringify(TO),
      null,
      "update",
      null,
      JSON.stringify({ type: "update", text: "kept inline" }),
    );
  for (const migration of MESSAGES_MIGRATIONS.slice(1)) sqlite.exec(migration.sql!);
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
  const store = new MessageStore(db);
  expect(store.get("msg-111111").body).toEqual({ type: "update", text: "kept inline" });
  expect(store.list().map((message) => message.body.text)).toEqual(["kept inline"]);
});
