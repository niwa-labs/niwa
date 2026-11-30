import { describe, expect, test } from "bun:test";

import { flattenPrompt, promptFromText, splitPromptByTier } from "../src/index.ts";
import type { Prompt } from "../src/index.ts";

describe("prompt-tiers", () => {
  const mixed: Prompt = {
    sections: [
      { id: "v1", tier: "volatile", text: "user turn 1" },
      { id: "s1", tier: "stable", text: "project guide" },
      { id: "c1", tier: "constant", text: "core policy" },
      { id: "empty", tier: "stable", text: "" },
      { id: "c2", tier: "constant", text: "safety policy" },
      { id: "v2", tier: "volatile", text: "user turn 2" },
    ],
  };

  test("splitPromptByTier puts constant before stable in system and keeps volatile in turn", () => {
    const split = splitPromptByTier(mixed);
    expect(split.system).toBe("core policy\n\nsafety policy\n\nproject guide");
    expect(split.turn).toBe("user turn 1\n\nuser turn 2");
    expect(split.constant.map((s) => s.id)).toEqual(["c1", "c2"]);
    expect(split.stable.map((s) => s.id)).toEqual(["s1", "empty"]);
    expect(split.volatile.map((s) => s.id)).toEqual(["v1", "v2"]);
  });

  test("flattenPrompt orders cacheable tiers first by default and supports preserveOrder/custom separator", () => {
    expect(flattenPrompt(mixed)).toBe("core policy\n\nsafety policy\n\nproject guide\n\nuser turn 1\n\nuser turn 2");
    expect(flattenPrompt(mixed, { separator: "\n---\n" })).toBe(
      "core policy\n---\nsafety policy\n---\nproject guide\n---\nuser turn 1\n---\nuser turn 2",
    );
    expect(flattenPrompt(mixed, { preserveOrder: true })).toBe(
      "user turn 1\n\nproject guide\n\ncore policy\n\nsafety policy\n\nuser turn 2",
    );
    expect(flattenPrompt(promptFromText(""))).toBe("");
    expect(flattenPrompt(promptFromText("hello"))).toBe("hello");
  });
});
