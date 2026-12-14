/**
 * Deterministic in-memory decision engine for unit tests, fixtures, and
 * offline replay verification. Runs through the exact same execution plane
 * (state validation, size limits, concurrency pool, shared deadline, circuit
 * breaker, distribution math, and Zod output verification) as network engines.
 */

import type { Engine, EngineConfig } from "./engine.ts";
import { validateEngineConfig, validatePositiveInt } from "./http.ts";
import type { Meta } from "./records.ts";

export interface ScriptedEngineOptions {
  readonly capabilities?: Engine["capabilities"];
  readonly dispatch?: Meta["dispatch"];
}

const DEFAULT_CAPABILITIES: Engine["capabilities"] = Object.freeze({
  types: Object.freeze(["noul", "choice", "score"] as const),
  images: true,
  maxOptions: 20,
  maxQuestions: 64,
});

/**
 * Creates a deterministic in-memory decision engine whose `run` callback
 * produces `Observations` for each `Batch`.
 */
export function scriptedDecisionEngine(
  config: EngineConfig,
  run: Engine["evaluate"],
  options?: ScriptedEngineOptions,
): Engine {
  validateEngineConfig(config);
  if (typeof run !== "function") {
    throw new TypeError("scriptedDecisionEngine requires an evaluate function");
  }

  const frozenConfig = Object.freeze({
    id: config.id,
    model: config.model,
    revision: config.revision,
    maxInFlight: config.maxInFlight,
    timeoutMs: config.timeoutMs,
    maxStateBytes: config.maxStateBytes,
    contextTokens: config.contextTokens,
  });

  let capabilities = DEFAULT_CAPABILITIES;
  if (options?.capabilities !== undefined) {
    const c = options.capabilities;
    validatePositiveInt(c.maxOptions, "capabilities.maxOptions");
    validatePositiveInt(c.maxQuestions, "capabilities.maxQuestions");
    capabilities = Object.freeze({
      types: Object.freeze([...c.types]),
      images: c.images,
      maxOptions: c.maxOptions,
      maxQuestions: c.maxQuestions,
    });
  }

  const dispatch: Meta["dispatch"] = options?.dispatch ?? "batch";

  return {
    config: frozenConfig,
    provider: "scripted",
    dispatch,
    capabilities,
    evaluate: run,
  };
}
