/**
 * The records entry of `@niwa-labs/decision`: pure decision document contracts,
 * `defineDecision`, and result/input types. Safe to import from plugins,
 * compositions, and workflow scripts without pulling in host or HTTP adapters.
 */

export {
  BadSchema,
  EvidenceSchema,
  FAILURE_CODES,
  FailureSchema,
  GoodSchema,
  ImageRefSchema,
  OBSERVED_MASS_TOLERANCE,
  PROBABILITY_EPSILON,
  SPEC_FORMAT_VERSION,
  SPEC_SEMANTICS_VERSION,
  TimingSchema,
  defineDecision,
} from "./spec.ts";

export type {
  Answer,
  Answers,
  Bad,
  Branch,
  DecisionName,
  Evidence,
  Failure,
  Good,
  ImageRef,
  Input,
  Meta,
  Option,
  PairList,
  Provider,
  Question,
  Questions,
  Result,
  Spec,
  Timing,
} from "./spec.ts";
