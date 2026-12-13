import { expect, test } from "bun:test";

import { HostError, decodeHostMessage, diagnosticHintSchema, encode } from "../src/index.ts";

test("wire error frames carry code and diagnostic hints intact", () => {
  const frame = {
    id: 7,
    ok: false as const,
    error: "cannot reach host",
    code: "box-refused",
    hints: [
      { op: "net", target: "api.example.com", why: "not-granted", fix: 'allow: [{ net: "api.example.com" }]' },
      { op: "nested-sandbox", why: "not-granted" },
    ],
  };

  const raw = encode(frame);
  const decoded = decodeHostMessage(JSON.parse(raw));
  expect(decoded).toEqual(frame);

  const err = new HostError(frame.error, frame.code, undefined, frame.hints);
  expect(err.code).toBe("box-refused");
  expect(err.hints).toEqual(frame.hints);
});

test("diagnosticHintSchema rejects unknown fields or empty op/why", () => {
  expect(diagnosticHintSchema.safeParse({ op: "", why: "not-granted" }).success).toBe(false);
  expect(diagnosticHintSchema.safeParse({ op: "read", why: "" }).success).toBe(false);
  expect(diagnosticHintSchema.safeParse({ op: "read", why: "not-granted", extra: 1 }).success).toBe(false);
});

test("wire error frames carry structured Fault details intact", () => {
  const details = {
    code: "REVISION" as const,
    retryable: true,
    currentRev: 4,
    message: "session state changed",
  };
  const frame = {
    id: 9,
    ok: false as const,
    error: details.message,
    code: details.code,
    details,
  };

  const decoded = decodeHostMessage(JSON.parse(encode(frame)));
  expect(decoded).toEqual(frame);
});
