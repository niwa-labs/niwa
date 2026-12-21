/**
 * The shared ACP control side for MiniMax Code (`mcode`) and its fork (`ncode`).
 *
 * It speaks ACP — the Agent Client Protocol — over the child's stdin/stdout: a JSON-RPC
 * conversation with `mcode acp` / `ncode acp`. It never scrapes stdout: the protocol names the
 * session, the turns and the answers, and everything below is read off it.
 *
 * It owns every child it starts, each in its own process group, and stops them itself: an
 * in-protocol `session/cancel`, then SIGTERM to the group, then SIGKILL.
 */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { z } from "zod";

import { assertNever, NotSent, optionalJsonOf, timestamp } from "@niwa-labs/core";
import type { Answer, Question } from "@niwa-labs/core";
import {
  AskAnswerValidationError,
  DEFAULT_TURN_TIMEOUT_MS,
  HarnessIdSchema,
  InputNotSent,
  InputPossiblySent,
  LifeEventHub,
  SystemAppendStore,
  Unavailable,
  Unsupported,
  VariantNameSchema,
  describeToolsMode,
  deliveredFailure,
  modeOf,
  modelName,
  rawJson,
  readBoundedImageFile,
  requireAttachments,
  requireLaunch,
  sessionId as makeSessionId,
  turnFailure,
  unknownVariantSigns,
} from "@niwa-labs/harness";
import type {
  AskAnswer,
  AskOptions,
  AttachmentCapabilities,
  DelegationControl,
  DeliveryReceipt,
  Dispatch,
  GoalControl,
  HarnessId,
  HarnessModel,
  LaunchCapabilities,
  LifeEvent,
  McpServerSpec,
  ModelName,
  PermissionMark,
  Prompt,
  PromptAttachment,
  ProtocolName,
  ResumeOptions,
  ReverseHandler,
  SendOptions,
  SessionControl,
  SessionId,
  SessionMode,
  SessionState,
  StartOptions,
  StartedSession,
  ToolsMode,
  TurnFailure,
  TurnOutcome,
  TurnUsage,
  VisibleActions,
} from "@niwa-labs/harness";
import { LIVE_PROCESS_REFUSAL, signalProcessGroup, spawnAgent, stopProcessGroup } from "@niwa-labs/sandbox";
import type { AgentProcess } from "@niwa-labs/sandbox";

import {
  ACP_AUTH_REQUIRED,
  acpRpcFailure,
  acpSettledStopReason,
  acpStopFailure,
  acpToolCategory,
  acpVariant,
  attachStdioAcp,
  readVariant,
} from "@niwa-labs/acp";
import type {
  AcpClient,
  AgentNotification,
  AgentRequest,
  RequestId,
  RpcOutcome,
  StdioAcpWire,
  UnknownVariant,
} from "@niwa-labs/acp";

import {
  MCODE_BUILTIN_MODELS,
  mapAdvertisedMinimaxModels,
  readMinimaxConfigModels,
} from "./models.ts";
import { homeOfProfile } from "./paths.ts";
import { resolvePersistedWorkspaceDir } from "./reading.ts";
import { formFields, formSteps, isQuestionnaire, permissionAsk } from "./reverse.ts";
import { mcodeToolShape } from "./tools.ts";
import {
  Acp,
  DELEGATION_GET,
  DELEGATION_MESSAGE,
  DELEGATION_STOP,
  DELEGATION_TRANSCRIPT,
  DelegationGetResult as DelegationGetResultSchema,
  DelegationMessageResult as DelegationMessageResultSchema,
  DelegationStopResult as DelegationStopResultSchema,
  DelegationTranscriptResult as DelegationTranscriptResultSchema,
  EXTENSIONS_META,
  GOAL_CAPABILITIES_META,
  GOAL_CLEAR,
  GOAL_CREATE,
  GOAL_GET,
  GOAL_PATCH,
  GOAL_PROMPT_META,
  GOAL_PROMPT_META_ALIAS,
  GoalClearResultSchema,
  GoalCreateOptionsSchema,
  GoalGetResultSchema,
  GoalPatchOptionsSchema,
  GoalPromptSchema,
  GoalResultSchema,
  MCODE_ACP_PROTOCOL,
  MODEL_META,
  McodeAgentNotification,
  McodeAgentRequest,
  McodeInitializeMeta,
  McodeSetModelResponse as McodeSetModelResponseSchema,
  SESSION_SET_MODEL,
  SetSessionModelParams,
  THINKING_EFFORT_CONFIG_ID,
  delegationGetParams,
  delegationMessageParams,
  delegationStopParams,
  delegationTranscriptParams,
  goalCapabilitiesOf,
  goalClearParams,
  goalCreateParams,
  goalGetParams,
  goalPatchParams,
  informationalMetaOf,
  isThinkingEffortSuppressed,
  mcodeTurnUsage,
  parseMcodePromptResponse,
  parseGoalSnapshot,
  parseModelSelector,
  parseSessionModelCatalog,
  parseSessionModels,
  resolveModelSelection,
  shouldPreserveBufferedEffort,
} from "./protocol.ts";
import type {
  AdvertisedModelOption,
  DelegationGetResult,
  DelegationMessageResult,
  DelegationStopResult,
  DelegationTranscriptResult,
  Goal,
  GoalCapabilities,
  GoalClearResult,
  GoalCreateOptions,
  GoalGetResult,
  GoalPatchOptions,
  GoalPrompt,
  GoalResult,
  McodeModelMeta,
  McodePermissionMode,
  McodePromptUsage,
  McodeSessionModels,
  McodeSetModelResponse,
  McodeTurnMeta,
} from "./protocol.ts";

/**
 * What a MiniMax Code / Ncode session takes at launch: a model and the `thinkingEffort` option,
 * set on the session, and the `permissionMode` option for a working mode.
 */
export const MCODE_LAUNCH: LaunchCapabilities = {
  model: true,
  effort: ["default", "off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
  modes: ["ask", "auto", "full"],
};

/** Multimodal prompt/send attachments MiniMax Code ACP supports (`image` via ACP `ImageContent` blocks). */
export const MCODE_ATTACHMENTS: AttachmentCapabilities = { image: true, file: false };

function buildPromptBlocks(
  text: string,
  attachments?: readonly Record<string, unknown>[],
): Array<Record<string, unknown>> {
  const extra = attachments ?? [];
  if (extra.length === 0) return [{ type: "text", text }];
  return text.length > 0 ? [{ type: "text", text }, ...extra] : [...extra];
}

/** The `permissionMode` of an mcode/ncode session for each working mode. */
const PERMISSION_MODES = {
  ask: "default",
  auto: "auto",
  full: "bypassPermissions",
} as const satisfies Record<SessionMode, McodePermissionMode>;

/** The default upstream binary when the caller names none: a bare name, resolved through PATH. */
export const DEFAULT_BINARY = "mcode";

export interface McodeControlOptions {
  /** The harness instance id: half of a session's identity. */
  readonly harness: string;
  /** The binary; a bare name is resolved through PATH (`mcode` by default). */
  readonly binary?: string;
  /** The working mode of sessions, when the caller does not choose one per start. */
  readonly mode?: SessionMode;
  /**
   * What happens when a tool asks for permission, in a mode that can ask. `"allow"` (the default)
   * grants every request, `"deny"` refuses every request. A function answers each request itself;
   * a function that throws denies.
   */
  readonly permissions?: PermissionPolicy;
  /** The model, when the caller does not choose one per start. */
  readonly model?: string;
  /** The thinking effort, when the caller does not choose one per start. */
  readonly effort?: string;
  /** The directory the installation keeps its sessions in (`~/.minimax` by default). */
  readonly home?: string;
  /** How long one call (the handshake, a config option) waits, in milliseconds. */
  readonly callTimeoutMs?: number;
  /** How long the agent has to let a cancelled turn go, in milliseconds; the call timeout by default. */
  readonly cancelGraceMs?: number;
  /** How long a turn waits for its result, in milliseconds. */
  readonly turnTimeoutMs?: number;
  /** How long a graceful stop waits before the hard kill, in milliseconds. */
  readonly stopGraceMs?: number;
}

/** A tool the agent asks to use. */
export interface PermissionRequest {
  readonly tool: string;
  readonly input: unknown;
}

/** What to do with a permission request. */
export type PermissionDecision =
  | { readonly behavior: "allow" }
  | { readonly behavior: "deny"; readonly message?: string };

/** How permission requests are answered. */
export type PermissionPolicy =
  | "allow"
  | "deny"
  | ((request: PermissionRequest) => Promise<PermissionDecision>);

/** A `SessionControl` that can also stop what it started. */
export interface McodeSessionControl extends SessionControl {
  /** Live Session Goal control; every call refuses with Unsupported when the agent does not advertise it. */
  readonly goal: GoalControl;

  /** Stops a session and lets it go: the contract's release of one session. */
  close(id: SessionId): Promise<void>;

  /** Read the delegation tree snapshot of a running session (`mcode/session/delegation/get`). */
  delegationGet(id: SessionId): Promise<DelegationGetResult>;

  /** Stop the delegation tree or one targeted delegated subtree (`mcode/session/delegation/stop`). */
  delegationStop(id: SessionId, options?: { readonly targetSessionId?: string }): Promise<DelegationStopResult>;

  /** Send a live steer message to a running delegated subagent (`mcode/session/delegation/message`). */
  delegationMessage(
    id: SessionId,
    options: { readonly targetSessionId: string; readonly text: string; readonly clientRequestId?: string },
  ): Promise<DelegationMessageResult>;

  /** Read paginated ACP-projected history updates of a delegated subagent (`mcode/session/delegation/transcript`). */
  delegationTranscript(
    id: SessionId,
    options: { readonly targetSessionId: string; readonly limit?: number; readonly before?: string },
  ): Promise<DelegationTranscriptResult>;

  /** Switch the session's active model via `session/set_model` (works on lazy and materialized sessions). */
  setModel(id: SessionId, modelId: string): Promise<McodeSetModelResponse>;

  /** Latest `models` state advertised by the session (`currentModelId` and `availableModels`). */
  modelsOf(id: SessionId): McodeSessionModels | undefined;

  /** Models currently offered by this installation (live ACP catalog, cached, or `<home>/config.yaml` + built-ins). */
  listModels(): Promise<readonly HarnessModel[]>;

  /** Stops a session and the process it owns. */
  stop(id: SessionId): Promise<void>;
  /** Stops every process this control side started, including a start still in progress. */
  dispose(): Promise<void>;
}

/** A request that failed, and how far it got: only an `uncertain` one may have been done. */
export class RequestFailed extends Error {
  constructor(
    message: string,
    readonly dispatch: Dispatch,
  ) {
    super(message);
  }
}

/** An error the agent answered with, as JSON-RPC, and the code and structured data it came with. */
export class AgentRefusal extends RequestFailed {
  constructor(
    message: string,
    readonly code: number | undefined,
    dispatch: Dispatch,
    readonly data?: unknown,
  ) {
    super(message, dispatch);
  }
}

const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const DEFAULT_STOP_GRACE_MS = 5_000;
/** The most bytes one stdout line may hold. */
const MAX_LINE_BYTES = 16 * 1024 * 1024;
/** How much of stderr is kept to explain a death. */
const STDERR_TAIL_CHARS = 2_000;

/**
 * The extension gate.
 *
 * Without it mcode offers no steer, no queue, no goal and no delegation methods or
 * notifications (the extension version is read from the initialize reply's `_meta`).
 */
const EXTENSION_META = { [EXTENSIONS_META]: { version: 1, notifications: true } } as const;

/** Extension methods served only by the Ncode fork: used to distinguish upstream and fork binaries. */
const FORK_ONLY_METHODS: readonly string[] = ["mcode/session/turn_status", "session/history"];

/** Whether an initialize reply advertises a given extension method. */
export function servesExtensionMethod(reply: Record<string, unknown>, method: string): boolean {
  const meta = McodeInitializeMeta.safeParse(reply["_meta"]);
  return meta.success && meta.data[EXTENSIONS_META].methods.includes(method);
}

/** Whether an initialize reply came from Ncode (`"ncode"`), upstream (`"upstream"`), or neither. */
export function minimaxReplyIdentity(reply: Record<string, unknown>): "ncode" | "upstream" | undefined {
  const meta = McodeInitializeMeta.safeParse(reply["_meta"]);
  if (!meta.success) return undefined;
  const methods = meta.data[EXTENSIONS_META].methods;
  return FORK_ONLY_METHODS.some((method) => methods.includes(method)) ? "ncode" : "upstream";
}

/** Whether an initialize reply advertises the steer request. */
export function servesSteer(reply: Record<string, unknown>): boolean {
  return servesExtensionMethod(reply, "mcode/session/steer");
}

/**
 * Resolve a model selector to the ACP model ID sent in `session/set_model` / `configOptions`:
 * - Canonical format (`ncode 0.4.2` / `mcode 0.8.3`): `<providerId>/<modelId>` (or
 *   `<providerId>/<modelId>#<variant>` when a variant is specified or multiple variants exist).
 * - Legacy `m:<provider>:<model>:u|v:<variant>` inputs are decoded and matched against advertised
 *   options (or normalized to canonical format when no catalog is supplied).
 * - Short `<modelId>[#<variant>]` resolves when unambiguous and throws on multi-provider ambiguity.
 */
export function mcodeModelOptionValue(
  modelId: string,
  advertised?: readonly AdvertisedModelOption[],
): string {
  const resolved = resolveModelSelection(modelId, advertised);
  if (!resolved.ok) {
    throw new Error(resolved.error);
  }
  return resolved.modelId;
}

/**
 * The model an agent says a session runs: prefers `models.currentModelId`, falling back to the
 * current value of the `model` config option.
 */
function currentModelOf(configOptions: unknown): ModelName | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  for (const option of configOptions as Array<Record<string, unknown>>) {
    const current = option["currentValue"];
    if ((option["id"] === "model" || option["configId"] === "model") && typeof current === "string" && current !== "") {
      return modelName(current);
    }
  }
  return undefined;
}

function currentModelOfResponse(response: Record<string, unknown>): ModelName | undefined {
  const models = parseSessionModels(response);
  if (models !== undefined) return modelName(models.currentModelId);
  return currentModelOf(response["configOptions"]);
}

function modelMetaFromId(id: string): McodeModelMeta | undefined {
  const parsed = parseModelSelector(id);
  if (!parsed.ok || parsed.selector.providerId === "") return undefined;
  return {
    providerId: parsed.selector.providerId,
    modelId: parsed.selector.modelId,
    ...(parsed.selector.variant === undefined ? {} : { variant: parsed.selector.variant }),
  };
}

// ---------------------------------------------------------------------------
// The wire & dialect contract
// ---------------------------------------------------------------------------

/** Normalized update marks supplied by the dialect (upstream or fork). */
export interface MinimaxUpdateMarks {
  readonly informational: boolean;
  readonly permission?: PermissionMark;
  readonly compactionStage?: "preparing" | "installed" | "failed";
  readonly subscription?: {
    readonly status: "waiting" | "recovered" | "exhausted" | "cancelled";
    readonly nextRetryAtMs?: number;
  };
}

/** Resolved child launch parameters produced by the dialect. */
export interface MinimaxLaunchSpec {
  readonly program: string;
  readonly args: string[];
  readonly env: Record<string, string>;
  readonly niwaOnly: boolean;
  readonly ptc: boolean;
  readonly dialectState?: unknown;
}

/** Runtime helpers exposed to dialect hooks inside `createMinimaxAcpControl`. */
export interface MinimaxDialectHelpers {
  readonly turnTimeoutMs: number;
  readonly cancelGraceMs: number;
  readonly request: (
    session: MinimaxAcpSession,
    method: string,
    params: Record<string, unknown>,
    label: string,
  ) => Promise<Record<string, unknown>>;
  readonly unavailable: (ability: string, detail: string) => Unavailable;
  readonly sleep: (ms: number) => Promise<void>;
}

/** Dialect hooks separating published `mcode` from the `ncode` fork. */
export interface MinimaxAcpDialect {
  readonly protocol: ProtocolName;
  readonly defaultBinary: string;
  readonly harnessLabel: string;
  readonly artifactLabel: string;
  readonly stopMarkedAlways: boolean;
  readonly turnIdMetaKey?: string;
  readonly builtinModels?: readonly HarnessModel[];
  readonly checkTools: (
    harnessId: HarnessId,
    ability: string,
    visible: VisibleActions | undefined,
    tools?: ToolsMode,
  ) => void;
  readonly prepareLaunch: (
    harnessId: HarnessId,
    ability: "start" | "resume",
    binary: string,
    plan: Pick<StartOptions, "env" | "box" | "tools" | "systemAppend" | "blocks">,
    nativeId?: string,
  ) => MinimaxLaunchSpec;
  /**
   * Whether the dialect's CLI flags (e.g. Ncode `--mode <name>`) choose the session's default
   * model and thinking effort unless the caller explicitly passed `model` or `effort`.
   */
  readonly defersModelDefaults?: (
    ability: "start" | "resume",
    plan: Pick<StartOptions, "env" | "box" | "tools" | "systemAppend" | "blocks">,
    nativeId?: string,
  ) => boolean;
  readonly verifyInitialize: (
    harnessId: HarnessId,
    binary: string,
    ability: "start" | "resume",
    initialized: Record<string, unknown>,
    session: MinimaxAcpSession,
    tools: ToolsMode | undefined,
    requireIdle: boolean,
    helpers: MinimaxDialectHelpers,
  ) => void;
  readonly sessionOpenMeta?: (
    permissionMode: McodePermissionMode,
    tools: ToolsMode | undefined,
  ) => Record<string, unknown> | undefined;
  readonly mapSessionOpenError?: (error: unknown, method: string) => unknown;
  readonly afterSessionNamed?: (
    harnessId: HarnessId,
    session: MinimaxAcpSession,
    initialized: Record<string, unknown>,
    existing: string | undefined,
    tools: ToolsMode | undefined,
    requireIdle: boolean,
    helpers: MinimaxDialectHelpers,
  ) => Promise<void>;
  readonly afterHandshake?: (
    harnessId: HarnessId,
    ability: "start" | "resume",
    session: MinimaxAcpSession,
    tools: ToolsMode | undefined,
    servers: readonly McpServerSpec[] | undefined,
    requireIdle: boolean,
    helpers: MinimaxDialectHelpers,
  ) => Promise<void>;
  readonly checkLiveResume?: (
    harnessId: HarnessId,
    session: MinimaxAcpSession,
    resumeOptions: ResumeOptions | undefined,
  ) => void;
  readonly resolveColdResumeTools?: (
    harnessId: HarnessId,
    nativeId: string,
    resumeOptions: ResumeOptions | undefined,
  ) => ToolsMode | undefined;
  readonly rememberStart?: (nativeId: string, session: MinimaxAcpSession) => void;
  readonly clearRemembered?: () => void;
  readonly updateMarks: (update: Acp.SessionUpdate) => MinimaxUpdateMarks;
  readonly handlePromptError?: (
    session: MinimaxAcpSession,
    outcome: Extract<RpcOutcome, { readonly ok: false }>,
  ) => boolean;
  readonly formatPromptError?: (outcome: Extract<RpcOutcome, { readonly ok: false }>) => string | undefined;
  readonly classifyRpcError?: (data: unknown) => TurnFailure | undefined;
  readonly isSteerNotTaken?: (code: number | undefined, data: unknown) => boolean;
}

/** The people waiting for a turn to settle. */
interface TurnWaiters {
  readonly resolve: (result: TurnResult) => void;
  readonly reject: (error: Error) => void;
}

/** The result of a turn. */
export interface TurnResult {
  readonly stopReason: string;
  readonly text: string;
  readonly chunks: number;
  readonly messages: number;
  readonly usage?: McodePromptUsage;
  readonly turn?: McodeTurnMeta;
}

/** A message that waits behind the running turn. */
interface GoalPromptMeta {
  readonly key: string;
  readonly value: Record<string, unknown>;
  readonly objective: string | undefined;
  /** Canonical signature of the prompt options, to recognize an identical transport retry. */
  readonly signature: string;
}

/** A one-shot goal prompt that may have reached the agent; kept for idempotent transport recovery. */
interface GoalPromptAttempt {
  readonly signature: string;
  readonly prompt: string;
  readonly objective: string | undefined;
  readonly baselineGoalId: string | null;
}

/** The identity of a prompt's content for one-shot goal retry recovery: its text and attachments. */
function goalPromptKey(text: string, attachments?: readonly Record<string, unknown>[]): string {
  return JSON.stringify([text, attachments ?? []]);
}

interface QueuedMessage {
  readonly text: string;
  readonly attachments?: readonly Record<string, unknown>[];
  readonly goalMeta?: GoalPromptMeta;
  /** The turn this message will run as: the receipt named it. */
  readonly turn: number;
  /** A question waits for the answer of its turn; a plain message does not. */
  readonly ask?: TurnWaiters;
  readonly structured?: boolean;
}

/** The stop reason that means the agent finished its turn. */
export const STOP_TURN = "end_turn";

/** Whether a value is a JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const MAX_RPC_DETAIL_CHARS = 512;

/** Redact obvious bearer/API credentials, collapse whitespace, and cap length for journal diagnostics. */
function sanitizeRpcDetail(raw: string, maxChars = MAX_RPC_DETAIL_CHARS): string {
  const redacted = raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, "[redacted]")
    .replace(
      /\b(api[_-]?key|access[_-]?token|auth[_-]?token|secret|authorization)\s*([:=])\s*["']?([^\s"',;}]+)/gi,
      "$1$2[redacted]",
    );
  const compact = redacted.replace(/[\r\n\t\x00-\x1f]+/g, " ").replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars - 1)}…`;
}

/** Extract a safe, bounded human summary from an ACP JSON-RPC error `data` field. */
function formatRpcData(data: unknown): string | undefined {
  if (data === undefined || data === null) return undefined;
  if (typeof data === "string") {
    const clean = sanitizeRpcDetail(data);
    return clean.length > 0 ? clean : undefined;
  }
  if (isRecord(data)) {
    const codeRaw = data["code"];
    const code =
      typeof codeRaw === "string" || typeof codeRaw === "number" ? sanitizeRpcDetail(String(codeRaw), 120) : undefined;
    const nestedError = isRecord(data["error"]) ? data["error"] : undefined;
    const messageCandidate =
      typeof data["message"] === "string"
        ? data["message"]
        : typeof data["reason"] === "string"
          ? data["reason"]
          : typeof data["detail"] === "string"
            ? data["detail"]
            : typeof data["details"] === "string"
              ? data["details"]
              : typeof data["error"] === "string"
                ? data["error"]
                : typeof nestedError?.["message"] === "string"
                  ? nestedError["message"]
                  : undefined;
    const message = messageCandidate === undefined ? undefined : sanitizeRpcDetail(messageCandidate);
    if (code && message && !message.includes(code)) return sanitizeRpcDetail(`${code}: ${message}`);
    if (message) return message;
    if (code) return code;
    try {
      const json = sanitizeRpcDetail(JSON.stringify(data));
      return json.length > 0 && json !== "{}" ? json : undefined;
    } catch {
      return undefined;
    }
  }
  const clean = sanitizeRpcDetail(String(data));
  return clean.length > 0 ? clean : undefined;
}

/** Build a safe diagnostic for an upstream ACP prompt rejection preserving sanitized message and data. */
function formatPromptErrorDiagnostic(outcome: Extract<RpcOutcome, { readonly ok: false }>): string {
  const base = `ACP rejected the prompt (RPC code ${outcome.code})`;
  const msg = sanitizeRpcDetail(outcome.error);
  const data = formatRpcData(outcome.data);
  if (msg && data) {
    if (msg === data || msg.includes(data)) return `${base}: ${msg}`;
    if (data.includes(msg)) return `${base}: ${data}`;
    return `${base}: ${msg} (${data})`;
  }
  const detail = msg || data;
  return detail ? `${base}: ${detail}` : base;
}

/** Build a safe diagnostic appending sanitized structured `outcome.data` when present. */
function formatSafeRpcDataDiagnostic(outcome: Extract<RpcOutcome, { readonly ok: false }>): string {
  const base = `ACP rejected the prompt (RPC code ${outcome.code})`;
  const data = formatRpcData(outcome.data);
  return data ? `${base}: ${data}` : base;
}

// ---------------------------------------------------------------------------
// One session
// ---------------------------------------------------------------------------

/** One ACP session: the child, the session id and the turn accounting. */
export class MinimaxAcpSession {
  /** The last turn number handed out; a receipt names the number its turn will run as. */
  turn = 0;
  /** The turn that is running, when one is. */
  current = 0;
  /** Whether a turn is running. */
  running = false;
  /**
   * Whether the agent said, in its initialize reply, that it serves `mcode/session/steer`: the
   * request that lands a message in the turn that is running.
   */
  steerable = false;
  /**
   * Whether the agent serves `mcode/session/turn_status`: the read of the turn a session has
   * active, whichever client started it.
   */
  statusable = false;
  /** The extension methods advertised by the agent in its `initialize` reply. */
  advertisedMethods: ReadonlySet<string> = new Set();
  /** Goal capabilities advertised in the `initialize` reply (version 1 only); absent when unsupported. */
  goalCapabilities: GoalCapabilities | undefined;
  /** The latest goal snapshot of the session, when goals are served. */
  goal: Goal | undefined;
  /** Goal ids this session has cleared or replaced; a late snapshot of one never revives it. */
  readonly clearedGoalIds = new Set<string>();
  /** Whether `session/cancel` was sent while a goal was active and the server pauses goals on cancel. */
  goalCancelRequested = false;
  /** A one-shot goal prompt whose write is in flight. */
  goalAttemptInFlight: GoalPromptAttempt | undefined;
  /** A one-shot goal prompt whose send outcome was ambiguous; the next matching send checks goal/get. */
  ambiguousGoalPrompt: GoalPromptAttempt | undefined;
  nativeTurnId: string | undefined;
  recoveringNativeTurn = false;
  subscriptionExhausted = false;
  subscriptionRetryAfterMs: number | undefined;
  subscriptionResetAtMs: number | undefined;
  subscriptionObservedAtMs: number | undefined;
  private lastModel: ModelName | undefined;
  /** Latest `models` snapshot advertised by the session (`session/new`, `load`, `resume`, `fork`, `set_model`). */
  models: McodeSessionModels | undefined;
  /** Latest non-empty `configOptions` snapshot advertised by the session. */
  configOptions: readonly Record<string, unknown>[] = [];
  /** Whether a prompt has been sent (or session was loaded from disk); `false` for lazy pending sessions. */
  materialized = false;
  /** Whether the initial handshake (including model/effort config) has finished. */
  handshakeDone = false;
  /** Buffered `thinkingEffort` on a lazy (pending) session before its first prompt. */
  bufferedEffort: string | undefined;
  private readonly toolNames = new Map<string, string>();
  recoverDetached: ((turn: number, nativeTurnId: string) => void) | undefined;
  /** Whether the child is gone. */
  ended = false;
  /** Whether a stop was asked for: no more writes. */
  stopping = false;
  /** The native session id, once the agent has named it. */
  nativeId = "";
  /**
   * What marks the MCP servers this agent was given.
   *
   * mcode does not start them itself: a long-lived daemon does, in a process group of its own,
   * so neither the agent's group nor its children reach them. The mark is in their environment,
   * and a stop finds them by it.
   */
  readonly mark = randomUUID();
  /**
   * Why the session takes no new work, while the agent holds a turn it did not let go of after its
   * cancel and its grace: what is sent meanwhile would wait behind a turn that may never end.
   */
  held: string | undefined;
  /** The last line written to the child, settled when its input has taken it or failed it. */
  get accepted(): Promise<void> {
    return this.wire.lastWrite;
  }
  /** The text of the turn that is running. */
  private text = "";
  structured = false;
  private chunks = 0;
  private readonly messages = new Set<string>();
  private lastMessageId: string | undefined;
  /** The messages written while a turn ran; each becomes its turn when the previous one ends. */
  readonly queued: QueuedMessage[] = [];
  /** Where this session's reverse requests go, when it has been given a place for them. */
  reverse: ReverseHandler | undefined;
  /** The requests of the agent that wait for an answer, by the id the agent gave them. */
  private readonly asking = new Map<AbortController, string>();

  readonly hub = new LifeEventHub();
  /** The stdio ACP wire to the agent: set as soon as the child is spawned, before anything is written. */
  wire!: StdioAcpWire;
  /** The connection to the agent, backed by `wire`. */
  get client(): AcpClient {
    return this.wire.client;
  }
  /** Who is waiting for the running turn to settle. */
  turnWaiters: TurnWaiters | undefined;
  /** Who is waiting for no turn to be running. */
  private readonly idleWaiters: Array<() => void> = [];

  /**
   * Why the running turn is over its time, once it is: the turn was cancelled, and it ends as a
   * failure when the agent answers the cancelled prompt.
   */
  overdue: Error | undefined;

  /**
   * Who follows a turn the agent did not let go of in time, when the agent can say when it is
   * over (`turn_status`). Unset, such a turn fails at the end of the grace and what waits goes out.
   */
  follow: ((turn: number, cancelledAt: number) => void) | undefined;

  /** The built-in tool names the session was started with (`_meta["minimax-code/toolPolicy"]`); the fork's alone. */
  toolAllow: readonly string[] | undefined;
  /**
   * Whether stop goes looking for the MCP servers the agent was given: only when it was given
   * some on Ncode, or always on upstream mcode.
   */
  hasMarkedServers = false;

  /** Whether the session currently has an active goal. */
  hasActiveGoal(): boolean {
    return this.goal?.status === "active";
  }

  constructor(
    readonly child: AgentProcess,
    readonly cwd: string,
    readonly niwaOnly: boolean,
    readonly ptc: boolean,
    readonly turnTimeoutMs: number,
    /** How long a cancelled turn may take to answer before it is given up on. */
    readonly cancelGraceMs: number,
    private readonly dialect: MinimaxAcpDialect,
    readonly dialectState?: unknown,
  ) {}

  /** The agent named the session. */
  named(nativeId: string): void {
    if (this.nativeId !== "") return;
    this.nativeId = nativeId;
  }

  /** Drop what waits behind the running turn; a question that waited is told why. */
  dropQueue(reason: string): void {
    for (const message of this.queued.splice(0)) {
      message.ask?.reject(new Error(reason));
      this.emit({ kind: "turn-discarded", turn: message.turn });
    }
  }

  emit(event: LifeEvent): void {
    this.hub.emit(event);
  }

  /** A request of the agent begins to wait: the signal is aborted when the agent stops waiting for it. */
  startAsking(requestId: string): { readonly signal: AbortSignal; readonly done: () => void } {
    const controller = new AbortController();
    this.asking.set(controller, requestId);
    return { signal: controller.signal, done: () => this.asking.delete(controller) };
  }

  /** The agent no longer waits for one request, or for any of them. */
  cancelAsking(requestId?: string): void {
    for (const [controller, asked] of [...this.asking]) {
      if (requestId !== undefined && asked !== requestId) continue;
      this.asking.delete(controller);
      controller.abort();
    }
  }

  /** Hand out the number of the next turn. */
  reserveTurn(): number {
    this.turn += 1;
    return this.turn;
  }

  /** A message ID identifies a group of append-only deltas. */
  appendText(text: string, messageId?: string | null): void {
    if (!this.running) return;
    if (text.length > 0) this.chunks += 1;
    if (this.structured) {
      const id = messageId || undefined;
      if (id !== this.lastMessageId) {
        // An interleaved chunk from an earlier message cannot replace the latest.
        if (id !== undefined && this.messages.has(id)) return;
        if (id !== undefined) this.messages.add(id);
        this.lastMessageId = id;
        this.text = "";
      }
    }
    this.text += text;
  }

  /** A tool invocation means the preceding message was intermediate. */
  awaitAnswerAfterTool(): void {
    this.lastMessageId = undefined;
    this.text = "";
  }

  /** Emit `{ kind: "model" }` once per distinct model value reported by the agent. */
  reportModel(model: ModelName | undefined): void {
    if (model === undefined || model === this.lastModel) return;
    this.lastModel = model;
    this.emit({ kind: "model", model });
  }

  /** Apply `{ models, configOptions }` from a session lifecycle or `session/set_model` response. */
  applySessionState(response: Record<string, unknown>, emitModel = true): void {
    const models = parseSessionModels(response);
    if (models !== undefined) this.models = models;
    this.applyConfigOptions(response["configOptions"], false);
    if (emitModel) this.reportModel(currentModelOfResponse(response));
  }

  /** Apply `configOptions` from a response or `config_option_update` notification. */
  applyConfigOptions(rawConfigOptions: unknown, emitModel = true): void {
    if (Array.isArray(rawConfigOptions) && rawConfigOptions.length > 0) {
      this.configOptions = rawConfigOptions.filter(isRecord);
    }
    if (emitModel) this.reportModel(currentModelOf(rawConfigOptions));
  }

  /** Current model name derived from the latest `models` or `configOptions` snapshot. */
  currentModelName(): ModelName | undefined {
    if (this.models !== undefined) return modelName(this.models.currentModelId);
    return currentModelOf(this.configOptions);
  }

  /** Current advertised model catalog merged from `models` and `configOptions`. */
  modelCatalog(): AdvertisedModelOption[] {
    return parseSessionModelCatalog({
      ...(this.models === undefined ? {} : { models: this.models }),
      configOptions: this.configOptions,
    });
  }

  /** Structured metadata for the session's current model, along with whether it has multiple variants. */
  currentModelInfo(): { readonly meta?: McodeModelMeta; readonly multiVariant: boolean } {
    const currentId = this.models?.currentModelId ?? currentModelOf(this.configOptions) ?? this.lastModel;
    if (currentId === undefined) return { multiVariant: false };
    const catalog = this.modelCatalog();
    const matched = catalog.find((entry) => entry.value === currentId);
    const meta = matched?.meta ?? modelMetaFromId(currentId);
    const multiVariant =
      meta !== undefined &&
      catalog.filter((entry) => {
        const entryMeta = entry.meta ?? modelMetaFromId(entry.value);
        return entryMeta?.providerId === meta.providerId && entryMeta?.modelId === meta.modelId;
      }).length > 1;
    return { ...(meta === undefined ? {} : { meta }), multiVariant };
  }

  /** Remember a tool call's name for subsequent `tool_call_update` activity events. */
  noteToolCall(toolCallId: string, title: string | null | undefined, terminal: boolean): string | undefined {
    const clean = typeof title === "string" && title.trim() !== "" ? title.trim() : undefined;
    const name = clean ?? this.toolNames.get(toolCallId);
    if (terminal) {
      this.toolNames.delete(toolCallId);
    } else if (clean !== undefined) {
      this.toolNames.set(toolCallId, clean);
    }
    return name;
  }

  beginTurn(turn: number, structured = false): void {
    this.current = turn;
    this.goalCancelRequested = false;
    this.nativeTurnId = this.recoverDetached ? randomUUID() : undefined;
    this.recoveringNativeTurn = false;
    this.subscriptionExhausted = false;
    this.subscriptionRetryAfterMs = undefined;
    this.subscriptionResetAtMs = undefined;
    this.subscriptionObservedAtMs = undefined;
    this.toolNames.clear();
    this.running = true;
    this.overdue = undefined;
    this.text = "";
    this.structured = structured;
    this.chunks = 0;
    this.messages.clear();
    this.lastMessageId = undefined;
    this.emit({ kind: "turn-started", turn, at: Date.now() });
  }

  /** Resolves when no turn is running. */
  whenIdle(): Promise<void> {
    if (!this.running) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  /** Prefer the subscription-exhausted quota mark when the turn later fails. */
  resolveFailure(fallback: TurnFailure): TurnFailure {
    if (!this.subscriptionExhausted) return fallback;
    const observedAtMs = this.subscriptionObservedAtMs ?? Date.now();
    const hasReset =
      this.subscriptionResetAtMs !== undefined &&
      this.subscriptionResetAtMs > observedAtMs;
    return turnFailure("quota", {
      code: "subscription_exhausted",
      ...(this.subscriptionRetryAfterMs === undefined ? {} : { retryAfterMs: this.subscriptionRetryAfterMs }),
      limit: {
        class: "quota",
        scope: "account",
        observedAtMs,
        ...(hasReset ? { resetAtMs: this.subscriptionResetAtMs } : {}),
        confidence: "verified",
        source: "provider:subscription",
      },
      ...(fallback.delivery === undefined ? {} : { delivery: fallback.delivery }),
    });
  }

  /** The turn is over, however it ended: say how, and release those who wait for the idle. */
  private settle(
    outcome: TurnOutcome,
    details: { answer?: string; diagnostic?: string; failure?: TurnFailure; usage?: TurnUsage },
    held?: string,
  ): void {
    this.running = false;
    this.held = held;
    const failure = outcome === "failed" ? (details.failure ?? this.resolveFailure(turnFailure("harness"))) : undefined;
    this.subscriptionExhausted = false;
    this.subscriptionRetryAfterMs = undefined;
    this.subscriptionResetAtMs = undefined;
    this.subscriptionObservedAtMs = undefined;
    this.toolNames.clear();
    // The turn is over: nothing it asked is waited for any more.
    this.cancelAsking();
    const { failure: _ignored, ...rest } = details;
    this.emit({
      kind: "turn-ended",
      turn: this.current,
      at: Date.now(),
      outcome,
      ...rest,
      ...(failure === undefined ? {} : { failure }),
    });
    for (const waiter of this.idleWaiters.splice(0)) waiter();
  }

  /** The agent answered the prompt: the turn ended. */
  endTurn(result: TurnResult): void {
    const usage = mcodeTurnUsage(result.usage, result.turn, this.lastModel);
    const pausedGoal =
      result.stopReason === "cancelled" &&
      (this.goalCancelRequested ||
        (this.goal?.status === "paused" && this.goal.statusReason?.reason === "user_requested"));
    this.goalCancelRequested = false;
    // Only an answer that says the turn ended of itself completed it; a cancel, a refusal or a limit did not.
    if (result.stopReason === STOP_TURN) {
      this.settle("completed", {
        ...(this.structured ? {} : { answer: result.text }),
        ...(usage === undefined ? {} : { usage }),
      });
    } else if (pausedGoal) {
      // Cancelling a turn that pauses its goal is a clean pause, never a retryable failure.
      this.settle("completed", {
        ...(usage === undefined ? {} : { usage }),
      });
    } else {
      const stopFailure = this.resolveFailure(acpStopFailure(result.stopReason));
      this.settle("failed", {
        diagnostic:
          result.stopReason === "unknown"
            ? "ACP returned no recognized stop reason"
            : `ACP stopped the turn: ${result.stopReason}`,
        // Only a terminal stop reason the agent named itself settles the turn as failed, so only
        // then was the prompt delivered. An answer naming no recognized stop reason settled
        // nothing a caller can trust, and a timeout or a lost connection never reaches here.
        failure: acpSettledStopReason(result.stopReason) ? deliveredFailure(stopFailure) : stopFailure,
        ...(usage === undefined ? {} : { usage }),
      });
    }
    const waiters = this.turnWaiters;
    this.turnWaiters = undefined;
    waiters?.resolve(result);
    this.drain();
  }

  /**
   * The turn did not end with an answer: the agent refused the prompt, or it ran out of time. It
   * failed, unless nobody can tell what became of it.
   */
  failTurn(
    reason: Error,
    diagnostic: string,
    outcome: TurnOutcome = "failed",
    held?: string,
    failure?: TurnFailure,
  ): void {
    this.emit({ kind: "activity", at: Date.now(), detail: `the turn failed: ${reason.message}` });
    if (held !== undefined) this.dropQueue(held);
    this.settle(outcome, { diagnostic, ...(failure === undefined ? {} : { failure }) }, held);
    const waiters = this.turnWaiters;
    this.turnWaiters = undefined;
    waiters?.reject(reason);
    this.drain();
  }

  /** A message that waited becomes the next turn. */
  private drain(): void {
    if (this.ended || this.stopping || this.held !== undefined) return;
    const next = this.queued.shift();
    if (next === undefined) return;
    this.beginTurn(next.turn, next.structured);
    const settled = this.awaitTurn();
    if (next.ask === undefined) settled.catch(() => undefined);
    else settled.then(next.ask.resolve, next.ask.reject);
    this.sendPrompt(next.text, next.attachments, next.goalMeta);
  }

  /** The child is gone: everyone waiting is released, the watchers are told to finish. */
  end(failure: string | undefined): void {
    if (this.ended) return;
    this.ended = true;
    this.running = false;
    this.toolNames.clear();
    this.cancelAsking();
    const reason = new Error(failure ?? "the mcode process is gone");
    this.dropQueue(reason.message);
    this.wire.close(reason.message);
    const waiters = this.turnWaiters;
    this.turnWaiters = undefined;
    waiters?.reject(reason);
    for (const waiter of this.idleWaiters.splice(0)) waiter();
    this.hub.close();
  }

  /** Register the waiter for the turn that is about to run. */
  awaitTurn(): Promise<TurnResult> {
    if (this.ended) return Promise.reject(new Error("the mcode process is gone"));
    return new Promise<TurnResult>((resolve, reject) => {
      let grace: ReturnType<typeof setTimeout> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = (delayMs: number): void => {
        timer = setTimeout(() => {
          if (this.turnWaiters !== waiters) return;
          // A goal that is active owns the turn's lifetime: its budgets, not the client turn
          // timer, decide when it ends. Never auto-cancel a goal that outlives the default timer.
          if (this.hasActiveGoal()) {
            arm(Math.max(1, Math.min(this.turnTimeoutMs, 60_000)));
            return;
          }
          const overdue = new Error("the turn did not end in time");
          this.overdue = overdue;
          const cancelledAt = Date.now();
          this.notify("session/cancel", { sessionId: this.nativeId });
          // A cancelled turn is answered with cancelled to what it still asks, as ACP wants.
          this.cancelAsking();
          this.emit({ kind: "activity", at: Date.now(), detail: "the turn did not end in time: it was cancelled" });
          grace = setTimeout(() => {
            if (this.turnWaiters !== waiters) return;
            if (this.follow !== undefined) {
              this.turnWaiters = undefined;
              waiters.reject(overdue);
              this.emit({ kind: "activity", at: Date.now(), detail: "the cancelled turn was not let go: it is followed" });
              this.follow(this.current, cancelledAt);
              return;
            }
            this.failTurn(overdue, "The turn timed out", "failed", undefined, turnFailure("harness", { code: "timeout" }));
          }, this.cancelGraceMs);
        }, delayMs);
        timer.unref?.();
      };
      arm(this.turnTimeoutMs);
      const waiters: TurnWaiters = {
        resolve: (result) => {
          clearTimeout(timer);
          clearTimeout(grace);
          resolve(result);
        },
        reject: (error) => {
          clearTimeout(timer);
          clearTimeout(grace);
          reject(error);
        },
      };
      this.turnWaiters = waiters;
    });
  }

  /** Send a notification; a child that is stopping or gone is not written to. */
  notify(method: string, params: Record<string, unknown>): void {
    if (
      method === "session/cancel" &&
      this.goal?.status === "active" &&
      this.goalCapabilities?.cancelPausesGoal === true
    ) {
      this.goalCancelRequested = true;
    }
    this.client.notify(method, params);
  }

  /** Send one `session/prompt` for the running turn. */
  sendPrompt(
    text: string,
    attachments?: readonly Record<string, unknown>[],
    goalMeta?: GoalPromptMeta,
  ): { readonly dispatch: Dispatch; readonly error: string } | undefined {
    this.materialized = true;
    const turn = this.current;
    let failed: { readonly dispatch: Dispatch; readonly error: string } | undefined;
    const turnIdMetaKey = this.dialect.turnIdMetaKey;
    const meta = {
      ...(this.nativeTurnId === undefined || turnIdMetaKey === undefined
        ? {}
        : { [turnIdMetaKey]: this.nativeTurnId }),
      ...(goalMeta === undefined ? {} : { [goalMeta.key]: goalMeta.value }),
    };
    this.goalAttemptInFlight =
      goalMeta === undefined
        ? undefined
        : {
            signature: goalMeta.signature,
            prompt: goalPromptKey(text, attachments),
            objective: goalMeta.objective,
            baselineGoalId: this.goal?.goalId ?? null,
          };
    this.client.send(
      "session/prompt",
      {
        sessionId: this.nativeId,
        prompt: buildPromptBlocks(text, attachments),
        ...(Object.keys(meta).length === 0 ? {} : { _meta: meta }),
      },
      (outcome) => {
        if (
          !outcome.ok &&
          (outcome.dispatch === "unsent" ||
            (outcome.dispatch === "uncertain" && outcome.code === undefined && outcome.timedOut === undefined))
        ) {
          failed = { dispatch: outcome.dispatch, error: outcome.error };
        }
        this.promptAnswered(turn, outcome);
      },
      { timeoutMs: null },
    );
    return failed;
  }

  /** The answer to the prompt of `turn`. */
  promptAnswered(turn: number, outcome: RpcOutcome): void {
    if (turn !== this.current || !this.running) return;
    if (!outcome.ok) {
      if (this.dialect.handlePromptError?.(this, outcome) === true) return;
      const dataDetail = formatRpcData(outcome.data);
      const safeError = sanitizeRpcDetail(outcome.error);
      const reasonMessage =
        dataDetail !== undefined && !safeError.includes(dataDetail)
          ? safeError.length > 0
            ? `${safeError} (${dataDetail})`
            : dataDetail
          : safeError || outcome.error;
      const reason =
        outcome.code === undefined
          ? new Error(outcome.error)
          : new AgentRefusal(reasonMessage, outcome.code, outcome.dispatch, outcome.data);
      const diagnostic =
        outcome.code !== undefined
          ? (this.dialect.formatPromptError?.(outcome) ?? formatSafeRpcDataDiagnostic(outcome))
          : outcome.timedOut
            ? "ACP did not answer the prompt in time"
            : "ACP could not deliver the prompt";
      const classified = this.dialect.classifyRpcError?.(outcome.data);
      const rpcFailure =
        outcome.code === ACP_AUTH_REQUIRED && classified?.kind !== "auth"
          ? acpRpcFailure(outcome)
          : (classified ?? acpRpcFailure(outcome));
      // A JSON-RPC error answer says the prompt was refused or the call failed, not that a turn
      // was run and is over (`turn_failed` for this very turn is the dialect's to settle above), so
      // it leaves delivery unsaid: an ambiguous error after tool calls stays for an owner to judge.
      const failure =
        outcome.code === ACP_AUTH_REQUIRED ||
        rpcFailure.kind === "auth" ||
        (rpcFailure.kind === "quota" && (rpcFailure.limit?.resetAtMs !== undefined || this.subscriptionResetAtMs === undefined))
          ? rpcFailure
          : this.resolveFailure(rpcFailure);
      this.failTurn(reason, diagnostic, "failed", undefined, failure);
      return;
    }
    if (this.overdue !== undefined) {
      this.failTurn(this.overdue, "The turn timed out", "failed", undefined, turnFailure("harness", { code: "timeout" }));
      return;
    }
    const parsed = parseMcodePromptResponse(outcome.result);
    this.endTurn({
      stopReason: parsed.stopReason,
      text: this.text,
      chunks: this.chunks,
      messages: this.messages.size,
      ...(parsed.usage === undefined ? {} : { usage: parsed.usage }),
      ...(parsed.turn === undefined ? {} : { turn: parsed.turn }),
    });
  }
}

// ---------------------------------------------------------------------------
// The shared control factory
// ---------------------------------------------------------------------------

/** Internal handle returned alongside `McodeSessionControl` so `ncodeControl` can add fork-only methods. */
export interface MinimaxControlInternals {
  readonly control: McodeSessionControl;
  readonly harnessId: HarnessId;
  readonly sessionOf: (id: SessionId, ability: string) => MinimaxAcpSession;
  readonly request: (
    session: MinimaxAcpSession,
    method: string,
    params: Record<string, unknown>,
    label: string,
  ) => Promise<Record<string, unknown>>;
  readonly unavailable: (ability: string, detail: string) => Unavailable;
  readonly attachIdle: (id: SessionId, plan: Omit<ResumeOptions, "prompt" | "goal">) => Promise<void>;
}

export function createMinimaxAcpControl(
  options: McodeControlOptions,
  dialect: MinimaxAcpDialect,
): MinimaxControlInternals {
  const binary = options.binary ?? dialect.defaultBinary;
  const permissions = options.permissions ?? "allow";
  const callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const cancelGraceMs = options.cancelGraceMs ?? callTimeoutMs;
  const turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
  const stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
  const defaultModel = options.model;
  const defaultEffort = options.effort;
  const home = options.home ?? homeOfProfile(undefined);
  const harnessId = HarnessIdSchema.parse(options.harness);

  /** The sessions reachable by id. */
  const sessions = new Map<string, MinimaxAcpSession>();
  /** Every child this side started and has not seen close, so none can be forgotten. */
  const owned = new Set<MinimaxAcpSession>();
  /** The processes being started: not owned yet, so a dispose waits for them. */
  const launching = new Set<Promise<MinimaxAcpSession>>();
  /** Last live ACP model catalog seen from any session of this control side. */
  let cachedLiveModels: readonly HarnessModel[] | undefined;
  let disposed = false;

  function cacheLiveCatalog(session: MinimaxAcpSession): readonly HarnessModel[] | undefined {
    const catalog = session.modelCatalog();
    if (catalog.length === 0) return undefined;
    const mapped = mapAdvertisedMinimaxModels(
      catalog,
      defaultModel,
      session.models?.currentModelId ?? session.currentModelName(),
    );
    if (mapped.length > 0 && !disposed) {
      cachedLiveModels = mapped;
    }
    return mapped.length > 0 ? mapped : undefined;
  }

  function unavailable(ability: string, detail: string): Unavailable {
    return new Unavailable(harnessId, "control", ability, detail);
  }

  async function resolveImageAttachments(
    ability: "start" | "resume" | "send",
    attachments: readonly PromptAttachment[] | undefined,
  ): Promise<Array<Record<string, unknown>>> {
    requireAttachments(harnessId, ability, MCODE_ATTACHMENTS, attachments);
    if (attachments === undefined || attachments.length === 0) return [];
    const blocks: Array<Record<string, unknown>> = [];
    for (const attachment of attachments) {
      const { source } = attachment;
      if ("base64" in source) {
        blocks.push({ type: "image", data: source.base64, mimeType: source.mime });
        continue;
      }
      if ("path" in source) {
        const { base64, mime } = await readBoundedImageFile(harnessId, ability, source.path);
        blocks.push({ type: "image", data: base64, mimeType: mime });
        continue;
      }
      throw new Unsupported(
        harnessId,
        "control",
        ability,
        `artifact attachment sources are not supported directly by ${dialect.artifactLabel}`,
      );
    }
    return blocks;
  }

  function refusal(ability: string, error: unknown): Error {
    if (error instanceof NotSent) return error;
    if (error instanceof Unavailable) return error;
    return unavailable(ability, error instanceof Error ? error.message : String(error));
  }

  // -- the wire -------------------------------------------------------------

  function handleGarbage(session: MinimaxAcpSession, line: string): void {
    session.emit({
      kind: "activity",
      at: Date.now(),
      detail:
        session.running && session.structured
          ? "an ACP frame could not be read"
          : `a line of the agent's output could not be read: ${line.slice(0, 200)}`,
    });
  }

  const protocol = dialect.protocol;

  function emitUnknown(session: MinimaxAcpSession, unknown: UnknownVariant): void {
    for (const sign of unknownVariantSigns(Date.now(), unknown.protocol, unknown.variant, unknown.raw)) {
      session.emit(sign);
    }
  }

  // -- session goals --------------------------------------------------------

  function goalGate(session: MinimaxAcpSession, method: string): GoalCapabilities {
    const caps = session.goalCapabilities;
    if (caps === undefined) {
      throw new Unsupported(
        harnessId,
        "control",
        "goal",
        `this agent advertises no ${GOAL_CAPABILITIES_META}`,
      );
    }
    if (!session.advertisedMethods.has(method)) {
      throw new Unsupported(harnessId, "control", "goal", `this agent advertises no ${method}`);
    }
    return caps;
  }

  function refuseGoalFeature(detail: string): never {
    throw new Unsupported(harnessId, "control", "goal", detail);
  }

  function gateGoalFields(
    caps: GoalCapabilities,
    fields: GoalPrompt | GoalCreateOptions | GoalPatchOptions,
  ): void {
    if (fields.tokenBudget !== undefined && !caps.perGoalLimits.includes("tokenBudget")) {
      refuseGoalFeature("tokenBudget is not one of its per-goal limits");
    }
    if (fields.turnBudget !== undefined && !caps.perGoalLimits.includes("turnBudget")) {
      refuseGoalFeature("turnBudget is not one of its per-goal limits");
    }
    if (fields.timeBudgetSeconds !== undefined && !caps.perGoalLimits.includes("timeBudgetSeconds")) {
      refuseGoalFeature("timeBudgetSeconds is not one of its per-goal limits");
    }
    if ((fields.verifyCommand !== undefined || fields.verifyTimeoutSeconds !== undefined) && !caps.verifyCommand) {
      refuseGoalFeature("verifyCommand is not supported");
    }
    if (fields.verificationMode !== undefined) {
      if (caps.verificationModes.length === 0) refuseGoalFeature("verificationMode is not supported");
      if (
        fields.verificationMode !== null &&
        !caps.verificationModes.includes(fields.verificationMode)
      ) {
        refuseGoalFeature(
          `verificationMode "${fields.verificationMode}" is not one of ${caps.verificationModes.join(", ")}`,
        );
      }
    }
    if ("deferKickoff" in fields && fields.deferKickoff === true && !caps.deferKickoff) {
      refuseGoalFeature("deferKickoff is not supported");
    }
  }

  function emitGoal(
    session: MinimaxAcpSession,
    goal: Goal | null,
    at: number,
    goalId?: string,
  ): void {
    session.emit({
      kind: "goal",
      at,
      goal,
      ...(goalId === undefined ? {} : { goalId }),
    });
  }

  /** Apply a newer goal snapshot; out-of-order snapshots are dropped by the monotonic epoch. */
  function applyGoalSnapshot(session: MinimaxAcpSession, goal: Goal, at: number): boolean {
    if (session.clearedGoalIds.has(goal.goalId)) return false;
    const current = session.goal;
    if (
      current !== undefined &&
      goal.goalId === current.goalId &&
      goal.updatedAt <= current.updatedAt
    ) {
      return false;
    }
    if (current !== undefined && goal.goalId !== current.goalId) session.clearedGoalIds.add(current.goalId);
    session.goal = goal;
    emitGoal(session, goal, at);
    return true;
  }

  /** Apply a goal clear; a clear for a different goal id is stale and dropped. */
  function applyGoalClear(
    session: MinimaxAcpSession,
    goalId: string | undefined,
    at: number,
    options?: { readonly emit?: boolean },
  ): boolean {
    const current = session.goal;
    if (goalId !== undefined && current !== undefined && current.goalId !== goalId) return false;
    const clearedId = goalId ?? current?.goalId;
    const changed = current !== undefined;
    if (clearedId !== undefined) session.clearedGoalIds.add(clearedId);
    session.goal = undefined;
    session.goalCancelRequested = false;
    if (changed || options?.emit === true) emitGoal(session, null, at, clearedId);
    return true;
  }

  function applyGoalUpdate(
    session: MinimaxAcpSession,
    params: { readonly sessionId: string; readonly goal: unknown; readonly goalId?: string },
    at: number,
  ): void {
    if (session.goalCapabilities === undefined) {
      emitUnknown(session, {
        protocol,
        variant: VariantNameSchema.parse("mcode/session/goal_update"),
        raw: rawJson(params),
      });
      return;
    }
    if (session.nativeId !== "" && params.sessionId !== session.nativeId) return;
    if (params.goal === null) {
      applyGoalClear(session, params.goalId, at, { emit: true });
      return;
    }
    const goal = parseGoalSnapshot(params.goal);
    if (goal === undefined) {
      emitUnknown(session, {
        protocol,
        variant: VariantNameSchema.parse("mcode/session/goal_update"),
        raw: rawJson(params),
      });
      return;
    }
    applyGoalSnapshot(session, goal, at);
  }

  function refuse(session: MinimaxAcpSession, requestId: RequestId, method: string): void {
    session.client.refuse(requestId, -32601, `niwa does not serve ${method}`);
  }

  function refuseParams(session: MinimaxAcpSession, requestId: RequestId, method: string, invalid: string): void {
    session.client.refuse(requestId, -32602, `invalid params of ${method}: ${invalid}`);
  }

  function answerRequest(session: MinimaxAcpSession, requestId: RequestId, message: AgentRequest): void {
    const read = readVariant(McodeAgentRequest, message, protocol, acpVariant);
    if (!read.ok) {
      emitUnknown(session, read.unknown);
      if (read.invalid === undefined) refuse(session, requestId, read.unknown.variant);
      else refuseParams(session, requestId, read.unknown.variant, read.invalid);
      return;
    }
    const asked = read.value;
    const params = isRecord(message.params) ? message.params : undefined;
    switch (asked.method) {
      case "session/request_permission":
        void answerPermission(session, requestId, asked.params, params);
        return;
      case "elicitation/create":
        if (session.reverse === undefined) refuse(session, requestId, asked.method);
        else void answerElicitation(session, requestId, params, session.reverse);
        return;
      case "fs/read_text_file":
      case "fs/write_text_file":
      case "terminal/create":
      case "terminal/kill":
      case "terminal/output":
      case "terminal/release":
      case "terminal/wait_for_exit":
      case "mcp/connect":
      case "mcp/disconnect":
      case "mcp/message":
        refuse(session, requestId, asked.method);
        return;
      default:
        assertNever(asked, `${dialect.harnessLabel} ACP request`);
    }
  }

  function handleNotification(session: MinimaxAcpSession, message: AgentNotification): void {
    const read = readVariant(McodeAgentNotification, message, protocol, acpVariant);
    if (!read.ok) {
      if (session.running && session.structured && message.method === "session/update") {
        session.emit({ kind: "activity", at: Date.now(), detail: "an ACP session update could not be decoded" });
      } else {
        emitUnknown(session, read.unknown);
      }
      return;
    }
    const notification = read.value;
    const at = Date.now();
    switch (notification.method) {
      case "session/update": {
        if (session.nativeId !== "" && notification.params.sessionId !== session.nativeId) return;
        const update = notification.params.update;
        const marks = dialect.updateMarks(update);
        handleUpdate(session, update, marks, at);
        return;
      }
      case "$/cancel_request": {
        const requestId = notification.params.requestId;
        if (requestId !== null) session.cancelAsking(String(requestId));
        return;
      }
      case "elicitation/complete":
      case "mcp/message":
      case "mcode/session/current_session_update":
      case "mcode/session/queue_update":
      case "mcode/session/delegation_update":
        session.emit({ kind: "activity", at, detail: notification.method });
        return;
      case "mcode/session/goal_update":
        applyGoalUpdate(session, notification.params, at);
        return;
      default:
        assertNever(notification, `${dialect.harnessLabel} ACP notification`);
    }
  }

  function classifyMinimaxTool(name: string, input: unknown, acpKind?: string | null) {
    let shape = mcodeToolShape(name, input);
    if (shape.category === "other") {
      const lowered = mcodeToolShape(name.toLowerCase(), input);
      if (lowered.category !== "other") shape = lowered;
    }
    if (shape.category === "other") {
      const fallback = acpToolCategory(acpKind);
      if (fallback !== undefined) shape = { ...shape, category: fallback };
    }
    return shape;
  }

  function handleUpdate(
    session: MinimaxAcpSession,
    update: Acp.SessionUpdate,
    marks: MinimaxUpdateMarks,
    at: number,
  ): void {
    if (marks.subscription !== undefined) {
      if (marks.subscription.status === "exhausted") {
        const observedAtMs = Math.round(at);
        session.subscriptionExhausted = true;
        session.subscriptionObservedAtMs = observedAtMs;
        const rawReset = marks.subscription.nextRetryAtMs;
        const resetAtMs =
          rawReset !== undefined && Number.isFinite(rawReset) && Number.isSafeInteger(Math.round(rawReset))
            ? Math.round(rawReset)
            : undefined;
        if (resetAtMs !== undefined && resetAtMs > observedAtMs) {
          session.subscriptionResetAtMs = resetAtMs;
          session.subscriptionRetryAfterMs = resetAtMs - observedAtMs;
        } else {
          session.subscriptionResetAtMs = undefined;
          session.subscriptionRetryAfterMs = undefined;
        }
      } else if (marks.subscription.status === "recovered") {
        session.subscriptionExhausted = false;
        session.subscriptionRetryAfterMs = undefined;
        session.subscriptionResetAtMs = undefined;
        session.subscriptionObservedAtMs = undefined;
      }
    }
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (marks.informational) {
          if (marks.compactionStage === "installed") {
            session.emit({ kind: "compaction", at });
          }
          session.emit({ kind: "activity", at, detail: "informational" });
          return;
        }
        if (update.content.type === "text") {
          session.appendText(update.content.text, update.messageId);
        }
        session.emit({ kind: "activity", at, detail: "text" });
        return;
      case "tool_call":
      case "tool_call_update": {
        if (update.sessionUpdate === "tool_call" && session.running && session.structured) {
          session.awaitAnswerAfterTool();
        }
        const terminal = update.status === "completed" || update.status === "failed";
        const declaredName =
          typeof update.name === "string" && update.name.trim() !== ""
            ? update.name.trim()
            : update.title;
        const tool = session.noteToolCall(update.toolCallId, declaredName, terminal);
        const callId = update.toolCallId !== "" ? update.toolCallId : undefined;
        const shape = tool === undefined ? undefined : classifyMinimaxTool(tool, update.rawInput, update.kind);
        const category = shape?.category ?? acpToolCategory(update.kind);
        if (update.sessionUpdate === "tool_call" && tool !== undefined) {
          const input = optionalJsonOf(update.rawInput);
          session.emit({
            kind: "tool-call",
            at,
            ...(callId === undefined ? {} : { callId }),
            name: tool,
            category: category ?? "other",
            ...(shape?.target === undefined ? {} : { target: shape.target }),
            ...(shape?.paths === undefined ? {} : { paths: shape.paths }),
            ...(input === undefined ? {} : { input }),
            detail: update.sessionUpdate,
            ...(marks.permission === undefined ? {} : { permission: marks.permission }),
          });
          return;
        }
        if (terminal) {
          const output = optionalJsonOf(update.rawOutput);
          session.emit({
            kind: "tool-result",
            at,
            ...(callId === undefined ? {} : { callId }),
            ...(tool === undefined ? {} : { name: tool }),
            ...(category === undefined ? {} : { category }),
            ok: update.status === "completed",
            ...(output === undefined ? {} : { output }),
            detail: update.sessionUpdate,
            ...(marks.permission === undefined ? {} : { permission: marks.permission }),
          });
          return;
        }
        session.emit({
          kind: "activity",
          at,
          detail: update.sessionUpdate,
          ...(tool === undefined ? {} : { tool }),
          ...(category === undefined ? {} : { category }),
          ...(marks.permission === undefined ? {} : { permission: marks.permission }),
        });
        return;
      }
      case "agent_thought_chunk":
        if (session.structured && update.messageId) {
          session.appendText("", update.messageId);
        }
        session.emit({ kind: "activity", at, detail: update.sessionUpdate });
        return;
      case "config_option_update":
        session.applyConfigOptions(update.configOptions, session.handshakeDone);
        cacheLiveCatalog(session);
        session.emit({ kind: "activity", at, detail: update.sessionUpdate });
        return;
      case "user_message_chunk":
      case "plan":
      case "plan_update":
      case "plan_removed":
      case "available_commands_update":
      case "current_mode_update":
      case "session_info_update":
      case "usage_update":
        session.emit({ kind: "activity", at, detail: update.sessionUpdate });
        return;
      default:
        assertNever(update, "mcode session update");
    }
  }

  async function answerPermission(
    session: MinimaxAcpSession,
    requestId: RequestId,
    asked: Acp.RequestPermissionRequest,
    params: Record<string, unknown> | undefined,
  ): Promise<void> {
    if (session.reverse !== undefined) {
      const ask = permissionAsk(params);
      const [answer] =
        (await reverseAnswer(session, session.reverse, requestId, [ask.question], "session/request_permission", params)) ??
        [];
      replyTo(session, requestId, { outcome: answer === undefined ? { outcome: "cancelled" } : ask.outcomeOf(answer) });
      return;
    }

    if (isQuestionnaire(params)) {
      session.emit({
        kind: "activity",
        at: Date.now(),
        detail: "a question was left unanswered: the session has nowhere to ask it",
      });
      replyTo(session, requestId, { outcome: { outcome: "cancelled" } });
      return;
    }
    const toolCall = asked.toolCall;
    const tool = toolCall.title ?? "";
    let decision: PermissionDecision = { behavior: "allow" };
    if (permissions === "deny") {
      decision = { behavior: "deny", message: "niwa denied this request" };
    } else if (typeof permissions === "function") {
      try {
        decision = await permissions({ tool, input: toolCall.rawInput });
      } catch {
        decision = { behavior: "deny", message: "niwa denied this request" };
      }
    }
    const wanted = decision.behavior === "allow" ? "allow_once" : "reject_once";
    const picked = asked.options.find((option) => option.kind === wanted)?.optionId;
    replyTo(session, requestId, {
      outcome: picked === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId: picked },
    });
  }

  async function answerElicitation(
    session: MinimaxAcpSession,
    requestId: RequestId,
    params: Record<string, unknown> | undefined,
    handler: ReverseHandler,
  ): Promise<void> {
    const steps = formSteps(params);
    if (steps === undefined) {
      session.client.refuse(requestId, -32602, "the questionnaire is not a form niwa can ask");
      return;
    }
    const answers = await reverseAnswer(
      session,
      handler,
      requestId,
      steps.map((step) => step.question),
      "elicitation/create",
      params,
    );
    const content: Record<string, string | string[]> = {};
    for (const [index, step] of steps.entries()) {
      const answer = answers?.[index];
      const fields = answer === undefined ? undefined : formFields(step, answer);
      if (fields === undefined) {
        replyTo(session, requestId, { action: "cancel" });
        return;
      }
      Object.assign(content, fields);
    }
    replyTo(session, requestId, { action: "accept", content });
  }

  async function reverseAnswer(
    session: MinimaxAcpSession,
    handler: ReverseHandler,
    requestId: RequestId,
    questions: readonly Question[],
    method: string,
    raw: unknown,
  ): Promise<Answer[] | undefined> {
    const asking = session.startAsking(String(requestId));
    try {
      const answers: Answer[] = [];
      for (const question of questions) {
        if (asking.signal.aborted) return undefined;
        const answer = await handler(makeSessionId(harnessId, session.nativeId), {
          question,
          raw: { method, params: raw },
          signal: asking.signal,
        });
        if ("cancelled" in answer) return undefined;
        answers.push(answer);
      }
      return asking.signal.aborted ? undefined : answers;
    } catch {
      return undefined;
    } finally {
      asking.done();
    }
  }

  function replyTo(session: MinimaxAcpSession, requestId: RequestId, result: Record<string, unknown>): void {
    session.client.reply(requestId, result);
  }

  // -- the child ------------------------------------------------------------

  function forget(session: MinimaxAcpSession): void {
    if (sessions.get(session.nativeId) === session) sessions.delete(session.nativeId);
  }

  async function startProcess(
    ability: "start" | "resume",
    cwd: string,
    plan: Pick<StartOptions, "env" | "box" | "tools" | "systemAppend" | "blocks">,
    nativeId?: string,
  ): Promise<MinimaxAcpSession> {
    const launch = launchProcess(ability, cwd, plan, nativeId);
    launching.add(launch);
    try {
      return await launch;
    } finally {
      launching.delete(launch);
    }
  }

  async function launchProcess(
    ability: "start" | "resume",
    cwd: string,
    plan: Pick<StartOptions, "env" | "box" | "tools" | "systemAppend" | "blocks">,
    nativeId?: string,
  ): Promise<MinimaxAcpSession> {
    const spec = dialect.prepareLaunch(harnessId, ability, binary, plan, nativeId);
    const child = await spawnAgent({
      harness: harnessId,
      program: spec.program,
      args: spec.args,
      cwd,
      env: spec.env,
      detached: true,
      box: plan.box,
    });
    if (disposed) {
      await stopProcessGroup(child, { graceMs: 0, killGraceMs: stopGraceMs });
      throw unavailable("start", "the control side is closed");
    }
    const session = new MinimaxAcpSession(child, cwd, spec.niwaOnly, spec.ptc, turnTimeoutMs, cancelGraceMs, dialect, spec.dialectState);
    owned.add(session);

    // Keep swallowing late async EPIPE on stdin even after `wire.close()` detaches its listeners.
    child.stdin?.on("error", () => undefined);

    session.wire = attachStdioAcp(child, {
      canWrite: () => !session.ended && !session.stopping,
      onRequest: (request) => answerRequest(session, request.id, request),
      onNotification: (notification) => handleNotification(session, notification),
      onUnreadable: (line) => handleGarbage(session, line),
      onOverflow: () => {
        session.end("a line of the agent's output was longer than the frame budget");
        void stopSession(session);
      },
      callTimeoutMs,
      maxLineBytes: MAX_LINE_BYTES,
      maxStderrBytes: STDERR_TAIL_CHARS,
    });

    child.once("close", (code: number | null) => {
      owned.delete(session);
      forget(session);
      signalProcessGroup(child, "SIGKILL");
      if (!session.stopping) void stopMarked(session.mark);
      const stderr = session.wire.stderr.text().trim();
      session.end(`${binary} exited with code ${String(code)}${stderr === "" ? "" : `: ${stderr}`}`);
    });
    child.once("error", (error: Error) => {
      owned.delete(session);
      if (!session.stopping) void stopMarked(session.mark);
      session.end(`${binary} could not be run: ${error.message}`);
    });

    return session;
  }

  async function request(
    session: MinimaxAcpSession,
    method: string,
    params: Record<string, unknown>,
    label: string,
  ): Promise<Record<string, unknown>> {
    if (session.ended || session.stopping) throw new RequestFailed("the agent process is gone", "unsent");
    const outcome = await session.client.request(method, params);
    if (outcome.ok) return isRecord(outcome.result) ? outcome.result : {};
    if (outcome.code !== undefined) throw new AgentRefusal(outcome.error, outcome.code, outcome.dispatch, outcome.data);
    if (outcome.timedOut === true) throw new RequestFailed(`${label} did not finish in time`, "uncertain");
    throw new RequestFailed(outcome.error, outcome.dispatch);
  }

  const dialectHelpers: MinimaxDialectHelpers = {
    turnTimeoutMs,
    cancelGraceMs,
    request,
    unavailable,
    sleep,
  };

  /**
   * Switch a session's model via `session/set_model`, falling back to `session/set_config_option`
   * when talking to an older pre-0.4.2 / pre-0.8.3 agent that returns JSON-RPC `-32601`.
   */
  async function applyModelSelection(
    session: MinimaxAcpSession,
    resolvedModelId: string,
    emitModel = true,
  ): Promise<Record<string, unknown>> {
    const params = SetSessionModelParams.parse({ sessionId: session.nativeId, modelId: resolvedModelId });
    try {
      const reply = await request(session, SESSION_SET_MODEL, params, SESSION_SET_MODEL);
      session.applySessionState(reply, emitModel);
      cacheLiveCatalog(session);
      return reply;
    } catch (error) {
      if (error instanceof AgentRefusal && error.code === -32601) {
        const reply = await request(
          session,
          "session/set_config_option",
          { sessionId: session.nativeId, configId: "model", value: resolvedModelId },
          "session/set_config_option",
        );
        session.applySessionState(reply, emitModel);
        cacheLiveCatalog(session);
        return reply;
      }
      throw error;
    }
  }

  async function handshake(
    session: MinimaxAcpSession,
    model: string | undefined,
    effort: string | undefined,
    effortExplicit: boolean,
    mode: SessionMode,
    existing: string | undefined,
    servers: readonly McpServerSpec[] | undefined,
    tools?: ToolsMode,
    requireIdle = false,
  ): Promise<{ readonly nativeId: string; readonly appliedEffort: string | undefined }> {
    const ability = existing === undefined ? "start" : "resume";
    const initialized = await request(
      session,
      "initialize",
      {
        protocolVersion: 1,
        clientInfo: { name: "niwa", version: "0.1.0" },
        clientCapabilities: {
          _meta: EXTENSION_META,
          ...(session.reverse === undefined ? {} : { elicitation: { form: {} } }),
        },
      },
      "the initialize handshake",
    );
    const initMeta = McodeInitializeMeta.safeParse(initialized["_meta"]);
    session.advertisedMethods = new Set(initMeta.success ? initMeta.data[EXTENSIONS_META].methods : []);
    session.goalCapabilities = goalCapabilitiesOf(initialized);
    session.steerable = servesSteer(initialized);
    dialect.verifyInitialize(harnessId, binary, ability, initialized, session, tools, requireIdle, dialectHelpers);

    const permissionMode = PERMISSION_MODES[mode];
    const params: Record<string, unknown> = { cwd: session.cwd, mcpServers: mcpServersOf(servers, session.mark) };
    session.hasMarkedServers = dialect.stopMarkedAlways || (servers?.length ?? 0) > 0;
    const method = existing === undefined ? "session/new" : "session/load";
    if (existing !== undefined) params["sessionId"] = existing;
    const openMeta = dialect.sessionOpenMeta?.(permissionMode, tools);
    if (openMeta !== undefined) params["_meta"] = openMeta;
    const result = await request(session, method, params, method).catch((error: unknown) => {
      throw dialect.mapSessionOpenError ? dialect.mapSessionOpenError(error, method) : error;
    });
    const reported = existing !== undefined ? existing : result["sessionId"];
    if (typeof reported !== "string" || reported === "") {
      throw new Error(`${method} did not return a session id`);
    }
    if (existing !== undefined && typeof result["sessionId"] === "string" && result["sessionId"] !== existing) {
      throw new Error("the agent named another session than the one that was resumed");
    }
    session.named(reported);
    session.materialized = existing !== undefined;
    session.applySessionState(result, false);
    cacheLiveCatalog(session);
    await dialect.afterSessionNamed?.(harnessId, session, initialized, existing, tools, requireIdle, dialectHelpers);

    const permissionApplied = await request(
      session,
      "session/set_config_option",
      { sessionId: reported, configId: "permissionMode", value: permissionMode },
      "session/set_config_option",
    );
    session.applySessionState(permissionApplied, false);
    cacheLiveCatalog(session);

    if (model !== undefined) {
      const catalog = session.modelCatalog();
      const resolved = resolveModelSelection(model, catalog);
      if (!resolved.ok) {
        throw unavailable(ability, resolved.error);
      }
      await applyModelSelection(session, resolved.modelId, false);
    }

    let appliedEffort: string | undefined;
    if (effort !== undefined && effort !== "") {
      const { meta, multiVariant } = session.currentModelInfo();
      const suppressed = isThinkingEffortSuppressed(session.configOptions, meta, multiVariant);
      if (suppressed && !effortExplicit) {
        session.bufferedEffort = undefined;
      } else {
        const effortApplied = await request(
          session,
          "session/set_config_option",
          { sessionId: reported, configId: THINKING_EFFORT_CONFIG_ID, value: effort },
          "session/set_config_option",
        );
        session.applySessionState(effortApplied, false);
        appliedEffort = effort;
        if (!session.materialized) session.bufferedEffort = effort;
      }
    }
    session.handshakeDone = true;
    session.reportModel(session.currentModelName());
    return { nativeId: reported, appliedEffort };
  }

  function promptText(prompt: Prompt): string {
    return prompt.sections.map((section) => section.text).join("\n\n");
  }

  function sessionOf(id: SessionId, ability: string): MinimaxAcpSession {
    const session = sessions.get(id.native);
    if (session === undefined || session.ended || session.stopping) {
      throw unavailable(ability, `there is no running session "${id.native}"`);
    }
    return session;
  }

  function mcpServersOf(
    servers: readonly McpServerSpec[] | undefined,
    mark: string,
  ): Array<Record<string, unknown>> {
    return (servers ?? []).map((server) => ({
      name: server.name,
      command: server.command,
      args: [...server.args],
      env: Object.entries({ ...server.env, [MARK_ENV]: mark }).map(([name, value]) => ({ name, value })),
    }));
  }

  async function runTurn(
    session: MinimaxAcpSession,
    text: string,
    ability: string,
    attachments?: readonly Record<string, unknown>[],
  ): Promise<TurnResult> {
    if (session.running) throw unavailable(ability, "a turn is already running");
    session.beginTurn(session.reserveTurn(), ability === "ask");
    const settled = session.awaitTurn();
    session.sendPrompt(text, attachments);
    try {
      return await settled;
    } catch (error) {
      throw refusal(ability, error);
    }
  }

  function promptGoalKey(caps: GoalCapabilities): string {
    if (caps.promptMetaKeys.length === 0) {
      refuseGoalFeature("this agent advertises no goal prompt _meta key");
    }
    if (caps.promptMetaKeys.includes(GOAL_PROMPT_META)) return GOAL_PROMPT_META;
    if (caps.promptMetaKeys.includes(GOAL_PROMPT_META_ALIAS)) return GOAL_PROMPT_META_ALIAS;
    return caps.promptMetaKeys[0]!;
  }

  /** Gate and build the one-shot goal `_meta` of a `session/prompt`, or none when no goal was asked for. */
  function prepareGoalPrompt(
    session: MinimaxAcpSession,
    goal: GoalPrompt | undefined,
    ability: string,
  ): GoalPromptMeta | undefined {
    if (goal === undefined) return undefined;
    const caps = session.goalCapabilities;
    if (caps === undefined || !session.advertisedMethods.has(GOAL_GET)) {
      throw new Unsupported(
        harnessId,
        "control",
        "goal",
        caps === undefined
          ? `this agent advertises no ${GOAL_CAPABILITIES_META}, so a one-shot goal prompt cannot be sent`
          : `this agent advertises no ${GOAL_GET}, so a one-shot goal prompt cannot be checked`,
      );
    }
    const prompt = GoalPromptSchema.parse(goal);
    gateGoalFields(caps, prompt);
    const key = promptGoalKey(caps);
    const value: Record<string, unknown> = {};
    if (prompt.objective !== undefined) value["objective"] = prompt.objective;
    if (prompt.tokenBudget !== undefined) value["tokenBudget"] = prompt.tokenBudget;
    if (prompt.turnBudget !== undefined) value["turnBudget"] = prompt.turnBudget;
    if (prompt.timeBudgetSeconds !== undefined) value["timeBudgetSeconds"] = prompt.timeBudgetSeconds;
    if (prompt.verifyCommand !== undefined) value["verifyCommand"] = prompt.verifyCommand;
    if (prompt.verifyTimeoutSeconds !== undefined) value["verifyTimeoutSeconds"] = prompt.verifyTimeoutSeconds;
    if (prompt.verificationMode !== undefined) value["verificationMode"] = prompt.verificationMode;
    return {
      key,
      value,
      objective: prompt.objective,
      signature: JSON.stringify(prompt),
    };
  }

  /**
   * Transport recovery for a one-shot goal prompt: only a matching retry after an ambiguous write
   * asks goal/get, and only a goal other than the one already known before that attempt is treated
   * as its delivery. An ordinary initial send always sends its prompt.
   */
  async function oneShotGoalAlreadyExists(
    session: MinimaxAcpSession,
    goalMeta: GoalPromptMeta,
    prompt: string,
    ability: string,
  ): Promise<boolean> {
    const attempt = session.ambiguousGoalPrompt;
    if (
      attempt === undefined ||
      attempt.signature !== goalMeta.signature ||
      attempt.prompt !== prompt
    ) {
      if (attempt !== undefined) session.ambiguousGoalPrompt = undefined;
      return false;
    }
    goalGate(session, GOAL_GET);
    const result = await request(
      session,
      GOAL_GET,
      goalGetParams({ sessionId: session.nativeId }),
      GOAL_GET,
    ).catch((error: unknown) => {
      throw refusal(ability, error);
    });
    const parsed = GoalGetResultSchema.safeParse(result);
    if (!parsed.success) throw unavailable(ability, `${GOAL_GET} answered a shape this side cannot read`);
    session.ambiguousGoalPrompt = undefined;
    const existing = parsed.data.goal;
    if (existing === null) {
      applyGoalClear(session, undefined, Date.now());
      return false;
    }
    applyGoalSnapshot(session, existing, Date.now());
    if (existing.goalId === attempt.baselineGoalId) return false;
    if (goalMeta.objective !== undefined && existing.objective !== goalMeta.objective) return false;
    return true;
  }

  async function queueTurn(
    session: MinimaxAcpSession,
    text: string,
    ability: string,
    attachments?: readonly Record<string, unknown>[],
  ): Promise<TurnResult> {
    try {
      return await new Promise<TurnResult>((resolve, reject) => {
        session.queued.push({
          text,
          ...(attachments === undefined || attachments.length === 0 ? {} : { attachments }),
          turn: session.reserveTurn(),
          ask: { resolve, reject },
          structured: ability === "ask",
        });
      });
    } catch (error) {
      throw refusal(ability, error);
    }
  }

  function turnOn(
    session: MinimaxAcpSession,
    text: string,
    ability: string,
    attachments?: readonly Record<string, unknown>[],
  ): Promise<TurnResult> {
    if (session.held !== undefined) return Promise.reject(unavailable(ability, session.held));
    return session.running
      ? queueTurn(session, text, ability, attachments)
      : runTurn(session, text, ability, attachments);
  }

  async function deliver(
    session: MinimaxAcpSession,
    text: string,
    attachments?: readonly Record<string, unknown>[],
    ability: string = "send",
    goalMeta?: GoalPromptMeta,
  ): Promise<DeliveryReceipt> {
    const at = Date.now();
    const turn = session.reserveTurn();
    if (session.running) {
      session.queued.push({
        text,
        ...(attachments === undefined || attachments.length === 0 ? {} : { attachments }),
        ...(goalMeta === undefined ? {} : { goalMeta }),
        turn,
      });
      return { status: "queued", turn, at };
    }
    session.beginTurn(turn);
    session.awaitTurn().catch(() => undefined);
    const failed = session.sendPrompt(text, attachments, goalMeta);
    const goalAttempt = session.goalAttemptInFlight;
    const promoteGoalAttempt = (): void => {
      if (goalAttempt !== undefined) session.ambiguousGoalPrompt = goalAttempt;
      session.goalAttemptInFlight = undefined;
    };
    if (failed !== undefined) {
      if (failed.dispatch === "unsent") {
        session.goalAttemptInFlight = undefined;
        throw new InputNotSent(harnessId, ability, failed.error);
      }
      promoteGoalAttempt();
      throw new InputPossiblySent(harnessId, ability, failed.error);
    }
    let accepted: "taken" | "slow";
    try {
      accepted = await Promise.race([
        session.accepted.then(() => "taken" as const),
        sleep(callTimeoutMs).then(() => "slow" as const),
      ]);
    } catch (error) {
      session.goalAttemptInFlight = undefined;
      const reason = error instanceof Error ? error.message : String(error);
      if (session.running && session.current === turn) {
        session.failTurn(
          new Error(`the prompt could not be written: ${reason}`),
          "ACP could not write the prompt",
          "failed",
          undefined,
          turnFailure("harness", { code: "transport" }),
        );
      }
      throw new InputNotSent(harnessId, ability, reason);
    }
    if (accepted === "slow") {
      promoteGoalAttempt();
      throw new InputPossiblySent(
        harnessId,
        ability,
        `the agent's input did not take the message within ${callTimeoutMs} ms; part of it may have been read`,
      );
    }
    session.goalAttemptInFlight = undefined;
    return { status: "started", turn, at };
  }

  /**
   * Delivers the prompt of a resume the way a send does, and never waits for its turn to end.
   *
   * A prompt the agent may have taken is not a failed resume: the caller already holds the id, and
   * a resume that threw would be tried again and say the prompt twice. Its turn is reported through
   * the signs of life, and a reverse request it raises is answered by the caller the resume
   * returned to.
   */
  async function deliverResume(
    session: MinimaxAcpSession,
    text: string,
    attachments: readonly Record<string, unknown>[] = [],
    goalMeta?: GoalPromptMeta,
  ): Promise<void> {
    try {
      await deliver(session, text, attachments.length === 0 ? undefined : attachments, "resume", goalMeta);
    } catch (error) {
      if (!(error instanceof InputPossiblySent)) throw error;
    }
  }

  /** On a cold resume, ask for the session's goal so a paused/restarted goal is surfaced with an event. */
  async function queryGoalAfterResume(session: MinimaxAcpSession): Promise<void> {
    if (session.goalCapabilities === undefined || !session.advertisedMethods.has(GOAL_GET)) return;
    try {
      const result = await request(
        session,
        GOAL_GET,
        goalGetParams({ sessionId: session.nativeId }),
        GOAL_GET,
      );
      const parsed = GoalGetResultSchema.safeParse(result);
      if (!parsed.success) return;
      const at = Date.now();
      if (parsed.data.goal === null) applyGoalClear(session, undefined, at, { emit: true });
      else applyGoalSnapshot(session, parsed.data.goal, at);
    } catch (error) {
      session.emit({
        kind: "activity",
        at: Date.now(),
        detail: `the goal could not be read after resume: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  const resuming = new Map<string, Promise<void>>();
  const systemAppends = new SystemAppendStore();
  const rememberedEffort = new Map<string, string>();
  const rememberedCwd = new Map<string, string>();

  async function resume(id: SessionId, resumeOptions?: ResumeOptions): Promise<void> {
    if (resumeOptions?.effort !== undefined) {
      requireLaunch(harnessId, MCODE_LAUNCH, { effort: resumeOptions.effort });
    }
    const attachments = await resolveImageAttachments("resume", resumeOptions?.prompt?.attachments);
    for (;;) {
      if (disposed) throw unavailable("resume", "the control side is closed");
      dialect.checkTools(harnessId, "resume", resumeOptions?.visible, resumeOptions?.tools);
      const session = sessions.get(id.native);
      const text = resumeOptions?.prompt === undefined ? "" : promptText(resumeOptions.prompt);
      if (session !== undefined && !session.ended && !session.stopping) {
        dialect.checkLiveResume?.(harnessId, session, resumeOptions);
        if (resumeOptions?.box !== undefined) {
          throw new Unsupported(harnessId, "control", "resume", LIVE_PROCESS_REFUSAL);
        }
        if (resumeOptions !== undefined && Object.hasOwn(resumeOptions, "systemAppend")) {
          systemAppends.assertLiveUnchanged(harnessId, {
            systemAppend: resumeOptions.systemAppend,
            nativeId: id.native,
          });
        }
        if (resumeOptions?.reverse !== undefined) session.reverse = resumeOptions.reverse;
        const goalMeta = prepareGoalPrompt(session, resumeOptions?.goal, "resume");
        if (text.length === 0 && attachments.length === 0) {
          if (resumeOptions?.goal !== undefined) {
            const objective = resumeOptions.goal.objective;
            if (objective === undefined) {
              throw new Unsupported(
                harnessId,
                "control",
                "goal",
                "a goal on a resume without a prompt needs an objective",
              );
            }
            await goalCreate(id, { ...resumeOptions.goal, objective });
          }
          return;
        }
        if (session.held !== undefined) throw unavailable("resume", session.held);
        if (
          goalMeta !== undefined &&
          (await oneShotGoalAlreadyExists(session, goalMeta, goalPromptKey(text, attachments), "resume"))
        ) {
          return;
        }
        // The prompt is delivered like a send: a resume returns once the agent has taken it, never
        // once its turn has ended, so a reverse request of that turn is answered while it still runs.
        await deliverResume(session, text, attachments, goalMeta);
        return;
      }
      const inflight = resuming.get(id.native);
      if (inflight !== undefined) {
        await inflight.catch(() => undefined);
        continue;
      }
      const work = resumeCold(id, resumeOptions, session?.cwd ?? rememberedCwd.get(id.native), text, attachments);
      resuming.set(id.native, work);
      try {
        await work;
      } finally {
        if (resuming.get(id.native) === work) resuming.delete(id.native);
      }
      return;
    }
  }

  async function resumeCold(
    id: SessionId,
    resumeOptions: ResumeOptions | undefined,
    lastCwd: string | undefined,
    text: string,
    attachments: readonly Record<string, unknown>[] = [],
    requireIdle = false,
  ): Promise<void> {
    const mode = modeOf(resumeOptions?.mode, options.mode, MCODE_LAUNCH);
    const tools = dialect.resolveColdResumeTools
      ? dialect.resolveColdResumeTools(harnessId, id.native, resumeOptions)
      : resumeOptions?.tools;
    const systemAppend = systemAppends.resolveColdResume(id.native, resumeOptions);
    const plan = {
      ...(resumeOptions ?? {}),
      ...(tools === undefined ? {} : { tools }),
      ...(systemAppend === undefined ? {} : { systemAppend }),
    };
    const deferDefaults = dialect.defersModelDefaults?.("resume", plan, id.native) === true;
    const effortExplicit = resumeOptions?.effort !== undefined;
    const effort =
      resumeOptions?.effort ?? rememberedEffort.get(id.native) ?? (deferDefaults ? undefined : defaultEffort);
    const model = resumeOptions?.model ?? (deferDefaults ? undefined : defaultModel);
    requireLaunch(harnessId, MCODE_LAUNCH, { model, mode, effort });
    const persistedCwd =
      resumeOptions?.cwd === undefined && lastCwd === undefined
        ? await resolvePersistedWorkspaceDir(home, id.native)
        : undefined;
    const cwd = resumeOptions?.cwd ?? lastCwd ?? persistedCwd ?? process.cwd();
    const fresh = await startProcess("resume", cwd, plan, id.native);
    fresh.reverse = resumeOptions?.reverse;
    try {
      const { nativeId, appliedEffort } = await handshake(
        fresh,
        model,
        effort,
        effortExplicit,
        mode,
        id.native,
        resumeOptions?.servers,
        tools,
        requireIdle,
      );
      await queryGoalAfterResume(fresh);
      await dialect.afterHandshake?.(
        harnessId,
        "resume",
        fresh,
        tools,
        resumeOptions?.servers,
        requireIdle,
        dialectHelpers,
      );
      systemAppends.remember(nativeId, systemAppend);
      if (appliedEffort !== undefined && appliedEffort !== "") rememberedEffort.set(nativeId, appliedEffort);
      else rememberedEffort.delete(nativeId);
      rememberedCwd.set(nativeId, cwd);
      dialect.rememberStart?.(nativeId, fresh);
      sessions.set(nativeId, fresh);
      const goalMeta = prepareGoalPrompt(fresh, resumeOptions?.goal, "resume");
      // The prompt of a cold resume is delivered like a send, never waited for: its turn is
      // reported through the signs of life, and a reverse request it raises is answered by the
      // caller the resume returned to.
      if (text.length > 0 || attachments.length > 0) {
        if (
          goalMeta === undefined ||
          !(await oneShotGoalAlreadyExists(fresh, goalMeta, goalPromptKey(text, attachments), "resume"))
        ) {
          await deliverResume(fresh, text, attachments, goalMeta);
        }
      } else if (resumeOptions?.goal !== undefined) {
        const objective = resumeOptions.goal.objective;
        if (objective === undefined) {
          throw new Unsupported(
            harnessId,
            "control",
            "goal",
            "a goal on a resume without a prompt needs an objective",
          );
        }
        await goalCreate(id, { ...resumeOptions.goal, objective });
      }
    } catch (error) {
      await stopSession(fresh, !requireIdle);
      throw refusal("resume", error);
    }
  }

  async function attachIdle(id: SessionId, plan: Omit<ResumeOptions, "prompt" | "goal">): Promise<void> {
    if (disposed || sessions.has(id.native) || resuming.has(id.native)) {
      throw unavailable("resume", "the session already has a process or a launch");
    }
    dialect.checkTools(harnessId, "resume", plan.visible, plan.tools);
    const work = resumeCold(id, plan, undefined, "", [], true);
    resuming.set(id.native, work);
    try {
      await work;
    } finally {
      if (resuming.get(id.native) === work) resuming.delete(id.native);
    }
  }

  async function delegationGet(id: SessionId): Promise<DelegationGetResult> {
    const session = sessionOf(id, "delegationGet");
    if (!session.advertisedMethods.has(DELEGATION_GET)) {
      throw new Unsupported(harnessId, "control", "delegationGet", `this agent advertises no ${DELEGATION_GET}`);
    }
    const params = delegationGetParams({ sessionId: session.nativeId });
    const result = await request(session, DELEGATION_GET, params, DELEGATION_GET).catch((error: unknown) => {
      throw refusal("delegationGet", error);
    });
    const parsed = DelegationGetResultSchema.safeParse(result);
    if (!parsed.success) {
      throw unavailable("delegationGet", `${DELEGATION_GET} answered a shape this side cannot read`);
    }
    return parsed.data;
  }

  async function delegationStop(
    id: SessionId,
    stopOptions?: { readonly targetSessionId?: string },
  ): Promise<DelegationStopResult> {
    const session = sessionOf(id, "delegationStop");
    if (!session.advertisedMethods.has(DELEGATION_STOP)) {
      throw new Unsupported(harnessId, "control", "delegationStop", `this agent advertises no ${DELEGATION_STOP}`);
    }
    const params = delegationStopParams({
      sessionId: session.nativeId,
      ...(stopOptions?.targetSessionId === undefined ? {} : { targetSessionId: stopOptions.targetSessionId }),
    });
    const result = await request(session, DELEGATION_STOP, params, DELEGATION_STOP).catch((error: unknown) => {
      throw refusal("delegationStop", error);
    });
    const parsed = DelegationStopResultSchema.safeParse(result);
    if (!parsed.success) {
      throw unavailable("delegationStop", `${DELEGATION_STOP} answered a shape this side cannot read`);
    }
    return parsed.data;
  }

  async function delegationMessage(
    id: SessionId,
    messageOptions: { readonly targetSessionId: string; readonly text: string; readonly clientRequestId?: string },
  ): Promise<DelegationMessageResult> {
    const session = sessionOf(id, "delegationMessage");
    if (!session.advertisedMethods.has(DELEGATION_MESSAGE)) {
      throw new Unsupported(harnessId, "control", "delegationMessage", `this agent advertises no ${DELEGATION_MESSAGE}`);
    }
    const params = delegationMessageParams({
      sessionId: session.nativeId,
      targetSessionId: messageOptions.targetSessionId,
      text: messageOptions.text,
      ...(messageOptions.clientRequestId === undefined ? {} : { clientRequestId: messageOptions.clientRequestId }),
    });
    const result = await request(session, DELEGATION_MESSAGE, params, DELEGATION_MESSAGE).catch((error: unknown) => {
      throw refusal("delegationMessage", error);
    });
    const parsed = DelegationMessageResultSchema.safeParse(result);
    if (!parsed.success) {
      throw unavailable("delegationMessage", `${DELEGATION_MESSAGE} answered a shape this side cannot read`);
    }
    return parsed.data;
  }

  async function delegationTranscript(
    id: SessionId,
    transcriptOptions: { readonly targetSessionId: string; readonly limit?: number; readonly before?: string },
  ): Promise<DelegationTranscriptResult> {
    const session = sessionOf(id, "delegationTranscript");
    if (!session.advertisedMethods.has(DELEGATION_TRANSCRIPT)) {
      throw new Unsupported(harnessId, "control", "delegationTranscript", `this agent advertises no ${DELEGATION_TRANSCRIPT}`);
    }
    const params = delegationTranscriptParams({
      sessionId: session.nativeId,
      targetSessionId: transcriptOptions.targetSessionId,
      ...(transcriptOptions.limit === undefined ? {} : { limit: transcriptOptions.limit }),
      ...(transcriptOptions.before === undefined ? {} : { before: transcriptOptions.before }),
    });
    const result = await request(session, DELEGATION_TRANSCRIPT, params, DELEGATION_TRANSCRIPT).catch((error: unknown) => {
      throw refusal("delegationTranscript", error);
    });
    const parsed = DelegationTranscriptResultSchema.safeParse(result);
    if (!parsed.success) {
      throw unavailable("delegationTranscript", `${DELEGATION_TRANSCRIPT} answered a shape this side cannot read`);
    }
    return parsed.data;
  }

  const delegation: DelegationControl = {
    get: delegationGet,
    stop: delegationStop,
    message: delegationMessage,
    transcript: delegationTranscript,
  };

  async function goalGet(id: SessionId): Promise<GoalGetResult> {
    const session = sessionOf(id, "goal.get");
    goalGate(session, GOAL_GET);
    const params = goalGetParams({ sessionId: session.nativeId });
    const result = await request(session, GOAL_GET, params, GOAL_GET).catch((error: unknown) => {
      throw refusal("goal.get", error);
    });
    const parsed = GoalGetResultSchema.safeParse(result);
    if (!parsed.success) {
      throw unavailable("goal.get", `${GOAL_GET} answered a shape this side cannot read`);
    }
    const at = Date.now();
    if (parsed.data.goal === null) applyGoalClear(session, undefined, at);
    else applyGoalSnapshot(session, parsed.data.goal, at);
    return parsed.data;
  }

  async function goalCreate(id: SessionId, options: GoalCreateOptions): Promise<GoalResult> {
    const session = sessionOf(id, "goal.create");
    const caps = goalGate(session, GOAL_CREATE);
    const validated = GoalCreateOptionsSchema.parse(options);
    gateGoalFields(caps, validated);
    const payload: GoalCreateOptions = { ...validated };
    if (!caps.deferKickoff) delete payload.deferKickoff;
    const params = goalCreateParams({ sessionId: session.nativeId, ...payload });
    const result = await request(session, GOAL_CREATE, params, GOAL_CREATE).catch((error: unknown) => {
      throw refusal("goal.create", error);
    });
    const parsed = GoalResultSchema.safeParse(result);
    if (!parsed.success) {
      throw unavailable("goal.create", `${GOAL_CREATE} answered a shape this side cannot read`);
    }
    applyGoalSnapshot(session, parsed.data.goal, Date.now());
    return parsed.data;
  }

  async function goalPatch(id: SessionId, options: GoalPatchOptions): Promise<GoalResult> {
    const session = sessionOf(id, "goal.patch");
    const caps = goalGate(session, GOAL_PATCH);
    const validated = GoalPatchOptionsSchema.parse(options);
    gateGoalFields(caps, validated);
    const params = goalPatchParams({ sessionId: session.nativeId, ...validated });
    const result = await request(session, GOAL_PATCH, params, GOAL_PATCH).catch((error: unknown) => {
      throw refusal("goal.patch", error);
    });
    const parsed = GoalResultSchema.safeParse(result);
    if (!parsed.success) {
      throw unavailable("goal.patch", `${GOAL_PATCH} answered a shape this side cannot read`);
    }
    applyGoalSnapshot(session, parsed.data.goal, Date.now());
    return parsed.data;
  }

  async function goalClear(id: SessionId): Promise<GoalClearResult> {
    const session = sessionOf(id, "goal.clear");
    goalGate(session, GOAL_CLEAR);
    const params = goalClearParams({ sessionId: session.nativeId });
    const result = await request(session, GOAL_CLEAR, params, GOAL_CLEAR).catch((error: unknown) => {
      throw refusal("goal.clear", error);
    });
    const parsed = GoalClearResultSchema.safeParse(result);
    if (!parsed.success) {
      throw unavailable("goal.clear", `${GOAL_CLEAR} answered a shape this side cannot read`);
    }
    if (parsed.data.cleared) applyGoalClear(session, undefined, Date.now());
    return parsed.data;
  }

  const goalControl: GoalControl = {
    get: goalGet,
    create: goalCreate,
    patch: goalPatch,
    clear: goalClear,
    capabilities: (id: SessionId): GoalCapabilities | undefined => {
      const session = sessions.get(id.native);
      if (session === undefined || session.ended || session.stopping) return undefined;
      return session.goalCapabilities;
    },
  };

  async function stopSession(session: MinimaxAcpSession, cancelTurn = true): Promise<void> {
    owned.delete(session);
    forget(session);
    const child = session.child;
    const gone = (): boolean => child.exitCode !== null || child.signalCode !== null;
    if (!gone() && !session.stopping) {
      if (cancelTurn && session.nativeId !== "") session.notify("session/cancel", { sessionId: session.nativeId });
      session.stopping = true;
    }
    session.end(undefined);
    if (child.pid === undefined) return;
    await stopProcessGroup(child, { graceMs: stopGraceMs });
    if (session.hasMarkedServers) await stopMarked(session.mark);
  }

  const control: McodeSessionControl = {
    contextChannels: { turnContext: true, emptyStart: true, systemAppend: { start: true, coldResume: true } },
    delegation,
    goal: goalControl,

    async start(startOptions: StartOptions): Promise<StartedSession> {
      if (disposed) throw unavailable("start", "the control side is closed");
      dialect.checkTools(harnessId, "start", startOptions.visible, startOptions.tools);
      const attachments = await resolveImageAttachments("start", startOptions.prompt.attachments);
      const deferDefaults = dialect.defersModelDefaults?.("start", startOptions) === true;
      const model = startOptions.model ?? (deferDefaults ? undefined : defaultModel);
      const effortExplicit = startOptions.effort !== undefined;
      const effort = startOptions.effort ?? (deferDefaults ? undefined : defaultEffort);
      const mode = modeOf(startOptions.mode, options.mode, MCODE_LAUNCH);
      requireLaunch(harnessId, MCODE_LAUNCH, { model, effort, mode });
      const cwd = startOptions.cwd ?? process.cwd();
      const session = await startProcess("start", cwd, startOptions);
      session.reverse = startOptions.reverse;
      let nativeId: string;
      let appliedEffort: string | undefined;
      let goalMeta: GoalPromptMeta | undefined;
      try {
        const handshaken = await handshake(
          session,
          model,
          effort,
          effortExplicit,
          mode,
          undefined,
          startOptions.servers,
          startOptions.tools,
        );
        nativeId = handshaken.nativeId;
        appliedEffort = handshaken.appliedEffort;
        await dialect.afterHandshake?.(
          harnessId,
          "start",
          session,
          startOptions.tools,
          startOptions.servers,
          false,
          dialectHelpers,
        );
        goalMeta = prepareGoalPrompt(session, startOptions.goal, "start");
      } catch (error) {
        await stopSession(session);
        throw refusal("start", error);
      }
      sessions.set(nativeId, session);
      systemAppends.remember(nativeId, startOptions.systemAppend);
      if (appliedEffort !== undefined && appliedEffort !== "") {
        rememberedEffort.set(nativeId, appliedEffort);
      } else {
        rememberedEffort.delete(nativeId);
      }
      rememberedCwd.set(nativeId, cwd);
      dialect.rememberStart?.(nativeId, session);
      const id = makeSessionId(harnessId, nativeId);
      try {
        await startOptions.named?.(id);
      } catch (error) {
        await stopSession(session);
        throw error;
      }
      const text = promptText(startOptions.prompt);
      if (text.length === 0 && attachments.length === 0) {
        if (startOptions.goal !== undefined) {
          const objective = startOptions.goal.objective;
          if (objective === undefined) {
            await stopSession(session);
            throw new Unsupported(
              harnessId,
              "control",
              "goal",
              "a goal on a start without a prompt needs an objective",
            );
          }
          try {
            await goalCreate(id, { ...startOptions.goal, objective });
          } catch (error) {
            await stopSession(session);
            throw refusal("start", error);
          }
        }
        return { session: id, mode };
      }
      try {
        return { session: id, first: await deliver(session, text, attachments, "send", goalMeta), mode };
      } catch (error) {
        await stopSession(session);
        throw error instanceof InputNotSent
          ? unavailable("start", `the first message could not be written: ${error.message}`)
          : error;
      }
    },

    resume,

    async send(id: SessionId, message: string, sendOptions?: SendOptions): Promise<DeliveryReceipt> {
      const attachments = await resolveImageAttachments("send", sendOptions?.attachments);
      const session = sessions.get(id.native);
      if (session === undefined || session.ended || session.stopping) {
        throw new InputNotSent(harnessId, "send", `there is no running session "${id.native}"`);
      }
      if (session.held !== undefined) throw new InputNotSent(harnessId, "send", session.held);
      const at = Date.now();
      const goalMeta = prepareGoalPrompt(session, sendOptions?.goal, "send");
      if (
        goalMeta !== undefined &&
        (await oneShotGoalAlreadyExists(session, goalMeta, goalPromptKey(message, attachments), "send"))
      ) {
        return { status: "handled", at };
      }
      if (
        sendOptions?.into === "turn" &&
        attachments.length === 0 &&
        goalMeta === undefined &&
        session.running &&
        session.steerable
      ) {
        const turn = session.current;
        try {
          await request(session, "mcode/session/steer", { sessionId: session.nativeId, text: message }, "the steer");
          return { status: "delivered", turn, at };
        } catch (error) {
          if (session.ended || session.stopping) {
            throw new InputPossiblySent(harnessId, "send", refusal("send", error).message);
          }
          const steerNotTaken =
            error instanceof AgentRefusal && (dialect.isSteerNotTaken?.(error.code, error.data) ?? false);
          if (!steerNotTaken && (!(error instanceof RequestFailed) || error.dispatch === "uncertain")) {
            const reason = error instanceof Error ? error.message : String(error);
            throw new InputPossiblySent(harnessId, "send", `${reason}; whether the message reached the turn is unknown`);
          }
        }
      }
      return await deliver(session, message, attachments, "send", goalMeta);
    },

    async interrupt(id: SessionId): Promise<void> {
      const session = sessionOf(id, "interrupt");
      if (!session.running) throw unavailable("interrupt", "no turn is running");
      session.dropQueue("the turn was interrupted");
      session.notify("session/cancel", { sessionId: session.nativeId });
      session.cancelAsking();
      const confirmed = await Promise.race([
        session.whenIdle().then(() => true),
        sleep(cancelGraceMs).then(() => false),
      ]);
      if (!confirmed) throw unavailable("interrupt", "the agent did not confirm the cancel");
    },

    async ask<T>(id: SessionId, askOptions: AskOptions<T>): Promise<AskAnswer<T>> {
      const attachments = await resolveImageAttachments("send", askOptions.prompt.attachments);
      const session = sessionOf(id, "ask");
      const schema = askOptions.schema;
      const jsonSchema = z.toJSONSchema(schema, { io: "output", unrepresentable: "any" }) as Record<
        string,
        unknown
      >;
      const instruction = [
        promptText(askOptions.prompt),
        "",
        "Answer with JSON only, matching this schema exactly:",
        JSON.stringify(jsonSchema),
      ].join("\n");

      const result = await turnOn(session, instruction, "ask", attachments);
      if (result.stopReason !== STOP_TURN) {
        throw unavailable("ask", `the agent ended the question with "${result.stopReason}"`);
      }
      const parsed = parseJson(result.text);
      const checked = schema.safeParse(parsed.value);
      if (checked.success) return { session: id, value: checked.data, at: timestamp(Date.now()) };

      throw new AskAnswerValidationError(
        harnessId,
        checked.error.issues,
        `the answer did not pass the schema: ${issueKinds(checked.error)}; ACP ${answerShape(parsed)}, ${result.text.length} chars, ${result.chunks} text chunks, ${result.messages} named messages`,
      );
    },

    life(id: SessionId): AsyncIterable<LifeEvent> {
      const session = sessionOf(id, "life");
      return session.hub.stream();
    },

    async state(id: SessionId): Promise<SessionState> {
      const session = sessions.get(id.native);
      if (session === undefined || session.ended || session.stopping) return "unknown";
      return session.running || session.hasActiveGoal() ? "running" : "idle";
    },

    delegationGet,
    delegationStop,
    delegationMessage,
    delegationTranscript,

    async setModel(id: SessionId, modelId: string): Promise<McodeSetModelResponse> {
      const session = sessionOf(id, "setModel");
      const catalog = session.modelCatalog();
      const resolved = resolveModelSelection(modelId, catalog);
      if (!resolved.ok) {
        throw unavailable("setModel", resolved.error);
      }
      const prevMeta = session.currentModelInfo().meta;
      let reply: Record<string, unknown>;
      try {
        reply = await applyModelSelection(session, resolved.modelId);
      } catch (error) {
        throw refusal("setModel", error);
      }
      const { meta: nextMeta, multiVariant } = session.currentModelInfo();
      if (!session.materialized && session.bufferedEffort !== undefined) {
        if (!shouldPreserveBufferedEffort(prevMeta, nextMeta, session.bufferedEffort)) {
          session.bufferedEffort = undefined;
          rememberedEffort.delete(session.nativeId);
        }
      } else if (isThinkingEffortSuppressed(session.configOptions, nextMeta, multiVariant)) {
        rememberedEffort.delete(session.nativeId);
      }
      const parsed = McodeSetModelResponseSchema.safeParse(reply);
      if (parsed.success) return parsed.data;
      const models = parseSessionModels(reply);
      return {
        ...(models === undefined ? {} : { models }),
        ...(Array.isArray(reply["configOptions"]) ? { configOptions: reply["configOptions"] as Acp.SessionConfigOption[] } : {}),
      };
    },

    modelsOf(id: SessionId): McodeSessionModels | undefined {
      const session = sessions.get(id.native);
      if (session === undefined || session.ended || session.stopping) return undefined;
      return session.models;
    },

    async listModels(): Promise<readonly HarnessModel[]> {
      if (disposed) throw unavailable("listModels", "the control side is closed");
      for (const session of sessions.values()) {
        if (session.ended || session.stopping) continue;
        const live = cacheLiveCatalog(session);
        if (live !== undefined) return live;
      }
      if (cachedLiveModels !== undefined && cachedLiveModels.length > 0) {
        return cachedLiveModels;
      }
      return readMinimaxConfigModels(home, {
        ...(defaultModel === undefined ? {} : { defaultModel }),
        builtinModels: dialect.builtinModels ?? MCODE_BUILTIN_MODELS,
      });
    },

    async close(id: SessionId): Promise<void> {
      const session = sessions.get(id.native);
      if (session === undefined) return;
      await stopSession(session);
    },

    async stop(id: SessionId): Promise<void> {
      const session = sessions.get(id.native);
      if (session === undefined) return;
      await stopSession(session);
    },

    async dispose(): Promise<void> {
      disposed = true;
      cachedLiveModels = undefined;
      await Promise.allSettled([...launching]);
      await Promise.all([...owned].map((session) => stopSession(session)));
      owned.clear();
      sessions.clear();
      systemAppends.clear();
      rememberedEffort.clear();
      rememberedCwd.clear();
      dialect.clearRemembered?.();
    },
  };

  return { control, harnessId, sessionOf, request, unavailable, attachIdle };
}

// ---------------------------------------------------------------------------
// Upstream published mcode dialect
// ---------------------------------------------------------------------------

/** The upstream dialect; internal to the package so fixture tests can keep MCP cleanup off when no servers exist. */
export const UPSTREAM_DIALECT: MinimaxAcpDialect = {
  protocol: MCODE_ACP_PROTOCOL,
  defaultBinary: DEFAULT_BINARY,
  harnessLabel: "mcode",
  artifactLabel: "MiniMax Code",
  stopMarkedAlways: true,
  builtinModels: MCODE_BUILTIN_MODELS,
  checkTools(harnessId, ability, visible, tools) {
    if (tools !== undefined && tools !== "all") {
      throw new Unsupported(
        harnessId,
        "control",
        ability,
        `${describeToolsMode(tools)}: mcode's ACP takes no tool flag, and its --permission policy belongs to \`mcode exec\``,
      );
    }
    const disabled = visible?.disabledTools ?? [];
    if (disabled.length > 0) {
      throw new Unsupported(
        harnessId,
        "control",
        ability,
        `mcode cannot switch off its tools (${disabled.map((tool) => `"${tool}"`).join(", ")})`,
      );
    }
  },
  prepareLaunch(_harnessId, _ability, binary, plan) {
    const args = ["acp"];
    if (plan.systemAppend !== undefined && plan.systemAppend.length > 0) {
      args.push("--append-system-prompt", plan.systemAppend);
    }
    return {
      program: binary,
      args,
      env: { MCODE_DISABLE_TELEMETRY: "1", MCODE_SERVER_MODE: "off", ...plan.env },
      niwaOnly: false,
      ptc: false,
    };
  },
  verifyInitialize(_harnessId, binary, ability, initialized, _session, _tools, _requireIdle, helpers) {
    if (minimaxReplyIdentity(initialized) === "ncode") {
      throw helpers.unavailable(
        ability,
        `${binary} answered as the fork, and this side speaks to the published build`,
      );
    }
  },
  updateMarks(update) {
    const info = informationalMetaOf(update);
    if (info === undefined) return { informational: false };
    return {
      informational: true,
      ...(info.compactionStage === undefined ? {} : { compactionStage: info.compactionStage }),
      ...(info.subscriptionStatus === undefined
        ? {}
        : {
            subscription: {
              status: info.subscriptionStatus,
              ...(info.nextRetryAtMs === undefined ? {} : { nextRetryAtMs: info.nextRetryAtMs }),
            },
          }),
    };
  },
  formatPromptError: formatPromptErrorDiagnostic,
};

export function mcodeControl(options: McodeControlOptions): McodeSessionControl {
  return createMinimaxAcpControl(options, UPSTREAM_DIALECT).control;
}

/** The environment variable that marks the MCP servers of one agent. */
const MARK_ENV = "NIWA_MCP_OWNER";

/** The pids of the processes that carry a mark in their environment. */
function markedPids(mark: string): number[] {
  const listed = spawnSync("ps", ["eww", "-ax", "-o", "pid=,command="], {
    encoding: "utf8",
    maxBuffer: Number.POSITIVE_INFINITY,
  }).stdout;
  const found: number[] = [];
  for (const line of listed.split("\n")) {
    if (!line.includes(`${MARK_ENV}=${mark}`)) continue;
    const pid = Number(/^\s*(\d+)/.exec(line)?.[1]);
    if (Number.isInteger(pid) && pid !== process.pid) found.push(pid);
  }
  return found;
}

/** Stop the processes that carry a mark: SIGTERM, then SIGKILL for what stays. */
async function stopMarked(mark: string): Promise<void> {
  const signalAll = (signal: NodeJS.Signals): number[] => {
    const pids = markedPids(mark);
    for (const pid of pids) {
      try {
        process.kill(pid, signal);
      } catch {
        // Already gone.
      }
    }
    return pids;
  };
  if (signalAll("SIGTERM").length === 0) return;
  await sleep(200);
  signalAll("SIGKILL");
}

/** A wait that does not hold the loop open. */
function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

/** The JSON in an answer, or the answer itself when it is not JSON. */
function parseJson(text: string): { readonly value: unknown; readonly format: "empty" | "json" | "text" } {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { value: undefined, format: "empty" };
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  const body = fenced === null ? trimmed : fenced[1]?.trim() ?? trimmed;
  try {
    return { value: JSON.parse(body), format: "json" };
  } catch {
    const start = body.search(/[[{]/);
    if (start === -1) return { value: body, format: "text" };
    try {
      return { value: JSON.parse(body.slice(start)), format: "json" };
    } catch {
      return { value: body, format: "text" };
    }
  }
}

function answerShape({ value, format }: ReturnType<typeof parseJson>): string {
  const kind = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  return `${format} (${kind})`;
}

/** Schema paths can include keys supplied by the model. */
function issueKinds(error: z.ZodError): string {
  return [...new Set(error.issues.map(({ code, path }) =>
    `${code} at ${path.length === 0 ? "root" : `depth ${path.length}`}`,
  ))].slice(0, 8).join(", ");
}
