import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFile, chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { timestamp } from "@niwa-labs/core";
import { LocatorSchema, SessionRecordSchema, sessionId } from "@niwa-labs/harness";
import type { Locator } from "@niwa-labs/harness";
import { realPlace } from "@niwa-labs/sandbox";
import { tempDir } from "@niwa-labs/testing";

import { AGY_HARNESS, AgyReading } from "../src/index.ts";

const id = sessionId(AGY_HARNESS, "696ff914-25da-4447-b6fc-ca335c4cfad4");
const created = "2026-04-04T14:00:00.000Z";
let home: string;
let logs: string;
let path: string;
let reading: AgyReading;

const jsonl = (...records: readonly object[]) => records.map((record) => JSON.stringify(record)).join("\n") + "\n";
const collect = (from?: Locator) => Array.fromAsync(reading.read(id, from));

beforeEach(async () => {
  home = realPlace(await tempDir("agy-reading"));
  logs = join(home, "brain", id.native, ".system_generated", "logs");
  await mkdir(logs, { recursive: true });
  path = join(logs, "transcript_full.jsonl");
  reading = new AgyReading(AGY_HARNESS, { home });
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

test("SQLite titles, file URI cwd, update times, and first-message fallback", async () => {
  const cwd = join(home, "working copy");
  const db = new Database(join(home, "conversation_summaries.db"));
  try {
    db.run("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, last_modified_time TEXT)");
    db.run("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)", [
      id.native, "  Native title  ", JSON.stringify(["https://example.test", pathToFileURL(cwd).href]),
      "2090-12-09 23:23:19.528169+00:00",
    ]);
  } finally {
    db.close();
  }
  await writeFile(path, jsonl({
    type: "USER_INPUT", created_at: created,
    content: "<USER_REQUEST> Fallback title </USER_REQUEST>\n<ADDITIONAL_METADATA>hidden</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>settings</USER_SETTINGS_CHANGE>",
  }));
  expect(await Array.fromAsync(reading.list({ cwd, natives: [id.native], since: timestamp(Date.UTC(2089, 0)) }))).toMatchObject([
    { id, title: "Native title", cwd, updatedAt: Date.parse("2090-12-09T23:23:19.528Z") },
  ]);
  expect(await Array.fromAsync(reading.list({ cwd: home }))).toEqual([]);
  expect(await Array.fromAsync(reading.list({ natives: ["other"] }))).toEqual([]);
  await rm(join(home, "conversation_summaries.db"));
  expect(await Array.fromAsync(reading.list())).toMatchObject([
    { id, title: "Fallback title", startedAt: Date.parse(created) },
  ]);
  expect(reading.storageGroup()).toEqual({ root: join(home, "brain"), format: "agy" });
});

test("listing exposes subagent parent linkage for a titled child", async () => {
  const child = "00000000-0000-4000-8000-000000000033";
  await writeFile(path, jsonl(
    { type: "USER_INPUT", created_at: created, content: "<USER_REQUEST>\nParent work\n</USER_REQUEST>" },
    {
      type: "GENERIC",
      step_index: 2,
      status: "DONE",
      content: `Created the following subagent:\n${JSON.stringify({ conversationId: child })}`,
    },
  ));
  const childLogs = join(home, "brain", child, ".system_generated", "logs");
  await mkdir(childLogs, { recursive: true });
  await writeFile(
    join(childLogs, "transcript_full.jsonl"),
    jsonl({ type: "USER_INPUT", created_at: created, content: "<USER_REQUEST>\nChild work\n</USER_REQUEST>" }),
  );
  const db = new Database(join(home, "conversation_summaries.db"));
  try {
    db.run("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, last_modified_time TEXT)");
    db.run("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)", [child, "Titled child", JSON.stringify([]), created]);
  } finally {
    db.close();
  }

  const infos = await Array.fromAsync(reading.list());
  const byNative = new Map(infos.map((info) => [String(info.id.native), info]));
  expect(byNative.get(id.native)).toMatchObject({ isSubagent: false });
  expect(byNative.get(id.native)?.parent).toBeUndefined();
  expect(byNative.get(child)).toMatchObject({
    id: { harness: AGY_HARNESS, native: child },
    parent: `${AGY_HARNESS} ${id.native}`,
    isSubagent: true,
    title: "Titled child",
  });
});

test("all six native types, multi-record offsets, and complete raw JSON survive reading", async () => {
  const child = "00000000-0000-4000-8000-000000000022";
  const large = "é".repeat(75000);
  const planner = {
    type: "PLANNER_RESPONSE", thinking: large, step_index: 10, model: "gemini-low", content: "Answer",
    tool_calls: [
      { name: "update_steps", args: { steps: JSON.stringify([
        { title: "open", status: "pending" }, { title: "mapping", status: "in_progress" },
        { title: "finish", status: "done" }, { title: "optional", status: "skipped" },
      ]) } },
      { name: "invoke_subagent", args: { Role: "researcher", Prompt: large } },
    ],
  };
  await writeFile(path, jsonl(
    {
      type: "USER_INPUT", created_at: created,
      content: "<USER_REQUEST>\nHello 🌿\n</USER_REQUEST>\n<ADDITIONAL_METADATA>hidden</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>settings</USER_SETTINGS_CHANGE>",
      media: [{ mime_type: "image/png", uri: "file:///image.png" }, { mime_type: "audio/wav" }],
    },
    planner,
    { type: "GENERIC", step_index: 11, status: "ERROR", error: "failed" },
    {
      type: "GENERIC", step_index: 12, status: "DONE",
      content: `Created At: now\nCompleted At: later\nCreated the following subagent:\n${JSON.stringify({ conversationId: child })}`,
      media: [{ mime_type: "image/jpeg" }],
    },
    { type: "CHECKPOINT", content: "summary", input_tokens: 9, cache_read_tokens: 100, output_tokens: 20 },
    { type: "SYSTEM_MESSAGE", content: "system bookkeeping" },
    { type: "ERROR_MESSAGE", content: "retrying" },
    { type: "PLANNER_RESPONSE", error: "empty response" },
  ));
  expect(await reading.coverage(id)).toEqual({ status: "not-scanned" });
  const result = await collect();
  expect(result.every((record) => SessionRecordSchema.safeParse(record).success)).toBe(true);
  expect(result.map(({ kind }) => kind)).toEqual([
    "user", "thinking", "tool-call", "checklist", "tool-call", "assistant", "tool-result",
    "tool-result", "nested", "compaction", "unknown", "unknown", "unknown",
  ]);
  expect(result[0]).toMatchObject({ kind: "user", inserted: [{ origin: "harness", from: "Hello 🌿\n".length }], images: [{ mime: "image/png" }] });
  const [user] = result;
  expect(user?.kind === "user" && !user.text.includes("</USER_REQUEST>")).toBe(true);
  expect(result[1]).toMatchObject({ kind: "thinking", text: large });
  expect(result[3]).toMatchObject({ callId: "step:11", items: [
    { text: "open", state: "pending" }, { text: "mapping", state: "active" }, { text: "finish", state: "done" },
  ] });
  expect(result[4]).toMatchObject({ callId: "step:12", category: "subagent", target: "researcher", input: { Prompt: large } });
  expect(result[5]).toMatchObject({ kind: "assistant", model: "gemini-low" });
  expect(result[6]).toMatchObject({ callId: "step:11", ok: false, output: "failed" });
  expect(result[7]).toMatchObject({
    callId: "step:12", ok: true, images: [{ at: 0, mime: "image/jpeg" }],
    output: `Created the following subagent:\n${JSON.stringify({ conversationId: child })}`,
  });
  expect(result[8]).toMatchObject({ child: { native: child } });
  expect(result[9]).toMatchObject({ summary: "summary", tokensBefore: 109, tokensAfter: 20 });
  expect(result.filter((record) => record.kind === "unknown" && !record.metadata)).toEqual([]);
  expect(await reading.raw(id, result[4]!.locator)).toEqual(planner);
  for (const [index, record] of result.entries()) {
    expect(record.locator).toMatch(/^agy:v1:\d+:[a-f0-9]{16}:\d+:\d+$/);
    expect(record.locator.length).toBeLessThan(64);
    expect(await collect(record.locator)).toEqual(result.slice(index + 1));
  }
  const short = LocatorSchema.parse(result[1]!.locator.replace(/:[a-f0-9]{16}:/, (hash) => hash.slice(0, 9) + ":"));
  expect(reading.samePosition(short, result[1]!.locator)).toBe(true);
  expect(reading.samePosition(result[1]!.locator, result[2]!.locator)).toBe(false);
  expect(await reading.coverage(id, result.at(-1)!.locator)).toEqual({ status: "empty" });
});

test("the outer wrapper leaves literal closing tags in prose and metadata intact", async () => {
  const prose = "Use </USER_REQUEST> literally.";
  const metadata = "<ADDITIONAL_METADATA>also </USER_REQUEST></ADDITIONAL_METADATA>";
  await writeFile(path, jsonl({
    type: "USER_INPUT",
    content: `<USER_REQUEST>\n${prose}\n</USER_REQUEST>\n${metadata}`,
  }));
  expect(await collect()).toMatchObject([{ kind: "user", text: `${prose}\n${metadata}` }]);
  expect(await Array.fromAsync(reading.list())).toMatchObject([{ title: prose }]);
});

test("a tool call without a name is an unrecognised record", async () => {
  const planner = { type: "PLANNER_RESPONSE", tool_calls: [{ args: { Path: "file.txt" } }] };
  await writeFile(path, jsonl(planner));
  const [record] = await collect();
  expect(record).toMatchObject({ kind: "unknown", raw: planner });
  expect(record?.kind === "unknown" && record.metadata).toBeUndefined();
});

test("listing an unchanged untitled transcript reuses its cached start time", async () => {
  await writeFile(path, jsonl({ type: "SYSTEM_MESSAGE", created_at: created }));
  const initial = await Array.fromAsync(reading.list());
  expect(initial).toMatchObject([{ id, startedAt: Date.parse(created) }]);
  expect(initial[0]?.title).toBeUndefined();
  await chmod(path, 0o000);
  expect(await Array.fromAsync(reading.list())).toEqual(initial);
});

test("prefers the full transcript and reanchors after replacement or fallback", async () => {
  const fallback = join(logs, "transcript.jsonl");
  await writeFile(fallback, jsonl({ type: "PLANNER_RESPONSE", step_index: 0, tool_calls: [
    { name: "read_file", args: JSON.stringify({ Path: "fallback.txt" }) },
  ] }));
  await writeFile(path, jsonl({ type: "USER_INPUT", content: "Full transcript" }));
  const [first] = await collect();
  expect(first).toMatchObject({ text: "Full transcript" });
  await rename(path, path + ".saved");
  const result = await collect(first!.locator);
  expect(result).toMatchObject([{ kind: "tool-call", target: "fallback.txt", reanchored: true }]);
  expect(await reading.raw(id, first!.locator)).toBeUndefined();
});

test("keeps unfamiliar and malformed records and retries a half-written line", async () => {
  const unfamiliar = { type: "SOMETHING_ELSE", payload: ["unmapped"] };
  await writeFile(path, jsonl(unfamiliar) + "not json\n" + '{"type":"USER_INPUT","content":"');
  const result = await collect();
  expect(result).toMatchObject([
    { kind: "unknown", raw: unfamiliar, incomplete: false },
    { kind: "unknown", raw: "not json", incomplete: false },
    { kind: "unknown", incomplete: true },
  ]);
  expect(result.every((record) => record.kind === "unknown" && !record.metadata)).toBe(true);
  expect(await reading.raw(id, result[1]!.locator)).toBe("not json");
  expect(await reading.coverage(id, result[1]!.locator)).toEqual({ status: "not-scanned" });
  await appendFile(path, 'finished"}\n');
  expect(await collect(result[1]!.locator)).toMatchObject([{ kind: "user", text: "finished", incomplete: false }]);
  await rm(path);
  expect((await reading.coverage(id)).status).toBe("unavailable");
});

test("reports an unreadable transcript as failed coverage", async () => {
  await mkdir(path);
  expect((await reading.coverage(id)).status).toBe("failed");
});

test("reanchors a cursor beyond the hashed prefix when its old line boundary is gone", async () => {
  const beginning = jsonl({ type: "USER_INPUT", content: "x".repeat(5000) });
  const second = jsonl({ type: "PLANNER_RESPONSE", content: "old answer" });
  await writeFile(path, beginning + second);
  const [, answer] = await collect();
  await writeFile(path, beginning.replace(/"\}\n$/, ' and more text"}\n') + second);
  expect(await collect(answer!.locator)).toMatchObject([
    { kind: "user", reanchored: true },
    { kind: "assistant", text: "old answer" },
  ]);
  expect(await reading.raw(id, answer!.locator)).toBeUndefined();
});
