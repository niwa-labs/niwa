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
  SessionAdmissionChanged,
  SessionAdvisor,
  SessionAskStarted,
  SessionBelongs,
  SessionBoxManifest,
  SessionCompacted,
  SessionDetached,
  SessionDispatchDue,
  SessionEnded,
  SessionInputSending,
  SessionMarked,
  SessionMcpStatus,
  SessionMessageChanged,
  SessionModel,
  SessionOperationCancelled,
  SessionOperationQueued,
  SessionOperationReady,
  SessionOperationUncertain,
  SessionPoolChanged,
  SessionPoolControlled,
  SessionProviderObserved,
  SessionRetryChanged,
  SessionStarted,
  SessionStartReserved,
  SessionMcpTurnProtected,
  SessionSubagent,
  SessionToolDelta,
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
export { hydrateSettledResult, hydrateTurnResult } from "./hydrate.ts";
export {
  BelongingSchema,
  BoxProfileSummarySchema,
  OpenQuestionSchema,
  OperationInspectResultSchema,
  OperationMilestoneSchema,
  OperationResolveDecisionSchema,
  OperationRowSchema,
  OperationStateSchema,
  OriginKindSchema,
  POOL_LIST_DEFAULT,
  POOL_LIST_MAX,
  POOL_OPERATIONS_DEFAULT,
  POOL_OPERATIONS_MAX,
  POOL_REFRESH_RECORD_TYPES,
  PoolGateSchema,
  PoolLaneItemSchema,
  PoolListItemSchema,
  PoolObservationSchema,
  PoolOperationsTabSchema,
  PoolProbeOutcomeSchema,
  PoolProtectionItemSchema,
  PoolSummarySchema,
  RetryClassSchema,
  RetryStateSchema,
  SessionEntrySchema,
  SessionMessageSchema,
  SessionMessageSendInputSchema,
  SessionMessageStatusInputSchema,
  SessionMessageStatusSchema,
  SessionMessageTargetInputSchema,
  SessionMessageTargetOutputSchema,
  SessionRefInput,
  ToolDeltaCoverageSchema,
  ToolDeltaEntrySchema,
  ToolDeltaRoundSchema,
  TurnFailureDeliverySchema,
  TurnFailureLimitSchema,
  UnreadableSchema,
  harnessGet,
  harnessList,
  harnessModels,
  harnessModelsRefresh,
  sessionAsk,
  sessionAskAndWait,
  sessionBoxProfiles,
  sessionDelegationGet,
  sessionDelegationMessage,
  sessionDelegationStop,
  sessionDelegationTranscript,
  sessionOperationCancel,
  sessionOperationGet,
  sessionOperationInspect,
  sessionOperationPrepare,
  sessionOperationResolve,
  sessionOperationStop,
  sessionPoolList,
  sessionPoolOperations,
  sessionPoolProbe,
  sessionPoolRelease,
  sessionPoolResolve,
  sessionPoolSummary,
  sessionTurn,
  sessionTurnSubmit,
  sessionTurnWait,
  sessionTurnWaitMany,
  sessionTurnSend,
  SessionTurnHandle,
  TurnSettledResult,
  TurnWaitRequestSchema,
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
  sessionSleep,
  sessionReopen,
  sessionRunning,
  sessionSearch,
  sessionSend,
  sessionStart,
} from "./actions.ts";
export type { TurnWaitRequest } from "./actions.ts";
export { isMissingSessionMessage, SESSION_NOT_FOUND_CODE, SUBMIT_ANSWER_ACTION, ZERO_TURN_MISSING_SESSION } from "./ask.ts";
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
export {
  RetryEffectSchema,
  TurnEffectsSchema,
  SESSION_RETRY,
  SessionRetryCancelled,
  SessionRetryScheduled,
  SessionRetryStopped,
  sessionRetryAdopt,
  sessionRetryContinue,
} from "./retry.ts";
export type {
  SessionRetryContext,
  SessionRetryDecision,
  SessionRetryProvider,
} from "./retry.ts";
export type {
  BindingRoute,
  Limit,
  PoolConfig,
  PoolResilienceConfig,
  PoolRoute,
  QuotaDiagnostic,
  QuotaScopeKind,
  QuotaScopeSpec,
  Quotas,
  Route,
  RouteSnapshot,
  SessionLimits,
} from "./quota.ts";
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
export type {
  ObservationConfidence,
  OperationInspectResult,
  OperationMilestone,
  OperationResolveDecision,
  OperationRow,
  OperationState,
  OriginKind,
  PoolGate,
  PoolLaneItem,
  PoolListItem,
  PoolObservation,
  PoolOperationsTab,
  PoolProbeOutcome,
  PoolProtectionItem,
  PoolSummary,
  ProviderObservationKind,
  RetryClass,
  RetryState,
  SessionMessage,
  SessionMessageStatus,
  ToolDeltaCoverage,
  ToolDeltaEntry,
  ToolDeltaRound,
  TurnFailureDelivery,
  TurnFailureLimit,
} from "./contracts.ts";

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
