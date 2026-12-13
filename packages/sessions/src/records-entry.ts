/**
 * The records entry of the sessions module: what another plugin may import from it. The records,
 * the typed references of the actions, the names of the questions it asks and the pure helpers
 * that read a session's identity or life; no factory and nothing that runs. The actions import the
 * records, so this file sits above both and neither imports it.
 */

export {
  ActivityToolSchema,
  BelongingSource,
  DeliveryReceiptSchema,
  SESSION_SEND,
  SESSION_TYPES,
  SessionActivity,
  SessionAdvisor,
  SessionAskStarted,
  SessionBelongs,
  SessionBoxManifest,
  SessionCompacted,
  SessionDetached,
  SessionEnded,
  SessionMarked,
  SessionMcpStatus,
  SessionMessageChanged,
  SessionModel,
  SessionStarted,
  SessionStartReserved,
  SessionSubagent,
  SessionTransferred,
  SessionTurnEnded,
  SessionTurnResult,
  SessionTurnSettled,
  SessionTurnStarted,
  SessionUnknownVariant,
  TurnEnding,
  sameAddress,
} from "./records.ts";
export type { DeliveryReceipt, SessionSendInput, SessionSendOutput } from "./records.ts";
export {
  BelongingSchema,
  BoxProfileSummarySchema,
  OpenQuestionSchema,
  SessionEntrySchema,
  SessionMessageSchema,
  SessionMessageSendInputSchema,
  SessionMessageStatusInputSchema,
  SessionMessageStatusSchema,
  SessionMessageTargetInputSchema,
  SessionMessageTargetOutputSchema,
  SessionRefInput,
  UnreadableSchema,
  harnessGet,
  harnessList,
  harnessModels,
  sessionAsk,
  sessionAskAndWait,
  sessionBoxProfiles,
  sessionDelegationGet,
  sessionDelegationMessage,
  sessionDelegationStop,
  sessionDelegationTranscript,
  sessionTurn,
  sessionTurnWait,
  sessionTurnWaitMany,
  sessionTurnSend,
  SessionTurnHandle,
  TurnSettledResult,
  sessionBelong,
  sessionCompact,
  sessionGet,
  sessionEnd,
  sessionHandoff,
  sessionInterrupt,
  sessionList,
  sessionMessageSend,
  sessionMessageStatus,
  sessionMessageTarget,
  sessionOpenQuestions,
  sessionOverview,
  sessionRead,
  sessionResume,
  sessionRunning,
  sessionSearch,
  sessionSend,
  sessionStart,
} from "./actions.ts";
export { SUBMIT_ANSWER_ACTION } from "./ask.ts";
export { NiwaSessionIdSchema, SessionRefSchema, sessionOf, sessionRef } from "./identity.ts";
export type { NiwaSessionId, SessionRef } from "./identity.ts";
export { lifeOf } from "./life.ts";
export type { LifeState } from "./life.ts";
export {
  REVERSE_QUESTION,
  REVERSE_TYPES,
  ReverseIdSchema,
  SessionReverseAnswered,
  SessionReverseAsked,
  SessionReverseCancelled,
} from "./reverse.ts";
export type { ReverseId } from "./reverse.ts";
export {
  HARNESS_DISCOVER_ACTION,
  HarnessDiscoverOutputSchema,
  HarnessProposed,
  harnessDiscover,
  proposalIdOf,
} from "./discover.ts";
export type { HarnessDiscoverOutput } from "./discover.ts";
export {
  HARNESS_CONFIRM_QUESTION,
  HarnessConfirmAnswerSchema,
  HarnessConfirmed,
} from "./confirm.ts";
export type { HarnessConfirmAnswer } from "./confirm.ts";
export { harnessSupports } from "./support.ts";
export { RetryEffectSchema, TurnEffectsSchema, SESSION_RETRY, SessionRetryCancelled, SessionRetryScheduled, SessionRetryStopped, sessionRetryContinue } from "./retry.ts";
export {
  Compacted,
  InsertReportOutputSchema,
  NestedSpawned,
  OpenedByHand,
  PERMISSION_QUESTION,
  PermissionAsked,
  SessionEndedByHarness,
} from "./insert-plugin.ts";
export type { InsertReportOutput } from "./insert-plugin.ts";

export {
  sessionsTable,
  sessionTurnsTable,
  sessionMarksTable,
  sessionBelongingsTable,
  sessionMessageStateTable,
  sessionMessagesTable,
  SESSIONS_MIGRATIONS,
} from "./db.ts";
export type { SessionMessage, SessionMessageStatus } from "./contracts.ts";

export { EnvironmentSnapshot, SESSION_ENVIRONMENT_CONTEXT, SessionEnvironmentInput, SessionEnvironmentPrepared, SessionEnvironmentReady } from "./environment.ts";
export type { EnvironmentContextOptions, EnvironmentContextProvider, EnvironmentSection } from "./environment.ts";

export {
  SessionBeforeResume,
  SessionBeforeStart,
  SessionEventObserved,
  SessionEventObservedPayloadSchema,
  SessionLaunchObserved,
  SignalCallerSchema,
} from "./signals.ts";
export type { SessionEventObservedPayload, SignalCaller } from "./signals.ts";
export { SessionHandle, attachSession, openSession } from "./handle.ts";
export type { OpenedSessionHandle, SessionCaller, SessionHandleInfo, SessionTurnOptions } from "./handle.ts";
export type { PoolEntrySnapshot, SessionPoolOptions, SessionProcessPoolView } from "./pool.ts";
export { DEFAULT_STREAM_HIGH_WATER_MARK } from "./events.ts";
export type { LiveSessionEvent, SessionEventFilter, SessionEventListener, SessionEventStream, SessionEventStreamOptions } from "./events.ts";
