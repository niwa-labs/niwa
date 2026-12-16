// The Ncode reading side against its per-session durable SQLite history, fold checkpoints,
// text/image offloads, legacy shared durable history fallback, and cleanly closed WAL databases.

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { harnessId, sessionId } from "@niwa-labs/harness";
import type { SessionRecord } from "@niwa-labs/harness";
import { tempDirSync } from "@niwa-labs/testing";

import { NcodeReading } from "../src/index.ts";

let home: string;
let db: Database;
let nextBatch = 1;
let nextSeq = 1;
let uid = 0;

beforeEach(() => {
  home = tempDirSync("ncode-durable");
  mkdirSync(join(home, "durable-history"), { recursive: true });
  db = new Database(join(home, "durable-history", "sessions.g1.db"));
  db.run("create table batches (batch_id integer primary key, created_ms integer not null, compressed integer not null, payload blob not null)");
  db.run("create table entries (entry_id text primary key, seq integer not null, ordinal integer not null, batch_id integer not null)");
  nextBatch = 1;
  nextSeq = 1;
});

afterEach(() => {
  db.close();
  rmSync(home, { recursive: true, force: true });
});

interface Entry {
  readonly id: string;
  readonly kind: string;
  readonly payload: object;
}

/** A batch of entries, encoded as the harness encodes it. */
function putBatch(entries: Entry[], codec: 1 | 2 = 1, sharedSeq = false): void {
  const json = Buffer.from(JSON.stringify(entries.map((e) => ({ ...e, parentId: null }))));
  const frame = codec === 1 ? Buffer.from(Bun.zstdCompressSync(json)) : gzipSync(json);
  const header = Buffer.alloc(21);
  header.write("MZS2", 0, "latin1");
  header[4] = codec;
  header.writeBigUInt64BE(BigInt(json.length), 5);
  header.writeBigUInt64BE(BigInt(frame.length), 13);
  const batch = nextBatch++;
  db.run("insert into batches values (?, ?, 1, ?)", [batch, 0, Buffer.concat([header, frame])]);
  const seq = nextSeq;
  for (const [ordinal, entry] of entries.entries()) {
    db.run("insert into entries values (?, ?, ?, ?)", [entry.id, sharedSeq ? seq : nextSeq++, ordinal, batch]);
  }
  if (sharedSeq) nextSeq++;
}

const envelope = (messageId: string, message: object) => ({ message_id: messageId, turn_id: "t1", message });
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: 1000 });
const assistant = (text: string, call?: { id: string; name: string }) => ({
  role: "assistant",
  content: [
    { type: "text", text },
    ...(call === undefined ? [] : [{ type: "toolCall", id: call.id, name: call.name, arguments: { a: 1 } }]),
  ],
  timestamp: 2000,
});
const toolResult = (callId: string, text: string) => ({
  role: "toolResult",
  toolCallId: callId,
  toolName: "bash",
  content: [{ type: "text", text }],
  timestamp: 3000,
});

const full = (native: string, reason: string, envelopes: object[]): Entry => ({
  id: `${native}|full|${reason}|sha256:${uid++}`,
  kind: "history.v1.full",
  payload: { sessionId: native, reason, envelopes },
});
const append = (native: string, envelopes: object[]): Entry => ({
  id: `${native}|turn:history:${uid++}|x`,
  kind: "history.v1.append",
  payload: { sessionId: native, turnId: "t1", operationId: "op", envelopes },
});
const offload = (native: string, position: object): Entry => ({
  id: `${native}|offload|${uid++}`,
  kind: "history.v2.offload",
  payload: { kind: "history.v2.offload", sessionId: native, artifactRef: "fixture-artifact", ...position },
});

function sessionDir(native: string, journal?: string): string {
  const encoded = Buffer.from(native).toString("base64url");
  const dir = join(home, "v2", "sessions", "2026", "11", "01", `12-00-00-000-session_${encoded}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ sessionId: native, createdAtMs: 1000, updatedAtMs: 2000 }));
  if (journal !== undefined) writeFileSync(join(dir, "messages.jsonl"), journal);
  return dir;
}

const texts = (records: SessionRecord[]) =>
  records.map((r) => (r.kind === "user" || r.kind === "assistant" ? r.text : r.kind));

test("Ncode reads the active generation in the session's own database through its native id", async () => {
  const native = "mvs_fork";
  const storage = join(home, "durable-history");
  const directory = join(storage, "sessions", native);
  mkdirSync(directory, { recursive: true });
  const reader = new NcodeReading({ harness: harnessId("ncode-test"), home });
  const target = sessionId(harnessId("ncode-test"), native);
  const old = envelope("outdated", assistant("earlier"));
  putBatch([full(native, "seed", [old])]);
  db.run("vacuum into ?", [join(directory, "sessions.g1.db")]);
  sessionDir(native, JSON.stringify(old) + "\n");
  putBatch([full(native, "adopt", [envelope("question", user("ping"))]),
    append(native, [envelope("answer", assistant("PONG"))]),
    append("mvs_other", [envelope("other", assistant("wrong session"))])], 2);
  db.run("vacuum into ?", [join(directory, "sessions.g2.db")]);
  const records = await Array.fromAsync(reader.read(target));
  expect(texts(records)).toEqual(["ping", "PONG"]);
  expect(texts(await Array.fromAsync(reader.read(target, records[0]!.locator)))).toEqual(["PONG"]);
  expect(await reader.raw(target, records[1]!.locator)).toMatchObject({ message_id: "answer" });
  expect(await reader.coverage(target, records[1]!.locator)).toEqual({ status: "empty" });
  await expect(Array.fromAsync(reader.read(sessionId(harnessId("other-harness"), native)))).rejects.toThrow("another harness installation");
});

test("Ncode still reads older sessions in the shared v1 store and the journal", async () => {
  const reader = new NcodeReading({ harness: harnessId("ncode-test"), home });
  sessionDir("mvs_old_shared", "");
  putBatch([
    full("mvs_old_shared", "seed", [envelope("first", user("old question"))]),
    append("mvs_old_shared", [envelope("second", assistant("old answer"))]),
  ]);
  sessionDir("mvs_old_journal", JSON.stringify(envelope("journal", user("from journal"))) + "\n");
  const shared = sessionId(harnessId("ncode-test"), "mvs_old_shared");
  const journal = sessionId(harnessId("ncode-test"), "mvs_old_journal");
  const records = await Array.fromAsync(reader.read(shared));
  expect(texts(records)).toEqual(["old question", "old answer"]);
  expect(texts(await Array.fromAsync(reader.read(shared, records[0]!.locator)))).toEqual(["old answer"]);
  expect(texts(await Array.fromAsync(reader.read(journal)))).toEqual(["from journal"]);
});

test("Ncode folds text and image offloads in logical order within a backend commit", async () => {
  const native = "mvs_offload";
  const directory = join(home, "durable-history", "sessions", native);
  mkdirSync(directory, { recursive: true });
  const target = sessionId(harnessId("ncode-test"), native);
  const reader = new NcodeReading({ harness: target.harness, home });
  const output = envelope("result", { ...toolResult("call", "original"), content: [
    { type: "text", text: "original" },
    { type: "image", mimeType: "image/png", sha256: "fixture-artifact", artifact: "/fixture/image.png", bytes: 12 },
    { type: "text", text: "more original" },
  ] });
  putBatch([
    full(native, "seed", [envelope("question", user("question"))]),
    append(native, [envelope("answer", assistant("running", { id: "call", name: "bash" })), output]),
    offload(native, { seq: 2, blockIdx: 1, contentBlockIdx: 1 }),
  ], 1, true);
  const path = join(directory, "sessions.g1.db");
  db.run("vacuum into ?", [path]);
  const before = await Array.fromAsync(reader.read(target));
  expect(before.map((record) => record.kind)).toEqual(["user", "assistant", "tool-call", "tool-result"]);
  expect(await reader.raw(target, before[3]!.locator)).toEqual(output);
  putBatch([
    offload(native, { seq: 2, blockIdx: 1, replacement: "archived output" }),
    append(native, [envelope("next", assistant("done")), output]),
  ], 2, true);
  rmSync(path);
  db.run("vacuum into ?", [path]);
  const after = await Array.fromAsync(reader.read(target));
  expect(after.map((record) => record.kind)).toEqual(["user", "assistant", "tool-call", "tool-result", "assistant"]);
  expect(after.slice(0, 4).map((record) => record.locator)).toEqual(before.map((record) => record.locator));
  expect(await reader.raw(target, after[3]!.locator)).toEqual({
    ...output, message: { ...output.message, content: [
      { type: "text", text: "archived output" }, output.message.content[1],
    ] },
  });
  expect(await Array.fromAsync(reader.read(target, before[2]!.locator))).toEqual(after.slice(3));
  expect(texts(await Array.fromAsync(reader.read(target, before[3]!.locator)))).toEqual(["done"]);
  expect(await reader.coverage(target, after[4]!.locator)).toEqual({ status: "empty" });
});

test("a Ncode checkpoint keeps logical segments addressable by later text offloads", async () => {
  const native = "mvs_checkpoint_offload";
  const storage = join(home, "durable-history");
  const directory = join(storage, "sessions", native);
  const cache = join(storage, "fold-cache");
  mkdirSync(directory, { recursive: true });
  mkdirSync(cache);
  const target = sessionId(harnessId("ncode-test"), native);
  const reader = new NcodeReading({ harness: target.harness, home });
  const question = envelope("question", user("question"));
  const result = envelope("result", { ...toolResult("call", "original"), content: "original" });
  const base = full(native, "seed", [question]);
  const tail = append(native, [result]);
  putBatch([base, tail], 1, true);
  putBatch([
    offload(native, { seq: 2, blockIdx: 0, replacement: "first receipt" }),
    append(native, [envelope("new-result", toolResult("next-call", "later result"))]),
    offload(native, { seq: 4, blockIdx: 0, replacement: "second receipt" }),
  ], 1, true);
  db.run("vacuum into ?", [join(directory, "sessions.g1.db")]);
  writeFileSync(join(cache, native + ".json"), JSON.stringify({
    schema: 1, sessionId: native, backendDirectory: directory, backendGeneration: 1, backendSeq: 1,
    fold: { headSeq: 2, lastEntryId: tail.id, segmentCounts: [1, 1], segmentSeqs: [1, 2], envelopes: [question, result] },
  }));
  const records = await Array.fromAsync(reader.read(target));
  expect(records).toMatchObject([
    { kind: "user", text: "question" },
    { kind: "tool-result", output: "first receipt" },
    { kind: "tool-result", output: "second receipt" },
  ]);
  expect(records[1]!.locator).toStartWith("mcode-db:v1:1:0:1:");
});

test("Ncode reports invalid offload payloads and unresolved text positions", async () => {
  const native = "mvs_invalid_offload";
  const directory = join(home, "durable-history", "sessions", native);
  mkdirSync(directory, { recursive: true });
  const target = sessionId(harnessId("ncode-test"), native);
  const reader = new NcodeReading({ harness: target.harness, home });
  putBatch([full(native, "seed", [envelope("result", toolResult("call", "original"))])]);
  const path = join(directory, "sessions.g1.db");
  for (const [position, reason] of [
    [{ seq: 1, blockIdx: 0, replacement: null }, "invalid history.v2.offload payload"],
    [{ seq: 2, blockIdx: 0, replacement: "receipt" }, "invalid history.v2.offload target"],
    [{ seq: 1, blockIdx: 1, replacement: "receipt" }, "invalid history.v2.offload target"],
  ] as const) {
    const entry = offload(native, position);
    putBatch([entry]);
    db.run("vacuum into ?", [path]);
    await expect(Array.fromAsync(reader.read(target))).rejects.toThrow(reason);
    expect(await reader.coverage(target)).toMatchObject({ status: "failed", reason: expect.stringContaining(reason) });
    rmSync(path);
    db.run("delete from entries where entry_id = ?", [entry.id]);
  }
  putBatch([{ id: native + "|future", kind: "history.v3.unknown", payload: { sessionId: native } }]);
  db.run("vacuum into ?", [path]);
  await expect(Array.fromAsync(reader.read(target))).rejects.toThrow("cannot materialize the active view for history.v3.unknown");
});

test("Ncode lists a database-only session by its stored native identity", async () => {
  const native = "mvs_example:import";
  const storage = join(home, "durable-history");
  const directory = join(storage, "sessions", "mvs_example-import");
  mkdirSync(directory, { recursive: true });
  putBatch([full(native, "seed", [envelope("question", user("per-session only"))])]);
  db.run("vacuum into ?", [join(directory, "sessions.g2.db")]);
  const misplaced = join(storage, "sessions", "unrelated");
  mkdirSync(misplaced);
  db.run("vacuum into ?", [join(misplaced, "sessions.g1.db")]);
  db.close();
  rmSync(join(storage, "sessions.g1.db"));
  db = new Database(":memory:");
  symlinkSync(directory, join(storage, "sessions", "linked"));
  const stale = join(directory, "sessions.g1.db");
  writeFileSync(stale, "an older generation is not active");
  const reader = new NcodeReading({ harness: harnessId("ncode-test"), home });
  const result = await Array.fromAsync(reader.list());
  expect(result.map((item) => item.id.native)).toEqual([native]);
  expect(texts(await Array.fromAsync(reader.read(result[0]!.id)))).toEqual(["per-session only"]);
  expect(await Array.fromAsync(reader.list({ natives: [sessionId(harnessId("ncode-test"), "other").native] }))).toEqual([]);
  expect(await Array.fromAsync(reader.list({ natives: [result[0]!.id.native] }))).toEqual(result);
  sessionDir(native);
  expect((await Array.fromAsync(reader.list())).map((item) => item.id.native)).toEqual([native]);
});

const compactionStart = (native: string, compactionId: string, baseGeneration = 0, coveredUpToSeq = 1): Entry => ({
  id: `${native}|compaction|${compactionId}|start`,
  kind: "history.v2.compaction.start",
  payload: { kind: "history.v2.compaction.start", sessionId: native, compactionId, baseGeneration, coveredUpToSeq },
});
const compactionSummary = (native: string, compactionId: string, text: string): Entry => ({
  id: `${native}|compaction|${compactionId}|summary`,
  kind: "history.v2.compaction.summary",
  payload: { kind: "history.v2.compaction.summary", sessionId: native, compactionId, text },
});
const compactionReplace = (native: string, compactionId: string, inserted: object[], generation = 1): Entry => ({
  id: `${native}|compaction|${compactionId}|replace`,
  kind: "history.v2.compaction.replace",
  payload: { kind: "history.v2.compaction.replace", sessionId: native, compactionId, inserted, generation },
});
const compactionEnd = (native: string, compactionId: string, outcome: string): Entry => ({
  id: `${native}|compaction|${compactionId}|end`,
  kind: "history.v2.compaction.end",
  payload: { kind: "history.v2.compaction.end", sessionId: native, compactionId, outcome },
});

test("Ncode replays history.v2.compaction.* natively, preserves pre-compaction turns even with fold-cache, and keeps logical offload addressing", async () => {
  const native = "mvs_compacted";
  const storage = join(home, "durable-history");
  const directory = join(storage, "sessions", native);
  const cache = join(storage, "fold-cache");
  mkdirSync(directory, { recursive: true });
  mkdirSync(cache);

  const summaryEnvelope = envelope("summary-1", { role: "compactionSummary", summary: "first summary", timestamp: 4000 });
  const sysEnvelope = envelope("sys-1", { role: "system", content: "" });
  const abortedEnvelope = envelope("aborted-summary", { role: "compactionSummary", summary: "should not appear", timestamp: 5000 });
  const preTool = envelope("pre-result", { ...toolResult("call-pre", "original pre"), content: "original pre" });
  const postTool = envelope("post-result", { ...toolResult("call-post", "original post"), content: "original post" });

  // logicalSeq map:
  // 1: full(seed) [u1]
  // 2: append [preTool]
  // 3: compaction.start (ctx_1)
  // 4: compaction.summary (ctx_1)
  // 5: compaction.replace (ctx_1) [summaryEnvelope, sysEnvelope]
  // 6: compaction.end (ctx_1, committed)
  // 7: compaction.start (ctx_2)
  // 8: compaction.replace (ctx_2) [abortedEnvelope]
  // 9: compaction.end (ctx_2, aborted)
  // 10: append [postTool, reply]
  // 11: offload targeting seq=2 (pre-compaction)
  // 12: offload targeting seq=10 (post-compaction)
  const endEntry = compactionEnd(native, "ctx_1", "committed");
  putBatch([full(native, "seed", [envelope("old", user("before compaction"))])]);
  putBatch([append(native, [preTool])]);
  putBatch([
    compactionStart(native, "ctx_1", 0, 2),
    compactionSummary(native, "ctx_1", "first summary"),
    compactionReplace(native, "ctx_1", [summaryEnvelope, sysEnvelope], 1),
    endEntry,
  ]);
  putBatch([
    compactionStart(native, "ctx_2", 1, 6),
    compactionReplace(native, "ctx_2", [abortedEnvelope], 2),
    compactionEnd(native, "ctx_2", "aborted"),
  ]);
  putBatch([append(native, [postTool, envelope("reply", assistant("after compaction"))])]);
  putBatch([
    offload(native, { seq: 2, blockIdx: 0, replacement: "offloaded pre" }),
    offload(native, { seq: 10, blockIdx: 0, replacement: "offloaded post" }),
  ]);
  db.run("vacuum into ?", [join(directory, "sessions.g1.db")]);

  const reader = new NcodeReading({ harness: harnessId("ncode-test"), home });
  const target = sessionId(harnessId("ncode-test"), native);

  const checkFullHistory = async () => {
    const records = await Array.fromAsync(reader.read(target));
    expect(records.map((r) => (r.kind === "unknown" && r.metadata ? "metadata" : r.kind))).toEqual([
      "user",
      "tool-result",
      "compaction",
      "metadata",
      "tool-result",
      "assistant",
    ]);
    expect(records[0]).toMatchObject({ kind: "user", text: "before compaction" });
    expect(records[1]).toMatchObject({ kind: "tool-result", output: "offloaded pre" });
    expect(records[2]).toMatchObject({ kind: "compaction", summary: "first summary" });
    expect(records[4]).toMatchObject({ kind: "tool-result", output: "offloaded post" });
    expect(records[5]).toMatchObject({ kind: "assistant", text: "after compaction" });
    // read(id, from), raw(id, locator), coverage(id, from) all work across the compaction boundary.
    expect(texts(await Array.fromAsync(reader.read(target, records[0]!.locator)))).toEqual([
      "tool-result",
      "compaction",
      "unknown",
      "tool-result",
      "after compaction",
    ]);
    expect(texts(await Array.fromAsync(reader.read(target, records[2]!.locator)))).toEqual([
      "unknown",
      "tool-result",
      "after compaction",
    ]);
    expect(await reader.raw(target, records[2]!.locator)).toMatchObject({ message_id: "summary-1" });
    expect(await reader.coverage(target, records[2]!.locator)).toEqual({ status: "not-scanned" });
    expect(await reader.coverage(target, records[5]!.locator)).toEqual({ status: "empty" });
  };

  // Without fold-cache: full chronological history works natively.
  await checkFullHistory();

  // With a matching compacted fold-cache (generation: 1): still replays full history instead of truncating.
  const checkpoint = {
    schema: 1,
    sessionId: native,
    backendDirectory: directory,
    backendGeneration: 1,
    backendSeq: 6,
    fold: {
      headSeq: 6,
      generation: 1,
      segmentCounts: [2],
      segmentSeqs: [5],
      lastEntryId: endEntry.id,
      envelopes: [summaryEnvelope, sysEnvelope],
    },
  };
  writeFileSync(join(cache, native + ".json"), JSON.stringify(checkpoint));
  await checkFullHistory();

  // Even if generation is omitted from fold-cache, the DB compaction entry still prevents truncation.
  writeFileSync(
    join(cache, native + ".json"),
    JSON.stringify({ ...checkpoint, fold: { ...checkpoint.fold, generation: undefined } }),
  );
  await checkFullHistory();
});

test("mismatched fold checkpoints fall back to DB replay and fail only when the DB itself cannot materialize", async () => {
  const native = "mvs_bad_checkpoint";
  const storage = join(home, "durable-history");
  const directory = join(storage, "sessions", native);
  const cache = join(storage, "fold-cache");
  mkdirSync(directory, { recursive: true });
  mkdirSync(cache);
  const anchor = native + "|future";
  putBatch([full(native, "seed", [envelope("old", user("seed"))])]);
  putBatch([{ id: anchor, kind: "history.v3.unknown", payload: { sessionId: native } }]);
  putBatch([append(native, [envelope("reply", assistant("next"))])]);
  db.run("vacuum into ?", [join(directory, "sessions.g1.db")]);
  const reader = new NcodeReading({ harness: harnessId("ncode-test"), home });
  const target = sessionId(harnessId("ncode-test"), native);
  const checkpoint = {
    schema: 1, sessionId: native, backendDirectory: directory, backendGeneration: 1, backendSeq: 2,
    fold: { headSeq: 2, segmentCounts: [1], segmentSeqs: [2], lastEntryId: anchor,
      envelopes: [envelope("summary", user("checkpoint view"))] },
  };
  const path = join(cache, native + ".json");
  for (const fields of [{ sessionId: "foreign" }, { backendGeneration: 2 }, { backendDirectory: storage },
    { backendSeq: 100 }, { backendSeq: 3 }]) {
    writeFileSync(path, JSON.stringify({ ...checkpoint, ...fields }));
    expect(await reader.coverage(target)).toMatchObject({ status: "failed" });
    await expect(Array.fromAsync(reader.read(target))).rejects.toThrow("cannot materialize");
  }
  writeFileSync(path, JSON.stringify(checkpoint));
  const records = await Array.fromAsync(reader.read(target));
  expect(texts(records)).toEqual(["checkpoint view", "next"]);
});

test("Ncode refuses a foreign envelope or symlink in the per-session store", async () => {
  const native = "mvs_isolated";
  const storage = join(home, "durable-history");
  const directory = join(storage, "sessions", native);
  mkdirSync(directory, { recursive: true });
  const target = sessionId(harnessId("ncode-test"), native);
  const reader = new NcodeReading({ harness: target.harness, home });
  const path = join(directory, "sessions.g1.db");
  symlinkSync(join(storage, "sessions.g1.db"), path);
  await expect(Array.fromAsync(reader.read(target))).rejects.toThrow("invalid session history file");
  rmSync(path);
  const entry = full(native, "seed", [envelope("wrong", assistant("private"))]);
  putBatch([{ ...entry, payload: { ...entry.payload, sessionId: "elsewhere" } }]);
  db.run("vacuum into ?", [path]);
  await expect(Array.fromAsync(reader.read(target))).rejects.toThrow("identity mismatch");
  expect(await reader.coverage(target)).toMatchObject({ status: "failed" });
});

test("cleanly closed WAL-mode per-session and shared databases read without -wal/-shm sidecars", async () => {
  const specialHome = join(home, "profile #1 ?wal");
  const native = "mvs_wal_clean";
  const storage = join(specialHome, "durable-history");
  const sessionDirPath = join(storage, "sessions", native);
  mkdirSync(sessionDirPath, { recursive: true });
  putBatch([full(native, "seed", [envelope("m1", user("hello wal")), envelope("m2", assistant("wal reply"))])]);

  const makeCleanWal = (targetPath: string) => {
    db.run("vacuum into ?", [targetPath]);
    const walDb = new Database(targetPath);
    walDb.run("pragma journal_mode = wal");
    walDb.run("pragma wal_checkpoint(truncate)");
    walDb.close();
    if (existsSync(`${targetPath}-wal`)) unlinkSync(`${targetPath}-wal`);
    if (existsSync(`${targetPath}-shm`)) unlinkSync(`${targetPath}-shm`);
  };

  const perSessionDb = join(sessionDirPath, "sessions.g1.db");
  makeCleanWal(perSessionDb);
  const sharedDb = join(storage, "sessions.g1.db");
  makeCleanWal(sharedDb);

  const forkReader = new NcodeReading({ harness: harnessId("ncode-test"), home: specialHome });
  const forkId = sessionId(harnessId("ncode-test"), native);
  const listed = await Array.fromAsync(forkReader.list());
  expect(listed.map((item) => item.id.native)).toEqual([native]);
  expect(await forkReader.coverage(forkId)).toEqual({ status: "not-scanned" });
  const records = await Array.fromAsync(forkReader.read(forkId));
  expect(texts(records)).toEqual(["hello wal", "wal reply"]);
  expect(await forkReader.raw(forkId, records[0]!.locator)).toMatchObject({ message_id: "m1" });
  // Immutable read must not create -wal or -shm sidecars.
  expect(readdirSync(sessionDirPath)).toEqual(["sessions.g1.db"]);
});

test("Ncode lists and filters per-session durable stores by cwd from runtime-state.sqlite", async () => {
  const nativeA = "mvs_ps_a";
  const nativeB = "mvs_ps_b";
  for (const [native, text] of [
    [nativeA, "alpha work"],
    [nativeB, "beta work"],
  ] as const) {
    const directory = join(home, "durable-history", "sessions", native);
    mkdirSync(directory, { recursive: true });
    putBatch([full(native, "seed", [envelope(`msg-${native}`, user(text))])]);
    db.run("vacuum into ?", [join(directory, "sessions.g1.db")]);
  }
  db.close();
  rmSync(join(home, "durable-history", "sessions.g1.db"));
  db = new Database(":memory:");

  mkdirSync(join(home, "v2", "sqlite"), { recursive: true });
  const stateDb = new Database(join(home, "v2", "sqlite", "runtime-state.sqlite"));
  stateDb.run(`
    create table local_runtime_sessions (
      session_id text primary key,
      record_json text not null,
      workspace_dir text,
      project_workspace_dir text,
      title text
    )
  `);
  stateDb.run("insert into local_runtime_sessions values (?, ?, ?, ?, ?)", [nativeA, "{}", "/work/alpha", null, "Alpha"]);
  stateDb.run("insert into local_runtime_sessions values (?, ?, ?, ?, ?)", [nativeB, "{}", null, "/work/beta", "Beta"]);
  stateDb.close();

  const reader = new NcodeReading({ harness: harnessId("ncode-test"), home });
  const allListed = await Array.fromAsync(reader.list());
  expect(allListed.map((s) => ({ native: String(s.id.native), cwd: s.cwd, title: s.title })).sort((a, b) => a.native.localeCompare(b.native))).toEqual([
    { native: nativeA, cwd: "/work/alpha", title: "Alpha" },
    { native: nativeB, cwd: "/work/beta", title: "Beta" },
  ]);

  const onlyAlpha = await Array.fromAsync(reader.list({ cwd: "/work/alpha" }));
  expect(onlyAlpha.map((s) => String(s.id.native))).toEqual([nativeA]);
  const onlyBeta = await Array.fromAsync(reader.list({ cwd: "/work/beta" }));
  expect(onlyBeta.map((s) => String(s.id.native))).toEqual([nativeB]);
});
