/**
 * Shared MiniMax Code / Ncode implementation entry used by `@niwa-labs/harness-ncode`.
 */

export * from "./mcode/durable.ts";
export { createMcodeFixtureWriter } from "./mcode/fixtures.ts";
export * from "./mcode/paths.ts";
export { McodeReading } from "./mcode/reading.ts";
export type { McodeReadingOptions } from "./mcode/reading.ts";
export {
  Acp,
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
  EXTENSIONS_META,
  MCODE_METHODS,
  McodeAgentNotification,
  McodeAgentRequest,
  McodeExtensions,
  McodeInformationalMeta,
  McodeInitializeMeta,
  McodePermissionMode,
  McodePromptMeta,
  McodePromptUsage,
  McodeTurnMeta,
  McodeTurnModel,
  TURN_META,
  delegationGetParams,
  delegationMessageParams,
  delegationStopParams,
  delegationTranscriptParams,
  informationalMetaOf,
  isInformationalChunk,
  mcodeTurnUsage,
  parseMcodePromptResponse,
} from "./mcode/protocol.ts";
export type { McodeMethod, ParsedMcodePromptResponse } from "./mcode/protocol.ts";
export {
  AgentRefusal,
  MCODE_ATTACHMENTS,
  MCODE_LAUNCH,
  MinimaxAcpSession,
  RequestFailed,
  STOP_TURN,
  createMinimaxAcpControl,
  mcodeModelOptionValue,
  minimaxReplyIdentity,
  servesExtensionMethod,
  servesSteer,
} from "./mcode/control.ts";
export type {
  McodeControlOptions,
  McodeSessionControl,
  MinimaxAcpDialect,
  MinimaxControlInternals,
  MinimaxDialectHelpers,
  MinimaxLaunchSpec,
  MinimaxUpdateMarks,
  PermissionDecision,
  PermissionPolicy,
  PermissionRequest,
  TurnResult,
} from "./mcode/control.ts";
