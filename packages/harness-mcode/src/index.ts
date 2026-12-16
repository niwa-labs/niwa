/**
 * The MiniMax Code harness kind (`mcode`): the published `@minimax-ai/code`.
 *
 * It serves the reading side and the control side (`mcode acp`). It has no insert side.
 */

export * from "./mcode/index.ts";
export { MCODE_ATTACHMENTS, MCODE_LAUNCH, mcodeModelOptionValue, servesSteer } from "./mcode/control.ts";
export { MCODE_API_HOSTS, mcodeCapabilities } from "./mcode/kind.ts";
export { openReadonlySqlite } from "./mcode/durable.ts";
export { FIXTURE_HARNESS, writeMcodeFixtures } from "./mcode/fixtures.ts";
export {
  MCODE_BUILTIN_MODELS,
  mapAdvertisedMinimaxModels,
  readMinimaxConfigModels,
} from "./mcode/models.ts";
export { logPathOf, nativeIdFromDirName } from "./mcode/paths.ts";
export {
  DELEGATION_GET,
  DELEGATION_MESSAGE,
  DELEGATION_STOP,
  DELEGATION_TRANSCRIPT,
  DelegationGetParams,
  DelegationGetResult,
  DelegationMessageParams,
  DelegationMessageResult,
  DelegationSnapshot,
  DelegationStopParams,
  DelegationStopReceipt,
  DelegationStopResult,
  DelegationTranscriptParams,
  DelegationTranscriptResult,
  MCODE_ACP_PROTOCOL,
  MCODE_METHODS,
  MODEL_CONTEXT_META,
  MODEL_META,
  McodeAgentNotification,
  McodeAgentRequest,
  McodeAvailableModel,
  McodeInformationalMeta,
  McodeModelMeta,
  McodeModelThinking,
  McodePermissionMode,
  McodePromptMeta,
  McodePromptUsage,
  McodeSessionModels,
  McodeSetModelResponse,
  McodeTurnMeta,
  McodeTurnModel,
  NONE_THINKING_VARIANT,
  SESSION_SET_MODEL,
  SetSessionModelParams,
  THINKING_EFFORT_CONFIG_ALIASES,
  THINKING_EFFORT_CONFIG_ID,
  TURN_META,
  delegationGetParams,
  delegationMessageParams,
  delegationStopParams,
  delegationTranscriptParams,
  formatCanonicalModelId,
  informationalMetaOf,
  isInformationalChunk,
  isThinkingEffortConfigId,
  isThinkingEffortSuppressed,
  mcodeTurnUsage,
  normalizeModelVariant,
  parseMcodePromptResponse,
  parseModelSelector,
  parseSessionModelCatalog,
  parseSessionModels,
  resolveModelSelection,
  shouldPreserveBufferedEffort,
} from "./mcode/protocol.ts";
export type {
  AdvertisedModelOption,
  McodeMethod,
  ModelSelectionResolution,
  ParsedMcodePromptResponse,
  ParsedModelSelector,
  ThinkingEffortConfigId,
} from "./mcode/protocol.ts";
