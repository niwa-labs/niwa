import { describe, expect, test } from "bun:test";

import { AgentDefinition, partVersions } from "../src/records.ts";
import type { AgentOptions } from "../src/index.ts";

describe("AgentDefinition model and effort", () => {
  test("parses optional model and effort and preserves partVersions when omitted", () => {
    const plain = AgentDefinition.parse({
      name: "helper",
      harness: "pi",
      prompt: "Help the owner.",
    });
    expect(plain.model).toBeUndefined();
    expect(plain.effort).toBeUndefined();
    const plainParts = partVersions(plain);
    expect(plainParts.model).toBeUndefined();
    expect(plainParts.effort).toBeUndefined();

    const tuned = AgentDefinition.parse({
      name: "reviewer",
      role: "review",
      model: "gpt-6.2-sol",
      effort: "high",
      prompt: "Review carefully.",
    });
    expect(tuned.model).toBe("gpt-6.2-sol");
    expect(tuned.effort).toBe("high");
    const tunedParts = partVersions(tuned);
    expect(tunedParts.model).toMatch(/^[0-9a-f]{12}$/);
    expect(tunedParts.effort).toMatch(/^[0-9a-f]{12}$/);
  });

  test("AgentOptions.roles accepts both plain harness ids and structured role targets", () => {
    const opts: AgentOptions = {
      roles: {
        assistant: "pi-rin",
        reviewer: { harness: "codex-sol", model: "gpt-6.2-sol", effort: "high" },
      },
    };
    expect(opts.roles?.assistant).toBe("pi-rin");
    expect(opts.roles?.reviewer).toEqual({ harness: "codex-sol", model: "gpt-6.2-sol", effort: "high" });
  });
});
