// Compile-time drift check between the script SDK goal shapes and the canonical harness goal
// shapes. The script package cannot import the harness, so the check lives in the workflow
// package; tsconfig includes this test so `tsc --noEmit` fails if either side changes.

import { expect, test } from "bun:test";

import type {
  Goal,
  GoalCommandCheck,
  GoalCreateOptions,
  GoalExecutionWait,
  GoalExecutionWaitReason,
  GoalLastVerification,
  GoalPatchOptions,
  GoalPrompt,
  GoalStatus,
  GoalStatusReason,
  GoalVerificationMode,
} from "@niwa-labs/harness/options";
import type {
  ScriptGoal,
  ScriptGoalCommandCheck,
  ScriptGoalCreateOptions,
  ScriptGoalExecutionWait,
  ScriptGoalExecutionWaitReason,
  ScriptGoalLastVerification,
  ScriptGoalPatchOptions,
  ScriptGoalPrompt,
  ScriptGoalStatus,
  ScriptGoalStatusReason,
  ScriptGoalVerificationMode,
} from "@niwa-labs/script";

type Extends<A, B> = [A] extends [B] ? true : false;
type Assert<T extends true> = T;
type Same<A, B> = Extends<A, B> extends true ? Extends<B, A> : false;

type ScriptGoalMatchesCanonical = [
  Assert<Same<ScriptGoal, Goal>>,
  Assert<Same<ScriptGoalStatus, GoalStatus>>,
  Assert<Same<ScriptGoalStatusReason, GoalStatusReason>>,
  Assert<Same<ScriptGoalVerificationMode, GoalVerificationMode>>,
  Assert<Same<ScriptGoalCommandCheck, GoalCommandCheck>>,
  Assert<Same<ScriptGoalLastVerification, GoalLastVerification>>,
  Assert<Same<ScriptGoalExecutionWait, GoalExecutionWait>>,
  Assert<Same<ScriptGoalExecutionWaitReason, GoalExecutionWaitReason>>,
  Assert<Same<ScriptGoalPrompt, GoalPrompt>>,
  Assert<Same<ScriptGoalCreateOptions, GoalCreateOptions>>,
  Assert<Same<ScriptGoalPatchOptions, GoalPatchOptions>>,
];

test("script goal types match the canonical harness goal shapes", () => {
  // Every assertion above is compile-time; this keeps the drift check in the workflow test suite.
  const checked: ScriptGoalMatchesCanonical = [
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
  ];
  expect(checked.every(Boolean)).toBe(true);
});
