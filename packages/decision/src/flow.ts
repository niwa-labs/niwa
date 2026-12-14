/**
 * Workflow script entry of `@niwa-labs/decision`: typed `decide()` helper that
 * calls the registered decision action by name under a stable step key and
 * validates the returned JSON against the spec's output schema.
 */

import type { ScriptClient } from "@niwa-labs/script";

import type { DecisionName, ImageRef, Questions, Result, Spec } from "./records.ts";

export { defineDecision } from "./records.ts";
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
} from "./records.ts";

/**
 * Evaluates a registered decision spec from a workflow script using `client.call`
 * under a stable step `key`, validating both input and parsed output against `spec`.
 */
export async function decide<N extends DecisionName, S, Q extends Questions>(
  client: Pick<ScriptClient, "call">,
  spec: Spec<N, S, Q>,
  state: NoInfer<S>,
  opts: { readonly key: string; readonly images?: readonly ImageRef[] },
): Promise<Result<Q>> {
  const raw: unknown = await client.call(
    spec.name,
    spec.input(state, opts.images),
    { key: opts.key },
  );
  return spec.ref.output.parse(raw);
}
