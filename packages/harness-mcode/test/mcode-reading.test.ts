// The MiniMax Code reading side against small synthetic sessions in a temp dir: running, nested,
// compacted, with a broken line; plus resume by locator and detection of a rewritten file.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Database } from "bun:sqlite";

import { harnessId, sessionId } from "@niwa-labs/harness";
import type { Locator, SessionRecord } from "@niwa-labs/harness";

import { McodeReading, resolvePersistedWorkspaceDir } from "../src/mcode/reading.ts";
import {
  openRuntimeSessionMeta,
  openRuntimeTitles,
  runtimeSessionMeta,
  runtimeSessionWorkspaceDir,
  runtimeStatePathOf,
  sessionTitles,
} from "../src/mcode/titles.ts";
import { tempDirSync } from "@niwa-labs/testing";

let home: string;
const reading = () => new McodeReading({ harness: harnessId("mcode-test"), home });

beforeEach(() => {
  home = tempDirSync("mcode-reading");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function journalOf(native: string): string {
  const encoded = Buffer.from(native).toString("base64url");
  const dir = join(home, "v2", "sessions", "2026", "10", "07", `12-00-00-000-session_${encoded}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({ sessionId: native, createdAtMs: 1000, updatedAtMs: 2000 }),
  );
  return join(dir, "messages.jsonl");
}

const line = (message: object) => `${JSON.stringify({ message_id: "m", message })}\n`;
const user = (text: string) => line({ role: "user", timestamp: 1, content: text });
const assistant = (text: string) =>
  line({ role: "assistant", timestamp: 2, model: "m1", content: [{ type: "text", text }] });

async function all(iter: AsyncIterable<SessionRecord>): Promise<SessionRecord[]> {
  const out: SessionRecord[] = [];
  for await (const r of iter) out.push(r);
  return out;
}

const ID = sessionId(harnessId("mcode-test"), "mvs_run1");

test("lists a session from the files, with cwd from the preamble", async () => {
  const path = journalOf("mvs_run1");
  writeFileSync(
    path,
    user("<system-reminder>\n<agent-context>\n  YOUR WORKSPACE DIRECTORY: /work/x\n</agent-context>\n</system-reminder>\n\nhello"),
  );
  const infos = [];
  for await (const info of reading().list()) infos.push(info);
  expect(infos).toHaveLength(1);
  expect(String(infos[0]?.id.native)).toBe("mvs_run1");
  expect(infos[0]?.cwd).toBe("/work/x");
  expect(infos[0]?.updatedAt).toBe(2000 as never);
  // MiniMax Code names no session: the title is the first message, the preamble cut out.
  expect(infos[0]?.title).toBe("hello");
  const records = await all(reading().read(ID));
  // What the harness inserted is cut out of the text, so nothing in it is marked as inserted.
  expect(records[0]).toMatchObject({ kind: "user", text: "hello", inserted: [] });
});

test("the title is the one the harness keeps in its runtime state, else the first message", async () => {
  writeFileSync(journalOf("mvs_run1"), user("hello"));
  writeFileSync(journalOf("mvs_run2"), user("plan the release"));
  mkdirSync(join(home, "v2", "sqlite"), { recursive: true });
  const db = new Database(join(home, "v2", "sqlite", "runtime-state.sqlite"));
  db.run("create table local_runtime_sessions (session_id text primary key, record_json text not null, title text)");
  db.run("insert into local_runtime_sessions values ('mvs_run1', '{}', 'Greet the owner')");
  db.run("insert into local_runtime_sessions values ('mvs_run2', '{}', null)");
  db.close();
  const titles = new Map<string, string | undefined>();
  for await (const info of reading().list()) titles.set(String(info.id.native), info.title);
  expect(titles.get("mvs_run1")).toBe("Greet the owner");
  expect(titles.get("mvs_run2")).toBe("plan the release");

  // Asked for some sessions only, the titles are those of the ones asked for.
  const some = new Map<string, string | undefined>();
  for await (const info of reading().list({ natives: ["mvs_run1"] })) some.set(String(info.id.native), info.title);
  expect([...some]).toEqual([["mvs_run1", "Greet the owner"]]);
});

test("a runtime state that is missing, has no such table or is not a database gives no title and no error", async () => {
  writeFileSync(journalOf("mvs_run1"), user("hello"));
  const titles = async () => {
    const out = new Map<string, string | undefined>();
    for await (const info of reading().list()) out.set(String(info.id.native), info.title);
    return out;
  };
  // Missing: the first message stands in.
  expect((await titles()).get("mvs_run1")).toBe("hello");
  mkdirSync(join(home, "v2", "sqlite"), { recursive: true });
  const path = join(home, "v2", "sqlite", "runtime-state.sqlite");
  // A database without the table.
  const db = new Database(path);
  db.run("create table other (a text)");
  db.close();
  expect((await titles()).get("mvs_run1")).toBe("hello");
  // A file that is no database.
  writeFileSync(path, "this is not sqlite");
  expect((await titles()).get("mvs_run1")).toBe("hello");
  // It is read, and never written to.
  expect(readFileSync(path, "utf8")).toBe("this is not sqlite");
});

test("a listing can be limited to some sessions", async () => {
  writeFileSync(journalOf("mvs_run1"), user("one"));
  writeFileSync(journalOf("mvs_run2"), user("two"));
  const natives = async (filter?: { natives: string[] }) => {
    const out: string[] = [];
    for await (const info of reading().list(filter)) out.push(String(info.id.native));
    return out.sort();
  };
  expect(await natives({ natives: ["mvs_run2"] })).toEqual(["mvs_run2"]);
  expect(await natives({ natives: [] })).toEqual([]);
  expect(await natives()).toEqual(["mvs_run1", "mvs_run2"]);
});

test("maps a running session: text, tool call, tool result, nested child", async () => {
  const path = journalOf("mvs_run1");
  writeFileSync(
    path,
    user("go") +
      line({
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hm", thinkingSignature: "abc" },
          { type: "thinking", thinking: "", redacted: true },
          { type: "text", text: "ok" },
          { type: "toolCall", id: "c1", name: "task", arguments: { a: 1 } },
        ],
      }) +
      line({
        role: "toolResult",
        toolCallId: "c1",
        toolName: "task",
        content: 'done session_id="mvs_child9"',
      }),
  );
  const kinds = (await all(reading().read(ID))).map((r) => r.kind);
  expect(kinds).toEqual(["user", "thinking", "thinking", "assistant", "tool-call", "tool-result", "nested"]);
  const thoughts = (await all(reading().read(ID))).filter((r) => r.kind === "thinking");
  expect(thoughts[0]).toMatchObject({ text: "hm", redacted: false });
  expect(thoughts[1]).toMatchObject({ text: "", redacted: true });
  // The sealed block stays whole behind its locator.
  expect(await reading().raw(ID, thoughts[1]!.locator)).toMatchObject({ message: { role: "assistant" } });
  const nested = (await all(reading().read(ID))).find((r) => r.kind === "nested");
  expect(nested).toMatchObject({ child: { native: "mvs_child9" } });
});

test("a call is named by its category and its target, in MiniMax Code's tool names", async () => {
  const path = journalOf("mvs_run1");
  writeFileSync(
    path,
    line({
      role: "assistant",
      content: [
        { type: "toolCall", id: "c1", name: "bash", arguments: { command: "make" } },
        { type: "toolCall", id: "c1b", name: "run_code", arguments: { description: "List files", code: "return 1;" } },
        { type: "toolCall", id: "c2", name: "read", arguments: { path: "src/a.ts" } },
        { type: "toolCall", id: "c3", name: "todowrite", arguments: { todos: [] } },
        { type: "toolCall", id: "c4", name: "task", arguments: { description: "Check docs", prompt: "…" } },
      ],
    }),
  );
  const calls = (await all(reading().read(ID))).flatMap((r) => (r.kind === "tool-call" ? [r] : []));
  expect(calls.map((c) => [c.category, c.target])).toEqual([
    ["shell", "make"],
    ["shell", "List files"],
    ["read", "src/a.ts"],
    ["plan", undefined],
    ["subagent", "Check docs"],
  ]);
});

test("a todowrite call leaves its checklist without the cancelled items; an unknown state leaves none", async () => {
  const path = journalOf("mvs_run1");
  const todo = (content: string, status: string) => ({ content, status, priority: "high" });
  writeFileSync(
    path,
    line({
      role: "assistant",
      content: [
        { type: "toolCall", id: "t1", name: "todowrite", arguments: { todos: [todo("a", "completed"), todo("b", "cancelled"), todo("c", "in_progress")] } },
        { type: "toolCall", id: "t2", name: "todowrite", arguments: { todos: [todo("a", "paused")] } },
      ],
    }),
  );
  const records = await all(reading().read(ID));
  expect(records.map((r) => r.kind)).toEqual(["tool-call", "checklist", "tool-call"]);
  expect(records[1]).toMatchObject({ callId: "t1", items: [{ text: "a", state: "done" }, { text: "c", state: "active" }] });
});

test("compaction is its own kind; internal harness envelopes are metadata and unfamiliar roles stay visible unknown", async () => {
  const path = journalOf("mvs_run1");
  writeFileSync(
    path,
    line({ role: "compactionSummary", summary: "S" }) +
      line({ role: "system", content: "" }) +
      line({ role: "custom", customType: "execution_budget_reminder", display: false, content: "<system-reminder>budget</system-reminder>" }) +
      line({ role: "custom", customType: "session_identity_reminder", content: "<system-reminder>id</system-reminder>" }) +
      line({ role: "user", content: "<background-task-finished>done</background-task-finished>" }) +
      line({ role: "user", content: "<system-reminder>internal</system-reminder>" }) +
      line({ role: "assistant", content: [] }) +
      line({ role: "custom", customType: "unfamiliar_visible", display: true, content: "shown" }) +
      line({ role: "weird", extra: 1 }),
  );
  const records = await all(reading().read(ID));
  expect(records.map((r) => (r.kind === "unknown" && r.metadata ? "metadata" : r.kind))).toEqual([
    "compaction",
    "metadata",
    "metadata",
    "metadata",
    "metadata",
    "metadata",
    "metadata",
    "unknown",
    "unknown",
  ]);
  expect(records[0]).toMatchObject({ kind: "compaction", summary: "S" });
  expect(records[8]).toMatchObject({ raw: { message: { role: "weird", extra: 1 } } });
});

test("a broken line is unknown with its text, not an error; blank lines are skipped", async () => {
  const path = journalOf("mvs_run1");
  writeFileSync(path, user("a") + "{not json\n\n" + user("b"));
  const records = await all(reading().read(ID));
  expect(records.map((r) => r.kind)).toEqual(["user", "unknown", "user"]);
  expect(records[1]).toMatchObject({ raw: "{not json", incomplete: false });
});

test("H3 a half-written tail is marked incomplete and is delivered again once whole", async () => {
  const path = journalOf("mvs_run1");
  const whole = assistant("second");
  writeFileSync(path, user("first") + whole.slice(0, 20));
  const first = await all(reading().read(ID));
  expect(first.map((r) => r.incomplete)).toEqual([false, true]);
  expect(await reading().coverage(ID, first[0]?.locator)).toEqual({ status: "not-scanned" });

  appendFileSync(path, whole.slice(20));
  const rest = await all(reading().read(ID, first[0]?.locator));
  expect(rest).toHaveLength(1);
  expect(rest[0]).toMatchObject({ kind: "assistant", text: "second", incomplete: false });

  // Resuming from the marked tail also reads it again, never past it.
  const again = await all(reading().read(ID, first[1]?.locator));
  expect(again).toHaveLength(1);
});

test("a locator resumes exactly, inside a multi-record line too", async () => {
  const path = journalOf("mvs_run1");
  writeFileSync(
    path,
    user("u1") +
      line({
        role: "assistant",
        content: [
          { type: "text", text: "t" },
          { type: "toolCall", id: "c", name: "n" },
        ],
      }) +
      user("u2"),
  );
  const full = await all(reading().read(ID));
  expect(full).toHaveLength(4);
  for (let i = 0; i < full.length; i += 1) {
    const rest = await all(reading().read(ID, full[i]?.locator));
    expect(rest.map((r) => r.locator)).toEqual(full.slice(i + 1).map((r) => r.locator));
  }
  expect(await reading().coverage(ID, full[3]?.locator)).toEqual({ status: "empty" });
});

test("a rewritten or truncated file is detected: read restarts, raw refuses the old locator", async () => {
  const path = journalOf("mvs_run1");
  writeFileSync(path, user("one") + user("two"));
  const [, second] = await all(reading().read(ID));
  const old = second?.locator as Locator;

  writeFileSync(path, user("ONE") + user("TWO") + user("THREE"));
  const restarted = await all(reading().read(ID, old));
  expect(restarted).toHaveLength(3);
  expect(restarted.map((r) => r.reanchored)).toEqual([true, undefined, undefined]);
  expect((await all(reading().read(ID, restarted[0]?.locator))).some((r) => r.reanchored === true)).toBe(false);
  await expect(reading().raw(ID, old)).rejects.toThrow("does not belong");

  writeFileSync(path, user("ONE"));
  expect(await all(reading().read(ID, old))).toHaveLength(1);
});

test("raw gives the harness's own record whole; coverage states what it does not know", async () => {
  const path = journalOf("mvs_run1");
  writeFileSync(path, user("hi"));
  const [rec] = await all(reading().read(ID));
  expect(await reading().raw(ID, rec?.locator as Locator)).toMatchObject({
    message: { role: "user", content: "hi" },
  });
  const missing = sessionId(harnessId("mcode-test"), "mvs_none");
  expect((await reading().coverage(missing)).status).toBe("unavailable");
  writeFileSync(path, "");
  expect(await reading().coverage(ID)).toEqual({ status: "empty" });
  await expect(reading().raw(ID, "bogus" as Locator)).rejects.toThrow("not of this side");
});

test("session titles still load from a cleanly closed WAL-mode runtime-state.sqlite", async () => {
  const { existsSync, unlinkSync } = await import("node:fs");
  const path = journalOf("mvs_wal_title");
  writeFileSync(path, user("Fallback first line"));
  const statePath = join(home, "v2", "sqlite", "runtime-state.sqlite");
  mkdirSync(join(home, "v2", "sqlite"), { recursive: true });
  const stateDb = new Database(statePath);
  stateDb.run("pragma journal_mode = wal");
  stateDb.run("create table local_runtime_sessions (session_id text primary key, title text)");
  stateDb.run("insert into local_runtime_sessions values (?, ?)", ["mvs_wal_title", "WAL runtime title"]);
  stateDb.run("pragma wal_checkpoint(truncate)");
  stateDb.close();
  if (existsSync(`${statePath}-wal`)) unlinkSync(`${statePath}-wal`);
  if (existsSync(`${statePath}-shm`)) unlinkSync(`${statePath}-shm`);

  const listed = await all(reading().list());
  expect(listed).toHaveLength(1);
  expect(listed[0]?.title).toBe("WAL runtime title");
});

test("list respects limit and avoids full-table scanning unrelated rows in runtime-state.sqlite", async () => {
  const makeDatedSession = (native: string, stamp: string, updatedAtMs: number) => {
    const encoded = Buffer.from(native).toString("base64url");
    const dir = join(home, "v2", "sessions", "2026", "10", "07", `${stamp}-session_${encoded}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ sessionId: native, createdAtMs: updatedAtMs, updatedAtMs }));
    writeFileSync(join(dir, "messages.jsonl"), user(`fallback ${native}`));
  };
  makeDatedSession("mvs_oldest", "10-00-00-000", 1000);
  makeDatedSession("mvs_middle", "11-00-00-000", 2000);
  makeDatedSession("mvs_newest", "12-00-00-000", 3000);

  const statePath = join(home, "v2", "sqlite", "runtime-state.sqlite");
  mkdirSync(join(home, "v2", "sqlite"), { recursive: true });
  const db = new Database(statePath);
  db.run("create table local_runtime_sessions (session_id text primary key, record_json text not null, title text)");
  const insert = db.query("insert into local_runtime_sessions values (?, ?, ?)");
  const bigBlob = "x".repeat(8_192);
  db.transaction(() => {
    for (let i = 0; i < 600; i += 1) {
      insert.run(`mvs_unrelated_${i}`, bigBlob, `Unrelated ${i}`);
    }
    insert.run("mvs_oldest", "{}", "Oldest title");
    insert.run("mvs_middle", "{}", "Middle title");
    insert.run("mvs_newest", "{}", "Newest title");
  })();
  db.close();

  const limited = [];
  for await (const info of reading().list({ limit: 2 })) limited.push(info);
  expect(limited.map((item) => [String(item.id.native), item.title])).toEqual([
    ["mvs_newest", "Newest title"],
    ["mvs_middle", "Middle title"],
  ]);

  const zero = [];
  for await (const info of reading().list({ limit: 0 })) zero.push(info);
  expect(zero).toEqual([]);

  // Early break out of async iteration stops cleanly and closes SQLite handle.
  const firstOnly = [];
  for await (const info of reading().list()) {
    firstOnly.push(info);
    break;
  }
  expect(firstOnly.map((item) => String(item.id.native))).toEqual(["mvs_newest"]);

  // Direct sessionTitles honors SQL limit and chunks >500 native ids without scanning the whole table.
  expect(sessionTitles(statePath, undefined, 3).size).toBe(3);
  const manyNatives = [...Array.from({ length: 550 }, (_, i) => `mvs_missing_${i}`), "mvs_newest", "mvs_oldest"];
  const chunked = sessionTitles(statePath, manyNatives);
  expect([...chunked.entries()].sort()).toEqual([
    ["mvs_newest", "Newest title"],
    ["mvs_oldest", "Oldest title"],
  ]);
});

test("mcode emits 16-hex locators, dual-decodes 64-hex locators, reports samePosition and supersetRank", async () => {
  const path = journalOf("mvs_run1");
  const line1 = user("one");
  const line2 = user("two");
  writeFileSync(path, line1 + line2);

  const side = reading();
  const records = await all(side.read(ID));
  expect(records).toHaveLength(2);
  const loc1 = String(records[0]!.locator);
  const parts = loc1.split(":");
  expect(parts).toHaveLength(6);
  expect(parts[0]).toBe("mcode");
  expect(parts[3]).toHaveLength(16);

  const fullPrefixHash = createHash("sha256").update(readFileSync(path).subarray(0, Math.min(Buffer.byteLength(line1, "utf8"), 4096))).digest("hex");
  const prior64 = `${parts[0]}:${parts[1]}:${parts[2]}:${fullPrefixHash}:${parts[4]}:${parts[5]}` as Locator;
  expect(side.samePosition?.(prior64, records[0]!.locator)).toBe(true);
  expect(side.samePosition?.(records[0]!.locator, prior64)).toBe(true);
  expect(side.samePosition?.(prior64, records[1]!.locator)).toBe(false);

  const resumed = await all(side.read(ID, prior64));
  expect(resumed).toHaveLength(1);
  expect(resumed[0]).toMatchObject({ kind: "user", text: "two" });

  expect(side.storageGroup?.()).toMatchObject({ format: "minimax", supersetRank: 0 });
  const ncodeSide = new McodeReading({ harness: harnessId("ncode-test"), home, perSessionStores: true });
  expect(ncodeSide.storageGroup?.()).toMatchObject({ format: "minimax", supersetRank: 1 });
});

test("runtime-state.sqlite provides workspace_dir, project_workspace_dir fallback, parent_session_id, and cwd filtering", async () => {
  // Modern v2 sessions have no <agent-context> preamble in messages.jsonl.
  writeFileSync(journalOf("mvs_v2_ws"), user("fix workspace cwd"));
  writeFileSync(journalOf("mvs_v2_proj"), user("fallback to project workspace"));
  writeFileSync(journalOf("mvs_v2_child"), user("subagent work"));
  writeFileSync(
    journalOf("mvs_legacy_preamble"),
    user("<agent-context>\n  YOUR WORKSPACE DIRECTORY: /work/from-preamble\n</agent-context>\n\nlegacy prompt"),
  );

  mkdirSync(join(home, "v2", "sqlite"), { recursive: true });
  const statePath = runtimeStatePathOf(home);
  const db = new Database(statePath);
  db.run(`
    create table local_runtime_sessions (
      session_id text primary key,
      record_json text not null,
      workspace_dir text,
      project_workspace_dir text,
      parent_session_id text,
      title text
    )
  `);
  db.run(
    "insert into local_runtime_sessions values (?, ?, ?, ?, ?, ?)",
    ["mvs_v2_ws", "{}", "/work/isekai", "/work/isekai-project", null, "  Fix   workspace  "],
  );
  db.run(
    "insert into local_runtime_sessions values (?, ?, ?, ?, ?, ?)",
    ["mvs_v2_proj", "{}", "   ", "/work/project-only", null, "Project fallback"],
  );
  db.run(
    "insert into local_runtime_sessions values (?, ?, ?, ?, ?, ?)",
    ["mvs_v2_child", "{}", "/work/isekai", "/work/isekai", "mvs_v2_ws", "Child task"],
  );
  db.run(
    "insert into local_runtime_sessions values (?, ?, ?, ?, ?, ?)",
    ["mvs_legacy_preamble", "{}", null, "", null, null],
  );
  db.close();

  // Direct metadata lookup APIs (lazy cached + single-shot + backward-compatible openRuntimeTitles).
  const lookup = openRuntimeSessionMeta(statePath);
  try {
    expect(lookup.get("mvs_v2_ws")).toEqual({ title: "Fix workspace", workspaceDir: "/work/isekai" });
    expect(lookup.get("mvs_v2_proj")).toEqual({ title: "Project fallback", workspaceDir: "/work/project-only" });
    expect(lookup.get("mvs_v2_child")).toEqual({
      title: "Child task",
      workspaceDir: "/work/isekai",
      parentSessionId: "mvs_v2_ws",
    });
    expect(lookup.get("mvs_legacy_preamble")).toBeUndefined();
    expect(lookup.get("mvs_missing")).toBeUndefined();
  } finally {
    lookup.close();
  }

  const titleLookup = openRuntimeTitles(statePath);
  try {
    expect(titleLookup.get("mvs_v2_ws")).toBe("Fix workspace");
    expect(titleLookup.get("mvs_legacy_preamble")).toBeUndefined();
  } finally {
    titleLookup.close();
  }

  expect(runtimeSessionMeta(home, "mvs_v2_child")).toEqual({
    title: "Child task",
    workspaceDir: "/work/isekai",
    parentSessionId: "mvs_v2_ws",
  });
  expect(runtimeSessionWorkspaceDir(home, "mvs_v2_ws")).toBe("/work/isekai");
  expect(runtimeSessionWorkspaceDir(home, "mvs_v2_proj")).toBe("/work/project-only");
  expect(runtimeSessionWorkspaceDir(home, "mvs_legacy_preamble")).toBeUndefined();

  // McodeReading.list() populates cwd from runtime-state.sqlite and keeps preamble fallback.
  const listed = new Map<string, { cwd?: string; title?: string }>();
  for await (const info of reading().list()) {
    listed.set(String(info.id.native), { cwd: info.cwd, title: info.title });
  }
  expect(listed.get("mvs_v2_ws")).toEqual({ cwd: "/work/isekai", title: "Fix workspace" });
  expect(listed.get("mvs_v2_proj")).toEqual({ cwd: "/work/project-only", title: "Project fallback" });
  expect(listed.get("mvs_v2_child")).toEqual({ cwd: "/work/isekai", title: "Child task" });
  expect(listed.get("mvs_legacy_preamble")).toEqual({ cwd: "/work/from-preamble", title: "legacy prompt" });

  // Filtering by cwd works for runtime-state.sqlite sessions, project_workspace_dir fallback, and legacy preambles.
  const byIsekai: string[] = [];
  for await (const info of reading().list({ cwd: "/work/isekai" })) byIsekai.push(String(info.id.native));
  expect(byIsekai.sort()).toEqual(["mvs_v2_child", "mvs_v2_ws"]);

  const byProject: string[] = [];
  for await (const info of reading().list({ cwd: "/work/project-only" })) byProject.push(String(info.id.native));
  expect(byProject).toEqual(["mvs_v2_proj"]);

  const byLegacy: string[] = [];
  for await (const info of reading().list({ cwd: "/work/from-preamble" })) byLegacy.push(String(info.id.native));
  expect(byLegacy).toEqual(["mvs_legacy_preamble"]);

  // probe() attaches auxStamp reflecting title + workspace_dir and invalidates when runtime-state.sqlite changes.
  const side = reading();
  const beforeProbe = await side.probe();
  expect(beforeProbe.find((fp) => fp.native === "mvs_v2_ws")?.auxStamp).toBe("Fix workspace\u0000/work/isekai");
  expect(beforeProbe.find((fp) => fp.native === "mvs_legacy_preamble")?.auxStamp).toBeUndefined();

  const updateDb = new Database(statePath);
  updateDb.run("update local_runtime_sessions set title = ?, workspace_dir = ? where session_id = ?", [
    "Renamed session",
    "/work/isekai-moved",
    "mvs_v2_ws",
  ]);
  updateDb.close();
  const afterProbe = await side.probe();
  expect(afterProbe.find((fp) => fp.native === "mvs_v2_ws")?.auxStamp).toBe("Renamed session\u0000/work/isekai-moved");
});

test("older runtime-state.sqlite schema with only (session_id, title) works safely without failing", async () => {
  writeFileSync(
    journalOf("mvs_old_schema"),
    user("<agent-context>\n  YOUR WORKSPACE DIRECTORY: /work/old-schema\n</agent-context>\n\nhello"),
  );
  mkdirSync(join(home, "v2", "sqlite"), { recursive: true });
  const statePath = runtimeStatePathOf(home);
  const db = new Database(statePath);
  db.run("create table local_runtime_sessions (session_id text primary key, title text)");
  db.run("insert into local_runtime_sessions values (?, ?)", ["mvs_old_schema", "Old schema title"]);
  db.close();

  expect(runtimeSessionMeta(home, "mvs_old_schema")).toEqual({ title: "Old schema title" });
  expect(runtimeSessionWorkspaceDir(home, "mvs_old_schema")).toBeUndefined();

  const infos = [];
  for await (const info of reading().list()) infos.push(info);
  expect(infos).toHaveLength(1);
  expect(infos[0]?.title).toBe("Old schema title");
  expect(infos[0]?.cwd).toBe("/work/old-schema");
});

test("resolvePersistedWorkspaceDir checks runtime-state.sqlite first, then falls back to journal and ledger", async () => {
  writeFileSync(journalOf("mvs_from_sqlite"), user("no preamble"));
  writeFileSync(
    journalOf("mvs_from_journal"),
    user("<agent-context>\n  YOUR WORKSPACE DIRECTORY: /work/journal-only\n</agent-context>\n\nhi"),
  );
  const ledgerDir = join(
    home,
    "v2",
    "sessions",
    "2026",
    "10",
    "07",
    `12-00-00-000-session_${Buffer.from("mvs_from_ledger").toString("base64url")}`,
  );
  mkdirSync(ledgerDir, { recursive: true });
  writeFileSync(join(ledgerDir, "manifest.json"), JSON.stringify({ sessionId: "mvs_from_ledger", createdAtMs: 1000, updatedAtMs: 2000 }));
  writeFileSync(
    join(ledgerDir, "ledger.jsonl"),
    `${JSON.stringify({ kind: "session.created", sessionId: "mvs_from_ledger", record: { workspaceDir: "/work/ledger-only" } })}\n`,
  );

  mkdirSync(join(home, "v2", "sqlite"), { recursive: true });
  const db = new Database(runtimeStatePathOf(home));
  db.run(
    "create table local_runtime_sessions (session_id text primary key, record_json text not null, workspace_dir text, project_workspace_dir text)",
  );
  db.run("insert into local_runtime_sessions values (?, ?, ?, ?)", ["mvs_from_sqlite", "{}", "/work/sqlite-ws", null]);
  db.run("insert into local_runtime_sessions values (?, ?, ?, ?)", ["mvs_from_proj", "{}", null, "/work/proj-ws"]);
  db.close();

  expect(await resolvePersistedWorkspaceDir(home, "mvs_from_sqlite")).toBe("/work/sqlite-ws");
  expect(await resolvePersistedWorkspaceDir(home, "mvs_from_proj")).toBe("/work/proj-ws");
  expect(await resolvePersistedWorkspaceDir(home, "mvs_from_journal")).toBe("/work/journal-only");
  expect(await resolvePersistedWorkspaceDir(home, "mvs_from_ledger")).toBe("/work/ledger-only");
  expect(await resolvePersistedWorkspaceDir(home, "mvs_does_not_exist")).toBeUndefined();
});
