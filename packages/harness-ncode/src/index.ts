/**
 * The `ncode` harness kind: the owner's fork of MiniMax Code.
 *
 * It serves the reading side (per-session durable SQLite stores, legacy shared durable history,
 * journals and ledgers) and the control side (`ncode acp`). It has no insert side.
 */

export { ncode, ncodeCapabilities, ncodeKind, ncodeSides } from "./kind.ts";
export type { NcodeInstanceOptions, NcodeOptions } from "./kind.ts";
export { NCODE_OPTIONS, NcodeSessionOptions, mergeNcodeOptions, ncodeBlockOf, ncodeOptionFlags } from "./options.ts";
export { ncodeSkills } from "./skills.ts";

export { NcodeReading } from "./reading.ts";
export type { NcodeReadingOptions } from "./reading.ts";

export { NCODE_ATTACHMENTS, NCODE_LAUNCH, ncodeControl, ncodeModelOptionValue, servesSteer } from "./control.ts";
export type {
  NcodeControlOptions,
  NcodeSessionControl,
  PermissionDecision,
  PermissionPolicy,
  PermissionRequest,
} from "./control.ts";

export {
  DEFAULT_PROFILE,
  homeNameOfProfile,
  homeOfProfile,
  logPathOf,
  nativeIdFromDirName,
  openReadonlySqlite,
} from "@niwa-labs/harness-mcode/shared";
export { FIXTURE_HARNESS, writeNcodeFixtures } from "./fixtures.ts";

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
  MCODE_PROVIDER_API_KEY_ENV,
  MODEL_CONTEXT_META,
  MODEL_META,
  NCODE_ACP_PROTOCOL,
  NCODE_AUTH_METHOD_IDS,
  NCODE_BUSY_REASONS,
  NCODE_METHODS,
  NONE_THINKING_VARIANT,
  NcodeAgentNotification,
  NcodeAgentRequest,
  NcodeApiKeyAuthMethod,
  NcodeAuthMethod,
  NcodeAuthMethodId,
  NcodeAuthRegion,
  NcodeAvailableModel,
  NcodeBusyReason,
  NcodeInformationalMeta,
  NcodeModelMeta,
  NcodeModelThinking,
  NcodePermissionMark,
  NcodePermissionMode,
  NcodePromptMeta,
  NcodePromptResponse,
  NcodePromptUsage,
  NcodeSessionErrorData,
  NcodeSessionMeta,
  NcodeSessionModels,
  NcodeSessionTool,
  NcodeSessionUpdate,
  NcodeSetModelResponse,
  NcodeTerminalAuthMethod,
  NcodeToolMeta,
  NcodeToolPolicy,
  NcodeTurnMeta,
  NcodeTurnModel,
  PERMISSION_MODE_META,
  SESSION_HISTORY,
  SESSION_SET_MODEL,
  SESSION_TOOLS,
  SessionHistoryResult,
  SessionToolsResult,
  SetSessionModelParams,
  THINKING_EFFORT_CONFIG_ALIASES,
  THINKING_EFFORT_CONFIG_ID,
  TOOL_POLICY_META,
  TURN_ID_META,
  TURN_META,
  TURN_RESULT,
  TURN_STATUS,
  classifyNcodeRpcError,
  delegationGetParams,
  delegationMessageParams,
  delegationStopParams,
  delegationTranscriptParams,
  formatCanonicalModelId,
  isSteerNotTakenError,
  isThinkingEffortConfigId,
  isThinkingEffortSuppressed,
  ncodeAuthMethodRegion,
  ncodeAuthMethods,
  ncodeMarks,
  ncodeSessionErrorDiagnostic,
  ncodeSessionErrorFailure,
  ncodeTurnUsage,
  normalizeModelVariant,
  parseModelSelector,
  parseNcodePromptResponse,
  parseNcodeSessionError,
  parseSessionModelCatalog,
  parseSessionModels,
  refusesSessionMode,
  refusesToolPolicy,
  resolveModelSelection,
  shouldPreserveBufferedEffort,
} from "./protocol.ts";
export type {
  AdvertisedModelOption,
  ModelSelectionResolution,
  NcodeMethod,
  NcodeUpdateMarks,
  ParsedModelSelector,
  ParsedPromptResponse,
  ThinkingEffortConfigId,
} from "./protocol.ts";
