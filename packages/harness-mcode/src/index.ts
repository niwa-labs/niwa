/**
 * The MiniMax Code harness kind (`mcode`): the published `@minimax-ai/code`.
 *
 * It serves the reading side and the control side (`mcode acp`). It has no insert side.
 */

export * from "./mcode/index.ts";
export { MCODE_ATTACHMENTS, MCODE_LAUNCH, mcodeModelOptionValue, servesSteer } from "./mcode/control.ts";
export { mcodeCapabilities } from "./mcode/kind.ts";
export { openReadonlySqlite } from "./mcode/durable.ts";
export { FIXTURE_HARNESS, writeMcodeFixtures } from "./mcode/fixtures.ts";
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
  McodeAgentNotification,
  McodeAgentRequest,
  McodeInformationalMeta,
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
