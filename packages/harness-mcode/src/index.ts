/**
 * The MiniMax Code harness kinds: `mcode`, the published build, and `ncode`, the owner's fork of it.
 * They read the same files and speak the same Agent Client Protocol, so they live in one package.
 */

export * from "./mcode/index.ts";
export * from "./ncode/index.ts";
export { MCODE_LAUNCH } from "./mcode/control.ts";
export { minimaxCapabilities } from "./mcode/kind.ts";
export { FIXTURE_HARNESS, writeMcodeFixtures } from "./mcode/fixtures.ts";
export { logPathOf, nativeIdFromDirName } from "./mcode/paths.ts";
export { MCODE_METHODS, McodeAgentNotification, McodeAgentRequest } from "./mcode/protocol.ts";
export type { McodeMethod } from "./mcode/protocol.ts";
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
  NCODE_AUTH_METHOD_IDS,
  NCODE_BUSY_REASONS,
  NcodeApiKeyAuthMethod,
  NcodeAuthMethod,
  NcodeAuthMethodId,
  NcodeAuthRegion,
  NcodeBusyReason,
  NcodeInformationalMeta,
  NcodePromptMeta,
  NcodePromptResponse,
  NcodePromptUsage,
  NcodeSessionErrorData,
  NcodeSessionUpdate,
  NcodeTerminalAuthMethod,
  NcodeToolPolicy,
  NcodeTurnMeta,
  NcodeTurnModel,
  SESSION_HISTORY,
  SESSION_TOOLS,
  SessionHistoryResult,
  SessionToolsResult,
  TOOL_POLICY_META,
  TURN_META,
  classifyNcodeRpcError,
  delegationGetParams,
  delegationMessageParams,
  delegationStopParams,
  delegationTranscriptParams,
  isSteerNotTakenError,
  ncodeAuthMethodRegion,
  ncodeAuthMethods,
  ncodeMarks,
  ncodeSessionErrorDiagnostic,
  ncodeSessionErrorFailure,
  parseNcodePromptResponse,
  parseNcodeSessionError,
  refusesSessionMode,
  refusesToolPolicy,
} from "./ncode/protocol.ts";
export type { NcodeUpdateMarks, ParsedPromptResponse } from "./ncode/protocol.ts";
