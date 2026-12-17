import { expect, test } from "bun:test";

import { LocatorSchema, harnessId, sessionId } from "@niwa-labs/harness";
import type { Harness, SessionReading, SessionRecord } from "@niwa-labs/harness";

import { listSessions, readTranscript, searchSession } from "../src/index.ts";
import { DigestReadSchema, ReadAnswerSchema, SessionListingSchema } from "../src/records.ts";

const H = harnessId("h");
const ID = sessionId(H, "s1");
const at = (n: number) => LocatorSchema.parse(`L${String(n)}`);

const instance: Harness = {
  id: H,
  kind: "k" as never,
  machine: "m" as never,
  home: "/tmp/h",
  sides: { reading: { list: true, read: true, watch: false } },
};

const records: SessionRecord[] = [
  {
    kind: "user",
    text: "see <system-reminder>r</system-reminder> this",
    inserted: [{ from: 4, to: 40, origin: "harness" }],
    images: [{ at: 4, mime: "image/png" }],
    reanchored: true,
    locator: at(1),
    incomplete: false,
  },
  { kind: "tool-call", callId: "c1", name: "apply_patch", category: "edit", target: "a.ts", paths: ["a.ts", "b.ts"], locator: at(2), incomplete: false },
  { kind: "tool-result", callId: "c1", output: [{ type: "text", text: "ok" }], images: [{ at: 1 }], locator: at(3), incomplete: false },
];

const reading: SessionReading = {
  async *list() {
    yield { id: ID };
  },
  async *read(_id, from) {
    const start = from === undefined ? 0 : records.findIndex((record) => record.locator === from) + 1;
    yield* records.slice(start);
  },
  raw: async (_id, loc) => ({ rawAt: loc }),
  rawSchema: { parse: (value: unknown) => value } as never,
  coverage: async () => ({ status: "not-scanned" }),
};

test("a bare read defaults to digest without empty records or not-scanned coverage; full mode applies edge locators and omits incomplete:false", async () => {
  const bare = await readTranscript({ instance, reading }, ID, {});
  expect(ReadAnswerSchema.parse(bare)).toEqual(bare);
  expect(bare.records).toBeUndefined();
  expect(bare.coverage).toBeUndefined();
  expect(bare.digest?.view).toMatchObject({
    mode: "digest",
    entries: [{ kind: "user", text: "see [image image/png] this" }, { kind: "tool", target: "[F1] a.ts, [F2] b.ts" }],
  });

  const fullEdges = await readTranscript({ instance, reading }, ID, { mode: "full" });
  expect(fullEdges.records?.map((r) => r.locator)).toEqual([at(1), undefined, at(3)]);
  expect(fullEdges.records?.every((r) => r.incomplete === undefined)).toBe(true);

  const fullAll = await readTranscript({ instance, reading }, ID, { mode: "full", locators: "all" });
  expect(fullAll.records?.map((r) => r.locator)).toEqual([at(1), at(2), at(3)]);

  const fullNone = await readTranscript({ instance, reading }, ID, { mode: "full", locators: "none" });
  expect(fullNone.records?.every((r) => r.locator === undefined)).toBe(true);
});

test("a digest read says it started over when the reading side did, and carries the marks of a message into the digest", async () => {
  const answer = await readTranscript({ instance, reading }, ID, { mode: "digest" });
  expect(answer.digest?.restarted).toBe(true);
  expect(DigestReadSchema.parse(answer.digest)).toEqual(answer.digest);
  expect(answer.digest?.view).toMatchObject({ entries: [{ kind: "user", text: "see [image image/png] this" }, { kind: "tool", target: "[F1] a.ts, [F2] b.ts" }] });
  const later = await readTranscript({ instance, reading }, ID, { mode: "digest", from: "L1" });
  expect(later.digest?.restarted).toBe(false);
});

test("pages going back never split the records of one locator and emit page.before", async () => {
  const shared: SessionRecord[] = [
    { kind: "user", text: "a", locator: at(1), incomplete: false },
    { kind: "assistant", text: "b1", locator: at(2), incomplete: false },
    { kind: "assistant", text: "b2", locator: at(2), incomplete: false },
    { kind: "assistant", text: "c", locator: at(3), incomplete: false },
  ];
  const sharing: SessionReading = { ...reading, async *read() { yield* shared; } };
  const texts = (answer: { records?: unknown[] }) => ((answer.records ?? []) as Array<{ text: string }>).map((record) => record.text);

  const last = await readTranscript({ instance, reading: sharing }, ID, { window: { limit: 2 } });
  expect(texts(last)).toEqual(["b1", "b2", "c"]);
  expect(last.page).toEqual({ hasEarlier: true, before: at(2) });

  const earlier = await readTranscript({ instance, reading: sharing }, ID, { window: { limit: 2, before: "L2" } });
  expect(texts(earlier)).toEqual(["a"]);
  expect(earlier.page).toEqual({ hasEarlier: false });

  const crowded = await readTranscript({ instance, reading: sharing }, ID, { window: { limit: 1, before: "L3" } });
  expect(texts(crowded)).toEqual(["b1", "b2"]);
  expect(crowded.page).toEqual({ hasEarlier: true, before: at(2) });
});

test("unknown records are omitted by default in full mode with omittedUnknown count and atLocator reads large fields in UTF-8 chunks", async () => {
  const bigText = "Hello🌍".repeat(500);
  const mixed: SessionRecord[] = [
    { kind: "user", text: bigText, locator: at(1), incomplete: false },
    { kind: "unknown", raw: { ignored: true }, locator: at(2), incomplete: false },
    { kind: "assistant", text: "done", locator: at(3), incomplete: false },
  ];
  const mixedReading: SessionReading = { ...reading, async *read() { yield* mixed; } };

  const full = await readTranscript({ instance, reading: mixedReading }, ID, { mode: "full", maxBytes: 1024 });
  expect(full.omittedUnknown).toBe(1);
  expect(full.records?.some((r) => r.kind === "unknown")).toBe(false);

  const chunk1 = await readTranscript({ instance, reading: mixedReading }, ID, {
    atLocator: at(1),
    field: "text",
    offsetBytes: 0,
    maxBytes: 1024,
  });
  expect(chunk1.chunk?.field).toBe("text");
  expect(chunk1.chunk?.nextOffsetBytes).toBeGreaterThan(0);

  let rebuilt = chunk1.chunk!.text;
  let offset = chunk1.chunk!.nextOffsetBytes;
  while (offset !== undefined) {
    const next = await readTranscript({ instance, reading: mixedReading }, ID, {
      atLocator: at(1),
      field: "text",
      offsetBytes: offset,
      maxBytes: 1024,
    });
    rebuilt += next.chunk!.text;
    offset = next.chunk!.nextOffsetBytes;
  }
  expect(rebuilt).toBe(bigText);
});

test("listSessions deduplicates shared-home bindings using highest supersetRank reader and canonical installation id", async () => {
  let mcodeScans = 0;
  let ncodeScans = 0;
  const sharedRoot = "/tmp/shared-minimax";
  const mcodeBinding = {
    instance: { ...instance, id: harnessId("mcode-flash") },
    reading: {
      ...reading,
      storageGroup: () => ({ root: sharedRoot, format: "minimax", supersetRank: 0 }),
      async *list() {
        mcodeScans += 1;
        yield { id: sessionId(harnessId("mcode-flash"), "s-shared"), updatedAt: 1000 as never };
      },
    },
  };
  const ncodeBinding = {
    instance: { ...instance, id: harnessId("ncode") },
    reading: {
      ...reading,
      storageGroup: () => ({ root: sharedRoot, format: "minimax", supersetRank: 1 }),
      async *list() {
        ncodeScans += 1;
        yield { id: sessionId(harnessId("ncode"), "s-shared"), updatedAt: 2000 as never };
        yield { id: sessionId(harnessId("ncode"), "s-per-session"), updatedAt: 3000 as never };
      },
    },
  };

  const listed = await listSessions([ncodeBinding, mcodeBinding], {});
  // Scanned once using supersetRank=1 (ncode), attributed to canonical (mcode-flash < ncode).
  expect(ncodeScans).toBe(1);
  expect(mcodeScans).toBe(0);
  expect(listed.sessions.map((s) => `${s.session.harness}:${s.session.native}`)).toEqual([
    "mcode-flash:s-per-session",
    "mcode-flash:s-shared",
  ]);
  expect(listed.hasMore).toBeUndefined();
  expect(listed.unreadable).toBeUndefined();

  // Explicit harness filter scans only that harness and preserves its harness id.
  const onlyNcode = await listSessions([ncodeBinding, mcodeBinding], { harness: "ncode", limit: 1 });
  expect(onlyNcode.sessions.map((s) => `${s.session.harness}:${s.session.native}`)).toEqual(["ncode:s-per-session"]);
  expect(onlyNcode.hasMore).toBe(true);
  expect(onlyNcode.nextCursor).toBeDefined();

  const page2 = await listSessions([ncodeBinding, mcodeBinding], { harness: "ncode", limit: 1, cursor: onlyNcode.nextCursor });
  expect(page2.sessions.map((s) => `${s.session.harness}:${s.session.native}`)).toEqual(["ncode:s-shared"]);
  expect(page2.hasMore).toBeUndefined();
  expect(page2.nextCursor).toBeUndefined();
});

test("listSessions carries parent and isSubagent from the reading side, and listings without them still parse", async () => {
  const lineageReading: SessionReading = {
    ...reading,
    async *list() {
      yield { id: ID, title: "Child title", parent: "h s1", isSubagent: true, updatedAt: 3000 as never };
      yield { id: sessionId(H, "root"), title: "Root", isSubagent: false, updatedAt: 1000 as never };
    },
  };
  const listed = await listSessions([{ instance, reading: lineageReading }], {});
  expect(listed.sessions).toEqual([
    { session: ID, title: "Child title", parent: "h s1", isSubagent: true, updatedAt: 3000 },
    { session: { harness: "h", native: "root" }, title: "Root", isSubagent: false, updatedAt: 1000 },
  ]);
  for (const listing of listed.sessions) expect(SessionListingSchema.parse(listing)).toEqual(listing);
  expect(SessionListingSchema.parse({ session: { harness: "h", native: "bare" } })).toEqual({
    session: { harness: "h", native: "bare" },
  });
});

test("searchSession supports kind filter, cursor pagination, and omits not-scanned coverage", async () => {
  const many: SessionRecord[] = [
    { kind: "user", text: "needle alpha", locator: at(1), incomplete: false },
    { kind: "assistant", text: "needle beta", locator: at(2), incomplete: false },
    { kind: "user", text: "needle gamma", locator: at(3), incomplete: false },
  ];
  const r: SessionReading = { ...reading, async *read() { yield* many; } };
  const page1 = await searchSession({ instance, reading: r }, ID, { query: "needle", kind: "user", limit: 1 });
  expect(page1.coverage).toBeUndefined();
  expect(page1.matches).toHaveLength(1);
  expect(page1.matches[0]?.index).toBe(0);
  expect(page1.hasMore).toBe(true);
  expect(page1.nextCursor).toBeDefined();

  const page2 = await searchSession({ instance, reading: r }, ID, { query: "needle", kind: "user", limit: 1, cursor: page1.nextCursor });
  expect(page2.matches).toHaveLength(1);
  expect(page2.matches[0]?.index).toBe(2);
  expect(page2.hasMore).toBeUndefined();
  expect(page2.nextCursor).toBeUndefined();

  // Truncated snippets include totalBytes and readHint pointing back to the full record field.
  const longText = `${"prefix ".repeat(40)}needle${" suffix".repeat(40)}`;
  const longRecords: SessionRecord[] = [
    { kind: "user", text: "first at locator", locator: at(1), incomplete: false },
    { kind: "assistant", text: longText, locator: at(1), incomplete: false },
  ];
  const longReading: SessionReading = { ...reading, async *read() { yield* longRecords; } };
  const clipped = await searchSession({ instance, reading: longReading }, ID, { query: "needle" });
  expect(clipped.matches[0]?.truncated).toBe(true);
  expect(clipped.matches[0]?.totalBytes).toBe(Buffer.byteLength(longText, "utf8"));
  expect(clipped.matches[0]?.readHint).toBe(
    `history.read({ session: ${JSON.stringify({ harness: ID.harness, native: ID.native })}, atLocator: "L1", groupIndex: 1, field: "text", offsetBytes: 0 })`,
  );
  const full = await readTranscript({ instance, reading: longReading }, ID, {
    atLocator: "L1",
    groupIndex: 1,
    field: "text",
    offsetBytes: 0,
  });
  expect(full.chunk?.text).toBe(longText);
});
