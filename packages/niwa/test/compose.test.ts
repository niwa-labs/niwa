import { describe, expect, test } from "bun:test";

import { plugin } from "@niwa-labs/plugin";
import { compose, ComposeOrderError } from "../src/compose.ts";

function stub(name: string) {
  return plugin(name, () => {});
}

describe("compose(plugins)", () => {
  test("preserves producer order and places workflow then surface after all producers", () => {
    const ordered = compose([
      stub("kv"),
      stub("sessions"),
      stub("workflow"), // e.g. from defaultComposition
      stub("forge"),    // e.g. from productPlugins appended after defaultComposition
      stub("rin"),
      stub("surface"),
    ]);

    expect(ordered.map((p) => String(p.name))).toEqual([
      "kv",
      "sessions",
      "forge",
      "rin",
      "workflow",
      "surface",
    ]);
  });

  test("handles nested arrays and falsy entries cleanly", () => {
    const ordered = compose([
      [stub("a"), stub("workflow")],
      false,
      null,
      undefined,
      [stub("b"), stub("surface")],
    ]);
    expect(ordered.map((p) => String(p.name))).toEqual(["a", "b", "workflow", "surface"]);
  });

  test("rejects duplicate plugin names", () => {
    expect(() => compose([stub("kv"), stub("kv")])).toThrow(ComposeOrderError);
  });

  test("rejects ambiguous consumer tiers and cyclic constraints", () => {
    expect(() =>
      compose([stub("a"), stub("consumer-1"), stub("consumer-2")], {
        constraints: {
          "consumer-1": { tier: 1 },
          "consumer-2": { tier: 1 },
        },
      }),
    ).toThrow(/ambiguous consumer order/);

    expect(() =>
      compose([stub("a"), stub("b")], {
        constraints: {
          a: { after: ["b"] },
          b: { after: ["a"] },
        },
      }),
    ).toThrow(/cyclic or conflicting/);
  });

  test("allows explicit ordering between same-tier consumers", () => {
    const ordered = compose([stub("a"), stub("consumer-2"), stub("consumer-1")], {
      constraints: {
        "consumer-1": { tier: 1, before: ["consumer-2"] },
        "consumer-2": { tier: 1 },
      },
    });
    expect(ordered.map((p) => String(p.name))).toEqual(["a", "consumer-1", "consumer-2"]);
  });
});
