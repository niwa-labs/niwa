/**
 * Host entry of `@niwa-labs/decision`: typed decision plugin factory,
 * opaque `bind()`, `llama-server`, `systemone`, and `scripted` decision
 * engines, and the reusable `runDecisionProbeBatch` diagnostic probe.
 */

export * from "./records.ts";

export { bind, decision } from "./engine.ts";
export type {
  Batch,
  Binding,
  DecisionPluginOptions,
  Endpoint,
  Engine,
  EngineConfig,
  ImageResolver,
  Observation,
  Observations,
  SystemOneCodec,
} from "./engine.ts";

export {
  LLAMA_MAX_OPTIONS,
  LLAMA_MAX_QUESTIONS,
  LLAMA_MAX_RESPONSE_BYTES,
  LLAMA_SYSTEM_PROMPT,
  decodeLlamaSingleToken,
  llamaServerDecisionEngine,
  renderQevLabelsV2,
} from "./llama-server.ts";
export type { DecodeLlamaResult, LlamaServerEngineOptions, RenderedQevPrompt } from "./llama-server.ts";

export { SYSTEMONE_MAX_RESPONSE_BYTES, systemOneDecisionEngine } from "./systemone.ts";
export type { SystemOneEngineOptions } from "./systemone.ts";

export { scriptedDecisionEngine } from "./scripted.ts";
export type { ScriptedEngineOptions } from "./scripted.ts";

export { SYNTHETIC_1X1_PNG_BASE64, runDecisionProbeBatch } from "./probe.ts";
export type {
  ProbeBatchOptions,
  ProbeBatchReport,
  ProbeInventory,
  ProbeScenarioResult,
  ProbeScenarioStatus,
} from "./probe.ts";
