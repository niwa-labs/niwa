import { expect, test } from "bun:test";

import { DEFAULT_STDERR_TAIL_BYTES, StderrTail } from "../src/index.ts";

test("StderrTail retains strings and Uint8Array chunks up to maxBytes", () => {
  const tail = new StderrTail();
  expect(tail.maxBytes).toBe(DEFAULT_STDERR_TAIL_BYTES);
  expect(tail.bytes).toBe(0);
  expect(tail.truncated).toBe(false);
  expect(tail.text()).toBe("");

  tail.push("first line\n");
  tail.push(new TextEncoder().encode("second line\n"));
  expect(tail.text()).toBe("first line\nsecond line\n");
  expect(tail.bytes).toBe(Buffer.byteLength("first line\nsecond line\n"));
  expect(tail.truncated).toBe(false);
});

test("StderrTail evicts oldest bytes across many chunks to stay within maxBytes", () => {
  const tail = new StderrTail(10);
  for (let i = 0; i < 60; i++) {
    tail.push(String(i % 10));
  }
  expect(tail.bytes).toBe(10);
  expect(tail.truncated).toBe(true);
  expect(tail.text()).toBe("0123456789");
});

test("StderrTail keeps only the last maxBytes when a single chunk exceeds the cap", () => {
  const tail = new StderrTail(5);
  tail.push("0123456789abcdef");
  expect(tail.bytes).toBe(5);
  expect(tail.truncated).toBe(true);
  expect(tail.text()).toBe("bcdef");

  // Pushing an exact-size chunk replaces prior contents cleanly.
  const exact = new StderrTail(4);
  exact.push("abcd");
  expect(exact.truncated).toBe(false);
  expect(exact.text()).toBe("abcd");
  exact.push("wxyz");
  expect(exact.truncated).toBe(true);
  expect(exact.text()).toBe("wxyz");
});

test("StderrTail strips orphaned leading UTF-8 continuation bytes after eviction", () => {
  // "é" is 2 bytes (C3 A9), "中" is 3 bytes (E4 B8 AD), "😀" is 4 bytes (F0 9F 98 80).
  const twoByte = new StderrTail(3);
  twoByte.push("éab"); // 4 bytes -> evicts 1 byte (C3), leaving A9 'a' 'b'
  expect(twoByte.truncated).toBe(true);
  expect(twoByte.text()).toBe("ab");
  expect(twoByte.text()).not.toContain("\uFFFD");

  const threeByte = new StderrTail(4);
  threeByte.push("中xy"); // 5 bytes -> evicts E4, leaving B8 AD 'x' 'y'
  expect(threeByte.text()).toBe("xy");
  expect(threeByte.text()).not.toContain("\uFFFD");

  const fourByte = new StderrTail(5);
  fourByte.push("😀ok"); // 6 bytes -> evicts F0, leaving 9F 98 80 'o' 'k'
  expect(fourByte.text()).toBe("ok");
  expect(fourByte.text()).not.toContain("\uFFFD");

  const tiny = new StderrTail(2);
  tiny.push("😀"); // 4 bytes -> last 2 bytes are 98 80 (both continuation bytes)
  expect(tiny.text()).toBe("");
});

test("StderrTail clear resets content, byte count, and truncated flag", () => {
  const tail = new StderrTail(4);
  tail.push("abcdef");
  expect(tail.truncated).toBe(true);
  expect(tail.text()).toBe("cdef");

  tail.clear();
  expect(tail.bytes).toBe(0);
  expect(tail.truncated).toBe(false);
  expect(tail.text()).toBe("");

  tail.push("hi");
  expect(tail.truncated).toBe(false);
  expect(tail.text()).toBe("hi");
});

test("StderrTail handles maxBytes === 0, empty chunks, invalid caps, and defensive Uint8Array copies", () => {
  const zero = new StderrTail(0);
  zero.push("");
  expect(zero.truncated).toBe(false);
  zero.push("ignored");
  expect(zero.bytes).toBe(0);
  expect(zero.truncated).toBe(true);
  expect(zero.text()).toBe("");

  expect(() => new StderrTail(-1)).toThrow(RangeError);
  expect(() => new StderrTail(Number.NaN)).toThrow(RangeError);
  expect(() => new StderrTail(Number.POSITIVE_INFINITY)).toThrow(RangeError);

  const tail = new StderrTail(16);
  const raw = new Uint8Array([97, 98, 99]); // "abc"
  tail.push(raw);
  raw[0] = 122; // mutate caller buffer to "zbc"
  expect(tail.text()).toBe("abc");
});
