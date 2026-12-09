import { expect, test } from "bun:test";
import { z } from "zod";

import { record } from "@niwa-labs/core";
import { plugin, withoutHandler } from "@niwa-labs/plugin";

const Ping = record("summary.ping", z.object({ ok: z.boolean() }));
const Pong = record("summary.pong", z.object({ ok: z.boolean() }));

test("plugin validates and trims single-line summary and preserves it in withoutHandler", () => {
  const mod = plugin(
    "summary-test",
    (api) => {
      api.declare(Ping, Pong);
      api.on(Ping, () => {});
      api.on(Pong, () => {});
    },
    { summary: "  Track summary test events  " },
  );
  expect(mod.summary).toBe("Track summary test events");

  const stripped = withoutHandler(mod, "summary.ping");
  expect(stripped.summary).toBe("Track summary test events");
});

test("plugin rejects empty or multiline summary", () => {
  expect(() => plugin("bad-empty", () => {}, { summary: "   " })).toThrow("non-empty single-line");
  expect(() => plugin("bad-multiline", () => {}, { summary: "line one\nline two" })).toThrow("non-empty single-line");
  expect(() => plugin("bad-cr", () => {}, { summary: "line one\rline two" })).toThrow("non-empty single-line");
});
