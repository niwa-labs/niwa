/**
 * `@niwa-labs/signal` — domain-agnostic ephemeral signal primitives for Niwa.
 *
 * Zone I (`independent`): depends only on `@niwa-labs/core` contracts and `zod`.
 */

export {
  SignalError,
  bail,
  continueSignal,
  ephemeralSignal,
  isBailOutcome,
  isRegisteredSignal,
  requireSignalMeta,
} from "./contract.ts";
export type {
  BailOutcome,
  BailSignal,
  BailSignalSpec,
  EphemeralSignal,
  ObserveSignal,
  ObserveSignalSpec,
  SignalErrorCode,
  SignalErrorPolicy,
  SignalMeta,
  SignalMode,
} from "./contract.ts";

export { compileMatcher, matcherDiagnostic } from "./matcher.ts";
export type { CompiledMatcher, CompiledMatcherKind, SignalMatchInput } from "./matcher.ts";

export { BoundedQueue } from "./queue.ts";
export type { BoundedQueueOptions, QueueDropEvent, QueueOverflowPolicy } from "./queue.ts";

export { DetachedRuns } from "./detached.ts";

export {
  DEFAULT_MAX_DEPTH,
  DEFAULT_PRIVILEGED_KEYS,
  DEFAULT_QUEUE_CAPACITY,
  bindSignalOffers,
  createSignalBus,
} from "./bus.ts";
export type {
  BailHandler,
  BailHandlerOptions,
  BailResult,
  ObserveHandler,
  ObserveHandlerOptions,
  ObserveResult,
  OfferedSignalHandlerLike,
  SignalBus,
  SignalBusOptions,
  SignalDispatchMeta,
  SignalDispose,
  SignalHandlerOfferLike,
  SignalKeyExtractor,
  SignalScope,
  SignalScopeDeriveOptions,
  SignalScopeState,
  SignalTelemetryEvent,
} from "./bus.ts";
