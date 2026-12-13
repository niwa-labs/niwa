import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { drizzle } from "drizzle-orm/bun-sqlite";

import type { Action } from "@niwa-labs/core";
import { LocatorSchema, harnessId, sessionId } from "@niwa-labs/harness";
import type { Harness, SessionReading, SessionRecord } from "@niwa-labs/harness";
import type { PluginApi } from "@niwa-labs/plugin";

import { history, readTranscript, readTranscriptRange } from "../src/index.ts";
import { HistoryReadRangeOutputSchema, historyReadRange } from "../src/records.ts";

const H = harnessId("h");
const ID = sessionId(H, "sess-1");
const loc = (n: number) => LocatorSchema.parse(`L${String(n)}`);

const instance: Harness = {
  id: H,
  kind: "fake" as never,
  machine: "local" as never,
  home: "/tmp/h",
  sides: { reading: { list: true, read: true, watch: false } },
};

function makeReading(getRecords: () => SessionRecord[], opts?: { fail?: string }): SessionReading {
  return {
    async *list() {
      yield { id: ID };
    },
    async *read(_id, from) {
      if (opts?.fail !== undefined) throw new Error(opts.fail);
      const list = getRecords();
      const start = from === undefined ? 0 : list.findIndex((r) => r.locator === from) + 1;
      yield* list.slice(start);
    },
    raw: async (_id, l) => ({ rawAt: l }),
    rawSchema: { parse: (v: unknown) => v } as never,
    coverage: async () => (opts?.fail !== undefined ? { status: "failed", reason: opts.fail } : { status: "not-scanned" }),
  };
}

describe("history.readRange / readTranscriptRange", () => {
  test("produces deterministic incarnation, prefixDigest, stableIds, roles, and handles appends & incomplete tails", async () => {
    let transcript: SessionRecord[] = [
      { kind: "user", text: "Check ACP support", at: 1_000, locator: loc(1), incomplete: false },
      { kind: "tool-call", callId: "c1", name: "shell", category: "shell", input: { cmd: "smoke" }, at: 1_100, locator: loc(2), incomplete: false },
      { kind: "tool-result", callId: "c1", output: "PASS", at: 1_200, locator: loc(3), incomplete: false },
      { kind: "assistant", text: "partial streaming tail...", at: 1_300, locator: loc(4), incomplete: true },
    ];
    const binding = { instance, reading: makeReading(() => transcript) };

    const snap1 = await readTranscriptRange(binding, ID, { ref: ID });
    expect(HistoryReadRangeOutputSchema.parse(snap1)).toEqual(snap1);
    expect(snap1.quality).toBe("verified");
    expect(snap1.totalEntries).toBe(4);
    expect(snap1.after).toBe(0);
    // Trailing incomplete entry is NOT included in default complete `through`.
    expect(snap1.through).toBe(3);
    expect(snap1.entries.map((e) => ({ ord: e.ord, role: e.role, kind: e.kind, complete: e.complete, at: e.at }))).toEqual([
      { ord: 0, role: "user", kind: "user", complete: true, at: 1_000 },
      { ord: 1, role: "tool", kind: "tool-call", complete: true, at: 1_100 },
      { ord: 2, role: "tool", kind: "tool-result", complete: true, at: 1_200 },
    ]);
    expect(snap1.entries[0]!.digest).toBe(createHash("sha256").update("Check ACP support").digest("hex"));

    // Finalize entry 3 and append entry 4: incarnation stays identical, afterDigest at 3 matches prior prefixDigest.
    transcript = [
      ...transcript.slice(0, 3),
      { kind: "assistant", text: "ACP smoke passed.", at: 1_300, locator: loc(4), incomplete: false },
      { kind: "user", text: "Great, ship it.", at: 1_400, locator: loc(5), incomplete: false },
    ];

    const delta = await readTranscriptRange(binding, ID, {
      ref: ID,
      incarnation: snap1.incarnation,
      after: snap1.through,
    });
    expect(delta.quality).toBe("verified");
    expect(delta.incarnation).toBe(snap1.incarnation);
    expect(delta.incarnationChanged).toBeUndefined();
    expect(delta.after).toBe(3);
    expect(delta.through).toBe(5);
    expect(delta.afterDigest).toBe(snap1.prefixDigest);
    expect(delta.prefixDigest).not.toBe(snap1.prefixDigest);
    expect(delta.entries.map((e) => e.ord)).toEqual([3, 4]);

    // Re-reading exact earlier range [0, 3) yields byte-identical prefixDigest.
    const recheck = await readTranscriptRange(binding, ID, { ref: ID, after: 0, through: 3 });
    expect(recheck.prefixDigest).toBe(snap1.prefixDigest);
    expect(recheck.entries.map((e) => e.stableId)).toEqual(snap1.entries.map((e) => e.stableId));
  });

  test("detects prefix rewrite / incarnation change and truncation as limited", async () => {
    let transcript: SessionRecord[] = [
      { kind: "user", text: "Original first message", at: 100, locator: loc(1), incomplete: false },
      { kind: "assistant", text: "Original reply", at: 200, locator: loc(2), incomplete: false },
    ];
    const binding = { instance, reading: makeReading(() => transcript) };
    const snap1 = await readTranscriptRange(binding, ID, { ref: ID });

    // Rewrite entry 0 -> new incarnation!
    transcript = [
      { kind: "user", text: "Rewritten first message", at: 100, locator: loc(1), incomplete: false },
      { kind: "assistant", text: "Original reply", at: 200, locator: loc(2), incomplete: false },
    ];
    const rewritten = await readTranscriptRange(binding, ID, {
      ref: ID,
      incarnation: snap1.incarnation,
      after: 0,
    });
    expect(rewritten.incarnation).not.toBe(snap1.incarnation);
    expect(rewritten.incarnationChanged).toBe(true);
    expect(rewritten.quality).toBe("limited");

    // Truncate transcript shorter than caller's `through` -> limited.
    transcript = [{ kind: "user", text: "Rewritten first message", at: 100, locator: loc(1), incomplete: false }];
    const truncated = await readTranscriptRange(binding, ID, { ref: ID, after: 0, through: 5 });
    expect(truncated.quality).toBe("limited");
    expect(truncated.through).toBe(1);
    expect(truncated.reason).toContain("exceeds available");
  });

  test("supports exact UTF-8 byte-range citation slicing and rejects mid-character or out-of-bounds offsets", async () => {
    const text = "Привет 🚀 мир!";
    const buf = Buffer.from(text, "utf8");
    const rocketStart = Buffer.byteLength("Привет ", "utf8");
    const rocketEnd = rocketStart + Buffer.byteLength("🚀", "utf8");

    const transcript: SessionRecord[] = [{ kind: "user", text, at: 500, locator: loc(1), incomplete: false }];
    const binding = { instance, reading: makeReading(() => transcript) };

    const sliced = await readTranscriptRange(binding, ID, {
      ref: ID,
      entryOrd: 0,
      startByte: rocketStart,
      endByte: rocketEnd,
    });
    expect(sliced.quality).toBe("verified");
    expect(sliced.entries).toHaveLength(1);
    expect(sliced.entries[0]!.text).toBe("🚀");
    expect(sliced.entries[0]!.byteLength).toBe(buf.byteLength);
    expect(sliced.entries[0]!.slice).toEqual({
      startByte: rocketStart,
      endByte: rocketEnd,
      totalBytes: buf.byteLength,
      digest: createHash("sha256").update(Buffer.from("🚀", "utf8")).digest("hex"),
    });

    // Mid-codepoint offset (inside 4-byte emoji) returns quality: "limited" with empty entries.
    const badBoundary = await readTranscriptRange(binding, ID, {
      ref: ID,
      entryOrd: 0,
      startByte: rocketStart + 1,
      endByte: rocketEnd,
    });
    expect(badBoundary.quality).toBe("limited");
    expect(badBoundary.entries).toEqual([]);
    expect(badBoundary.reason).toContain("multi-byte UTF-8");

    // Out-of-bounds byte offset returns quality: "limited".
    const oob = await readTranscriptRange(binding, ID, {
      ref: ID,
      entryOrd: 0,
      startByte: 0,
      endByte: buf.byteLength + 10,
    });
    expect(oob.quality).toBe("limited");
    expect(oob.entries).toEqual([]);
  });

  test("emits totalBytes and readHint on oversized entries (no silent truncation) and paginates stably across appends", async () => {
    const big = "A".repeat(1500);
    const transcript: SessionRecord[] = [
      { kind: "user", text: "msg-0", at: 1, locator: loc(1), incomplete: false },
      { kind: "assistant", text: big, at: 2, locator: loc(2), incomplete: false },
      { kind: "user", text: "msg-2", at: 3, locator: loc(3), incomplete: false },
    ];
    const binding = { instance, reading: makeReading(() => transcript) };

    const page1 = await readTranscriptRange(binding, ID, { ref: ID, limit: 1, maxBytes: 1024 });
    expect(page1.entries.map((e) => e.ord)).toEqual([0]);
    expect(page1.through).toBe(3);
    expect(page1.nextCursor).toBeDefined();

    // Append another record mid-pagination: snapshot `through` stays anchored at 3!
    transcript.push({ kind: "assistant", text: "msg-3-appended", at: 4, locator: loc(4), incomplete: false });

    const page2 = await readTranscriptRange(binding, ID, { ref: ID, limit: 1, maxBytes: 1024, cursor: page1.nextCursor });
    expect(page2.entries).toHaveLength(1);
    const oversized = page2.entries[0]!;
    expect(oversized.ord).toBe(1);
    expect(oversized.truncated).toBe(true);
    expect(oversized.totalBytes).toBe(1500);
    expect(oversized.readHint).toContain("history.readRange");
    expect(oversized.digest).toBe(createHash("sha256").update(big).digest("hex"));
    expect(page2.nextCursor).toBeDefined();

    // Fetch remainder via entryOrd byte-range read.
    const headBytes = Buffer.byteLength(oversized.text, "utf8");
    const tail = await readTranscriptRange(binding, ID, {
      ref: ID,
      entryOrd: 1,
      startByte: headBytes,
      endByte: oversized.totalBytes,
    });
    expect(tail.entries[0]!.text.length + oversized.text.length).toBe(1500);
    expect(oversized.text + tail.entries[0]!.text).toBe(big);

    const page3 = await readTranscriptRange(binding, ID, { ref: ID, limit: 1, maxBytes: 1024, cursor: page2.nextCursor });
    expect(page3.entries.map((e) => e.ord)).toEqual([2]);
    expect(page3.through).toBe(3);
    expect(page3.nextCursor).toBeUndefined();
  });

  test("registers history.readRange on history plugin without altering history.read and handles unavailable/failed bindings", async () => {
    const transcript: SessionRecord[] = [
      { kind: "user", text: "hello", at: 10, locator: loc(1), incomplete: false },
      { kind: "assistant", text: "world", at: 20, locator: loc(2), incomplete: false },
    ];
    const sqlite = new Database(":memory:");
    const client = drizzle(sqlite);
    const actions = new Map<string, Action<any, any, any>>();
    const api: Partial<PluginApi> = {
      db: {
        open: true,
        client,
        drizzle: client,
        sqlite,
        migrate(migrations) {
          for (const m of migrations) {
            if (m.sql !== undefined) sqlite.exec(m.sql);
            if (m.up !== undefined) m.up({ client, sqlite });
          }
        },
        transaction(fn) {
          return fn({ client, sqlite } as never);
        },
        appliedMigrations: () => [],
      },
      declare: () => {},
      action: (a) => {
        actions.set(String(a.name), a);
      },
      subscribers: () => {},
      service: () => {},
    };
    history({ harnesses: [{ instance, reading: makeReading(() => transcript) }], indexPath: ":memory:" }).setup(
      api as PluginApi,
    );
    try {
      const readRangeAction = actions.get(historyReadRange.name);
      expect(readRangeAction).toBeDefined();
      const invoke = async (input: unknown) =>
        readRangeAction!.output.parse(await readRangeAction!.run(readRangeAction!.input.parse(input), undefined as never));

      // Accepts both string "<harness> <native>" and object { harness, native } refs.
      const byString = await invoke({ ref: "h sess-1" });
      const byObj = await invoke({ ref: ID });
      expect(byString).toEqual(byObj);
      expect(byString.entries.map((e: { text: string }) => e.text)).toEqual(["hello", "world"]);

      // Unknown harness returns limited with unavailable coverage.
      const unavailable = await invoke({ ref: "missing-harness s9" });
      expect(unavailable.quality).toBe("limited");
      expect(unavailable.coverage?.status).toBe("unavailable");
      expect(unavailable.entries).toEqual([]);

      // Existing readTranscript remains untouched.
      const legacy = await readTranscript({ instance, reading: makeReading(() => transcript) }, ID, { mode: "full" });
      expect(legacy.records).toHaveLength(2);
    } finally {
      sqlite.close();
    }

    // Failing reading side returns quality: "limited" with failed coverage.
    const failed = await readTranscriptRange({ instance, reading: makeReading(() => [], { fail: "disk torn" }) }, ID, { ref: ID });
    expect(failed.quality).toBe("limited");
    expect(failed.coverage).toEqual({ status: "failed", reason: "disk torn" });
  });
});
