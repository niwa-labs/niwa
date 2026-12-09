// What the list says about a message that can be taken.
//
// Only the public API is used: the entries of core and messages, and testing.

import { expect, test } from "bun:test";

import { createNiwa, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import { messageGetRef, messageListRef, messageReceive, messageSend, messages } from "../src/index.ts";

/** A host with the messages module alone. */
async function serve(home: string): Promise<Host> {
  const niwa = createNiwa({ home });
  niwa.use(messages({ bind: () => undefined }));
  await niwa.serve();
  return niwa;
}

const TO = { kind: "agent" as const, id: "rin" };

test("a text with a lone carriage return or a line break does not break the list, newest first without kind prefix", async () => {
  expect(messages().summary).toBe("Agent and task messages, inbox, and envelopes");
  const home = await tempHome();
  const niwa = await serve(home.path);
  try {
    const from = { kind: "owner" as const };
    for (const text of ["a\rb", "first\nsecond", "\r\nsecond line", "plain"]) {
      const receipt = await niwa.call(messageSend(), { from, to: TO, body: { type: "update", text } });
      expect("body" in receipt).toBe(false);
    }
    const listed = await niwa.call(messageListRef, {});
    expect(listed.items.map((item) => item.description)).toEqual(["plain", "second line", "first", "a (update)"]);
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});

test("message.list supports filters, newest-first cursor pagination, and afterSeq forward reads", async () => {
  const home = await tempHome();
  const niwa = await serve(home.path);
  try {
    const owner = { kind: "owner" as const };
    const bob = { kind: "agent" as const, id: "bob" };
    const r1 = await niwa.call(messageSend(), { from: owner, to: TO, body: { type: "update", text: "first note" } });
    const r2 = await niwa.call(messageReceive(), {
      from: bob,
      to: owner,
      body: { type: "question", text: "need input?" },
      includeBody: true,
    });
    expect(r2.body).toEqual({ type: "question", text: "need input?" });
    const r3 = await niwa.call(messageSend(), { from: owner, to: TO, body: { type: "update", text: "third note" } });

    // Filtered by kind and to
    const updates = await niwa.call(messageListRef, { to: TO, kind: "update" });
    expect(updates.items.map((i) => i.id)).toEqual([r3.id, r1.id]);

    // Cursor pagination newest-first
    const p1 = await niwa.call(messageListRef, { limit: 2 });
    expect(p1.items.map((i) => i.id)).toEqual([r3.id, r2.id]);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBeDefined();
    const p2 = await niwa.call(messageListRef, { limit: 2, cursor: p1.nextCursor });
    expect(p2.items.map((i) => i.id)).toEqual([r1.id]);
    expect(p2.hasMore).toBeUndefined();
    expect(p2.nextCursor).toBeUndefined();

    // Forward read with afterSeq
    const f1 = await niwa.call(messageListRef, { afterSeq: 0, limit: 2 });
    expect(f1.items.map((i) => i.id)).toEqual([r1.id, r2.id]);
    expect(f1.hasMore).toBe(true);
    expect(f1.next).toBeGreaterThan(0);
    const f2 = await niwa.call(messageListRef, { afterSeq: f1.next, limit: 2 });
    expect(f2.items.map((i) => i.id)).toEqual([r3.id]);
    expect(f2.hasMore).toBeUndefined();
    expect(f2.next).toBeUndefined();

    // Conflict rejected
    await expect(niwa.call(messageListRef, { afterSeq: 0, cursor: p1.nextCursor })).rejects.toThrow(/afterSeq/);
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});

test("message.get deduplicates exact result/failure text in summary mode, preserves full detail, and supports chunked reads", async () => {
  const home = await tempHome();
  const niwa = await serve(home.path);
  try {
    const owner = { kind: "owner" as const };
    const data = { ok: true, count: 3 };
    const dupResult = await niwa.call(messageSend(), {
      from: owner,
      to: TO,
      body: { type: "result", text: JSON.stringify(data), data },
    });
    const dupFail = await niwa.call(messageSend(), {
      from: owner,
      to: TO,
      body: { type: "failure", text: "timed out", reason: "timed out" },
    });
    const customResult = await niwa.call(messageSend(), {
      from: owner,
      to: TO,
      body: { type: "result", text: "human summary", data },
    });

    const summaryRes = await niwa.call(messageGetRef, { id: dupResult.id });
    expect(summaryRes.body.text).toBeUndefined();
    expect(summaryRes.body.data).toEqual(data);

    const fullRes = await niwa.call(messageGetRef, { id: dupResult.id, detail: "full" });
    expect(fullRes.body.text).toBe(JSON.stringify(data));

    const summaryFail = await niwa.call(messageGetRef, { id: dupFail.id });
    expect(summaryFail.body.text).toBeUndefined();
    expect(summaryFail.body.type === "failure" && summaryFail.body.reason).toBe("timed out");

    const customRes = await niwa.call(messageGetRef, { id: customResult.id });
    expect(customRes.body.text).toBe("human summary");

    // Chunked field read
    const big = "hello world ".repeat(300);
    const bigMsg = await niwa.call(messageSend(), {
      from: owner,
      to: TO,
      body: { type: "update", text: big },
    });
    let reassembled = "";
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const page: { body: { text?: string }; chunk?: { text: string; nextOffsetBytes?: number } } = await niwa.call(
        messageGetRef,
        { id: bigMsg.id, field: "text", offsetBytes: offset, maxBytes: 1024 },
      );
      expect(page.body.text).toBeUndefined();
      reassembled += page.chunk!.text;
      offset = page.chunk!.nextOffsetBytes;
    }
    expect(reassembled).toBe(big);
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});
