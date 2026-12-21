/**
 * The sessions module: a session as niwa sees it, whatever the harness.
 *
 * The plugin registers:
 *
 * - `session.list` — the sessions there are, from the catalog and from the reading sides;
 * - `session.belong` — says whom a session serves, with the source of the choice;
 * - `session.read` — the transcript of one session, read through the harness's reading side and
 *   never journaled;
 * - `session.search` — a text search through the transcript of one session, through the same
 *   reading side, with the index and a snippet of each record that matched;
 * - `session.running` — what is running now, and what cannot be known;
 * - `session.start` — starts a session, and returns as soon as the harness has named it; the
 *   prompt is the session's first turn, and the start says what became of it without waiting
 *   for its end;
 * - `session.resume` — resumes a session;
 * - `session.send` — sends into a session and says what happened to the message;
 * - `session.interrupt` — interrupts a running turn, only where the harness declares it;
 * - `session.ask` — asks a session and returns a value that passed a schema;
 * - `session.open-questions` — the open questions of the session a niwa MCP server serves, found
 *   by the mark the server was given, each with the schema its answer must pass.
 *
 * The signs of life the control side reports are written as `session.*` records.
 */

import type { PluginApi, DrizzleDb } from "@niwa-labs/plugin";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";

import { z } from "zod";

import {
  AccessClosed,
  AmbiguousId,
  CallError,
  runIdOfPrincipal,
  AccessGranted,
  Address,
  DeniedError,
  IdIndex,
  JsonSchemaValue,
  MCP_TURN_FENCE_ENV,
  recordTypeName,
  TOKEN_ENV,
  UnknownId,
  ValidationError,
  accessMine,
  actionName,
  callerOf,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  principalOf,
  action,
  assertNever,
  closedPlacesOf,
  effectPossibleAfter,
  grant,
  isOwnerGrant,
  owner,
  narrow,
  rule,
  specOf,
  stableJson,
  seq,
  specsOf,
  toolNameOf,
} from "@niwa-labs/core";
import { ARTIFACT_MAX_BYTES, ArtifactTooLarge, CORE_TYPES } from "@niwa-labs/core";
import { HISTORY_ACCELERATOR, MCP_TURN_SESSIONS, SIGNAL_HANDLER, plugin, bindingOf } from "@niwa-labs/plugin";
import { GLANCE_SLICE, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/surface/contract";
import { bindSignalOffers, createSignalBus } from "@niwa-labs/signal";
import type { ActionContext, ActionDb, ArtifactRef, Caller, FaultCode, Grant, JournalReader, JsonValue, Principal, StoredRecord, Timestamp, Token } from "@niwa-labs/core";
import type { HistoryAcceleratorOffer, Plugin, CallerBinding } from "@niwa-labs/plugin";
import {
  AskAnswerValidationError,
  DEFAULT_CONTEXT_MODE,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  DEFAULT_PROCESS_MODEL,
  DeliveryReceiptSchema,
  HarnessInstanceRegistry,
  InputNotSent,
  InputPossiblySent,
  NoOptions,
  Unavailable,
  Unsupported,
  failureStderr,
  blocksOf,
  mcpBoxProfiles,
  modeOf,
  outcomeOf,
  rawJson,
  requireAbility,
  requireAttachments,
  requireLaunch,
  requireOwnBlocks,
  requireTools,
  resolvePosture,
  sessionId,
  supports,
} from "@niwa-labs/harness";
import { acquireHistoryIndex, groupReadableBindings, readTranscript, searchSession, searchSessions } from "@niwa-labs/history";
import type { HistoryIndex } from "@niwa-labs/history";
import type {
  ContextMode,
  DeliveryReceipt,
  GoalControl,
  GoalPrompt,
  Harness,
  HarnessBinding,
  HarnessModel,
  InputOutcome,
  KindOptions,
  McpServerSpec,
  ModelName,
  OptionBlocks,
  PermissionMark,
  Posture,
  ProcessModel,
  Prompt,
  PromptAttachment,
  SendOptions,
  SessionControl,
  SessionEvent,
  SessionFilter,
  SessionId,
  SessionInfo,
  SessionMode,
  SessionReading,
  SessionState,
  ToolAllowance,
  TurnFailure,
  VisibleActions,
} from "@niwa-labs/harness";
import { BoxRefused, HARNESS_BOX, HARNESS_BOX_RULE, PLAIN_CHILD_RULE, UNBOXED, admit, boxManifest, confinementOf, denialHints, onBoxManifest, realPlace, requireSandbox, sandbox as sandboxHost, sandboxOf } from "@niwa-labs/sandbox";
import type { BoxAccess, BoxProfile, BoxAccessInput, BoxPlan, BoxRequest, BoxView, Confinement, DenialHint, SandboxHost, SessionBoxDefault, SessionBoxDefaultInput, SessionBoxInput } from "@niwa-labs/sandbox";
import { heldRule, inheritedLaunch, isLaunchRule, toolsOfGrant, toolsOfSession } from "./box.ts";
import { plainWorkflow } from "./plain-child.ts";
import { SessionRefusal } from "./refusal.ts";
import { REVERSE_TYPES, installReverse } from "./reverse.ts";
import { AskTurnEndedError, PendingTurnAsks, askNonNative, submitAnswerAction, isMissingSessionMessage, SESSION_NOT_FOUND_CODE, SUBMIT_ANSWER_ACTION, ZERO_TURN_MISSING_SESSION } from "./ask.ts";
import { hasTurn, launchContext, SessionEnvironmentInput, SessionEnvironmentPrepared, SessionEnvironmentReady, withTurnContext } from "./environment.ts";
import type { EnvironmentContextOptions, PreparedContext } from "./environment.ts";
import { SessionCatalog } from "./catalog.ts";
import type { SessionEntry } from "./catalog.ts";
import {
  SESSIONS_MIGRATIONS,
  sessionsTable,
  sessionTurnsTable,
  sessionMarksTable,
  sessionBelongingsTable,
  sessionMessageStateTable,
  sessionMessagesTable,
  dbBelongingsFor,
  dbBumpMessageRev,
  dbCountRunning,
  dbSessionOverview,
  dbDeactivateMarks,
  dbGetMessageById,
  dbGetMessageByKey,
  dbGetMessageRev,
  dbGetGoal,
  dbGetSession,
  dbGetSessionById,
  dbHasBelonging,
  dbHasTurn,
  dbInsertMessage,
  dbInsertSession,
  dbIsSessionRunning,
  dbListSessionIds,
  dbListSessions,
  dbMarksOfSession,
  dbRecordActivity,
  dbRecordBelonging,
  dbRecordDetached,
  dbRecordEnded,
  dbRecordGoal,
  dbRecordMark,
  dbRecordMcpStatus,
  dbRecordTransferred,
  dbRecordTurnEnded,
  dbRecordTurnStarted,
  dbSessionOfMark,
  dbTouchLife,
  dbUpdateContext,
  dbUpdateMessageStatus,
  dbUpdateModel,
  sessionOperationTable,
  sessionPayloadRefTable,
  sessionRetryPlanTable,
} from "./db.ts";
import type { SessionMessageRow, StoredSessionRecord } from "./db.ts";
import { and, eq, inArray } from "drizzle-orm";
import { SESSION_RETRY, SessionRetryCancelled, SessionRetryScheduled, SessionRetryStopped, TurnEffectsSchema, sessionRetryAdopt } from "./retry.ts";
import type { SessionRetryProvider } from "./retry.ts";
import { QuotaPolicy } from "./quota.ts";
import type { Quotas, RouteSnapshot } from "./quota.ts";
import { SessionRefSchema, sessionOf, sessionRef } from "./identity.ts";
import type { NiwaSessionId, SessionRef } from "./identity.ts";
import { Admission, BORROWED_SLOT, failFastError } from "./caps.ts";
import type { Slot } from "./caps.ts";
import { OperationsLedger, UNRESOLVED_STATES } from "./operations.ts";
import type { ReservedLease, StoredOperationPolicy } from "./operations.ts";
import { PoolViews } from "./pool-views.ts";
import { createSessionsSurface } from "./surface.ts";
import { normalizeDispatchError } from "./resilience.ts";
import type { ExtendedTurnFailure } from "./resilience.ts";
import { ToolFactsCollector } from "./tool-facts.ts";
import { classifySessionBackground, originKindOfCaller } from "./classification.ts";
import type { OriginKind } from "./contracts.ts";
import { NiwaSessionIdSchema, TurnWaitResult } from "./contracts.ts";
import {
  hydrateSettledResult,
  hydrateTurnResult,
  keptAnswerFields,
  keptDiagnosticFields,
  keptSettledResult,
  settledValueBytes,
  storedDiagnostic,
  tooLargeNote,
} from "./hydrate.ts";
import { ModelCatalog } from "./model-catalog.ts";
import { defineProfiles, type SessionProfiles } from "./actions.ts";
export { defineProfiles, type SessionProfile, type SessionProfiles } from "./actions.ts";
export { ModelCatalog } from "./model-catalog.ts";
import { SessionProcessPool } from "./pool.ts";
import type { SessionPoolOptions, SessionProcessPoolView } from "./pool.ts";
import { SessionHandle, attachSession, openSession } from "./handle.ts";
import type { OpenedSessionHandle, SessionCaller, SessionHandleInfo, SessionTurnOptions } from "./handle.ts";
import { PromptInputSchema, promptFrom } from "./prompt.ts";
import {
  SESSION_TYPES,
  BelongingSource,
  ActivityToolSchema,
  SessionActivity,
  SessionAdvisor,
  SessionAskStarted,
  SessionBelongs,
  SessionBoxManifest,
  SessionCompacted,
  SessionDetached,
  SessionForked,
  SessionGoal,
  SessionInputSending,
  SessionInputSettled,
  SessionStartNamed,
  SessionStartReserved,
  SessionStartUnsent,
  SessionStartFailed,
  SessionEnded,
  SessionMarked,
  SessionMcpStatus,
  SessionMcpTurnProtected,
  SessionMessageChanged,
  SessionModel,
  SessionOperationCancelled,
  SessionOperationReady,
  SessionOperationUncertain,
  SessionRetryChanged,
  SessionStarted,
  SessionSubagent,
  SessionToolDelta,
  SessionTransferred,
  SessionTurnEnded,
  SessionTurnResult,
  SessionTurnSettled,
  SessionTurnStarted,
  SessionUnknownVariant,
  sameAddress,
} from "./records.ts";
import type { TurnEnding } from "./records.ts";
import {
  BoxProfileSummarySchema,
  SessionEntrySchema,
  SessionMessageSchema,
  SessionMessageSendInputSchema,
  SessionMessageStatusInputSchema,
  SessionMessageStatusSchema,
  SessionMessageTargetInputSchema,
  SessionMessageTargetOutputSchema,
  SessionRefInput,
  SessionTurnHandle,
  sessionAsk,
  sessionAskAndWait,
  sessionBoxProfiles,
  sessionDelegationGet,
  sessionDelegationMessage,
  sessionDelegationStop,
  sessionDelegationTranscript,
  sessionTurn,
  sessionTurnSend,
  sessionTurnSubmit,
  sessionTurnWait,
  sessionTurnWaitMany,
  sessionPoolList,
  sessionPoolResolve,
  sessionPoolSummary,
  sessionPoolOperations,
  sessionPoolProbe,
  sessionPoolRelease,
  sessionOperationGet,
  sessionOperationCancel,
  sessionOperationResolve,
  sessionOperationPrepare,
  sessionOperationInspect,
  sessionOperationStop,
  POOL_LIST_DEFAULT,
  POOL_LIST_MAX,
  POOL_OPERATIONS_DEFAULT,
  POOL_OPERATIONS_MAX,
  POOL_REFRESH_RECORD_TYPES,
  OperationInspectResultSchema,
  OperationMilestoneSchema,
  OperationResolveDecisionSchema,
  OperationRowSchema,
  OperationStateSchema,
  OriginKindSchema,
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
  ToolDeltaCoverageSchema,
  ToolDeltaEntrySchema,
  ToolDeltaRoundSchema,
  sessionBelong,
  sessionCompact,
  sessionFork,
  sessionGet,
  sessionGoalClear,
  sessionGoalCreate,
  sessionGoalGet,
  sessionGoalPatch,
  sessionEnd,
  sessionHandoff,
  sessionInterrupt,
  sessionList,
  sessionMessageSend,
  sessionMessageStatus,
  sessionMessageTarget,
  SESSION_LIST_DEFAULT,
  SESSION_START_FIELDS,
  sessionOpenQuestions,
  sessionOverview,
  sessionRead,
  sessionResume,
  sessionSleep,
  sessionReopen,
  harnessGet,
  harnessList,
  harnessModels,
  harnessModelsRefresh,
  sessionRunning,
  sessionSearch,
  sessionSend,
  sessionStart,
} from "./actions.ts";
import { VisibleActionsInputSchema, visibleActionsOf } from "./visible.ts";
import type { VisibleActionsInput } from "./visible.ts";
import type { Goal, GoalCreateInput, GoalPatchInput, GoalRequest, SessionMessage } from "./contracts.ts";
import { GoalSchema } from "./contracts.ts";
import {
  exactCallRule,
  foldGoal,
  goalHoldsProcess,
  goalStatusHolds,
  holdsExactCall,
  isGoalOperator,
  nextGoalProjection,
} from "./goal.ts";
import type { GoalProjection, GoalSnapshot } from "./goal.ts";
import { TurnSettledResult } from "./actions.ts";
import { Compacted } from "./insert-plugin.ts";
import { SessionEventBus } from "./events.ts";
import type { LiveSessionEvent } from "./events.ts";
import { SessionBeforeResume, SessionBeforeStart, SessionEventObserved, SessionLaunchObserved, signalCallerOf } from "./signals.ts";
import type { SessionLaunchObservedPayload } from "./signals.ts";

/** Record types mirrored into Drizzle tables when emitted externally (e.g. direct `host.emit` in tests). */
const MIRRORED_SESSION_TYPES = new Set<string>([
  SessionStarted.name,
  SessionMarked.name,
  SessionModel.name,
  SessionTurnStarted.name,
  SessionTurnEnded.name,
  SessionActivity.name,
  SessionAdvisor.name,
  SessionUnknownVariant.name,
  SessionMcpStatus.name,
  SessionDetached.name,
  SessionEnded.name,
  SessionTransferred.name,
  SessionBelongs.name,
]);

/** The plugin name. */
const PLUGIN_NAME = "sessions";

/** How many sessions `session.running` lists in total when it is not told. */
const DEFAULT_RUNNING_LIMIT = 20;
const DEFAULT_HARNESS_LIST_LIMIT = 10;
const DEFAULT_HARNESS_MODELS_LIMIT = 10;
const DEFAULT_BOX_PROFILES_LIMIT = 10;
const DEFAULT_OVERVIEW_MODELS_LIMIT = 10;
const DEFAULT_OVERVIEW_RUNNING_LIMIT = 10;
const DEFAULT_DELEGATION_LIMIT = 20;
const DEFAULT_OPEN_QUESTIONS_LIMIT = 20;
const MAX_STOP_RECEIPTS = 64;

const SessionListCursorKeySchema = z.object({
  recency: z.number(),
  ref: z.string().min(1),
});

const OffsetCursorKeySchema = z.object({
  offset: z.number().int().nonnegative(),
});

const NameCursorKeySchema = z.object({
  name: z.string().min(1),
});

const StopReceiptCursorKeySchema = z.object({
  id: z.string().min(1),
  offset: z.number().int().nonnegative(),
});

const recency = (entry: SessionEntry): number => entry.lastActivityAt ?? entry.startedAt ?? 0;

function sortModels(models: readonly HarnessModel[]): HarnessModel[] {
  return [...models].sort((a, b) => {
    const byDefault = Number(b.default === true) - Number(a.default === true);
    if (byDefault !== 0) return byDefault;
    const byProvider = (a.provider ?? "").localeCompare(b.provider ?? "");
    if (byProvider !== 0) return byProvider;
    return a.id.localeCompare(b.id);
  });
}

function projectModel(model: HarnessModel, includeExtended: boolean): HarnessModel {
  return {
    id: model.id,
    ...(includeExtended && model.name !== undefined && model.name !== model.id ? { name: model.name } : {}),
    ...(model.provider !== undefined && model.provider !== model.id ? { provider: model.provider } : {}),
    ...(includeExtended && model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
    ...(model.reasoning === true ? { reasoning: true } : {}),
    ...(model.default === true ? { default: true } : {}),
  };
}

function compactUsageTotals(
  usage: SessionEntry["usage"],
  keepZeros: boolean,
): z.output<typeof SessionEntrySchema>["usage"] {
  if (usage === undefined) return undefined;
  if (!keepZeros && usage.turns === 0) return undefined;
  if (keepZeros) return usage;
  return {
    turns: usage.turns,
    input: usage.input,
    output: usage.output,
    ...(usage.cachedRead !== undefined && usage.cachedRead > 0 ? { cachedRead: usage.cachedRead } : {}),
    ...(usage.cachedWrite !== undefined && usage.cachedWrite > 0 ? { cachedWrite: usage.cachedWrite } : {}),
    ...(usage.thought !== undefined && usage.thought > 0 ? { thought: usage.thought } : {}),
    total: usage.total,
    ...(usage.costUsd !== undefined && usage.costUsd > 0 ? { costUsd: usage.costUsd } : {}),
  };
}

function projectMcpServers(
  servers: SessionEntry["mcpServers"],
  mode: "issues" | "all",
): SessionEntry["mcpServers"] {
  if (servers === undefined || servers.length === 0) return undefined;
  const filtered =
    mode === "all"
      ? servers
      : servers.filter((s) => s.status === "failed" || s.status === "needs-auth");
  return filtered.length === 0 ? undefined : filtered;
}

function projectSessionEntry(
  entry: SessionEntry,
  opts: {
    readonly includeUsage: boolean;
    readonly includeMcpServers: "issues" | "all";
    readonly keepZeroUsage: boolean;
  },
): z.output<typeof SessionEntrySchema> {
  const { usage: rawUsage, mcpServers: rawMcp, ...rest } = entry;
  const usage = opts.includeUsage ? compactUsageTotals(rawUsage, opts.keepZeroUsage) : undefined;
  const mcpServers = projectMcpServers(rawMcp, opts.includeMcpServers);
  return {
    ...rest,
    ...(usage === undefined ? {} : { usage }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
  };
}

/**
 * One page of the sessions, the most recently active first, with an opaque filter-bound cursor.
 */
function pageOf(
  entries: readonly SessionEntry[],
  limit: number,
  cursor: string | undefined,
  filterHash: string,
): { page: SessionEntry[]; hasMore: boolean; nextCursor?: string } {
  const ordered = [...entries].sort((a, b) => recency(b) - recency(a) || a.ref.localeCompare(b.ref));
  let start = 0;
  if (cursor !== undefined) {
    const after = decodeCursor(cursor, {
      action: "session.list",
      filterHash,
      keySchema: SessionListCursorKeySchema,
    }).key;
    start = ordered.findIndex(
      (entry) => recency(entry) < after.recency || (recency(entry) === after.recency && entry.ref.localeCompare(after.ref) > 0),
    );
    if (start < 0) start = ordered.length;
  }
  const page = ordered.slice(start, start + limit);
  const last = page.at(-1);
  if (last === undefined || start + limit >= ordered.length) return { page, hasMore: false };
  return {
    page,
    hasMore: true,
    nextCursor: encodeCursor({
      a: "session.list",
      f: filterHash,
      k: { recency: recency(last), ref: last.ref },
    }),
  };
}

/** A session as one line: its id (the pointer for a session niwa did not start), the time of its last sign of life, its model, and its title. */
function runningLine(entry: SessionEntry): string {
  const active = entry.lastActivityAt === undefined ? "" : new Date(entry.lastActivityAt).toTimeString().slice(0, 8);
  const title = (entry.title ?? "").replace(/\s+/g, " ").trim();
  return [entry.id ?? entry.ref, active, entry.model ?? "", title.length > 60 ? `${title.slice(0, 59)}…` : title].filter((part) => part !== "").join("  ");
}

/** Merge attachments from a structured `Prompt` and top-level action `attachments`, preserving order. */
function mergeAttachments(
  fromPrompt: readonly PromptAttachment[] | undefined,
  fromField: readonly PromptAttachment[] | undefined,
): readonly PromptAttachment[] | undefined {
  if ((fromPrompt === undefined || fromPrompt.length === 0) && (fromField === undefined || fromField.length === 0)) {
    return undefined;
  }
  return [...(fromPrompt ?? []), ...(fromField ?? [])];
}

/** A prompt with the schema of the answer the caller asked for, as one more volatile section after the rest. */
function promptWithSchema(prompt: Prompt, schema: z.output<typeof JsonSchemaValue>): Prompt {
  return {
    sections: [
      ...prompt.sections,
      { id: "answer-schema", tier: "volatile", text: `Return only JSON that matches this JSON Schema:\n${stableJson(schema)}` },
    ],
    ...(prompt.attachments === undefined ? {} : { attachments: prompt.attachments }),
  };
}

/** A prompt with neither text nor attachments: the harness starts no turn for it, so it has no first answer. */
function promptIsEmpty(prompt: Prompt): boolean {
  return (
    prompt.sections.every((section) => section.text.trim() === "") &&
    (prompt.attachments === undefined || prompt.attachments.length === 0)
  );
}

export interface McpTurnFenceContext {
  readonly api: Pick<PluginApi, "home" | "journal">;
  readonly caller: Caller;
  readonly stage: "start" | "resume";
  readonly harness: string;
  readonly profile?: string;
  readonly sessionId?: NiwaSessionId;
}

/** What the plugin is given: the harness installations it may read from. */
export interface SessionsOptions {
  readonly profiles?: SessionProfiles;
  /** Trusted launch policy. Returning true enables the durable fence for this conversation. */
  readonly mcpTurnFenceFor?: (context: McpTurnFenceContext) => true | undefined;
  /**
   * The installations, each with the sides that serve it (`kind.bind(...)`): the bindings
   * themselves, or the registry they are kept in. Two installations of one kind are two
   * bindings, each with its own sides.
   */
  readonly harnesses?: readonly HarnessBinding[] | HarnessInstanceRegistry;
  /**
   * How niwa's own MCP server is started, for the sessions that may see niwa actions.
   *
   * The command is the program and its arguments, which carry the home of the host. Without it a session that may see niwa actions cannot be
   * started: the start is refused, not silently made without the server.
   */
  readonly niwaMcp?: NiwaMcp;
  /**
   * The host's sandbox: its adapter (default srt), its profiles and its closed list
   * (`sandbox({ ... })` of `@niwa-labs/sandbox`). The profile of every installation is given to it,
   * so every other box finds that installation's places closed. Default: the catalog alone.
   */
  readonly sandbox?: SandboxHost;
  /** Trusted host lookup for additional sandbox read/write path grants required by `cwd`. */
  readonly grantsFor?: (api: Pick<PluginApi, "home" | "journal">, cwd: string) => { readonly read?: readonly string[]; readonly write?: readonly string[]; readonly from?: string } | undefined;
  /** Verify an external linked checkout and return its read-only Git metadata. */
  readonly linkedCheckoutReads?: (cwd: string) => readonly string[] | undefined;
  /**
   * What a session's box has when its start asks for nothing: `allow` (the default
   * `["project", "toolchains", "git"]`), `only`, or `"harness"` to run with the harness's own OS
   * sandbox instead of niwa's outer box.
   */
  readonly box?: SessionBoxDefault;
  /**
   * Per-harness default box policy, keyed by harness installation id. Takes precedence over `box`
   * when `session.start` omits `box`.
   */
  readonly boxByHarness?: Readonly<Record<string, SessionBoxDefault>>;
  /**
   * Host-wide subscription pools, nested lanes, and `(harness, model?)` routing rules.
   * When present together with `caps`, `caps[h]` adds an intersecting per-harness ceiling.
   */
  readonly quotas?: Quotas;
  /**
   * The ceiling of a harness, by its id: how many of its sessions may run a turn at once on this host.
   * A start or a send over it waits until a turn ends; a sleeping session holds no slot. Absent, a
   * harness has none.
   */
  readonly caps?: Readonly<Record<string, number>>;
  /** Host process pool settings (idle eviction timeout, per-harness maxWarm LRU cap, clock). */
  readonly pool?: SessionPoolOptions;
  /** Enable launch environment context and configure trusted instruction publishers. */
  readonly environmentContext?: EnvironmentContextOptions;
}

/**
 * How niwa's own MCP server is started.
 *
 * The arguments carry the home; the environment is the server's own and holds only what the
 * session may see.
 */
export interface NiwaMcp {
  /** The program that starts the server. */
  readonly command: string;
  /** The arguments of the program. */
  readonly args: readonly string[];
  /**
   * What the server reads and runs inside a session's box (the client it is started from). Niwa's
   * own server is trusted: its profile joins the box as it is, with no rule of a grant.
   */
  readonly box?: BoxProfile | string;
}

/** The name the niwa MCP server is known by in a session. */
const NIWA_MCP_NAME = "niwa";

/**
 * What was going in a session when its harness confirmed an interrupt: the turns the harness
 * accepted that niwa wrote no end for, and the tracked inputs it was handed that answered no
 * receipt yet.
 */
type GoingTurns = { turns: Set<number>; inputs: Set<string> };

/** How long stopping a control side waits for the records its streams of life leave. */
const FOLLOWER_WAIT_MS = 1_000;

/** The least time between two `session.activity` records of one session. */
const ACTIVITY_EVERY_MS = 5_000;

/** How many hex digits of the SHA-256 of a tool call's arguments an activity record carries. */
const ACTIVITY_SIG_HEX = 16;

/**
 * A short digest of a tool call's arguments, over their stable JSON: two calls with the same
 * arguments (however their keys were written) have the same signature, and the arguments
 * themselves — paths, secrets — are never kept.
 */
function activitySignature(args: JsonValue): string {
  return createHash("sha256").update(stableJson(args)).digest("hex").slice(0, ACTIVITY_SIG_HEX);
}

/** How many launches' boxes are kept in memory for the explanation of a failed start. */
const MAX_BOX_VIEWS = 64;

/** How much of a message a harness sent that niwa does not know is kept in its record. */
const UNKNOWN_RAW_CHARS = 16_384;

/** The message as it arrived, or its beginning: a message may carry the whole output of a command. */
function keptRaw(raw: JsonValue): JsonValue {
  const text = JSON.stringify(raw);
  return text.length <= UNKNOWN_RAW_CHARS ? raw : { truncated: true, chars: text.length, head: text.slice(0, UNKNOWN_RAW_CHARS) };
}

/** Explicit non-cwd directories opened by a box request (for harnesses that register workspace roots). */
function extraBoxDirs(plan: BoxPlan): string[] {
  const realCwd = realPlace(plan.cwd);
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const need of plan.paths) {
    if (need.from !== "call" && need.from !== "host") continue;
    const resolved = realPlace(need.path);
    const rel = relative(realCwd, resolved);
    if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) continue;
    if (statSync(resolved, { throwIfNoEntry: false })?.isFile() === true) continue;
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    dirs.push(resolved);
  }
  return dirs;
}

/**
 * The sessions plugin.
 *
 * It keeps no record state of its own: the catalog is built from niwa's session records and from
 * what the reading sides list. Nothing is copied out of a harness. In memory it tracks live
 * control-side streams and active turn-bound structured-answer slots for non-native asks.
 */
export function sessions(options: SessionsOptions = {}): SessionsPlugin {
  const bindings = resolveBindings(options);
  const profiles = new Map(Object.entries(defineProfiles(structuredClone(options.profiles ?? {}))));
  type Start = z.output<typeof sessionStart.input>;
  const resolveStart = (input: Start): Start & { harness: string } => {
    if (input.profile === undefined) {
      if (!input.harness) throw new ValidationError("session.start requires harness or profile");
      return { ...input, harness: input.harness };
    }
    const profile = profiles.get(input.profile);
    if (!profile) throw new ValidationError(`unknown session profile "${input.profile}"`);
    if (input.model !== undefined || input.effort !== undefined) {
      throw new ValidationError("profile cannot be combined with model or effort");
    }
    if (input.harness !== undefined && input.harness !== profile.harness) {
      throw new ValidationError("harness conflicts with profile");
    }
    const { vendor, description, options: blocks, ...launch } = profile;
    for (const name of Object.keys(blocks ?? {})) {
      if (SESSION_START_FIELDS.includes(name) || input[name] !== undefined) throw new ValidationError(`conflicting profile block "${name}"`);
    }
    return { ...sessionStart.input.parse({ ...input, ...launch, ...blocks }), harness: profile.harness };
  };
  const quotaPolicy = new QuotaPolicy({
    ...(options.quotas === undefined ? {} : { quotas: options.quotas }),
    ...(options.caps === undefined ? {} : { caps: options.caps }),
    bindings,
  });
  // The session a mark names, once the plugin is installed: what the binding of a session's own client reads.
  let sessionOfClientMark: ((mark: string) => SessionRef | undefined) | undefined;
  // Active host process pool reference, bound during plugin setup.
  let activePool: SessionProcessPool | undefined;
  const poolView: SessionProcessPoolView = {
    has: (ref) => activePool?.has(ref) ?? false,
    warmCount: (harness) => activePool?.warmCount(harness) ?? 0,
    activeTurnsOf: (ref) => activePool?.activeTurnsOf(ref) ?? 0,
    isIdle: (ref) => activePool?.isIdle(ref) ?? false,
    snapshot: () => activePool?.snapshot() ?? [],
    evict: async (ref, reason) => (activePool ? await activePool.evict(ref, reason) : false),
    evictIdleForCwd: async (cwd, reason) => (activePool ? await activePool.evictIdleForCwd(cwd, reason) : []),
  };
  // A turn left open before this moment proves nothing about now.
  const bootedAt = Date.now() as Timestamp;
  // The sessions whose signs of life are being followed, mapped to their active follower generation.
  const followed = new Map<SessionRef, number>();
  // Ephemeral in-memory bus fanning out live unified SessionEvents without writing to journal.db.
  const events = new SessionEventBus();
  /** The sessions `session.end` ended: their end is written once, by it, not again when their stream closes. */
  const ending = new Set<SessionRef>();
  const closing = new Map<SessionRef, Promise<void>>();
  // The sessions niwa was asked to interrupt, with what was going in each when its harness
  // confirmed it: the end of those turns is written as interrupted. The host can be behind the
  // harness — the receipt of a send, or the start of a turn, can reach it after the confirmation —
  // so what is kept is what had been handed to the harness by then, and nothing handed after it.
  const interrupting = new Map<SessionRef, GoingTurns>();
  // The numbering of each session's turns. A harness counts its turns from 1 in each process: the
  // journal's last number is where a process that was launched again goes on, so a turn is known
  // by the same number in its records and in the receipt of a message sent into it.
  const turnCounts = new Map<SessionRef, { last: number; offset: number }>();
  /** The starts under an operation that are running now: a retry waits for the one running. */
  const startsRunning = new Map<string, { digest: string; answer: Promise<z.output<typeof sessionStart.output>> }>();
  // The loops that follow them, by control side, so that stopping a side waits for the last
  // records of its sessions to be written.
  const followers = new Map<SessionControl, Set<Promise<void>>>();
  // The launches that are waiting for their box to be recorded, by mark: the funnel's manifest
  // listener is global, and a manifest is the business of the plugin that asked for that box.
  const boxManifests = new Map<string, (made: SandboxManifestOf, argv: readonly string[] | undefined) => Promise<unknown>>();
  // The box of each launch whose manifest is written, by mark: what a failed start is explained against.
  // A start that fails takes its own; the few that are never taken (a resume that failed) are dropped oldest first.
  const boxViews = new Map<string, BoxView>();
  // The host's sandbox: every installation's profile is given to it, so each is closed to every other box.
  const boxes = options.sandbox ?? sandboxHost();
  for (const binding of bindings) if (binding.profile !== undefined) boxes.install(binding.instance.id, binding.profile);
  const defaultOuterBox: BoxAccess = { allow: ["project", "toolchains", "git"] };
  const boxDefault: SessionBoxDefault = options.box ?? defaultOuterBox;
  const boxByHarness: Readonly<Record<string, SessionBoxDefault>> = options.boxByHarness ?? {};
  const outerBoxFallback: BoxAccess = typeof boxDefault === "object" ? boxDefault : defaultOuterBox;
  const defaultBoxFor = (harness: string): SessionBoxDefault => boxByHarness[harness] ?? boxDefault;
  const cloneBoxDefault = (value: SessionBoxDefault): SessionBoxDefaultInput =>
    value === "harness"
      ? "harness"
      : "only" in value && value.only !== undefined
        ? { only: [...value.only] }
        : { allow: [...(value.allow ?? [])] };

  /**
   * The MCP servers a session is given, from the actions it may see.
   *
   * A session that may see no niwa action is given no server: it has no use for one. A session
   * that may see some is given niwa's own server, which shows it exactly those actions. Without
   * the `niwaMcp` option the server cannot be started, and the start is refused — a session that
   * was promised niwa's actions and gets none is worse than a refusal.
   *
   * The server is given a mark (`NIWA_SESSION_MARK`): the pairing of the mark with the session is
   * written once the session is named, so the server can ask what the session it serves is asked.
   */
  const niwaServer = (actions: readonly string[], env: Readonly<Record<string, string>>): McpServerSpec => {
    if (options.niwaMcp === undefined) {
      throw new SessionRefusal(
        "no-niwa-mcp",
        "the session may see niwa actions, but no niwa MCP server was given to start it",
      );
    }
    return {
      name: NIWA_MCP_NAME,
      command: options.niwaMcp.command,
      args: options.niwaMcp.args,
      env,
      tools: actions.map(toolNameOf),
      ...(options.niwaMcp.box === undefined ? {} : { box: options.niwaMcp.box }),
    };
  };
  const serversOf = (
    actions: readonly string[],
    mark: string,
    token: Token,
    protectedTransport?: Token,
  ): readonly McpServerSpec[] | undefined => {
    if (actions.length === 0) return undefined;
    return [niwaServer(actions, {
      NIWA_VISIBLE: actions.join(","),
      NIWA_SESSION_MARK: mark,
      [TOKEN_ENV]: protectedTransport ?? token,
      ...(protectedTransport === undefined ? {} : { [MCP_TURN_FENCE_ENV]: "1" }),
    })];
  };
  /** The profiles of the servers a session is given, by server (`mcp:niwa`): none when it is given none. */
  const serverProfilesOf = (actions: readonly string[]) => actions.length === 0 ? [] : mcpBoxProfiles([niwaServer(actions, {})]);

  /**
   * What a harness names the tools of niwa's own server (`mcp__<server>__<tool>`), for a session that is given the
   * server: the session's grant is what the server shows, so a request to call one of them is not put to anybody.
   */
  const ownToolPrefix = (actions: readonly string[]): string | undefined =>
    actions.length === 0 ? undefined : `mcp__${NIWA_MCP_NAME}__`;

  /**
   * The actions a session of a harness may see, with the one that answers a question.
   *
   * A harness that cannot answer natively is asked directly in a turn, and the session
   * answers it by calling `submit-answer`. That action must be among the ones the session
   * sees, or the question cannot be answered at all: it is added here.
   *
   * A harness that answers natively has no use for that action: it is not added, and one that
   * was given is taken away, so a session of such a harness needs no server for it.
   *
   * A session that is given no niwa action at all sees none: nothing is implied, and a
   * session that sees nothing has no server to call the action through.
   */
  const visibleFor = (harness: string, input: VisibleActionsInput | undefined): VisibleActions => {
    const visible = visibleActionsOf(input);
    if (input === undefined || visible.actions.length === 0) return visible;
    if (supports(instanceOf(bindings, harness), "control", "structuredOutput")) {
      if (!visible.actions.includes(SUBMIT_ANSWER_ACTION)) return visible;
      return {
        actions: visible.actions.filter((name) => name !== SUBMIT_ANSWER_ACTION),
        disabledTools: visible.disabledTools,
      };
    }
    if (visible.actions.includes(SUBMIT_ANSWER_ACTION)) return visible;
    return { actions: [...visible.actions, SUBMIT_ANSWER_ACTION], disabledTools: visible.disabledTools };
  };

  /**
   * The address a client speaks as: the client a session's own token gives is its session, so a
   * session answers a question addressed to it and no other; every other client speaks as
   * `fallback` says. The composition hands it to the requests module (`requests({ bind })`).
   */
  const bind = (fallback: CallerBinding = bindingOf()): CallerBinding => {
    return (caller) => {
      const principal = caller.kind === "client" ? caller.principal : undefined;
      const session = principal?.kind === "session" ? sessionOfClientMark?.(principal.id) : undefined;
      if (session === undefined) return fallback(caller);
      const id = sessionOf(session);
      return { kind: "session", harness: id.harness, id: id.native };
    };
  };
  /** The one who started a session: the address its caller speaks as. A run asks the owner, as a script's own ask does. */
  const starterOf = (caller: Caller): Address => {
    const principal = caller.kind === "client" ? caller.principal : undefined;
    if (principal?.kind === "run") return owner;
    return bind()(caller) ?? owner;
  };

  const made = plugin(PLUGIN_NAME, (api) => {
    api.declare(...SESSION_TYPES, ...REVERSE_TYPES, SessionEnvironmentPrepared, SessionEnvironmentReady, SessionEnvironmentInput);
    api.db.migrate(SESSIONS_MIGRATIONS);
    const launchEnvironment = launchContext(api, options.environmentContext);
    // A harness's stderr can be long: the journal keeps it as an artifact, and the record points at it.
    const keptStderr = (failure: unknown): { stderr?: ArtifactRef } => {
      const stderr = failureStderr(failure);
      if (stderr === undefined) return {};
      try {
        return { stderr: api.artifacts.put(stderr, "text/plain; charset=utf-8") };
      } catch {
        return {};
      }
    };
    /**
     * The denials the words of a failure point at, explained against the box of the launch, and the
     * mark of that box's manifest. Heuristic, so nothing here may fail the record it is for.
     */
    const diagnosis = (mark: string | undefined, view: BoxView | undefined, failure: unknown, said?: string): { hints?: DenialHint[]; manifest?: string } => {
      if (mark === undefined || view === undefined) return {};
      try {
        const own = failure instanceof Error ? failure.message : typeof failure === "string" ? failure : "";
        const hints = denialHints(view, [failureStderr(failure), own, said].filter((text) => text !== undefined && text !== "").join("\n"));
        return { manifest: mark, ...(hints.length === 0 ? {} : { hints }) };
      } catch {
        return {};
      }
    };
    const reverse = installReverse(api);
    const signalBus = createSignalBus();
    let hasEventSignalHandlers = false;
    let historyIndexHandle: { readonly index: HistoryIndex; readonly release: () => Promise<void> } | undefined;
    const getHistoryIndex = (): HistoryIndex => {
      if (historyIndexHandle !== undefined && historyIndexHandle.index.open) return historyIndexHandle.index;
      let dbPath = ":memory:";
      try {
        const homeDir = typeof api.home === "function" ? api.home() : undefined;
        if (typeof homeDir === "string" && homeDir.length > 0) dbPath = join(homeDir, "history-index.db");
      } catch {
        dbPath = ":memory:";
      }
      historyIndexHandle = acquireHistoryIndex(dbPath);
      return historyIndexHandle.index;
    };
    const getHistoryAccelerators = (): readonly HistoryAcceleratorOffer[] =>
      typeof api.offers === "function" ? api.offers(HISTORY_ACCELERATOR).map((entry) => entry.value) : [];
    api.service(() => {
      events.reopen();
      const offered = api.offers(SIGNAL_HANDLER);
      hasEventSignalHandlers = offered.some((entry) => entry.value.signal === SessionEventObserved);
      const unbind = bindSignalOffers(signalBus, offered);
      return async () => {
        hasEventSignalHandlers = false;
        events.close();
        await unbind();
        await signalBus.dispose();
        const handle = historyIndexHandle;
        historyIndexHandle = undefined;
        if (handle !== undefined) await handle.release();
      };
    });
    const observeLaunch = (payload: SessionLaunchObservedPayload): void => {
      if (signalBus.state !== "active") return;
      signalBus.observe(SessionLaunchObserved, payload);
    };
    const observeEvent = (ref: SessionRef, id: SessionId, event: SessionEvent, turn: number | undefined): void => {
      const cleanEvent: SessionEvent =
        event.kind === "turn-ended" && event.readAnswer !== undefined
          ? (() => {
              const { readAnswer: _readAnswer, ...rest } = event;
              return rest;
            })()
          : event;
      const entry: LiveSessionEvent = {
        session: ref,
        id,
        ...(turn === undefined ? {} : { turn }),
        event: cleanEvent,
      };
      events.publish(entry);
      if (hasEventSignalHandlers && signalBus.state === "active") {
        signalBus.observe(SessionEventObserved, entry);
      }
    };
    const defaultAdapterName = (): string =>
      typeof boxes.adapter === "string" ? boxes.adapter : boxes.adapter?.name ?? "srt";
    const sandboxNameOf = (box: BoxRequest["sandbox"]): string =>
      typeof box === "string" ? box : box.name;
    const wireHintsOf = (hints: readonly DenialHint[] | undefined) => {
      if (hints === undefined || hints.length === 0) return undefined;
      return hints.map((hint) => ({
        op: hint.op,
        ...(hint.path === undefined ? {} : { target: hint.path }),
        why: hint.owner === undefined ? hint.verdict : `${hint.verdict} (${hint.owner})`,
        ...(hint.fix === undefined ? {} : { fix: hint.fix }),
      }));
    };
    const attachWireHints = (error: unknown, hints: readonly DenialHint[] | undefined): void => {
      const wire = wireHintsOf(hints);
      if (wire === undefined || !(error instanceof Error) || !Object.isExtensible(error)) return;
      (error as Error & { hints?: typeof wire }).hints = wire;
    };
    const syncedRecordIds = new Set<string>();
    const markSynced = <T extends { readonly id: string }>(record: T): T => {
      syncedRecordIds.add(record.id);
      return record;
    };
    const turnVersions = new Map<SessionRef, number>();
    const bumpTurnVersion = (ref: SessionRef): void => {
      turnVersions.set(ref, (turnVersions.get(ref) ?? 0) + 1);
      admission.notify();
    };
    const mirrorExternalRecords = (client: DrizzleDb, rows: readonly StoredRecord[]): void => {
      for (const row of rows) {
        switch (row.type) {
          case SessionStarted.name: {
            const parsed = SessionStarted.schema.safeParse(row.data);
            if (!parsed.success) break;
            const d = parsed.data;
            dbInsertSession(client, {
              ref: d.session,
              id: d.id,
              seed: row.id.replace(/\/emit\/\d+$/, ""),
              ...(d.run === undefined ? {} : { run: d.run }),
              ...(d.parentSession === undefined ? {} : { parentSession: d.parentSession }),
              ...(d.cwd === undefined ? {} : { cwd: d.cwd }),
              ...(d.effort === undefined ? {} : { effort: d.effort }),
              ...(d.mode === undefined ? {} : { mode: d.mode }),
              ...(d.context === undefined ? {} : { context: d.context }),
              ...(d.options === undefined ? {} : { options: d.options }),
              ...(d.tools === undefined ? {} : { tools: d.tools }),
              ...(d.box === undefined ? {} : { box: d.box }),
              ...(d.boxAccess === undefined ? {} : { boxAccess: d.boxAccess }),
              ...(d.disabledTools === undefined ? {} : { disabledTools: d.disabledTools }),
              ...(d.retry === undefined ? {} : { retry: d.retry }),
              ...(d.stuckAfter === undefined ? {} : { stuckAfter: d.stuckAfter }),
              ...(d.originKind === undefined ? {} : { originKind: d.originKind }),
              ...(d.background === undefined ? {} : { background: d.background }),
              startedAt: row.at,
            });
            break;
          }
          case SessionMarked.name: {
            const parsed = SessionMarked.schema.safeParse(row.data);
            if (parsed.success) dbRecordMark(client, parsed.data.session, parsed.data.mark, row.at);
            break;
          }
          case SessionModel.name: {
            const parsed = SessionModel.schema.safeParse(row.data);
            if (parsed.success) dbUpdateModel(client, parsed.data.session, parsed.data.model);
            break;
          }
          case SessionTurnStarted.name: {
            const parsed = SessionTurnStarted.schema.safeParse(row.data);
            if (parsed.success) {
              dbRecordTurnStarted(client, parsed.data.session, parsed.data.turn, row.at);
              bumpTurnVersion(parsed.data.session);
            }
            break;
          }
          case SessionTurnEnded.name: {
            const parsed = SessionTurnEnded.schema.safeParse(row.data);
            if (parsed.success) {
              dbRecordTurnEnded(client, {
                ref: parsed.data.session,
                turn: parsed.data.turn,
                how: parsed.data.how,
                at: row.at,
                diagnostic: storedDiagnostic(parsed.data.diagnostic, parsed.data.diagnosticArtifact, api.artifacts),
                failure: parsed.data.failure,
                usage: parsed.data.usage,
              });
              bumpTurnVersion(parsed.data.session);
            }
            break;
          }
          case SessionActivity.name: {
            const parsed = SessionActivity.schema.safeParse(row.data);
            if (parsed.success) dbRecordActivity(client, parsed.data.session, row.at);
            break;
          }
          case SessionAdvisor.name:
          case SessionUnknownVariant.name: {
            const parsed = SessionRefSchema.safeParse((row.data as { session?: unknown }).session);
            if (parsed.success) dbTouchLife(client, parsed.data, row.at);
            break;
          }
          case SessionMcpStatus.name: {
            const parsed = SessionMcpStatus.schema.safeParse(row.data);
            if (parsed.success) {
              dbRecordMcpStatus(client, parsed.data.session, {
                server: parsed.data.server,
                status: parsed.data.status,
                ...(parsed.data.error === undefined ? {} : { error: parsed.data.error }),
                ...(parsed.data.reason === undefined ? {} : { reason: parsed.data.reason }),
                ...(parsed.data.toolCount === undefined ? {} : { toolCount: parsed.data.toolCount }),
                ...(parsed.data.source === undefined ? {} : { source: parsed.data.source }),
              });
            }
            break;
          }
          case SessionDetached.name: {
            const parsed = SessionDetached.schema.safeParse(row.data);
            if (parsed.success) {
              dbRecordDetached(client, parsed.data.session, row.at);
              bumpTurnVersion(parsed.data.session);
            }
            break;
          }
          case SessionEnded.name: {
            const parsed = SessionEnded.schema.safeParse(row.data);
            if (parsed.success) {
              dbRecordEnded(client, parsed.data.session, parsed.data.reason, row.at);
              bumpTurnVersion(parsed.data.session);
            }
            break;
          }
          case SessionTransferred.name: {
            const parsed = SessionTransferred.schema.safeParse(row.data);
            if (parsed.success) dbRecordTransferred(client, parsed.data.session, parsed.data.toRun);
            break;
          }
          case SessionGoal.name: {
            const parsed = SessionGoal.schema.safeParse(row.data);
            if (parsed.success) {
              dbRecordGoal(client, parsed.data.session, {
                goal: parsed.data.goal,
                updatedAt: parsed.data.goal === null ? parsed.data.updatedAt : parsed.data.goal.updatedAt,
                ...(parsed.data.goal === null
                  ? parsed.data.goalId === undefined
                    ? {}
                    : { goalId: parsed.data.goalId }
                  : { goalId: parsed.data.goal.goalId }),
                cleared: parsed.data.goal === null,
              });
            }
            break;
          }
          case SessionBelongs.name: {
            const parsed = SessionBelongs.schema.safeParse(row.data);
            if (parsed.success) dbRecordBelonging(client, parsed.data.session, parsed.data.to, parsed.data.source, row.at);
            break;
          }
          default:
            break;
        }
      }
    };
    const sessionIds = new IdIndex("session", () => (api.db.open ? dbListSessionIds(api.db.client) : []));
    // The last record before this host served: turns that began by then ran in processes of another host.
    let servedAfter = seq(0);
    const openingSeq = () => api.journal?.()?.openingSeq ?? servedAfter;
    let retryNow = Date.now;
    let hostSchedule: ((at: number, fn: () => void | Promise<void>) => () => void) | undefined;
    const retryOfferOf = (): SessionRetryProvider | undefined => {
      const offers = api.offers(SESSION_RETRY);
      if (offers.length > 1) {
        throw new Error(`at most one SESSION_RETRY offer may be installed, found ${String(offers.length)}`);
      }
      return offers[0]?.value;
    };
    const actorKeyOf = (caller: Caller): string => {
      if (caller.kind === "host") return "host";
      if (caller.kind === "handler") return `handler:${caller.handler}`;
      if (caller.kind === "client") {
        if (caller.principal?.kind === "owner") return "owner";
        if (caller.principal !== undefined) return `${caller.principal.kind}:${caller.principal.id}`;
        return `client:${caller.id}`;
      }
      return "unknown";
    };
    const originKindOf = (caller: Caller): OriginKind => originKindOfCaller(caller);
    const callerRunOf = (caller: Caller): string | undefined => {
      if (caller.kind !== "client") return undefined;
      if (caller.principal?.kind === "run") return runIdOfPrincipal(caller.principal.id);
      if (caller.principal?.kind === "session") {
        const own = sessionOfMark(caller.principal.id);
        return own === undefined ? undefined : ownerRunOf(own);
      }
      return undefined;
    };
    const canControlSession = (ref: SessionRef, caller: Caller): boolean => {
      try {
        authorizeControl(ref, caller);
        return true;
      } catch {
        return false;
      }
    };
    const legacyRunningSessions = (): ReadonlyArray<{ readonly session: SessionRef; readonly route: RouteSnapshot }> => {
      if (!api.db.open) return [];
      const rows = dbListSessions(api.db.client, bootedAt);
      const out: Array<{ session: SessionRef; route: RouteSnapshot }> = [];
      for (const row of rows) {
        if (row.state !== "running") continue;
        try {
          const parsed = sessionOf(row.ref);
          const binding = bindings.find((b) => b.instance.id === parsed.harness);
          out.push({
            session: row.ref,
            route: quotaPolicy.resolve(parsed.harness, row.model, binding?.instance.model),
          });
        } catch {
          // Ignore unconfigured harnesses during legacy reconciliation.
        }
      }
      return out;
    };
    // Active operation/attempt bindings per `(session, turn)` for `follow()` settlement & tool telemetry.
    const activeTurnOps = new Map<string, { readonly op: string; readonly attempt: number }>();
    const pendingTurnOps = new Map<SessionRef, Array<{ readonly op: string; readonly attempt: number }>>();
    // In-flight dispatch / ask op bindings used ONLY for mid-turn provider progress confirmation (never settlement).
    const dispatchingTurnOps = new Map<SessionRef, { readonly op: string; readonly attempt: number }>();
    const verifiedProviderProgressEvidence = (event: SessionEvent): string | undefined => {
      switch (event.kind) {
        case "tool-call":
        case "tool-result":
        case "assistant":
        case "thinking":
        case "advisor":
        case "checklist":
        case "nested":
        case "subagent":
          return event.kind;
        default:
          return undefined;
      }
    };
    const withDispatchingTurnOp = async <T>(
      ref: SessionRef,
      lease: ReservedLease | undefined,
      fn: () => Promise<T>,
    ): Promise<T> => {
      if (lease === undefined) return await fn();
      const entry = { op: lease.op, attempt: lease.attempt };
      const previous = dispatchingTurnOps.get(ref);
      dispatchingTurnOps.set(ref, entry);
      try {
        return await fn();
      } finally {
        if (dispatchingTurnOps.get(ref) === entry) {
          if (previous !== undefined) dispatchingTurnOps.set(ref, previous);
          else dispatchingTurnOps.delete(ref);
        }
      }
    };
    const bindTurnOp = (ref: SessionRef, turn: number | undefined, lease: ReservedLease | undefined): void => {
      if (lease === undefined) return;
      if (turn !== undefined) {
        activeTurnOps.set(`${ref}\0${String(turn)}`, { op: lease.op, attempt: lease.attempt });
      } else {
        const list = pendingTurnOps.get(ref) ?? [];
        list.push({ op: lease.op, attempt: lease.attempt });
        pendingTurnOps.set(ref, list);
      }
    };
    let driveBackgroundOperationImpl: ((lease: ReservedLease) => Promise<void>) | undefined;
    const ledger = new OperationsLedger({
      db: () => (api.db.open ? api.db.client : undefined),
      transaction: (fn) => api.db.transaction((tx) => fn(tx.client)),
      policy: quotaPolicy,
      now: () => retryNow(),
      emitRecord: async (type, data, id) => {
        await api.emit(type, data, { id }).catch(() => undefined);
      },
      legacyRunningSessions,
      retryOffer: retryOfferOf,
      onDispatchReady: (leases) => {
        for (const lease of leases) {
          queueMicrotask(() => {
            void driveBackgroundOperationImpl?.(lease);
          });
        }
      },
    });
    const admission = new Admission(ledger, quotaPolicy);
    const toolFacts = new ToolFactsCollector({
      db: () => (api.db.open ? api.db.client : undefined),
      transaction: (fn) => api.db.transaction((tx) => fn(tx.client)),
      now: () => retryNow(),
      emitDelta: async (delta) => {
        await api.emit(SessionToolDelta, delta, { id: delta.id }).catch(() => undefined);
      },
    });
    const poolViews = new PoolViews({
      db: () => (api.db.open ? api.db.client : undefined),
      ledger,
      policy: quotaPolicy,
      now: () => retryNow(),
      isOwner: (caller) => isOwnerCaller(caller),
      actorOf: actorKeyOf,
      callerRunOf,
      canControlSession,
      legacyRunningSessions,
    });
    const sleepOnHostClock = async (untilMs: number, signal?: AbortSignal): Promise<void> => {
      const now = retryNow();
      if (untilMs <= now) return;
      signal?.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        let done = false;
        let cancelTimer: (() => void) | undefined;
        const finish = (err?: Error): void => {
          if (done) return;
          done = true;
          cancelTimer?.();
          signal?.removeEventListener("abort", onAbort);
          if (err !== undefined) reject(err);
          else resolve();
        };
        const onAbort = (): void => {
          const reason = signal?.reason;
          const err = reason instanceof Error ? reason : new Error(typeof reason === "string" ? reason : "aborted");
          err.name = "AbortError";
          finish(err);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) {
          onAbort();
          return;
        }
        if (hostSchedule !== undefined) {
          cancelTimer = hostSchedule(untilMs, () => finish());
        } else {
          const timer = setTimeout(() => finish(), Math.max(0, untilMs - retryNow()));
          timer.unref?.();
          cancelTimer = () => clearTimeout(timer);
        }
      });
    };
    // The tracked sends whose outcome is not written yet, by session, each with the operation it was made under.
    const pendingTracked = new Map<SessionRef, Set<{ done: Promise<void>; operation: string }>>();
    const interruptsRunning = new Map<SessionRef, Promise<{ interrupted: boolean }>>();
    const compactsRunning = new Map<SessionRef, Promise<z.output<typeof sessionCompact.output>>>();
    const recentManualEmptyCompact = new Map<SessionRef, number>();
    const waitForInterrupt = async (ref: SessionRef) => {
      // A refused interrupt leaves the turn free to settle normally.
      await interruptsRunning.get(ref)?.catch(() => undefined);
    };
    const attaching = new Set<SessionRef>();
    const launchingContext = new Set<SessionRef>();
    const resuming = new Map<SessionRef, number>();
    const sessionLocks = new Map<SessionRef, Promise<void>>();
    const withSessionLock = async <T>(ref: SessionRef, fn: () => Promise<T>): Promise<T> => {
      const prev = sessionLocks.get(ref) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = prev.then(() => gate);
      sessionLocks.set(ref, tail);
      await prev;
      try {
        return await fn();
      } finally {
        release();
        if (sessionLocks.get(ref) === tail) sessionLocks.delete(ref);
      }
    };
    const processModelOf = (harness: string): ProcessModel =>
      bindings.find((one) => one.instance.id === harness)?.instance.sides.control?.processModel ?? DEFAULT_PROCESS_MODEL;
    const evictionReasons = new Map<SessionRef, string>();
    const pendingStartLeases = new Map<SessionRef, () => void>();
    const releasePendingStartLease = (ref: SessionRef): void => {
      const release = pendingStartLeases.get(ref);
      if (release !== undefined) {
        pendingStartLeases.delete(ref);
        release();
      }
    };
    const pool = new SessionProcessPool(options.pool, {
      withSessionLock,
      // A session with work queued, admitted, running, retrying, or being cancelled is not idle: its
      // warm process is what that work will run in, and a session that never ran a turn cannot be
      // attached again once the process is gone.
      hasPendingWork: (ref) => ledger.hasPendingWorkForSession(ref),
      // An active goal — a deferred kickoff, a resumed goal, or one waiting on execution — is work
      // the session is still doing: its process is not idle and is never evicted for being idle.
      hasActiveGoal: (ref) => goalHolds(ref),
      isEnded: (ref) => ended(ref),
      onBeforeEvict: (ref, reason) => {
        evictionReasons.set(ref, reason);
      },
      onEvicted: (ref, reason) => {
        releasePendingStartLease(ref);
        if (followed.has(ref)) return;
        if (!evictionReasons.delete(ref)) return;
        if (!ending.has(ref) && !ended(ref) && api.db.open) {
          const currentMark = lastLaunchOf(ref)?.mark;
          api.db.transaction((tx) => {
            const rec = markSynced(
              tx.emit(SessionDetached, {
                session: ref,
                ...(currentMark === undefined ? {} : { mark: currentMark }),
                reason,
              }),
            );
            dbRecordDetached(tx.client, ref, rec.at);
          });
          bumpTurnVersion(ref);
        }
      },
    });
    activePool = pool;
    // Every change to a session's operations is activity: it holds the warm process while work is
    // queued, and starts the idle countdown over once that work has settled.
    ledger.onChange((event) => {
      for (const op of event.ops) {
        const session = ledger.getOperation(op)?.session;
        if (session === null || session === undefined) continue;
        pool.touch(session as SessionRef);
      }
    });
    const openTracked = new Map<SessionRef, Set<string>>();
    let settleChain: Promise<void> = Promise.resolve();
    const settledInJournal = (journal: JournalReader, ref: SessionRef, operation: string): boolean =>
      journal
        .find({ type: SessionTurnSettled.name, field: "operation", equals: operation })
        .some((row) => SessionTurnSettled.schema.safeParse(row.data).data?.session === ref);
    const settledResultOf = (
      journal: JournalReader,
      ref: SessionRef,
      operation: string,
    ): z.output<typeof TurnSettledResult> | undefined => {
      const row = journal
        .find({ type: SessionTurnSettled.name, field: "operation", equals: operation })
        .findLast((stored) => SessionTurnSettled.schema.safeParse(stored.data).data?.session === ref);
      return row === undefined
        ? undefined
        : hydrateSettledResult(SessionTurnSettled.schema.parse(row.data).result, api.artifacts);
    };
    const settleTrackedFor = (refs: Iterable<SessionRef>): Promise<void> => {
      const targets = [...new Set(refs)];
      if (targets.length === 0) return settleChain;
      settleChain = settleChain
        .then(async () => {
          const journal = api.journal?.();
          if (journal === undefined) return;
          for (const ref of targets) {
            const ops = openTracked.get(ref);
            if (ops === undefined || ops.size === 0) continue;
            for (const operation of [...ops]) {
              if (settledInJournal(journal, ref, operation)) {
                ops.delete(operation);
                continue;
              }
              const result = settledOfPendingHandle(ref, operation, journal);
              if (result === undefined) {
                if (inputOf(ref, operation) === undefined && ledger.findOperationForHandle(ref, operation) === undefined) {
                  ops.delete(operation);
                }
                continue;
              }
              const id = `turn-settled:${createHash("sha256").update(stableJson([ref, operation])).digest("hex")}`;
              try {
                const kept = keptSettledResult(result, api.artifacts);
                await api.emit(SessionTurnSettled, { session: ref, operation, result: kept }, { id });
                // Only a standing record takes the operation out of tracking: a failed write leaves it
                // for a later pass, and one operation's failure never drops the operations beside it.
                ops.delete(operation);
              } catch (error) {
                if (!(error instanceof ArtifactTooLarge)) continue;
                const note = tooLargeNote("settled turn result", error.size, error.limit);
                try {
                  const kept = keptSettledResult({ status: "ended", how: "failed", diagnostic: note }, api.artifacts);
                  await api.emit(SessionTurnSettled, { session: ref, operation, result: kept }, { id });
                  ops.delete(operation);
                } catch {
                  // Left tracked on purpose: the next pass tries again.
                }
              }
            }
            if (ops.size === 0) openTracked.delete(ref);
          }
        })
        .catch(() => undefined);
      return settleChain;
    };
    type SendOutput = z.output<typeof sessionSend.output>;
    const sendsRunning = new Map<string, { digest: string; answer: Promise<SendOutput> }>();
    api.service((service) => {
      // Reject >1 SESSION_RETRY policy offers at startup (0 or 1 allowed).
      retryOfferOf();
      pool.reopen();
      retryNow = service.now;
      hostSchedule = service.schedule;
      ledger.attachService(service);
      servedAfter = api.journal?.()?.last() ?? seq(0);
      openTracked.clear();
      if (api.db.open) {
        void ledger.recover().catch(() => undefined);
      }
      const journal = api.journal?.();
      if (journal !== undefined) {
        const already = new Set<string>();
        for (const row of journal.since(seq(0), [SessionTurnSettled.name])) {
          const parsed = SessionTurnSettled.schema.safeParse(row.data);
          if (parsed.success) already.add(`${parsed.data.session}\0${parsed.data.operation}`);
        }
        for (const row of journal.since(seq(0), [SessionInputSettled.name])) {
          const parsed = SessionInputSettled.schema.safeParse(row.data);
          if (!parsed.success) continue;
          const { session, operation, outcome, track } = parsed.data;
          if (track === undefined || track.lineage !== undefined || outcome.status !== "accepted") continue;
          if (already.has(`${session}\0${operation}`)) continue;
          const set = openTracked.get(session) ?? new Set<string>();
          set.add(operation);
          openTracked.set(session, set);
        }
        if (api.db.open) {
          const submitRows = api.db.client
            .select({ session: sessionOperationTable.session, clientKey: sessionOperationTable.clientKey })
            .from(sessionOperationTable)
            .where(eq(sessionOperationTable.action, sessionTurnSubmit.name))
            .all();
          for (const row of submitRows) {
            if (row.session === null) continue;
            const logicalOp = row.clientKey.includes("\0") ? row.clientKey.split("\0")[1]! : row.clientKey;
            if (already.has(`${row.session}\0${logicalOp}`)) continue;
            const ref = row.session as SessionRef;
            const set = openTracked.get(ref) ?? new Set<string>();
            set.add(logicalOp);
            openTracked.set(ref, set);
          }
        }
        if (openTracked.size > 0) void settleTrackedFor(openTracked.keys());
      }
      const stopCommit = api.onCommit((records) => {
        const external: StoredRecord[] = [];
        const toCheck = new Set<SessionRef>();
        for (const row of records) {
          if (syncedRecordIds.delete(row.id)) {
            // Already persisted atomically inside the same SQLite transaction — zero extra writes.
          } else if (MIRRORED_SESSION_TYPES.has(row.type)) {
            external.push(row);
          }
          if (row.type === "git.worktree.removed") {
            const data = row.data as { id?: unknown; path?: unknown };
            const paths: string[] = [];
            if (typeof data.path === "string" && data.path.length > 0) paths.push(data.path);
            if (typeof data.id === "string" && data.id.length > 0) {
              for (const created of api.journal?.()?.find({ type: "git.worktree.created" as never, field: "id", equals: data.id }) ?? []) {
                const createdPath = (created.data as { path?: unknown }).path;
                if (typeof createdPath === "string" && createdPath.length > 0) paths.push(createdPath);
              }
            }
            for (const removedPath of new Set(paths)) {
              void pool.evictIdleForCwd(removedPath, "worktree removed");
            }
          }
          if (row.type === SessionInputSettled.name) {
            const parsed = SessionInputSettled.schema.safeParse(row.data);
            if (
              parsed.success &&
              parsed.data.track !== undefined &&
              parsed.data.track.lineage === undefined &&
              parsed.data.outcome.status === "accepted"
            ) {
              const set = openTracked.get(parsed.data.session) ?? new Set<string>();
              set.add(parsed.data.operation);
              openTracked.set(parsed.data.session, set);
              toCheck.add(parsed.data.session);
            }
          } else if (row.type === SessionTurnSettled.name) {
            const parsed = SessionTurnSettled.schema.safeParse(row.data);
            if (parsed.success) {
              const set = openTracked.get(parsed.data.session);
              set?.delete(parsed.data.operation);
              if (set !== undefined && set.size === 0) openTracked.delete(parsed.data.session);
            }
          } else if (
            row.type === SessionTurnResult.name ||
            row.type === SessionRetryCancelled.name ||
            row.type === SessionRetryStopped.name ||
            row.type === SessionDetached.name ||
            row.type === SessionEnded.name ||
            row.type === SessionOperationReady.name ||
            row.type === SessionOperationCancelled.name ||
            row.type === SessionOperationUncertain.name ||
            row.type === SessionRetryChanged.name
          ) {
            const session = SessionRefSchema.safeParse((row.data as { session?: unknown }).session);
            if (session.success && openTracked.has(session.data)) toCheck.add(session.data);
          }
        }
        if (external.length > 0 && api.db.open) {
          api.db.transaction((tx) => {
            mirrorExternalRecords(tx.client, external);
          });
        }
        if (toCheck.size > 0) {
          queueMicrotask(() => {
            void settleTrackedFor(toCheck);
          });
        }
      });
      return () => {
        stopCommit();
        hostSchedule = undefined;
        ledger.dispose();
        toolFacts.dispose();
      };
    });

    /**
     * The pointer of the session a caller named: the id niwa gave it or any text that names one, or
     * the pair of a session niwa did not start. A text that names no session is `UnknownId`.
     */
    const refOf = (input: z.output<typeof SessionRefInput>): SessionRef => {
      if (typeof input !== "string") return SessionRefSchema.parse(`${input.harness} ${input.native}`);
      if (input.includes(" ")) return SessionRefSchema.parse(input);
      const id = sessionIds.require(input);
      const found = api.db.open ? dbGetSessionById(api.db.client, id, bootedAt) : undefined;
      if (found === undefined) throw new UnknownId(input, "session");
      return found.ref;
    };
    const pendingAsks = new PendingTurnAsks();
    const surface = createSessionsSurface({
      db: () => (api.db.open ? api.db.client : undefined),
      bootedAt,
      pendingAsks,
      ledger,
      poolViews,
      actorOf: actorKeyOf,
      callerRunOf,
      sessionOfMark: (mark) => sessionOfMark(mark),
      canControlSession,
    });
    for (const src of surface.allSources) api.offer(SURFACE_SOURCE, src);
    for (const slice of surface.slices) api.offer(GLANCE_SLICE, slice);
    api.offer(UI_MODULE, surface.uiModule);
    const followGenerations = new Map<SessionRef, number>();
    api.action(
      submitAnswerAction(
        pendingAsks,
        (mark) => sessionOfMark(mark),
        (question) => {
          const found = ledger.readQuestionAnswer(question);
          if (found === undefined) return undefined;
          const opRow = ledger.getOperation(found.op);
          return {
            answered: found.answer !== undefined,
            ...(opRow?.session == null ? {} : { session: opRow.session as SessionRef }),
          };
        },
      ),
    );

    /**
     * The control sides this plugin holds are stopped when the host stops.
     *
     * A control side owns processes: the harness CLI, and the MCP servers the CLI was given.
     * Nothing it started may outlive the host that started it, so every side is disposed here —
     * once per side, and a side that fails to stop does not keep the others alive.
     */
    api.service(() => {
      const stopped = new Set<SessionControl>();
      return async (): Promise<void> => {
        pool.dispose();
        pendingStartLeases.clear();
        evictionReasons.clear();
        dispatchingTurnOps.clear();
        pendingAsks.dispose("the host is stopping");
        for (const binding of bindings) {
          const control = binding.control;
          if (control === undefined || stopped.has(control)) continue;
          stopped.add(control);
          try {
            if (control.dispose !== undefined) {
              await control.dispose();
              // Disposing ends the streams of life: the records they leave are written first.
              // A side whose streams stay open does not hold the stop: the wait is short.
              await Promise.race([
                Promise.allSettled([...(followers.get(control) ?? [])]),
                new Promise<void>((resolve) => setTimeout(resolve, FOLLOWER_WAIT_MS).unref()),
              ]);
            }
          } catch (error) {
            // One side that does not stop keeps the others from stopping: the rest are stopped.
            console.error(
              `niwa: stopping the control side of "${binding.instance.id}" failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
      };
    });

    /** The manifest of every box a session of this plugin is started in is written before its process starts. */
    api.service(() => {
      const stop = onBoxManifest(async (made) => {
        const write = made.mark === undefined ? undefined : boxManifests.get(made.mark);
        if (made.mark === undefined || write === undefined) return;
        await write(made.manifest, made.argv);
      });
      return async () => stop();
    });

    /** The run that currently owns a session: indexed lookup from the `sessions` table. */
    const ownerRunOf = (ref: SessionRef): string | undefined =>
      api.db.open ? dbGetSession(api.db.client, ref, bootedAt)?.run : undefined;

    /**
     * Walk past ephemeral `run` principals to the durable ancestor caller (installer, owner, or host)
     * that should parent a persistent session's grant so it outlives the creating run while still
     * cascading closure when the installer's grant is revoked.
     */
    const persistentGrantParentOf = (caller: Caller): Caller => {
      if (caller.kind !== "client" || caller.principal?.kind !== "run") return caller;
      const journal = api.journal?.();
      if (journal === undefined) return { kind: "host" };
      let current: Principal = caller.principal;
      const seen = new Set<string>();
      while (current.kind === "run") {
        const key = `${current.kind}:${current.id}`;
        if (seen.has(key)) break;
        seen.add(key);
        const granted = journal
          .find({ type: AccessGranted.name, field: "principal.id", equals: current.id })
          .flatMap((row) => {
            const parsed = AccessGranted.schema.safeParse(row.data);
            return parsed.success && parsed.data.principal.kind === "run" ? [parsed.data] : [];
          })
          .at(-1);
        if (granted === undefined || granted.parent === undefined) return { kind: "host" };
        current = granted.parent.principal;
      }
      return callerOf(current);
    };

    /**
     * Whether a workflow run may control an unowned (`ownerRun === undefined`) session without
     * escalating privileges: allowed when the run holds unrestricted/owner rights, or when the
     * target session is a managed session whose grant, harness tools, and box rules are contained
     * within the run's own rights.
     */
    const isUnownedTargetAuthorized = (ref: SessionRef, caller: Caller): boolean => {
      const rights = api.rights(caller);
      if (rights === "unlimited" || isOwnerGrant(rights)) return true;
      const target = lastLaunchOf(ref);
      if (target === undefined) return false;
      // A non-owner workflow run may only control unowned sessions parented to the same durable
      // principal (e.g., its own installer's persistent sessions), never sessions belonging to
      // the owner, host, or another client.
      const callerParent = persistentGrantParentOf(caller);
      if (!isOwnerCaller(callerParent)) {
        const callerPrincipal = callerParent.kind === "client" ? callerParent.principal : undefined;
        const targetPrincipal = target.parent?.kind === "client" ? target.parent.principal : undefined;
        if (
          callerPrincipal === undefined ||
          targetPrincipal === undefined ||
          callerPrincipal.kind !== targetPrincipal.kind ||
          callerPrincipal.id !== targetPrincipal.id
        ) {
          return false;
        }
      }
      const ownNames = new Set<string>([SUBMIT_ANSWER_ACTION, sessionOpenQuestions.name, accessMine]);
      const targetRules = specsOf(target.rules).filter((spec) => {
        const entry = rule(spec);
        return entry.verb !== "call" || !ownNames.has(String(entry.name));
      });
      if (targetRules.length > 0 && "refused" in api.narrow(caller, targetRules)) return false;
      const owned = startedOf(ref);
      const callerTools = toolsOfGrant(rights);
      if (callerTools !== undefined) {
        const targetTools = owned?.tools ?? toolsOfGrant(target.rules);
        if (targetTools === undefined || targetTools === "all") return false;
        if (targetTools !== "niwa-only" && targetTools.allow.some((tool) => !callerTools.allow.includes(tool))) {
          return false;
        }
      }
      if (owned !== undefined) {
        const inheritedBox = owned.parentSession !== undefined ? owned.boxAccess : undefined;
        const req = owned.box === false || owned.box === "harness" ? owned.box : owned.box ?? inheritedBox;
        if (req === false && heldRule(rights, PLAIN_CHILD_RULE) === undefined) return false;
        const choice = resolveBoxChoice(sessionOf(ref).harness, req, inheritedBox);
        if (choice.mode === "harness" && heldRule(rights, HARNESS_BOX_RULE) === undefined) return false;
      }
      const boxRules = boxOfSession(ref)?.view.rules ?? [];
      if (boxRules.some((needed) => heldRule(rights, needed) === undefined)) return false;
      return true;
    };

    // Control of another session lets a caller speak through its grant and box.
    // A run can direct its own sessions, or an unowned session within its own rights; a helper can
    // direct itself and its descendants.
    const authorizeControl = (ref: SessionRef, caller: Caller): void => {
      if (caller.kind !== "client" || caller.principal?.kind === "owner") return;
      const principal = caller.principal;
      const own = principal?.kind === "session" ? sessionOfMark(principal.id) : undefined;
      const run = principal?.kind === "run" ? runIdOfPrincipal(principal.id) : own === undefined ? undefined : ownerRunOf(own);
      const targetRun = ownerRunOf(ref);
      if (run === undefined && targetRun === undefined) return;
      if (run !== undefined && targetRun === undefined && principal?.kind === "run") {
        if (isUnownedTargetAuthorized(ref, caller)) return;
      }
      if (run !== undefined && run === targetRun) {
        if (principal?.kind === "run") return;
        const seen = new Set<SessionRef>();
        for (let next: SessionRef | undefined = ref; next !== undefined && !seen.has(next); next = startedOf(next)?.parentSession) {
          if (next === own) return;
          seen.add(next);
        }
      }
      throw new SessionRefusal("foreign-session", "the session is outside the caller's run or its session tree");
    };
    /** The control side that serves a session, refused before anything is attempted if it cannot. */
    const controlOf = (input: z.output<typeof SessionRefInput>, ability: ControlAbility, caller: Caller) => {
      const ref = refOf(input);
      authorizeControl(ref, caller);
      const id = sessionOf(ref);
      return { ref, id, control: controlFor(bindings, id.harness, ability) };
    };

    /** Owner callers may pass host filesystem paths; boxed/non-owner callers must use base64 or artifacts. */
    const isOwnerCaller = (caller: Caller): boolean =>
      caller.kind === "host" || (caller.kind === "client" && caller.principal?.kind === "owner");

    // -----------------------------------------------------------------------
    // Session goals: persisted projection, monotonic merge, operator gate
    // -----------------------------------------------------------------------

    /**
     * The protected `workflow.run.requested` allow-list of a workflow run, read without a dependency
     * on the workflow plugin (as `plain-child.ts` reads its isolation fields).
     */
    const RUN_REQUESTED_TYPE = recordTypeName("workflow.run.requested");
    const RunAllow = z.object({
      run: z.string(),
      allow: z.object({ rules: z.array(z.string()) }).optional(),
    });

    /**
     * The rules the operator explicitly delegated to a run when the run was requested directly by
     * the owner or the host: the trusted `workflow.run.requested` record's `allow.rules`, and nothing
     * the caller says about itself. A child run, a worker run, a handler-issued request, or any
     * request whose actor is not the owner or the host yields undefined.
     */
    const operatorRunAllow = (caller: Caller): readonly string[] | undefined => {
      if (caller.kind !== "client" || caller.principal?.kind !== "run") return undefined;
      const journal = api.journal?.();
      if (journal === undefined) return undefined;
      const run = runIdOfPrincipal(caller.principal.id);
      const rows = journal.find({ type: RUN_REQUESTED_TYPE, field: "run", equals: run });
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        const row = rows[index];
        if (row === undefined) continue;
        const trusted =
          row.actor.kind === "host" ||
          (row.actor.kind === "client" && row.actor.principal?.kind === "owner");
        if (!trusted) continue;
        const parsed = RunAllow.safeParse(row.data);
        if (!parsed.success || parsed.data.run !== run) continue;
        return parsed.data.allow?.rules ?? [];
      }
      return undefined;
    };

    /**
     * The operator gate for goals. Creating, patching and clearing a goal, and the verification
     * settings (`verifyCommand`, `verifyTimeoutSeconds`, `verificationMode`), are strictly the
     * operator's: a managed worker session, a workflow run, or a profile-limited token never holds
     * them, even when it may otherwise control the session.
     *
     * The one delegation is an operator workflow run: a run whose trusted `workflow.run.requested`
     * was issued directly by the owner or the host with `allow.rules` naming this exact goal action
     * (`session.goal.<verb>`, never a wildcard), and whose live effective grant still holds that
     * exact rule. The run keeps its own identity throughout; nothing is forwarded as the owner.
     */
    const isDelegatedGoalOperator = (caller: Caller, action: string): boolean => {
      if (caller.kind !== "client" || caller.principal?.kind !== "run") return false;
      let rights: ReturnType<typeof api.rights>;
      try {
        rights = api.rights(caller);
      } catch {
        return false;
      }
      if (!holdsExactCall(rights, action)) return false;
      const allow = operatorRunAllow(caller);
      if (allow === undefined) return false;
      return allow.some((spec) => exactCallRule(spec) === action);
    };

    const requireGoalOperator = (caller: Caller, action: string, what: string): void => {
      if (isGoalOperator(caller)) return;
      if (isDelegatedGoalOperator(caller, action)) return;
      throw new CallError({
        code: "FORBIDDEN",
        retryable: false,
        message: `only the operator may ${what}`,
      });
    };

    /**
     * The persisted goal projection of a session: the indexed projection in the sessions table, with
     * the journal fold as the fallback only when no database is open or the session row is missing.
     */
    const goalProjectionOf = (ref: SessionRef): GoalProjection | undefined => {
      if (api.db.open) {
        const stored = dbGetGoal(api.db.client, ref);
        // The row answers for the session: only a missing row falls back to the journal scan, so
        // a goal-less session never scans it on the pool path.
        if (stored !== undefined) return stored ?? undefined;
      }
      const journal = api.journal?.();
      if (journal === undefined) return undefined;
      return foldGoal(
        journal
          .find({ type: SessionGoal.name, field: "session", equals: ref })
          .map((row) => ({ data: row.data, at: row.at })),
      );
    };

    /** Whether an active goal holds the session's warm process (no idle eviction, never reported idle). */
    const goalHolds = (ref: SessionRef): boolean => goalHoldsProcess(goalProjectionOf(ref));

    /**
     * The clear snapshot for a session, stamped with the server `updatedAt` of the goal it clears.
     * Undefined when there is no goal to clear: a clear with nothing to end is not a fact of its own.
     * `cleared` is the goal the harness reported before the clear, when the caller knows it.
     */
    const clearSnapshotOf = (ref: SessionRef, cleared: Goal | null | undefined = undefined): GoalSnapshot | undefined => {
      const current = goalProjectionOf(ref);
      const goal = cleared ?? current?.goal ?? null;
      if (goal !== null) return { goal: null, goalId: goal.goalId, updatedAt: goal.updatedAt };
      if (current?.goal != null) {
        return {
          goal: null,
          ...(current.goalId === undefined ? {} : { goalId: current.goalId }),
          updatedAt: current.updatedAt,
        };
      }
      return undefined;
    };

    /**
     * Persist one goal snapshot if it is newer than the projection, and answer the resulting goal.
     * The `session.goal` record and the indexed projection row are written in one transaction, so a
     * host that restarts reads the goal from the sessions table without folding the journal and
     * without a live process.
     */
    const recordGoalSnapshot = async (
      ref: SessionRef,
      snapshot: GoalSnapshot,
      db: ActionDb | undefined = undefined,
    ): Promise<Goal | null> => {
      const current = goalProjectionOf(ref);
      const projection = nextGoalProjection(current, snapshot);
      if (projection === undefined) return current?.goal ?? null;
      const data = {
        session: ref,
        goal: projection.goal,
        ...(projection.goalId === undefined ? {} : { goalId: projection.goalId }),
        updatedAt: projection.updatedAt,
      };
      if (db !== undefined) {
        // In an action: one transaction, with the caller as the record's actor.
        db.transaction((tx) => {
          markSynced(tx.emit(SessionGoal, data));
          dbRecordGoal(tx.client, ref, projection);
        });
      } else if (api.db.open) {
        api.db.transaction((tx) => {
          markSynced(tx.emit(SessionGoal, data));
          dbRecordGoal(tx.client, ref, projection);
        });
      } else {
        await api.emit(SessionGoal, data);
      }
      pool.touch(ref);
      bumpTurnVersion(ref);
      return projection.goal;
    };

    /**
     * The goal prompt as the harness takes it: the fields the caller gave, and nothing invented.
     * `undefined` fields are left out so a harness never reads an absent cap as cleared.
     */
    const goalPromptPayload = (goal: GoalRequest & { readonly deferKickoff?: boolean }): GoalPrompt => ({
      ...(goal.objective === undefined ? {} : { objective: goal.objective }),
      ...(goal.tokenBudget === undefined ? {} : { tokenBudget: goal.tokenBudget }),
      ...(goal.turnBudget === undefined ? {} : { turnBudget: goal.turnBudget }),
      ...(goal.timeBudgetSeconds === undefined ? {} : { timeBudgetSeconds: goal.timeBudgetSeconds }),
      ...(goal.verifyCommand === undefined ? {} : { verifyCommand: goal.verifyCommand }),
      ...(goal.verifyTimeoutSeconds === undefined ? {} : { verifyTimeoutSeconds: goal.verifyTimeoutSeconds }),
      ...(goal.verificationMode === undefined ? {} : { verificationMode: goal.verificationMode }),
    });

    /** Enforce path confinement for non-owner callers and resolve artifact attachments into inline base64. */
    const resolveAttachments = (
      attachments: readonly PromptAttachment[] | undefined,
      caller: Caller,
    ): readonly PromptAttachment[] | undefined => {
      if (attachments === undefined || attachments.length === 0) return attachments;
      const ownerCaller = isOwnerCaller(caller);
      return attachments.map((att) => {
        if ("path" in att.source) {
          if (!ownerCaller) {
            throw new SessionRefusal(
              "attachment-path-denied",
              "non-owner callers must pass attachments via base64 or artifact, not host filesystem paths",
            );
          }
          return att;
        }
        if ("artifact" in att.source) {
          const ref = att.source.artifact;
          if (ref.size > DEFAULT_MAX_ATTACHMENT_BYTES) {
            throw new SessionRefusal(
              "attachment-too-large",
              `attachment artifact ${ref.digest} is ${String(ref.size)} bytes, exceeding the ${String(DEFAULT_MAX_ATTACHMENT_BYTES)} byte limit`,
            );
          }
          let bytes: Uint8Array;
          try {
            bytes = api.artifacts.read(ref);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new SessionRefusal(
              "attachment-artifact-unavailable",
              `attachment artifact ${ref.digest} could not be read: ${message}`,
            );
          }
          if (bytes.byteLength === 0) {
            throw new SessionRefusal(
              "attachment-artifact-empty",
              `attachment artifact ${ref.digest} is empty`,
            );
          }
          if (bytes.byteLength > DEFAULT_MAX_ATTACHMENT_BYTES) {
            throw new SessionRefusal(
              "attachment-too-large",
              `attachment artifact ${ref.digest} is ${String(bytes.byteLength)} bytes, exceeding the ${String(DEFAULT_MAX_ATTACHMENT_BYTES)} byte limit`,
            );
          }
          return {
            ...att,
            source: {
              base64: Buffer.from(bytes).toString("base64"),
              mime: ref.type,
            },
          };
        }
        return att;
      });
    };

    /** Live delegation control for a session, failing closed with `Unsupported` when absent or disabled. */
    const delegationOf = (input: z.output<typeof SessionRefInput>, caller: Caller) => {
      const ref = refOf(input);
      authorizeControl(ref, caller);
      const id = sessionOf(ref);
      const binding = bindings.find((one) => one.instance.id === id.harness);
      if (binding === undefined) throw new Error(`harness "${id.harness}" is not known`);
      const delegation = binding.control?.delegation;
      if (binding.instance.sides.control?.delegation !== true || delegation === undefined) {
        throw new Unsupported(
          binding.instance.id,
          "control",
          "delegation",
          binding.instance.sides.control === undefined
            ? "the control side does not exist"
            : "this harness does not expose live delegation control",
        );
      }
      return { ref, id, delegation };
    };

    /**
     * Write the signs of life a control side reports as records.
     *
     * They have no calling action — they arrive while the harness works — so they go through the
     * plugin's own `emit`. A record says that something happened, never what.
     */
    const follow = (control: SessionControl, ref: SessionRef, id: SessionId): void => {
      const currentGen = followGenerations.get(ref);
      if (currentGen !== undefined && followed.get(ref) === currentGen) return;
      const generation = (currentGen ?? 0) + 1;
      followGenerations.set(ref, generation);
      followed.set(ref, generation);
      // A busy turn reports a sign of life many times a second: one record in a few seconds says it as well.
      let activeAt = -Infinity;
      // The latest decision seen since the last record: a record carries it, so a burst of marked
      // tool calls is throttled like the rest and says what was decided last.
      let pending: PermissionMark | undefined;
      // The latest tool seen since the last record, when its name is a short identifier: the name
      // and the signature of its arguments stay paired, from the same call.
      let pendingTool: { tool: string; callId?: string; sig?: string } | undefined;
      // The model the session is known to run: the harness says it again on every launch, and a
      // record says it once.
      let named = modelOf(ref);
      // The unknown variants already written: one record for each.
      const unknown = new Set<string>();
      // Latest MCP status snapshot per server: skip identical consecutive updates to avoid journal spam.
      const lastMcp = new Map<string, string>();
      let activeTurn: number | undefined;
      let turnLease: (() => void) | undefined;
      let streamCutoff: number | undefined;
      const failDetached = (): void => {
        if (followGenerations.get(ref) !== generation) return;
        streamCutoff ??= pendingAsks.currentSeq();
        pendingAsks.failSession(ref, `session "${ref}" detached before submitting an answer`, { maxSeq: streamCutoff });
      };
      const loop = (async () => {
        try {
          for await (const event of control.life(id)) {
            if (followGenerations.get(ref) !== generation) break;
            if (event.kind !== "turn-started" && event.kind !== "turn-ended" && event.kind !== "turn-discarded") {
              observeEvent(ref, id, event, activeTurn);
            }
            const progressEvidence = verifiedProviderProgressEvidence(event);
            if (progressEvidence !== undefined) {
              const progressOp =
                (activeTurn === undefined
                  ? pendingTurnOps.get(ref)?.[0]
                  : activeTurnOps.get(`${ref}\0${String(activeTurn)}`) ?? pendingTurnOps.get(ref)?.[0]) ??
                dispatchingTurnOps.get(ref);
              if (progressOp !== undefined) {
                ledger.recordProgress({
                  op: progressOp.op,
                  attempt: progressOp.attempt,
                  session: ref,
                  evidence: progressEvidence,
                });
              }
            }
            switch (event.kind) {
              case "goal": {
                // A goal snapshot from the harness, merged as the adapters merge it: goal ids are
                // retired on clear or replacement, a clear for another goal id is stale and
                // dropped, and a clear is stamped with the server `updatedAt` of the cleared goal.
                if (event.goal !== null) {
                  await recordGoalSnapshot(ref, { goal: event.goal });
                } else {
                  const current = goalProjectionOf(ref);
                  const held = current?.goal ?? null;
                  // A late clear for another goal id never clears the goal the session holds now.
                  if (event.goalId !== undefined && held !== null && event.goalId !== held.goalId) break;
                  const clearedId = event.goalId ?? held?.goalId ?? current?.goalId;
                  if (clearedId === undefined && held === null) break;
                  await recordGoalSnapshot(ref, {
                    goal: null,
                    ...(clearedId === undefined ? {} : { goalId: clearedId }),
                    updatedAt: held?.updatedAt ?? current?.updatedAt ?? 0,
                  });
                }
                break;
              }
              case "model":
                if (event.model !== named) {
                  named = event.model;
                  api.db.transaction((tx) => {
                    dbUpdateModel(tx.client, ref, event.model);
                    markSynced(tx.emit(SessionModel, { session: ref, model: event.model }));
                  });
                }
                break;
              case "turn-started": {
                const turn = beginning(ref, event.turn);
                if (turn === undefined) break;
                activeTurn = turn;
                if (!activeTurnOps.has(`${ref}\0${String(turn)}`)) {
                  const nextPending = pendingTurnOps.get(ref)?.shift();
                  if (nextPending !== undefined) {
                    activeTurnOps.set(`${ref}\0${String(turn)}`, nextPending);
                  }
                }
                turnLease?.();
                turnLease = pool.acquireTurn(ref);
                releasePendingStartLease(ref);
                activeAt = -Infinity;
                pending = undefined;
                pendingTool = undefined;
                // An interrupt that ended no turn says nothing about the turn that begins now. One that was
                // confirmed while this turn was going ends it, even when the start of the turn is what
                // reaches the host after the confirmation.
                const going = interrupting.get(ref);
                const shouldCancelRetry = going !== undefined && wasGoing(ref, going, turn);
                if (!shouldCancelRetry) interrupting.delete(ref);
                const ownerOp = turnOwner(ref, turn)?.operation;
                const trackedForCancel = shouldCancelRetry ? trackedTurn(ref, turn) : undefined;
                const logicalCancel =
                  trackedForCancel?.retry !== undefined
                    ? (trackedForCancel.lineage?.logicalTurn ?? turn)
                    : undefined;
                const emitCancel = logicalCancel !== undefined && !retryCancelled(ref, logicalCancel);
                pendingAsks.noteTurnStarted(ref, turn);
                api.db.transaction((tx) => {
                  if (emitCancel && logicalCancel !== undefined) {
                    markSynced(tx.emit(SessionRetryCancelled, { session: ref, logicalTurn: logicalCancel }));
                  }
                  const rec = markSynced(tx.emit(SessionTurnStarted, { session: ref, turn }));
                  dbRecordTurnStarted(tx.client, ref, turn, rec.at, ownerOp);
                });
                bumpTurnVersion(ref);
                observeEvent(ref, id, event, turn);
                break;
              }
              case "turn-ended":
              case "turn-discarded": {
                const turn = numbered(ref, event.turn);
                const discarded = event.kind === "turn-discarded";
                // The receipt binds this physical completion to the tracked operation. An interrupt
                // can arrive while the completion is waiting for that receipt.
                await Promise.all([
                  ...[...pendingTracked.get(ref) ?? []].map((pending) => pending.done),
                  pendingAsks.waitForDeliveries(ref),
                ]);
                await waitForInterrupt(ref);
                const owner = turnOwner(ref, turn);
                const tracked = owner?.track;
                if (tracked?.retry !== undefined && api.journal?.()?.find({ type: SessionTurnResult.name, field: "session", equals: ref })
                  .some((row) => SessionTurnResult.schema.parse(row.data).turn === turn)) break;
                const logicalTurn = tracked?.lineage?.logicalTurn ?? turn;
                const cancelled = tracked?.retry !== undefined && retryCancelled(ref, logicalTurn);
                // The interrupt ends a turn that was going when the harness confirmed it, and no turn
                // asked for afterwards. A turn that no tracked send made cannot be told from the one it
                // ended: the next one to end is written as interrupted, as it always was.
                const going = interrupting.get(ref);
                const interrupted = !discarded && going !== undefined && (tracked === undefined || wasGoing(ref, going, turn));
                if (!discarded) interrupting.delete(ref);
                const endedHow: TurnEnding = discarded
                  ? "failed"
                  : interrupted || cancelled
                    ? "interrupted"
                    : ((event.outcome ?? "completed") as TurnEnding);
                let how: TurnEnding = endedHow;
                let diagnostic = event.kind === "turn-ended" && (endedHow === "failed" || endedHow === "unknown")
                  ? event.diagnostic : undefined;
                let failure = event.kind === "turn-ended" && endedHow === "failed" ? event.failure : undefined;
                const usage = event.kind === "turn-ended" ? event.usage : undefined;
                const stderr = event.kind === "turn-ended" && (endedHow === "failed" || endedHow === "unknown") ? keptStderr(event) : {};
                // A diagnostic past the artifact limit is not kept: the record says so with its size and
                // the limit instead, so the turn still settles and nothing is dropped in silence.
                if (diagnostic !== undefined) {
                  const size = Buffer.byteLength(diagnostic, "utf8");
                  if (size > ARTIFACT_MAX_BYTES) diagnostic = tooLargeNote("turn diagnostic", size, ARTIFACT_MAX_BYTES);
                }
                let answer: string | undefined;
                if (tracked !== undefined && event.kind === "turn-ended" && endedHow === "completed") {
                  answer = event.answer;
                  if (!answer?.trim() && event.readAnswer !== undefined) {
                    answer = await event.readAnswer().catch(() => undefined);
                  }
                }
                const usageObj = usage === undefined ? {} : { usage };
                let settledPayload: z.output<typeof TurnSettledResult> | undefined;
                if (tracked !== undefined && event.kind === "turn-ended" && endedHow === "completed") {
                  if (answer === undefined || answer.trim() === "") {
                    settledPayload = { status: "no-answer" };
                  } else if (tracked.schema === undefined) {
                    settledPayload = { status: "completed", value: answer, ...usageObj };
                  } else {
                    const text = answer.trim();
                    const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
                    try {
                      const parsedJson = JSON.parse(fenced?.[1] ?? text);
                      const parsedSchema = z.fromJSONSchema(tracked.schema).safeParse(parsedJson);
                      settledPayload = parsedSchema.success
                        ? { status: "completed", value: z.json().parse(parsedSchema.data), ...usageObj }
                        : { status: "invalid-answer" };
                    } catch {
                      settledPayload = { status: "invalid-answer" };
                    }
                  }
                }
                // An answer past what an artifact may hold is not kept either, whether its own text is
                // too large or its JSON form is: the turn ends failed with the note, never completed.
                let refused: string | undefined;
                if (answer !== undefined) {
                  const size = Buffer.byteLength(answer, "utf8");
                  if (size > ARTIFACT_MAX_BYTES) refused = tooLargeNote("turn answer", size, ARTIFACT_MAX_BYTES);
                }
                if (refused === undefined && settledPayload?.status === "completed") {
                  const size = settledValueBytes(settledPayload.value);
                  if (size !== undefined && size > ARTIFACT_MAX_BYTES) {
                    refused = tooLargeNote("turn answer as JSON", size, ARTIFACT_MAX_BYTES);
                  }
                }
                const answerFields = refused === undefined && answer !== undefined
                  ? keptAnswerFields(answer, api.artifacts)
                  : {};
                if (refused !== undefined) {
                  how = "failed";
                  diagnostic = refused;
                  failure = { kind: "harness", delivery: "rejected", retryable: false };
                  answer = undefined;
                  settledPayload = undefined;
                }
                const explained = event.kind === "turn-ended" && (how === "failed" || how === "unknown")
                  ? (() => { const boxed = boxOfSession(ref); return diagnosis(boxed?.mark, boxed?.view, event, diagnostic); })()
                  : {};
                const data = {
                  session: ref,
                  turn,
                  how,
                  ...keptDiagnosticFields(diagnostic, api.artifacts),
                  ...(failure === undefined ? {} : { failure }),
                  ...(usage === undefined ? {} : { usage }),
                  ...stderr,
                  ...explained,
                };
                const boundOp = activeTurnOps.get(`${ref}\0${String(turn)}`) ?? pendingTurnOps.get(ref)?.shift();
                activeTurnOps.delete(`${ref}\0${String(turn)}`);
                const telemetryOpId = boundOp?.op ?? owner?.operation ?? `turn:${ref}:${String(turn)}`;
                const telemetryAttempt = boundOp?.attempt ?? 1;
                const extFailure = failure as ExtendedTurnFailure | undefined;
                toolFacts.settleAttempt({
                  session: ref,
                  op: telemetryOpId,
                  attempt: telemetryAttempt,
                  turn,
                  outcome: how,
                  rejectedBeforeModel:
                    extFailure !== undefined && (extFailure.delivery === "not-sent" || extFailure.delivery === "rejected"),
                });
                let retry: ScheduledRetry | undefined;
                if (boundOp !== undefined) {
                  const opRow = ledger.getOperation(boundOp.op);
                  const opPolicy = opRow === undefined ? undefined : (JSON.parse(opRow.policy) as StoredOperationPolicy);
                  if (how === "completed") {
                    const milestone = (opRow?.untilMilestone as "receipt" | "answer" | "settled" | "startResult" | null) ?? undefined;
                    const isTurnSubmit = opRow?.action === sessionTurnSubmit.name;
                    const backgroundAwaitsSettled =
                      !isTurnSubmit && opPolicy?.driverMode === "background" && milestone === "settled";
                    if (!backgroundAwaitsSettled) {
                      const payload = isTurnSubmit && tracked !== undefined ? settledPayload : undefined;
                      ledger.recordSuccess({
                        op: boundOp.op,
                        attempt: boundOp.attempt,
                        session: ref,
                        ...(payload === undefined
                          ? {}
                          : { milestone: "settled" as const, resultPayload: payload }),
                      });
                      if (isTurnSubmit) {
                        void ledger.flushOutbox();
                      }
                    }
                  } else if (how === "interrupted") {
                    ledger.confirmCancelled(boundOp.op, "turn interrupted");
                  } else if (how === "failed" && extFailure !== undefined) {
                    const hasTools =
                      api.db.open &&
                      api.db.sqlite
                        .query<{ c: number }, [string, string, number]>(
                          "SELECT count(*) as c FROM session_tool_fact WHERE session = ? AND op = ? AND n = ?",
                        )
                        .get(ref, boundOp.op, boundOp.attempt)?.c !== 0;
                    const effectiveDelivery =
                      extFailure.delivery ??
                      (!hasTools && opPolicy?.autoRetry === false ? "rejected" : "unknown");
                    const decision = ledger.recordFailure({
                      op: boundOp.op,
                      attempt: boundOp.attempt,
                      failure: extFailure,
                      delivery: effectiveDelivery,
                      hasCommittedSideEffects: hasTools,
                      sourceId: `${boundOp.op}:${String(boundOp.attempt)}:turn:${String(turn)}`,
                      ...(diagnostic === undefined ? {} : { errorMessage: diagnostic }),
                    });
                    if (
                      (decision.disposition === "retry_resend" || decision.disposition === "retry_checkpoint") &&
                      decision.nextDue !== undefined &&
                      tracked !== undefined &&
                      !discarded
                    ) {
                      const nextAttempt = (tracked.lineage?.attempt ?? 1) + 1;
                      if (nextAttempt <= 10) {
                        retry = {
                          session: ref,
                          logicalTurn,
                          previousTurn: turn,
                          attempt: nextAttempt,
                          operation: `session-retry:${createHash("sha256").update(stableJson([ref, logicalTurn, nextAttempt])).digest("hex")}`,
                          dueAt: decision.nextDue,
                          failure: extFailure,
                        };
                      }
                    }
                  } else if (how === "unknown") {
                    const hasTools =
                      api.db.open &&
                      api.db.sqlite
                        .query<{ c: number }, [string, string, number]>(
                          "SELECT count(*) as c FROM session_tool_fact WHERE session = ? AND op = ? AND n = ?",
                        )
                        .get(ref, boundOp.op, boundOp.attempt)?.c !== 0;
                    const treatUncertain = opPolicy?.autoRetry === true || opPolicy?.driverMode === "background" || hasTools;
                    ledger.recordFailure({
                      op: boundOp.op,
                      attempt: boundOp.attempt,
                      failure: extFailure ?? { kind: "harness", delivery: treatUncertain ? "unknown" : "rejected" },
                      delivery: treatUncertain ? "unknown" : "rejected",
                      hasCommittedSideEffects: treatUncertain,
                      ...(diagnostic === undefined ? {} : { errorMessage: diagnostic }),
                    });
                  } else {
                    ledger.recordFailure({
                      op: boundOp.op,
                      attempt: boundOp.attempt,
                      failure: extFailure ?? { kind: "harness", delivery: "rejected" },
                      delivery: "rejected",
                      ...(diagnostic === undefined ? {} : { errorMessage: diagnostic }),
                    });
                  }
                } else if (extFailure !== undefined) {
                  // Unmanaged turn observation: protect siblings without creating delivery authority.
                  try {
                    const binding = bindings.find((b) => b.instance.id === id.harness);
                    const route = quotaPolicy.resolve(id.harness, routeModelOf(ref), binding?.instance.model);
                    ledger.recordPassiveObservation({
                      route,
                      failure: extFailure,
                      attemptRef: `${ref}#turn:${String(turn)}`,
                    });
                  } catch {
                    // Ignore unmapped passive observations in strict mode.
                  }
                  if (tracked !== undefined && !discarded) {
                    retry = planRetry(ref, turn, tracked, extFailure);
                  }
                }
                api.db.transaction((tx) => {
                  let at: number;
                  if (tracked !== undefined) {
                    const result = { ...data, ...answerFields };
                    if (discarded) {
                      const rec = markSynced(tx.emit(SessionTurnResult, result));
                      at = rec.at;
                    } else {
                      const records = [{ type: SessionTurnEnded, data }, { type: SessionTurnResult, data: result }] as const;
                      const emitted =
                        retry !== undefined
                          ? tx.emitAll([...records, { type: SessionRetryScheduled, data: retry }])
                          : interrupted && tracked.retry !== undefined && !cancelled
                            ? tx.emitAll([...records, { type: SessionRetryCancelled, data: { session: ref, logicalTurn } }])
                            : tx.emitAll(records);
                      for (const rec of emitted) markSynced(rec);
                      at = emitted[0]!.at;
                    }
                  } else if (!discarded) {
                    const rec = markSynced(tx.emit(SessionTurnEnded, data));
                    at = rec.at;
                  } else {
                    at = retryNow();
                  }
                  if (!discarded) {
                    dbRecordTurnEnded(tx.client, {
                      ref,
                      turn,
                      how,
                      at,
                      diagnostic,
                      failure,
                      usage,
                      answer,
                      operation: owner?.operation,
                    });
                  }
                });
                if (!discarded) bumpTurnVersion(ref);
                pendingAsks.failTurn(ref, turn, how, failure);
                observeEvent(ref, id, event, turn);
                releasePendingStartLease(ref);
                if (activeTurn === turn) {
                  activeTurn = undefined;
                  turnLease?.();
                  turnLease = undefined;
                } else {
                  pool.touch(ref);
                }
                break;
              }
              case "activity":
              case "tool-call":
              case "tool-result":
              case "user":
              case "assistant":
              case "thinking":
              case "checklist":
              case "permission":
              case "nested": {
                // Capture deduplicated sanitized tool & round facts BEFORE the activity throttle!
                if (event.kind === "tool-call" || event.kind === "tool-result" || event.kind === "assistant") {
                  const boundOp =
                    activeTurn === undefined
                      ? pendingTurnOps.get(ref)?.[0]
                      : activeTurnOps.get(`${ref}\0${String(activeTurn)}`) ?? pendingTurnOps.get(ref)?.[0];
                  const fallbackOp =
                    boundOp?.op ??
                    (activeTurn === undefined
                      ? `session:${ref}`
                      : turnOwner(ref, activeTurn)?.operation ?? `turn:${ref}:${String(activeTurn)}`);
                  toolFacts.observe({
                    session: ref,
                    op: fallbackOp,
                    attempt: boundOp?.attempt ?? 1,
                    ...(activeTurn === undefined ? {} : { turn: activeTurn }),
                    event,
                  });
                }
                if ((event.kind === "activity" || event.kind === "tool-call" || event.kind === "tool-result") && event.permission !== undefined) {
                  pending = event.permission;
                }
                const toolName =
                  event.kind === "activity" || event.kind === "permission"
                    ? event.tool
                    : event.kind === "tool-call" || event.kind === "tool-result"
                      ? event.name
                      : undefined;
                const parsedTool = toolName === undefined ? undefined : ActivityToolSchema.safeParse(toolName);
                if (event.kind === "tool-call") {
                  // A tool call with an invalid name is dropped whole, its digest included: it
                  // belongs to no tool, and never to the tool of an earlier call.
                  if (parsedTool?.success === true) {
                    const sig = event.input === undefined ? undefined : activitySignature(event.input);
                    pendingTool = {
                      tool: parsedTool.data,
                      ...(event.callId === undefined ? {} : { callId: event.callId }),
                      ...(sig === undefined ? {} : { sig }),
                    };
                  }
                } else if (event.kind === "tool-result") {
                  const sameCall = event.callId !== undefined && pendingTool?.callId === event.callId;
                  const callConflict =
                    event.callId !== undefined &&
                    pendingTool?.callId !== undefined &&
                    pendingTool.callId !== event.callId;
                  if (sameCall) {
                    // The result of the pending call keeps its signature.
                  } else if (callConflict) {
                    // The result of another call keeps no signature of the pending one.
                    pendingTool =
                      parsedTool?.success === true
                        ? {
                            tool: parsedTool.data,
                            ...(event.callId === undefined ? {} : { callId: event.callId }),
                          }
                        : undefined;
                  } else if (parsedTool?.success === true) {
                    if (pendingTool?.tool === parsedTool.data) {
                      // A matching result keeps the signature of its tool's call.
                      if (pendingTool.callId === undefined && event.callId !== undefined) {
                        pendingTool = { ...pendingTool, callId: event.callId };
                      }
                    } else {
                      pendingTool = {
                        tool: parsedTool.data,
                        ...(event.callId === undefined ? {} : { callId: event.callId }),
                      };
                    }
                  }
                } else if (parsedTool?.success === true) {
                  // An activity or permission mark names a tool but carries no arguments. A
                  // mark naming another tool never keeps the pending signature, and a permission
                  // mark naming another call of the same tool cannot attribute the pending
                  // call's arguments to it.
                  const callId = event.kind === "permission" ? event.callId : undefined;
                  const pendingCall = pendingTool?.callId;
                  const anotherCall =
                    callId !== undefined && pendingCall !== undefined && pendingCall !== callId;
                  if (pendingTool?.tool !== parsedTool.data || anotherCall) {
                    pendingTool = {
                      tool: parsedTool.data,
                      ...(callId === undefined ? {} : { callId }),
                    };
                  } else if (pendingTool !== undefined && pendingCall === undefined && callId !== undefined) {
                    // The mark names the call of the pending tool: remember it for later marks.
                    pendingTool = { ...pendingTool, callId };
                  }
                }
                if (Date.now() - activeAt >= ACTIVITY_EVERY_MS) {
                  activeAt = Date.now();
                  pool.touch(ref);
                  const permission = pending;
                  const tool = pendingTool?.tool;
                  const sig = pendingTool?.sig;
                  pending = undefined;
                  pendingTool = undefined;
                  api.db.transaction((tx) => {
                    const rec = markSynced(
                      tx.emit(SessionActivity, {
                        session: ref,
                        ...(permission === undefined ? {} : { permission }),
                        ...(tool === undefined ? {} : { tool }),
                        ...(sig === undefined ? {} : { sig }),
                      }),
                    );
                    dbRecordActivity(tx.client, ref, rec.at);
                  });
                }
                break;
              }
              // Rare and meaningful: each is written, not throttled.
              case "advisor": {
                const { kind: _kind, at: _at, ...advisor } = event;
                api.db.transaction((tx) => {
                  const rec = markSynced(tx.emit(SessionAdvisor, { session: ref, ...advisor }));
                  dbTouchLife(tx.client, ref, rec.at);
                });
                break;
              }
              case "unknown": {
                // One record for each unknown wire variant: the first message of it is the one worth reading.
                if (event.protocol === undefined || event.variant === undefined) break;
                const kind = `${event.protocol} ${event.variant}`;
                if (!unknown.has(kind)) {
                  unknown.add(kind);
                  api.db.transaction((tx) => {
                    const rec = markSynced(
                      tx.emit(SessionUnknownVariant, {
                        session: ref,
                        protocol: event.protocol!,
                        variant: event.variant!,
                        raw: keptRaw(rawJson(event.raw)),
                      }),
                    );
                    dbTouchLife(tx.client, ref, rec.at);
                  });
                }
                break;
              }
              case "compaction": {
                const summary = event.summary !== undefined && event.summary.trim().length > 0 ? event.summary : undefined;
                if (summary !== undefined) {
                  const existing = api.journal?.()?.find({ type: SessionCompacted.name, field: "session", equals: ref }) ?? [];
                  if (existing.some((row) => SessionCompacted.schema.safeParse(row.data).data?.summary === summary)) {
                    break;
                  }
                } else {
                  const manualAt = recentManualEmptyCompact.get(ref);
                  if (manualAt !== undefined && Date.now() - manualAt < 2_000) {
                    recentManualEmptyCompact.delete(ref);
                    break;
                  }
                }
                await api.emit(SessionCompacted, {
                  session: ref,
                  ...(summary === undefined ? {} : { summary }),
                  ...(event.trigger === undefined ? {} : { trigger: event.trigger }),
                  ...(event.tokensBefore === undefined ? {} : { tokensBefore: event.tokensBefore }),
                  ...(event.tokensAfter === undefined ? {} : { tokensAfter: event.tokensAfter }),
                });
                break;
              }
              case "subagent": {
                const { kind: _kind, at: _at, ...subagent } = event;
                await api.emit(SessionSubagent, { session: ref, ...subagent });
                break;
              }
              case "mcp-status": {
                const { kind: _kind, at: _at, ...mcp } = event;
                const key = stableJson(mcp);
                if (lastMcp.get(mcp.server) === key) break;
                lastMcp.set(mcp.server, key);
                const explained = mcp.status === "failed" || mcp.status === "needs-auth"
                  ? (() => {
                      const boxed = boxOfSession(ref);
                      return diagnosis(boxed?.mark, boxed?.view, undefined, mcp.error ?? mcp.reason);
                    })()
                  : {};
                api.db.transaction((tx) => {
                  markSynced(tx.emit(SessionMcpStatus, { session: ref, ...mcp, ...explained }));
                  dbRecordMcpStatus(tx.client, ref, {
                    server: mcp.server,
                    status: mcp.status,
                    ...(mcp.error === undefined ? {} : { error: mcp.error }),
                    ...(mcp.reason === undefined ? {} : { reason: mcp.reason }),
                    ...(mcp.toolCount === undefined ? {} : { toolCount: mcp.toolCount }),
                    ...(mcp.source === undefined ? {} : { source: mcp.source }),
                  });
                });
                break;
              }
              default:
                assertNever(event, "sign of life");
            }
          }
          // The control side closes the stream when the process attachment ends; the conversation itself stays alive.
          if (followGenerations.get(ref) === generation) {
            failDetached();
            const detachReason = evictionReasons.get(ref) ?? "the control side closed the session";
            evictionReasons.delete(ref);
            const danglingOps: Array<{ op: string; attempt: number }> = [];
            if (activeTurn !== undefined) {
              const danglingOp = activeTurnOps.get(`${ref}\0${String(activeTurn)}`);
              activeTurnOps.delete(`${ref}\0${String(activeTurn)}`);
              if (danglingOp !== undefined) danglingOps.push(danglingOp);
            }
            const queuedDangling = pendingTurnOps.get(ref);
            if (queuedDangling !== undefined && queuedDangling.length > 0) {
              danglingOps.push(...queuedDangling);
              pendingTurnOps.delete(ref);
            }
            for (const danglingOp of danglingOps) {
              if (ending.has(ref) || ended(ref)) {
                ledger.confirmCancelled(danglingOp.op, "session ended");
              } else {
                const opRow = ledger.getOperation(danglingOp.op);
                const opPolicy = opRow === undefined ? undefined : (JSON.parse(opRow.policy) as StoredOperationPolicy);
                const hasTools =
                  api.db.open &&
                  api.db.sqlite
                    .query<{ c: number }, [string, string, number]>(
                      "SELECT count(*) as c FROM session_tool_fact WHERE session = ? AND op = ? AND n = ?",
                    )
                    .get(ref, danglingOp.op, danglingOp.attempt)?.c !== 0;
                const treatUncertain =
                  opPolicy?.autoRetry === true || opPolicy?.driverMode === "background" || hasTools;
                ledger.recordFailure({
                  op: danglingOp.op,
                  attempt: danglingOp.attempt,
                  failure: treatUncertain
                    ? { kind: "transient", delivery: "unknown" }
                    : { kind: "harness", delivery: "rejected" },
                  delivery: treatUncertain ? "unknown" : "rejected",
                  hasCommittedSideEffects: treatUncertain,
                  errorMessage: detachReason,
                });
              }
            }
            if (!ending.has(ref) && !ended(ref) && api.db.open) {
              const currentMark = lastLaunchOf(ref)?.mark;
              api.db.transaction((tx) => {
                const rec = markSynced(
                  tx.emit(SessionDetached, {
                    session: ref,
                    ...(currentMark === undefined ? {} : { mark: currentMark }),
                    reason: detachReason,
                  }),
                );
                dbRecordDetached(tx.client, ref, rec.at);
              });
              bumpTurnVersion(ref);
            }
          }
        } catch {
          // The stream stopped, or the host closed. What was written stays; the state of the
          // session reads as unknown from here on.
        } finally {
          if (followGenerations.get(ref) === generation) {
            releasePendingStartLease(ref);
            turnLease?.();
            turnLease = undefined;
            evictionReasons.delete(ref);
            pool.releaseSession(ref);
            failDetached();
            if (followed.get(ref) === generation) followed.delete(ref);
          } else {
            turnLease?.();
            turnLease = undefined;
          }
        }
      })();
      const loops = followers.get(control) ?? new Set<Promise<void>>();
      followers.set(control, loops);
      loops.add(loop);
      void loop.finally(() => loops.delete(loop));
    };

    const delegationStopReceipts = new Map<
      string,
      {
        readonly schemaVersion?: number;
        readonly rootSessionId: string;
        readonly targetSessionId?: string;
        readonly stoppedSessionIds: readonly string[];
        readonly failedSessionIds: readonly string[];
      }
    >();

    /**
     * The catalog, merged with what the reading sides list.
     *
     * When `harness` is omitted, shared-home installations are deduplicated by physical storage
     * group (`${format}:${root}`): each group is scanned once via the reader with highest
     * `supersetRank`, managed sessions retain their exact managed `harness` and `id`, and purely
     * external sessions are attributed to the canonical installation of that group.
     */
    const survey = async (
      harness: string | undefined,
      cwd: string | undefined,
      managedOnly = false,
      sideLimit?: number,
    ) => {
      const catalog = new SessionCatalog();
      const managed = api.db.open ? dbListSessions(api.db.client, bootedAt, { harness, cwd }) : [];
      for (const entry of managed) catalog.remember(entry);
      const own = new Set(managed.map((entry) => entry.ref));
      if (managedOnly) {
        const entries = managed
          .filter((entry) => harness === undefined || sessionOf(entry.ref).harness === harness)
          .filter((entry) => cwd === undefined || entry.cwd === cwd);
        return { catalog, entries, unreadable: [] as { harness: string; reason: string }[], own };
      }

      if (harness !== undefined) {
        const { listed, unreadable } = await listFromSides(bindings, harness, cwd, sideLimit, getHistoryIndex());
        for (const info of listed) {
          catalog.remember({
            ref: sessionRef(info.id),
            ...(info.parent === undefined ? {} : { parent: info.parent }),
            ...(info.isSubagent === undefined ? {} : { isSubagent: info.isSubagent }),
            title: info.title,
            cwd: info.cwd,
            startedAt: info.startedAt,
            lastActivityAt: info.updatedAt,
            state: "unknown",
          });
        }
        const entries = catalog
          .all()
          .filter((entry) => sessionOf(entry.ref).harness === harness)
          .filter((entry) => cwd === undefined || entry.cwd === cwd);
        return { catalog, entries, unreadable, own };
      }

      const groups = groupReadableBindings(bindings);
      const groupByHarness = new Map<string, string>();
      for (const group of groups) {
        for (const member of group.bindings) groupByHarness.set(member.instance.id, group.key);
      }
      const managedByGroupNative = new Map<string, SessionEntry[]>();
      for (const entry of managed) {
        const parsed = sessionOf(entry.ref);
        const groupKey = groupByHarness.get(parsed.harness);
        if (groupKey === undefined) continue;
        const composite = `${groupKey}\u0000${parsed.native}`;
        const list = managedByGroupNative.get(composite);
        if (list === undefined) managedByGroupNative.set(composite, [entry]);
        else list.push(entry);
      }
      const { groups: scannedGroups, unreadable } = await listFromStorageGroups(groups, cwd, sideLimit, getHistoryIndex());
      for (const { group, items } of scannedGroups) {
        const seenNative = new Set<string>();
        for (const info of items) {
          if (seenNative.has(info.id.native)) continue;
          seenNative.add(info.id.native);
          const existingManaged = managedByGroupNative.get(`${group.key}\u0000${info.id.native}`);
          if (existingManaged !== undefined && existingManaged.length > 0) {
            // Enrich managed sessions in this shared storage group without creating unmanaged duplicates.
            for (const entry of existingManaged) {
              catalog.remember({
                ref: entry.ref,
                ...(info.parent === undefined ? {} : { parent: info.parent }),
                ...(info.isSubagent === undefined ? {} : { isSubagent: info.isSubagent }),
                title: info.title,
                cwd: info.cwd,
                startedAt: info.startedAt,
                lastActivityAt: info.updatedAt,
                state: "unknown",
              });
            }
            continue;
          }
          catalog.remember({
            ref: sessionRef(sessionId(group.canonical.instance.id, info.id.native)),
            ...(info.parent === undefined ? {} : { parent: info.parent }),
            ...(info.isSubagent === undefined ? {} : { isSubagent: info.isSubagent }),
            title: info.title,
            cwd: info.cwd,
            startedAt: info.startedAt,
            lastActivityAt: info.updatedAt,
            state: "unknown",
          });
        }
      }
      const entries = catalog
        .all()
        .filter((entry) => cwd === undefined || entry.cwd === cwd);
      return { catalog, entries, unreadable, own };
    };

    // The sessions niwa runs that work now, for `niwa.host.status`.
    api.summarize(() => ({
      running: api.db.open ? dbCountRunning(api.db.client, bootedAt) : 0,
    }));

    /**
     * Does the indexed belongings table already hold this belonging?
     */
    const belongs = (ref: SessionRef, to: Address): boolean =>
      api.db.open ? dbHasBelonging(api.db.client, ref, to) : false;

    /**
     * A session entry with its persisted goal projection. A session whose goal is active is still
     * working the goal while no turn runs: it is never reported idle.
     */
    const withGoalProjection = (entry: z.output<typeof SessionEntrySchema>): z.output<typeof SessionEntrySchema> => {
      if (entry.goal === undefined) return entry;
      const holds = entry.goal !== null && goalStatusHolds(entry.goal.status);
      const state = entry.state === "idle" && holds ? ("running" as const) : entry.state;
      return { ...entry, goal: entry.goal, state };
    };

    api.action(
      action(sessionList, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input) => {
          const { entries: surveyed, unreadable } = await survey(input.harness, input.cwd, input.managedOnly ?? true);
          const entries = surveyed.filter((entry) => {
            if (input.state !== undefined && entry.state !== input.state) return false;
            if (input.run !== undefined && entry.run !== input.run) return false;
            if (input.since !== undefined && recency(entry) < input.since) return false;
            return true;
          });
          const filterHash = hashCursorFilter({
            harness: input.harness ?? null,
            cwd: input.cwd ?? null,
            managedOnly: input.managedOnly ?? true,
            state: input.state ?? null,
            run: input.run ?? null,
            since: input.since ?? null,
          });
          const { page, hasMore, nextCursor } = pageOf(entries, input.limit ?? SESSION_LIST_DEFAULT, input.cursor, filterHash);
          const projected = page.map((entry) =>
            withGoalProjection(
              projectSessionEntry(entry, {
                includeUsage: input.includeUsage ?? false,
                includeMcpServers: input.includeMcpServers ?? "issues",
                keepZeroUsage: false,
              }),
            ),
          );
          const belongings =
            input.includeBelongings === true && api.db.open
              ? dbBelongingsFor(api.db.client, new Set(page.map((entry) => entry.ref)))
              : [];
          return {
            sessions: projected,
            hint: "Use session.get with id and detail: full for managed metadata. Set managedOnly: false to include native sessions.",
            total: entries.length,
            ...(nextCursor === undefined ? {} : { nextCursor }),
            ...(hasMore ? { hasMore: true as const } : {}),
            ...(belongings.length === 0 ? {} : { belongings }),
            ...(unreadable.length === 0 ? {} : { unreadable }),
          };
        },
      }),
    );

    api.action(
      action(sessionGet, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input) => {
          const ref = refOf(input.id);
          const { catalog } = await survey(sessionOf(ref).harness, undefined, true);
          const entry = catalog.get(ref);
          if (entry?.id === undefined) throw new UnknownId(input.id, "session");
          const full = input.detail === "full";
          const projected = withGoalProjection(
            projectSessionEntry(entry, {
              includeUsage: true,
              includeMcpServers: full ? "all" : "issues",
              keepZeroUsage: full,
            }),
          );
          const belongings = api.db.open ? dbBelongingsFor(api.db.client, new Set([ref])) : [];
          return {
            ...projected,
            id: entry.id,
            ...(projected.goal === undefined ? {} : { goal: projected.goal }),
            ...(belongings.length === 0 ? {} : { belongings }),
          };
        },
      }),
    );

    api.action(
      action(sessionBelong, {
        // The belonging is one fact: the same session and the same address are one record, so a
        // call that was cut off may be made again.
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: async (input, ctx) => {
          const ref = refOf(input.session);
          const to = input.to;
          // The write is skipped when the belonging is already recorded: saying it twice
          // is one fact, not two.
          if (belongs(ref, to)) {
            return { session: ref, to, source: input.source, known: true };
          }
          ctx.db.transaction((tx) => {
            const rec = markSynced(tx.emit(SessionBelongs, { session: ref, to, source: input.source }));
            dbRecordBelonging(tx.client, ref, to, input.source, rec.at);
          });
          return { session: ref, to, source: input.source, known: false };
        },
      }),
    );

    api.action(
      action(sessionRead, {
        // A read changes nothing: it may be made again.
        recovery: "repeat",
        effect: "read",
        world: "local",
        run: async (input) => {
          const id = sessionOf(refOf(input.session));
          return await readTranscript(bindings.find((candidate) => candidate.instance.id === id.harness), id, input);
        },
      }),
    );

    api.action(
      action(sessionSearch, {
        // A search reads and changes nothing: it may be made again.
        recovery: "repeat",
        effect: "read",
        world: "local",
        run: async (input) => {
          if (input.session !== undefined) {
            const id = sessionOf(refOf(input.session));
            return await searchSession(
              bindings.find((candidate) => candidate.instance.id === id.harness),
              id,
              input,
              "session.search",
              input.session,
            );
          }

          // Cross-session search across all readable harnesses (or one filtered harness),
          // enriching matches with managed Niwa session ids and canonical refs when present.
          const managed = api.db.open
            ? dbListSessions(api.db.client, bootedAt, { harness: input.harness, cwd: input.cwd })
            : [];
          const groups = groupReadableBindings(bindings);
          const groupKeyByHarness = new Map<string, string>();
          for (const group of groups) {
            for (const member of group.bindings) groupKeyByHarness.set(member.instance.id, group.key);
          }
          const managedByGroupNative = new Map<string, SessionEntry>();
          for (const entry of managed) {
            const parsed = sessionOf(entry.ref);
            const gk = groupKeyByHarness.get(parsed.harness);
            if (gk !== undefined) {
              const composite = `${gk}\u0000${parsed.native}`;
              if (!managedByGroupNative.has(composite)) managedByGroupNative.set(composite, entry);
            }
          }

          const result = await searchSessions(bindings, input, {
            index: getHistoryIndex(),
            accelerators: getHistoryAccelerators(),
            actionName: "session.search",
            attribute: (storageKey, defaultHarness, native) => {
              const managedEntry = managedByGroupNative.get(`${storageKey}\u0000${native}`);
              if (managedEntry !== undefined) {
                const parsed = sessionOf(managedEntry.ref);
                return {
                  session: parsed,
                  ref: managedEntry.ref,
                  ...(managedEntry.id === undefined ? {} : { sessionId: managedEntry.id }),
                  readHintSession: managedEntry.id ?? managedEntry.ref,
                };
              }
              const id = sessionId(defaultHarness, native);
              const ref = sessionRef(id);
              return {
                session: id,
                ref,
                readHintSession: ref,
              };
            },
          });

          return {
            matches: result.matches.map((match) => ({
              ...match,
              ...(match.sessionId === undefined ? {} : { sessionId: match.sessionId as NiwaSessionId }),
            })),
            ...(result.hasMore ? { hasMore: true as const } : {}),
            ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }),
            ...(result.coverage === undefined ? {} : { coverage: result.coverage }),
            ...(result.unreadable === undefined ? {} : { unreadable: result.unreadable }),
            ...(result.pendingIndex === undefined ? {} : { pendingIndex: result.pendingIndex }),
          };
        },
      }),
    );

    const primaryByKind = new Map<string, string>();
    for (const binding of [...bindings].sort((a, b) => a.instance.id.localeCompare(b.instance.id))) {
      if (!primaryByKind.has(binding.instance.kind)) primaryByKind.set(binding.instance.kind, binding.instance.id);
    }

    const harnessItem = (
      binding: HarnessBinding,
      opts: { readonly includeCapabilities: boolean; readonly includeOptions: boolean; readonly fullDetail: boolean },
    ) => {
      const channels = binding.control?.contextChannels;
      const niwaOnly = binding.instance.sides.control?.tools?.niwaOnly;
      const goalCap = binding.instance.sides.control?.goal === true;
      const minimalCaps =
        niwaOnly === undefined && !goalCap
          ? {}
          : {
              control: {
                ...(goalCap ? { goal: true as const } : {}),
                ...(niwaOnly === undefined ? {} : { tools: { niwaOnly } }),
              },
            };
      const hasOptionsSchema = binding.options !== undefined && (opts.includeOptions || opts.fullDetail);
      const nonEmptyBlock = binding.options !== undefined && binding.options.schema !== NoOptions;
      return {
        name: binding.instance.id,
        kind: binding.instance.kind,
        ...(binding.instance.model === undefined ? {} : { model: binding.instance.model }),
        ...(binding.instance.effort === undefined ? {} : { effort: binding.instance.effort }),
        ...(binding.options !== undefined && (nonEmptyBlock || opts.includeOptions || opts.fullDetail)
          ? { block: binding.options.block }
          : {}),
        root: binding.instance.home,
        ...(primaryByKind.get(binding.instance.kind) === binding.instance.id ? { primary: true as const } : {}),
        capabilities: opts.includeCapabilities || opts.fullDetail ? binding.instance.sides : minimalCaps,
        ...(hasOptionsSchema && binding.options !== undefined
          ? { options: JsonSchemaValue.parse(z.toJSONSchema(binding.options.schema, { io: "input" })) }
          : {}),
        sandbox: {
          inner: binding.confinement?.inner ?? ("none" as const),
          supportsHarnessBox: binding.confinement !== undefined && binding.confinement.inner !== "none",
          ...(binding.confinement?.scope === undefined ? {} : { scope: binding.confinement.scope }),
          ...(opts.fullDetail && binding.confinement?.note !== undefined ? { note: binding.confinement.note } : {}),
        },
        ...(opts.fullDetail && channels !== undefined
          ? {
              contextChannels: {
                turnContext: channels.turnContext,
                emptyStart: channels.emptyStart,
                ...(channels.systemAppend === undefined
                  ? {}
                  : { systemAppend: { start: channels.systemAppend.start, coldResume: channels.systemAppend.coldResume } }),
              },
            }
          : {}),
      };
    };

    api.action(
      action(harnessList, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          const fullDetail = input.detail === "full";
          const includeCapabilities = input.includeCapabilities === true || fullDetail;
          const includeOptions = input.includeOptions === true || fullDetail;
          const filtered = [...bindings]
            .filter((b) => input.kind === undefined || b.instance.kind === input.kind)
            .filter((b) => input.name === undefined || b.instance.id === input.name || b.instance.id.startsWith(input.name))
            .sort((a, b) => a.instance.id.localeCompare(b.instance.id));

          const filterHash = hashCursorFilter({
            kind: input.kind ?? null,
            name: input.name ?? null,
            includeCapabilities,
            includeOptions,
            detail: input.detail ?? null,
          });
          const afterName =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, {
                  action: "harness.list",
                  filterHash,
                  keySchema: NameCursorKeySchema,
                }).key.name;

          const start =
            afterName === undefined
              ? 0
              : (() => {
                  const idx = filtered.findIndex((b) => b.instance.id.localeCompare(afterName) > 0);
                  return idx < 0 ? filtered.length : idx;
                })();
          const limit = input.limit ?? DEFAULT_HARNESS_LIST_LIMIT;
          const page = filtered.slice(start, start + limit);
          const hasMore = start + limit < filtered.length;
          const last = page.at(-1);
          const nextCursor =
            hasMore && last !== undefined
              ? encodeCursor({ a: "harness.list", f: filterHash, k: { name: last.instance.id } })
              : undefined;

          return {
            items: page.map((binding) => harnessItem(binding, { includeCapabilities, includeOptions, fullDetail })),
            total: filtered.length,
            ...(hasMore ? { hasMore: true as const } : {}),
            ...(nextCursor === undefined ? {} : { nextCursor }),
          };
        },
      }),
    );

    api.action(
      action(harnessGet, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          const binding = bindings.find((one) => one.instance.id === input.name);
          if (binding === undefined) throw new Error(`harness "${input.name}" is not known: harness.list names the harnesses`);
          const fullDetail = input.detail === "full";
          const item = harnessItem(binding, { includeCapabilities: true, includeOptions: true, fullDetail });
          return {
            ...item,
            capabilities: binding.instance.sides,
            machine: binding.instance.machine,
          };
        },
      }),
    );

    const modelCatalog = new ModelCatalog();
    api.service(() => {
      for (const binding of bindings) void modelCatalog.refresh(binding);
      return () => {};
    });

    api.action(action(harnessModelsRefresh, {
      recovery: "repeat",
      effect: "write",
      world: "local",
      run: async ({ harness }) => {
        const binding = bindings.find(one => one.instance.id === harness);
        if (!binding) throw new ValidationError(`harness "${harness}" is not known`);
        await modelCatalog.refresh(binding);
        const { models, updatedAt, lastError } = modelCatalog.read(binding);
        return { harness, total: models.length, updatedAt, lastError };
      },
    }));

    api.action(
      action(harnessModels, {
        recovery: "repeat",
        effect: "read",
        world: "local",
        run: async (input) => {
          const binding = bindings.find((one) => one.instance.id === input.harness);
          if (binding === undefined) throw new Error(`harness "${input.harness}" is not known: harness.list names the harnesses`);
          const filterHash = hashCursorFilter({
            harness: input.harness,
            provider: input.provider ?? null,
            query: input.query ?? null,
          });
          const offset =
            input.cursor === undefined
              ? 0
              : decodeCursor(input.cursor, {
                  action: "harness.models",
                  filterHash,
                  keySchema: OffsetCursorKeySchema,
                }).key.offset;
          const limit = input.limit ?? DEFAULT_HARNESS_MODELS_LIMIT;

          const { models: rawModels, source, updatedAt, lastError, refreshing } = modelCatalog.read(binding);
          const wantProvider = input.provider?.toLowerCase();
          const wantQuery = input.query?.toLowerCase();
          const filtered = sortModels(
            rawModels
              .filter((model) => wantProvider === undefined || (model.provider ?? "").toLowerCase() === wantProvider)
              .filter(
                (model) =>
                  wantQuery === undefined ||
                  model.id.toLowerCase().includes(wantQuery) ||
                  (model.name ?? "").toLowerCase().includes(wantQuery),
              ),
          );

          const slice = filtered.slice(offset, offset + limit).map((model) => projectModel(model, true));
          const hasMore = offset + limit < filtered.length;
          const nextCursor = hasMore
            ? encodeCursor({ a: "harness.models", f: filterHash, k: { offset: offset + limit } })
            : undefined;

          return {
            harness: binding.instance.id,
            models: slice,
            source,
            updatedAt,
            lastError,
            ...(refreshing ? { refreshing } : {}),
            ...(hasMore ? { hasMore: true as const } : {}),
            ...(nextCursor === undefined ? {} : { nextCursor }),
          };
        },
      }),
    );

    api.action(
      action(sessionOverview, {
        recovery: "repeat",
        effect: "read",
        world: "local",
        idempotent: true,
        run: async (input) => {
          const fullDetail = input.detail === "full";
          const includeModels = input.includeModels ?? false;
          const modelsPerHarness = input.modelsPerHarness ?? DEFAULT_OVERVIEW_MODELS_LIMIT;

          const selectedSet = input.harnesses === undefined ? undefined : new Set(input.harnesses);
          if (selectedSet !== undefined) {
            const known = new Set(bindings.map((b) => String(b.instance.id)));
            const unknown = [...selectedSet].filter((name) => !known.has(name));
            if (unknown.length > 0) {
              const available = [...known].sort().join(", ");
              throw new ValidationError(
                `unknown harness${unknown.length === 1 ? "" : "es"}: ${unknown.join(", ")}${available.length > 0 ? ` (available: ${available})` : ""}`,
              );
            }
          }

          const selectedBindings = [...bindings]
            .filter((b) => selectedSet === undefined || selectedSet.has(String(b.instance.id)))
            .sort((a, b) => a.instance.id.localeCompare(b.instance.id));

          const harnesses = await Promise.all(
            selectedBindings.map(async (binding) => {
              const controlSide = binding.instance.sides.control;
              const readingSide = binding.instance.sides.reading;
              const nonEmptyBlock = binding.options !== undefined && binding.options.schema !== NoOptions;
              const toolsSummary: Array<"niwa-only" | "allow"> = [];
              if (controlSide?.tools?.niwaOnly === true) toolsSummary.push("niwa-only");
              if (controlSide?.tools?.allow === true) toolsSummary.push("allow");
              const attachmentsSummary: Array<"image" | "file"> = [];
              if (controlSide?.attachments?.image === true) attachmentsSummary.push("image");
              if (controlSide?.attachments?.file === true) attachmentsSummary.push("file");

              const defaultMode =
                controlSide !== undefined && controlSide.launch.modes.length > 0
                  ? modeOf(undefined, undefined, controlSide.launch)
                  : undefined;

              const { models, source, updatedAt, lastError, refreshing } = modelCatalog.read(binding);
              const modelFields = binding.control === undefined ? {} : {
                modelsTotal: models.length,
                modelsSource: source,
                modelsUpdatedAt: updatedAt,
                modelsError: lastError,
                ...(refreshing ? { refreshing } : {}),
                ...(includeModels && (models.length || (!refreshing && !lastError))
                  ? { models: sortModels(models).slice(0, modelsPerHarness).map(model => projectModel(model, fullDetail)) }
                  : {}),
              };

              return {
                name: binding.instance.id,
                kind: binding.instance.kind,
                ...(primaryByKind.get(binding.instance.kind) === binding.instance.id ? { primary: true as const } : {}),
                ...(binding.instance.model === undefined ? {} : { model: binding.instance.model }),
                ...(binding.instance.effort === undefined ? {} : { effort: binding.instance.effort }),
                ...(defaultMode === undefined ? {} : { mode: defaultMode }),
                ...(binding.options !== undefined && (nonEmptyBlock || fullDetail) ? { block: binding.options.block } : {}),
                ...(fullDetail ? { root: binding.instance.home } : {}),
                ...(readingSide?.list || readingSide?.read ? { reading: true as const } : {}),
                ...(controlSide === undefined
                  ? {}
                  : {
                      control: {
                        start: controlSide.start,
                        resume: controlSide.resume,
                        send: controlSide.send,
                        interrupt: controlSide.interrupt,
                        structuredOutput: controlSide.structuredOutput,
                        model: controlSide.launch.model,
                        ...(controlSide.launch.effort.length > 0 ? { effort: [...controlSide.launch.effort] } : {}),
                        ...(controlSide.launch.modes.length > 0 ? { modes: [...controlSide.launch.modes] } : {}),
                        ...(toolsSummary.length > 0 ? { tools: toolsSummary } : {}),
                        ...(attachmentsSummary.length > 0 ? { attachments: attachmentsSummary } : {}),
                        ...(controlSide.delegation === true ? { delegation: true as const } : {}),
                        ...(controlSide.compact === true ? { compact: true as const } : {}),
                        ...(controlSide.fork === true ? { fork: true as const } : {}),
                        ...(controlSide.goal === true ? { goal: true as const } : {}),
                      },
                    }),
                sandbox: {
                  inner: binding.confinement?.inner ?? ("none" as const),
                  supportsHarnessBox: binding.confinement !== undefined && binding.confinement.inner !== "none",
                  ...(fullDetail && binding.confinement?.scope !== undefined ? { scope: binding.confinement.scope } : {}),
                  ...(fullDetail && binding.confinement?.note !== undefined ? { note: binding.confinement.note } : {}),
                },
                ...modelFields,
              };
            }),
          );

          const allProfiles = boxes.describe().slice().sort((a, b) => a.name.localeCompare(b.name));
          const hostProfiles: string[] = [];
          const hostOverrides: string[] = [];
          const builtInProfiles: string[] = [];
          const sensitiveProfiles: string[] = [];
          for (const entry of allProfiles) {
            if (entry.source === "host") hostProfiles.push(entry.name);
            else if (entry.source === "host-override") hostOverrides.push(entry.name);
            else builtInProfiles.push(entry.name);
            if (entry.sensitive) sensitiveProfiles.push(entry.name);
          }

          const filteredByHarness = Object.entries(boxByHarness).filter(
            ([name]) => selectedSet === undefined || selectedSet.has(name),
          );
          const defaultByHarness =
            filteredByHarness.length === 0
              ? undefined
              : Object.fromEntries(filteredByHarness.map(([name, value]) => [name, cloneBoxDefault(value)]));

          const counts = api.db.open
            ? dbSessionOverview(api.db.client, bootedAt, input.harnesses, DEFAULT_OVERVIEW_RUNNING_LIMIT)
            : { running: 0, idle: 0, active: [] };
          const active = counts.active
            .flatMap((entry) =>
              entry.id === undefined
                ? []
                : [
                    {
                      id: entry.id,
                      harness: sessionOf(entry.ref).harness,
                      ...(entry.model === undefined ? {} : { model: entry.model }),
                      ...(entry.cwd === undefined ? {} : { cwd: entry.cwd }),
                      ...(entry.run === undefined ? {} : { run: entry.run }),
                    },
                  ],
            );

          return {
            harnesses,
            profiles: [...profiles]
              .filter(([, p]) => !selectedSet || selectedSet.has(p.harness))
              .map(([name, { harness, description, vendor, model, effort }]) => ({
                name,
                harness,
                description,
                vendor,
                ...(fullDetail && model !== undefined ? { model } : {}),
                ...(fullDetail && effort !== undefined ? { effort } : {}),
              })),
            hint: "Use harness.models for all cached models or session.overview with includeModels: true.",
            box: {
              adapter: defaultAdapterName(),
              defaultBox: cloneBoxDefault(boxDefault),
              ...(defaultByHarness === undefined ? {} : { defaultByHarness }),
              builtins: ["project", "toolchains"] as Array<"project" | "toolchains">,
              profiles: {
                ...(hostProfiles.length > 0 ? { host: hostProfiles } : {}),
                ...(hostOverrides.length > 0 ? { hostOverride: hostOverrides } : {}),
                builtIn: builtInProfiles,
                ...(sensitiveProfiles.length > 0 ? { sensitive: sensitiveProfiles } : {}),
              },
              ...(fullDetail
                ? {
                    profileDetails: allProfiles.map((entry) => ({
                      name: entry.name,
                      source: entry.source,
                      ...(entry.sensitive ? { sensitive: true } : {}),
                      ...(entry.use.length > 0 ? { use: [...entry.use] } : {}),
                    })),
                  }
                : {}),
            },
            sessions: {
              running: counts.running,
              idle: counts.idle,
              ...(active.length > 0 ? { active } : {}),
            },
          };
        },
      }),
    );

    api.action(
      action(sessionDelegationGet, {
        recovery: "repeat",
        effect: "read",
        world: "local",
        run: async (input, ctx) => {
          const { ref, id, delegation } = delegationOf(input.session, ctx.caller);
          const filterHash = hashCursorFilter({ session: ref });
          const offset =
            input.cursor === undefined
              ? 0
              : decodeCursor(input.cursor, {
                  action: "session.delegation.get",
                  filterHash,
                  keySchema: OffsetCursorKeySchema,
                }).key.offset;
          const limit = input.limit ?? DEFAULT_DELEGATION_LIMIT;
          const result = await delegation.get(id);
          const allMembers = result.snapshot.members;
          const pageMembers = allMembers.slice(offset, offset + limit);
          const hasMore = offset + limit < allMembers.length;
          const nextCursor = hasMore
            ? encodeCursor({ a: "session.delegation.get", f: filterHash, k: { offset: offset + limit } })
            : undefined;
          return {
            snapshot: {
              ...result.snapshot,
              members: pageMembers,
            },
            totalMembers: allMembers.length,
            ...(hasMore ? { hasMore: true as const } : {}),
            ...(nextCursor === undefined ? {} : { nextCursor }),
          };
        },
      }),
    );

    api.action(
      action(sessionDelegationStop, {
        recovery: "repeat",
        effect: "write",
        world: "local",
        run: async (input, ctx) => {
          const { ref, id, delegation } = delegationOf(input.session, ctx.caller);
          checkActiveControl(ref, ctx.caller);
          const limit = input.limit ?? DEFAULT_DELEGATION_LIMIT;
          const filterHash = hashCursorFilter({ session: ref, targetSessionId: input.targetSessionId ?? null });

          if (input.cursor !== undefined) {
            const decoded = decodeCursor(input.cursor, {
              action: "session.delegation.stop",
              filterHash,
              keySchema: StopReceiptCursorKeySchema,
            }).key;
            const cached = delegationStopReceipts.get(decoded.id);
            if (cached === undefined) {
              throw new ValidationError("the delegation stop receipt cursor has expired or is unknown");
            }
            const pageStopped = cached.stoppedSessionIds.slice(decoded.offset, decoded.offset + limit);
            const hasMore = decoded.offset + limit < cached.stoppedSessionIds.length;
            const nextCursor = hasMore
              ? encodeCursor({
                  a: "session.delegation.stop",
                  f: filterHash,
                  k: { id: decoded.id, offset: decoded.offset + limit },
                })
              : undefined;
            return {
              receipt: {
                ...(cached.schemaVersion === undefined ? {} : { schemaVersion: cached.schemaVersion }),
                rootSessionId: cached.rootSessionId,
                ...(cached.targetSessionId === undefined ? {} : { targetSessionId: cached.targetSessionId }),
                stoppedSessionIds: [...pageStopped],
                stoppedCount: cached.stoppedSessionIds.length,
                failedSessionIds: [...cached.failedSessionIds],
                ...(hasMore ? { hasMore: true as const } : {}),
                ...(nextCursor === undefined ? {} : { nextCursor }),
              },
            };
          }

          if (ended(ref)) throw new SessionRefusal("ended-session", "the session has ended");
          const result = await delegation.stop(
            id,
            input.targetSessionId === undefined ? undefined : { targetSessionId: input.targetSessionId },
          );
          const fullStopped = result.receipt.stoppedSessionIds;
          const pageStopped = fullStopped.slice(0, limit);
          const hasMore = limit < fullStopped.length;
          let nextCursor: string | undefined;
          if (hasMore) {
            const receiptId = randomUUID();
            if (delegationStopReceipts.size >= MAX_STOP_RECEIPTS) {
              const oldest = delegationStopReceipts.keys().next().value;
              if (oldest !== undefined) delegationStopReceipts.delete(oldest);
            }
            delegationStopReceipts.set(receiptId, {
              ...(result.receipt.schemaVersion === undefined ? {} : { schemaVersion: result.receipt.schemaVersion }),
              rootSessionId: result.receipt.rootSessionId,
              ...(result.receipt.targetSessionId === undefined ? {} : { targetSessionId: result.receipt.targetSessionId }),
              stoppedSessionIds: [...fullStopped],
              failedSessionIds: [...result.receipt.failedSessionIds],
            });
            nextCursor = encodeCursor({
              a: "session.delegation.stop",
              f: filterHash,
              k: { id: receiptId, offset: limit },
            });
          }
          return {
            receipt: {
              ...result.receipt,
              stoppedSessionIds: [...pageStopped],
              stoppedCount: fullStopped.length,
              failedSessionIds: [...result.receipt.failedSessionIds],
              ...(hasMore ? { hasMore: true as const } : {}),
              ...(nextCursor === undefined ? {} : { nextCursor }),
            },
          };
        },
      }),
    );

    api.action(
      action(sessionDelegationMessage, {
        recovery: "do-not-repeat",
        effect: "write",
        world: "local",
        run: async (input, ctx) => {
          const { ref, id, delegation } = delegationOf(input.session, ctx.caller);
          checkActiveControl(ref, ctx.caller);
          if (ended(ref)) throw new SessionRefusal("ended-session", "the session has ended");
          return await delegation.message(id, {
            targetSessionId: input.targetSessionId,
            text: input.text,
            ...(input.clientRequestId === undefined ? {} : { clientRequestId: input.clientRequestId }),
          });
        },
      }),
    );

    api.action(
      action(sessionDelegationTranscript, {
        recovery: "repeat",
        effect: "read",
        world: "local",
        run: async (input, ctx) => {
          const { id, delegation } = delegationOf(input.session, ctx.caller);
          return await delegation.transcript(id, {
            targetSessionId: input.targetSessionId,
            limit: input.limit ?? DEFAULT_DELEGATION_LIMIT,
            ...(input.before === undefined ? {} : { before: input.before }),
          });
        },
      }),
    );

    api.action(
      action(sessionRunning, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input) => {
          const limit = input.limit ?? DEFAULT_RUNNING_LIMIT;
          const sideLimit = input.all === true ? Math.max(limit + 1, Math.min(limit * 2 + 1, limit + 50)) : undefined;
          const { entries, unreadable, own } = await survey(input.harness, undefined, input.all !== true, sideLimit);
          const shown = entries.filter((entry) => input.all === true || own.has(entry.ref));
          const latestFirst = (state: SessionEntry["state"]): SessionEntry[] =>
            shown.filter((entry) => entry.state === state).sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
          const running = latestFirst("running");
          const unknown = latestFirst("unknown");
          const takeRunning = running.slice(0, limit);
          const remaining = Math.max(0, limit - takeRunning.length);
          const takeUnknown = unknown.slice(0, remaining);
          const omitted = (running.length - takeRunning.length) + (unknown.length - takeUnknown.length);
          return {
            running: takeRunning.map(runningLine),
            ...(takeUnknown.length === 0 ? {} : { unknown: takeUnknown.map(runningLine) }),
            ...(omitted === 0 ? {} : { omitted }),
            ...(unreadable.length === 0 ? {} : { unreadable }),
          };
        },
      }),
    );

    /**
     * The token of a session that is being started or resumed.
     *
     * The session is the principal and its mark names it: the session has no name until the
     * harness gives it one, and the mark is what the pairing records. The token carries what the
     * session sees, so the core refuses every call outside it, and it is the one thing the
     * session's process is given.
     */
    const tokenFor = (mark: string, rules: Grant, parent: Caller, fenced = false): Token =>
      api.issueToken("session", mark, { grant: rules, parent, ...(fenced ? { mcpTurnFence: "required" } : {}) });

    const mcpTransportFor = (mark: string, parent: Caller): Token =>
      api.issueToken("session", mark, { parent, mcpTurnFence: "transport" });

    const requireMcpTurnTransport = (harness: string, actions: readonly string[]): void => {
      if (instanceOf(bindings, harness).kind !== "pi" || options.niwaMcp === undefined || actions.length === 0) {
        throw new SessionRefusal("mcp-turn-transport-unavailable", "Protected MCP requires a managed Pi session with a configured Niwa MCP server");
      }
    };

    const resolveBoxChoice = (
      harness: string,
      request: SessionBoxInput | undefined,
      parentDefaults?: BoxAccessInput | BoxAccess,
    ): { readonly mode: "plain" } | { readonly mode: "harness" } | { readonly mode: "outer"; readonly request: BoxAccessInput | undefined; readonly defaults: BoxAccessInput | BoxAccess } => {
      if (request === false) return { mode: "plain" };
      if (request === "harness") return { mode: "harness" };
      const harnessDefault = defaultBoxFor(harness);
      if (request !== undefined) {
        return {
          mode: "outer",
          request,
          defaults: parentDefaults ?? (typeof harnessDefault === "object" ? harnessDefault : outerBoxFallback),
        };
      }
      if (parentDefaults !== undefined) return { mode: "outer", request: undefined, defaults: parentDefaults };
      if (harnessDefault === "harness") return { mode: "harness" };
      return { mode: "outer", request: undefined, defaults: harnessDefault };
    };

    const requirePlainChild = (request: SessionBoxInput | undefined, caller: Caller): void => {
      if (request !== false) return;
      const journal = api.journal?.();
      if (caller.kind !== "client" || caller.principal === undefined || journal === undefined ||
          !plainWorkflow(journal, caller.principal)) {
        throw new SessionRefusal("box-refused", "box: false requires a plain workflow with no boxed parent");
      }
      if (heldRule(api.rights(caller), PLAIN_CHILD_RULE) === undefined) {
        throw new SessionRefusal("box-refused", `box: false requires ${PLAIN_CHILD_RULE}`);
      }
    };

    const requireHarnessBox = (choice: ReturnType<typeof resolveBoxChoice>, caller: Caller): void => {
      if (choice.mode !== "harness") return;
      if (heldRule(api.rights(caller), HARNESS_BOX_RULE) === undefined) {
        throw new SessionRefusal("box-refused", `box: "harness" requires ${HARNESS_BOX_RULE}`);
      }
    };

    /**
     * The posture of a session's process: what its kind makes of its own sandbox and approvals in
     * this confinement. A kind that declares nothing keeps its own behaviour. Refused here, before
     * anything is made: a kind that cannot be launched so, and a box with a sandbox nested in it,
     * which the platform refuses with an `EPERM` on every command.
     */
    const postureOf = (harness: string, mode: SessionMode | undefined, confinement: Confinement): Posture => {
      const binding = bindings.find((one) => one.instance.id === harness);
      if (binding === undefined) {
        // Unboxed (plain), an unknown kind keeps its old path: the start reports it where it always did.
        if (!confinement.boxed && confinement.inner !== "required") {
          return resolvePosture(undefined, { mode: mode ?? "auto", confinement, home: "" }) as Posture;
        }
        throw new Error(`harness "${harness}" is not known`);
      }
      const effective = modeOf(mode, undefined, binding.instance.sides.control?.launch ?? { model: false, effort: [], modes: [] });
      const resolved = resolvePosture(binding.confinement, { mode: effective, confinement, home: binding.instance.home });
      if ("refuse" in resolved) throw new SessionRefusal("confinement-refused", `${harness} cannot be launched in this box: ${resolved.refuse}`);
      if (confinement.boxed && resolved.inner === "on") {
        throw new SessionRefusal("nested-sandbox", `${harness} would run its own sandbox inside the box: the posture must turn it off`);
      }
      if (!confinement.boxed && confinement.inner === "required" && resolved.inner !== "on") {
        throw new SessionRefusal("confinement-refused", `${harness} did not enable its own OS sandbox for box: "harness"`);
      }
      return resolved;
    };

    const launchSandboxName = (launch: Launch): string =>
      launch.boxed !== undefined
        ? sandboxNameOf(launch.boxed.box.sandbox)
        : launch.posture.enforcedBy.reach === "harness"
          ? "harness"
          : "unboxed";

    /**
     * The launch of a session: the tools its grant allows, and its box. The box is the host's
     * default, what the start asks for, and the installation's profile, with a temp directory of
     * its own and the host's socket; what goes beyond the default is held to the caller's grant. A
     * box that cannot be had stops the start with every reason: this runs before a mark, a token
     * or a process exists.
     */
    const launchFor = async (rules: Grant, cwd: string | undefined, harness: string, request: SessionBoxInput | undefined, caller: Caller, defaults?: BoxAccessInput | BoxAccess, mode?: SessionMode, actions: readonly string[] = []): Promise<Launch> => {
      const tools = toolsOfGrant(rules);
      const choice = resolveBoxChoice(harness, request, defaults);
      if (choice.mode === "plain") return { tools, posture: postureOf(harness, mode, UNBOXED) };
      if (choice.mode === "harness") return { tools, posture: postureOf(harness, mode, HARNESS_BOX) };
      const serverProfiles = serverProfilesOf(actions);
      const adapter = sandboxOf(boxes.adapter ?? "srt");
      const temp = realpathSync(mkdtempSync(join(tmpdir(), "niwa-box-")));
      const rights = api.rights(caller);
      try {
        let extraGrants: { readonly read?: readonly string[]; readonly write?: readonly string[]; readonly from?: string } | undefined;
        try {
          extraGrants = cwd === undefined ? undefined : options.grantsFor?.(api, cwd);
        } catch (error) {
          throw error instanceof BoxRefused ? error : new BoxRefused([{ code: "not-granted", message: error instanceof Error ? error.message : String(error) }]);
        }
        const grantOrigin = extraGrants?.from ?? "repository";
        const external = adapter.name === "nono" && extraGrants === undefined &&
          bindings.some(({ instance }) => instance.id === harness && instance.kind === "ncode")
          ? options.linkedCheckoutReads : undefined;
        const plan = boxes.plan({
          ...(external === undefined ? {} : {
            linkedProject: {
              reads: external,
              owners: bindings.filter(({ instance }) => instance.kind === "codex").map(({ instance }) => instance.id),
            },
          }),
          cwd: cwd ?? process.cwd(),
          ...(cwd === undefined ? { noProject: "the session names no working directory" } : {}),
          defaults: choice.defaults,
          request: choice.request,
          owner: harness,
          profiles: serverProfiles,
          sessionTemp: temp,
          reads: (extraGrants?.read ?? []).map((path) => ({ path, from: grantOrigin, when: "reads-cwd" as const })),
          writes: [{ path: temp, from: "temp" }, ...(extraGrants?.write ?? []).map((path) => ({ path, from: grantOrigin, when: "writes-cwd" as const }))],
          closed: [...closedPlacesOf(api.home()), api.secrets.dir].map((path) => ({ path, from: "niwa" })),
          network: true,
        });
        const admitted = admit(plan, adapter, (needed) => heldRule(rights, needed), { sockets: [api.socket()] });
        await requireSandbox(adapter);
        // The kind says what its own sandbox becomes in this box; a launch that would nest one never starts.
        const confinement = confinementOf(adapter, admitted.manifest, temp);
        const posture = postureOf(harness, mode, confinement);
        const extraDirs = extraBoxDirs(plan);
        return {
          tools,
          posture,
          boxed: {
            box: { sandbox: adapter, spec: admitted.spec, ...(extraDirs.length > 0 ? { extraDirs } : {}) },
            plan,
            rules: admitted.rules,
            temp,
            posture,
          },
        };
      } catch (error) {
        rmSync(temp, { recursive: true, force: true });
        if (error instanceof BoxRefused) throw new SessionRefusal("box-refused", error.message);
        throw error;
      }
    };

    /** The launch as the control side takes it: the box carries the mark its manifest is recorded under. */
    const launchOptions = (launch: Launch | undefined, mark: string) =>
      launch === undefined
        ? {}
        : {
          ...(launch.tools === undefined ? {} : { tools: launch.tools }),
          posture: launch.posture,
          ...(launch.boxed === undefined ? {} : { box: { ...launch.boxed.box, mark } }),
        };

    /** What the process of a launch is given besides its token: its own temp directory. */
    const withPreparedBox = (launch: Launch | undefined, prepared: PreparedContext | undefined): Launch | undefined =>
      launch?.boxed === undefined || prepared?.request === undefined
        ? launch : { ...launch, boxed: { ...launch.boxed, box: prepared.request } };

    const launchEnv = (launch: Launch | undefined): Record<string, string> =>
      launch?.boxed === undefined ? {} : { TMPDIR: launch.boxed.temp };

    /**
     * Runs the launch of a session whose process is born in a box, with the manifest of that box
     * written to the journal by the action that launches it, before the process starts.
     */
    const recording = async <T>(mark: string, harness: string, launch: Launch | undefined, ctx: ActionContext, work: () => Promise<T>): Promise<T> => {
      const boxed = launch?.boxed;
      if (boxed === undefined) return await work();
      boxManifests.set(mark, async (made, argv) => {
        const recorded = {
          mark, harness, ...boxManifest(boxed.plan, boxed.rules, made),
          ...(argv === undefined ? {} : { argv: [...argv] }),
          posture: { inner: boxed.posture.inner, approval: boxed.posture.approval, enforcedBy: boxed.posture.enforcedBy },
        };
        await ctx.emit(SessionBoxManifest, recorded);
        boxViews.set(mark, recorded);
        for (const old of boxViews.keys()) {
          if (boxViews.size <= MAX_BOX_VIEWS) break;
          boxViews.delete(old);
        }
      });
      try {
        const done = await work();
        boxViews.delete(mark);
        return done;
      } finally {
        boxManifests.delete(mark);
      }
    };

    /**
     * The grant of a session: what the caller asked for, narrowed to what the caller has, and what
     * the module gives every session for itself.
     *
     * Asking for more than the caller has creates no session and answers with the masks refused.
     * The answering action is added to the request by the module for every session that cannot
     * answer natively, so it is not compared with the caller's rights. When the request names no
     * tool, the caller's `tool:` rules are taken: a child is never wider than a limited caller, and
     * an unlimited caller's child stays as it asked.
     */
    const grantOfSession = (caller: Caller, requested: VisibleActionsInput | undefined, visible: VisibleActions): Grant => {
      // The answering action is the module's to give, whoever asked for it.
      const asked = (requested?.actions ?? []).filter((spec) => {
        const entry = rule(spec);
        return entry.verb !== "call" || String(entry.name) !== SUBMIT_ANSWER_ACTION;
      });
      const narrowed = api.narrow(caller, [...asked, ...inheritedLaunch(api.rights(caller), asked)]);
      if ("refused" in narrowed) {
        throw new SessionRefusal(
          "wider-than-caller",
          `the caller does not have ${narrowed.refused.join(", ")}: a session it starts cannot see more than it does`,
        );
      }
      const own = [...visible.actions.filter((name) => name === SUBMIT_ANSWER_ACTION), sessionOpenQuestions.name, accessMine];
      return grant([...specsOf(narrowed.rules), ...own]);
    };

    /** The session a mark names: O(1) primary-key lookup in `session_marks`. */
    const sessionOfMark = (mark: string): SessionRef | undefined =>
      api.db.open ? dbSessionOfMark(api.db.client, mark) : undefined;

    sessionOfClientMark = sessionOfMark;
    const ended = (ref: SessionRef): boolean =>
      api.db.open ? dbGetSession(api.db.client, ref, bootedAt)?.state === "ended" : false;

    const HANDOFF_GRANT_REASON = "session handed off to another run";
    const FAILED_LAUNCH_GRANT_REASON = "cold launch failed before attach";

    const lastMarkRowOf = (ref: SessionRef) =>
      api.journal?.()?.find({ type: SessionMarked.name, field: "session", equals: ref }).at(-1);

    const lastTransferRowOf = (ref: SessionRef) =>
      api.journal?.()?.find({ type: SessionTransferred.name, field: "session", equals: ref }).at(-1);

    const sessionGrantCloseRows = (mark: string) =>
      (api.journal?.()?.find({ type: AccessClosed.name, field: "principal.id", equals: mark }) ?? [])
        .map((row) => AccessClosed.schema.parse(row.data))
        .filter((data) => data.principal.kind === "session");

    const sessionGrantClosed = (mark: string): boolean => sessionGrantCloseRows(mark).length > 0;

    const sessionGrantClosedInternally = (mark: string): boolean =>
      sessionGrantCloseRows(mark).some(
        (data) => data.reason === HANDOFF_GRANT_REASON || data.reason === FAILED_LAUNCH_GRANT_REASON,
      );

    const runGrantClosed = (runId: string): boolean => (api.journal?.()?.find({
      type: AccessClosed.name, field: "principal.id", equals: runId,
    }) ?? []).some((row) => AccessClosed.schema.parse(row.data).principal.kind === "run");

    const closeOpenSessionGrants = async (ref: SessionRef, reason: string, exceptMark?: string): Promise<void> => {
      const marks = api.db.open
        ? dbMarksOfSession(api.db.client, ref).map((entry) => entry.mark)
        : (api.journal?.()?.find({ type: SessionMarked.name, field: "session", equals: ref }) ?? []).flatMap((row) => {
            const parsed = SessionMarked.schema.safeParse(row.data);
            return parsed.success ? [parsed.data.mark] : [];
          });
      for (const mark of new Set(marks)) {
        if (mark === exceptMark || sessionGrantClosed(mark)) continue;
        await api.call(actionName("access.grant.close"), {
          principal: principalOf("session", mark),
          reason,
        }).catch(() => undefined);
      }
      if (api.db.open) {
        api.db.transaction((tx) => {
          dbDeactivateMarks(tx.client, ref, exceptMark);
        });
      }
    };

    const isActiveMarkBeforeTransfer = (session: SessionRef, mark: string): boolean => {
      const lastMark = lastMarkRowOf(session);
      if (lastMark === undefined) return false;
      const parsed = SessionMarked.schema.safeParse(lastMark.data);
      if (!parsed.success || parsed.data.mark !== mark) return false;
      const lastTransfer = lastTransferRowOf(session);
      if (lastTransfer !== undefined && lastTransfer.seq > lastMark.seq) return false;
      return true;
    };

    // A close and the first mark can arrive in either order. The second record
    // always observes the first, including when a host replays its handlers.
    api.on(SessionMarked, { id: "check-mark-lifetime", concurrency: Infinity }, async ({ session, mark }, ctx) => {
      if (sessionGrantClosed(mark)) {
        if (!sessionGrantClosedInternally(mark) && isActiveMarkBeforeTransfer(session, mark)) {
          await ctx.call(sessionEnd, { session, reason: "its grant was closed", mark });
        }
      } else if (ended(session)) {
        await ctx.outcome(actionName("access.grant.close"), { principal: principalOf("session", mark), reason: "the session ended" });
      }
    });
    api.on(SessionEnded, { id: "close-run-session-grants", concurrency: Infinity }, async ({ session }, ctx, end) => {
      for (const row of api.journal?.()?.find({ type: SessionMarked.name, field: "session", equals: session }) ?? []) {
        const { mark } = SessionMarked.schema.parse(row.data);
        if (row.seq < end.seq && !sessionGrantClosed(mark)) {
          await ctx.outcome(actionName("access.grant.close"), {
            principal: principalOf("session", mark),
            reason: "the session ended",
          });
        }
      }
    });
    api.on(Compacted, { id: "bridge-insert-compacted", concurrency: Infinity }, async ({ session, summary }) => {
      if (summary === undefined || summary.trim().length === 0) return;
      const ref = sessionRef(session);
      const existing = api.journal?.()?.find({ type: SessionCompacted.name, field: "session", equals: ref }) ?? [];
      if (existing.some((row) => SessionCompacted.schema.safeParse(row.data).data?.summary === summary)) return;
      await api.emit(SessionCompacted, { session: ref, summary });
    });

    /** The persisted metadata of a session from the indexed `sessions` table. */
    const startedOf = (ref: SessionRef) =>
      api.db.open ? dbGetSession(api.db.client, ref, bootedAt) : undefined;

    const mcpTurnProtected = (id: NiwaSessionId): boolean =>
      (api.journal?.()?.find({ type: SessionMcpTurnProtected.name, field: "sessionId", equals: id }).length ?? 0) > 0;
    const turnSession = (row: ReturnType<typeof startedOf>) => row === undefined ? undefined : {
      id: row.id,
      mark: row.grantMark ?? "",
      protected: mcpTurnProtected(row.id),
      ended: row.state === "ended",
    };
    api.offer(MCP_TURN_SESSIONS, {
      byId(id) {
        const parsed = NiwaSessionIdSchema.safeParse(id);
        return parsed.success && api.db.open ? turnSession(dbGetSessionById(api.db.client, parsed.data, bootedAt)) : undefined;
      },
      byMark(mark) {
        const ref = sessionOfMark(mark);
        return ref === undefined ? undefined : turnSession(startedOf(ref));
      },
    });

    const checkActiveControl = (ref: SessionRef, caller: Caller): void => {
      authorizeControl(ref, caller);
    };

    /**
     * The last send of a session under an operation id, from the journal: the digest of its message,
     * and its outcome once it was settled. A send that has no outcome was cut off while it went.
     */
    type TrackedSend = NonNullable<z.output<typeof SessionInputSettled.schema>["track"]>;
    const acceptedTurns = (ref: SessionRef) =>
      (api.journal?.()?.find({ type: SessionInputSettled.name, field: "session", equals: ref }) ?? []).flatMap((row) => {
        const data = SessionInputSettled.schema.parse(row.data);
        return data.outcome.status === "accepted" && data.outcome.receipt.turn !== undefined
          ? [{ turn: data.outcome.receipt.turn, operation: data.operation, track: data.track }]
          : [];
      });
    /** The accepted input that made a turn of a session: the tracked one, should more than one name it. */
    const turnOwner = (ref: SessionRef, turn: number) => {
      const owners = acceptedTurns(ref).filter((input) => input.turn === turn);
      return owners.find((input) => input.track !== undefined) ?? owners[0];
    };
    const trackedTurn = (ref: SessionRef, turn: number) => turnOwner(ref, turn)?.track;

    /** The tracked sends of a session that were handed to its harness and answered no receipt yet. */
    const unanswered = (ref: SessionRef): Set<string> =>
      new Set([...pendingTracked.get(ref) ?? []].map((pending) => pending.operation));
    /**
     * What is going in a session: the turns its harness accepted that niwa wrote no end for, and
     * the tracked inputs it was handed that answered no receipt yet — a send, or the first prompt
     * of a start. An interrupt ends these, and nothing the harness is handed after it.
     */
    const goingOf = (ref: SessionRef): GoingTurns => {
      const written = new Set((api.journal?.()?.find({ type: SessionTurnResult.name, field: "session", equals: ref }) ?? [])
        .map((row) => SessionTurnResult.schema.parse(row.data).turn));
      return {
        turns: new Set(acceptedTurns(ref).flatMap(({ turn }) => written.has(turn) ? [] : [turn])),
        inputs: new Set([
          ...unanswered(ref),
          ...[...startsRunning.keys()].filter((operation) => reservationOf(operation)?.named === ref),
        ]),
      };
    };
    /**
     * Whether a turn was going when the interrupt of its session was confirmed. The receipt that
     * names the turn of a send can be written after the confirmation, and the start of the turn
     * can reach the host after both: a turn that no receipt names yet is one of the sends that
     * were going then and are unanswered still.
     */
    const wasGoing = (ref: SessionRef, going: GoingTurns, turn: number): boolean => {
      const owner = turnOwner(ref, turn);
      if (owner === undefined) return [...going.inputs].some((operation) => unanswered(ref).has(operation));
      return going.turns.has(turn) || going.inputs.has(owner.operation);
    };

    const inputOf = (ref: SessionRef, operation: string): { seq: ReturnType<typeof seq>; digest: string; outcome?: InputOutcome; track?: TrackedSend } | undefined => {
      const journal = api.journal?.();
      if (journal === undefined) return undefined;
      const sent = journal
        .find({ type: SessionInputSending.name, field: "operation", equals: operation })
        .flatMap((stored) => {
          const parsed = SessionInputSending.schema.safeParse(stored.data);
          return parsed.success && parsed.data.session === ref ? [{ seq: stored.seq, digest: parsed.data.digest }] : [];
        })
        .at(-1);
      if (sent === undefined) return undefined;
      const settled = journal
        .find({ type: SessionInputSettled.name, field: "operation", equals: operation })
        .flatMap((stored) => {
          const parsed = SessionInputSettled.schema.safeParse(stored.data);
          return parsed.success && parsed.data.session === ref && stored.seq > sent.seq ? [parsed.data] : [];
        })
        .at(-1);
      return { ...sent, outcome: settled?.outcome, track: settled?.track };
    };

    type ScheduledRetry = z.output<typeof SessionRetryScheduled.schema>;
    const retryRows = (ref: SessionRef, journal = api.journal?.()) =>
      (journal?.find({ type: SessionRetryScheduled.name, field: "session", equals: ref }) ?? [])
        .map((row) => SessionRetryScheduled.schema.parse(row.data));
    const retryStopped = (retry: ScheduledRetry, journal = api.journal?.()) =>
      (journal?.find({ type: SessionRetryStopped.name, field: "operation", equals: retry.operation }) ?? [])
        .map((row) => SessionRetryStopped.schema.parse(row.data)).find((row) => row.session === retry.session);
    const retryCancelled = (ref: SessionRef, logicalTurn: number, journal = api.journal?.()) =>
      (journal?.find({ type: SessionRetryCancelled.name, field: "session", equals: ref }) ?? [])
        .some((row) => SessionRetryCancelled.schema.parse(row.data).logicalTurn === logicalTurn);
    /**
     * The logical turn of a retry that an interrupt ended is cancelled as soon as the host can name
     * the turn — when the harness confirms, when the receipt of the send comes, or when the start of
     * the turn reaches the host — and not only when its end does: nothing is retried if the host
     * starts again before the harness reports that end. Whoever names the turn first writes it.
     */
    const cancelRetry = async (
      ref: SessionRef, track: TrackedSend | undefined, turn: number | undefined,
      write: (data: { session: SessionRef; logicalTurn: number }) => Promise<unknown>,
    ): Promise<void> => {
      if (turn === undefined || track?.retry === undefined) return;
      const logicalTurn = track.lineage?.logicalTurn ?? turn;
      if (!retryCancelled(ref, logicalTurn)) await write({ session: ref, logicalTurn });
    };
    const pendingRetries = (ref: SessionRef) => retryRows(ref).filter((retry) =>
      inputOf(ref, retry.operation)?.outcome?.status !== "accepted" &&
      retryStopped(retry) === undefined && !retryCancelled(ref, retry.logicalTurn));

    const interruptibleRetryTurns = (ref: SessionRef): number[] => {
      const journal = api.journal?.();
      if (journal === undefined) return [];
      const settled = new Set(journal.find({ type: SessionTurnResult.name, field: "session", equals: ref })
        .map((row) => SessionTurnResult.schema.parse(row.data).turn));
      const logicalTurns = new Set<number>();
      for (const retry of retryRows(ref, journal)) {
        if (retryStopped(retry, journal) !== undefined) continue;
        const sent = inputOf(ref, retry.operation);
        if (sent?.outcome?.status !== "accepted") {
          logicalTurns.add(retry.logicalTurn);
        } else if (sent.seq > openingSeq() && sent.outcome.receipt.turn !== undefined && !settled.has(sent.outcome.receipt.turn)) {
          logicalTurns.add(retry.logicalTurn);
        }
      }
      const started = journal.find({ type: SessionTurnStarted.name, field: "session", equals: ref }).at(-1);
      if (started !== undefined && started.seq > openingSeq()) {
        const { turn } = SessionTurnStarted.schema.parse(started.data);
        const track = trackedTurn(ref, turn);
        if (track?.retry !== undefined && !settled.has(turn)) logicalTurns.add(track.lineage?.logicalTurn ?? turn);
      }
      return [...logicalTurns].filter((turn) => !retryCancelled(ref, turn, journal));
    };

    const planRetry = (ref: SessionRef, turn: number, track: TrackedSend, failure: TurnFailure): ScheduledRetry | undefined => {
      const attempt = track.lineage?.attempt ?? 1;
      if (track.retry === undefined || attempt >= track.retry.maxAttempts || ending.has(ref) || ended(ref)) return undefined;
      const logicalTurn = track.lineage?.logicalTurn ?? turn;
      if (retryCancelled(ref, logicalTurn) || retryRows(ref).some((row) => row.previousTurn === turn)) return undefined;
      const decision = api.offers(SESSION_RETRY)[0]?.value.delay(failure, attempt);
      const delay = typeof decision === "number" ? decision : decision !== undefined && decision !== "stop" ? decision.delayMs : undefined;
      if (delay === undefined || delay < 0) return undefined;
      const dueAt = retryNow() + delay;
      if (!Number.isSafeInteger(dueAt)) return undefined;
      return {
        session: ref, logicalTurn, previousTurn: turn, attempt: attempt + 1,
        operation: `session-retry:${createHash("sha256").update(stableJson([ref, logicalTurn, attempt + 1])).digest("hex")}`,
        dueAt, failure,
      };
    };

    /**
     * The start whose prompt was an input under an operation, from the journal: the digest of the input, and what
     * the start answered. A send under the operation is an input too, with another digest.
     */
    const startUnder = (operation: string, requestedContext?: ContextMode): { digest: string; answer?: z.output<typeof sessionStart.output> } | undefined => {
      const journal = api.journal?.();
      if (journal === undefined) return undefined;
      const sent = journal
        .find({ type: SessionInputSending.name, field: "operation", equals: operation })
        .flatMap((stored) => {
          const parsed = SessionInputSending.schema.safeParse(stored.data);
          return parsed.success ? [{ seq: stored.seq, session: parsed.data.session, digest: parsed.data.digest }] : [];
        })
        .at(0);
      if (sent === undefined) return undefined;
      const started = startedOf(sent.session);
      const settled = inputOf(sent.session, operation);
      const outcome = settled?.outcome;
      // An input under the operation that is not the prompt of a start niwa made answers nothing but its conflict.
      if (started === undefined) return { digest: sent.digest };
      const cwd = started.cwd;
      const mode = started.mode;
      const mark = lastLaunchOf(sent.session)?.mark;
      const manifestRow = mark === undefined ? undefined : journal.find({ type: SessionBoxManifest.name, field: "mark", equals: mark }).at(-1);
      const manifestParsed = manifestRow === undefined ? undefined : SessionBoxManifest.schema.safeParse(manifestRow.data);
      const sandboxName = started.box === false
        ? "unboxed"
        : started.box === "harness"
          ? "harness"
          : manifestParsed?.success
            ? manifestParsed.data.sandbox
            : defaultAdapterName();
      const environmentRevision = launchEnvironment.current(sent.session)?.revision;
      return {
        digest: sent.digest,
        answer: {
          session: started.id,
          ref: sent.session,
          ...(outcome?.status === "accepted" ? { receipt: outcome.receipt } : {}),
          ...(settled?.track !== undefined && outcome?.status === "accepted" ? {
            handle: {
              session: sent.session,
              operation,
              ...(outcome.receipt.turn === undefined ? {} : { turn: outcome.receipt.turn }),
            },
          } : {}),
          operation,
          ...(cwd === undefined ? {} : { cwd }),
          ...(mode === undefined ? {} : { mode }),
          ...(requestedContext === undefined ? {} : { context: started.context ?? requestedContext }),
          sandbox: sandboxName,
          ...(environmentRevision === undefined ? {} : { environmentRevision }),
        },
      };
    };

    /**
     * The last reservation of a start under an operation, from the journal: the digest it was made with, the
     * directory, the session its harness named, and whether it failed with nothing sent.
     */
    const reservationOf = (operation: string) => {
      const journal = api.journal?.();
      if (journal === undefined) return undefined;
      const last = journal
        .find({ type: SessionStartReserved.name, field: "operation", equals: operation })
        .flatMap((stored) => {
          const parsed = SessionStartReserved.schema.safeParse(stored.data);
          return parsed.success ? [{ seq: stored.seq, ...parsed.data }] : [];
        })
        .at(-1);
      if (last === undefined) return undefined;
      const after = <T>(type: { name: string; schema: z.ZodType<T> }): T[] =>
        journal.find({ type: type.name as never, field: "operation", equals: operation }).flatMap((stored) => {
          const parsed = type.schema.safeParse(stored.data);
          return parsed.success && stored.seq > last.seq ? [parsed.data] : [];
        });
      const named = after(SessionStartNamed).at(-1)?.session;
      return {
        ...last,
        ...(named === undefined ? {} : { named }),
        released: after(SessionStartUnsent).length > 0,
      };
    };

    /** The number of the last turn persisted for a session in `sessions`. */
    const lastTurnOf = (ref: SessionRef): number =>
      api.db.open ? (dbGetSession(api.db.client, ref, bootedAt)?.lastTurn ?? 0) : 0;

    /** The turn counting of a session, started from the DB row the first time it is needed. */
    const countOf = (ref: SessionRef): { last: number; offset: number } => {
      const known = turnCounts.get(ref);
      if (known !== undefined) return known;
      const made = { last: lastTurnOf(ref), offset: 0 };
      turnCounts.set(ref, made);
      return made;
    };

    /** The number a turn of the harness has in the records. */
    const numbered = (ref: SessionRef, turn: number): number => turn + countOf(ref).offset;

    /** The harness counts from 1 again: the next turn it names goes on after the last one written. */
    const restart = (ref: SessionRef): void => {
      followGenerations.set(ref, (followGenerations.get(ref) ?? 0) + 1);
      const count = countOf(ref);
      // A receipt can reserve a number that was never started, including in a dead host's queue.
      for (const { turn } of acceptedTurns(ref)) count.last = Math.max(count.last, turn);
      count.offset = count.last;
    };

    /** Preserve receipt numbers while allowing an untracked harness to restart its counter. */
    const beginning = (ref: SessionRef, turn: number): number | undefined => {
      const count = countOf(ref);
      let recorded = turn + count.offset;
      // A legacy harness can reset its counter without a resume or a numbered receipt.
      // Keep that behavior only while no receipt or in-flight send relies on the offset.
      if (recorded < count.last && !pendingTracked.has(ref) && acceptedTurns(ref).length === 0) {
        count.offset = count.last + 1 - turn;
        recorded = count.last + 1;
      }
      // A provider can start a steer as a new turn ahead of already numbered queue entries.
      if (recorded <= count.offset || (recorded <= count.last && api.db.open && dbHasTurn(api.db.client, ref, recorded))) {
        return undefined;
      }
      count.last = Math.max(count.last, recorded);
      return recorded;
    };

    /** The model the harness last named for a session: `undefined` until it names one. */
    const modelOf = (ref: SessionRef): ModelName | undefined =>
      api.db.open ? dbGetSession(api.db.client, ref, bootedAt)?.model : undefined;

    /** Requested launch model cached for deterministic quota routing before the harness emits `SessionModel`. */
    const requestedModels = new Map<SessionRef, string>();
    const rememberRequestedModel = (ref: SessionRef, model: string | undefined): void => {
      if (model === undefined || model.trim().length === 0) return;
      requestedModels.set(ref, model);
      if (api.db.open) {
        const key = `route-model:${ref}`;
        api.db.transaction((tx) => {
          tx.client
            .insert(sessionPayloadRefTable)
            .values({
              ref: key,
              kind: "route-model",
              digest: key,
              bodyJson: JSON.stringify({ model }),
              created: retryNow(),
            })
            .onConflictDoUpdate({
              target: sessionPayloadRefTable.ref,
              set: { bodyJson: JSON.stringify({ model }) },
            })
            .run();
        });
      }
    };
    const routeModelOf = (ref: SessionRef): string | undefined => {
      const observed = modelOf(ref);
      if (observed !== undefined) return observed;
      const cached = requestedModels.get(ref);
      if (cached !== undefined) return cached;
      if (api.db.open) {
        const row = api.db.client
          .select({ bodyJson: sessionPayloadRefTable.bodyJson })
          .from(sessionPayloadRefTable)
          .where(eq(sessionPayloadRefTable.ref, `route-model:${ref}`))
          .get();
        if (row !== undefined) {
          try {
            const parsed = JSON.parse(row.bodyJson) as { model?: unknown };
            if (typeof parsed.model === "string" && parsed.model.length > 0) {
              requestedModels.set(ref, parsed.model);
              return parsed.model;
            }
          } catch {
            // Ignore malformed payload ref.
          }
        }
      }
      return undefined;
    };

    /** The box a session was last launched in: its mark and what its manifest says of the box. */
    const boxOfSession = (ref: SessionRef): { mark: string; view: z.output<typeof SessionBoxManifest.schema> } | undefined => {
      try {
        const journal = api.journal?.();
        if (journal === undefined) return undefined;
        const mark = startedOf(ref)?.grantMark ?? (api.db.open ? dbMarksOfSession(api.db.client, ref)[0]?.mark : undefined);
        if (mark === undefined) return undefined;
        const view = journal.find({ type: SessionBoxManifest.name, field: "mark", equals: mark }).flatMap((stored) => {
          const parsed = SessionBoxManifest.schema.safeParse(stored.data);
          return parsed.success ? [parsed.data] : [];
        }).at(-1);
        return view === undefined ? undefined : { mark, view };
      } catch {
        return undefined;
      }
    };

    /**
     * What a session was last launched with: the request its grant answered and the cwd its box
     * was made for (the box's own, else the one it started in). Nothing is recorded for a session niwa did not launch.
     */
    const lastLaunchOf = (ref: SessionRef): { request: VisibleActionsInput; cwd: string | undefined; rules: Grant; mark: string; parent?: Caller } | undefined => {
      const journal = api.journal?.();
      if (journal === undefined) return undefined;
      const started = startedOf(ref);
      const mark = started?.grantMark ?? (api.db.open ? dbMarksOfSession(api.db.client, ref)[0]?.mark : undefined);
      if (mark === undefined) return undefined;
      const granted = journal
        .find({ type: AccessGranted.name, field: "principal.id", equals: mark })
        .flatMap((stored) => {
          const parsed = AccessGranted.schema.safeParse(stored.data);
          return parsed.success && parsed.data.principal.kind === "session" ? [parsed.data] : [];
        })
        .at(-1);
      if (granted === undefined) return undefined;
      const own = new Set<string>([sessionOpenQuestions.name, accessMine]);
      const actions = granted.rules
        .map((spec) => rule(spec))
        .filter((each) => each.verb !== "call" || !own.has(each.name))
        .map(specOf);
      const boxed = journal
        .find({ type: SessionBoxManifest.name, field: "mark", equals: mark })
        .flatMap((stored) => {
          const parsed = SessionBoxManifest.schema.safeParse(stored.data);
          return parsed.success ? [parsed.data.cwd] : [];
        })
        .at(-1);
      // The directory as the session was started in it, as its harness knows it; the box's own when there is none.
      const startedCwd = started?.cwd;
      return {
        request: { actions, disabledTools: started?.disabledTools },
        rules: grant(granted.rules),
        mark,
        ...(granted.parent === undefined ? {} : { parent: callerOf(granted.parent.principal) }),
        cwd: startedCwd === undefined ? boxed : String(startedCwd),
      };
    };

    /**
     * A session whose active grant was closed externally is stopped: the turn it runs is interrupted
     * through the action that does it, and its end is written. Internal grant closures for run
     * handoff or failed cold launch leave the conversation alive.
     */
    api.on(AccessClosed, { id: "session-grant-closed", concurrency: Number.POSITIVE_INFINITY }, async (data, ctx) => {
      if (data.principal.kind !== "session") return;
      if (data.reason === HANDOFF_GRANT_REASON || data.reason === FAILED_LAUNCH_GRANT_REASON) return;
      const session = sessionOfMark(data.principal.id);
      if (session === undefined) return;
      // A harness that cannot interrupt, or a session with no turn, is not a reason to keep it.
      if (isActiveMarkBeforeTransfer(session, data.principal.id)) {
        await ctx.call(sessionEnd, { session, reason: `its grant was closed: ${data.reason}`, mark: data.principal.id });
      }
    });

    api.action(
      action({ ...sessionStart, target: (input: Start) => resolveStart(input).harness }, {
        // A harness names the session once: a start that was cut off may have made one
        // that nothing knows of, so it is not made again.
        recovery: "do-not-repeat",
        effect: "write",
        world: "local",
        run: async (raw, ctx) => {
          const input = resolveStart(raw);
          if (input.goal !== undefined) {
            requireGoalOperator(ctx.caller, "session.goal.create", "create a goal with a session start");
            requireGoalOption(instanceOf(bindings, input.harness), input.goal);
          }
          // The prompt is an input under an operation: a retry with it answers the session it made.
          const operation = input.operation ?? ctx.operationId;
          if (operation.startsWith("session-retry:")) {
            throw new SessionRefusal("operation-conflict", "this operation prefix is reserved for sessions");
          }
          const compactStartAnswer = (
            answer: z.output<typeof sessionStart.output>,
          ): z.output<typeof sessionStart.output> => {
            if (input.detail === "full") return answer;
            if (answer.handle !== undefined && answer.operation === answer.handle.operation) {
              const { operation: _op, ...rest } = answer;
              return rest;
            }
            return answer;
          };
          const finalizeStartAnswer = async (
            answer: z.output<typeof sessionStart.output>,
          ): Promise<z.output<typeof sessionStart.output>> => {
            const compacted = compactStartAnswer(answer);
            if (input.waitMs !== undefined && compacted.handle !== undefined) {
              const result = await waitForTurn({ ...compacted.handle, timeoutMs: input.waitMs }, ctx);
              return { ...compacted, result };
            }
            return compacted;
          };
          const digestInput = { ...input };
          delete (digestInput as { detail?: unknown }).detail;
          delete (digestInput as { waitMs?: unknown }).waitMs;
          const digest = createHash("sha256").update(stableJson([ctx.caller.kind === "client" ? ctx.caller.principal ?? ctx.caller.id : ctx.caller.kind, digestInput])).digest("hex");
          const conflict = () => new SessionRefusal("operation-conflict", `operation "${operation}" was another input of a session`);
          // A retry while the start runs waits for it: the harness is asked once.
          const running = startsRunning.get(operation);
          if (running !== undefined) {
            if (running.digest !== digest) throw conflict();
            return await finalizeStartAnswer(await running.answer);
          }
          const before = startUnder(operation, input.context);
          if (before !== undefined) {
            if (before.digest !== digest || before.answer === undefined) throw conflict();
            return await finalizeStartAnswer(before.answer);
          }
          // A start that was cut off after it asked its harness is never asked again: the session it made is
          // answered when the harness named one, and otherwise its prompt may have gone with a session nobody knows.
          const reserved = reservationOf(operation);
          if (reserved !== undefined && !reserved.released) {
            if (reserved.digest !== digest) throw conflict();
            if (reserved.named === undefined) {
              throw new InputPossiblySent(instanceOf(bindings, input.harness).id, "start", "a start under this operation was cut off after it asked the harness for a session");
            }
            const ref = reserved.named;
            const issued = sessionIds.issue(ctx.operationId);
            const effectiveContext: ContextMode = reserved.context ?? input.context ?? DEFAULT_CONTEXT_MODE;
            const reservedOriginKind = reserved.originKind ?? originKindOf(ctx.caller);
            const reservedBackground = reserved.background ?? classifySessionBackground(reservedOriginKind, input.background);
            const preparedRow = reserved.mark === undefined ? undefined
              : api.journal?.()?.find({ type: SessionEnvironmentPrepared.name, field: "mark", equals: reserved.mark }).at(-1);
            const preparedForMark = preparedRow === undefined ? undefined : SessionEnvironmentPrepared.schema.parse(preparedRow.data);
            ctx.db.transaction((tx) => {
              const startedRec = markSynced(
                tx.emit(SessionStarted, {
                  session: ref,
                  id: issued,
                  cwd: reserved.cwd,
                  profile: input.profile,
                  requestedModel: input.model,
                  options: blocksOf(input, SESSION_START_FIELDS),
                  run: reserved.run,
                  parentSession: reserved.parentSession,
                  ...(reserved.retry === undefined ? {} : { retry: reserved.retry }),
                  boxAccess: reserved.boxAccess,
                  disabledTools: reserved.disabledTools,
                  effort: input.effort,
                  mode: input.mode,
                  context: effectiveContext,
                  tools: reserved.tools,
                  ...(input.box === undefined ? {} : { box: input.box }),
                  ...(input.stuckAfter === undefined ? {} : { stuckAfter: input.stuckAfter }),
                  originKind: reservedOriginKind,
                  background: reservedBackground,
                }),
              );
              dbInsertSession(tx.client, {
                ref,
                id: issued,
                seed: ctx.operationId,
                options: blocksOf(input, SESSION_START_FIELDS),
                ...(reserved.run === undefined ? {} : { run: reserved.run }),
                ...(reserved.parentSession === undefined ? {} : { parentSession: reserved.parentSession }),
                ...(reserved.cwd === undefined ? {} : { cwd: reserved.cwd }),
                ...(input.effort === undefined ? {} : { effort: input.effort }),
                ...(input.mode === undefined ? {} : { mode: input.mode }),
                context: effectiveContext,
                ...(reserved.tools === undefined ? {} : { tools: reserved.tools }),
                ...(input.box === undefined ? {} : { box: input.box }),
                ...(reserved.boxAccess === undefined ? {} : { boxAccess: reserved.boxAccess }),
                ...(reserved.disabledTools === undefined ? {} : { disabledTools: reserved.disabledTools }),
                ...(reserved.retry === undefined ? {} : { retry: reserved.retry }),
                ...(input.stuckAfter === undefined ? {} : { stuckAfter: input.stuckAfter }),
                ...(reserved.mark === undefined ? {} : { grantMark: reserved.mark }),
                originKind: reservedOriginKind,
                background: reservedBackground,
                startedAt: startedRec.at,
              });
              if (reserved.mcpTurnFence) tx.emit(SessionMcpTurnProtected, { sessionId: issued });
              if (reserved.mark !== undefined) {
                const markedRec = markSynced(tx.emit(SessionMarked, { session: ref, mark: reserved.mark }));
                dbRecordMark(tx.client, ref, reserved.mark, markedRec.at);
                if (preparedForMark !== undefined) {
                  launchEnvironment.readyInTx(tx, ref, preparedForMark);
                }
              }
            });
            await ctx.emit(SessionInputSending, { session: ref, operation, digest });
            const reason = "the start was cut off after its harness named the session, while its prompt was going";
            await ctx.emit(SessionInputSettled, { session: ref, operation, outcome: { status: "possibly-sent", reason } });
            const answer = startUnder(operation, input.context)?.answer;
            if (answer === undefined) throw new Error(`the start under operation "${operation}" was written and cannot be read back`);
            void applyStartGoal(ref, input.goal);
            return await finalizeStartAnswer(answer);
          }
          const answer = starting(input, ctx, operation, digest);
          startsRunning.set(operation, { digest, answer });
          let started: z.output<typeof sessionStart.output>;
          try {
            started = await answer;
          } finally {
            startsRunning.delete(operation);
          }
          return await finalizeStartAnswer(started);
        },
      }),
    );

    api.action(
      action(sessionBoxProfiles, {
        recovery: "repeat",
        effect: "read",
        world: "local",
        idempotent: true,
        run: (input) => {
          const fullDetail = input.detail === "full";
          const filterHash = hashCursorFilter({
            name: input.name ?? null,
            source: input.source ?? null,
            sensitive: input.sensitive ?? null,
            detail: input.detail ?? null,
          });
          const afterName =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, {
                  action: "session.box-profiles",
                  filterHash,
                  keySchema: NameCursorKeySchema,
                }).key.name;
          const limit = input.limit ?? DEFAULT_BOX_PROFILES_LIMIT;

          const allProfiles = boxes
            .describe()
            .filter((entry) => input.name === undefined || entry.name === input.name || entry.name.startsWith(input.name))
            .filter((entry) => input.source === undefined || entry.source === input.source)
            .filter((entry) => input.sensitive === undefined || entry.sensitive === input.sensitive)
            .sort((a, b) => a.name.localeCompare(b.name));

          const start =
            afterName === undefined
              ? 0
              : (() => {
                  const idx = allProfiles.findIndex((entry) => entry.name.localeCompare(afterName) > 0);
                  return idx < 0 ? allProfiles.length : idx;
                })();
          const page = allProfiles.slice(start, start + limit);
          const hasMore = start + limit < allProfiles.length;
          const last = page.at(-1);
          const nextCursor =
            hasMore && last !== undefined
              ? encodeCursor({ a: "session.box-profiles", f: filterHash, k: { name: last.name } })
              : undefined;

          const defaultBox = cloneBoxDefault(boxDefault);
          const defaultByHarness = Object.keys(boxByHarness).length === 0
            ? undefined
            : Object.fromEntries(Object.entries(boxByHarness).map(([name, value]) => [name, cloneBoxDefault(value)]));
          return {
            adapter: defaultAdapterName(),
            defaultBox,
            ...(defaultByHarness === undefined ? {} : { defaultByHarness }),
            builtins: ["project", "toolchains"] as Array<"project" | "toolchains">,
            profiles: page.map((entry) => ({
              name: entry.name,
              source: entry.source,
              ...(entry.sensitive ? { sensitive: true } : {}),
              ...((fullDetail || entry.use.length > 0) && entry.use.length > 0 ? { use: [...entry.use] } : {}),
            })),
            ...(hasMore ? { hasMore: true as const } : {}),
            ...(nextCursor === undefined ? {} : { nextCursor }),
          };
        },
      }),
    );

    /** A start that nothing answered yet: the harness is asked for a session, once. */
    const starting = async (
      input: Start & { harness: string },
      ctx: ActionContext,
      operation: string,
      digest: string,
      borrowedSlot?: Slot,
    ): Promise<z.output<typeof sessionStart.output>> => {
      let observedStart = false;
      let resolvedCwd: string | undefined = input.cwd;
      let resolvedSandbox: string | undefined;
      try {
        const control = controlFor(bindings, input.harness, "start");
        const retry = input.effects?.[0];
        if (api.offers(SESSION_RETRY).length > 1) {
          throw new SessionRefusal("retry-unavailable", "at most one retry policy provider may be installed");
        }
        // The first turn is a tracked turn when the harness takes the prompt: check the schema before anything is made.
        if (input.schema !== undefined) z.fromJSONSchema(input.schema);
        const rawStartAttachments = mergeAttachments(input.prompt.attachments, input.attachments);
        const rawStartPrompt: Prompt =
          rawStartAttachments === undefined ? input.prompt : { ...input.prompt, attachments: rawStartAttachments };
        // A schema shapes the answer to the first prompt: a prompt with no text starts no turn, so
        // there is no answer it could shape. The two together are refused here rather than the schema
        // becoming the only content of the prompt and manufacturing a turn out of an empty start.
        if (input.schema !== undefined && promptIsEmpty(rawStartPrompt)) {
          throw new SessionRefusal(
            "empty-prompt",
            "a start with a schema needs a prompt with text: an empty prompt starts no turn, so there is no first answer to validate against it",
          );
        }
        // A model or an effort the kind cannot apply is refused here, before anything is made.
        const instance = instanceOf(bindings, input.harness);
        const effectiveEffort = input.effort ?? instance.effort;
        requireLaunch(instance.id, instance.sides.control?.launch ?? { model: false, effort: [], modes: [] }, {
          ...input,
          ...(effectiveEffort === undefined ? {} : { effort: effectiveEffort }),
        });
        // The options block of another kind is refused here too: nothing is ignored.
        const blocks = requireOwnBlocks(instance.id, optionsOf(bindings, input.harness), blocksOf(input, SESSION_START_FIELDS));
        // A tool mode the installation cannot hold is refused here too, before any prompt.
        requireTools(instance.id, instance.sides.control?.tools, input.tools);
        // Multimodal attachments the installation cannot deliver are refused here too, before launch.
        requireAttachments(instance.id, "start", instance.sides.control?.attachments, rawStartAttachments);
        const resolvedStartAttachments = resolveAttachments(rawStartAttachments, ctx.caller);
        const startPrompt: Prompt =
          resolvedStartAttachments === undefined ? input.prompt : { ...input.prompt, attachments: resolvedStartAttachments };
        const principal = ctx.caller.kind === "client" ? ctx.caller.principal : undefined;
        const parentSession = principal?.kind === "session" ? sessionOfMark(principal.id) : undefined;
        const parent = parentSession === undefined ? undefined : startedOf(parentSession);
        if (principal?.kind === "session" && parentSession === undefined && api.journal?.()?.find({
          type: AccessGranted.name, field: "principal.id", equals: principal.id,
        }).some((row) => AccessGranted.schema.parse(row.data).parent !== undefined)) {
          throw new SessionRefusal("unnamed-parent", "the parent session has not been named yet");
        }
        if (parent?.run !== undefined && parentSession !== undefined && ended(parentSession)) {
          throw new SessionRefusal("ended-parent", "the session that asked for a helper has ended");
        }
        const callingRun = principal?.kind === "run" ? runIdOfPrincipal(principal.id) : parentSession === undefined ? undefined : ownerRunOf(parentSession);
        const persistent = input.persistent === true && principal?.kind === "run";
        const run = persistent ? undefined : callingRun;
        if (parent?.run !== undefined &&
          input.cwd !== undefined && (parent.cwd === undefined || realpathSync(input.cwd) !== realpathSync(parent.cwd))) {
          throw new SessionRefusal("different-project", "a helper starts in its parent's working directory");
        }
        const rights = api.rights(ctx.caller);
        const inherited = callingRun !== undefined && input.visible?.actions === undefined && rights !== "unlimited"
          ? specsOf(rights).filter((spec) => ![sessionOpenQuestions.name, accessMine].some((own) => String(rule(spec).name) === own))
          : undefined;
        const requested = {
          actions: input.visible?.actions ?? (callingRun === undefined ? undefined : [...(inherited ?? []), SUBMIT_ANSWER_ACTION]),
          disabledTools: [...new Set([...(parent?.disabledTools ?? []), ...(input.visible?.disabledTools ?? [])])],
        };
        const visible = visibleFor(input.harness, callsOf(requested));
        const fenced = input.mcpTurnFence === true || options.mcpTurnFenceFor?.({
          api, caller: ctx.caller, stage: "start", harness: instance.id, profile: input.profile,
        }) === true;
        if (fenced) {
          requireMcpTurnTransport(instance.id, visible.actions);
          if (hasTurn(startPrompt)) throw new SessionRefusal("mcp-turn-requires-idle-start", "Start protected MCP sessions without a prompt, then bind their first turn");
        }
        // Refused before a mark or a token is made: a start that asks for too much, or for a
        // box this machine cannot give, creates nothing.
        const rules = grantOfSession(ctx.caller, requested, visible);
        const parentBox = parent?.box;
        const parentDefaults = parent?.run !== undefined ? parent.boxAccess : parentBox && typeof parentBox === "object" && parentBox.only !== undefined ? parentBox : undefined;
        const boxChoice = resolveBoxChoice(input.harness, input.box, parentDefaults);
        const recordedBox: SessionBoxInput | undefined = input.box ?? (boxChoice.mode === "harness" ? "harness" : undefined);
        requirePlainChild(input.box, ctx.caller);
        requireHarnessBox(boxChoice, ctx.caller);
        const cwd = input.cwd ?? parent?.cwd;
        resolvedCwd = cwd;
        let launch = await launchFor(rules, cwd, input.harness, input.box, ctx.caller, parentDefaults, input.mode, visible.actions);
        const sandboxName = launchSandboxName(launch);
        resolvedSandbox = sandboxName;
        // The mode asked for, within the allow-list of the grant: what the grant adds is held too.
        const toolRequest = parent?.tools === "niwa-only" ? "niwa-only" :
          toolsOfSession(input.tools, typeof parent?.tools === "object" ? parent.tools : undefined);
        const tools = toolsOfSession(toolRequest, launch.tools);
        requireTools(instance.id, instance.sides.control?.tools, tools);
        const realInput = hasTurn(startPrompt);
        // Let host signal handlers veto the start before preparing environment artifacts, capacity admission, or reservation.
        try {
          const verdict = signalBus.state === "active"
            ? await signalBus.bail(SessionBeforeStart, {
                harness: instance.id,
                ...(cwd === undefined ? {} : { cwd }),
                ...(input.model === undefined ? {} : { model: input.model }),
                ...(effectiveEffort === undefined ? {} : { effort: effectiveEffort }),
                ...(input.mode === undefined ? {} : { mode: input.mode }),
                ...(recordedBox === undefined ? {} : { box: recordedBox }),
                hasPrompt: realInput,
                caller: signalCallerOf(ctx.caller),
              })
            : { bailed: false as const };
          if (verdict.bailed) {
            observedStart = true;
            observeLaunch({
              stage: "start",
              outcome: "refused",
              harness: instance.id,
              ...(cwd === undefined ? {} : { cwd }),
              ...(input.mode === undefined ? {} : { mode: input.mode }),
              sandbox: sandboxName,
              refusalCode: verdict.value.code,
              reason: verdict.value.reason,
            });
            throw new SessionRefusal(verdict.value.code, verdict.value.reason);
          }
        } catch (error) {
          if (launch.boxed !== undefined) rmSync(launch.boxed.temp, { recursive: true, force: true });
          throw error;
        }
        // The mark is made in the run: a replay returns what the run returned, and the mark
        // is in the journal with the session it names.
        const mark = randomUUID();
        let contextPlan: PreparedContext | undefined;
        try {
          contextPlan = await launchEnvironment.prepare(ctx, {
            mark, harness: instance.id, stage: "start", control, cwd, temp: launch.boxed?.temp, request: launch.boxed?.box,
            model: input.model, mode: input.mode, tools, disabled: visible.disabledTools, empty: !realInput,
          });
          launch = withPreparedBox(launch, contextPlan) ?? launch;
        } catch (error) {
          if (launch.boxed !== undefined) rmSync(launch.boxed.temp, { recursive: true, force: true });
          throw error;
        }
        const boxed = launch.boxed;
        const boxAccess = boxed === undefined ? undefined : { only: boxed.plan.request.items.map(({ item }) => item) };
        const effectiveContext: ContextMode = input.context ?? DEFAULT_CONTEXT_MODE;
        const originKind = originKindOf(ctx.caller);
        const background = classifySessionBackground(originKind, input.background);
        const launchMeta = {
          profile: input.profile,
          requestedModel: input.model ?? instance.model,
          run, parentSession, ...(retry === undefined ? {} : { retry }),
          disabledTools: [...visible.disabledTools], boxAccess,
          tools: callingRun === undefined && parent === undefined ? input.tools : tools,
          context: effectiveContext,
          originKind,
          background,
        };
        // Gate ONLY turn-bearing starts (empty-prompt idle start consumes zero capacity!).
        const slot = realInput
          ? (borrowedSlot ??
            (await admission.admit({
              actor: actorKeyOf(ctx.caller),
              action: sessionStart.name,
              harness: instance.id,
              ...(input.model === undefined ? {} : { model: input.model }),
              ...(instance.model === undefined ? {} : { bindingDefaultModel: instance.model }),
              originKind: originKindOf(ctx.caller),
              ...(run === undefined ? {} : { run }),
              inputPayload: {
                harness: instance.id, model: input.model ?? instance.model, profile: input.profile,
                effort: effectiveEffort, mode: input.mode, context: effectiveContext,
                box: recordedBox, tools: launchMeta.tools, options: blocks,
              },
              grantRef: actorKeyOf(ctx.caller),
              policy: { driverMode: "caller", ...(retry === undefined ? {} : { effect: retry }), autoRetry: retry !== undefined },
              signal: ctx.signal,
            })))
          : undefined;
        // Written before the harness is asked: from here on a retry never asks it again.
        let token: Token;
        let servers: readonly McpServerSpec[] | undefined;
        try {
          const current = grantOfSession(ctx.caller, requested, visible);
          requirePlainChild(input.box, ctx.caller);
          requireHarnessBox(boxChoice, ctx.caller);
          if (stableJson(specsOf(current)) !== stableJson(specsOf(rules)) ||
              boxed?.plan.rules.some((needed) => heldRule(api.rights(ctx.caller), needed) === undefined) ||
              (parent?.run !== undefined && parentSession !== undefined && ended(parentSession))) {
            throw new SessionRefusal("grant-changed", "the parent grant changed while the session was starting");
          }
          slot?.beginDispatch?.({ signal: ctx.signal });
          const grantParent = persistent ? persistentGrantParentOf(ctx.caller) : ctx.caller;
          token = tokenFor(mark, current, grantParent, fenced);
          servers = serversOf(visible.actions, mark, token, fenced ? mcpTransportFor(mark, grantParent) : undefined);
        } catch (error) {
          slot?.release("start-pre-dispatch-failed");
          if (boxed !== undefined) rmSync(boxed.temp, { recursive: true, force: true });
          throw error;
        }
        // Evict LRU idle warm processes on this harness when `maxWarm` is reached (independent of provider caps).
        await pool.makeRoom(instance.id);
        await ctx.emit(SessionStartReserved, {
          operation, digest, mark, ...launchMeta,
          ...(cwd === undefined ? {} : { cwd }),
          ...(fenced ? { mcpTurnFence: true } : {}),
        }).catch((error: unknown) => {
          slot?.release("start-reserve-emit-failed");
          throw error;
        });
        const asking = launchEnvironment.first(ctx, contextPlan, operation, realInput, text =>
          recording(mark, instance.id, launch, ctx, () => control.start({
            // A schema the first answer must pass rides on the prompt as one more section, as a send carries it.
            prompt: withTurnContext(input.schema === undefined ? startPrompt : promptWithSchema(startPrompt, input.schema), text),
            // A one-shot goal rides the first prompt (never prompt metadata with deferKickoff).
            ...(input.goal === undefined ? {} : { goal: goalPromptPayload(input.goal) }),
            ...(contextPlan?.systemAppend === undefined ? {} : { systemAppend: contextPlan.systemAppend }),
            model: input.model,
            effort: effectiveEffort,
            mode: input.mode,
            context: effectiveContext,
            cwd,
            ...(Object.keys(blocks).length === 0 ? {} : { blocks }),
            visible,
            servers,
            env: { [TOKEN_ENV]: token, ...launchEnv(launch) },
            reverse: reverse.handlerFor(rules, run === undefined ? starterOf(ctx.caller) : owner, ownToolPrefix(visible.actions)),
            ...launchOptions(launch, mark),
            ...(tools === undefined ? {} : { tools }),
            named: async (named) => {
              await ctx.emit(SessionStartNamed, { operation, session: sessionRef(named) });
            },
          })),
          (started) => started.first !== undefined,
          undefined,
          (started) => sessionRef(started.session),
        );
        const { session: id, first, mode } = await asking.catch(async (error: unknown) => {
          const normalizedFail = normalizeDispatchError(error, retryNow());
          if (slot?.lease !== undefined && normalizedFail !== undefined) {
            ledger.recordFailure({
              op: slot.lease.op,
              attempt: slot.lease.attempt,
              failure: normalizedFail,
              delivery: normalizedFail.delivery ?? (effectPossibleAfter(error) ? "unknown" : "not-sent"),
              errorMessage: error instanceof Error ? error.message : String(error),
            });
          } else {
            slot?.release("start-failed");
          }
          // Nothing reached the harness: the reservation is let go, and a retry asks again.
          // Either way the reason is journaled, with the harness's stderr as an artifact, so it is never lost.
          const view = boxViews.get(mark);
          boxViews.delete(mark);
          const explained = diagnosis(mark, view, error);
          attachWireHints(error, explained.hints);
          const reason = error instanceof Error ? error.message : String(error);
          const failed = { operation, reason, ...keptStderr(error), ...explained };
          await ctx.emit(effectPossibleAfter(error) ? SessionStartFailed : SessionStartUnsent, failed);
          observedStart = true;
          observeLaunch({
            stage: "start",
            outcome: error instanceof SessionRefusal ? "refused" : "failed",
            harness: instance.id,
            ...(cwd === undefined ? {} : { cwd }),
            ...(input.mode === undefined ? {} : { mode: input.mode }),
            sandbox: sandboxName,
            ...(error instanceof SessionRefusal ? { refusalCode: error.code } : {}),
            reason,
            ...(explained.hints === undefined ? {} : { hints: explained.hints }),
          });
          throw error;
        });
        slot?.reached(sessionRef(id), first);
        if (first !== undefined && first.status !== "handled" && first.status !== "delivered") {
          bindTurnOp(sessionRef(id), first.turn, slot?.lease);
        }
        // The harness named the session: only now is there a session at all. Its first turn
        // may be running already; the side keeps the signs of that turn for the first stream
        // of life, and that stream is the one followed here, so none of them is lost.
        const ref = sessionRef(id);
        rememberRequestedModel(ref, input.model);
        const issued = sessionIds.issue(ctx.operationId);
        const effectiveMode = mode ?? input.mode;
        const environmentRevision = contextPlan?.revision;
        const blockOptions = Object.keys(blocks).length === 0 ? undefined : blocks;
        ctx.db.transaction((tx) => {
          const startedRec = markSynced(
            tx.emit(SessionStarted, {
              session: ref,
              id: issued,
              ...launchMeta,
              cwd,
              effort: effectiveEffort,
              mode: effectiveMode,
              options: blockOptions,
              ...(recordedBox === undefined ? {} : { box: recordedBox }),
              ...(input.stuckAfter === undefined ? {} : { stuckAfter: input.stuckAfter }),
            }),
          );
          dbInsertSession(tx.client, {
            ref,
            id: issued,
            seed: ctx.operationId,
            ...(launchMeta.run === undefined ? {} : { run: launchMeta.run }),
            ...(launchMeta.parentSession === undefined ? {} : { parentSession: launchMeta.parentSession }),
            ...(cwd === undefined ? {} : { cwd }),
            ...(effectiveEffort === undefined ? {} : { effort: effectiveEffort }),
            ...(effectiveMode === undefined ? {} : { mode: effectiveMode }),
            context: effectiveContext,
            ...(blockOptions === undefined ? {} : { options: blockOptions }),
            ...(launchMeta.tools === undefined ? {} : { tools: launchMeta.tools }),
            ...(recordedBox === undefined ? {} : { box: recordedBox }),
            ...(launchMeta.boxAccess === undefined ? {} : { boxAccess: launchMeta.boxAccess }),
            disabledTools: launchMeta.disabledTools,
            ...(launchMeta.retry === undefined ? {} : { retry: launchMeta.retry }),
            ...(input.stuckAfter === undefined ? {} : { stuckAfter: input.stuckAfter }),
            ...(launchMeta.originKind === undefined ? {} : { originKind: launchMeta.originKind }),
            ...(launchMeta.background === undefined ? {} : { background: launchMeta.background }),
            grantMark: mark,
            startedAt: startedRec.at,
          });
          if (fenced) tx.emit(SessionMcpTurnProtected, { sessionId: issued });
          const markedRec = markSynced(tx.emit(SessionMarked, { session: ref, mark }));
          dbRecordMark(tx.client, ref, mark, markedRec.at);
          launchEnvironment.readyInTx(tx, ref, contextPlan);
        });
        // The session has a name only now, so the input of its prompt is written once the harness took it; a start
        // without a prompt is written too, so a retry of it finds the session it made. A prompt the harness took
        // as a turn is a tracked turn, so the handle of the first turn is answered and can be waited for.
        await ctx.emit(SessionInputSending, { session: ref, operation, digest });
        const enriched = {
          ...(cwd === undefined ? {} : { cwd }),
          ...(effectiveEffort === undefined ? {} : { effort: effectiveEffort }),
          ...(effectiveMode === undefined ? {} : { mode: effectiveMode }),
          ...(input.context === undefined ? {} : { context: effectiveContext }),
          sandbox: sandboxName,
          ...(environmentRevision === undefined ? {} : { environmentRevision }),
        };
        if (first === undefined) {
          // A session that ended while it was being made is not held warm and not followed: the
          // harness has closed it, and holding it would only close it a second time.
          if (!ended(ref)) {
            pool.register({
              ref,
              id,
              harness: instance.id,
              processModel: processModelOf(instance.id),
              ...(cwd === undefined ? {} : { cwd }),
              control,
            });
            follow(control, ref, id);
            void applyStartGoal(ref, input.goal);
          }
          observedStart = true;
          observeLaunch({
            stage: "start",
            outcome: "started",
            harness: instance.id,
            session: issued,
            ref,
            ...(cwd === undefined ? {} : { cwd }),
            ...(effectiveMode === undefined ? {} : { mode: effectiveMode }),
            sandbox: sandboxName,
          });
          return {
            session: issued,
            ref,
            operation,
            ...enriched,
          };
        }
        const track: TrackedSend = {
          ...(input.schema === undefined ? {} : { schema: input.schema }),
          ...(retry === undefined ? {} : { retry }),
        };
        attaching.add(ref);
        try {
          await ctx.emit(SessionInputSettled, { session: ref, operation, outcome: { status: "accepted", receipt: first }, track });
          // The receipt names the turn of a first prompt that an interrupt of the session was confirmed over
          // while the start ran: the turn ends as interrupted, and nothing of it is retried.
          if (interrupting.get(ref)?.inputs.has(operation)) {
            await cancelRetry(ref, track, first.turn, (data) => ctx.emit(SessionRetryCancelled, data));
          }
          if (ended(ref)) {
            releasePendingStartLease(ref);
          } else {
            pool.register({
              ref,
              id,
              harness: instance.id,
              processModel: processModelOf(instance.id),
              ...(cwd === undefined ? {} : { cwd }),
              control,
            });
            releasePendingStartLease(ref);
            if (first.status !== "handled") {
              pendingStartLeases.set(ref, pool.acquireTurn(ref));
            }
            follow(control, ref, id);
            void applyStartGoal(ref, input.goal);
          }
        } finally {
          attaching.delete(ref);
          if (!followed.has(ref)) void settleTrackedFor([ref]);
        }
        observedStart = true;
        observeLaunch({
          stage: "start",
          outcome: "started",
          harness: instance.id,
          session: issued,
          ref,
          ...(cwd === undefined ? {} : { cwd }),
          ...(effectiveMode === undefined ? {} : { mode: effectiveMode }),
          sandbox: sandboxName,
        });
        return {
          session: issued,
          ref,
          receipt: first,
          handle: { session: ref, operation, ...(first.turn === undefined ? {} : { turn: first.turn }) },
          operation,
          ...enriched,
        };
      } catch (error) {
        if (!observedStart) {
          observeLaunch({
            stage: "start",
            outcome: error instanceof SessionRefusal ? "refused" : "failed",
            harness: input.harness,
            ...(resolvedCwd === undefined ? {} : { cwd: resolvedCwd }),
            ...(input.mode === undefined ? {} : { mode: input.mode }),
            ...(resolvedSandbox === undefined ? {} : { sandbox: resolvedSandbox }),
            ...(error instanceof SessionRefusal ? { refusalCode: error.code } : {}),
            reason: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      }
    };

    const grantHasSubmitAnswer = (restored: ReturnType<typeof lastLaunchOf>): boolean =>
      restored !== undefined &&
      specsOf(restored.rules).some((spec) => {
        const entry = rule(spec);
        return entry.verb === "call" && String(entry.name) === SUBMIT_ANSWER_ACTION;
      });

    const narrowRequestedForIssuer = (
      issuer: Caller,
      harness: string,
      restored: ReturnType<typeof lastLaunchOf>,
      explicitVisible: VisibleActionsInput | undefined,
      owned: ReturnType<typeof startedOf>,
      ownerRun: string | undefined,
      requireSubmitAnswer = false,
    ): { requested: VisibleActionsInput | undefined; visible: VisibleActions; rules: Grant; narrowedByIssuer: boolean } => {
      const addSubmitAnswer = requireSubmitAnswer && !supports(instanceOf(bindings, harness), "control", "structuredOutput");
      const withSubmitAnswer = (input: VisibleActionsInput | undefined): VisibleActionsInput | undefined => {
        if (!addSubmitAnswer) return input;
        const actions = input?.actions ?? [];
        const has = actions.some((spec) => {
          const entry = rule(spec);
          return entry.verb === "call" && String(entry.name) === SUBMIT_ANSWER_ACTION;
        });
        return has && input !== undefined
          ? input
          : { ...(input ?? {}), actions: [...actions, SUBMIT_ANSWER_ACTION] };
      };
      if (explicitVisible !== undefined) {
        const requested = withSubmitAnswer({
          ...explicitVisible,
          disabledTools: [...new Set([...(owned?.disabledTools ?? []), ...(explicitVisible.disabledTools ?? [])])],
        })!;
        const visible = visibleFor(harness, callsOf(requested));
        let rules = grantOfSession(issuer, requested, visible);
        // A limited issuer may narrow a persistent session's tools. Reusing its
        // mark must never add permissions to a token already in the process.
        if (restored !== undefined && (ownerRun !== undefined || api.rights(issuer) !== "unlimited")) {
          const kept = narrow(restored.rules, specsOf(rules), { irreversible: (name) => api.effectOf(name) === "irreversible" });
          if ("refused" in kept) throw new SessionRefusal("wider-than-session", "a resumed session cannot widen its grant");
          rules = kept.rules;
        }
        return { requested, visible, rules, narrowedByIssuer: false };
      }
      if (restored === undefined) {
        const requested = withSubmitAnswer(undefined);
        const visible = visibleFor(harness, callsOf(requested));
        return { requested, visible, rules: grantOfSession(issuer, requested, visible), narrowedByIssuer: false };
      }
      const issuerRights = api.rights(issuer);
      if (issuerRights === "unlimited") {
        const requested = withSubmitAnswer(restored.request);
        const visible = visibleFor(harness, callsOf(requested));
        const rules = grantOfSession(issuer, requested, visible);
        return { requested, visible, rules, narrowedByIssuer: false };
      }
      const ownNames = new Set<string>([SUBMIT_ANSWER_ACTION, sessionOpenQuestions.name, accessMine]);
      const hadSubmitAnswer = (restored.request.actions ?? []).some((spec) => {
        const entry = rule(spec);
        return entry.verb === "call" && String(entry.name) === SUBMIT_ANSWER_ACTION;
      });
      const restoredActions = (restored.request.actions ?? []).filter((spec) => {
        const entry = rule(spec);
        return entry.verb !== "call" || !ownNames.has(String(entry.name));
      });
      const direct = api.narrow(issuer, restoredActions);
      let effectiveActions: typeof restoredActions;
      let narrowedByIssuer = false;
      if (!("refused" in direct)) {
        effectiveActions = restoredActions;
      } else {
        narrowedByIssuer = true;
        const seen = new Set<string>();
        const intersected: typeof restoredActions = [];
        const add = (spec: (typeof restoredActions)[number]) => {
          const key = stableJson(spec);
          if (!seen.has(key)) {
            seen.add(key);
            intersected.push(spec);
          }
        };
        for (const spec of restoredActions) {
          if (!("refused" in api.narrow(issuer, [spec]))) add(spec);
        }
        for (const spec of specsOf(issuerRights)) {
          const entry = rule(spec);
          if (entry.verb === "call" && ownNames.has(String(entry.name))) continue;
          const kept = narrow(restored.rules, [spec], { irreversible: (name) => api.effectOf(name) === "irreversible" });
          if (!("refused" in kept)) add(spec);
        }
        effectiveActions = intersected;
      }
      const needsSubmitAction = addSubmitAnswer || (hadSubmitAnswer && !supports(instanceOf(bindings, harness), "control", "structuredOutput"));
      const requested: VisibleActionsInput = {
        actions: needsSubmitAction ? [...effectiveActions, SUBMIT_ANSWER_ACTION] : effectiveActions,
        disabledTools: restored.request.disabledTools,
      };
      const visible = visibleFor(harness, callsOf(requested));
      const rules = grantOfSession(issuer, requested, visible);
      return { requested, visible, rules, narrowedByIssuer };
    };

    const issuerForAttach = (ref: SessionRef, caller: Caller, restored: ReturnType<typeof lastLaunchOf>): Caller => {
      const ownerRun = ownerRunOf(ref);
      if (ownerRun !== undefined) {
        if (runGrantClosed(ownerRun)) {
          throw new SessionRefusal("ended-session", "the owning run's grant is closed");
        }
        if (caller.kind === "client" && caller.principal?.kind === "run") return caller;
        return callerOf(principalOf("run", ownerRun));
      }
      return caller.kind === "handler" ? restored?.parent ?? caller : caller;
    };

    /**
     * A resume the harness cannot do because it never wrote the session down.
     *
     * A session that never ran a turn has nothing on disk: once its process is gone, the harness
     * rightly answers that it knows no such session. That answer is not a transient failure — the
     * session has to be started again, not attached — so the message says so, and a workflow
     * composite reading the failure knows a fresh session may be started in its place. Every other
     * failure, and every session that ran a turn, is passed on untouched.
     */
    const resumeFailureOf = (ref: SessionRef, error: unknown): unknown => {
      const message = error instanceof Error ? error.message : String(error);
      const count = countOf(ref);
      if (count.last + count.offset > 0) return error;
      if (!isMissingSessionMessage(message)) return error;
      return new SessionRefusal(SESSION_NOT_FOUND_CODE, `the session "${ref}" ${ZERO_TURN_MISSING_SESSION}: ${message}`);
    };

    const attachLocked = async (params: {
      ref: SessionRef;
      id: SessionId;
      control: SessionControl;
      caller: Caller;
      ctx: ActionContext;
      prompt?: Prompt;
      rawPrompt?: Prompt;
      goal?: GoalPrompt;
      effort?: string;
      context?: ContextMode;
      visible?: VisibleActionsInput;
      check?: () => void;
      admitSlot?: boolean;
      requireSubmitAnswer?: boolean;
      mcpTurnFence?: true;
    }): Promise<z.output<typeof sessionResume.output>> => {
      const { ref, id, control, caller, ctx, prompt, rawPrompt, goal: resumeGoal, effort: requestedEffort, context: requestedContext, visible: explicitVisible, check, admitSlot = false, requireSubmitAnswer = false } = params;
      if (ended(ref)) {
        throw new SessionRefusal("ended-session", "the session has ended");
      }
      resuming.set(ref, (resuming.get(ref) ?? 0) + 1);
      let slot: Slot | undefined;
      let publishing = false;
      let observedResume = false;
      let resumeCwd: string | undefined;
      let resumeMode: SessionMode | undefined;
      let resumeSandbox: string | undefined;
      let resumeSessionId: NiwaSessionId | undefined;
      let resumeMark: string | undefined;
      let issuedFreshMark: string | undefined;
      try {
        const resumeHasTurn = prompt !== undefined && hasTurn(prompt);
        const resumeBinding = bindings.find((b) => b.instance.id === id.harness);
        slot =
          admitSlot && resumeHasTurn
            ? await admission.admit({
                actor: actorKeyOf(caller),
                action: sessionResume.name,
                harness: id.harness,
                ...(routeModelOf(ref) === undefined ? {} : { model: routeModelOf(ref) }),
                ...(resumeBinding?.instance.model === undefined ? {} : { bindingDefaultModel: resumeBinding.instance.model }),
                session: ref,
                originKind: originKindOf(caller),
                ...(callerRunOf(caller) === undefined ? {} : { run: callerRunOf(caller) }),
                inputPayload: { session: ref, prompt: rawPrompt },
                grantRef: actorKeyOf(caller),
                policy: { driverMode: "caller", autoRetry: false },
                signal: ctx.signal,
              })
            : undefined;
        check?.();
        checkActiveControl(ref, caller);
        if (ended(ref)) {
          throw new SessionRefusal("ended-session", "the session has ended");
        }
        slot?.beginDispatch?.({ signal: ctx.signal });
        const restored = lastLaunchOf(ref);
        const owned = startedOf(ref);
        const ownerRun = ownerRunOf(ref);
        resumeSessionId = owned?.id;
        resumeMode = owned?.mode;

        const issuer = issuerForAttach(ref, caller, restored);
        const upgradingForAsk =
          requireSubmitAnswer === true &&
          options.niwaMcp !== undefined &&
          !supports(instanceOf(bindings, id.harness), "control", "structuredOutput") &&
          !grantHasSubmitAnswer(restored);
        const { requested, visible, rules, narrowedByIssuer } = narrowRequestedForIssuer(
          issuer,
          id.harness,
          restored,
          explicitVisible,
          owned,
          ownerRun,
          upgradingForAsk,
        );

        const priorState = await control.state(id);
        const alreadyFenced = owned !== undefined && mcpTurnProtected(owned.id);
        const upgradeFence = !alreadyFenced && (params.mcpTurnFence === true || options.mcpTurnFenceFor?.({
          api, caller, stage: "resume", harness: id.harness, sessionId: owned?.id,
        }) === true);
        const fenced = alreadyFenced || upgradeFence;
        if (upgradeFence && (owned === undefined || priorState !== "unknown" || resumeHasTurn)) {
          throw new SessionRefusal("mcp-turn-requires-cold-resume", "Resume a managed Pi session cold and without a prompt to enable the fence");
        }
        if (fenced) requireMcpTurnTransport(id.harness, visible.actions);
        const markClosed = restored !== undefined && sessionGrantClosed(restored.mark);
        const gone = priorState === "unknown" || markClosed || upgradingForAsk;
        if (gone && (options.environmentContext !== undefined || launchEnvironment.current(ref) !== undefined)) {
          if (launchingContext.has(ref)) throw new SessionRefusal("context-launch-in-progress", "another cold launch is preparing its context");
          launchingContext.add(ref);
          publishing = true;
        }
        const launches = explicitVisible !== undefined || gone;
        const startedIn = restored?.cwd ?? owned?.cwd;
        resumeCwd = startedIn;
        const inheritedBox = owned?.parentSession !== undefined ? owned.boxAccess : undefined;
        const request = owned?.box === false || owned?.box === "harness" ? owned.box : owned?.box ?? inheritedBox;
        const resumeBoxChoice = resolveBoxChoice(id.harness, request, inheritedBox);
        if (launches) {
          requirePlainChild(request, issuer);
          requireHarnessBox(resumeBoxChoice, issuer);
        }
        let launch = launches ? await launchFor(rules, startedIn, id.harness, request, issuer, inheritedBox, owned?.mode, visible.actions) : undefined;
        resumeSandbox = launch === undefined ? undefined : launchSandboxName(launch);
        const tools = launch === undefined ? undefined : toolsOfSession(owned?.tools, launch.tools);
        // Bind one stable session:<mark> grant per logical session for its lifetime until logical
        // session.end (or an explicit run handoff that closed the previous run's grant).
        const reuseMark = restored !== undefined && !markClosed;
        const mark = reuseMark ? restored.mark : randomUUID();
        const realPrompt = prompt !== undefined && hasTurn(prompt);
        // Let host signal handlers veto resume before mutating turn counters, preparing environment artifacts, or launching the harness.
        try {
          const verdict = signalBus.state === "active"
            ? await signalBus.bail(SessionBeforeResume, {
                session: ref,
                harness: id.harness,
                ...(startedIn === undefined ? {} : { cwd: startedIn }),
                ...((requestedEffort ?? owned?.effort) === undefined ? {} : { effort: requestedEffort ?? owned?.effort }),
                coldLaunch: gone,
                hasPrompt: realPrompt,
                caller: signalCallerOf(caller),
              })
            : { bailed: false as const };
          if (verdict.bailed) {
            observedResume = true;
            observeLaunch({
              stage: "resume",
              outcome: "refused",
              harness: id.harness,
              ...(resumeSessionId === undefined ? {} : { session: resumeSessionId }),
              ref,
              ...(startedIn === undefined ? {} : { cwd: startedIn }),
              ...(resumeMode === undefined ? {} : { mode: resumeMode }),
              ...(resumeSandbox === undefined ? {} : { sandbox: resumeSandbox }),
              refusalCode: verdict.value.code,
              reason: verdict.value.reason,
            });
            throw new SessionRefusal(verdict.value.code, verdict.value.reason);
          }
        } catch (error) {
          if (launch?.boxed !== undefined) rmSync(launch.boxed.temp, { recursive: true, force: true });
          throw error;
        }
        // If the previous process was still alive but its grant was closed, stop it before cold-launching a new one.
        if (gone && priorState !== "unknown") {
          pool.releaseSession(ref);
          await control.close?.(id);
        }
        // Evict LRU idle warm processes on this harness if maxWarm / cap is reached before cold launch.
        if (gone) {
          pool.releaseSession(ref);
          await pool.makeRoom(id.harness, ref);
        }
        // A process that is launched again counts its turns from 1: the records go on from the last.
        if (gone) restart(ref);
        if (launches) resumeMark = mark;
        const contextPlan = gone ? await launchEnvironment.prepare(ctx, {
          mark, session: ref, harness: id.harness, stage: "coldResume", control, cwd: startedIn,
          temp: launch?.boxed?.temp, request: launch?.boxed?.box, model: modelOf(ref), mode: owned?.mode,
          tools, disabled: visible.disabledTools, previous: launchEnvironment.current(ref),
        }).catch((error: unknown) => {
          if (launch?.boxed !== undefined) rmSync(launch.boxed.temp, { recursive: true, force: true });
          throw error;
        }) : undefined;
        launch = withPreparedBox(launch, contextPlan);
        check?.();
        checkActiveControl(ref, caller);
        const tokenParent =
          ownerRun === undefined && issuer.kind === "client" && issuer.principal?.kind === "run"
            ? (restored?.parent ?? persistentGrantParentOf(issuer))
            : issuer;
        if (upgradeFence && owned !== undefined) {
          ctx.db.transaction((tx) => tx.emit(SessionMcpTurnProtected, { sessionId: owned.id }));
        }
        const token =
          reuseMark && explicitVisible === undefined && !narrowedByIssuer && !upgradingForAsk
            ? api.issueToken("session", mark, { parent: tokenParent, ...(fenced ? { mcpTurnFence: "required" } : {}) })
            : tokenFor(mark, rules, tokenParent, fenced);
        if (!reuseMark) issuedFreshMark = mark;
        // A warm Pi process keeps its server and its credential. A cold launch replaces both.
        const mcpTransport = fenced && gone ? mcpTransportFor(mark, tokenParent) : undefined;
        const servers = launches && (!fenced || gone) ? serversOf(visible.actions, mark, token, mcpTransport) : undefined;
        // Record newly minted mark before the harness takes it on so its MCP server finds the session.
        if (!reuseMark) {
          ctx.db.transaction((tx) => {
            const markedRec = markSynced(tx.emit(SessionMarked, { session: ref, mark }));
            dbRecordMark(tx.client, ref, mark, markedRec.at);
          });
        }
        const started = startedOf(ref);
        const mode = started?.mode;
        const effort = requestedEffort ?? started?.effort;
        const effectiveContext: ContextMode | undefined =
          requestedContext ?? (started !== undefined ? (started.context ?? DEFAULT_CONTEXT_MODE) : undefined);
        const passContext = requestedContext !== undefined || (gone && effectiveContext !== undefined);
        resumeMode = mode;
        const model = modelOf(ref);
        const resumeWith = (text?: string) => recording(mark, id.harness, launch, ctx, () => {
          check?.();
          checkActiveControl(ref, caller);
          const resumeOpts = {
            ...(contextPlan === undefined ? {} : { systemAppend: contextPlan.systemAppend }),
            ...(mode === undefined ? {} : { mode }),
            ...(effort === undefined ? {} : { effort }),
            ...(model === undefined ? {} : { model }),
            ...(passContext && effectiveContext !== undefined ? { context: effectiveContext } : {}),
            ...blocksOfSession(started),
            ...(resumeGoal === undefined ? {} : { goal: resumeGoal }),
            ...(prompt === undefined ? {} : { prompt: withTurnContext(prompt, text) }),
            ...(launches && startedIn !== undefined ? { cwd: startedIn } : {}),
            ...(launches && requested !== undefined ? { visible } : {}),
            ...(servers === undefined ? {} : { servers }),
            env: { [TOKEN_ENV]: token, ...launchEnv(launch) },
            reverse: reverse.handlerFor(rules, ownerRun === undefined ? starterOf(issuer) : owner, ownToolPrefix(visible.actions)),
            ...launchOptions(launch, mark),
            ...(tools === undefined ? {} : { tools }),
          };
          return control.resume(id, resumeOpts).catch((error: unknown) => {
            throw resumeFailureOf(ref, error);
          });
        });
        const trackedTurnNumber = realPrompt && (gone || priorState === "idle")
          ? (gone
              ? countOf(ref).offset + 1
              : Math.max(countOf(ref).last, ...acceptedTurns(ref).map((t) => t.turn)) + 1)
          : undefined;
        const operation = realPrompt ? ctx.operationId : undefined;
        let finishPending: (() => void) | undefined;
        let pendingEntry: { done: Promise<void>; operation: string } | undefined;
        if (trackedTurnNumber !== undefined && operation !== undefined) {
          const done = new Promise<void>((resolve) => {
            finishPending = resolve;
          });
          pendingEntry = { done, operation };
          const set = pendingTracked.get(ref) ?? new Set();
          set.add(pendingEntry);
          pendingTracked.set(ref, set);
        }
        let receipt: DeliveryReceipt | undefined;
        let handle: z.output<typeof SessionTurnHandle> | undefined;
        let startLease: (() => void) | undefined;
        if (realPrompt) {
          releasePendingStartLease(ref);
          startLease = pool.acquireTurn(ref);
          pendingStartLeases.set(ref, startLease);
        }
        try {
          if (gone) {
            // Bind the revision before dispatch so a restart can find an unsettled first input.
            await launchEnvironment.ready(ctx, ref, contextPlan);
            await withDispatchingTurnOp(ref, slot?.lease, () =>
              launchEnvironment.first(ctx, contextPlan, ctx.operationId, realPrompt, resumeWith, undefined, ref),
            );
          } else {
            await withDispatchingTurnOp(ref, slot?.lease, () =>
              launchEnvironment.input(ctx, ref, ctx.operationId, realPrompt, resumeWith),
            );
          }
          if (gone && requestedContext !== undefined && started !== undefined && requestedContext !== started.context) {
            ctx.db.transaction((tx) => {
              dbUpdateContext(tx.client, ref, requestedContext);
            });
          }
          if (trackedTurnNumber !== undefined && operation !== undefined) {
            const digest = createHash("sha256").update(stableJson([ref, rawPrompt])).digest("hex");
            receipt = { status: "started", turn: trackedTurnNumber };
            handle = { session: ref, operation, turn: trackedTurnNumber };
            await ctx.emit(SessionInputSending, { session: ref, operation, digest });
            await ctx.emit(SessionInputSettled, { session: ref, operation, outcome: { status: "accepted", receipt }, track: {} });
          } else if (realPrompt) {
            receipt = { status: "queued" };
          }
          if (startLease !== undefined && (!gone && priorState === "running")) {
            // On a warm resume into an already-running turn, follow() holds the active turnLease.
            if (pendingStartLeases.get(ref) === startLease) pendingStartLeases.delete(ref);
            startLease();
            startLease = undefined;
          }
        } catch (error) {
          if (startLease !== undefined) {
            if (pendingStartLeases.get(ref) === startLease) pendingStartLeases.delete(ref);
            startLease();
            startLease = undefined;
          }
          throw error;
        } finally {
          if (pendingEntry !== undefined) {
            const set = pendingTracked.get(ref);
            set?.delete(pendingEntry);
            if (set !== undefined && set.size === 0) pendingTracked.delete(ref);
            finishPending?.();
          }
        }
        slot?.reached(ref, receipt ?? { status: "started" });
        if (realPrompt && receipt !== undefined && receipt.status !== "handled" && receipt.status !== "delivered") {
          bindTurnOp(ref, receipt.turn, slot?.lease);
        }
        if (!ended(ref)) {
          pool.register({
            ref,
            id,
            harness: id.harness,
            processModel: processModelOf(id.harness),
            ...(startedIn === undefined ? {} : { cwd: startedIn }),
            control,
          });
          follow(control, ref, id);
          // A cold process may have restarted with the goal paused by the harness: read it back so
          // the projection shows the restart reason and the operator can resume it explicitly.
          void reconcileGoalFromHarness(ref);
        }
        issuedFreshMark = undefined;
        observedResume = true;
        observeLaunch({
          stage: "resume",
          outcome: "resumed",
          harness: id.harness,
          ...(resumeSessionId === undefined ? {} : { session: resumeSessionId }),
          ref,
          ...(startedIn === undefined ? {} : { cwd: startedIn }),
          ...(effort === undefined ? {} : { effort }),
          ...(mode === undefined ? {} : { mode }),
          ...(resumeSandbox === undefined ? {} : { sandbox: resumeSandbox }),
        });
        return {
          resumed: true,
          ...(resumeSessionId === undefined ? {} : { session: resumeSessionId }),
          ref,
          ...(startedIn === undefined ? {} : { cwd: startedIn }),
          ...(effort === undefined ? {} : { effort }),
          ...(mode === undefined ? {} : { mode }),
          ...(effectiveContext === undefined ? {} : { context: effectiveContext }),
          coldLaunch: gone,
          ...(operation === undefined ? {} : { operation }),
          ...(receipt === undefined ? {} : { receipt }),
          ...(handle === undefined ? {} : { handle }),
        };
      } catch (error) {
        slot?.release();
        if (issuedFreshMark !== undefined && !sessionGrantClosed(issuedFreshMark)) {
          await api.call(actionName("access.grant.close"), {
            principal: principalOf("session", issuedFreshMark),
            reason: FAILED_LAUNCH_GRANT_REASON,
          }).catch(() => undefined);
        }
        let hints: DenialHint[] | undefined;
        if (resumeMark !== undefined) {
          const view = boxViews.get(resumeMark);
          boxViews.delete(resumeMark);
          const explained = diagnosis(resumeMark, view, error);
          attachWireHints(error, explained.hints);
          hints = explained.hints;
        }
        if (!observedResume) {
          observeLaunch({
            stage: "resume",
            outcome: error instanceof SessionRefusal ? "refused" : "failed",
            harness: id.harness,
            ...(resumeSessionId === undefined ? {} : { session: resumeSessionId }),
            ref,
            ...(resumeCwd === undefined ? {} : { cwd: resumeCwd }),
            ...(resumeMode === undefined ? {} : { mode: resumeMode }),
            ...(resumeSandbox === undefined ? {} : { sandbox: resumeSandbox }),
            ...(error instanceof SessionRefusal ? { refusalCode: error.code } : {}),
            reason: error instanceof Error ? error.message : String(error),
            ...(hints === undefined ? {} : { hints }),
          });
        }
        throw error;
      } finally {
        if (publishing) launchingContext.delete(ref);
        const left = (resuming.get(ref) ?? 1) - 1;
        if (left === 0) resuming.delete(ref);
        else resuming.set(ref, left);
      }
    };

    /**
     * Ensure a live process is attached to this conversation under a valid grant before delivering
     * an ask, send, or retry continuation. Serialized per conversation so two processes never attach
     * simultaneously.
     */
    const ensureAttached = async (
      ref: SessionRef,
      caller: Caller,
      ctx: ActionContext,
      opts?: { check?: () => void; context?: ContextMode; requireSubmitAnswer?: boolean },
    ): Promise<void> => {
      if (ended(ref)) {
        throw new SessionRefusal("ended-session", "the session has ended");
      }
      const id = sessionOf(ref);
      const binding = bindings.find((one) => one.instance.id === id.harness);
      if (binding?.control === undefined) return;
      const control = binding.control;
      const needsAskUpgrade = (): boolean =>
        opts?.requireSubmitAnswer === true &&
        options.niwaMcp !== undefined &&
        !supports(binding.instance, "control", "structuredOutput") &&
        !grantHasSubmitAnswer(lastLaunchOf(ref));

      for (;;) {
        if (needsAskUpgrade()) {
          while (!ended(ref) && (await control.state(id)) === "running") {
            ctx.signal?.throwIfAborted();
            await api.untilCommit(200, ctx.signal);
          }
        }
        let retryRunning = false;
        await withSessionLock(ref, async () => {
          if (ended(ref)) {
            throw new SessionRefusal("ended-session", "the session has ended");
          }
          opts?.check?.();
          checkActiveControl(ref, caller);
          const priorState = await control.state(id);
          const restored = lastLaunchOf(ref);
          const markClosed = restored !== undefined && sessionGrantClosed(restored.mark);
          const upgradingForAsk = needsAskUpgrade();
          if (upgradingForAsk && priorState === "running") {
            retryRunning = true;
            return;
          }
          if (priorState !== "unknown" && !markClosed && !upgradingForAsk) return;
          if (!supports(binding.instance, "control", "resume") && !markClosed && !upgradingForAsk) return;
          requireAbility(binding.instance, "control", "resume");
          await attachLocked({
            ref,
            id,
            control,
            caller,
            ctx,
            context: opts?.context,
            check: opts?.check,
            requireSubmitAnswer: opts?.requireSubmitAnswer,
          });
        });
        if (!retryRunning) return;
      }
    };

    const resumeAction = (check?: () => void) => action(sessionResume, {
      // A resume that was cut off may have happened, so it is not made again.
      recovery: "do-not-repeat",
      effect: "write",
      world: "local",
      run: async (input, ctx) => {
        if (input.goal !== undefined) {
          requireGoalOperator(ctx.caller, "session.goal.create", "resume a session with a goal");
        }
        const { ref, id, control } = controlOf(input.session, "resume", ctx.caller);
        const instance = instanceOf(bindings, id.harness);
        if (input.effort !== undefined) {
          requireLaunch(instance.id, instance.sides.control?.launch ?? { model: false, effort: [], modes: [] }, { effort: input.effort });
        }
        const rawPrompt = input.prompt;
        requireAttachments(id.harness, "resume", instance.sides.control?.attachments, rawPrompt?.attachments);
        const resolvedResumeAttachments = resolveAttachments(rawPrompt?.attachments, ctx.caller);
        const prompt =
          rawPrompt === undefined || resolvedResumeAttachments === undefined
            ? rawPrompt
            : { ...rawPrompt, attachments: resolvedResumeAttachments };
        checkActiveControl(ref, ctx.caller);
        if (input.goal !== undefined) {
          requireGoalOption(instance, input.goal);
          if (prompt === undefined || !hasTurn(prompt)) {
            // No prompt to carry the goal: the session is attached first and the goal is then
            // created on it, with the objective the caller gave.
            const objective = input.goal.objective;
            if (objective === undefined) {
              throw new ValidationError("a resume goal without a prompt needs an objective");
            }
            const attached = await withSessionLock(ref, () =>
              attachLocked({
                ref,
                id,
                control,
                caller: ctx.caller,
                ctx,
                effort: input.effort,
                context: input.context,
                visible: input.visible,
                check,
                mcpTurnFence: input.mcpTurnFence,
              }),
            );
            const { objective: _objective, ...rest } = input.goal;
            const goalControl = goalControlFor(input.session, ctx.caller, "create a goal").goal;
            const { goal } = await withSessionLock(ref, () => goalControl.create(id, { objective, ...rest }));
            await recordGoalSnapshot(ref, { goal }, ctx.db);
            return { ...attached };
          }
        }
        const answer = await withSessionLock(ref, () =>
          attachLocked({
            ref,
            id,
            control,
            caller: ctx.caller,
            ctx,
            prompt,
            rawPrompt,
            ...(input.goal === undefined ? {} : { goal: goalPromptPayload(input.goal) }),
            effort: input.effort,
            context: input.context,
            visible: input.visible,
            check,
            admitSlot: true,
            mcpTurnFence: input.mcpTurnFence,
          }),
        );
        const compacted =
          input.detail === "full"
            ? answer
            : (() => {
                const copy = { ...answer };
                if (copy.coldLaunch === false) delete copy.coldLaunch;
                if (copy.handle !== undefined && copy.operation === copy.handle.operation) {
                  delete copy.operation;
                }
                return copy;
              })();
        if (input.waitMs !== undefined && compacted.handle !== undefined) {
          const result = await waitForTurn({ ...compacted.handle, timeoutMs: input.waitMs }, ctx);
          return { ...compacted, result };
        }
        return compacted;
      },
    });
    api.action(resumeAction());

    const send = async (
      input: z.output<typeof sessionSend.input>, ctx: ActionContext,
      retrying?: { track: TrackedSend; check(): void; borrowedSlot?: Slot },
    ): Promise<SendOutput> => {
      if (input.goal !== undefined) {
        requireGoalOperator(ctx.caller, "session.goal.create", "create a goal with a session message");
      }
      const { ref, id, control } = controlOf(input.session, "send", ctx.caller);
      const goalOption = input.goal;
      if (goalOption !== undefined) {
        requireGoalOption(instanceOf(bindings, id.harness), goalOption);
        // A retried one-shot goal prompt carries the goal again: the control side checks the
        // session's goal before resending a goal prompt, so a goal a dropped attempt created is
        // never created twice and its prompt is never delivered twice.
      }
      requireAttachments(id.harness, "send", instanceOf(bindings, id.harness).sides.control?.attachments, input.attachments);
      const resolvedAttachments = resolveAttachments(input.attachments, ctx.caller);
      const wantsTrack = input.track === true || input.schema !== undefined || input.waitMs !== undefined;
      const retry = input.effects === undefined && input.into === undefined && wantsTrack
        ? startedOf(ref)?.retry : input.effects?.[0];
      if (api.offers(SESSION_RETRY).length > 1) {
        throw new SessionRefusal("retry-unavailable", "at most one retry policy provider may be installed");
      }
      if (retrying === undefined && retry !== undefined && input.into !== undefined) {
        throw new SessionRefusal("retry-unavailable", "retry requires a new tracked turn, not live steering");
      }
      if (retrying === undefined && input.operation?.startsWith("session-retry:")) {
        throw new SessionRefusal("operation-conflict", "this operation prefix is reserved for sessions");
      }
      const track: TrackedSend | undefined = retrying?.track ?? (retry !== undefined || wantsTrack ? {
        ...(input.schema === undefined ? {} : { schema: input.schema }),
        ...(retry === undefined ? {} : { retry }),
      } : undefined);
      const operation = input.operation ?? (track === undefined ? undefined : ctx.operationId);
      const answerOf = (receipt: DeliveryReceipt): SendOutput => ({
        receipt,
        ...(track === undefined || operation === undefined ? {} : {
          handle: { session: ref, operation, ...(receipt.turn === undefined ? {} : { turn: receipt.turn }) },
        }),
      });
      // Check the schema before dispatch. Keep the legacy digest for existing operation ids.
      if (input.schema !== undefined) z.fromJSONSchema(input.schema);
      const message = input.schema === undefined ? input.message
        : `${input.message}\n\nReturn only JSON that matches this JSON Schema:\n${stableJson(input.schema)}`;
      const admitForSend = async (): Promise<Slot> => {
        if (retrying?.borrowedSlot !== undefined) return retrying.borrowedSlot;
        const bindingDefault = bindings.find((b) => b.instance.id === id.harness)?.instance.model;
        if (input.into === "turn") {
          const steerable = admission.borrowIfSteerable(ref, id.harness, routeModelOf(ref));
          if (steerable !== undefined) return steerable;
        }
        return await admission.admit({
          actor: actorKeyOf(ctx.caller),
          ...(operation !== undefined && retry !== undefined ? { clientKey: `${ref}\0${operation}` } : {}),
          action: sessionSend.name,
          harness: id.harness,
          ...(routeModelOf(ref) === undefined ? {} : { model: routeModelOf(ref) }),
          ...(bindingDefault === undefined ? {} : { bindingDefaultModel: bindingDefault }),
          session: ref,
          originKind: originKindOf(ctx.caller),
          ...(callerRunOf(ctx.caller) === undefined ? {} : { run: callerRunOf(ctx.caller) }),
          inputPayload: {
            kind: "send-retry",
            session: ref,
            message: input.message,
            ...(goalOption === undefined ? {} : { goal: goalOption }),
            ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
            ...(input.schema === undefined ? {} : { schema: input.schema }),
            ...(input.effects === undefined ? {} : { effects: input.effects }),
            ...(operation === undefined ? {} : { logicalOperation: operation }),
          },
          grantRef: actorKeyOf(ctx.caller),
          policy: {
            driverMode: "caller",
            ...(retry === undefined ? {} : { effect: retry }),
            autoRetry: track !== undefined && retry !== undefined,
          },
          signal: ctx.signal,
        });
      };
      const deliver = async (slot: Slot): Promise<DeliveryReceipt> => {
        try {
          if (retrying !== undefined) await waitForInterrupt(ref);
          retrying?.check();
          checkActiveControl(ref, ctx.caller);
          if (launchingContext.has(ref)) throw new SessionRefusal("context-launch-in-progress", "a cold launch is preparing its context");
          slot.beginDispatch?.({ signal: ctx.signal });
          const hasAttachments = resolvedAttachments !== undefined && resolvedAttachments.length > 0;
          const sendOptions: SendOptions | undefined =
            input.into === undefined && !hasAttachments && goalOption === undefined
              ? undefined
              : {
                  ...(input.into === undefined ? {} : { into: input.into }),
                  ...(hasAttachments ? { attachments: resolvedAttachments } : {}),
                  ...(goalOption === undefined ? {} : { goal: goalPromptPayload(goalOption) }),
                };
          const receipt = await withDispatchingTurnOp(ref, slot.lease, () =>
            launchEnvironment.input(ctx, ref, operation ?? ctx.operationId,
              input.message.trim() !== "" || hasAttachments, text => {
                retrying?.check();
                checkActiveControl(ref, ctx.caller);
                if (launchingContext.has(ref)) throw new SessionRefusal("context-launch-in-progress", "a cold launch is preparing its context");
                return control.send(id, text === undefined ? message : `${text}

${message}`,
                  sendOptions);
              }, input.into === undefined),
          );
          if (goalOption !== undefined) await reconcileGoalFromHarness(ref, ctx.db);
          const numberedReceipt = receipt.turn === undefined ? receipt : { ...receipt, turn: numbered(ref, receipt.turn) };
          slot.reached(ref, numberedReceipt);
          if (numberedReceipt.status !== "handled" && numberedReceipt.status !== "delivered") {
            bindTurnOp(ref, numberedReceipt.turn, slot.lease);
          }
          return numberedReceipt;
        } catch (error) {
          const normalizedFail = normalizeDispatchError(error, retryNow());
          if (slot.lease !== undefined && normalizedFail !== undefined) {
            ledger.recordFailure({
              op: slot.lease.op,
              attempt: slot.lease.attempt,
              failure: normalizedFail,
              delivery: normalizedFail.delivery ?? (effectPossibleAfter(error) ? "unknown" : "not-sent"),
              errorMessage: error instanceof Error ? error.message : String(error),
            });
          } else {
            slot.release("send-failed");
          }
          throw error;
        }
      };
      if (operation === undefined) {
        const releaseDispatch = pool.acquireTurn(ref);
        try {
          checkActiveControl(ref, ctx.caller);
          await ensureAttached(ref, ctx.caller, ctx, { check: retrying?.check });
          return answerOf(await deliver(await admitForSend()));
        } finally {
          releaseDispatch();
        }
      }

      const body =
        [
          input.message,
          input.into ?? null,
          ...(input.attachments === undefined || input.attachments.length === 0 ? [] : [input.attachments]),
          ...(goalOption === undefined ? [] : [goalOption]),
        ];
      const digest = createHash("sha256").update(track === undefined ? JSON.stringify(body) : stableJson([...body, track])).digest("hex");
      const conflict = () => new SessionRefusal("operation-conflict", `operation "${operation}" was a send of another message into this session`);
      const key = JSON.stringify([ref, operation]);
      const running = sendsRunning.get(key);
      if (running !== undefined) {
        if (running.digest !== digest) throw conflict();
        return await running.answer;
      }
      const before = inputOf(ref, operation);
      if (before !== undefined) {
        if (before.digest !== digest) throw conflict();
        if (before.outcome?.status === "accepted") return answerOf(before.outcome.receipt);
        if (before.outcome?.status !== "unsent") {
          throw new InputPossiblySent(id.harness, "send", before.outcome?.reason ?? "the send was cut off before its outcome was known");
        }
        // A replay of this same step reads its final refusal. A separate call may retry it.
        if (operation === ctx.operationId) throw new InputNotSent(id.harness, "send", before.outcome.reason);
      }

      const run = async (): Promise<SendOutput> => {
        const releaseDispatch = pool.acquireTurn(ref);
        try {
          if (retrying !== undefined) await waitForInterrupt(ref);
          retrying?.check();
          checkActiveControl(ref, ctx.caller);
          await ensureAttached(ref, ctx.caller, ctx, { check: retrying?.check });
          // Wait for capacity before writing an intent that would otherwise mean possibly sent.
          const slot = await admitForSend();
          try {
            if (retrying !== undefined) await waitForInterrupt(ref);
            retrying?.check();
            checkActiveControl(ref, ctx.caller);
            await ctx.emit(SessionInputSending, { session: ref, operation, digest });
          } catch (error) {
            slot.release("pre-sending-failed");
            throw error;
          }
          const pending = pendingTracked.get(ref) ?? new Set<{ done: Promise<void>; operation: string }>();
          const done = Promise.withResolvers<void>();
          const waiting = track === undefined ? undefined : { done: done.promise, operation };
          if (waiting !== undefined) {
            pending.add(waiting);
            pendingTracked.set(ref, pending);
          }
          try {
            const outcome = await outcomeOf(deliver(slot));
            await ctx.emit(SessionInputSettled, { session: ref, operation, outcome, ...(track === undefined ? {} : { track }) });
            // The receipt names the turn of a send that an interrupt of the session was confirmed over while it
            // had no receipt: the turn ends as interrupted, and nothing of it is retried.
            if (track !== undefined && interrupting.get(ref)?.inputs.has(operation)) {
              await cancelRetry(ref, track, outcome.status === "accepted" ? outcome.receipt.turn : undefined,
                (data) => ctx.emit(SessionRetryCancelled, data));
            }
            switch (outcome.status) {
              case "accepted": return answerOf(outcome.receipt);
              case "unsent": throw new InputNotSent(id.harness, "send", outcome.reason);
              case "possibly-sent": throw new InputPossiblySent(id.harness, "send", outcome.reason);
            }
          } finally {
            if (waiting !== undefined) {
              pending.delete(waiting);
              if (pending.size === 0) pendingTracked.delete(ref);
              done.resolve();
            }
          }
        } finally {
          releaseDispatch();
        }
      };
      const answer = run();
      sendsRunning.set(key, { digest, answer });
      try {
        return await answer;
      } finally {
        sendsRunning.delete(key);
      }
    };

    // Retry dispatch is strictly owned internally by the host `OperationsLedger` scheduler;
    // the legacy `retry/continue` caller gate and publicly callable retry dispatch are removed.

    const sendTracked = async (input: z.output<typeof sessionTurnSend.input>, ctx: ActionContext) => {
      const { receipt, handle } = await send({ ...input, track: true }, ctx);
      if (handle === undefined) throw new Error("a tracked send must have a handle");
      return { receipt, handle };
    };

    /**
     * The settled outcome of one tracked turn, as the journal holds it now: the exact semantics of
     * `session.turn-wait` for a single turn, with `undefined` while the turn can still settle.
     */
    const settledOf = (
      ref: SessionRef,
      sent: { seq: ReturnType<typeof seq>; digest: string; outcome?: InputOutcome; track?: TrackedSend },
      journal: JournalReader,
    ): z.output<typeof TurnSettledResult> | undefined => {
      if (sent.outcome?.status !== "accepted") return { status: "ended", how: "unknown" };
      const turn = sent.outcome.receipt.turn;
      if (sent.outcome.receipt.status === "handled") return { status: "handled" };
      if (turn === undefined) return { status: "ended", how: "unknown" };
      if (sent.track?.retry !== undefined && retryCancelled(ref, sent.track.lineage?.logicalTurn ?? turn, journal)) {
        return { status: "ended", how: "interrupted" };
      }
      const stored = journal.find({ type: SessionTurnResult.name, field: "session", equals: ref })
        .map((row) => SessionTurnResult.schema.parse(row.data))
        .find((row) => row.turn === turn);
      const result = stored === undefined ? undefined : hydrateTurnResult(stored, api.artifacts);
      if (result !== undefined) {
        const retry = retryRows(ref, journal).find((row) => row.previousTurn === turn);
        if (retry !== undefined) {
          const stopped = retryStopped(retry, journal);
          if (stopped?.reason === "interrupted") return { status: "ended", how: "interrupted" };
          const next = stopped === undefined ? inputOf(ref, retry.operation) : undefined;
          if (stopped?.reason === "dispatch-failed" || (next?.outcome?.status === "accepted" && next.outcome.receipt.turn === undefined)) {
            return { status: "ended", how: "unknown", diagnostic: "the continuation could not be confirmed" };
          }
          if (next?.outcome?.status === "accepted") return settledOf(ref, next, journal);
          if (stopped === undefined) return ended(ref) ? { status: "ended", how: "interrupted" } : undefined;
        }
        const usage = result.usage === undefined ? {} : { usage: result.usage };
        if (result.how !== "completed") return {
          status: "ended", how: result.how,
          ...(result.diagnostic === undefined ? {} : { diagnostic: result.diagnostic }),
          ...(result.failure === undefined ? {} : { failure: result.failure }),
          ...usage,
        };
        if (result.answer === undefined || result.answer.trim() === "") return { status: "no-answer" };
        if (sent.track?.schema === undefined) return { status: "completed", value: result.answer, ...usage };
        const text = result.answer.trim();
        const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
        let value: unknown;
        try {
          value = JSON.parse(fenced?.[1] ?? text);
        } catch {
          return { status: "invalid-answer" };
        }
        const parsed = z.fromJSONSchema(sent.track.schema).safeParse(value);
        return parsed.success ? { status: "completed", value: z.json().parse(parsed.data), ...usage } : { status: "invalid-answer" };
      }

      if (sent.track?.retry !== undefined && ended(ref)) return { status: "ended", how: "interrupted" };
      const after = sent.seq;
      if (after <= openingSeq() || (!followed.has(ref) && !attaching.has(ref) && !resuming.has(ref)) || turn <= countOf(ref).offset ||
        journal.find({ type: SessionEnded.name, field: "session", equals: ref, after }).length > 0 ||
        journal.find({ type: SessionDetached.name, field: "session", equals: ref, after }).length > 0) {
        return { status: "ended", how: "unknown" };
      }
      return undefined;
    };

    const settledOfPendingHandle = (
      ref: SessionRef,
      operation: string,
      journal: JournalReader,
    ): z.output<typeof TurnSettledResult> | undefined => {
      const journalSettled = settledResultOf(journal, ref, operation);
      if (journalSettled !== undefined) return journalSettled;
      const pendingOp = ledger.findOperationForHandle(ref, operation);
      if (pendingOp !== undefined) {
        if (
          pendingOp.state === "prepared" ||
          pendingOp.state === "queued" ||
          pendingOp.state === "reserved" ||
          pendingOp.state === "dispatching" ||
          pendingOp.state === "retry_due" ||
          pendingOp.state === "cancelling" ||
          (pendingOp.state === "running" && pendingOp.action === sessionTurnSubmit.name)
        ) {
          return undefined;
        }
        if (pendingOp.state === "succeeded") {
          const inspected = ledger.inspect(pendingOp.op, "settled");
          if (inspected.status === "ready") {
            const parsed = TurnSettledResult.safeParse(inspected.result);
            if (parsed.success) return parsed.data;
          }
        }
        if (pendingOp.state === "cancelled") {
          return {
            status: "ended",
            how: "interrupted",
            ...(pendingOp.reason === null ? {} : { diagnostic: pendingOp.reason }),
          };
        }
        if (pendingOp.state === "uncertain") {
          return {
            status: "ended",
            how: "unknown",
            diagnostic: pendingOp.reason ?? "delivery outcome uncertain",
          };
        }
        const sentForTerminal = inputOf(ref, operation);
        if (sentForTerminal?.track !== undefined && sentForTerminal.outcome?.status === "accepted") {
          const viaSent = settledOf(ref, sentForTerminal, journal);
          if (viaSent !== undefined) return viaSent;
        }
        if (pendingOp.state === "failed" || pendingOp.state === "expired") {
          return {
            status: "ended",
            how: "failed",
            ...(pendingOp.reason === null ? {} : { diagnostic: pendingOp.reason }),
          };
        }
      }
      const sent = inputOf(ref, operation);
      if (sent?.track !== undefined && sent.outcome?.status === "accepted") {
        return settledOf(ref, sent, journal);
      }
      return undefined;
    };

    const waitForTurn = async (
      input: { session: z.output<typeof SessionRefInput>; operation: string; turn?: number; timeoutMs?: number },
      ctx: ActionContext,
    ): Promise<z.output<typeof TurnWaitResult>> => {
      const ref = refOf(input.session);
      authorizeControl(ref, ctx.caller);
      const sent = inputOf(ref, input.operation);
      const pendingOp = sent?.track !== undefined && sent.outcome?.status === "accepted"
        ? undefined
        : ledger.findOperationForHandle(ref, input.operation);
      if ((sent?.track === undefined || sent.outcome?.status !== "accepted") && pendingOp === undefined) {
        throw new SessionRefusal("unknown-turn", "there is no accepted tracked send under this operation in this session");
      }
      if (sent?.outcome?.status === "accepted") {
        const turn = sent.outcome.receipt.turn;
        if (input.turn !== undefined && input.turn !== turn) {
          throw new SessionRefusal("turn-mismatch", "the turn does not match the tracked send's receipt");
        }
      }

      const deadline = performance.now() + (input.timeoutMs ?? 30_000);
      for (;;) {
        ctx.signal?.throwIfAborted();
        const journal = api.journal?.();
        if (journal === undefined) return { status: "ended", how: "unknown" };
        const settled = settledOfPendingHandle(ref, input.operation, journal);
        if (settled !== undefined) return settled;
        const left = Math.ceil(deadline - performance.now());
        if (left <= 0) return { status: "timed-out" };
        // A caller that cancelled its request is released from the wait at once, not at the next poll.
        await api.untilCommit(Math.min(left, 1000), ctx.signal);
      }
    };

    const waitForCommitOrReverse = async (
      ref: SessionRef,
      ms: number,
      signal: AbortSignal | undefined,
      ignoreRequests: boolean,
    ): Promise<void> => {
      if (ignoreRequests) {
        await api.untilCommit(ms, signal);
        return;
      }
      if (reverse.openFor(ref).length > 0) return;
      const raceAbort = new AbortController();
      const onOuterAbort = () => raceAbort.abort(signal?.reason);
      if (signal?.aborted) {
        raceAbort.abort(signal.reason);
      } else {
        signal?.addEventListener("abort", onOuterAbort, { once: true });
      }
      let unsub: (() => void) | undefined;
      try {
        const opened = new Promise<void>((resolve) => {
          unsub = reverse.onOpen(ref, () => {
            raceAbort.abort();
            resolve();
          });
        });
        if (reverse.openFor(ref).length > 0) return;
        await Promise.race([
          api.untilCommit(ms, raceAbort.signal).catch((error) => {
            if (signal?.aborted) throw error;
          }),
          opened,
        ]);
      } finally {
        unsub?.();
        signal?.removeEventListener("abort", onOuterAbort);
      }
    };

    const waitForSessionTurn = async (
      input: z.output<typeof sessionTurnWait.input>,
      ctx: ActionContext,
    ): Promise<z.output<typeof sessionTurnWait.output>> => {
      const start = performance.now();
      const ref = refOf(input.session);
      authorizeControl(ref, ctx.caller);
      const sessionLabel = typeof input.session === "string" ? input.session : ref;
      const ignoreRequests = input.ignoreRequests === true;

      const waitingInputResponse = (
        requests: ReturnType<typeof reverse.openFor>,
        operation?: string,
      ) => ({
        status: "waiting-input" as const,
        session: sessionLabel,
        ...(operation === undefined ? {} : { operation }),
        elapsedMs: Math.round(performance.now() - start),
        requests,
        hint: `Session is waiting for input (${requests.map((r) => r.id).join(", ")}). Inspect with request.get or answer with request.answer, then retry session.turn-wait.`,
      });

      const stillRunningResponse = (operation?: string) => {
        const row = startedOf(ref);
        return {
          status: "still-running" as const,
          session: sessionLabel,
          ...(operation === undefined ? {} : { operation }),
          elapsedMs: Math.round(performance.now() - start),
          lastActivityAt: row?.lastActivityAt ?? row?.startedAt ?? null,
          hint:
            operation === undefined
              ? "Retry with a higher waitMs or run niwa --json session.turn-wait in the background with the same session."
              : "Retry with a higher waitMs or run niwa --json session.turn-wait in the background with the same handle.",
        };
      };

      const idleResponse = (row: ReturnType<typeof startedOf>) => {
        const state: "idle" | "ended" = row?.state === "ended" ? "ended" : "idle";
        return {
          status: "idle" as const,
          session: sessionLabel,
          state,
          lastActivityAt: row?.lastActivityAt ?? row?.startedAt ?? null,
          hint:
            state === "ended"
              ? "Session has ended; use session.read to inspect its transcript or session.resume to reopen."
              : "Session is idle with no active turn; use session.read to inspect recent output or session.send to start a new turn.",
        };
      };

      const findActiveTrackedOperation = (journal: JournalReader): string | undefined => {
        const tracked = openTracked.get(ref);
        if (tracked !== undefined && tracked.size > 0) {
          for (const op of [...tracked].reverse()) {
            if (settledOfPendingHandle(ref, op, journal) === undefined) return op;
          }
        }
        return undefined;
      };

      const waitTracked = async (operation: string): Promise<z.output<typeof sessionTurnWait.output>> => {
        const deadline = performance.now() + (input.timeoutMs ?? 30_000);
        for (;;) {
          ctx.signal?.throwIfAborted();
          const journal = api.journal?.();
          if (journal === undefined) return { status: "ended", how: "unknown" };
          const settled = settledOfPendingHandle(ref, operation, journal);
          if (settled !== undefined) return settled;
          if (!ignoreRequests) {
            const openReqs = reverse.openFor(ref);
            if (openReqs.length > 0) return waitingInputResponse(openReqs, operation);
          }
          const left = Math.ceil(deadline - performance.now());
          if (left <= 0) return stillRunningResponse(operation);
          await waitForCommitOrReverse(ref, Math.min(left, 1000), ctx.signal, ignoreRequests);
        }
      };

      // Explicit operation/handle mode (backward-compatible contract).
      if (input.operation !== undefined) {
        const sent = inputOf(ref, input.operation);
        const pendingOp =
          sent?.track !== undefined && sent.outcome?.status === "accepted"
            ? undefined
            : ledger.findOperationForHandle(ref, input.operation);
        if ((sent?.track === undefined || sent.outcome?.status !== "accepted") && pendingOp === undefined) {
          throw new SessionRefusal("unknown-turn", "there is no accepted tracked send under this operation in this session");
        }
        if (sent?.outcome?.status === "accepted") {
          const turn = sent.outcome.receipt.turn;
          if (input.turn !== undefined && input.turn !== turn) {
            throw new SessionRefusal("turn-mismatch", "the turn does not match the tracked send's receipt");
          }
        }
        return waitTracked(input.operation);
      }

      // Ergonomic `{ session }` mode: check open reverse requests first, then active tracked/running turn, else idle.
      const initialJournal = api.journal?.();
      const activeOp = initialJournal === undefined ? undefined : findActiveTrackedOperation(initialJournal);

      if (!ignoreRequests) {
        const openReqs = reverse.openFor(ref);
        if (openReqs.length > 0) return waitingInputResponse(openReqs, activeOp);
      }

      if (activeOp !== undefined) {
        return waitTracked(activeOp);
      }

      const row = startedOf(ref);
      const isActivelyRunning = row?.state === "running" && (followed.has(ref) || attaching.has(ref) || resuming.has(ref));
      if (isActivelyRunning) {
        const targetTurn = row.activeTurn;
        const startSeq = initialJournal?.last() ?? seq(0);
        const deadline = performance.now() + (input.timeoutMs ?? 30_000);
        for (;;) {
          ctx.signal?.throwIfAborted();
          const journal = api.journal?.();
          if (journal === undefined) return { status: "ended", how: "unknown" };
          const newlyTracked = findActiveTrackedOperation(journal);
          if (newlyTracked !== undefined) {
            const remaining = Math.max(0, Math.ceil(deadline - performance.now()));
            return waitForSessionTurn({ ...input, operation: newlyTracked, timeoutMs: remaining }, ctx);
          }
          const results = journal
            .find({ type: SessionTurnResult.name, field: "session", equals: ref })
            .filter((stored) =>
              targetTurn !== undefined
                ? SessionTurnResult.schema.safeParse(stored.data).data?.turn === targetTurn
                : stored.seq > startSeq,
            );
          const finished = results.at(-1);
          if (finished !== undefined) {
            const parsed = hydrateTurnResult(SessionTurnResult.schema.parse(finished.data), api.artifacts);
            const usage = parsed.usage === undefined ? {} : { usage: parsed.usage };
            if (parsed.how !== "completed") {
              return {
                status: "ended" as const,
                how: parsed.how,
                ...(parsed.diagnostic === undefined ? {} : { diagnostic: parsed.diagnostic }),
                ...(parsed.failure === undefined ? {} : { failure: parsed.failure }),
                ...usage,
              };
            }
            if (parsed.answer === undefined || parsed.answer.trim() === "") return { status: "no-answer" as const };
            return { status: "completed" as const, value: parsed.answer, ...usage };
          }
          if (!ignoreRequests) {
            const openReqs = reverse.openFor(ref);
            if (openReqs.length > 0) return waitingInputResponse(openReqs);
          }
          const latestRow = startedOf(ref);
          if (latestRow === undefined || latestRow.state !== "running") {
            return idleResponse(latestRow);
          }
          const left = Math.ceil(deadline - performance.now());
          if (left <= 0) return stillRunningResponse();
          await waitForCommitOrReverse(ref, Math.min(left, 1000), ctx.signal, ignoreRequests);
        }
      }

      return idleResponse(row);
    };

    /**
     * The group wait: every handle is resolved and the caller's right to it checked before anything is
     * reported, so one handle nothing knows refuses the whole call. The turns themselves are left
     * alone — nothing is sent, consumed or cancelled — and one deadline is shared by the group.
     */
    const waitForTurns = async (
      input: z.output<typeof sessionTurnWaitMany.input>,
      ctx: ActionContext,
    ): Promise<z.output<typeof sessionTurnWaitMany.output>> => {
      const waits = input.handles.map((handle, index) => {
        const ref = refOf(handle.session);
        authorizeControl(ref, ctx.caller);
        const sent = inputOf(ref, handle.operation);
        const pendingOp = sent?.track !== undefined && sent.outcome?.status === "accepted"
          ? undefined
          : ledger.findOperationForHandle(ref, handle.operation);
        if ((sent?.track === undefined || sent.outcome?.status !== "accepted") && pendingOp === undefined) {
          throw new SessionRefusal(
            "unknown-turn",
            `there is no accepted tracked send under operation "${handle.operation}" in this session (handle ${String(index)})`,
          );
        }
        if (sent?.outcome?.status === "accepted" && handle.turn !== undefined && handle.turn !== sent.outcome.receipt.turn) {
          throw new SessionRefusal("turn-mismatch", `the turn does not match the tracked send's receipt (handle ${String(index)})`);
        }
        return { index, handle, ref };
      });
      const deadline = performance.now() + (input.timeoutMs ?? 30_000);
      for (;;) {
        ctx.signal?.throwIfAborted();
        const journal = api.journal?.();
        const done: z.output<typeof sessionTurnWaitMany.output>["done"] = [];
        const pending: z.output<typeof sessionTurnWaitMany.output>["pending"] = [];
        for (const wait of waits) {
          const settled = journal === undefined
            ? { status: "ended", how: "unknown" } as const
            : settledOfPendingHandle(wait.ref, wait.handle.operation, journal);
          if (settled === undefined) pending.push({ index: wait.index });
          else if (input.detail === "full") done.push({ index: wait.index, result: settled });
          else {
            const text = settled.status === "completed"
              ? typeof settled.value === "string" ? settled.value : JSON.stringify(settled.value)
              : JSON.stringify(settled);
            const { session, operation } = wait.handle;
            done.push({ index: wait.index, result: {
              status: settled.status,
              preview: text.slice(0, 240),
              totalChars: text.length,
              readHint: `session.read ${JSON.stringify({ session, mode: "full" })} or session.turn-wait ${JSON.stringify({ session, operation })}`,
            } });
          }
        }
        if (input.until === "first" ? done.length > 0 : pending.length === 0) return { done, pending };
        const left = Math.ceil(deadline - performance.now());
        if (left <= 0) return { done, pending, timedOut: true };
        // A caller that cancelled its request is released from the wait at once, not at the next poll.
        await api.untilCommit(Math.min(left, 1000), ctx.signal);
      }
    };

    api.action(action(sessionSend, {
      recovery: "do-not-repeat",
      effect: "write",
      world: "local",
      run: async (input, ctx) => {
        const out = await send(input, ctx);
        if (input.waitMs !== undefined && out.handle !== undefined) {
          const result = await waitForTurn({ ...out.handle, timeoutMs: input.waitMs }, ctx);
          return { ...out, result };
        }
        return out;
      },
    }));

    const bootNonce = randomUUID();
    const MESSAGE_TARGET_PREFIX = "smt:v1:";
    const MESSAGE_MANAGED_SOURCE_RE = /^smt:v1:id:(s-[A-Za-z0-9_-]+):([a-f0-9]{16})$/;
    const activeMessageSends = new Set<SessionRef>();
    const messageSendsRunning = new Map<string, { readonly payloadHash: string; readonly promise: Promise<SessionMessage> }>();

    const clampShort = (text: string | undefined, fallback: string): string => {
      const normalized = (text ?? "").replace(/\s+/g, " ").trim();
      if (normalized.length === 0) return fallback;
      const clipped = normalized.length <= 240 ? normalized : normalized.slice(0, 240).trim();
      return clipped.length === 0 ? fallback : clipped;
    };

    const messagePrincipalKeyOf = (caller: Caller): string => {
      if (isOwnerCaller(caller)) return "owner";
      if (caller.kind !== "client") return caller.kind;
      if (caller.principal !== undefined) return `${caller.principal.kind}:${caller.principal.id}`;
      return `client:${caller.id}`;
    };

    const hasActiveSend = (ref: SessionRef): boolean => {
      if (activeMessageSends.has(ref)) return true;
      const prefix = `${JSON.stringify([ref]).slice(0, -1)},`;
      for (const key of sendsRunning.keys()) {
        if (key.startsWith(prefix)) return true;
      }
      return false;
    };

    const incarnationOf = (ref: SessionRef, started: StoredSessionRecord | undefined): string => {
      if (started === undefined) {
        return createHash("sha256").update(JSON.stringify(["external", ref])).digest("hex").slice(0, 16);
      }
      const live = followed.has(ref) && pool.has(ref);
      const gen = followGenerations.get(ref) ?? 0;
      const mark = started.grantMark ?? "";
      return createHash("sha256")
        .update(JSON.stringify([live ? bootNonce : "inactive", ref, started.id, mark, gen]))
        .digest("hex")
        .slice(0, 16);
    };

    const messageTargetSourceOf = (ref: SessionRef, started: StoredSessionRecord | undefined): string => {
      const inc = incarnationOf(ref, started);
      if (started !== undefined) {
        return `${MESSAGE_TARGET_PREFIX}id:${started.id}:${inc}`;
      }
      const id = sessionOf(ref);
      const encoded = `${MESSAGE_TARGET_PREFIX}ext:${encodeURIComponent(id.harness)}:${encodeURIComponent(id.native)}:${inc}`;
      if (encoded.length <= 256) return encoded;
      const refHash = createHash("sha256").update(ref).digest("hex").slice(0, 32);
      return `${MESSAGE_TARGET_PREFIX}ext-h:${refHash}:${inc}`;
    };

    const parseMessageTargetSource = (
      source: string,
    ): { readonly kind: "managed"; readonly id: NiwaSessionId; readonly incarnation: string } | { readonly kind: "external" } | undefined => {
      if (!source.startsWith(MESSAGE_TARGET_PREFIX)) return undefined;
      if (source.startsWith(`${MESSAGE_TARGET_PREFIX}ext:`) || source.startsWith(`${MESSAGE_TARGET_PREFIX}ext-h:`)) {
        return { kind: "external" };
      }
      const match = MESSAGE_MANAGED_SOURCE_RE.exec(source);
      if (match === null) return undefined;
      return { kind: "managed", id: match[1] as NiwaSessionId, incarnation: match[2]! };
    };

    const labelOfMessageTarget = (
      ref: SessionRef,
      started: StoredSessionRecord | undefined,
      externalInfo: SessionInfo | undefined,
    ): string => {
      const id = sessionOf(ref);
      if (started !== undefined) {
        const dir = started.cwd === undefined ? "" : basename(started.cwd).trim();
        const raw = dir.length > 0 ? `${dir} · ${id.harness} · ${started.id}` : `${id.harness} · ${started.id}`;
        return clampShort(raw, started.id);
      }
      const title = externalInfo?.title?.trim();
      const raw = title && title.length > 0 ? `${title} · ${id.harness}` : `${id.harness} · ${id.native}`;
      return clampShort(raw, id.harness);
    };

    const resolveSessionForMessageTarget = async (
      sessionInput: string,
    ): Promise<{ readonly ref: SessionRef; readonly started: StoredSessionRecord | undefined; readonly externalInfo: SessionInfo | undefined }> => {
      if (sessionInput.includes(" ")) {
        let ref: SessionRef;
        let id: SessionId;
        try {
          ref = SessionRefSchema.parse(sessionInput);
          id = sessionOf(ref);
        } catch {
          throw new CallError({ code: "INVALID", retryable: false, message: "invalid session reference" });
        }
        const started = startedOf(ref);
        if (started !== undefined) return { ref, started, externalInfo: undefined };
        const binding = bindings.find((one) => one.instance.id === id.harness);
        if (binding?.reading !== undefined && supports(binding.instance, "reading", "list")) {
          try {
            for await (const info of binding.reading.list({ natives: [id.native] })) {
              if (info.id.native === id.native) {
                return { ref, started: undefined, externalInfo: info };
              }
            }
          } catch {
            // Unreadable disk history is treated as not found here.
          }
        }
        throw new CallError({ code: "NOT_FOUND", retryable: false, message: "session not found" });
      }
      let resolvedId: NiwaSessionId;
      try {
        resolvedId = sessionIds.require(sessionInput);
      } catch (error) {
        if (error instanceof AmbiguousId) {
          throw new CallError({ code: "INVALID", retryable: false, message: "session identifier is ambiguous" });
        }
        throw new CallError({ code: "NOT_FOUND", retryable: false, message: "session not found" });
      }
      const started = api.db.open ? dbGetSessionById(api.db.client, resolvedId, bootedAt) : undefined;
      if (started === undefined) {
        throw new CallError({ code: "NOT_FOUND", retryable: false, message: "session not found" });
      }
      return { ref: started.ref, started, externalInfo: undefined };
    };

    const evaluateMessageTarget = async (
      ref: SessionRef,
      started: StoredSessionRecord | undefined,
      caller: Caller,
    ): Promise<
      | { readonly canMessage: true; readonly id: SessionId; readonly control: SessionControl }
      | { readonly canMessage: false; readonly faultCode: FaultCode; readonly retryable: boolean; readonly message: string }
    > => {
      if (!isOwnerCaller(caller)) {
        return { canMessage: false, faultCode: "FORBIDDEN", retryable: false, message: "only the owner may send session messages" };
      }
      if (started === undefined) {
        return { canMessage: false, faultCode: "UNAVAILABLE", retryable: false, message: "external session cannot receive messages" };
      }
      if (started.state === "ended" || ending.has(ref)) {
        return { canMessage: false, faultCode: "UNAVAILABLE", retryable: false, message: "session has ended" };
      }
      if (started.run !== undefined) {
        return { canMessage: false, faultCode: "UNAVAILABLE", retryable: false, message: "workflow-owned session cannot receive direct messages" };
      }
      if (started.parentSession !== undefined) {
        return { canMessage: false, faultCode: "UNAVAILABLE", retryable: false, message: "child or subagent session cannot receive direct messages" };
      }
      const id = sessionOf(ref);
      const binding = bindings.find((one) => one.instance.id === id.harness);
      if (binding?.control === undefined || !supports(binding.instance, "control", "send")) {
        return { canMessage: false, faultCode: "UNAVAILABLE", retryable: false, message: "session harness does not support live messages" };
      }
      if (attaching.has(ref) || resuming.has(ref) || launchingContext.has(ref)) {
        return { canMessage: false, faultCode: "BUSY", retryable: true, message: "session launch or attach is in progress" };
      }
      if (!followed.has(ref) || !pool.has(ref)) {
        return { canMessage: false, faultCode: "UNAVAILABLE", retryable: false, message: "session has no live open channel and requires resume" };
      }
      const currentMark = started.grantMark ?? lastLaunchOf(ref)?.mark;
      if (currentMark !== undefined && sessionGrantClosed(currentMark)) {
        return { canMessage: false, faultCode: "UNAVAILABLE", retryable: false, message: "session grant is closed and requires resume" };
      }
      if (started.state === "running" || started.activeTurn !== undefined) {
        return { canMessage: false, faultCode: "BUSY", retryable: true, message: "session is currently running a turn" };
      }
      if (started.state !== "idle") {
        return { canMessage: false, faultCode: "UNAVAILABLE", retryable: false, message: "session is not in an idle state" };
      }
      if (
        !pool.isIdle(ref) ||
        (pendingTracked.get(ref)?.size ?? 0) > 0 ||
        compactsRunning.has(ref) ||
        interruptsRunning.has(ref) ||
        hasActiveSend(ref)
      ) {
        return { canMessage: false, faultCode: "BUSY", retryable: true, message: "session is busy with an active operation" };
      }
      let liveState: SessionState;
      try {
        liveState = await binding.control.state(id);
      } catch {
        return { canMessage: false, faultCode: "UNAVAILABLE", retryable: false, message: "session channel state could not be verified" };
      }
      if (liveState === "running") {
        return { canMessage: false, faultCode: "BUSY", retryable: true, message: "session has an active turn in progress" };
      }
      if (liveState !== "idle") {
        return { canMessage: false, faultCode: "UNAVAILABLE", retryable: false, message: "session has no active idle channel and requires resume" };
      }
      return { canMessage: true, id, control: binding.control };
    };

    const normalizeStoredMessage = (row: SessionMessageRow): SessionMessage => {
      const inFlightKey = `${row.principal}\0${row.idemKey}`;
      if (row.status === "queued" && !messageSendsRunning.has(inFlightKey) && api.db.open) {
        const reason = "delivery status uncertain after host restart; check session history";
        api.db.transaction((tx) => {
          dbUpdateMessageStatus(tx.client, row.id, {
            status: "possibly-sent",
            receipt: null,
            reason,
            at: Date.now(),
          });
        });
        return { id: row.id, source: row.source, status: "possibly-sent", receipt: null, reason };
      }
      return {
        id: row.id,
        source: row.source,
        status: SessionMessageStatusSchema.parse(row.status),
        receipt: row.receipt,
        reason: row.reason,
      };
    };

    api.action(
      action(sessionMessageTarget, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input, ctx) => {
          const { ref, started, externalInfo } = await resolveSessionForMessageTarget(input.session);
          const messageRev = api.db.open ? dbGetMessageRev(api.db.client, ref) : 1;
          const source = messageTargetSourceOf(ref, started);
          const label = labelOfMessageTarget(ref, started, externalInfo);
          const evaluation = await evaluateMessageTarget(ref, started, ctx.caller);
          return {
            source,
            label,
            canMessage: evaluation.canMessage,
            messageRev,
          };
        },
      }),
    );

    api.action(
      action(sessionMessageSend, {
        recovery: "repeat-with-key",
        effect: "write",
        world: "local",
        run: async (input, ctx) => {
          if (!isOwnerCaller(ctx.caller)) {
            throw new CallError({ code: "FORBIDDEN", retryable: false, message: "only the owner may send session messages" });
          }
          const principal = messagePrincipalKeyOf(ctx.caller);
          const scope = input.scope ?? "";
          const payloadHash = createHash("sha256")
            .update(stableJson({ scope: input.scope ?? null, source: input.source, messageRev: input.messageRev, text: input.text }))
            .digest("hex");
          const idemConflict = () =>
            new CallError({
              code: "IDEMPOTENCY",
              retryable: false,
              message: "idempotency key was already used with a different payload",
            });

          const inFlightKey = `${principal}\0${input.key}`;
          const running = messageSendsRunning.get(inFlightKey);
          if (running !== undefined) {
            if (running.payloadHash !== payloadHash) throw idemConflict();
            return await running.promise;
          }
          const existing = api.db.open ? dbGetMessageByKey(api.db.client, principal, input.key) : undefined;
          if (existing !== undefined) {
            if (existing.payloadHash !== payloadHash) throw idemConflict();
            return normalizeStoredMessage(existing);
          }

          const parsedTarget = parseMessageTargetSource(input.source);
          if (parsedTarget === undefined) {
            throw new CallError({ code: "NOT_FOUND", retryable: false, message: "unknown session message target" });
          }
          if (parsedTarget.kind === "external") {
            throw new CallError({ code: "UNAVAILABLE", retryable: false, message: "external session cannot receive messages" });
          }
          const resolvedSession = api.db.open ? dbGetSessionById(api.db.client, parsedTarget.id, bootedAt) : undefined;
          if (resolvedSession === undefined) {
            throw new CallError({ code: "NOT_FOUND", retryable: false, message: "session message target not found" });
          }
          const ref = resolvedSession.ref;

          const runSend = async (): Promise<SessionMessage> =>
            await withSessionLock(ref, async () => {
              const lockedExisting = api.db.open ? dbGetMessageByKey(api.db.client, principal, input.key) : undefined;
              if (lockedExisting !== undefined) {
                if (lockedExisting.payloadHash !== payloadHash) throw idemConflict();
                return normalizeStoredMessage(lockedExisting);
              }
              const started = startedOf(ref);
              if (started === undefined) {
                throw new CallError({ code: "NOT_FOUND", retryable: false, message: "session message target not found" });
              }
              const currentRev = api.db.open ? dbGetMessageRev(api.db.client, ref) : 1;
              const currentInc = incarnationOf(ref, started);
              if (currentInc !== parsedTarget.incarnation) {
                throw new CallError({
                  code: "UNAVAILABLE",
                  retryable: false,
                  currentRev,
                  message: "session incarnation changed; refresh target before sending",
                });
              }
              const evaluation = await evaluateMessageTarget(ref, started, ctx.caller);
              if (!evaluation.canMessage) {
                throw new CallError({
                  code: evaluation.faultCode,
                  retryable: evaluation.retryable,
                  currentRev,
                  message: evaluation.message,
                });
              }
              if (input.messageRev !== currentRev) {
                throw new CallError({
                  code: "REVISION",
                  retryable: true,
                  currentRev,
                  message: "session state changed; refresh target before sending",
                });
              }
              const msgBinding = bindings.find((b) => b.instance.id === evaluation.id.harness);
              const msgModel = started.model ?? routeModelOf(ref);
              const admitted = admission.tryAdmit({
                actor: principal,
                action: sessionMessageSend.name,
                harness: evaluation.id.harness,
                ...(msgModel === undefined ? {} : { model: msgModel }),
                ...(msgBinding?.instance.model === undefined ? {} : { bindingDefaultModel: msgBinding.instance.model }),
                session: ref,
                originKind: "owner",
                signal: ctx.signal,
              });
              if (!admitted.ok) {
                throw failFastError(admitted, currentRev);
              }
              const slot = admitted.slot;
              try {
                slot.beginDispatch?.({ signal: ctx.signal });
              } catch (err) {
                slot.release("message-send-dispatch-aborted");
                throw err;
              }

              const requestId = `smsg-${randomBytes(12).toString("hex")}`;
              const startedAt = Date.now();
              ctx.db.transaction((tx) => {
                dbInsertMessage(tx.client, {
                  id: requestId,
                  scope,
                  principal,
                  idemKey: input.key,
                  payloadHash,
                  source: input.source,
                  sessionRef: ref,
                  messageRev: currentRev,
                  status: "queued",
                  receipt: null,
                  reason: null,
                  at: startedAt,
                });
              });

              activeMessageSends.add(ref);
              const releaseDispatch = pool.acquireTurn(ref);
              try {
                // Live idle dispatch ONLY: never calls ensureAttached (no cold resume) and never passes `into: "turn"` (no steer).
                const outcome = await withDispatchingTurnOp(ref, slot.lease, () =>
                  outcomeOf(
                    launchEnvironment.input(
                      ctx,
                      ref,
                      requestId,
                      true,
                      (prefix) =>
                        evaluation.control.send(
                          evaluation.id,
                          prefix === undefined ? input.text : `${prefix}\n\n${input.text}`,
                        ),
                      true,
                    ),
                  ),
                );
                const settledAt = Date.now();
                if (outcome.status === "accepted") {
                  const effectiveTurn =
                    outcome.receipt.turn === undefined ? undefined : numbered(ref, outcome.receipt.turn);
                  const numberedReceipt =
                    effectiveTurn === undefined ? outcome.receipt : { ...outcome.receipt, turn: effectiveTurn };
                  slot.reached(ref, numberedReceipt);
                  if (numberedReceipt.status !== "handled" && numberedReceipt.status !== "delivered") {
                    bindTurnOp(ref, numberedReceipt.turn, slot.lease);
                  }
                  const receiptStr =
                    effectiveTurn !== undefined ? `turn:${String(effectiveTurn)}` : outcome.receipt.status;
                  ctx.db.transaction((tx) => {
                    dbUpdateMessageStatus(tx.client, requestId, {
                      status: "accepted",
                      receipt: receiptStr,
                      reason: null,
                      at: settledAt,
                    });
                    dbBumpMessageRev(tx.client, ref, settledAt);
                    tx.emit(SessionMessageChanged, { requestId, status: "accepted" });
                  });
                  return {
                    id: requestId,
                    source: input.source,
                    status: "accepted",
                    receipt: receiptStr,
                    reason: null,
                  };
                }
                slot.release();
                if (outcome.status === "unsent") {
                  const reason = clampShort(outcome.reason, "message was not sent");
                  ctx.db.transaction((tx) => {
                    dbUpdateMessageStatus(tx.client, requestId, {
                      status: "not-sent",
                      receipt: null,
                      reason,
                      at: settledAt,
                    });
                    tx.emit(SessionMessageChanged, { requestId, status: "not-sent" });
                  });
                  return {
                    id: requestId,
                    source: input.source,
                    status: "not-sent",
                    receipt: null,
                    reason,
                  };
                }
                const reason = clampShort(outcome.reason, "delivery outcome uncertain; check session history");
                ctx.db.transaction((tx) => {
                  dbUpdateMessageStatus(tx.client, requestId, {
                    status: "possibly-sent",
                    receipt: null,
                    reason,
                    at: settledAt,
                  });
                  dbBumpMessageRev(tx.client, ref, settledAt);
                  tx.emit(SessionMessageChanged, { requestId, status: "possibly-sent" });
                });
                return {
                  id: requestId,
                  source: input.source,
                  status: "possibly-sent",
                  receipt: null,
                  reason,
                };
              } finally {
                releaseDispatch();
                activeMessageSends.delete(ref);
              }
            });

          const promise = runSend();
          messageSendsRunning.set(inFlightKey, { payloadHash, promise });
          try {
            return await promise;
          } finally {
            messageSendsRunning.delete(inFlightKey);
          }
        },
      }),
    );

    api.action(
      action(sessionMessageStatus, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input, ctx) => {
          if (!isOwnerCaller(ctx.caller)) {
            throw new CallError({ code: "FORBIDDEN", retryable: false, message: "only the owner may inspect session message status" });
          }
          const principal = messagePrincipalKeyOf(ctx.caller);
          const row = api.db.open ? dbGetMessageById(api.db.client, input.id) : undefined;
          if (row === undefined || row.principal !== principal || (input.scope !== undefined && row.scope !== input.scope)) {
            throw new CallError({ code: "NOT_FOUND", retryable: false, message: "session message not found" });
          }
          return normalizeStoredMessage(row);
        },
      }),
    );

    const runTurn = async (
      input: z.output<typeof sessionTurn.input>,
      ctx: ActionContext,
    ): Promise<z.output<typeof sessionTurn.output>> => {
      const message = input.prompt.sections.map((section) => section.text).join("\n");
      const attachments = mergeAttachments(input.prompt.attachments, input.attachments);
      const { receipt, handle } = await sendTracked(
        {
          session: input.session,
          message,
          ...(input.goal === undefined ? {} : { goal: input.goal }),
          ...(attachments === undefined ? {} : { attachments }),
          ...(input.into === undefined ? {} : { into: input.into }),
          ...(input.schema === undefined ? {} : { schema: input.schema }),
          ...(input.operation === undefined ? {} : { operation: input.operation }),
          ...(input.effects === undefined ? {} : { effects: input.effects }),
        },
        ctx,
      );
      if (input.wait === false) {
        return { receipt, handle };
      }
      const result = await waitForTurn({ ...handle, timeoutMs: input.timeoutMs }, ctx);
      return { receipt, handle, result };
    };

    api.action(action(sessionTurn, {
      recovery: "repeat-with-key",
      effect: "write",
      world: "local",
      run: runTurn,
    }));

    api.action(action(sessionTurnSend, {
      recovery: "repeat-with-key",
      effect: "write",
      world: "local",
      run: async (input, ctx) => {
        const { receipt, handle } = await runTurn(
          {
            session: input.session,
            prompt: promptFrom(input.message),
            ...(input.goal === undefined ? {} : { goal: input.goal }),
            ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
            ...(input.into === undefined ? {} : { into: input.into }),
            ...(input.schema === undefined ? {} : { schema: input.schema }),
            ...(input.operation === undefined ? {} : { operation: input.operation }),
            ...(input.effects === undefined ? {} : { effects: input.effects }),
            wait: false,
          },
          ctx,
        );
        return { receipt, handle };
      },
    }));

    api.action(action(sessionSleep, {
      recovery: "repeat",
      effect: "write",
      world: "local",
      run: async (input, ctx) => {
        const { ref } = controlOf(input.session, "resume", ctx.caller);
        if (!startedOf(ref) || ended(ref)) throw new ValidationError("sleep requires an open managed session");
        if (goalHolds(ref)) {
          throw new SessionRefusal("goal-active", "a session holding an active goal cannot sleep; pause or clear the goal first");
        }
        return { evicted: await pool.evict(ref, "session.sleep", { ignorePendingWork: true }) };
      },
    }));

    api.action(action(sessionReopen, {
      recovery: "do-not-repeat",
      effect: "write",
      world: "local",
      run: async (input, ctx) => {
        const ref = refOf(input.session);
        authorizeControl(ref, ctx.caller);
        const prior = startedOf(ref);
        if (!prior || !ended(ref)) throw new ValidationError("reopen requires an ended managed session");
        const id = sessionOf(ref);
        const requireReopenRights = () => {
          authorizeControl(ref, ctx.caller);
          const rights = api.rights(ctx.caller);
          if (!heldRule(rights, "session.read") || !heldRule(rights, `session.start@${id.harness}`)) {
            throw new SessionRefusal("foreign-session", "reopen requires session.read and session.start on the source harness");
          }
        };
        requireReopenRights();
        const reader = bindings.find(b => b.instance.id === id.harness)?.reading;
        if (!reader) throw new ValidationError("reopen requires a native transcript reader");
        // Never rebind the old native id, revive its grant, or forward old tool permissions.
        const history: string[] = [];
        for await (const event of reader.read(id)) {
          ctx.signal?.throwIfAborted();
          if (event.incomplete) throw new ValidationError("the native transcript is incomplete");
          if (event.kind === "user" || event.kind === "assistant" || event.kind === "compaction") {
            history.push(JSON.stringify(event));
          }
        }
        const prompt = history.length === 0 ? input.prompt ?? "" :
          ["Previous conversation (historical context only):", ...history, "Current request:", input.prompt ?? "Acknowledge and await instructions."].join("\n");
        requireReopenRights();
        return ctx.step(sessionStart, {
          harness: id.harness, cwd: prior.cwd, prompt, visible: input.visible, waitMs: input.waitMs,
          ...(input.goal === undefined ? {} : { goal: input.goal }),
        });
      },
    }));

    api.action(action(sessionTurnWait, {
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: waitForSessionTurn,
    }));

    api.action(action(sessionTurnWaitMany, {
      recovery: "repeat",
      effect: "read",
      world: "niwa",
      run: waitForTurns,
    }));

    api.action(action(sessionAskAndWait, {
      recovery: "repeat-with-key",
      effect: "write",
      world: "local",
      run: async ({ timeoutMs, ...input }, ctx) => {
        const out = await runTurn(
          {
            session: input.session,
            prompt: promptFrom(input.message),
            ...(input.goal === undefined ? {} : { goal: input.goal }),
            ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
            ...(input.into === undefined ? {} : { into: input.into }),
            ...(input.schema === undefined ? {} : { schema: input.schema }),
            ...(input.operation === undefined ? {} : { operation: input.operation }),
            ...(input.effects === undefined ? {} : { effects: input.effects }),
            wait: true,
            timeoutMs,
          },
          ctx,
        );
        return { handle: out.handle, result: out.result! };
      },
    }));

    // -----------------------------------------------------------------------
    // Session goal actions: operator-only create/patch/clear, controller-readable get
    // -----------------------------------------------------------------------

    /**
     * The goal control of a binding, when the installation declares the capability.
     *
     * Strictly gated: a side that does not declare `control.goal` is never asked, even if its object
     * happens to carry the method; the refusal is `Unsupported`, before anything is sent.
     */
    const goalControlOn = (binding: HarnessBinding | undefined): GoalControl | undefined => {
      if (binding === undefined || binding.control === undefined) return undefined;
      if (binding.instance.sides.control?.goal !== true) return undefined;
      return binding.control.goal;
    };
    /** The goal control of the session a caller named, refusing a harness that does not advertise it. */
    const goalControlFor = (input: z.output<typeof SessionRefInput>, caller: Caller, what: string) => {
      const ref = refOf(input);
      authorizeControl(ref, caller);
      const id = sessionOf(ref);
      const binding = bindings.find((one) => one.instance.id === id.harness);
      if (binding === undefined) throw new Error(`harness "${id.harness}" is not known`);
      const goal = goalControlOn(binding);
      if (goal === undefined) {
        const instance = binding.instance;
        throw new Unsupported(
          instance.id,
          "control",
          "goal",
          instance.sides.control === undefined
            ? "the control side does not exist"
            : "this harness does not advertise the goal capability",
        );
      }
      return { ref, id, goal, what };
    };
    /** Refuse a goal request on a harness that does not advertise the capability, before anything is sent. */
    const requireGoalOption = (instance: Harness, requested: unknown): void => {
      if (requested === undefined) return;
      if (instance.sides.control?.goal === true) return;
      throw new Unsupported(
        instance.id,
        "control",
        "goal",
        instance.sides.control === undefined
          ? "the control side does not exist"
          : "this harness does not advertise the goal capability",
      );
    };

    /**
     * Ask the harness for the session's goal and reconcile the persisted projection with it.
     *
     * Called when a cold process attaches (resume, attach, or the first start with a goal): a goal
     * the harness reports as paused after a restart is written down with that reason, so a caller
     * sees it needs an explicit resume. A harness that is not reachable, or does not advertise the
     * capability, leaves the projection as it was; a reconciliation never breaks an attach.
     */
    const reconcileGoalFromHarness = async (ref: SessionRef, db: ActionDb | undefined = undefined): Promise<Goal | null> => {
      const id = sessionOf(ref);
      const binding = bindings.find((one) => one.instance.id === id.harness);
      const goalControl = goalControlOn(binding);
      if (goalControl === undefined) return goalProjectionOf(ref)?.goal ?? null;
      try {
        const { goal } = await goalControl.get(id);
        const persisted = goalProjectionOf(ref);
        if (goal === null) {
          if (persisted === undefined || persisted.goal === null) return null;
          const snapshot = clearSnapshotOf(ref);
          return snapshot === undefined ? persisted.goal : await recordGoalSnapshot(ref, snapshot, db);
        }
        return await recordGoalSnapshot(ref, { goal }, db);
      } catch {
        return goalProjectionOf(ref)?.goal ?? null;
      }
    };

    /**
     * The goal of a session that was just started: the kickoff goal rode the first prompt, so the
     * harness's own snapshot is reconciled once the session has a name. A failure here never undoes
     * the start.
     */
    const applyStartGoal = async (ref: SessionRef, goal: GoalRequest | undefined, db: ActionDb | undefined = undefined): Promise<void> => {
      if (goal === undefined) return;
      await reconcileGoalFromHarness(ref, db);
    };

    api.action(
      action(sessionGoalGet, {
        recovery: "repeat",
        effect: "read",
        world: "local",
        run: async (input, ctx) => {
          requireGoalOperator(ctx.caller, "session.goal.get", "read a session goal");
          const ref = refOf(input.session);
          authorizeControl(ref, ctx.caller);
          const id = sessionOf(ref);
          const binding = bindings.find((one) => one.instance.id === id.harness);
          if (binding === undefined) throw new Error(`harness "${id.harness}" is not known`);
          const goalControl = goalControlOn(binding);
          const persisted = goalProjectionOf(ref);
          if (goalControl === undefined) {
            // A harness without the capability has no goal for the session; the projection (if an
            // operator ever recorded one) is still answered, and a bare session reads as null.
            if (persisted !== undefined) return { goal: persisted.goal };
            throw new Unsupported(
              binding.instance.id,
              "control",
              "goal",
              binding.instance.sides.control === undefined
                ? "the control side does not exist"
                : "this harness does not advertise the goal capability",
            );
          }
          let live: Goal | null | undefined;
          try {
            live = (await goalControl.get(id)).goal ?? null;
          } catch (error) {
            // An unreachable harness keeps what was persisted: the projection is what survives a restart.
            if (persisted !== undefined) return { goal: persisted.goal };
            throw error;
          }
          // A null live goal with nothing persisted is not a clear: a read writes nothing.
          if (live === null) {
            const snapshot = clearSnapshotOf(ref);
            if (snapshot === undefined) return { goal: null };
            return { goal: await recordGoalSnapshot(ref, snapshot, ctx.db) };
          }
          const goal = await recordGoalSnapshot(ref, { goal: live }, ctx.db);
          return { goal };
        },
      }),
    );

    api.action(
      action(sessionGoalCreate, {
        recovery: "do-not-repeat",
        effect: "write",
        world: "local",
        run: async (input, ctx) => {
          requireGoalOperator(ctx.caller, "session.goal.create", "create a session goal");
          const ref = refOf(input.session);
          const id = sessionOf(ref);
          const binding = bindings.find((one) => one.instance.id === id.harness);
          if (binding === undefined) throw new Error(`harness "${id.harness}" is not known`);
          const goalControl = goalControlFor(input.session, ctx.caller, "create a goal").goal;
          const { session: _session, ...options } = input;
          const { goal } = await withSessionLock(ref, () => goalControl.create(id, options));
          await recordGoalSnapshot(ref, { goal }, ctx.db);
          return { goal };
        },
      }),
    );

    api.action(
      action(sessionGoalPatch, {
        recovery: "repeat-with-key",
        effect: "write",
        world: "local",
        run: async (input, ctx) => {
          requireGoalOperator(ctx.caller, "session.goal.patch", "change a session goal");
          const ref = refOf(input.session);
          const id = sessionOf(ref);
          const goalControl = goalControlFor(input.session, ctx.caller, "change a goal").goal;
          const { session: _session, ...options } = input;
          const { goal } = await withSessionLock(ref, () => goalControl.patch(id, options));
          await recordGoalSnapshot(ref, { goal }, ctx.db);
          return { goal };
        },
      }),
    );

    api.action(
      action(sessionGoalClear, {
        recovery: "repeat-with-key",
        effect: "write",
        world: "local",
        run: async (input, ctx) => {
          requireGoalOperator(ctx.caller, "session.goal.clear", "clear a session goal");
          const ref = refOf(input.session);
          const id = sessionOf(ref);
          const goalControl = goalControlFor(input.session, ctx.caller, "clear a goal").goal;
          const { cleared, before } = await withSessionLock(ref, async () => {
            // Read the goal first: the clear is stamped with the cleared goal's own server epoch.
            const live = await goalControl.get(id).then((reply) => reply.goal, () => null);
            const result = await goalControl.clear(id);
            return { cleared: result.cleared, before: live };
          });
          const snapshot = clearSnapshotOf(ref, before);
          if (snapshot !== undefined) await recordGoalSnapshot(ref, snapshot, ctx.db);
          return { cleared };
        },
      }),
    );

    api.action(
      action(sessionInterrupt, {
        // The turn is interrupted once: an interrupt that was cut off may have happened,
        // so it is not made again.
        recovery: "do-not-repeat",
        effect: "write",
        world: "local",
        run: async (input, ctx) => {
          // Refused before anything is attempted: niwa does not emulate an interrupt.
          const ref = refOf(input.session);
          checkActiveControl(ref, ctx.caller);
          const running = interruptsRunning.get(ref);
          if (running !== undefined) return running;
          const interrupt = async () => {
            const retries = interruptibleRetryTurns(ref);
            let needsControl = true;
            if (pendingRetries(ref).length > 0) {
              const { control, id } = controlOf(ref, "send", ctx.caller);
              needsControl = (await control.state(id)) === "running";
            }
            if (needsControl) {
              const { control, id } = controlOf(ref, "interrupt", ctx.caller);
              await control.interrupt(id);
              interrupting.set(ref, goingOf(ref));
              pendingAsks.failSession(ref, `session "${ref}" was interrupted before submitting an answer`);
            }
            if (retries.length > 0) {
              await ctx.emitAll(retries.map((logicalTurn) => ({
                type: SessionRetryCancelled, data: { session: ref, logicalTurn },
              })));
            }
            // Cancel any pending/queued/retrying host operations targeting this session (never consumes capacity).
            if (api.db.open) {
              const pendingOps = api.db.client
                .select({ op: sessionOperationTable.op })
                .from(sessionOperationTable)
                .where(
                  and(
                    eq(sessionOperationTable.session, ref),
                    inArray(sessionOperationTable.state, ["prepared", "queued", "reserved", "retry_due"]),
                  ),
                )
                .all();
              for (const row of pendingOps) {
                ledger.cancel(row.op, actorKeyOf(ctx.caller), "session interrupted");
              }
            }
            return { interrupted: true };
          };
          const outcome = interrupt();
          interruptsRunning.set(ref, outcome);
          try {
            return await outcome;
          } finally {
            interruptsRunning.delete(ref);
          }
        },
      }),
    );

    const runCompactImpl = async (
      input: z.output<typeof sessionCompact.input>,
      ctx: ActionContext,
      borrowedSlot?: Slot,
    ): Promise<z.output<typeof sessionCompact.output>> => {
      const { ref, id, control } = controlOf(input.session, "compact", ctx.caller);
      checkActiveControl(ref, ctx.caller);
      if (ended(ref)) {
        throw new SessionRefusal("ended-session", "the session has ended");
      }
      if (control.compact === undefined) {
        throw new Unsupported(id.harness, "control", "compact", "the control side does not implement compact");
      }
      const running = compactsRunning.get(ref);
      if (running !== undefined) return await running;
      const runCompact = async (): Promise<z.output<typeof sessionCompact.output>> => {
        const releaseCompact = pool.acquireTurn(ref);
        let slot: Slot | undefined;
        let succeeded = false;
        try {
          checkActiveControl(ref, ctx.caller);
          if (ended(ref)) {
            throw new SessionRefusal("ended-session", "the session has ended");
          }
          await ensureAttached(ref, ctx.caller, ctx);
          if (ended(ref)) {
            throw new SessionRefusal("ended-session", "the session has ended");
          }
          if ((await control.state(id)) === "running") {
            throw new SessionRefusal("session-busy", "cannot compact a session while a turn is running");
          }
          const bindingDefault = bindings.find((b) => b.instance.id === id.harness)?.instance.model;
          slot =
            borrowedSlot ??
            (await admission.admit({
              actor: actorKeyOf(ctx.caller),
              action: sessionCompact.name,
              harness: id.harness,
              ...(routeModelOf(ref) === undefined ? {} : { model: routeModelOf(ref) }),
              ...(bindingDefault === undefined ? {} : { bindingDefaultModel: bindingDefault }),
              session: ref,
              originKind: originKindOf(ctx.caller),
              ...(callerRunOf(ctx.caller) === undefined ? {} : { run: callerRunOf(ctx.caller) }),
              inputPayload: { session: ref },
              grantRef: actorKeyOf(ctx.caller),
              policy: { driverMode: "caller", autoRetry: false },
              signal: ctx.signal,
            }));
          slot.beginDispatch?.({ signal: ctx.signal });
          const beforeSeq = Number(api.journal?.()?.tail({}, 1)[0]?.seq ?? 0);
          const result = await control.compact!(
            id,
            input.customInstructions === undefined
              ? undefined
              : { customInstructions: input.customInstructions },
          );
          const summary =
            result.summary !== undefined && result.summary.trim().length > 0
              ? result.summary
              : undefined;
          await Promise.resolve();
          const afterExisting =
            api.journal?.()?.find({ type: SessionCompacted.name, field: "session", equals: ref }) ?? [];
          const alreadyRecorded = afterExisting.some(
            (row) =>
              Number(row.seq) > beforeSeq ||
              (summary !== undefined &&
                SessionCompacted.schema.safeParse(row.data).data?.summary === summary),
          );
          if (!alreadyRecorded) {
            if (summary === undefined) {
              recentManualEmptyCompact.set(ref, Date.now());
            }
            await ctx.emit(SessionCompacted, {
              session: ref,
              ...(summary === undefined ? {} : { summary }),
              trigger: "manual",
              ...(result.tokensBefore === undefined ? {} : { tokensBefore: result.tokensBefore }),
              ...(result.tokensAfter === undefined ? {} : { tokensAfter: result.tokensAfter }),
            });
          }
          pool.touch(ref);
          succeeded = true;
          if (slot.lease !== undefined) {
            ledger.recordSuccess({ op: slot.lease.op, attempt: slot.lease.attempt, session: ref });
          }
          return {
            compacted: true,
            ...(summary === undefined ? {} : { summary }),
            ...(result.tokensBefore === undefined ? {} : { tokensBefore: result.tokensBefore }),
            ...(result.tokensAfter === undefined ? {} : { tokensAfter: result.tokensAfter }),
          };
        } catch (error) {
          if (slot?.lease !== undefined) {
            const normalizedFail = normalizeDispatchError(error, retryNow());
            if (normalizedFail !== undefined) {
              ledger.recordFailure({
                op: slot.lease.op,
                attempt: slot.lease.attempt,
                failure: normalizedFail,
                delivery: normalizedFail.delivery ?? (effectPossibleAfter(error) ? "unknown" : "not-sent"),
                errorMessage: error instanceof Error ? error.message : String(error),
              });
            } else {
              slot.release("compact-failed");
            }
          }
          throw error;
        } finally {
          if (!succeeded) slot?.release("compact-aborted");
          releaseCompact();
        }
      };
      const outcome = runCompact();
      compactsRunning.set(ref, outcome);
      try {
        return await outcome;
      } finally {
        compactsRunning.delete(ref);
      }
    };

    api.action(
      action(sessionCompact, {
        // Compaction mutates session history once: if cut off it may already have run.
        recovery: "do-not-repeat",
        effect: "write",
        world: "local",
        run: (input, ctx) => runCompactImpl(input, ctx),
      }),
    );

    api.action(
      action(sessionFork, {
        // Forking creates a new independent child session: never retry blindly if cut off.
        recovery: "do-not-repeat",
        effect: "write",
        world: "local",
        run: async (input, ctx): Promise<z.output<typeof sessionFork.output>> => {
          const { ref: parentRef, id: parentId, control } = controlOf(input.session, "fork", ctx.caller);
          checkActiveControl(parentRef, ctx.caller);
          if (ended(parentRef)) {
            throw new SessionRefusal("ended-session", "the session has ended");
          }
          if (control.fork === undefined) {
            throw new Unsupported(parentId.harness, "control", "fork", "the control side does not implement fork");
          }
          const releaseParent = pool.acquireTurn(parentRef);
          try {
            await ensureAttached(parentRef, ctx.caller, ctx);
            return await withSessionLock(parentRef, async () => {
              checkActiveControl(parentRef, ctx.caller);
              if (ended(parentRef)) {
                throw new SessionRefusal("ended-session", "the session has ended");
              }
              if ((await control.state(parentId)) === "running") {
                throw new SessionRefusal("session-busy", "cannot fork a session while a turn is running");
              }
              const parentOwned = startedOf(parentRef);
              if (parentOwned === undefined) {
                throw new SessionRefusal("unknown-session", `parent session "${parentRef}" has no persisted start record`);
              }
              const restored = lastLaunchOf(parentRef);
              const ownerRun = ownerRunOf(parentRef);
              if (ownerRun !== undefined && runGrantClosed(ownerRun)) {
                throw new SessionRefusal("ended-session", "the owning run's grant is closed");
              }
              // Never substitute the owning run for an invoking session/client caller:
              // the child's authority is capped by both the parent and the caller.
              const issuer =
                ctx.caller.kind === "handler" ? (restored?.parent ?? ctx.caller) : ctx.caller;
              const { requested, visible, rules } = narrowRequestedForIssuer(
                issuer,
                parentId.harness,
                restored,
                undefined,
                parentOwned,
                ownerRun,
                false,
              );
              const fenced = mcpTurnProtected(parentOwned.id);
              if (fenced) requireMcpTurnTransport(parentId.harness, visible.actions);

              const startedIn = restored?.cwd ?? parentOwned.cwd;
              const inheritedBox = parentOwned.parentSession !== undefined ? parentOwned.boxAccess : undefined;
              const boxRequest =
                parentOwned.box === false || parentOwned.box === "harness"
                  ? parentOwned.box
                  : parentOwned.box ?? inheritedBox;
              const boxChoice = resolveBoxChoice(parentId.harness, boxRequest, inheritedBox);
              requirePlainChild(boxRequest, issuer);
              requireHarnessBox(boxChoice, issuer);

              let launch = await launchFor(
                rules,
                startedIn,
                parentId.harness,
                boxRequest,
                issuer,
                inheritedBox,
                parentOwned.mode,
                visible.actions,
              );
              const tools = toolsOfSession(parentOwned.tools, launch.tools);
              const childMark = randomUUID();
              const childMode = parentOwned.mode;
              const effectiveContext: ContextMode = parentOwned.context ?? DEFAULT_CONTEXT_MODE;
              const parentModel = modelOf(parentRef);
              const blockOptions =
                parentOwned.options !== undefined && Object.keys(parentOwned.options).length > 0
                  ? parentOwned.options
                  : undefined;
              const originKind = parentOwned.originKind ?? originKindOf(ctx.caller);
              const background = parentOwned.background ?? false;
              const recordedBox =
                parentOwned.box === undefined ? undefined : parentOwned.box;
              const boxAccess =
                launch.boxed === undefined
                  ? parentOwned.boxAccess
                  : { only: launch.boxed.plan.request.items.map(({ item }) => item) };
              const requestedModel = parentModel;

              const contextPlan = await launchEnvironment
                .prepare(ctx, {
                  mark: childMark,
                  harness: parentId.harness,
                  stage: "start",
                  control,
                  cwd: startedIn,
                  temp: launch.boxed?.temp,
                  request: launch.boxed?.box,
                  model: parentModel,
                  mode: childMode,
                  tools,
                  disabled: visible.disabledTools,
                })
                .catch((error: unknown) => {
                  if (launch.boxed !== undefined) rmSync(launch.boxed.temp, { recursive: true, force: true });
                  throw error;
                });
              launch = withPreparedBox(launch, contextPlan) ?? launch;

              // Reserve a warm slot for the new child process; `releaseParent` keeps parent protected.
              await pool.makeRoom(parentId.harness);

              // Revalidate caller and grant authority after async launch/environment/pool prep.
              let childToken: Token;
              let childServers: readonly McpServerSpec[] | undefined;
              try {
                checkActiveControl(parentRef, ctx.caller);
                if (ended(parentRef)) {
                  throw new SessionRefusal("ended-session", "the session has ended");
                }
                if (ownerRun !== undefined && runGrantClosed(ownerRun)) {
                  throw new SessionRefusal("ended-session", "the owning run's grant is closed");
                }
                const current = grantOfSession(issuer, requested, visible);
                requirePlainChild(boxRequest, issuer);
                requireHarnessBox(boxChoice, issuer);
                if (
                  stableJson(specsOf(current)) !== stableJson(specsOf(rules)) ||
                  launch.boxed?.plan.rules.some((needed) => heldRule(api.rights(issuer), needed) === undefined)
                ) {
                  throw new SessionRefusal("grant-changed", "the caller grant changed while the session was forking");
                }
                const tokenParent =
                  ownerRun === undefined && issuer.kind === "client" && issuer.principal?.kind === "run"
                    ? (restored?.parent ?? persistentGrantParentOf(issuer))
                    : issuer;
                childToken = tokenFor(childMark, current, tokenParent, fenced);
                childServers = serversOf(
                  visible.actions,
                  childMark,
                  childToken,
                  fenced ? mcpTransportFor(childMark, tokenParent) : undefined,
                );
              } catch (error) {
                if (launch.boxed !== undefined) rmSync(launch.boxed.temp, { recursive: true, force: true });
                throw error;
              }

              let persistedChild: { ref: SessionRef; id: NiwaSessionId; sessionId: SessionId } | undefined;
              const persistChild = (childSessionId: SessionId, at?: string) => {
                if (childSessionId.native === parentId.native) {
                  throw new Unavailable(
                    parentId.harness,
                    "control",
                    "fork",
                    "fork did not produce a distinct native session id",
                  );
                }
                const childRef = sessionRef(childSessionId);
                const issued = sessionIds.issue(ctx.operationId);
                const effectiveChildMode = childMode;
                ctx.db.transaction((tx) => {
                  const startedRec = markSynced(
                    tx.emit(SessionStarted, {
                      session: childRef,
                      id: issued,
                      ...(requestedModel === undefined ? {} : { requestedModel }),
                      ...(ownerRun === undefined ? {} : { run: ownerRun }),
                      parentSession: parentRef,
                      ...(boxAccess === undefined ? {} : { boxAccess }),
                      disabledTools: [...visible.disabledTools],
                      ...(tools === undefined ? {} : { tools }),
                      context: effectiveContext,
                      originKind,
                      background,
                      ...(startedIn === undefined ? {} : { cwd: startedIn }),
                      ...(parentOwned.effort === undefined ? {} : { effort: parentOwned.effort }),
                      ...(effectiveChildMode === undefined ? {} : { mode: effectiveChildMode }),
                      ...(blockOptions === undefined ? {} : { options: blockOptions }),
                      ...(recordedBox === undefined ? {} : { box: recordedBox }),
                      ...(parentOwned.stuckAfter === undefined ? {} : { stuckAfter: parentOwned.stuckAfter }),
                    }),
                  );
                  tx.emit(SessionForked, {
                    parent: parentRef,
                    session: childRef,
                    id: issued,
                    ...(at === undefined ? {} : { at }),
                  });
                  dbInsertSession(tx.client, {
                    ref: childRef,
                    id: issued,
                    seed: ctx.operationId,
                    ...(ownerRun === undefined ? {} : { run: ownerRun }),
                    parentSession: parentRef,
                    ...(startedIn === undefined ? {} : { cwd: startedIn }),
                    ...(parentOwned.effort === undefined ? {} : { effort: parentOwned.effort }),
                    ...(effectiveChildMode === undefined ? {} : { mode: effectiveChildMode }),
                    context: effectiveContext,
                    ...(blockOptions === undefined ? {} : { options: blockOptions }),
                    ...(tools === undefined ? {} : { tools }),
                    ...(recordedBox === undefined ? {} : { box: recordedBox }),
                    ...(boxAccess === undefined ? {} : { boxAccess }),
                    disabledTools: [...visible.disabledTools],
                    ...(parentOwned.stuckAfter === undefined ? {} : { stuckAfter: parentOwned.stuckAfter }),
                    originKind,
                    background,
                    grantMark: childMark,
                    startedAt: startedRec.at,
                  });
                  if (fenced) tx.emit(SessionMcpTurnProtected, { sessionId: issued });
                  const markedRec = markSynced(tx.emit(SessionMarked, { session: childRef, mark: childMark }));
                  dbRecordMark(tx.client, childRef, childMark, markedRec.at);
                });
                persistedChild = { ref: childRef, id: issued, sessionId: childSessionId };
              };

              let result: Awaited<ReturnType<NonNullable<SessionControl["fork"]>>>;
              try {
                result = await recording(childMark, parentId.harness, launch, ctx, () =>
                  control.fork!(parentId, {
                    ...(contextPlan?.systemAppend === undefined ? {} : { systemAppend: contextPlan.systemAppend }),
                    ...(parentModel === undefined ? {} : { model: parentModel }),
                    ...(parentOwned.effort === undefined ? {} : { effort: parentOwned.effort }),
                    ...(childMode === undefined ? {} : { mode: childMode }),
                    context: effectiveContext,
                    ...(startedIn === undefined ? {} : { cwd: startedIn }),
                    ...(blockOptions === undefined ? {} : { blocks: blockOptions }),
                    visible,
                    servers: childServers,
                    env: { [TOKEN_ENV]: childToken, ...launchEnv(launch) },
                    reverse: reverse.handlerFor(
                      rules,
                      ownerRun === undefined ? starterOf(issuer) : owner,
                      ownToolPrefix(visible.actions),
                    ),
                    ...launchOptions(launch, childMark),
                    ...(tools === undefined ? {} : { tools }),
                    ...(input.at === undefined ? {} : { at: input.at }),
                    named: (namedChild) => {
                      persistChild(namedChild, input.at);
                    },
                  }),
                );
              } catch (error) {
                if (persistedChild !== undefined) {
                  await control.close?.(persistedChild.sessionId).catch(() => undefined);
                  const reason = `fork failed: ${error instanceof Error ? error.message : String(error)}`;
                  ctx.db.transaction((tx) => {
                    const rec = markSynced(tx.emit(SessionEnded, { session: persistedChild!.ref, reason }));
                    dbRecordEnded(tx.client, persistedChild!.ref, reason, rec.at);
                  });
                } else if (launch.boxed !== undefined) {
                  rmSync(launch.boxed.temp, { recursive: true, force: true });
                }
                throw error;
              }

              if (persistedChild === undefined) {
                persistChild(result.session, result.at ?? input.at);
              }
              const child = persistedChild!;
              await launchEnvironment.ready(ctx, child.ref, contextPlan);
              if (parentModel !== undefined) {
                await ctx.emit(SessionModel, { session: child.ref, model: parentModel });
              }
              if (!ended(child.ref)) {
                pool.register({
                  ref: child.ref,
                  id: child.sessionId,
                  harness: parentId.harness,
                  processModel: processModelOf(parentId.harness),
                  ...(startedIn === undefined ? {} : { cwd: startedIn }),
                  control,
                });
                follow(control, child.ref, child.sessionId);
              }
              pool.touch(parentRef);
              return {
                session: child.id,
                ref: child.ref,
                parent: parentOwned.id,
                parentRef,
                harness: parentId.harness,
                ...(result.mode ?? childMode ? { mode: result.mode ?? childMode } : {}),
                context: effectiveContext,
                ...(startedIn === undefined ? {} : { cwd: startedIn }),
                ...((result.at ?? input.at) === undefined ? {} : { at: result.at ?? input.at }),
              };
            });
          } finally {
            releaseParent();
          }
        },
      }),
    );

    api.action(
      action(sessionEnd, {
        // Ending a session that ended already leaves it as it is: it may be made again.
        recovery: "repeat",
        effect: "write",
        world: "local",
        run: async (input, ctx) => {
          const ref = refOf(input.session);
          if (input.mark !== undefined && input.mark !== lastLaunchOf(ref)?.mark) return { ended: false };
          if (input.mark === undefined) authorizeControl(ref, ctx.caller);
          else if (ctx.caller.kind === "client" && ctx.caller.principal?.kind !== "owner") authorizeControl(ref, ctx.caller);
          const pending = closing.get(ref);
          if (pending !== undefined) {
            await pending;
            return { ended: false };
          }
          if (ended(ref)) return { ended: false };
          let endedHere = false;
          const close = async () => {
            await withSessionLock(ref, async () => {
              if ((input.mark !== undefined && input.mark !== lastLaunchOf(ref)?.mark) || ended(ref)) return;
              const id = sessionOf(ref);
              const control = bindings.find((binding) => binding.instance.id === id.harness)?.control;
              ending.add(ref);
              try {
                if (control !== undefined && instanceOf(bindings, id.harness).sides.control?.interrupt === true &&
                    await control.state(id).catch(() => "unknown") === "running") {
                  interrupting.set(ref, goingOf(ref));
                  await control.interrupt(id).catch(() => interrupting.delete(ref));
                }
                releasePendingStartLease(ref);
                pool.releaseSession(ref);
                await control?.close?.(id);
                pendingAsks.failSession(ref, `session "${ref}" ended before submitting an answer`);
                ctx.db.transaction((tx) => {
                  const rec = markSynced(tx.emit(SessionEnded, { session: ref, reason: input.reason }));
                  dbRecordEnded(tx.client, ref, input.reason, rec.at);
                });
                if (api.db.open) {
                  const unresolved = api.db.client
                    .select({ op: sessionOperationTable.op })
                    .from(sessionOperationTable)
                    .where(
                      and(
                        eq(sessionOperationTable.session, ref),
                        inArray(sessionOperationTable.state, [...UNRESOLVED_STATES]),
                      ),
                    )
                    .all();
                  for (const row of unresolved) {
                    ledger.confirmCancelled(row.op, `session ended: ${input.reason}`);
                  }
                }
                bumpTurnVersion(ref);
                endedHere = true;
              } finally {
                if (!ended(ref)) ending.delete(ref);
              }
            });
          };
          const done = close().finally(() => {
            closing.delete(ref);
          });
          closing.set(ref, done);
          await done;
          return { ended: endedHere };
        },
      }),
    );

    api.action(
      action(sessionHandoff, {
        // Handing off a session already owned by `toRun` is idempotent.
        recovery: "repeat",
        effect: "write",
        world: "local",
        run: async (input, ctx) => {
          const ref = refOf(input.session);
          const caller = ctx.caller;
          const allowed =
            caller.kind === "host" ||
            caller.kind === "handler" ||
            (caller.kind === "client" &&
              (caller.principal?.kind === "owner" ||
                (caller.principal?.kind === "run" && runIdOfPrincipal(caller.principal.id) === input.toRun)));
          if (!allowed) {
            throw new SessionRefusal("foreign-session", "only the host, owner, or receiving run can hand off a session");
          }
          return await withSessionLock(ref, async () => {
            if (ended(ref)) {
              throw new SessionRefusal("ended-session", "an ended session cannot be handed off");
            }
            const currentOwner = ownerRunOf(ref);
            if (currentOwner === input.toRun) {
              // Idempotent: ensure any marks issued before the transfer are closed.
              const lastTransfer = lastTransferRowOf(ref);
              if (lastTransfer !== undefined) {
                for (const row of api.journal?.()?.find({ type: SessionMarked.name, field: "session", equals: ref }) ?? []) {
                  if (row.seq >= lastTransfer.seq) continue;
                  const parsed = SessionMarked.schema.safeParse(row.data);
                  if (!parsed.success || sessionGrantClosed(parsed.data.mark)) continue;
                  await api.call(actionName("access.grant.close"), {
                    principal: principalOf("session", parsed.data.mark),
                    reason: HANDOFF_GRANT_REASON,
                  }).catch(() => undefined);
                }
              }
              return { transferred: true };
            }
            if (currentOwner !== input.fromRun) {
              throw new SessionRefusal(
                "foreign-session",
                `session "${ref}" belongs to ${currentOwner ?? "no run"}, not "${input.fromRun}"`,
              );
            }
            const id = sessionOf(ref);
            const control = bindings.find((binding) => binding.instance.id === id.harness)?.control;
            releasePendingStartLease(ref);
            pool.releaseSession(ref);
            if (control !== undefined && (await control.state(id).catch(() => "unknown")) !== "unknown") {
              await control.close?.(id);
            }
            pendingAsks.failSession(ref, `session "${ref}" was handed off before submitting an answer`);
            // Emit transfer and update owner run atomically before closing the previous run's grant.
            ctx.db.transaction((tx) => {
              markSynced(tx.emit(SessionTransferred, { session: ref, fromRun: input.fromRun, toRun: input.toRun }));
              dbRecordTransferred(tx.client, ref, input.toRun);
            });
            await closeOpenSessionGrants(ref, HANDOFF_GRANT_REASON);
            return { transferred: true };
          });
        },
      }),
    );

    api.action(
      action(sessionOpenQuestions, {
        // A read of what waits changes nothing: it may be made again.
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input, ctx) => {
          const principal = ctx.caller.kind === "client" ? ctx.caller.principal : undefined;
          if (principal?.kind === "session" && principal.id !== input.mark) throw new SessionRefusal("foreign-mark", "the mark belongs to another session");
          const filterHash = hashCursorFilter({ mark: input.mark });
          const offset =
            input.cursor === undefined
              ? 0
              : decodeCursor(input.cursor, {
                  action: "session.open-questions",
                  filterHash,
                  keySchema: OffsetCursorKeySchema,
                }).key.offset;
          const limit = input.limit ?? DEFAULT_OPEN_QUESTIONS_LIMIT;
          const session = sessionOfMark(input.mark);
          if (session === undefined) return { questions: [] };
          const all = pendingAsks.openFor(session);
          const page = all.slice(offset, offset + limit);
          const hasMore = offset + limit < all.length;
          const nextCursor = hasMore
            ? encodeCursor({ a: "session.open-questions", f: filterHash, k: { offset: offset + limit } })
            : undefined;
          return {
            questions: page,
            ...(hasMore ? { hasMore: true as const } : {}),
            ...(nextCursor === undefined ? {} : { nextCursor }),
          };
        },
      }),
    );

    const runAskImpl = async (
      input: z.output<typeof sessionAsk.input>,
      ctx: ActionContext,
      externalOp?: { readonly op: string; readonly borrowedSlot?: Slot },
    ): Promise<z.output<typeof sessionAsk.output>> => {
      const { ref, id, control } = controlOf(input.session, "ask", ctx.caller);
      checkActiveControl(ref, ctx.caller);
      const instance = instanceOf(bindings, id.harness);
      requireAttachments(id.harness, "ask", instance.sides.control?.attachments, input.prompt.attachments);
      const resolvedAskAttachments = resolveAttachments(input.prompt.attachments, ctx.caller);
      const askPrompt: Prompt =
        resolvedAskAttachments === undefined
          ? input.prompt
          : { ...input.prompt, attachments: resolvedAskAttachments };
      const schema = z.fromJSONSchema(input.schema);
      const releaseAsk = pool.acquireTurn(ref);
      const askOpId = externalOp?.op ?? `ask-op-${ctx.operationId}`;
      const bindingDefault = bindings.find((b) => b.instance.id === id.harness)?.instance.model;
      try {
        const nativeStructured = supports(instance, "control", "structuredOutput");
        await ensureAttached(ref, ctx.caller, ctx, { context: input.context, requireSubmitAnswer: !nativeStructured });
        const existingAnswer = ledger.readQuestionAnswer(askOpId);
        if (existingAnswer?.answer !== undefined) {
          const parsedExisting = schema.safeParse(existingAnswer.answer);
          if (parsedExisting.success) return { value: parsedExisting.data };
        }

        if (nativeStructured) {
          await ctx.emit(SessionAskStarted, { session: ref, operation: ctx.operationId, schema: input.schema });
          ledger.upsertQuestion({
            op: askOpId,
            nonce: `ask-${randomUUID()}`,
            schema: input.schema,
            prompt: askPrompt,
            mode: "native",
          });
          const maxValidationRepairs = ASK_RETRIES;
          let validationRepairs = 0;
          let prompt = askPrompt;
          let validation: AskAnswerValidationError | ValidationError | undefined;
          let firstTurn = true;
          for (;;) {
            ctx.signal?.throwIfAborted();
            const slot =
              externalOp?.borrowedSlot !== undefined
                ? externalOp.borrowedSlot
                : await admission.admit({
                    op: firstTurn ? askOpId : undefined,
                    actor: actorKeyOf(ctx.caller),
                    action: sessionAsk.name,
                    harness: id.harness,
                    ...(routeModelOf(ref) === undefined ? {} : { model: routeModelOf(ref) }),
                    ...(bindingDefault === undefined ? {} : { bindingDefaultModel: bindingDefault }),
                    session: ref,
                    originKind: originKindOf(ctx.caller),
                    ...(callerRunOf(ctx.caller) === undefined ? {} : { run: callerRunOf(ctx.caller) }),
                    inputPayload: { session: ref, mode: "native", validationRepairs },
                    grantRef: actorKeyOf(ctx.caller),
                    policy: { driverMode: "caller", autoRetry: true },
                    signal: ctx.signal,
                  });
            firstTurn = false;
            let settledInLoop = false;
            try {
              ctx.signal?.throwIfAborted();
              if (validation && (closing.has(ref) || ended(ref) ||
                interruptsRunning.has(ref) || interrupting.has(ref))) throw validation;
              checkActiveControl(ref, ctx.caller);
              if (launchingContext.has(ref)) throw new SessionRefusal("context-launch-in-progress", "a cold launch is preparing its context");
              slot.beginDispatch?.({ signal: ctx.signal });
              const answer = await withDispatchingTurnOp(ref, slot.lease, () =>
                launchEnvironment.input(ctx, ref, ctx.operationId, hasTurn(prompt), text => {
                  checkActiveControl(ref, ctx.caller);
                  if (launchingContext.has(ref)) throw new SessionRefusal("context-launch-in-progress", "a cold launch is preparing its context");
                  return control.ask(id, {
                    schema,
                    prompt: withTurnContext(prompt, text),
                    ...blocksOfSession(startedOf(ref)),
                  });
                }),
              );
              const parsed = schema.safeParse(answer.value);
              if (parsed.success) {
                // Persist native answer durably BEFORE resolving the promise!
                ledger.recordQuestionAnswer(askOpId, parsed.data);
                if (externalOp === undefined && slot.lease !== undefined) {
                  ledger.recordSuccess({
                    op: slot.lease.op,
                    attempt: slot.lease.attempt,
                    session: ref,
                    milestone: "answer",
                    resultPayload: { value: parsed.data },
                  });
                  settledInLoop = true;
                }
                return { value: parsed.data };
              }
              validation = new ValidationError(`the answer of the session "${ref}" does not pass its schema`, parsed.error.issues);
              if (externalOp === undefined && slot.lease !== undefined) {
                ledger.recordSuccess({ op: slot.lease.op, attempt: slot.lease.attempt, session: ref });
                settledInLoop = true;
              }
            } catch (error) {
              if (error instanceof AskAnswerValidationError && error !== validation) {
                validation = error;
                if (externalOp === undefined && slot.lease !== undefined) {
                  ledger.recordSuccess({ op: slot.lease.op, attempt: slot.lease.attempt, session: ref });
                  settledInLoop = true;
                }
              } else {
                // Check unified host resilience policy for transport/rate-limit/quota failures (independent of validation budget!).
                const normalizedFail = normalizeDispatchError(error, retryNow());
                if (externalOp === undefined && slot.lease !== undefined && normalizedFail !== undefined) {
                  const dec = ledger.recordFailure({
                    op: slot.lease.op,
                    attempt: slot.lease.attempt,
                    failure: normalizedFail,
                    delivery: normalizedFail.delivery ?? (effectPossibleAfter(error) ? "unknown" : "not-sent"),
                    errorMessage: error instanceof Error ? error.message : String(error),
                  });
                  settledInLoop = true;
                  if (
                    (dec.disposition === "retry_resend" || dec.disposition === "retry_checkpoint") &&
                    dec.nextDue !== undefined
                  ) {
                    await sleepOnHostClock(dec.nextDue, ctx.signal);
                    await ensureAttached(ref, ctx.caller, ctx, { context: input.context });
                    continue;
                  }
                }
                throw error;
              }
            } finally {
              if (externalOp === undefined && !settledInLoop) slot.release("ask-native-turn-end");
            }
            if (validationRepairs >= maxValidationRepairs) throw validation;
            validationRepairs += 1;
            ledger.incrementValidationRepair(askOpId);
            prompt = {
              sections: [...askPrompt.sections, {
                id: "answer-schema-retry",
                tier: "volatile",
                text: "Your previous answer did not match the requested schema. Repeat the answer to the original request using the work already completed. Correct these validation issues:\n" +
                  JSON.stringify(validation!.issues, null, 2),
              }],
              ...(askPrompt.attachments === undefined ? {} : { attachments: askPrompt.attachments }),
            };
          }
        }

        // Emulated non-native `submit-answer` path: unified under the same host admission + retry ledger!
        let firstEmulated = true;
        for (;;) {
          ctx.signal?.throwIfAborted();
          const slot =
            externalOp?.borrowedSlot !== undefined
              ? externalOp.borrowedSlot
              : await admission.admit({
                  op: firstEmulated ? askOpId : undefined,
                  actor: actorKeyOf(ctx.caller),
                  action: sessionAsk.name,
                  harness: id.harness,
                  ...(routeModelOf(ref) === undefined ? {} : { model: routeModelOf(ref) }),
                  ...(bindingDefault === undefined ? {} : { bindingDefaultModel: bindingDefault }),
                  session: ref,
                  originKind: originKindOf(ctx.caller),
                  ...(callerRunOf(ctx.caller) === undefined ? {} : { run: callerRunOf(ctx.caller) }),
                  inputPayload: { session: ref, mode: "emulated" },
                  grantRef: actorKeyOf(ctx.caller),
                  policy: { driverMode: "caller", autoRetry: true },
                  signal: ctx.signal,
                });
          firstEmulated = false;
          const nonce = `ask-${randomUUID()}`;
          ledger.upsertQuestion({
            op: slot.lease?.op ?? askOpId,
            nonce,
            schema: input.schema,
            prompt: askPrompt,
            mode: "emulated",
          });
          let settledEmulated = false;
          try {
            slot.beginDispatch?.({ signal: ctx.signal });
            const value = await withDispatchingTurnOp(ref, slot.lease, () =>
              askNonNative(ctx, {
                id: nonce,
                session: ref,
                prompt: askPrompt,
                schema,
                jsonSchema: input.schema,
                pending: pendingAsks,
                onAnswered: (questionId, answerVal) => {
                  // Persist answer durably BEFORE acknowledging `submit-answer`!
                  ledger.recordQuestionAnswer(questionId, answerVal);
                },
                deliver: async (message, attachments) => {
                  const sent = await send(
                    { session: ref, message, operation: `ask:${nonce}`, ...(attachments === undefined ? {} : { attachments }) },
                    ctx,
                    { track: {}, check: () => {}, borrowedSlot: BORROWED_SLOT },
                  );
                  if (
                    externalOp === undefined &&
                    slot.lease !== undefined &&
                    sent.receipt.status !== "handled" &&
                    sent.receipt.status !== "delivered"
                  ) {
                    ledger.markRunning({
                      op: slot.lease.op,
                      attempt: slot.lease.attempt,
                      session: ref,
                      receiptPayload: sent.receipt,
                    });
                  }
                  return sent.receipt;
                },
              }),
            );
            if (externalOp === undefined && slot.lease !== undefined) {
              ledger.recordSuccess({
                op: slot.lease.op,
                attempt: slot.lease.attempt,
                session: ref,
                milestone: "answer",
                resultPayload: { value },
              });
              settledEmulated = true;
            }
            return { value };
          } catch (error) {
            const turnFailure: ExtendedTurnFailure | undefined =
              error instanceof AskTurnEndedError && error.failure !== undefined
                ? (error.failure as ExtendedTurnFailure)
                : normalizeDispatchError(error, retryNow());
            if (externalOp === undefined && slot.lease !== undefined && turnFailure !== undefined) {
              const dec = ledger.recordFailure({
                op: slot.lease.op,
                attempt: slot.lease.attempt,
                failure: turnFailure,
                delivery: turnFailure.delivery ?? (effectPossibleAfter(error) ? "unknown" : "not-sent"),
                errorMessage: error instanceof Error ? error.message : String(error),
              });
              settledEmulated = true;
              if (
                (dec.disposition === "retry_resend" || dec.disposition === "retry_checkpoint") &&
                dec.nextDue !== undefined
              ) {
                await sleepOnHostClock(dec.nextDue, ctx.signal);
                await ensureAttached(ref, ctx.caller, ctx, { context: input.context, requireSubmitAnswer: true });
                continue;
              }
            }
            throw error;
          } finally {
            if (externalOp === undefined && !settledEmulated) slot.release("ask-emulated-end");
          }
        }
      } finally {
        releaseAsk();
      }
    };

    api.action(
      action(sessionAsk, {
        // The session is asked: an ask that was cut off may have reached the harness, so
        // it is not made again.
        recovery: "do-not-repeat",
        effect: "write",
        world: "local",
        run: (input, ctx) => runAskImpl(input, ctx),
      }),
    );

    // -----------------------------------------------------------------------
    // Background operation driver (session.turn-submit, workflow prepare, host retries)
    // -----------------------------------------------------------------------

    const makeBackgroundCtx = (caller: Caller, operationId: string, signal?: AbortSignal): ActionContext => {
      const stepFn = (async (target: unknown, input: unknown, opts?: unknown) =>
        await api.call(target as never, input as never, opts as never)) as ActionContext["step"];
      stepFn.outcome = (async (target: unknown, input: unknown, opts?: unknown) => {
        try {
          const value = await api.call(target as never, input as never, opts as never);
          return { status: "completed" as const, value };
        } catch (error) {
          return {
            status: "failed" as const,
            error: {
              code: error instanceof Error && "code" in error ? String((error as { code: unknown }).code) : "Error",
              message: error instanceof Error ? error.message : String(error),
              effectPossible: effectPossibleAfter(error),
            },
          };
        }
      }) as unknown as ActionContext["step"]["outcome"];
      return {
        db: api.db as unknown as ActionContext["db"],
        operationId: operationId as ActionContext["operationId"],
        ...(signal === undefined ? {} : { signal }),
        caller,
        emit: (type, data) => api.emit(type, data),
        emitAll: (entries) => api.emitAll(entries),
        step: stepFn,
      };
    };

    const callerForStoredOp = (opRow: typeof sessionOperationTable.$inferSelect): Caller => {
      if (opRow.run !== null) {
        return callerOf(principalOf("run", opRow.run));
      }
      if (opRow.actor === "owner") {
        return callerOf(principalOf("owner", "owner"));
      }
      if (opRow.actor.startsWith("session:")) {
        const mark = opRow.actor.slice("session:".length);
        return callerOf(principalOf("session", mark));
      }
      return { kind: "host" };
    };

    const verifyRunAuthority = (opRow: typeof sessionOperationTable.$inferSelect, policy: StoredOperationPolicy, caller: Caller): void => {
      if (opRow.run === null) return;
      if (runGrantClosed(opRow.run)) {
        throw new CallError({ code: "FORBIDDEN", retryable: false, message: `run "${opRow.run}" grant is closed` });
      }
      const rights = api.rights(caller);
      if (rights === "unlimited") return;
      const requiredAction = policy.grantAction ?? opRow.action;
      const allowed = requiredAction === sessionStart.name && policy.grantTarget !== undefined
        ? heldRule(rights, `${requiredAction}@${policy.grantTarget}`) !== undefined
        : rights.rules.some((r) => {
            if (r.verb !== "call") return false;
            const name = String(r.name);
            return name === "*" || name === requiredAction || (name.endsWith(".*") && requiredAction.startsWith(name.slice(0, -1)));
          });
      if (!allowed) {
        throw new CallError({
          code: "FORBIDDEN",
          retryable: false,
          message: `run "${opRow.run}" grant no longer authorizes "${requiredAction}"`,
        });
      }
    };

    /**
     * The start a composite ask carries, for a session that does not exist yet.
     *
     * A workflow composite that starts a harness and asks it a question does not spawn the harness
     * while the question waits for a capacity slot: the start rides on the ask operation, and the
     * process is made when that operation is admitted. The start is the same input an idle
     * `session.start` takes, so the session it makes is the session that call would have made.
     */
    const deferredStartOf = (payload: unknown): (Start & { harness: string }) | undefined => {
      if (payload === null || typeof payload !== "object") return undefined;
      const raw = (payload as { start?: unknown }).start;
      if (raw === undefined || raw === null) return undefined;
      return resolveStart(sessionStart.input.parse(raw));
    };

    const drivingOps = new Set<string>();
    const driveBackgroundOperation = async (lease: ReservedLease): Promise<void> => {
      const driveKey = `${lease.op}#${String(lease.attempt)}`;
      if (drivingOps.has(driveKey)) return;
      drivingOps.add(driveKey);
      try {
        const db = api.db.open ? api.db.client : undefined;
        if (db === undefined) return;
        const opRow = ledger.getOperation(lease.op);
        if (opRow === undefined || opRow.state !== "reserved") return;
        const policy = JSON.parse(opRow.policy) as StoredOperationPolicy;
        const payload = ledger.readPayload<Record<string, unknown>>(db, opRow.inputRef);
        const caller = callerForStoredOp(opRow);
        const bgCtx = makeBackgroundCtx(caller, `${lease.op}-a${String(lease.attempt)}`);

        // Host-owned retry continuation for a previously tracked send/turn-submit!
        if (payload?.kind === "send-retry" && opRow.attempt > 1) {
          const ref = opRow.session as SessionRef;
          const retryEntry = retryRows(ref).findLast((r) => retryStopped(r) === undefined && !retryCancelled(ref, r.logicalTurn));
          const dispatchRes = ledger.beginDispatch(lease, {
            checkAuthority: () => {
              verifyRunAuthority(opRow, policy, caller);
              checkActiveControl(ref, caller);
              if (ending.has(ref) || ended(ref)) {
                throw new SessionRefusal("ended-session", "the session has ended");
              }
            },
          });
          if (dispatchRes.status !== "dispatched") return;
          const retryOpId =
            retryEntry?.operation ??
            `session-retry:${createHash("sha256").update(stableJson([ref, opRow.op, lease.attempt])).digest("hex")}`;
          const borrowed = admission.wrapLease(lease, undefined, true);
          try {
            await ensureAttached(ref, caller, bgCtx);
            const sentOut = await send(
              {
                session: ref,
                message: String(payload.message ?? ""),
                operation: retryOpId,
                ...(payload.goal === undefined ? {} : { goal: payload.goal as GoalRequest }),
                ...(payload.attachments === undefined ? {} : { attachments: payload.attachments as PromptAttachment[] }),
                ...(payload.schema === undefined ? {} : { schema: payload.schema as z.output<typeof JsonSchemaValue> }),
                ...(payload.effects === undefined ? {} : { effects: payload.effects as z.output<typeof TurnEffectsSchema> }),
                track: true,
              },
              bgCtx,
              {
                track: {
                  ...(payload.schema === undefined ? {} : { schema: payload.schema as z.output<typeof JsonSchemaValue> }),
                  ...(policy.effect === undefined ? {} : { retry: policy.effect }),
                  ...(retryEntry === undefined
                    ? {}
                    : { lineage: { logicalTurn: retryEntry.logicalTurn, attempt: retryEntry.attempt } }),
                },
                check: () => {
                  if (ending.has(ref) || ended(ref)) throw new SessionRefusal("ended-session", "the session ended");
                },
                borrowedSlot: borrowed,
              },
            );
            if (sentOut.receipt.status === "handled" || sentOut.receipt.status === "delivered") {
              ledger.recordSuccess({ op: lease.op, attempt: lease.attempt, session: ref, resultPayload: sentOut });
            } else {
              ledger.markRunning({
                op: lease.op,
                attempt: lease.attempt,
                session: ref,
                receiptPayload: sentOut,
              });
              bindTurnOp(ref, sentOut.receipt.turn, lease);
            }
          } catch (error) {
            const normalizedFail = normalizeDispatchError(error, retryNow());
            if (normalizedFail !== undefined) {
              ledger.recordFailure({
                op: lease.op,
                attempt: lease.attempt,
                failure: normalizedFail,
                delivery: normalizedFail.delivery ?? (effectPossibleAfter(error) ? "unknown" : "not-sent"),
                errorMessage: error instanceof Error ? error.message : String(error),
              });
            } else {
              ledger.recordFailure({
                op: lease.op,
                attempt: lease.attempt,
                failure: { kind: "harness", delivery: effectPossibleAfter(error) ? "unknown" : "not-sent" },
                delivery: effectPossibleAfter(error) ? "unknown" : "not-sent",
                errorMessage: error instanceof Error ? error.message : String(error),
              });
            }
          }
          return;
        }

        // `session.turn-submit` durable queued turn delivery!
        if (opRow.action === sessionTurnSubmit.name && payload !== undefined) {
          const ref = opRow.session as SessionRef;
          const dispatchRes = ledger.beginDispatch(lease, {
            checkAuthority: () => {
              verifyRunAuthority(opRow, policy, caller);
              checkActiveControl(ref, caller);
              if (ending.has(ref) || ended(ref)) {
                throw new SessionRefusal("ended-session", "the session has ended");
              }
            },
          });
          if (dispatchRes.status !== "dispatched") return;
          const borrowed = admission.wrapLease(lease, undefined, true);
          try {
            await ensureAttached(ref, caller, bgCtx);
            const logicalOp = String(payload.operation ?? opRow.clientKey);
            const submitOp =
              lease.attempt === 1
                ? logicalOp
                : `session-retry:${createHash("sha256").update(stableJson([ref, logicalOp, lease.attempt])).digest("hex")}`;
            const sentOut = await send(
              {
                session: ref,
                message: String(payload.message ?? ""),
                operation: submitOp,
                ...(payload.attachments === undefined ? {} : { attachments: payload.attachments as PromptAttachment[] }),
                ...(payload.schema === undefined ? {} : { schema: payload.schema as z.output<typeof JsonSchemaValue> }),
                ...(payload.effects === undefined ? {} : { effects: payload.effects as z.output<typeof TurnEffectsSchema> }),
                track: true,
              },
              bgCtx,
              {
                track: {
                  ...(payload.schema === undefined ? {} : { schema: payload.schema as z.output<typeof JsonSchemaValue> }),
                  ...(policy.effect === undefined ? {} : { retry: policy.effect }),
                  ...(lease.attempt > 1 ? { lineage: { logicalTurn: 1, attempt: lease.attempt } } : {}),
                },
                check: () => {
                  if (ending.has(ref) || ended(ref)) throw new SessionRefusal("ended-session", "the session ended");
                },
                borrowedSlot: borrowed,
              },
            );
            if (sentOut.receipt.status === "handled" || sentOut.receipt.status === "delivered") {
              ledger.recordSuccess({
                op: lease.op,
                attempt: lease.attempt,
                session: ref,
                milestone: "settled",
                resultPayload: { status: "handled" },
              });
              await ledger.flushOutbox();
            }
          } catch (error) {
            const normalizedFail = normalizeDispatchError(error, retryNow());
            ledger.recordFailure({
              op: lease.op,
              attempt: lease.attempt,
              failure: normalizedFail ?? { kind: "harness", delivery: effectPossibleAfter(error) ? "unknown" : "not-sent" },
              delivery: normalizedFail?.delivery ?? (effectPossibleAfter(error) ? "unknown" : "not-sent"),
              errorMessage: error instanceof Error ? error.message : String(error),
            });
          }
          return;
        }

        // Prepared workflow runner operations (`session.operation.prepare`)!
        const dispatchRes = ledger.beginDispatch(lease, {
          checkAuthority: () => {
            verifyRunAuthority(opRow, policy, caller);
          },
        });
        if (dispatchRes.status !== "dispatched") return;
        const milestone = (opRow.untilMilestone as "receipt" | "answer" | "settled" | "startResult" | null) ?? "settled";
        const borrowed = admission.wrapLease(lease, undefined, true);
        try {
          if (opRow.action === sessionStart.name) {
            // The durable payload was expanded before quota routing. Do not look up a
            // profile again after restart (the host configuration may have changed).
            const prepared = sessionStart.input.parse(payload);
            if (!prepared.harness) throw new ValidationError("missing prepared harness");
            const parsedInput = { ...prepared, harness: prepared.harness };
            const startOp = `${lease.op}-s${String(lease.attempt)}`;
            const startDigest = createHash("sha256").update(stableJson(parsedInput)).digest("hex");
            const out = await starting(parsedInput, bgCtx, startOp, startDigest, borrowed);
            if (parsedInput.waitMs !== undefined && out.handle !== undefined) {
              const waited = await waitForTurn({ ...out.handle, timeoutMs: parsedInput.waitMs }, bgCtx);
              const finalOut = { ...out, result: waited };
              ledger.recordSuccess({ op: lease.op, attempt: lease.attempt, session: out.ref as SessionRef, milestone, resultPayload: finalOut });
            } else {
              ledger.recordSuccess({ op: lease.op, attempt: lease.attempt, session: out.ref as SessionRef, milestone, resultPayload: out });
            }
          } else if (opRow.action === sessionResume.name) {
            const parsedInput = sessionResume.input.parse(payload);
            const { ref, id, control } = controlOf(parsedInput.session, "resume", caller);
            const out = await withSessionLock(ref, () =>
              attachLocked({
                ref,
                id,
                control,
                caller,
                ctx: bgCtx,
                ...(parsedInput.prompt === undefined ? {} : { prompt: parsedInput.prompt, rawPrompt: parsedInput.prompt }),
                ...(parsedInput.effort === undefined ? {} : { effort: parsedInput.effort }),
                ...(parsedInput.context === undefined ? {} : { context: parsedInput.context }),
                ...(parsedInput.visible === undefined ? {} : { visible: parsedInput.visible }),
                admitSlot: false,
              }),
            );
            if (parsedInput.waitMs !== undefined && out.handle !== undefined) {
              const waited = await waitForTurn({ ...out.handle, timeoutMs: parsedInput.waitMs }, bgCtx);
              ledger.recordSuccess({ op: lease.op, attempt: lease.attempt, session: ref, milestone, resultPayload: { ...out, result: waited } });
            } else {
              ledger.recordSuccess({ op: lease.op, attempt: lease.attempt, session: ref, milestone, resultPayload: out });
            }
          } else if (opRow.action === sessionSend.name || opRow.action === sessionTurnSend.name) {
            const parsedInput = sessionSend.input.parse(payload);
            const out = await send(
              { ...parsedInput, ...(opRow.action === sessionTurnSend.name ? { track: true } : {}) },
              bgCtx,
              {
                track: {
                  ...(parsedInput.schema === undefined ? {} : { schema: parsedInput.schema }),
                  ...(parsedInput.effects?.[0] === undefined ? {} : { retry: parsedInput.effects[0] }),
                },
                check: () => {},
                borrowedSlot: borrowed,
              },
            );
            if (milestone === "settled" && out.handle !== undefined) {
              const waited = await waitForTurn({ ...out.handle, timeoutMs: parsedInput.waitMs }, bgCtx);
              const curOp = ledger.getOperation(lease.op);
              if (curOp !== undefined && curOp.state === "running") {
                ledger.recordSuccess({ op: lease.op, attempt: lease.attempt, session: out.handle.session as SessionRef, milestone, resultPayload: { ...out, result: waited } });
              }
            } else {
              const sessionRefVal = (out.handle?.session ?? opRow.session) as SessionRef | undefined;
              const curOp = ledger.getOperation(lease.op);
              if (curOp !== undefined && (curOp.state === "running" || curOp.state === "dispatching")) {
                ledger.recordSuccess({ op: lease.op, attempt: lease.attempt, ...(sessionRefVal === undefined ? {} : { session: sessionRefVal }), milestone, resultPayload: out });
              }
            }
          } else if (opRow.action === sessionTurn.name || opRow.action === sessionAskAndWait.name) {
            const parsedTurn =
              opRow.action === sessionTurn.name
                ? sessionTurn.input.parse(payload)
                : (() => {
                    const p = sessionAskAndWait.input.parse(payload);
                    return {
                      session: p.session,
                      prompt: promptFrom(p.message),
                      ...(p.attachments === undefined ? {} : { attachments: p.attachments }),
                      ...(p.into === undefined ? {} : { into: p.into }),
                      ...(p.schema === undefined ? {} : { schema: p.schema }),
                      ...(p.operation === undefined ? {} : { operation: p.operation }),
                      ...(p.effects === undefined ? {} : { effects: p.effects }),
                      wait: true,
                      timeoutMs: p.timeoutMs,
                    };
                  })();
            const messageText = parsedTurn.prompt.sections.map((s) => s.text).join("\n");
            const mergedAtt = mergeAttachments(parsedTurn.prompt.attachments, parsedTurn.attachments);
            const sentOut = await send(
              {
                session: parsedTurn.session,
                message: messageText,
                ...(mergedAtt === undefined ? {} : { attachments: mergedAtt }),
                ...(parsedTurn.into === undefined ? {} : { into: parsedTurn.into }),
                ...(parsedTurn.schema === undefined ? {} : { schema: parsedTurn.schema }),
                ...(parsedTurn.operation === undefined ? {} : { operation: parsedTurn.operation }),
                ...(parsedTurn.effects === undefined ? {} : { effects: parsedTurn.effects }),
                track: true,
              },
              bgCtx,
              {
                track: {
                  ...(parsedTurn.schema === undefined ? {} : { schema: parsedTurn.schema }),
                  ...(parsedTurn.effects?.[0] === undefined ? {} : { retry: parsedTurn.effects[0] }),
                },
                check: () => {},
                borrowedSlot: borrowed,
              },
            );
            const handle = sentOut.handle!;
            if (parsedTurn.wait === false || milestone === "receipt") {
              const curOp = ledger.getOperation(lease.op);
              if (curOp !== undefined && (curOp.state === "running" || curOp.state === "dispatching")) {
                ledger.recordSuccess({ op: lease.op, attempt: lease.attempt, session: handle.session as SessionRef, milestone, resultPayload: { receipt: sentOut.receipt, handle } });
              }
            } else {
              const waited = await waitForTurn({ ...handle, timeoutMs: parsedTurn.timeoutMs }, bgCtx);
              const curOp = ledger.getOperation(lease.op);
              if (curOp !== undefined && curOp.state === "running") {
                const resultPayload =
                  opRow.action === sessionAskAndWait.name
                    ? { handle, result: waited }
                    : { receipt: sentOut.receipt, handle, result: waited };
                ledger.recordSuccess({ op: lease.op, attempt: lease.attempt, session: handle.session as SessionRef, milestone, resultPayload });
              }
            }
          } else if (opRow.action === sessionAsk.name) {
            // A composite ask carries the start of its session: the harness process is made only
            // here, once this operation holds a capacity slot, so a queued ask waits with no process
            // at all. A session that already exists is asked as it is.
            const deferred = deferredStartOf(payload);
            const bound = opRow.session === null ? undefined : (opRow.session as SessionRef);
            const startOp = `${lease.op}-s`;
            let started: z.output<typeof sessionStart.output> | undefined;
            if (deferred !== undefined) {
              if (bound !== undefined) {
                // The session this operation already made is the one it asks: a retry re-drives the
                // operation, never replaces its session. A session that ended is not replaced here
                // either — that is the workflow's to decide, not a hidden second session.
                if (ended(bound)) {
                  throw new SessionRefusal("ended-session", `the session "${bound}" of this operation has ended`);
                }
                const known = startedOf(bound);
                if (known === undefined) {
                  throw new SessionRefusal("ended-session", `the session "${bound}" of this operation is not known`);
                }
                started = { session: known.id, ref: bound };
              } else {
                // A start cut off after it asked the harness is answered with the session that start
                // named, if it named one: a start is never asked for a session twice.
                const reserved = reservationOf(startOp);
                const named = reserved !== undefined && !reserved.released ? reserved.named : undefined;
                const known = named === undefined ? undefined : startedOf(named);
                if (named !== undefined && known !== undefined) {
                  started = { session: known.id, ref: named };
                } else if (reserved !== undefined && !reserved.released) {
                  throw new InputPossiblySent(
                    instanceOf(bindings, deferred.harness).id,
                    "start",
                    "a start under this operation was cut off after it asked the harness for a session",
                  );
                } else {
                  started = await starting(
                    deferred,
                    bgCtx,
                    startOp,
                    createHash("sha256").update(stableJson(deferred)).digest("hex"),
                    borrowed,
                  );
                }
              }
              // The session the start made is bound to this operation before anything attaches to
              // it: a failure of that attach is then read against the session it was for, and a
              // run cancelled while the ask runs knows which session to end.
              if (started !== undefined && bound !== started.ref) {
                ledger.markRunning({ op: lease.op, attempt: lease.attempt, session: started.ref as SessionRef });
              }
            }
            // The stop may have arrived while the harness was being asked for a session: the session
            // just made is ended here, the operation is cancelled, and nothing is asked of it.
            const afterStart = ledger.getOperation(lease.op);
            if (afterStart?.state === "cancelling" || afterStart?.state === "cancelled") {
              if (started !== undefined) {
                await api
                  .call(sessionEnd, {
                    session: started.ref,
                    reason: "the operation was cancelled while the harness was asked for a session",
                    workflowCleanup: true,
                  })
                  .catch(() => undefined);
              }
              if (started !== undefined) pool.releaseSession(started.ref as SessionRef);
              if (afterStart.state === "cancelling") ledger.confirmCancelled(lease.op, afterStart.reason ?? "cancelled");
              return;
            }
            // An attempt that has been superseded does not go on to ask anything.
            if (afterStart !== undefined && afterStart.attempt !== lease.attempt) return;
            const target = started?.session ?? payload?.session;
            const parsedInput = sessionAsk.input.parse({ ...payload, session: target });
            const out = await runAskImpl(parsedInput, bgCtx, { op: lease.op, borrowedSlot: borrowed });
            // An outcome that arrives late never overwrites a cancellation, and an attempt that has
            // been superseded does not speak for the operation.
            const settled = ledger.getOperation(lease.op);
            if (settled !== undefined && (settled.state === "cancelled" || settled.state === "cancelling")) return;
            if (settled !== undefined && settled.attempt !== lease.attempt) return;
            ledger.recordSuccess({
              op: lease.op,
              attempt: lease.attempt,
              ...(started === undefined
                ? opRow.session === null ? {} : { session: opRow.session as SessionRef }
                : { session: started.ref as SessionRef }),
              milestone: "answer",
              resultPayload: started === undefined ? out : { ...out, session: started.session, ref: started.ref },
            });
          } else if (opRow.action === sessionCompact.name) {
            const parsedInput = sessionCompact.input.parse(payload);
            const out = await runCompactImpl(parsedInput, bgCtx, borrowed);
            ledger.recordSuccess({ op: lease.op, attempt: lease.attempt, ...(opRow.session === null ? {} : { session: opRow.session as SessionRef }), milestone, resultPayload: out });
          } else {
            throw new CallError({ code: "INVALID", retryable: false, message: `unsupported prepared session action "${opRow.action}"` });
          }
        } catch (error) {
          // A stop that landed while the attempt was in flight is the outcome of the attempt: the
          // operation is cancelled, and a session the start named is ended rather than left warm
          // for a run that is gone.
          const current = ledger.getOperation(lease.op);
          if (current?.state === "cancelling" || current?.state === "cancelled") {
            const named = reservationOf(`${lease.op}-s`)?.named;
            if (named !== undefined && !ended(named)) {
              await api
                .call(sessionEnd, {
                  session: named,
                  reason: "the operation was cancelled while the harness was asked for a session",
                  workflowCleanup: true,
                })
                .catch(() => undefined);
            }
            if (named !== undefined) pool.releaseSession(named);
            if (current.state === "cancelling") ledger.confirmCancelled(lease.op, current.reason ?? "cancelled");
            return;
          }
          // An attempt that has been superseded does not speak for the operation.
          if (current !== undefined && current.attempt !== lease.attempt) return;
          const normalizedFail = normalizeDispatchError(error, retryNow());
          ledger.recordFailure({
            op: lease.op,
            attempt: lease.attempt,
            failure: normalizedFail ?? { kind: "harness", delivery: effectPossibleAfter(error) ? "unknown" : "not-sent" },
            delivery: normalizedFail?.delivery ?? (effectPossibleAfter(error) ? "unknown" : "not-sent"),
            errorMessage: error instanceof Error ? error.message : String(error),
            ...(error instanceof SessionRefusal ? { errorCode: error.code } : {}),
          });
        }
      } finally {
        drivingOps.delete(driveKey);
      }
    };
    driveBackgroundOperationImpl = driveBackgroundOperation;

    // -----------------------------------------------------------------------
    // New Host Pool, Operation, Turn-Submit & Internal Runner Actions
    // -----------------------------------------------------------------------

    const requirePoolViewer = (caller: Caller, actionNameStr: string): void => {
      if (isOwnerCaller(caller) || caller.kind === "handler") return;
      const rights = api.rights(caller);
      if (rights === "unlimited") return;
      const ok = rights.rules.some(
        (r) => r.verb === "call" && (String(r.name) === "*" || String(r.name) === actionNameStr || String(r.name) === "session.pool.*"),
      );
      if (!ok) {
        throw new CallError({ code: "FORBIDDEN", retryable: false, message: `caller lacks grant for ${actionNameStr}` });
      }
    };

    const requireOwnerControl = (caller: Caller, actionNameStr: string): void => {
      if (isOwnerCaller(caller) || caller.kind === "handler") return;
      throw new CallError({ code: "FORBIDDEN", retryable: false, message: `only the host owner may invoke ${actionNameStr}` });
    };

    const requireInternalRunner = (caller: Caller, actionNameStr: string): void => {
      if (caller.kind === "host" || caller.kind === "handler") return;
      throw new CallError({ code: "FORBIDDEN", retryable: false, message: `${actionNameStr} is restricted to the internal host runner` });
    };

    api.action(
      action(sessionTurnSubmit, {
        recovery: "repeat-with-key",
        effect: "write",
        world: "local",
        run: async (input, ctx) => {
          const { ref, id } = controlOf(input.session, "send", ctx.caller);
          checkActiveControl(ref, ctx.caller);
          if (ended(ref)) {
            throw new SessionRefusal("ended-session", "the session has ended");
          }
          requireAttachments(id.harness, "send", instanceOf(bindings, id.harness).sides.control?.attachments, input.attachments);
          resolveAttachments(input.attachments, ctx.caller);
          if (input.schema !== undefined) z.fromJSONSchema(input.schema);
          if (input.operation.startsWith("session-retry:")) {
            throw new SessionRefusal("operation-conflict", "this operation prefix is reserved for sessions");
          }
          const bindingDefault = bindings.find((b) => b.instance.id === id.harness)?.instance.model;
          const route = quotaPolicy.resolve(id.harness, routeModelOf(ref), bindingDefault);
          const actor = actorKeyOf(ctx.caller);
          const digest = createHash("sha256")
            .update(stableJson([ref, input.operation, input.message, input.attachments ?? null, input.schema ?? null, input.effects ?? null]))
            .digest("hex");
          const effect = input.effects?.[0];
          const runId = callerRunOf(ctx.caller);
          const opId = `tsub:${createHash("sha256").update(stableJson([ref, input.operation])).digest("hex").slice(0, 24)}`;

          ledger.enqueue({
            op: opId,
            actor,
            clientKey: `${ref}\0${input.operation}`,
            digest,
            action: sessionTurnSubmit.name,
            inputPayload: {
              session: ref,
              operation: input.operation,
              message: input.message,
              ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
              ...(input.schema === undefined ? {} : { schema: input.schema }),
              ...(input.effects === undefined ? {} : { effects: input.effects }),
            },
            grantRef: actor,
            originKind: originKindOf(ctx.caller),
            untilMilestone: "settled",
            ...(runId === undefined ? {} : { run: runId }),
            session: ref,
            route,
            policy: {
              driverMode: "background",
              ...(effect === undefined ? {} : { effect }),
              autoRetry: true,
            },
          });
          const trackedSet = openTracked.get(ref) ?? new Set<string>();
          trackedSet.add(input.operation);
          openTracked.set(ref, trackedSet);
          await ledger.flushOutbox();
          // Return durable `{ handle }` immediately BEFORE a turn number exists (never fabricate a receipt).
          return { handle: { session: ref, operation: input.operation } };
        },
      }),
    );

    api.action(
      action(sessionPoolSummary, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (_input, ctx) => {
          requirePoolViewer(ctx.caller, sessionPoolSummary.name);
          return poolViews.summary();
        },
      }),
    );

    api.action(
      action(sessionPoolList, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input, ctx) => {
          requirePoolViewer(ctx.caller, sessionPoolList.name);
          return poolViews.listPools(input);
        },
      }),
    );

    api.action(
      action(sessionPoolResolve, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input, ctx) => {
          requirePoolViewer(ctx.caller, sessionPoolResolve.name);
          const binding = bindings.find((b) => b.instance.id === input.harness);
          return poolViews.resolvePool(input.harness, input.model, binding?.instance.model);
        },
      }),
    );

    api.action(
      action(sessionPoolOperations, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input, ctx) => {
          requirePoolViewer(ctx.caller, sessionPoolOperations.name);
          return poolViews.listOperations(input, ctx.caller);
        },
      }),
    );

    api.action(
      action(sessionPoolProbe, {
        recovery: "repeat-with-key",
        effect: "write",
        world: "niwa",
        run: async (input, ctx) => {
          requireOwnerControl(ctx.caller, sessionPoolProbe.name);
          const res = ledger.probeScope({
            actor: actorKeyOf(ctx.caller),
            scope: input.scope,
            expectedGeneration: input.expectedGeneration,
            key: input.key,
            reason: input.reason,
          });
          await ledger.flushOutbox();
          return res;
        },
      }),
    );

    api.action(
      action(sessionPoolRelease, {
        recovery: "repeat-with-key",
        effect: "write",
        world: "niwa",
        run: async (input, ctx) => {
          requireOwnerControl(ctx.caller, sessionPoolRelease.name);
          const res = ledger.releaseScopeHold({
            actor: actorKeyOf(ctx.caller),
            scope: input.scope,
            expectedGeneration: input.expectedGeneration,
            key: input.key,
            reason: input.reason,
            evidenceRef: input.evidenceRef,
          });
          await ledger.flushOutbox();
          return res;
        },
      }),
    );

    const resolveOpForCaller = (
      input: { readonly session?: z.output<typeof SessionRefInput>; readonly operation: string },
      caller: Caller,
    ) => {
      const ref = input.session === undefined ? undefined : refOf(input.session);
      const row =
        ref !== undefined
          ? ledger.findOperationForHandle(ref, input.operation)
          : ledger.getOperation(input.operation);
      if (row === undefined) {
        throw new CallError({ code: "NOT_FOUND", retryable: false, message: `operation "${input.operation}" not found` });
      }
      if (!isOwnerCaller(caller) && caller.kind !== "handler") {
        const actor = actorKeyOf(caller);
        const run = callerRunOf(caller);
        const ownsOp = row.actor === actor || (run !== undefined && row.run === run);
        const controls = row.session !== null && canControlSession(row.session as SessionRef, caller);
        if (!ownsOp && !controls) {
          throw new CallError({ code: "FORBIDDEN", retryable: false, message: `caller cannot access operation "${input.operation}"` });
        }
      }
      return row;
    };

    api.action(
      action(sessionOperationGet, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input, ctx) => {
          const row = resolveOpForCaller(input, ctx.caller);
          const handle =
            row.session === null
              ? undefined
              : { session: row.session, operation: row.clientKey.includes("\0") ? row.clientKey.split("\0")[1]! : row.op };
          return {
            operation: row.op,
            revision: row.rev,
            state: row.state as z.output<typeof OperationStateSchema>,
            attempt: row.attempt,
            ...(row.due === null ? {} : { due: row.due }),
            ...(row.reason === null ? {} : { reason: row.reason }),
            ...(handle === undefined ? {} : { handle }),
          };
        },
      }),
    );

    api.action(
      action(sessionOperationCancel, {
        recovery: "repeat",
        effect: "write",
        world: "local",
        run: async (input, ctx) => {
          const row = resolveOpForCaller(input, ctx.caller);
          const res = ledger.cancel(row.op, actorKeyOf(ctx.caller), input.reason);
          if (res.state === "cancelling" && row.session !== null) {
            const ref = row.session as SessionRef;
            const id = sessionOf(ref);
            const control = bindings.find((b) => b.instance.id === id.harness)?.control;
            if (control !== undefined && instanceOf(bindings, id.harness).sides.control?.interrupt === true) {
              await control.interrupt(id).catch(() => undefined);
            }
            ledger.confirmCancelled(row.op, input.reason);
            await ledger.flushOutbox();
            return { state: "cancelled" as const };
          }
          await ledger.flushOutbox();
          return { state: res.state };
        },
      }),
    );

    api.action(
      action(sessionOperationResolve, {
        recovery: "repeat-with-key",
        effect: "write",
        world: "niwa",
        run: async (input, ctx) => {
          requireOwnerControl(ctx.caller, sessionOperationResolve.name);
          const res = ledger.resolveUncertain({
            actor: actorKeyOf(ctx.caller),
            operation: input.operation,
            key: input.key,
            reason: input.reason,
            expectedRev: input.expectedRev,
            evidenceRef: input.evidenceRef,
            decision: input.decision,
          });
          await ledger.flushOutbox();
          return res;
        },
      }),
    );

    // Internal workflow runner port (`session.operation.{prepare,inspect,stop}` — never MCP-visible).
    const resolvePreparedRoute = (actionNameStr: string, rawInput: unknown): { route: RouteSnapshot; session?: SessionRef } => {
      const obj = (typeof rawInput === "object" && rawInput !== null ? rawInput : {}) as Record<string, unknown>;
      if (actionNameStr === sessionStart.name) {
        const harness = typeof obj.harness === "string" ? obj.harness : "";
        const model = typeof obj.model === "string" ? obj.model : undefined;
        const binding = bindings.find((b) => b.instance.id === harness);
        return { route: quotaPolicy.resolve(harness, model, binding?.instance.model) };
      }
      // A composite ask names the harness of the session it will start: the session exists only
      // once the operation is admitted, so the route is the harness's, not a session's. What the
      // start will ask for — its harness and model — is what the admission is weighed against.
      if (obj.session === undefined && typeof obj.harness === "string" && obj.harness.length > 0) {
        const start = (typeof obj.start === "object" && obj.start !== null ? obj.start : {}) as Record<string, unknown>;
        const model = typeof start.model === "string" ? start.model : typeof obj.model === "string" ? obj.model : undefined;
        const binding = bindings.find((b) => b.instance.id === obj.harness);
        return { route: quotaPolicy.resolve(obj.harness, model, binding?.instance.model) };
      }
      const ref = refOf(obj.session as z.output<typeof SessionRefInput>);
      const id = sessionOf(ref);
      const binding = bindings.find((b) => b.instance.id === id.harness);
      return {
        session: ref,
        route: quotaPolicy.resolve(id.harness, routeModelOf(ref), binding?.instance.model),
      };
    };

    api.action(
      action(sessionOperationPrepare, {
        recovery: "repeat",
        effect: "write",
        world: "niwa",
        run: async (input, ctx) => {
          requireInternalRunner(ctx.caller, sessionOperationPrepare.name);
          const start = input.action === sessionStart.name ? resolveStart(sessionStart.input.parse(input.input)) : undefined;
          const payload = start ?? input.input;
          const grantTarget = start?.harness ?? input.grantTarget;
          const { route, session } = resolvePreparedRoute(input.action, payload);
          const actor = input.run !== undefined ? `run:${input.run}` : actorKeyOf(ctx.caller);
          const enqueued = ledger.enqueue({
            op: input.op,
            actor,
            clientKey: input.op,
            digest: input.digest,
            action: input.action,
            inputPayload: payload,
            grantRef: actor,
            originKind: input.originKind ?? (input.run !== undefined ? "workflow" : "host"),
            ...(input.originLabel === undefined ? {} : { originLabel: input.originLabel }),
            untilMilestone: input.until,
            ...(input.run === undefined ? {} : { run: input.run }),
            ...(input.step === undefined ? {} : { step: input.step }),
            ...(session === undefined ? {} : { session }),
            route,
            ...(input.deadline === undefined ? {} : { deadline: input.deadline }),
            policy: {
              driverMode: "background",
              autoRetry: true,
              ...(input.grantAction === undefined ? {} : { grantAction: input.grantAction }),
              ...(grantTarget === undefined ? {} : { grantTarget }),
            },
          });
          await ledger.flushOutbox();
          return {
            op: enqueued.op,
            state: enqueued.state,
            ready: enqueued.readyMilestone !== undefined,
            ...(enqueued.readyMilestone === undefined
              ? {}
              : {
                  milestone: enqueued.readyMilestone.milestone,
                  resultRef: enqueued.readyMilestone.resultRef,
                }),
            digest: enqueued.readyMilestone?.digest ?? input.digest,
          };
        },
      }),
    );

    api.action(
      action(sessionOperationInspect, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: async (input, ctx) => {
          requireInternalRunner(ctx.caller, sessionOperationInspect.name);
          return ledger.inspect(input.op, input.until, input.ack === true);
        },
      }),
    );

    api.action(
      action(sessionOperationStop, {
        recovery: "repeat",
        effect: "write",
        world: "local",
        run: async (input, ctx) => {
          requireInternalRunner(ctx.caller, sessionOperationStop.name);
          const actor = input.run !== undefined ? `run:${input.run}` : actorKeyOf(ctx.caller);
          const targets = [...new Set([input.op, ...(input.ops ?? [])])];
          const rows = new Map<string, ReturnType<typeof ledger.getOperation>>();
          for (const op of targets) {
            const row = ledger.getOperation(op);
            rows.set(op, row);
            if (row !== undefined && input.run !== undefined && row.run !== null && row.run !== input.run) {
              throw new CallError({ code: "FORBIDDEN", retryable: false, message: `operation "${op}" does not belong to run "${input.run}"` });
            }
          }
          // Nothing that is still queued may be handed the slot a stopped operation gives back, so
          // every operation waiting for admission is cancelled before any running one is released.
          // Within each half the order of the caller is kept.
          const queued = targets.filter((op) => {
            const state = rows.get(op)?.state;
            return state !== "dispatching" && state !== "running" && state !== "cancelling";
          });
          const live = targets.filter((op) => !queued.includes(op));
          let result: { state: z.output<typeof OperationStateSchema>; stopped: boolean } = {
            state: "cancelled",
            stopped: true,
          };
          for (const op of [...queued, ...live]) {
            const res = ledger.cancel(op, actor, input.reason);
            if (op === input.op) result = { state: res.state, stopped: res.stopped };
            if (res.state !== "cancelling") continue;
            const ref = rows.get(op)?.session;
            if (ref == null) continue;
            const id = sessionOf(ref as SessionRef);
            const control = bindings.find((b) => b.instance.id === id.harness)?.control;
            if (control !== undefined && instanceOf(bindings, id.harness).sides.control?.interrupt === true) {
              await control.interrupt(id).catch(() => undefined);
            }
            ledger.confirmCancelled(op, input.reason);
            // The operation is cancelled now, whatever it was a moment ago: the caller reads the
            // state of the stop it asked for, not the state it passed through.
            if (op === input.op) result = { state: "cancelled", stopped: true };
          }
          await ledger.flushOutbox();
          return { op: input.op, state: result.state, stopped: result.stopped };
        },
      }),
    );

    // Internal migration port for `@niwa-labs/retry` v1 `retry_pending` adoption (Section 7.2).
    api.action(
      action(sessionRetryAdopt, {
        recovery: "repeat",
        effect: "write",
        world: "niwa",
        run: async (input, ctx) => {
          requireInternalRunner(ctx.caller, sessionRetryAdopt.name);
          const adopted: string[] = [];
          const skipped: Array<{
            key: string;
            reason: "already-accepted" | "superseded" | "cancelled" | "stopped" | "ambiguous" | "not-found";
          }> = [];
          for (const entry of input.entries) {
            const ref = entry.session;
            const scheduled = retryRows(ref).find((r) => r.operation === entry.operation);
            if (scheduled === undefined) {
              skipped.push({ key: entry.key, reason: "not-found" });
              continue;
            }
            if (retryCancelled(ref, scheduled.logicalTurn) || ended(ref)) {
              skipped.push({ key: entry.key, reason: "cancelled" });
              continue;
            }
            if (retryStopped(scheduled) !== undefined) {
              skipped.push({ key: entry.key, reason: "stopped" });
              continue;
            }
            const priorSend = inputOf(ref, entry.operation);
            if (priorSend?.outcome?.status === "accepted") {
              skipped.push({ key: entry.key, reason: "already-accepted" });
              continue;
            }
            if (priorSend !== undefined) {
              skipped.push({ key: entry.key, reason: "ambiguous" });
              continue;
            }
            const newer =
              (api.journal?.()?.find({ type: SessionTurnStarted.name, field: "session", equals: ref }) ?? []).some(
                (row) => SessionTurnStarted.schema.parse(row.data).turn > scheduled.previousTurn,
              ) || acceptedTurns(ref).some(({ turn }) => turn > scheduled.previousTurn);
            if (newer) {
              skipped.push({ key: entry.key, reason: "superseded" });
              continue;
            }
            const id = sessionOf(ref);
            const binding = bindings.find((b) => b.instance.id === id.harness);
            const route = quotaPolicy.resolve(id.harness, routeModelOf(ref), binding?.instance.model);
            const track = trackedTurn(ref, scheduled.previousTurn);
            const dueAt = entry.dueAt ?? scheduled.dueAt;
            const opId = `adopt:${createHash("sha256").update(stableJson([ref, entry.operation])).digest("hex").slice(0, 24)}`;
            const digest = createHash("sha256").update(stableJson([ref, entry.operation, scheduled.logicalTurn, scheduled.attempt])).digest("hex");
            const enqueued = ledger.enqueue({
              op: opId,
              actor: "host",
              clientKey: `adopt:${ref}:${entry.operation}`,
              digest,
              action: sessionSend.name,
              inputPayload: {
                kind: "send-retry",
                session: ref,
                message: "Continue from previous interrupted attempt",
                ...(track?.schema === undefined ? {} : { schema: track.schema }),
                ...(track?.retry === undefined ? {} : { effects: [track.retry] }),
              },
              grantRef: "host",
              originKind: "host",
              session: ref,
              route,
              policy: {
                driverMode: "background",
                ...(track?.retry === undefined ? {} : { effect: track.retry }),
                autoRetry: true,
              },
            });
            // If dueAt is in the future, move the newly adopted op into `retry_due` preserving exact dueAt!
            if (dueAt > retryNow() && api.db.open && !enqueued.existing) {
              api.db.transaction((tx) => {
                tx.client
                  .update(sessionOperationTable)
                  .set({ state: "retry_due", phase: "waiting-retry", due: dueAt, attempt: scheduled.attempt - 1 })
                  .where(eq(sessionOperationTable.op, opId))
                  .run();
                tx.sqlite.query("DELETE FROM session_queue WHERE op = ?").run(opId);
                tx.client
                  .insert(sessionRetryPlanTable)
                  .values({
                    op: opId,
                    failedAttempt: Math.max(1, scheduled.attempt - 1),
                    class: "rate-limit",
                    ordinal: scheduled.attempt - 1,
                    disposition: "retry_resend",
                    evidenceRef: `adopt:${entry.key}`,
                    resumeRef: null,
                    observedAt: retryNow(),
                    jitterMs: 0,
                    floorMs: dueAt,
                    localDue: dueAt,
                    scopeGenerations: "{}",
                    state: "scheduled",
                    nextAttempt: null,
                  })
                  .onConflictDoNothing()
                  .run();
              });
              ledger.drain();
            }
            adopted.push(entry.key);
          }
          await ledger.flushOutbox();
          return { adopted, skipped };
        },
      }),
    );
  }, { version: "1", summary: "Discover harnesses, models, and boxes (session.overview); start, control, read, and search agent sessions" });

  return Object.assign(made, { bind, events, pool: poolView });
}

/** How many times a question whose answer did not pass its schema is asked again. */
const ASK_RETRIES = 3;

/** The sessions plugin: a plugin that also exposes caller binding, the live event bus, and the host process pool. */
export type SessionsPlugin = Plugin & {
  bind(fallback?: CallerBinding): CallerBinding;
  /** Ephemeral in-memory live event subscription bus across all followed sessions (never persisted to `journal.db`). */
  readonly events: SessionEventBus;
  /** Read/eviction view of the host-owned session process pool. */
  readonly pool: SessionProcessPoolView;
};

/** What the sandbox reports of a box, as the funnel hears it before the process starts. */
type SandboxManifestOf = Parameters<Parameters<typeof onBoxManifest>[0]>[0]["manifest"];

/** What a start or a resume launches with: its tools, and its box with the plan it was resolved from. */
interface Launch {
  readonly tools: ToolAllowance | undefined;
  /** How the harness's own sandbox and approvals sit in the launch, as its kind resolved them. */
  readonly posture: Posture;
  readonly boxed?: BoxedLaunch;
}

interface BoxedLaunch {
  readonly box: BoxRequest;
  readonly plan: BoxPlan;
  /** The rules of the caller's grant the box took. */
  readonly rules: readonly string[];
  /** The box's own temp directory: `TMPDIR` of the process. */
  readonly temp: string;
  /** The posture the manifest records. */
  readonly posture: Posture;
}

/** What a request asks for besides the niwa actions: its `tool:` rules are for the launch. */
function callsOf(input: VisibleActionsInput | undefined): VisibleActionsInput | undefined {
  if (input?.actions === undefined) return input;
  return { ...input, actions: input.actions.filter((spec) => rule(spec).verb === "call" && !isLaunchRule(spec)) };
}

/** The installations the plugin may read from and start sessions on, with their sides. */
function resolveBindings(options: SessionsOptions): HarnessBinding[] {
  const { harnesses } = options;
  if (harnesses instanceof HarnessInstanceRegistry) return harnesses.bindings();
  const bindings = [...(harnesses ?? [])];
  const seen = new Set<string>();
  for (const { instance } of bindings) {
    // Two bindings under one id would be one installation with two sets of sides.
    if (seen.has(instance.id)) throw new Error(`harness instance "${instance.id}" is bound twice`);
    seen.add(instance.id);
  }
  return bindings;
}

/** The options block a session was started with, as a control side is given it again. */
function blocksOfSession(started: { readonly options?: OptionBlocks } | undefined): { blocks?: OptionBlocks } {
  return started?.options === undefined ? {} : { blocks: started.options };
}

/** The options block the kind of a harness takes, when it declares one. */
function optionsOf(bindings: readonly HarnessBinding[], harness: string): KindOptions | undefined {
  return bindings.find((binding) => binding.instance.id === harness)?.options;
}

/** An ability of the control side, as an installation declares it. */
type ControlAbility = "start" | "resume" | "send" | "interrupt" | "ask" | "compact" | "fork";

/** The installation of a harness, as the bindings know it. */
function instanceOf(bindings: readonly HarnessBinding[], harness: string): Harness {
  const found = bindings.find((binding) => binding.instance.id === harness);
  if (found === undefined) throw new Error(`harness "${harness}" is not known`);
  return found.instance;
}

/**
 * The control side of a harness, once the installation has declared the ability.
 *
 * An undeclared ability is refused by name before anything is attempted. A declared one with no
 * code behind it is a wiring mistake, and is said as such.
 */
function controlFor(bindings: readonly HarnessBinding[], harness: string, ability: ControlAbility): SessionControl {
  const instance = instanceOf(bindings, harness);
  requireAbility(instance, "control", ability);
  const control = bindings.find((binding) => binding.instance.id === harness)?.control;
  if (control === undefined) throw new Error(`harness "${harness}" declares a control side but none is bound`);
  return control;
}

/**
 * The sessions the reading sides list, and the harnesses that could not be asked.
 *
 * A side without a reading side, or without the ability to list, is not asked and not blamed.
 * A side that fails is reported: the list is what is known, not proof that there is nothing more.
 */
async function listFromStorageGroups(
  groups: ReturnType<typeof groupReadableBindings>,
  cwd: string | undefined,
  limit?: number,
  index?: HistoryIndex,
): Promise<{
  groups: Array<{ group: ReturnType<typeof groupReadableBindings>[number]; items: SessionInfo[] }>;
  unreadable: { harness: string; reason: string }[];
}> {
  if (index !== undefined) {
    return await index.listStorageGroups(groups, {
      ...(cwd === undefined ? {} : { cwd }),
      ...(limit === undefined ? {} : { limit }),
    });
  }
  const filter =
    cwd === undefined && limit === undefined
      ? undefined
      : ({
          ...(cwd === undefined ? {} : { cwd }),
          ...(limit === undefined ? {} : { limit }),
        } as SessionFilter);
  const scanned = await Promise.all(
    groups.map(async (group) => {
      const items: SessionInfo[] = [];
      try {
        for await (const info of group.reader.reading!.list(filter)) {
          items.push(info);
          if (limit !== undefined && items.length >= limit) break;
        }
        return { group, items, error: undefined };
      } catch (error) {
        return {
          group,
          items,
          error: {
            harness: group.reader.instance.id,
            reason: error instanceof Error ? error.message : String(error),
          },
        };
      }
    }),
  );
  const unreadable: { harness: string; reason: string }[] = [];
  for (const result of scanned) {
    if (result.error !== undefined) unreadable.push(result.error);
  }
  return {
    groups: scanned.map(({ group, items }) => ({ group, items })),
    unreadable,
  };
}

async function listFromSides(
  bindings: readonly HarnessBinding[],
  harness: string | undefined,
  cwd: string | undefined,
  limit?: number,
  index?: HistoryIndex,
): Promise<{ listed: SessionInfo[]; unreadable: { harness: string; reason: string }[] }> {
  const listed: SessionInfo[] = [];
  const unreadable: { harness: string; reason: string }[] = [];
  const selected = bindings.filter(
    (binding) =>
      (harness === undefined || binding.instance.id === harness) &&
      binding.reading !== undefined &&
      supports(binding.instance, "reading", "list"),
  );
  const filter =
    cwd === undefined && limit === undefined
      ? undefined
      : ({
          ...(cwd === undefined ? {} : { cwd }),
          ...(limit === undefined ? {} : { limit }),
        } as SessionFilter);
  const results = await Promise.all(
    selected.map(async (binding) => {
      const items: SessionInfo[] = [];
      try {
        if (index !== undefined) {
          const cached = await index.listForBinding(
            binding,
            {
              ...(cwd === undefined ? {} : { cwd }),
              ...(limit === undefined ? {} : { limit }),
            },
            binding.instance.id,
          );
          items.push(...cached);
        } else {
          for await (const info of binding.reading!.list(filter)) {
            items.push(info);
            if (limit !== undefined && items.length >= limit) break;
          }
        }
        return { items, error: undefined };
      } catch (error) {
        return {
          items,
          error: {
            harness: binding.instance.id,
            reason: error instanceof Error ? error.message : String(error),
          },
        };
      }
    }),
  );
  for (const result of results) {
    listed.push(...result.items);
    if (result.error !== undefined) unreadable.push(result.error);
  }
  return { listed, unreadable };
}

export { SessionCatalog } from "./catalog.ts";
export {
  sessionsTable,
  sessionTurnsTable,
  sessionMarksTable,
  sessionBelongingsTable,
  sessionMessageStateTable,
  sessionMessagesTable,
  SESSIONS_MIGRATIONS,
} from "./db.ts";
export { SessionRefusal } from "./refusal.ts";
export { REVERSE_QUESTION, REVERSE_TYPES, ReverseIdSchema, SessionReverseAnswered, SessionReverseAsked, SessionReverseCancelled } from "./reverse.ts";
export type { ReverseId } from "./reverse.ts";
export { heldRule, isLaunchRule, toolsOfGrant } from "./box.ts";
export type { Belonging, SessionEntry } from "./catalog.ts";
export { NiwaSessionIdSchema, SessionRefSchema, sessionOf, sessionRef } from "./identity.ts";
export type { NiwaSessionId, SessionRef } from "./identity.ts";
export { lifeOf } from "./life.ts";
export type { LifeState } from "./life.ts";
export {
  SESSION_TYPES,
  BelongingSource,
  SessionCompacted,
  SessionForked,
  SessionActivity,
  SessionAdmissionChanged,
  SessionAdvisor,
  SessionAskStarted,
  SessionBelongs,
  SessionBoxManifest,
  SessionDetached,
  SessionDispatchDue,
  SessionEnded,
  SessionGoal,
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
  SessionStartFailed,
  SessionStartUnsent,
  SessionStarted,
  SessionSubagent,
  SessionToolDelta,
  SessionTransferred,
  SessionTurnEnded,
  SessionTurnResult,
  SessionTurnSettled,
  SessionTurnStarted,
  SessionUnknownVariant,
  sameAddress,
  SESSION_SEND,
  DeliveryReceiptSchema,
} from "./records.ts";
export type { DeliveryReceipt, SessionSendInput, SessionSendOutput } from "./records.ts";
export {
  DEFAULT_BURST_BASE_MS,
  DEFAULT_BURST_MAX_MS,
  QuotaConfigError,
  QuotaPolicy,
  QuotaRouteError,
  capScopeId,
  harnessScopeId,
  laneScopeId,
  modelFamilyOf,
  poolScopeId,
  smoothingScopeId,
} from "./quota.ts";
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
  RetryEffectSchema,
  SESSION_RETRY,
  SessionRetryCancelled,
  SessionRetryScheduled,
  SessionRetryStopped,
  TurnEffectsSchema,
  sessionRetryAdopt,
  sessionRetryContinue,
} from "./retry.ts";
export type { SessionRetryContext, SessionRetryDecision, SessionRetryProvider } from "./retry.ts";
export {
  PendingTurnAsks,
  SUBMIT_ANSWER_ACTION,
  askNonNative,
  formatAskPrompt,
  submitAnswerAction,
} from "./ask.ts";
export type { OpenAskQuestion, PendingAskHandle, PendingAskSummary } from "./ask.ts";
export type { LedgerChangeEvent } from "./operations.ts";
export {
  POOLS_OPERATIONS_SOURCE_ID,
  POOLS_SCOPES_SOURCE_ID,
  SESSIONS_QUESTIONS_SOURCE_ID,
  SESSIONS_SOURCE_ID,
  createSessionsSurface,
  operationDecisionKey,
  poolRows,
  questionDecisionKey,
  sessionsUiModule,
} from "./surface.ts";
export type {
  PoolOperationSafeRow,
  PoolOperationSurfaceRow,
  PoolScopeSafeRow,
  PoolScopeSurfaceRow,
  SessionQuestionSafeRow,
  SessionQuestionSurfaceRow,
  SessionSafeRow,
  SessionSurfaceRow,
  SessionsSurfaceBundle,
  SessionsSurfaceDeps,
} from "./surface.ts";
export { sessionPreflight } from "./preflight.ts";
export type { PreflightContext, PreflightFailure, SessionPreflightCheck, SessionPreflightOptions } from "./preflight.ts";
export { PromptInputSchema, promptFrom } from "./prompt.ts";
export { VisibleActionsInputSchema, visibleActionsOf } from "./visible.ts";
export {
  BoxProfileSummarySchema,
  sessionAsk,
  sessionAskAndWait,
  sessionBoxProfiles,
  sessionDelegationGet,
  sessionDelegationMessage,
  sessionDelegationStop,
  sessionDelegationTranscript,
  sessionTurn,
  sessionTurnSend,
  sessionTurnSubmit,
  sessionTurnWait,
  sessionTurnWaitMany,
  sessionPoolList,
  sessionPoolResolve,
  sessionPoolSummary,
  sessionPoolOperations,
  sessionPoolProbe,
  sessionPoolRelease,
  sessionOperationGet,
  sessionOperationCancel,
  sessionOperationResolve,
  sessionOperationPrepare,
  sessionOperationInspect,
  sessionOperationStop,
  POOL_LIST_DEFAULT,
  POOL_LIST_MAX,
  POOL_OPERATIONS_DEFAULT,
  POOL_OPERATIONS_MAX,
  POOL_REFRESH_RECORD_TYPES,
  OperationInspectResultSchema,
  OperationMilestoneSchema,
  OperationResolveDecisionSchema,
  OperationRowSchema,
  OperationStateSchema,
  OriginKindSchema,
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
  ToolDeltaCoverageSchema,
  ToolDeltaEntrySchema,
  ToolDeltaRoundSchema,
  SessionTurnHandle,
  TurnSettledResult,
  TurnWaitRequestSchema,
  sessionBelong,
  sessionCompact,
  sessionFork,
  sessionGet,
  sessionGoalClear,
  sessionGoalCreate,
  sessionGoalGet,
  sessionGoalPatch,
  sessionEnd,
  sessionHandoff,
  sessionInterrupt,
  sessionList,
  sessionMessageSend,
  sessionMessageStatus,
  sessionMessageTarget,
  SessionMessageSchema,
  SessionMessageSendInputSchema,
  SessionMessageStatusInputSchema,
  SessionMessageStatusSchema,
  SessionMessageTargetInputSchema,
  SessionMessageTargetOutputSchema,
  sessionOpenQuestions,
  sessionOverview,
  sessionRead,
  sessionResume,
  sessionSleep,
  sessionReopen,
  harnessGet,
  harnessList,
  harnessModels,
  harnessModelsRefresh,
  sessionRunning,
  sessionSearch,
  sessionSend,
  sessionStart,
} from "./actions.ts";
export {
  GoalCapabilitiesSchema,
  GoalCommandCheckSchema,
  GoalCreateOptionsSchema,
  GoalCreateSchema,
  GoalExecutionWaitReasonSchema,
  GoalExecutionWaitSchema,
  GoalLastVerificationSchema,
  GoalPatchOptionsSchema,
  GoalPatchSchema,
  GoalPromptSchema,
  GoalRequestSchema,
  GoalSchema,
  GoalStatusReasonSchema,
  GoalStatusSchema,
  GoalVerificationModeSchema,
  GoalVerificationSchema,
} from "./contracts.ts";
export type {
  Goal,
  GoalCapabilities,
  GoalCommandCheck,
  GoalCreateInput,
  GoalCreateOptions,
  GoalExecutionWait,
  GoalExecutionWaitReason,
  GoalLastVerification,
  GoalPatchInput,
  GoalPatchOptions,
  GoalPrompt,
  GoalRequest,
  GoalStatus,
  GoalStatusReason,
  GoalVerification,
  GoalVerificationMode,
} from "./contracts.ts";
export {
  GoalProjectionSchema,
  exactCallRule,
  foldGoal,
  goalEpochOf,
  goalHoldsProcess,
  goalOf,
  goalReplaces,
  holdsExactCall,
  isGoalOperator,
  nextGoalProjection,
  snapshotEpoch,
} from "./goal.ts";
export type { GoalCandidate, GoalProjection, GoalRecordRow, GoalSnapshot } from "./goal.ts";

export {
  HARNESS_DISCOVER_ACTION,
  HarnessDiscoverOutputSchema,
  HarnessProposed,
  harnessDiscover,
  harnessDiscovery,
  proposalIdOf,
} from "./discover.ts";
export type { HarnessDiscoveryOptions, HarnessDiscoverOutput } from "./discover.ts";
export {
  HARNESS_CONFIRM_QUESTION,
  HarnessConfirmAnswerSchema,
  HarnessConfirmed,
  harnessConfirm,
} from "./confirm.ts";
export type { HarnessConfirmAnswer, HarnessConfirmOptions } from "./confirm.ts";
export { harnessSupport, harnessSupports } from "./support.ts";
export {
  Compacted,
  InsertReportOutputSchema,
  NestedSpawned,
  OpenedByHand,
  PERMISSION_QUESTION,
  PermissionAsked,
  SessionEndedByHarness,
  insertPlugin,
} from "./insert-plugin.ts";
export type { InsertPluginOptions, InsertReportOutput } from "./insert-plugin.ts";
export { PermissionIdSchema, PermissionRouter, permissionId } from "./insert-routing.ts";
export type { PermissionId } from "./insert-routing.ts";

export { EnvironmentPhase, EnvironmentSnapshot, SESSION_ENVIRONMENT_CONTEXT, SessionEnvironmentInput, SessionEnvironmentPrepared, SessionEnvironmentReady } from "./environment.ts";
export type { EnvironmentContextOptions, EnvironmentContextProvider, EnvironmentSection, PrepareInput } from "./environment.ts";

export { DEFAULT_IDLE_TIMEOUT_MS, SessionProcessPool } from "./pool.ts";
export type { PoolEntrySnapshot, PoolRegisterInput, SessionPoolDeps, SessionPoolOptions, SessionProcessPoolView } from "./pool.ts";
export type { TurnWaitRequest } from "./actions.ts";
export { SessionHandle, attachSession, openSession } from "./handle.ts";
export type { OpenedSessionHandle, SessionCaller, SessionHandleInfo, SessionTurnOptions } from "./handle.ts";
export { DEFAULT_STREAM_HIGH_WATER_MARK, SessionEventBus } from "./events.ts";
export type { LiveSessionEvent, SessionEventFilter, SessionEventListener, SessionEventStream, SessionEventStreamOptions } from "./events.ts";
export {
  SessionBeforeResume,
  SessionBeforeStart,
  SessionEventObserved,
  SessionEventObservedPayloadSchema,
  SessionLaunchObserved,
  SignalCallerSchema,
} from "./signals.ts";
export type { SessionEventObservedPayload, SignalCaller, SessionLaunchObservedPayload } from "./signals.ts";
