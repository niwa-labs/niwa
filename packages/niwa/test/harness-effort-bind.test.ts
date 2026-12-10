import { describe, expect, test } from "bun:test";

import { CapabilityExceeded } from "@niwa-labs/harness";

import {
  agyKind,
  claudeCodeKind,
  claudeSdkKind,
  codexKind,
  deepseekKind,
  grokKind,
  mcodeKind,
  ncodeKind,
  opencodeKind,
  piKind,
  zcodeKind,
} from "../src/kinds.ts";

describe("All harness kinds accept and validate instance-level default effort", () => {
  const cases = [
    { name: "agy", kind: agyKind, valid: "high" },
    { name: "claude-code", kind: claudeCodeKind, valid: "high" },
    { name: "claude-sdk", kind: claudeSdkKind, valid: "high" },
    { name: "codex", kind: codexKind, valid: "high" },
    { name: "deepseek", kind: deepseekKind, valid: "high" },
    { name: "grok", kind: grokKind, valid: "high" },
    { name: "mcode", kind: mcodeKind, valid: "high" },
    { name: "ncode", kind: ncodeKind, valid: "high" },
    { name: "opencode", kind: opencodeKind, valid: "high" },
    { name: "pi", kind: piKind, valid: "high" },
    { name: "zcode", kind: zcodeKind, valid: "high" },
  ] as const;

  for (const { name, kind, valid } of cases) {
    test(`${name} accepts declared effort "${valid}" and rejects unknown effort`, () => {
      const bound = kind.bind({ id: `${name}-effort-test`, effort: valid });
      expect(bound.instance.effort).toBe(valid);
      expect(() => kind.bind({ id: `${name}-bad-effort`, effort: "not-a-level" })).toThrow(CapabilityExceeded);
    });
  }
});
