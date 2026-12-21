// The generated script language carries the Session Goal types, handle methods and options.

import { expect, test } from "bun:test";

import { scriptTyping } from "../src/script-types.ts";

test("script typing exposes the goal handle, prompt options and canonical goal shapes", () => {
  const { declarations } = scriptTyping([], []);
  expect(declarations).toContain("type NiwaGoalStatus =");
  expect(declarations).toContain("interface NiwaGoal {");
  expect(declarations).toContain("interface NiwaGoalCreateOptions extends NiwaGoalPrompt");
  expect(declarations).toContain("deferKickoff?: boolean;");
  expect(declarations).toContain("interface NiwaGoalPatchOptions");
  expect(declarations).toContain("readonly goal: {");
  expect(declarations).toContain("get(options?: NiwaCallOptions): Promise<{ goal: NiwaGoal | null }>;");
  expect(declarations).toContain("create(input: NiwaGoalCreateOptions, options?: NiwaCallOptions): Promise<{ goal: NiwaGoal }>;");
  expect(declarations).toContain("patch(input: NiwaGoalPatchOptions, options?: NiwaCallOptions): Promise<{ goal: NiwaGoal }>;");
  expect(declarations).toContain("clear(options?: NiwaCallOptions): Promise<{ cleared: boolean }>;");
  // The options of ask/session and the turn methods carry the one-shot goal prompt.
  expect(declarations).toContain("goal?: NiwaGoalPrompt }");
  expect(declarations).toContain("goal?: NiwaGoalPrompt; schema: S }");
  // The lazy global session handle includes goal alongside compact.
  expect(declarations).toContain('"compact" | "goal"');
});
