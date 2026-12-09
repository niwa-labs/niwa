import { expect, test } from "bun:test";
import { z } from "zod";

import {
  action,
  actionRef,
  Address,
  compactJsonSchema,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  listRef,
  packPageWithinBytes,
  previewText,
  QuestionSchema,
  sliceFieldUtf8,
  toJsonSchema,
  ValidationError,
} from "@niwa-labs/core";

test("action and actionRef propagate internal flag only when true", () => {
  const pubRef = actionRef("pub.read", {
    description: "Public read",
    input: z.object({}),
    output: z.object({}),
  });
  expect(pubRef.internal).toBeUndefined();
  expect("internal" in pubRef).toBe(false);

  const intRef = actionRef("int.read", {
    description: "Internal read",
    input: z.object({}),
    output: z.object({}),
    internal: true,
  });
  expect(intRef.internal).toBe(true);

  const intAction = action(intRef, {
    recovery: "repeat",
    effect: "read",
    run: () => ({}),
  });
  expect(intAction.internal).toBe(true);

  const directFalse = action("pub.direct", {
    description: "Direct public",
    input: z.object({}),
    output: z.object({}),
    recovery: "repeat",
    effect: "read",
    internal: false,
    run: () => ({}),
  });
  expect(directFalse.internal).toBeUndefined();
  expect("internal" in directFalse).toBe(false);
});

test("compactJsonSchema strips boilerplate, preserves constraints, and hoists repeated Address and QuestionSchema", () => {
  const schema = z.strictObject({
    mode: z.enum(["fast", "full"]),
    kind: z.literal("task"),
    meta: z.record(z.string(), z.string()),
    emptyClosed: z.strictObject({}),
    count: z.number().int().min(1).max(100),
    nullableText: z.string().min(2).max(50).nullable(),
    from: Address.describe("Sender address"),
    to: Address.describe("Recipient address"),
    firstQuestion: QuestionSchema.describe("Primary question"),
    secondQuestion: QuestionSchema.describe("Follow-up question"),
  });

  const canonical = toJsonSchema(schema, "input");
  const snapshotBefore = JSON.stringify(canonical);
  const compact = compactJsonSchema(canonical);

  // Input is never mutated and canonical toJsonSchema keeps $schema.
  expect(JSON.stringify(canonical)).toBe(snapshotBefore);
  expect(canonical["$schema"]).toBeDefined();
  expect(compact["$schema"]).toBeUndefined();
  expect(compact["$id"]).toBeUndefined();

  // Strict constraints remain intact.
  expect(compact["additionalProperties"]).toBe(false);
  expect(compact["required"]).toEqual(canonical["required"]);

  const props = compact["properties"] as Record<string, Record<string, unknown>>;
  expect(props["mode"]?.["type"]).toBeUndefined();
  expect(props["mode"]?.["enum"]).toEqual(["fast", "full"]);
  expect(props["kind"]?.["type"]).toBeUndefined();
  expect(props["kind"]?.["const"]).toBe("task");
  expect(props["meta"]?.["propertyNames"]).toBeUndefined();
  expect(props["emptyClosed"]?.["additionalProperties"]).toBe(false);
  expect(props["count"]?.["minimum"]).toBe(1);
  expect(props["count"]?.["maximum"]).toBe(100);
  expect(props["nullableText"]).toBeDefined();

  // Repeated Address and QuestionSchema hoisted to $defs with field descriptions preserved.
  const defs = compact["$defs"] as Record<string, unknown>;
  expect(defs["Address"]).toBeDefined();
  expect(defs["QuestionSchema"]).toBeDefined();
  expect(props["from"]).toEqual({ $ref: "#/$defs/Address", description: "Sender address" });
  expect(props["to"]).toEqual({ $ref: "#/$defs/Address", description: "Recipient address" });
  expect(props["firstQuestion"]).toEqual({
    $ref: "#/$defs/QuestionSchema",
    description: "Primary question",
  });
  expect(props["secondQuestion"]).toEqual({
    $ref: "#/$defs/QuestionSchema",
    description: "Follow-up question",
  });

  expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(canonical).length);
});

test("cursor encode/decode validates action, filter hash, schema, and size limits", () => {
  const filterHash = hashCursorFilter({ status: "open", prefix: "wf." });
  expect(filterHash).toMatch(/^[0-9a-f]{16}$/);
  // Key order does not change filter hash.
  expect(hashCursorFilter({ prefix: "wf.", status: "open" })).toBe(filterHash);

  const raw = encodeCursor({ a: "task.list", f: filterHash, s: 42, k: [100, "task-abc"] });
  const decoded = decodeCursor(raw, {
    action: "task.list",
    filterHash,
    keySchema: z.tuple([z.number().int(), z.string()]),
  });
  expect(decoded).toEqual({ snapshot: 42, key: [100, "task-abc"] });

  // Wrong action, wrong filter, corrupt payload, oversized payload all throw ValidationError.
  expect(() =>
    decodeCursor(raw, {
      action: "other.list",
      filterHash,
      keySchema: z.tuple([z.number().int(), z.string()]),
    }),
  ).toThrow(ValidationError);

  expect(() =>
    decodeCursor(raw, {
      action: "task.list",
      filterHash: hashCursorFilter({ status: "closed" }),
      keySchema: z.tuple([z.number().int(), z.string()]),
    }),
  ).toThrow(ValidationError);

  expect(() =>
    decodeCursor("!!!not-base64url!!!", {
      action: "task.list",
      keySchema: z.string(),
    }),
  ).toThrow(ValidationError);

  expect(() =>
    decodeCursor("a".repeat(2049), {
      action: "task.list",
      keySchema: z.string(),
    }),
  ).toThrow(ValidationError);
});

test("previewText respects Unicode code-point boundaries and signals truncation", () => {
  expect(previewText("short", 10)).toEqual({ text: "short" });
  const emojis = "🎉".repeat(10);
  const cut = previewText(emojis, 5);
  expect(cut.truncated).toBe(true);
  expect(cut.totalChars).toBe(emojis.length);
  expect(Array.from(cut.text)).toEqual(["🎉", "🎉", "🎉", "🎉", "…"]);
});

test("sliceFieldUtf8 chunks multi-byte UTF-8 and JSON escapes losslessly under ceiling", () => {
  const content = 'Line "1"\nПривет 🚀 мир\n'.repeat(120);
  const expectedBytes = Buffer.byteLength(content, "utf8");
  let offset: number | undefined = 0;
  let reassembled = "";
  let chunks = 0;

  while (offset !== undefined) {
    const chunk = sliceFieldUtf8({
      field: "body",
      content,
      offsetBytes: offset,
      maxBytes: 1024,
      envelopeOverheadBytes: 256,
    });
    expect(chunk.field).toBe("body");
    expect(chunk.offsetBytes).toBe(offset);
    expect(chunk.totalBytes).toBe(expectedBytes);
    expect(Buffer.byteLength(JSON.stringify(chunk), "utf8") + 256).toBeLessThanOrEqual(1024);
    reassembled += chunk.text;
    offset = chunk.nextOffsetBytes;
    chunks += 1;
  }

  expect(chunks).toBeGreaterThan(1);
  expect(reassembled).toBe(content);

  // Rejects offset inside a multi-byte UTF-8 character ("П" is 2 bytes: 0xd0 0x9f).
  expect(() => sliceFieldUtf8({ field: "body", content: "Привет", offsetBytes: 1 })).toThrow(ValidationError);
});

test("packPageWithinBytes stops under ceiling while always keeping at least one item", () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ id: i, text: "x".repeat(200) }));
  const packed = packPageWithinBytes(items, 700, (slice, hasMore) => ({ items: slice, hasMore }));
  expect(packed.stoppedByBytes).toBe(true);
  expect(packed.items.length).toBeGreaterThanOrEqual(1);
  expect(packed.items.length).toBeLessThan(items.length);
  expect(packed.bytes).toBeLessThanOrEqual(700);

  // Even a single oversized item still advances pagination by 1 item.
  const huge = [{ id: 1, text: "y".repeat(2000) }, { id: 2, text: "z" }];
  const one = packPageWithinBytes(huge, 500, (slice) => ({ items: slice }));
  expect(one.items).toHaveLength(1);
  expect(one.stoppedByBytes).toBe(true);
});

test("listRef adds limit/cursor validation and paged output fields", () => {
  const ref = listRef("task.list", {
    kind: "task",
    noun: "task",
    filter: { open: z.boolean().optional() },
    item: { state: z.string() },
    maxLimit: 50,
    internal: true,
  });

  expect(ref.internal).toBe(true);
  expect(ref.input.safeParse({ open: true, limit: 20, cursor: "abc" }).success).toBe(true);
  expect(ref.input.safeParse({ limit: 0 }).success).toBe(false);
  expect(ref.input.safeParse({ limit: 51 }).success).toBe(false);
  expect(ref.input.safeParse({ limit: 1.5 }).success).toBe(false);

  const parsedOut = ref.output.parse({
    items: [],
    nextCursor: "cur1",
    hasMore: true,
    total: 42,
  });
  expect(parsedOut).toEqual({ items: [], nextCursor: "cur1", hasMore: true, total: 42 });
});
