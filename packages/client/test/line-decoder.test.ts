// The line decoder judges a line by what it holds, not by where the socket cut the chunks.

import { expect, test } from "bun:test";

import { DEFAULT_MAX_LINE_LENGTH, lineDecoder } from "../src/index.ts";

function run(
  chunks: Array<string | Uint8Array>,
  maxLineLength?: number,
): { messages: unknown[]; errors: string[] } {
  const messages: unknown[] = [];
  const errors: string[] = [];
  const decode = lineDecoder((message) => messages.push(message), {
    ...(maxLineLength === undefined ? {} : { maxLineLength }),
    onError: (error) => errors.push(error.message),
  });
  for (const chunk of chunks) decode(chunk);
  return { messages, errors };
}

const LINE = JSON.stringify({ text: "x".repeat(40) });

test("a line over the limit is refused whether its newline arrives with it or after it", () => {
  const together = run([`${LINE}\n`], 20);
  const apart = run([LINE, "\n"], 20);
  expect(together.messages).toEqual([]);
  expect(apart.messages).toEqual([]);
  expect(together.errors).toHaveLength(1);
  expect(apart.errors).toHaveLength(1);
});

test("a line within the limit is read for any split of its bytes", () => {
  const whole = run([`${LINE}\n`], 100);
  const split = run([LINE.slice(0, 10), LINE.slice(10), "\n"], 100);
  expect(whole.messages).toEqual([{ text: "x".repeat(40) }]);
  expect(split.messages).toEqual(whole.messages);
});

test("the decoder stops after it refused a line", () => {
  const { messages, errors } = run([`${LINE}\n{"ok":true}\n`], 20);
  expect(messages).toEqual([]);
  expect(errors).toHaveLength(1);
});

test("the default wire line budget is 16 MiB", () => {
  expect(DEFAULT_MAX_LINE_LENGTH).toBe(16 * 1024 * 1024);
});

test("a line at the 16 MiB boundary is accepted and one byte more is refused", () => {
  const atLimit = JSON.stringify("x".repeat(DEFAULT_MAX_LINE_LENGTH - 2));
  expect(Buffer.byteLength(atLimit, "utf8")).toBe(DEFAULT_MAX_LINE_LENGTH);
  const accepted = run([atLimit, "\n"]);
  expect(accepted.errors).toEqual([]);
  expect(accepted.messages).toHaveLength(1);
  expect((accepted.messages[0] as string).length).toBe(DEFAULT_MAX_LINE_LENGTH - 2);

  const over = JSON.stringify("x".repeat(DEFAULT_MAX_LINE_LENGTH - 1));
  expect(Buffer.byteLength(over, "utf8")).toBe(DEFAULT_MAX_LINE_LENGTH + 1);
  const refused = run([over, "\n"]);
  expect(refused.messages).toEqual([]);
  expect(refused.errors).toHaveLength(1);
  expect(refused.errors[0]).toContain(`${String(DEFAULT_MAX_LINE_LENGTH)} bytes`);
});

test("the line limit counts UTF-8 bytes rather than UTF-16 characters", () => {
  const line = JSON.stringify("é".repeat(8));
  const bytes = Buffer.byteLength(line, "utf8");
  expect(bytes).toBeGreaterThan(line.length);
  const refused = run([`${line}\n`], line.length);
  expect(refused.messages).toEqual([]);
  expect(refused.errors).toHaveLength(1);
  const accepted = run([`${line}\n`], bytes);
  expect(accepted.messages).toEqual(["é".repeat(8)]);
  expect(accepted.errors).toEqual([]);
});

test("a multibyte line split inside a character at the byte boundary is read whole", () => {
  const line = JSON.stringify({ text: "héllo 🌍" });
  const bytes = Buffer.byteLength(line, "utf8");
  const encoded = new TextEncoder().encode(`${line}\n`);
  const beforeE = new TextEncoder().encode('{"text":"h').length;
  const split = run([encoded.slice(0, beforeE + 1), encoded.slice(beforeE + 1)], bytes);
  expect(split.messages).toEqual([{ text: "héllo 🌍" }]);
  expect(split.errors).toEqual([]);
  const refused = run([encoded], bytes - 1);
  expect(refused.messages).toEqual([]);
  expect(refused.errors).toHaveLength(1);
});

test("a multibyte line split into single-byte chunks decodes whole", () => {
  const line = JSON.stringify({ text: "héllo 🌍 日本語" });
  const bytes = new TextEncoder().encode(`${line}\n`);
  const chunks: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; at += 1) chunks.push(bytes.slice(at, at + 1));
  const { messages, errors } = run(chunks, 1024);
  expect(messages).toEqual([{ text: "héllo 🌍 日本語" }]);
  expect(errors).toEqual([]);
});

test("legacy framing reads several lines and blank keep-alives from one chunk", () => {
  const { messages, errors } = run(['\n{"a":1}\n\n{"b":2}\n'], 1024);
  expect(messages).toEqual([{ a: 1 }, { b: 2 }]);
  expect(errors).toEqual([]);
});

test("a line that is not JSON is reported and the rest of the framing stays intact", () => {
  const { messages, errors } = run(['not json\n{"ok":true}\n'], 1024);
  expect(messages).toEqual([{ ok: true }]);
  expect(errors).toHaveLength(1);
});
