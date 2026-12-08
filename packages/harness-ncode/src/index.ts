/**
 * The `ncode` harness kind: the owner's fork of MiniMax Code.
 *
 * It serves the reading side (per-session durable SQLite stores, legacy shared durable history,
 * journals and ledgers) and the control side (`ncode acp`). It has no insert side.
 */

export { ncode, ncodeCapabilities, ncodeKind, ncodeSides } from "./kind.ts";
export type { NcodeInstanceOptions, NcodeOptions } from "./kind.ts";
export { NCODE_OPTIONS, NcodeSessionOptions, ncodeBlockOf } from "./options.ts";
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
  NCODE_ACP_PROTOCOL,
  NCODE_AUTH_METHOD_IDS,
  NCODE_BUSY_REASONS,
  NCODE_METHODS,
  NcodeAgentNotification,
  NcodeAgentRequest,
  NcodeApiKeyAuthMethod,
  NcodeAuthMethod,
  NcodeAuthMethodId,
  NcodeAuthRegion,
  NcodeBusyReason,
  NcodeInformationalMeta,
  NcodePermissionMark,
  NcodePermissionMode,
  NcodePromptMeta,
  NcodePromptResponse,
  NcodePromptUsage,
  NcodeSessionErrorData,
  NcodeSessionMeta,
  NcodeSessionTool,
  NcodeSessionUpdate,
  NcodeTerminalAuthMethod,
  NcodeToolMeta,
  NcodeToolPolicy,
  NcodeTurnMeta,
  NcodeTurnModel,
  PERMISSION_MODE_META,
  SESSION_HISTORY,
  SESSION_TOOLS,
  SessionHistoryResult,
  SessionToolsResult,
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
  isSteerNotTakenError,
  ncodeAuthMethodRegion,
  ncodeAuthMethods,
  ncodeMarks,
  ncodeSessionErrorDiagnostic,
  ncodeSessionErrorFailure,
  ncodeTurnUsage,
  parseNcodePromptResponse,
  parseNcodeSessionError,
  refusesSessionMode,
  refusesToolPolicy,
} from "./protocol.ts";
export type { NcodeMethod, NcodeUpdateMarks, ParsedPromptResponse } from "./protocol.ts";
