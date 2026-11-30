import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";

import { OptionIdSchema } from "@niwa-labs/core";
import { resolvePosture } from "@niwa-labs/harness";

import { GROK_SANDBOX_ENV, boxedPosture, grokConfinement, harnessBoxPosture } from "../src/confinement.ts";
import { CANCELLED, permissionAsk, policyOutcome } from "../src/permission.ts";
import { GROK_API_HOSTS, GROK_HOME_ENV, grokHome, grokProfile } from "../src/profile.ts";
import { grokToolShape } from "../src/tools.ts";

describe("grokHome and grokProfile", () => {
  test("resolves explicit home, then GROK_HOME, then ~/.grok", () => {
    expect(grokHome("/tmp/custom-grok", {})).toContain("custom-grok");
    expect(grokHome(undefined, { [GROK_HOME_ENV]: "/tmp/env-grok" })).toContain("env-grok");
    expect(grokHome(undefined, {})).toContain(".grok");
  });

  test("refuses a home that contains the user homedir", () => {
    expect(() => grokHome(homedir())).toThrow(/cannot contain the user home/);
    expect(() => grokHome("/")).toThrow(/cannot contain the user home/);
  });

  test("profile grants binary read, home write, and xAI network hosts", () => {
    const home = join(homedir(), ".grok-test");
    const profileFn = grokProfile(home, "/usr/local/bin/grok");
    expect(typeof profileFn).toBe("function");
    if (typeof profileFn === "function") {
      const resolved = profileFn({ bin: (program) => [program] });
      expect(resolved.read).toEqual(["/usr/local/bin/grok"]);
      expect(resolved.write).toEqual([home]);
      expect(resolved.net).toEqual([...GROK_API_HOSTS]);
    }
  });
});

describe("grokConfinement", () => {
  test("pins GROK_SANDBOX=off inside an outer box", () => {
    const posture = resolvePosture(grokConfinement, {
      mode: "auto",
      confinement: { boxed: true, inner: "forbidden" },
      home: "/tmp/grok-home",
    });
    expect(posture).toEqual(boxedPosture("auto"));
    expect("launch" in posture && posture.launch.env?.[GROK_SANDBOX_ENV]).toBe("off");
  });

  test("pins GROK_SANDBOX=workspace when box is harness", () => {
    const posture = resolvePosture(grokConfinement, {
      mode: "ask",
      confinement: { boxed: false, inner: "required" },
      home: "/tmp/grok-home",
    });
    expect(posture).toEqual(harnessBoxPosture("ask"));
    expect("launch" in posture && posture.launch.env?.[GROK_SANDBOX_ENV]).toBe("workspace");
  });

  test("leaves sandbox untouched when unboxed and not required", () => {
    const posture = resolvePosture(grokConfinement, {
      mode: "full",
      confinement: { boxed: false, inner: "allowed" },
      home: "/tmp/grok-home",
    });
    expect(posture).toEqual({
      inner: "none",
      approval: "never",
      launch: {},
      enforcedBy: { reach: "nobody", approval: "harness" },
    });
  });
});

describe("permissionAsk and policyOutcome", () => {
  const sample = {
    toolCall: {
      toolCallId: "tc-1",
      title: "run_terminal_command",
      name: "run_terminal_command",
      kind: "execute",
      rawInput: { command: "rm -rf build" },
    },
    options: [
      { optionId: "allow_once_id", name: "Allow once", kind: "allow_once" },
      { optionId: "allow_always_id", name: "Allow always", kind: "allow_always" },
      { optionId: "reject_once_id", name: "Reject once", kind: "reject_once" },
    ],
  };

  test("offers only once-only options to reverse handlers", () => {
    const ask = permissionAsk(sample);
    expect(ask.question.options.map((o) => o.id)).toEqual([
      OptionIdSchema.parse("allow_once_id"),
      OptionIdSchema.parse("reject_once_id"),
    ]);
    expect(ask.outcomeOf({ ids: [OptionIdSchema.parse("allow_once_id")] })).toEqual({
      outcome: "selected",
      optionId: "allow_once_id",
    });
    expect(ask.outcomeOf({ ids: [OptionIdSchema.parse("allow_always_id")] })).toEqual(
      CANCELLED,
    );
  });

  test("applies static allow/deny fallback policies", () => {
    expect(policyOutcome(sample, "allow")).toEqual({ outcome: "selected", optionId: "allow_once_id" });
    expect(policyOutcome(sample, "deny")).toEqual({ outcome: "selected", optionId: "reject_once_id" });
    expect(policyOutcome({ options: [] }, "allow")).toEqual(CANCELLED);
  });
});

describe("grokToolShape", () => {
  test("maps built-in and MCP tool names cleanly", () => {
    expect(grokToolShape("run_terminal_command", { command: "bun test" })).toEqual({
      category: "shell",
      target: "bun test",
    });
    expect(grokToolShape("read_file", { path: "src/index.ts" })).toEqual({
      category: "read",
      target: "src/index.ts",
    });
    expect(grokToolShape("edit_file", { path: "src/index.ts" })).toEqual({
      category: "edit",
      target: "src/index.ts",
    });
    expect(grokToolShape("grep", { pattern: "TurnUsage" })).toEqual({
      category: "search",
      target: "TurnUsage",
    });
    expect(grokToolShape("web_search", { query: "acp v1" })).toEqual({
      category: "web",
      target: "acp v1",
    });
    expect(grokToolShape("spawn_subagent", { description: "audit" })).toEqual({
      category: "subagent",
      target: "audit",
    });
    expect(grokToolShape("mcp__niwa__status", {})).toEqual({ category: "mcp" });
  });
});
