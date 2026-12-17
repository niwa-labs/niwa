/**
 * Actor harnesses for tests: programmable dual-side sessions, and a router binding each role of a
 * scenario to a code actor or a live harness binding.
 *
 * `actorHarness` implements both `SessionControl` and `SessionReading` over TypeScript actor
 * functions; `hybridHarnessRouter` mixes those code roles with live `HarnessBinding`s in one host.
 */

export {
  ActorCrashError,
  ActorInterruptedError,
  ActorTimeoutError,
  ActorWaitTimeoutError,
  actorHarness,
} from "./actor-harness.ts";
export type {
  ActorCallToolOptions,
  ActorEventInput,
  ActorEventMatcher,
  ActorFunction,
  ActorHarness,
  ActorHarnessOptions,
  ActorRecordDraft,
  ActorSubagentOptions,
  ActorSubagentResult,
  ActorTurnContext,
  ActorTurnHow,
  ActorTurnResult,
  ActorWaitCondition,
  ActorWaitOptions,
} from "./actor-harness.ts";
export { hybridHarnessRouter } from "./actor-router.ts";
export type {
  ActorRoleOptions,
  HybridHarnessRouter,
  HybridHarnessRouterOptions,
  HybridRole,
} from "./actor-router.ts";
