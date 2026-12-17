import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";

import { timestamp } from "@niwa-labs/core";
import { LocatorSchema, NativeSessionIdSchema, harnessId, sessionId } from "@niwa-labs/harness";
import type {
  Harness,
  SessionFilter,
  SessionId,
  SessionInfo,
  SessionReading,
  SessionRecord,
  SessionSourceFingerprint,
} from "@niwa-labs/harness";
import type { HistoryAcceleratorOffer } from "@niwa-labs/plugin";

import {
  HistoryIndex,
  buildFtsMatchQuery,
  listSessions,
  readTranscript,
  searchSessions,
} from "../src/index.ts";
import type { ReadingBinding } from "../src/index.ts";

const tempDirs: string[] = [];
const openIndices: HistoryIndex[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "niwa-history-index-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const idx of openIndices.splice(0)) await idx.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface FakeSession {
  native: string;
  sourcePath: string;
  mtimeMs: number;
  size: number;
  auxStamp?: string;
  title?: string;
  cwd?: string;
  startedAt?: number;
  updatedAt?: number;
  parent?: string;
  isSubagent?: boolean;
  info?: SessionInfo;
  records: SessionRecord[];
}

function makeProbedBinding(opts: {
  id: string;
  format: string;
  root: string;
  supersetRank?: number;
  sessions: FakeSession[];
}): {
  binding: ReadingBinding;
  listCalls: Array<SessionFilter | undefined>;
  readCalls: string[];
} {
  const hid = harnessId(opts.id);
  const listCalls: Array<SessionFilter | undefined> = [];
  const readCalls: string[] = [];
  const instance: Harness = {
    id: hid,
    kind: opts.format as never,
    machine: "local" as never,
    home: opts.root,
    sides: { reading: { list: true, read: true, watch: false } },
  };
  const reading: SessionReading = {
    storageGroup: () => ({
      root: opts.root,
      format: opts.format,
      ...(opts.supersetRank === undefined ? {} : { supersetRank: opts.supersetRank }),
    }),
    async probe(): Promise<SessionSourceFingerprint[]> {
      return opts.sessions.map((s) => ({
        native: NativeSessionIdSchema.parse(s.native),
        sourcePath: s.sourcePath,
        mtimeMs: s.mtimeMs,
        size: s.size,
        ...(s.auxStamp === undefined ? {} : { auxStamp: s.auxStamp }),
        ...(s.info === undefined ? {} : { info: s.info }),
      }));
    },
    async *list(filter?: SessionFilter): AsyncIterable<SessionInfo> {
      listCalls.push(filter);
      const wanted = filter?.natives === undefined ? undefined : new Set(filter.natives);
      for (const s of opts.sessions) {
        if (wanted !== undefined && !wanted.has(s.native)) continue;
        if (filter?.cwd !== undefined && s.cwd !== filter.cwd) continue;
        if (filter?.since !== undefined && (s.updatedAt ?? 0) < filter.since) continue;
        yield {
          id: sessionId(hid, s.native),
          ...(s.title === undefined ? {} : { title: s.title }),
          ...(s.cwd === undefined ? {} : { cwd: s.cwd }),
          ...(s.startedAt === undefined ? {} : { startedAt: timestamp(s.startedAt) }),
          ...(s.updatedAt === undefined ? {} : { updatedAt: timestamp(s.updatedAt) }),
          ...(s.parent === undefined ? {} : { parent: s.parent }),
          ...(s.isSubagent === undefined ? {} : { isSubagent: s.isSubagent }),
        };
      }
    },
    async *read(id: SessionId, from?: string): AsyncIterable<SessionRecord> {
      readCalls.push(id.native);
      const found = opts.sessions.find((s) => s.native === id.native);
      if (found === undefined) return;
      const start = from === undefined ? 0 : found.records.findIndex((r) => r.locator === from) + 1;
      yield* found.records.slice(start);
    },
    raw: async () => undefined,
    rawSchema: { parse: (v: unknown) => v } as never,
    coverage: async () => ({ status: "not-scanned" }),
  };
  return { binding: { instance, reading }, listCalls, readCalls };
}

const at = (n: number) => LocatorSchema.parse(`L${String(n)}`);

test("HistoryIndex caches metadata across calls and reopens, invalidating only changed or deleted files", async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, "history-index.db");
  const sessions: FakeSession[] = [
    {
      native: "s1",
      sourcePath: "/fake/claude/s1.jsonl",
      mtimeMs: 1000,
      size: 100,
      title: "Alpha title",
      cwd: "/repo/a",
      updatedAt: 1000,
      records: [{ kind: "user", text: "alpha message", locator: at(1), incomplete: false }],
    },
    {
      native: "s2",
      sourcePath: "/fake/claude/s2.jsonl",
      mtimeMs: 2000,
      size: 200,
      title: "Beta title",
      cwd: "/repo/b",
      updatedAt: 2000,
      records: [{ kind: "user", text: "beta message", locator: at(1), incomplete: false }],
    },
  ];
  const fake = makeProbedBinding({ id: "claude-a", format: "claude", root: "/fake/claude", sessions });

  const idx1 = new HistoryIndex(dbPath);
  openIndices.push(idx1);

  // Cold sync calls list() once.
  const first = await listSessions([fake.binding], {}, idx1);
  expect(first.sessions.map((s) => s.session.native)).toEqual(["s2", "s1"]);
  expect(fake.listCalls).toHaveLength(1);

  // Warm call hits SQLite/in-memory cache: zero list() calls.
  const second = await listSessions([fake.binding], {}, idx1);
  expect(second.sessions.map((s) => s.session.native)).toEqual(["s2", "s1"]);
  expect(fake.listCalls).toHaveLength(1);

  // Reopen DB from disk: still zero list() calls for unchanged files!
  await idx1.close();
  const idx2 = new HistoryIndex(dbPath);
  openIndices.push(idx2);
  const third = await listSessions([fake.binding], {}, idx2);
  expect(third.sessions.map((s) => s.title)).toEqual(["Beta title", "Alpha title"]);
  expect(fake.listCalls).toHaveLength(1);

  // Mutate only s1: list() is called with natives: ["s1"] only!
  sessions[0]!.mtimeMs = 3000;
  sessions[0]!.size = 150;
  sessions[0]!.title = "Alpha updated";
  sessions[0]!.updatedAt = 3000;
  const fourth = await listSessions([fake.binding], {}, idx2);
  expect(fake.listCalls).toHaveLength(2);
  expect(fake.listCalls[1]).toEqual({ natives: ["s1"] });
  expect(fourth.sessions.map((s) => `${s.session.native}:${s.title}`)).toEqual([
    "s1:Alpha updated",
    "s2:Beta title",
  ]);

  // Delete s2: removed cleanly without re-reading s1.
  sessions.splice(1, 1);
  const fifth = await listSessions([fake.binding], {}, idx2);
  expect(fake.listCalls).toHaveLength(2);
  expect(fifth.sessions.map((s) => s.session.native)).toEqual(["s1"]);
});

test("HistoryIndex keeps parent and isSubagent across cache reopen and refreshes them on change", async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, "history-index.db");
  const sessions: FakeSession[] = [
    {
      native: "root",
      sourcePath: "/fake/claude/root.jsonl",
      mtimeMs: 1000,
      size: 100,
      title: "Root",
      updatedAt: 1000,
      isSubagent: false,
      records: [],
    },
    {
      native: "child",
      sourcePath: "/fake/claude/child.jsonl",
      mtimeMs: 2000,
      size: 100,
      title: "Child",
      updatedAt: 2000,
      parent: "claude-a root",
      isSubagent: true,
      records: [],
    },
  ];
  const fake = makeProbedBinding({ id: "claude-a", format: "claude", root: "/fake/claude", sessions });

  const idx1 = new HistoryIndex(dbPath);
  openIndices.push(idx1);
  const first = await listSessions([fake.binding], {}, idx1);
  expect(first.sessions.find((s) => s.session.native === "child")).toMatchObject({
    parent: "claude-a root",
    isSubagent: true,
  });
  expect(first.sessions.find((s) => s.session.native === "root")).toMatchObject({ isSubagent: false });
  expect(first.sessions.find((s) => s.session.native === "root")?.parent).toBeUndefined();

  await idx1.close();
  const idx2 = new HistoryIndex(dbPath);
  openIndices.push(idx2);
  const second = await listSessions([fake.binding], {}, idx2);
  expect(fake.listCalls).toHaveLength(1);
  expect(second.sessions.find((s) => s.session.native === "child")).toMatchObject({
    parent: "claude-a root",
    isSubagent: true,
  });

  sessions[1]!.parent = "claude-a other";
  sessions[1]!.isSubagent = false;
  sessions[1]!.mtimeMs = 3000;
  const third = await listSessions([fake.binding], {}, idx2);
  expect(fake.listCalls).toHaveLength(2);
  expect(third.sessions.find((s) => s.session.native === "child")).toMatchObject({
    parent: "claude-a other",
    isSubagent: false,
  });
});

test("HistoryIndex migrates an existing metadata cache that has no lineage columns", async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, "history-index.db");
  const legacy = new Database(dbPath);
  try {
    legacy.run(`CREATE TABLE session_meta_cache (
      storage_key TEXT NOT NULL,
      native TEXT NOT NULL,
      source_path TEXT NOT NULL,
      mtime_ms INTEGER NOT NULL,
      size INTEGER NOT NULL,
      aux_stamp TEXT NOT NULL DEFAULT '',
      absent INTEGER NOT NULL DEFAULT 0,
      title TEXT,
      cwd TEXT,
      started_at INTEGER,
      updated_at INTEGER,
      PRIMARY KEY (storage_key, native)
    )`);
    legacy.run(
      "INSERT INTO session_meta_cache (storage_key, native, source_path, mtime_ms, size, aux_stamp, absent, title, cwd, started_at, updated_at) VALUES (?, ?, ?, ?, ?, '', 0, ?, ?, ?, ?)",
      ["claude:/fake/claude", "s1", "/fake/claude/s1.jsonl", 1000, 100, "Old", "/repo", 1000, 1000],
    );
  } finally {
    legacy.close();
  }

  const sessions: FakeSession[] = [
    {
      native: "s1",
      sourcePath: "/fake/claude/s1.jsonl",
      mtimeMs: 1000,
      size: 100,
      title: "Old",
      updatedAt: 1000,
      records: [],
    },
  ];
  const fake = makeProbedBinding({ id: "claude", format: "claude", root: "/fake/claude", sessions });
  const idx = new HistoryIndex(dbPath);
  openIndices.push(idx);
  const warm = await listSessions([fake.binding], {}, idx);
  // The legacy cache is refreshed once so the new lineage columns are populated.
  expect(fake.listCalls).toHaveLength(1);
  expect(warm.sessions).toMatchObject([{ session: { native: "s1" }, title: "Old" }]);

  sessions[0]!.mtimeMs = 2000;
  sessions[0]!.parent = "claude root";
  sessions[0]!.isSubagent = true;
  const fresh = await listSessions([fake.binding], {}, idx);
  expect(fake.listCalls).toHaveLength(2);
  expect(fresh.sessions).toMatchObject([
    { session: { native: "s1" }, parent: "claude root", isSubagent: true },
  ]);
});

test("HistoryIndex handles partial and repeated lineage migrations without duplicate-column errors or extra cache clears", async () => {
  const dir = makeTempDir();
  const dbPath = join(dir, "history-index.db");
  const partial = new Database(dbPath);
  try {
    partial.run(`CREATE TABLE session_meta_cache (
      storage_key TEXT NOT NULL,
      native TEXT NOT NULL,
      source_path TEXT NOT NULL,
      mtime_ms INTEGER NOT NULL,
      size INTEGER NOT NULL,
      aux_stamp TEXT NOT NULL DEFAULT '',
      absent INTEGER NOT NULL DEFAULT 0,
      title TEXT,
      cwd TEXT,
      started_at INTEGER,
      updated_at INTEGER,
      parent TEXT,
      PRIMARY KEY (storage_key, native)
    )`);
    partial.run(
      "INSERT INTO session_meta_cache (storage_key, native, source_path, mtime_ms, size, aux_stamp, absent, title, cwd, started_at, updated_at, parent) VALUES (?, ?, ?, ?, ?, '', 0, ?, ?, ?, ?, NULL)",
      ["claude:/fake/claude", "s1", "/fake/claude/s1.jsonl", 1000, 100, "Partial", "/repo", 1000, 1000],
    );
  } finally {
    partial.close();
  }

  const sessions: FakeSession[] = [
    {
      native: "s1",
      sourcePath: "/fake/claude/s1.jsonl",
      mtimeMs: 1000,
      size: 100,
      title: "Partial",
      updatedAt: 1000,
      parent: "claude root",
      isSubagent: true,
      records: [],
    },
  ];
  const fake = makeProbedBinding({ id: "claude", format: "claude", root: "/fake/claude", sessions });

  const idx1 = new HistoryIndex(dbPath);
  const idx2 = new HistoryIndex(dbPath);
  openIndices.push(idx1, idx2);

  const first = await listSessions([fake.binding], {}, idx1);
  expect(fake.listCalls).toHaveLength(1);
  expect(first.sessions).toMatchObject([
    { session: { native: "s1" }, parent: "claude root", isSubagent: true },
  ]);

  // Reopening an already-migrated cache keeps populated rows warm without clearing them.
  const idx3 = new HistoryIndex(dbPath);
  openIndices.push(idx3);
  const warm = await listSessions([fake.binding], {}, idx3);
  expect(fake.listCalls).toHaveLength(1);
  expect(warm.sessions).toMatchObject([
    { session: { native: "s1" }, parent: "claude root", isSubagent: true },
  ]);
});

test("HistoryIndex takes parent and isSubagent from probe info without calling list", async () => {
  const id = sessionId(harnessId("agy-a"), "child");
  const sessions: FakeSession[] = [
    {
      native: "child",
      sourcePath: "/fake/agy/child",
      mtimeMs: 1000,
      size: 10,
      info: { id, title: "Titled child", parent: "agy-a root", isSubagent: true },
      records: [],
    },
  ];
  const fake = makeProbedBinding({ id: "agy-a", format: "agy", root: "/fake/agy", sessions });
  const idx = new HistoryIndex(":memory:");
  openIndices.push(idx);
  const listed = await listSessions([fake.binding], {}, idx);
  expect(fake.listCalls).toHaveLength(0);
  expect(listed.sessions).toMatchObject([
    { session: { harness: "agy-a", native: "child" }, title: "Titled child", parent: "agy-a root", isSubagent: true },
  ]);
});

test("distinct supersetRank bindings sharing a root do not clobber each other's metadata cache", async () => {
  const idx = new HistoryIndex(":memory:");
  openIndices.push(idx);
  const sharedRoot = "/fake/minimax";
  const mcode = makeProbedBinding({
    id: "mcode-flash",
    format: "minimax",
    root: sharedRoot,
    supersetRank: 0,
    sessions: [
      { native: "s-shared", sourcePath: "/fake/minimax/s-shared.jsonl", mtimeMs: 1000, size: 50, updatedAt: 1000, records: [] },
    ],
  });
  const ncode = makeProbedBinding({
    id: "ncode-flash",
    format: "minimax",
    root: sharedRoot,
    supersetRank: 1,
    sessions: [
      { native: "s-shared", sourcePath: "/fake/minimax/s-shared.jsonl", mtimeMs: 1000, size: 50, updatedAt: 1000, records: [] },
      { native: "s-persess", sourcePath: "/fake/minimax/s-persess.db", mtimeMs: 2000, size: 80, updatedAt: 2000, records: [] },
    ],
  });

  const all1 = await listSessions([mcode.binding, ncode.binding], {}, idx);
  expect(all1.sessions.map((s) => s.session.native)).toEqual(["s-persess", "s-shared"]);

  // Explicit lower-rank harness query must not erase higher-rank cache rows.
  const onlyMcode = await listSessions([mcode.binding, ncode.binding], { harness: "mcode-flash" }, idx);
  expect(onlyMcode.sessions.map((s) => s.session.native)).toEqual(["s-shared"]);

  const all2 = await listSessions([mcode.binding, ncode.binding], {}, idx);
  expect(all2.sessions.map((s) => s.session.native)).toEqual(["s-persess", "s-shared"]);
  // ncode's list() was only called once (during cold sync).
  expect(ncode.listCalls).toHaveLength(1);
});

test("native FTS5 searches across all harnesses with filters, pagination, safe syntax, and executable readHints", async () => {
  const idx = new HistoryIndex(":memory:");
  openIndices.push(idx);
  const longText = `${"prefix ".repeat(40)}quantum_widget_alpha${" suffix".repeat(40)}`;
  const claude = makeProbedBinding({
    id: "claude-a",
    format: "claude",
    root: "/fake/claude",
    sessions: [
      {
        native: "c1",
        sourcePath: "/fake/claude/c1.jsonl",
        mtimeMs: 1000,
        size: 100,
        title: "Claude auth task",
        cwd: "/repo/api",
        updatedAt: 1000,
        records: [
          { kind: "user", text: "first line at same locator", locator: at(1), incomplete: false, at: 1000 },
          { kind: "assistant", text: longText, locator: at(1), incomplete: false, at: 1001 },
        ],
      },
    ],
  });
  const ncode = makeProbedBinding({
    id: "ncode-flash",
    format: "minimax",
    root: "/fake/minimax",
    supersetRank: 1,
    sessions: [
      {
        native: "n1",
        sourcePath: "/fake/minimax/n1.db",
        mtimeMs: 2000,
        size: 200,
        title: "Ncode parser fix",
        cwd: "/repo/web",
        updatedAt: 2000,
        records: [
          { kind: "user", text: "Investigate quantum_widget_alpha --- edge case", locator: at(1), incomplete: false, at: 2000 },
          { kind: "tool-call", callId: "tc1", name: "grep", category: "search", input: { pattern: "quantum_widget_alpha" }, locator: at(2), incomplete: false, at: 2001 },
        ],
      },
    ],
  });

  // Cross-session search hits BOTH harnesses and emits honest truncation metadata + exact readHint.
  const allHits = await searchSessions([claude.binding, ncode.binding], { query: "quantum_widget_alpha" }, { index: idx });
  expect(allHits.matches.map((m) => `${m.session.harness}:${m.session.native}:${m.kind}`).sort()).toEqual([
    "claude-a:c1:assistant",
    "ncode-flash:n1:tool-call",
    "ncode-flash:n1:user",
  ]);
  const longHit = allHits.matches.find((m) => m.session.native === "c1")!;
  expect(longHit.truncated).toBe(true);
  expect(longHit.totalBytes).toBe(Buffer.byteLength(longText, "utf8"));
  expect(longHit.readHint).toBe(
    `history.read({ session: ${JSON.stringify({ harness: "claude-a", native: "c1" })}, atLocator: "L1", groupIndex: 1, field: "text", offsetBytes: 0 })`,
  );
  // Verify the locator & groupIndex actually fetch the full record via readTranscript.
  const fullChunk = await readTranscript(claude.binding, sessionId(harnessId("claude-a"), "c1"), {
    atLocator: longHit.locator,
    groupIndex: 1,
    field: "text",
    offsetBytes: 0,
  });
  expect(fullChunk.chunk?.text).toBe(longText);

  // Warm second search does NOT re-read unchanged sessions from disk (claude has 2 reads: 1 index + 1 readTranscript above).
  expect(claude.readCalls).toEqual(["c1", "c1"]);
  expect(ncode.readCalls).toEqual(["n1"]);
  const filteredKind = await searchSessions(
    [claude.binding, ncode.binding],
    { query: "quantum_widget_alpha", kind: "tool-call" },
    { index: idx },
  );
  expect(filteredKind.matches).toHaveLength(1);
  expect(filteredKind.matches[0]?.session.harness).toBe("ncode-flash");
  expect(claude.readCalls).toEqual(["c1", "c1"]);
  expect(ncode.readCalls).toEqual(["n1"]);

  // Filter by cwd and since, plus cursor pagination.
  const byCwd = await searchSessions(
    [claude.binding, ncode.binding],
    { query: "quantum_widget_alpha", cwd: "/repo/web", limit: 1 },
    { index: idx },
  );
  expect(byCwd.matches).toHaveLength(1);
  expect(byCwd.hasMore).toBe(true);
  expect(byCwd.nextCursor).toBeDefined();
  const page2 = await searchSessions(
    [claude.binding, ncode.binding],
    { query: "quantum_widget_alpha", cwd: "/repo/web", limit: 1, cursor: byCwd.nextCursor },
    { index: idx },
  );
  expect(page2.matches).toHaveLength(1);
  expect(page2.hasMore).toBeUndefined();

  // Punctuation-only and FTS5 operator queries never throw.
  expect(buildFtsMatchQuery("---")).toBeNull();
  const punct = await searchSessions([claude.binding, ncode.binding], { query: "---" }, { index: idx });
  expect(punct.matches).toHaveLength(1);
  expect(punct.matches[0]?.session.native).toBe("n1");
  const ops = await searchSessions([claude.binding, ncode.binding], { query: 'NOT OR (quantum_widget_alpha)' }, { index: idx });
  expect(ops.matches).toHaveLength(0);
});

test("merges healthy accelerator results with native FTS5 for unsupported harnesses, partial sources, and falls back on error", async () => {
  const idx = new HistoryIndex(":memory:");
  openIndices.push(idx);

  const codex = makeProbedBinding({
    id: "codex-sol",
    format: "codex",
    root: "/fake/codex",
    sessions: [
      {
        native: "plain-1",
        sourcePath: "/fake/codex/rollout-plain-1.jsonl",
        mtimeMs: 1000,
        size: 100,
        title: "Plain Codex",
        cwd: "/repo/x",
        updatedAt: 1000,
        records: [{ kind: "user", text: "needle_merge in plain codex", locator: at(1), incomplete: false, at: 1000 }],
      },
      {
        native: "zst-2",
        sourcePath: "/fake/codex/rollout-zst-2.jsonl.zst",
        mtimeMs: 1500,
        size: 120,
        title: "Compressed Codex",
        cwd: "/repo/x",
        updatedAt: 1500,
        records: [{ kind: "user", text: "needle_merge in compressed zst codex", locator: at(1), incomplete: false, at: 1500 }],
      },
    ],
  });
  const ncode = makeProbedBinding({
    id: "ncode-flash",
    format: "minimax",
    root: "/fake/minimax",
    supersetRank: 1,
    sessions: [
      {
        native: "nc-1",
        sourcePath: "/fake/minimax/nc-1.db",
        mtimeMs: 2000,
        size: 200,
        title: "Ncode Session",
        cwd: "/repo/x",
        updatedAt: 2000,
        records: [{ kind: "assistant", text: "needle_merge in ncode native only", locator: at(1), incomplete: false, at: 2000 }],
      },
    ],
  });

  // Accelerator covers codex non-.zst files only; does NOT cover minimax/ncode.
  const healthyAccel: HistoryAcceleratorOffer = {
    id: "mock-cass",
    async coverage(groups) {
      const map = new Map<string, { coversSource?: (sourcePath: string, mtimeMs?: number) => boolean }>();
      for (const g of groups) {
        if (g.format === "codex") {
          map.set(g.key, { coversSource: (sourcePath) => !sourcePath.endsWith(".zst") });
        }
      }
      return { groups: map };
    },
    async search(req) {
      const codexGroup = req.groups.find((g) => g.format === "codex");
      if (codexGroup === undefined) return { hits: [] };
      return {
        hits: [
          {
            storageKey: codexGroup.key,
            native: "plain-1",
            sourcePath: "/fake/codex/rollout-plain-1.jsonl",
            kind: "message",
            index: 1,
            snippet: "**needle_merge** in plain codex",
            content: "needle_merge in plain codex",
            title: "Plain Codex",
            cwd: "/repo/x",
            at: 1000,
          },
        ],
      };
    },
  };

  const merged = await searchSessions(
    [codex.binding, ncode.binding],
    { query: "needle_merge" },
    { index: idx, accelerators: [healthyAccel] },
  );
  // Got all 3: plain-1 from accelerator, zst-2 + nc-1 from native FTS5!
  expect(merged.matches.map((m) => `${m.session.harness}:${m.session.native}`).sort()).toEqual([
    "codex-sol:plain-1",
    "codex-sol:zst-2",
    "ncode-flash:nc-1",
  ]);
  // plain-1 was NEVER read natively because accelerator covered it!
  expect(codex.readCalls).toEqual(["zst-2"]);
  expect(ncode.readCalls).toEqual(["nc-1"]);

  // Failing accelerator degrades silently to native FTS5 for all groups.
  const brokenAccel: HistoryAcceleratorOffer = {
    id: "broken-cass",
    async coverage(groups) {
      return { groups: new Map(groups.map((g) => [g.key, {}])) };
    },
    async search() {
      throw new Error("cass binary crashed");
    },
  };
  const fallback = await searchSessions(
    [codex.binding, ncode.binding],
    { query: "needle_merge" },
    { index: idx, accelerators: [brokenAccel] },
  );
  expect(fallback.matches.map((m) => `${m.session.harness}:${m.session.native}`).sort()).toEqual([
    "codex-sol:plain-1",
    "codex-sol:zst-2",
    "ncode-flash:nc-1",
  ]);
});
