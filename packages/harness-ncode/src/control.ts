/**
 * The control side for MiniMax Code.
 *
 * It speaks ACP — the Agent Client Protocol — over the child's stdin/stdout: a JSON-RPC
 * conversation with `mcode acp`. It never scrapes stdout: the protocol names the session, the
 * turns and the answers, and everything below is read off it.
 *
 * It owns every `mcode` child it starts, each in its own process group, and stops them itself:
 * an in-protocol `session/cancel`, then SIGTERM to the group, then SIGKILL.
 *
 * The wire discipline: the handshake, the request/reply table, the turn accounting, `followUp`
 * as a FULL `session/prompt` request (so delivery is confirmed), the FIFO queue of follow-ups,
 * and the stop ladder: in-protocol cancel, then SIGTERM, a grace window, then SIGKILL to the
 * group.
 *
 * The mcode-specific facts: the `acp` subcommand, the `initialize` protocol version (the
 * integer 1), the extension gate in `clientCapabilities` (`minimax-code/extensions`, without
 * which mcode offers no steer, no queue and no notifications), the `permissionMode` config
 * option, and the model option's compact `m:<provider>:<model>:u` encoding.
 */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { z } from "zod";

import { assertNever, NotSent, timestamp } from "@niwa-labs/core";
import type { Answer, Question } from "@niwa-labs/core";
import {
  AskAnswerValidationError,
  InputNotSent,
  InputPossiblySent,
  LifeEventHub,
  SystemAppendStore,
  describeToolsMode,
  modeOf,
  requireAttachments,
  requireLaunch,
  Unavailable,
  Unsupported,
  DEFAULT_TURN_TIMEOUT_MS,
  modelName,
  unknownVariantSigns,
  HarnessIdSchema,
  sessionId as makeSessionId,
  turnFailure,
} from "@niwa-labs/harness";
import type {
  AttachmentCapabilities,
  DelegationControl,
  Dispatch,
  LaunchCapabilities,
  PromptAttachment,
  SessionMode,
  AskAnswer,
  AskOptions,
  DeliveryReceipt,
  LifeEvent,
  McpServerSpec,
  ModelName,
  PermissionMark,
  Prompt,
  ResumeOptions,
  SendOptions,
  SessionControl,
  SessionState,
  StartOptions,
  StartedSession,
  ToolsMode,
  TurnFailure,
  TurnOutcome,
  TurnUsage,
  VisibleActions,
  SessionId,
  ReverseHandler,
} from "@niwa-labs/harness";
import { LIVE_PROCESS_REFUSAL, signalProcessGroup, spawnAgent, stopProcessGroup } from "@niwa-labs/sandbox";
import type { AgentProcess } from "@niwa-labs/sandbox";

import {
  ACP_AUTH_REQUIRED,
  acpRpcFailure,
  acpStopFailure,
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
  NCODE_ACP_PROTOCOL,
  NcodeAgentNotification,
  NcodeAgentRequest,
  NcodeInitializeMeta,
  PERMISSION_MODE_META,
  SESSION_HISTORY,
  SESSION_TOOLS,
  SessionToolsResult as SessionToolsResultSchema,
  TOOL_POLICY_META,
  TURN_STATUS,
  TURN_RESULT,
  TURN_ID_META,
  NativeTurnFailure,
  NativeTurnResult,
  TurnStatusResult,
  classifyNcodeRpcError,
  delegationGetParams,
  delegationMessageParams,
  delegationStopParams,
  delegationTranscriptParams,
  isSteerNotTakenError,
  ncodeMarks,
  ncodeSessionErrorDiagnostic,
  ncodeSessionErrorFailure,
  ncodeTurnUsage,
  parseNcodePromptResponse,
  parseNcodeSessionError,
  refusesSessionMode,
  refusesToolPolicy,
} from "./protocol.ts";
import type {
  DelegationGetResult,
  DelegationMessageResult,
  DelegationStopResult,
  DelegationTranscriptResult,
  NcodeMethod,
  NcodePermissionMark,
  NcodePermissionMode,
  NcodePromptUsage,
  NcodeSessionMeta,
  NcodeTurnMeta,
  NcodeUpdateMarks,
  SessionToolsResult,
  TurnStatusResult as TurnStatus,
} from "./protocol.ts";
import { homeOfProfile } from "./paths.ts";
import { externalToolsProgram, NCODE_EXTERNAL_TOOL_FLAGS, ncodeLauncher } from "./launcher.ts";
import { ncodeBlockOf } from "./options.ts";
import type { NcodeSessionOptions } from "./options.ts";
import { formFields, formSteps, isQuestionnaire, permissionAsk } from "./reverse.ts";

/**
 * What an ncode session takes at launch: a model and the `thinkingEffort` option, set on the
 * session, and the `permissionMode` option for a working mode. Its own `auto` is a classifier that
 * decides each tool call, so every working mode of niwa has one.
 */
export const NCODE_LAUNCH: LaunchCapabilities = {
  model: true,
  effort: ["default", "off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
  modes: ["ask", "auto", "full"],
};

/** Multimodal prompt/send attachments Ncode ACP supports (`image` via ACP `ImageContent` blocks). */
export const NCODE_ATTACHMENTS: AttachmentCapabilities = { image: true, file: false };

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
type SniffedImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

function sniffImageMime(bytes: Uint8Array): SniffedImageMime | undefined {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return undefined;
}

async function readBoundedImageFile(
  harness: SessionId["harness"],
  ability: "start" | "resume" | "send",
  filePath: string,
): Promise<{ readonly bytes: Buffer; readonly mime: SniffedImageMime }> {
  const readError = (reason: string): Error => {
    const detail = `could not read image attachment "${filePath}": ${reason}`;
    return ability === "send"
      ? new InputNotSent(harness, "send", detail)
      : new Unavailable(harness, "control", ability, detail);
  };
  let preStat;
  try {
    preStat = await stat(filePath);
  } catch (error) {
    throw readError(error instanceof Error ? error.message : String(error));
  }
  if (!preStat.isFile()) {
    throw new Unsupported(harness, "control", ability, `image attachment "${filePath}" is not a regular file`);
  }
  if (preStat.size > MAX_IMAGE_BYTES) {
    throw new Unsupported(harness, "control", ability, `image attachment "${filePath}" exceeds the ${MAX_IMAGE_BYTES} byte limit`);
  }
  let handle;
  try {
    handle = await open(filePath, "r");
  } catch (error) {
    throw readError(error instanceof Error ? error.message : String(error));
  }
  let bytes: Buffer;
  try {
    const fstat = await handle.stat();
    if (!fstat.isFile()) {
      throw new Unsupported(harness, "control", ability, `image attachment "${filePath}" is not a regular file`);
    }
    if (fstat.size > MAX_IMAGE_BYTES) {
      throw new Unsupported(harness, "control", ability, `image attachment "${filePath}" exceeds the ${MAX_IMAGE_BYTES} byte limit`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, Math.max(4096, fstat.size || 4096));
    while (true) {
      const remaining = MAX_IMAGE_BYTES + 1 - total;
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_IMAGE_BYTES) {
        throw new Unsupported(harness, "control", ability, `image attachment "${filePath}" exceeds the ${MAX_IMAGE_BYTES} byte limit`);
      }
      chunks.push(buf.subarray(0, bytesRead));
    }
    bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  } catch (error) {
    if (error instanceof Unsupported) throw error;
    throw readError(error instanceof Error ? error.message : String(error));
  } finally {
    await handle.close().catch(() => undefined);
  }
  const mime = sniffImageMime(bytes);
  if (mime === undefined) {
    throw new Unsupported(
      harness,
      "control",
      ability,
      `image attachment "${filePath}" is not a recognized image (expected PNG, JPEG, GIF, or WebP magic bytes)`,
    );
  }
  return { bytes, mime };
}

function buildPromptBlocks(
  text: string,
  attachments?: readonly Record<string, unknown>[],
): Array<Record<string, unknown>> {
  const extra = attachments ?? [];
  if (extra.length === 0) return [{ type: "text", text }];
  return text.length > 0 ? [{ type: "text", text }, ...extra] : [...extra];
}

/** The `permissionMode` of an ncode session for each working mode. */
const PERMISSION_MODES = {
  ask: "default",
  auto: "auto",
  full: "bypassPermissions",
} as const satisfies Record<SessionMode, NcodePermissionMode>;

/** The default Ncode program when the caller names none: a bare name, resolved through PATH. */
export const DEFAULT_BINARY = "ncode";

export interface NcodeControlOptions {
  /** The harness instance id: half of a session's identity. */
  readonly harness: string;
  /** The binary; a bare name is resolved through PATH (`ncode` by default). */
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
  /** The account profile, when the caller pins one. Each profile is a separate account. */
  readonly profile?: string;
  /** Default Ncode-specific session options (e.g. `{ ptc: true }`). */
  readonly ncode?: NcodeSessionOptions;
  /** The directory the installation keeps its sessions in; the home of the profile when absent. */
  readonly home?: string;
  /** How long one call (the handshake, a config option, a turn status) waits, in milliseconds. */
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
export interface NcodeSessionControl extends SessionControl {
  /** Stops a session and lets it go: the contract's release of one session. */
  close(id: SessionId): Promise<void>;

  /**
   * The built-in tool surface of one running ncode session, as `mcode/session/tools`
   * answers it: the policy, the stable catalog and the session's effective set.
   */
  toolsOf(id: SessionId): Promise<SessionToolsResult>;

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

  /** Stops a session and the process it owns. */
  stop(id: SessionId): Promise<void>;
  /** Stops every process this control side started, including a start still in progress. */
  dispose(): Promise<void>;
}

/** A request that failed, and how far it got: only an `uncertain` one may have been done. */
class RequestFailed extends Error {
  constructor(
    message: string,
    readonly dispatch: Dispatch,
  ) {
    super(message);
  }
}

/** An error the agent answered with, as JSON-RPC, and the code and structured data it came with. */
class AgentRefusal extends RequestFailed {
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

/** Whether an initialize reply advertises one of the extension methods. */
function servesMethod(reply: Record<string, unknown>, method: NcodeMethod | typeof TURN_STATUS | typeof TURN_RESULT | typeof SESSION_TOOLS): boolean {
  const meta = NcodeInitializeMeta.safeParse(reply["_meta"]);
  return meta.success && meta.data[EXTENSIONS_META].methods.includes(method);
}

/** The requests only Ncode serves (used to reject a published mcode binary in the handshake). */
const NCODE_ONLY_METHODS: readonly string[] = [TURN_STATUS, SESSION_HISTORY];

/** Whether an initialize reply came from Ncode (`"ncode"`), upstream (`"upstream"`), or neither. */
function replyIdentity(reply: Record<string, unknown>): "ncode" | "upstream" | undefined {
  const meta = NcodeInitializeMeta.safeParse(reply["_meta"]);
  if (!meta.success) return undefined;
  const methods = meta.data[EXTENSIONS_META].methods;
  return NCODE_ONLY_METHODS.some((method) => methods.includes(method)) ? "ncode" : "upstream";
}

/** Whether an initialize reply advertises the steer request. */
export function servesSteer(reply: Record<string, unknown>): boolean {
  return servesMethod(reply, "mcode/session/steer");
}

/** How often a turn this side did not send is asked about, in milliseconds. */
const FOREIGN_TURN_POLL_MS = 500;

/** The shape of an ACP model option value: `m:<provider>:<model>:<variant>`. */
const OPTION_VALUE = /^m:[^:]*:[^:]+:(?:u|v:.*)$/;

/**
 * The ACP model option value.
 *
 * A model id is `provider/model` or `provider/model#variant`, and it travels as a compact
 * record: `m:<provider>:<model>:<variant>`. The variant is `u` for "none selected" and
 * `v:<variant>` when one is named.
 *
 * The agent refuses a value it does not advertise: the options it offers are read from the
 * session, and a value outside them is "Model selection is not advertised". So the value is
 * matched against what the session advertised, and the advertised one that fits the id wins.
 *
 * A value that is already an option value is the agent's own naming of a model (the model a
 * session ran): it is taken as it is.
 */
export function ncodeModelOptionValue(
  modelId: string,
  advertised?: readonly { value: string; name?: string }[],
): string {
  if (OPTION_VALUE.test(modelId)) return modelId;
  const [modelPart = modelId, variant] = modelId.split("#", 2);
  const separator = modelPart.indexOf("/");
  const provider = separator === -1 ? "" : modelPart.slice(0, separator);
  const model = separator === -1 ? modelPart : modelPart.slice(separator + 1);
  const suffix =
    variant === undefined || variant === "" ? "u" : `v:${encodeURIComponent(variant)}`;
  const wanted = `m:${encodeURIComponent(provider)}:${encodeURIComponent(model)}:${suffix}`;

  if (advertised !== undefined && advertised.length > 0) {
    const exact = advertised.find((option) => option.value === wanted);
    if (exact !== undefined) return exact.value;
    // A variant that was named is the variant that is asked for: another one is another model's
    // behaviour, so it is left to the agent to refuse.
    if (suffix !== "u") return wanted;
    // The agent offers the same model, of the provider that was named, with other variants. A
    // variant that is empty (`v:`) means "no thinking", and some models — MiniMax-M3.1-Flash
    // among them — refuse it with an internal error, so a named variant is preferred over an
    // empty one.
    const sameModel = advertised.filter((option) => {
      const parts = option.value.split(":");
      return (
        parts.length >= 3 &&
        parts[2] === encodeURIComponent(model) &&
        (provider === "" || parts[1] === encodeURIComponent(provider))
      );
    });
    const named = sameModel.find((option) => {
      const parts = option.value.split(":");
      const variant = parts.slice(3).join(":");
      return variant.startsWith("v:") && variant.length > "v:".length;
    });
    if (named !== undefined) return named.value;
    if (sameModel.length > 0) return sameModel[0]?.value ?? wanted;
  }
  return wanted;
}

/**
 * The model an agent says a session runs: the current value of its `model` config option, as the
 * agent names it. It is an option value, so asking for it again takes it as it is.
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

// ---------------------------------------------------------------------------
// The wire
// ---------------------------------------------------------------------------

/** The fork's decision on a tool call, as niwa records it: without the fork's free-text reason. */
function permissionMarkOf(mark: NcodePermissionMark): PermissionMark {
  return { decision: mark.decision, decidedBy: mark.decidedBy, ruleKind: mark.ruleKind, mode: mark.mode };
}

/** The people waiting for a turn to settle. */
interface TurnWaiters {
  readonly resolve: (result: TurnResult) => void;
  readonly reject: (error: Error) => void;
}

/** The result of a turn. */
interface TurnResult {
  readonly stopReason: string;
  readonly text: string;
  readonly chunks: number;
  readonly messages: number;
  readonly usage?: NcodePromptUsage;
  readonly turn?: NcodeTurnMeta;
}

/** A message that waits behind the running turn. */
interface QueuedMessage {
  readonly text: string;
  readonly attachments?: readonly Record<string, unknown>[];
  /** The turn this message will run as: the receipt named it. */
  readonly turn: number;
  /** A question waits for the answer of its turn; a plain message does not. */
  readonly ask?: TurnWaiters;
  readonly structured?: boolean;
}

/** The stop reason that means the agent finished its turn. */
const STOP_TURN = "end_turn";

/** Whether a value is a JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// One session
// ---------------------------------------------------------------------------

/** One ACP session: the child, the session id and the turn accounting. */
class AcpSession {
  /** The last turn number handed out; a receipt names the number its turn will run as. */
  turn = 0;
  /** The turn that is running, when one is. */
  current = 0;
  /** Whether a turn is running. */
  running = false;
  /**
   * Whether the agent said, in its initialize reply, that it serves `mcode/session/steer`: the
   * request that lands a message in the turn that is running. Only a fork of mcode may, so
   * nothing is assumed.
   */
  steerable = false;
  /**
   * Whether the agent serves `mcode/session/turn_status`: the read of the turn a session has
   * active, whichever client started it.
   */
  statusable = false;
  /** The extension methods advertised by the agent in its `initialize` reply. */
  advertisedMethods: ReadonlySet<string> = new Set();
  nativeTurnId: string | undefined;
  recoveringNativeTurn = false;
  subscriptionExhausted = false;
  subscriptionRetryAfterMs: number | undefined;
  private lastModel: ModelName | undefined;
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
   * Whether the fork's stop goes looking for the MCP servers the agent was given: only when it was
   * given some, since nothing else was told the session's mark. Upstream mcode always looks.
   */
  hasMarkedServers = false;

  constructor(
    readonly child: AgentProcess,
    readonly cwd: string,
    readonly niwaOnly: boolean,
    readonly ptc: boolean,
    readonly turnTimeoutMs: number,
    /** How long a cancelled turn may take to answer before it is given up on. */
    readonly cancelGraceMs: number,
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
    this.nativeTurnId = this.recoverDetached ? randomUUID() : undefined;
    this.recoveringNativeTurn = false;
    this.subscriptionExhausted = false;
    this.subscriptionRetryAfterMs = undefined;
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

  /** Prefer the Ncode subscription-exhausted rate-limit mark when the turn later fails. */
  resolveFailure(fallback: TurnFailure): TurnFailure {
    return this.subscriptionExhausted
      ? turnFailure("rate-limit", {
          code: "subscription_exhausted",
          ...(this.subscriptionRetryAfterMs === undefined ? {} : { retryAfterMs: this.subscriptionRetryAfterMs }),
        })
      : fallback;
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
    const usage = ncodeTurnUsage(result.usage, result.turn, this.lastModel);
    // Only an answer that says the turn ended of itself completed it; a cancel, a refusal or a limit did not.
    if (result.stopReason === STOP_TURN) {
      this.settle("completed", {
        ...(this.structured ? {} : { answer: result.text }),
        ...(usage === undefined ? {} : { usage }),
      });
    } else {
      this.settle("failed", {
        diagnostic: result.stopReason === "unknown"
          ? "ACP returned no recognized stop reason"
          : `ACP stopped the turn: ${result.stopReason}`,
        failure: this.resolveFailure(acpStopFailure(result.stopReason)),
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
    // The waiter for this turn goes in before the prompt goes out, or the reply that ends it
    // would find nobody waiting. A question that waited gets the result of its turn; a plain
    // message has nobody waiting: a failed turn is reported by the signs of life, and the next
    // queued message drains itself.
    const settled = this.awaitTurn();
    if (next.ask === undefined) settled.catch(() => undefined);
    else settled.then(next.ask.resolve, next.ask.reject);
    this.sendPrompt(next.text, next.attachments);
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

  /**
   * Register the waiter for the turn that is about to run.
   *
   * The waiter goes in first: the reply to `session/prompt` is what ends the turn, and it may
   * arrive before the line that writes the prompt has returned. A turn that is not answered in
   * time is cancelled, and it fails when the agent answers the cancelled prompt: until then the
   * agent still holds the prompt and refuses the next one ("A prompt is already active"), so the
   * next prompt is never a second prompt at once. An agent that does not answer the cancel
   * within the grace has the turn failed all the same.
   */
  awaitTurn(): Promise<TurnResult> {
    if (this.ended) return Promise.reject(new Error("the mcode process is gone"));
    return new Promise<TurnResult>((resolve, reject) => {
      let grace: ReturnType<typeof setTimeout> | undefined;
      const timer = setTimeout(() => {
        if (this.turnWaiters !== waiters) return;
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
            // The agent can say when the turn is over: whoever waited for it is told it failed,
            // and the turn stays running until the agent lets it go, so nothing is sent into it.
            this.turnWaiters = undefined;
            waiters.reject(overdue);
            this.emit({ kind: "activity", at: Date.now(), detail: "the cancelled turn was not let go: it is followed" });
            this.follow(this.current, cancelledAt);
            return;
          }
          this.failTurn(overdue, "The turn timed out", "failed", undefined, turnFailure("harness", { code: "timeout" }));
        }, this.cancelGraceMs);
      }, this.turnTimeoutMs);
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
    this.client.notify(method, params);
  }

  /**
   * Send one `session/prompt` for the running turn.
   *
   * The reply to it is what ends the turn: it carries the stop reason, and the text that was
   * streamed while it ran. The reason is returned when the line could not be written at all.
   */
  sendPrompt(
    text: string,
    attachments?: readonly Record<string, unknown>[],
  ): { readonly dispatch: Dispatch; readonly error: string } | undefined {
    const turn = this.current;
    let failed: { readonly dispatch: Dispatch; readonly error: string } | undefined;
    this.client.send(
      "session/prompt",
      {
        sessionId: this.nativeId,
        prompt: buildPromptBlocks(text, attachments),
        ...(this.nativeTurnId === undefined ? {} : { _meta: { [TURN_ID_META]: this.nativeTurnId } }),
      },
      (outcome) => {
        // A line the child's input refused, or failed on, is told before `send` returns.
        if (!outcome.ok && (outcome.dispatch === "unsent" || (outcome.dispatch === "uncertain" && outcome.code === undefined && outcome.timedOut === undefined))) {
          failed = { dispatch: outcome.dispatch, error: outcome.error };
        }
        this.promptAnswered(turn, outcome);
      },
      { timeoutMs: null },
    );
    return failed;
  }

  /**
   * The answer to the prompt of `turn`. Only the answer of the turn that is running ends a turn:
   * the late answer of a turn that was given up on says nothing about the one that came after it.
   */
  promptAnswered(turn: number, outcome: RpcOutcome): void {
    if (turn !== this.current || !this.running) return;
    if (!outcome.ok) {
      const data = outcome.data;
      if (isRecord(data) && data["code"] === "turn_detached" &&
        this.recoverDetached && this.nativeTurnId !== undefined) {
        if (data["turnId"] !== this.nativeTurnId) {
          const reason = "Ncode detached a different turn than the one Niwa sent";
          this.failTurn(new Error(reason), reason, "unknown", reason);
        } else {
          this.recoverDetached(turn, this.nativeTurnId);
        }
        return;
      }
      if (this.nativeTurnId !== undefined) {
        const failure = NativeTurnFailure.safeParse(data);
        if (failure.success && failure.data.turnId === this.nativeTurnId) {
          const diagnostic = failure.data.reason ?? "Ncode recorded the turn as failed";
          this.failTurn(
            new Error(diagnostic),
            diagnostic,
            "failed",
            undefined,
            this.resolveFailure(turnFailure("harness", { code: "turn_failed" })),
          );
          return;
        }
      }
      const sessionError = parseNcodeSessionError(outcome.code, outcome.data);
      if (sessionError !== undefined) {
        this.failTurn(
          new AgentRefusal(outcome.error, outcome.code, outcome.dispatch, outcome.data),
          ncodeSessionErrorDiagnostic(sessionError),
          "failed",
          undefined,
          ncodeSessionErrorFailure(sessionError),
        );
        return;
      }
      // Generic RPC error text can include provider payloads. Keep only the protocol code in the journal.
      const reason = outcome.code === undefined
        ? new Error(outcome.error)
        : new AgentRefusal(outcome.error, outcome.code, outcome.dispatch, outcome.data);
      const diagnostic = outcome.code !== undefined
        ? `ACP rejected the prompt (RPC code ${outcome.code})`
        : outcome.timedOut ? "ACP did not answer the prompt in time" : "ACP could not deliver the prompt";
      const rpcFailure = classifyNcodeRpcError(outcome.data) ?? acpRpcFailure(outcome);
      const failure = outcome.code === ACP_AUTH_REQUIRED || rpcFailure.kind === "auth"
        ? rpcFailure
        : this.resolveFailure(rpcFailure);
      this.failTurn(reason, diagnostic, "failed", undefined, failure);
      return;
    }
    if (this.overdue !== undefined) {
      // The answer to a prompt that was cancelled for its time: the turn is over now, and it failed.
      this.failTurn(this.overdue, "The turn timed out", "failed", undefined, turnFailure("harness", { code: "timeout" }));
      return;
    }
    const parsed = parseNcodePromptResponse(outcome.result);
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
// The control side
// ---------------------------------------------------------------------------

export function ncodeControl(options: NcodeControlOptions): NcodeSessionControl {
  const binary = options.binary ?? DEFAULT_BINARY;
  const launcher = ncodeLauncher(binary);
  const permissions = options.permissions ?? "allow";
  const callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const cancelGraceMs = options.cancelGraceMs ?? callTimeoutMs;
  const turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
  const stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
  const defaultModel = options.model;
  const defaultEffort = options.effort;
  const defaultPtc = options.ncode?.ptc === true;
  const harnessId = HarnessIdSchema.parse(options.harness);
  const home = options.home ?? homeOfProfile(options.profile);

  /** The sessions reachable by id. */
  const sessions = new Map<string, AcpSession>();
  /** Every child this side started and has not seen close, so none can be forgotten. */
  const owned = new Set<AcpSession>();
  /** The processes being started: not owned yet, so a dispose waits for them. */
  const launching = new Set<Promise<AcpSession>>();
  let disposed = false;

  /**
   * Ncode takes the two isolation flags and the ACP tool policy (`_meta["minimax-code/toolPolicy"]`):
   * an allow-list is checked against the binary's own advertisement in the handshake, so a build too
   * old for it is refused by name before any session is asked for.
   */
  function checkTools(ability: string, visible: VisibleActions | undefined): void {
    const disabled = visible?.disabledTools ?? [];
    if (disabled.length > 0) {
      throw new Unsupported(
        harnessId,
        "control",
        ability,
        `ncode cannot switch off its tools (${disabled.map((tool) => `"${tool}"`).join(", ")})`,
      );
    }
  }

  function unavailable(ability: string, detail: string): Unavailable {
    return new Unavailable(harnessId, "control", ability, detail);
  }

  async function resolveImageAttachments(
    ability: "start" | "resume" | "send",
    attachments: readonly PromptAttachment[] | undefined,
  ): Promise<Array<Record<string, unknown>>> {
    requireAttachments(harnessId, ability, NCODE_ATTACHMENTS, attachments);
    if (attachments === undefined || attachments.length === 0) return [];
    const blocks: Array<Record<string, unknown>> = [];
    for (const attachment of attachments) {
      const { source } = attachment;
      if ("base64" in source) {
        blocks.push({ type: "image", data: source.base64, mimeType: source.mime });
        continue;
      }
      if ("path" in source) {
        const { bytes, mime } = await readBoundedImageFile(harnessId, ability, source.path);
        blocks.push({ type: "image", data: bytes.toString("base64"), mimeType: mime });
        continue;
      }
      throw new Unsupported(harnessId, "control", ability, "artifact attachment sources are not supported directly by Ncode");
    }
    return blocks;
  }

  /** Whether a live session already runs in this tool mode: the isolation flag and the allow-list as a set. */
  function sameToolMode(mode: ToolsMode, session: AcpSession): boolean {
    if ((mode === "niwa-only") !== session.niwaOnly) return false;
    if (typeof mode !== "object") return session.toolAllow === undefined;
    if (session.toolAllow === undefined) return false;
    const wanted = [...mode.allow].sort().join("\u0000");
    const held = [...session.toolAllow].sort().join("\u0000");
    return wanted === held;
  }

  /** Whether two tool modes name the same allowance, order aside. */
  function sameToolAllowance(a: ToolsMode | undefined, b: ToolsMode | undefined): boolean {
    if (a === b) return true;
    if (typeof a !== "object" || typeof b !== "object") return false;
    return a.allow.length === b.allow.length && [...a.allow].every((name) => b.allow.includes(name));
  }

  /**
   * A failure of the wire, as the refusal the contract names. A `NotSent` refusal — an ability
   * this build cannot hold, such as a tool mode its ACP has no capability for — passes through
   * as it is: the contract names `Unsupported`, never a wire failure in its place.
   */
  function refusal(ability: string, error: unknown): Error {
    if (error instanceof NotSent) return error;
    if (error instanceof Unavailable) return error;
    return unavailable(ability, error instanceof Error ? error.message : String(error));
  }

  // -- the wire -------------------------------------------------------------

  /** A line of the child's stdout that is not JSON: a warning, never a crash. */
  function handleGarbage(session: AcpSession, line: string): void {
    session.emit({
      kind: "activity",
      at: Date.now(),
      detail: session.running && session.structured
        ? "an ACP frame could not be read"
        : `a line of the agent's output could not be read: ${line.slice(0, 200)}`,
    });
  }

  /** The protocol of Ncode, as the unknowns it records name it. */
  const protocol = NCODE_ACP_PROTOCOL;

  /** A message the snapshot of the protocol does not know: recorded as it came, never a crash. */
  function emitUnknown(session: AcpSession, unknown: UnknownVariant): void {
    for (const sign of unknownVariantSigns(Date.now(), unknown.protocol, unknown.variant, unknown.raw)) session.emit(sign);
  }

  /** Refuse a request of the agent, so it never waits on this side. */
  function refuse(session: AcpSession, requestId: RequestId, method: string): void {
    session.client.refuse(requestId, -32601, `niwa does not serve ${method}`);
  }

  /** Refuse a request of a known method whose params do not fit it, with the fields that do not. */
  function refuseParams(session: AcpSession, requestId: RequestId, method: string, invalid: string): void {
    session.client.refuse(requestId, -32602, `invalid params of ${method}: ${invalid}`);
  }

  /** A request of the agent: a permission or a questionnaire is answered, anything else refused. */
  function answerRequest(session: AcpSession, requestId: RequestId, message: AgentRequest): void {
    const read = readVariant(NcodeAgentRequest, message, protocol, acpVariant);
    if (!read.ok) {
      emitUnknown(session, read.unknown);
      if (read.invalid === undefined) refuse(session, requestId, read.unknown.variant);
      else refuseParams(session, requestId, read.unknown.variant, read.invalid);
      return;
    }
    const asked = read.value;
    // The params as they came, with what the snapshot of the protocol does not name.
    const params = isRecord(message.params) ? message.params : undefined;
    switch (asked.method) {
      case "session/request_permission":
        void answerPermission(session, requestId, asked.params, params);
        return;
      case "elicitation/create":
        if (session.reverse === undefined) refuse(session, requestId, asked.method);
        else void answerElicitation(session, requestId, params, session.reverse);
        return;
      // The client advertises no file system, no terminal and no MCP transport, and ncode asks for none.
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
        assertNever(asked, "ncode ACP request");
    }
  }

  /** A notification: each one is a sign of life, so a silent run and a hung run do not look the same. */
  function handleNotification(session: AcpSession, message: AgentNotification): void {
    const read = readVariant(NcodeAgentNotification, message, protocol, acpVariant);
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
        const marks = ncodeMarks(update);
        handleUpdate(session, update, marks, at);
        return;
      }
      case "$/cancel_request": {
        // The agent stopped waiting for the answer to one of its requests.
        const requestId = notification.params.requestId;
        if (requestId !== null) session.cancelAsking(String(requestId));
        return;
      }
      // The end of a questionnaire niwa answers in one reply, a message of an MCP transport niwa does
      // not offer, and the session, queue, goal and delegation news of the extensions: niwa keeps its
      // own queue and turns, so each is only a sign of life.
      case "elicitation/complete":
      case "mcp/message":
      case "mcode/session/current_session_update":
      case "mcode/session/queue_update":
      case "mcode/session/goal_update":
      case "mcode/session/delegation_update":
        session.emit({ kind: "activity", at, detail: notification.method });
        return;
      default:
        assertNever(notification, "ncode ACP notification");
    }
  }

  /** One `session/update`, with what the fork marked it with (nothing, for upstream). */
  function handleUpdate(session: AcpSession, update: Acp.SessionUpdate, marks: NcodeUpdateMarks, at: number): void {
    if (marks.subscription !== undefined) {
      if (marks.subscription.status === "exhausted") {
        session.subscriptionExhausted = true;
        session.subscriptionRetryAfterMs =
          marks.subscription.nextRetryAtMs !== undefined && Number.isFinite(marks.subscription.nextRetryAtMs)
            ? Math.max(0, Math.round(marks.subscription.nextRetryAtMs - at))
            : undefined;
      } else if (marks.subscription.status === "recovered") {
        session.subscriptionExhausted = false;
        session.subscriptionRetryAfterMs = undefined;
      }
    }
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        // Service speech rides the same channel as the answer: it must never end up in the
        // text the caller reads.
        if (marks.informational) {
          if (marks.compactionStage === "installed") {
            session.emit({ kind: "compacted", at });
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
        const tool = session.noteToolCall(update.toolCallId, update.title, terminal);
        const permission = marks.permission === undefined ? undefined : permissionMarkOf(marks.permission);
        session.emit({
          kind: "activity",
          at,
          detail: update.sessionUpdate,
          ...(tool === undefined ? {} : { tool }),
          ...(permission === undefined ? {} : { permission }),
        });
        return;
      }
      case "agent_thought_chunk":
        // A thought delta can mark a new message before its text arrives.
        if (session.structured && update.messageId) {
          session.appendText("", update.messageId);
        }
        session.emit({ kind: "activity", at, detail: update.sessionUpdate });
        return;
      case "config_option_update":
        session.reportModel(currentModelOf(update.configOptions));
        session.emit({ kind: "activity", at, detail: update.sessionUpdate });
        return;
      // The replayed history, the plan, the commands, the mode, the
      // session's title and the usage: none is part of the answer, each a sign of life.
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

  /**
   * Answer the agent's permission request.
   *
   * A session with a place for its reverse requests sends the request there, as a question; any
   * other session answers by its policy. The agent offers its options and this side picks one of
   * them, always a once-only one: an id the agent did not offer is not a choice. When nothing
   * fits the decision, the request is cancelled.
   */
  async function answerPermission(
    session: AcpSession,
    requestId: RequestId,
    asked: Acp.RequestPermissionRequest,
    params: Record<string, unknown> | undefined,
  ): Promise<void> {
    if (session.reverse !== undefined) {
      const ask = permissionAsk(params);
      const [answer] = (await reverseAnswer(session, session.reverse, requestId, [ask.question], "session/request_permission", params)) ?? [];
      replyTo(session, requestId, { outcome: answer === undefined ? { outcome: "cancelled" } : ask.outcomeOf(answer) });
      return;
    }

    // A question for a person is not a tool to be allowed: with nobody to ask, it ends as cancelled.
    if (isQuestionnaire(params)) {
      session.emit({ kind: "activity", at: Date.now(), detail: "a question was left unanswered: the session has nowhere to ask it" });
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

  /**
   * Answer the questionnaire of the agent (`elicitation/create`), one niwa question for each of
   * its steps. A step left without an answer ends the questionnaire: the agent is told it was
   * cancelled, and nothing is answered for the person.
   */
  async function answerElicitation(
    session: AcpSession,
    requestId: RequestId,
    params: Record<string, unknown> | undefined,
    handler: ReverseHandler,
  ): Promise<void> {
    const steps = formSteps(params);
    if (steps === undefined) {
      session.client.refuse(requestId, -32602, "the questionnaire is not a form niwa can ask");
      return;
    }
    const answers = await reverseAnswer(session, handler, requestId, steps.map((step) => step.question), "elicitation/create", params);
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

  /**
   * Hand questions to the place a session's reverse requests go, one after the other, and wait for
   * the answers. The agent's wait is the request's: when the agent stops waiting (a cancel, the
   * end of the turn, the end of the process) the questions are aborted and nothing is returned.
   * A handler that fails, or answers nothing, ends the wait as no answer.
   */
  async function reverseAnswer(
    session: AcpSession,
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

  /** Answer a request of the agent, once. */
  function replyTo(session: AcpSession, requestId: RequestId, result: Record<string, unknown>): void {
    session.client.reply(requestId, result);
  }

  // -- the child ------------------------------------------------------------

  /** The id of a session that is gone no longer names it, unless a newer process of the same session took the id. */
  function forget(session: AcpSession): void {
    if (sessions.get(session.nativeId) === session) sessions.delete(session.nativeId);
  }

  /**
   * Spawn one agent and wire its streams. Process mode (`MCODE_SERVER_MODE=off`): the agent lives
   * in this process of its own, with the environment of its session, not in the shared daemon
   * `mcoded`, which no wrapper reaches and which could not tell one session's environment from
   * another's.
   */
  async function startProcess(
    ability: "start" | "resume",
    cwd: string,
    plan: Pick<StartOptions, "env" | "box" | "tools" | "systemAppend"> & { readonly ptc?: boolean },
  ): Promise<AcpSession> {
    const launch = launchProcess(ability, cwd, plan);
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
    plan: Pick<StartOptions, "env" | "box" | "tools" | "systemAppend"> & { readonly ptc?: boolean },
  ): Promise<AcpSession> {
    const args = ["acp"];
    const niwaOnly = plan.tools === "niwa-only";
    const ptc = plan.ptc === true;
    let program = binary;
    const env: Record<string, string> = { MCODE_DISABLE_TELEMETRY: "1", MCODE_SERVER_MODE: "off", ...plan.env };
    if (niwaOnly) {
      // Recheck the bound path on every launch. A launcher can have been replaced since binding.
      // Only the host's PATH may resolve the interpreter of a launcher with an env shebang.
      const isolated = launcher === undefined ? undefined : externalToolsProgram(launcher);
      if (launcher === undefined || isolated === undefined) {
        throw new Unsupported(harnessId, "control", ability, "niwa-only requires an Ncode executable with both --no-builtin-tools and --session-mcp-only");
      }
      program = isolated;
      env.PATH = launcher.searchPath;
      env.MCODE_SERVER_MODE = "off";
      args.push(...NCODE_EXTERNAL_TOOL_FLAGS);
    }
    if (ptc) {
      args.push("--ptc");
    }
    if (plan.systemAppend !== undefined && plan.systemAppend.length > 0) {
      args.push("--append-system-prompt", plan.systemAppend);
    }
    if (options.profile !== undefined) args.push("--profile", options.profile);
    const child = await spawnAgent({
      harness: harnessId,
      program,
      args,
      cwd,
      env,
      detached: true,
      box: plan.box,
    });
    if (disposed) {
      // The control side was closed while the process was being started: nothing owns it yet, so it goes here.
      await stopProcessGroup(child, { graceMs: 0, killGraceMs: stopGraceMs });
      throw unavailable("start", "the control side is closed");
    }
    const session = new AcpSession(child, cwd, niwaOnly, ptc, turnTimeoutMs, cancelGraceMs);
    owned.add(session);

    // Keep swallowing late async EPIPE on stdin even after `wire.close()` detaches its listeners.
    child.stdin?.on("error", () => undefined);

    session.wire = attachStdioAcp(child, {
      canWrite: () => !session.ended && !session.stopping,
      onRequest: (request) => answerRequest(session, request.id, request),
      onNotification: (notification) => handleNotification(session, notification),
      onUnreadable: (line) => handleGarbage(session, line),
      onOverflow: () => {
        // One line longer than the budget is a transport failure, not a session.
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
      // Whatever the agent started may outlive it; the group is the unit of cleanup, and the MCP
      // servers it was given, which are in no group of its own, go by their mark.
      signalProcessGroup(child, "SIGKILL");
      // A stop that is under way reaps them itself.
      if (!session.stopping) void stopMarked(session.mark);
      const stderr = session.wire.stderr.text().trim();
      session.end(
        `${binary} exited with code ${String(code)}${stderr === "" ? "" : `: ${stderr}`}`,
      );
    });
    child.once("error", (error: Error) => {
      owned.delete(session);
      if (!session.stopping) void stopMarked(session.mark);
      session.end(`${binary} could not be run: ${error.message}`);
    });

    return session;
  }

  /**
   * Send a request and wait for its reply. A failure is a `RequestFailed` that says how far the
   * request got: an error of the agent is an `AgentRefusal` with its code, and refused only when the
   * code says nothing ran; an answer that did not come in time is uncertain, since whether the
   * agent acted on the request is unknown.
   */
  async function request(
    session: AcpSession,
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

  /** The refusal of an old daemon, which cannot take the mode or the tool policy of a session, as an error that says what to do. */
  function withModeSupport(error: unknown, method: string): unknown {
    if (error instanceof AgentRefusal && refusesSessionMode(error.code, error.message)) {
      return new Error(
        `${method} was refused: the running mcode daemon cannot take a permission mode per session; restart mcoded (the agent said: ${error.message})`,
      );
    }
    if (error instanceof AgentRefusal && refusesToolPolicy(error.code, error.message)) {
      return new Error(
        `${method} was refused: the running mcode daemon cannot take a tool policy per session; restart mcoded (the agent said: ${error.message})`,
      );
    }
    return error;
  }

  /** The handshake: initialize, then session/new or session/load, then the config options. */
  async function handshake(
    session: AcpSession,
    model: string | undefined,
    effort: string | undefined,
    mode: SessionMode,
    existing: string | undefined,
    servers: readonly McpServerSpec[] | undefined,
    tools?: ToolsMode,
    requireIdle = false,
  ): Promise<string> {
    const initialized = await request(
      session,
      "initialize",
      {
        protocolVersion: 1,
        clientInfo: { name: "niwa", version: "0.1.0" },
        // A session that has a place for its reverse requests can be asked a questionnaire as a form.
        clientCapabilities: {
          _meta: EXTENSION_META,
          ...(session.reverse === undefined ? {} : { elicitation: { form: {} } }),
        },
      },
      "the initialize handshake",
    );
    // Executables can be overridden or installed under aliases. Refuse a binary that does not
    // answer as Ncode before sending it a session request.
    const answered = replyIdentity(initialized);
    if (answered !== "ncode") {
      throw unavailable(
        existing === undefined ? "start" : "resume",
        `${binary} answered as ${answered === undefined ? "a build that names no lineage" : "the published build"}, and this side speaks to the fork`,
      );
    }
    const initMeta = NcodeInitializeMeta.safeParse(initialized["_meta"]);
    session.advertisedMethods = new Set(initMeta.success ? initMeta.data[EXTENSIONS_META].methods : []);
    session.steerable = servesSteer(initialized);
    session.statusable = servesMethod(initialized, TURN_STATUS);
    if (requireIdle && !session.statusable) {
      throw unavailable("resume", "the exact native session could not be confirmed idle");
    }
    if (servesMethod(initialized, TURN_RESULT)) {
      session.recoverDetached = (turn, nativeTurnId) => void followNativeTurn(session, turn, nativeTurnId);
    }
    if (session.statusable) {
      session.follow = (turn, cancelledAt) => {
        if (session.recoverDetached && session.nativeTurnId) {
          session.recoverDetached(turn, session.nativeTurnId);
        } else {
          void followForeignTurn(session, turn, cancelledAt);
        }
      };
    }

    // An exact tool set rides Ncode's own ACP capability: a build that does not advertise
    // `mcode/session/tools` cannot hold a session to it, and the request is refused here — a
    // tool left on silently would be a promise broken.
    const toolAllow = typeof tools === "object" ? [...tools.allow] : undefined;
    if (typeof tools === "object" && !servesMethod(initialized, SESSION_TOOLS)) {
      throw new Unsupported(
        harnessId,
        "control",
        existing === undefined ? "start" : "resume",
        `${describeToolsMode(tools)}: this ncode build advertises no ${SESSION_TOOLS}, so it cannot hold a session to an exact tool set`,
      );
    }

    const permissionMode = PERMISSION_MODES[mode];
    const params: Record<string, unknown> = { cwd: session.cwd, mcpServers: mcpServersOf(servers, session.mark) };
    session.hasMarkedServers = (servers?.length ?? 0) > 0;
    const method = existing === undefined ? "session/new" : "session/load";
    if (existing !== undefined) params["sessionId"] = existing;
    // Ncode binds the mode of a session on each open: a load that names none opens it in
    // `default`, not in the mode it had before. The tool policy binds beside it: a load that
    // names none keeps the tools the session already had (Ncode narrows, never widens).
    params["_meta"] = {
      [PERMISSION_MODE_META]: permissionMode,
      ...(toolAllow === undefined ? {} : { [TOOL_POLICY_META]: { allow: toolAllow } }),
    } satisfies NcodeSessionMeta;
    const result = await request(session, method, params, method).catch((error: unknown) => {
      throw withModeSupport(error, method);
    });
    // ACP `session/load` answers without a session id (the session is the one that was asked
    // for); only `session/new` names one.
    const reported = existing !== undefined ? existing : result["sessionId"];
    if (typeof reported !== "string" || reported === "") {
      throw new Error(`${method} did not return a session id`);
    }
    if (existing !== undefined && typeof result["sessionId"] === "string" && result["sessionId"] !== existing) {
      throw new Error("the agent named another session than the one that was resumed");
    }
    session.named(reported);
    // Establish idle before issuing config changes to the loaded conversation.
    if (requireIdle) await confirmIdle(session);
    session.toolAllow = toolAllow;
    if (existing !== undefined && toolAllow === undefined && servesMethod(initialized, SESSION_TOOLS)) {
      const listing = SessionToolsResultSchema.parse(
        await request(session, SESSION_TOOLS, { sessionId: reported }, SESSION_TOOLS),
      );
      if (listing.policy.mode === "allow") {
        if (tools !== undefined) {
          throw new Unsupported(harnessId, "control", "resume", "the session holds a persisted exact tool set");
        }
        session.toolAllow = listing.policy.allow;
      }
    }
    // Remembered for the cold resume that names no mode: the session keeps the
    // tools it was started with (the contract's rule), so this side re-sends
    // them instead of letting a fresh process widen the session to legacy.
    if (session.toolAllow !== undefined) rememberedTools.set(reported, { allow: session.toolAllow });
    else if (tools === "niwa-only") rememberedTools.set(reported, tools);
    else rememberedTools.delete(reported);

    // The model and the permission mode are config options, applied after the session opens.
    // The model must be one the session advertises: the agent refuses anything else.
    const settings: Array<{ configId: string; value: unknown }> = [];
    settings.push({ configId: "permissionMode", value: permissionMode });
    if (model !== undefined) {
      const advertised = (
        (result["configOptions"] as Array<Record<string, unknown>> | undefined) ?? []
      )
        .filter((option) => option["id"] === "model" || option["configId"] === "model")
        .flatMap((option) => (option["options"] as Array<Record<string, unknown>> | undefined) ?? [])
        .map((option) => ({
          value: String(option["value"] ?? ""),
          name: typeof option["name"] === "string" ? option["name"] : undefined,
        }));
      settings.push({ configId: "model", value: ncodeModelOptionValue(model, advertised) });
    }
    // The agent refuses an effort the selected model does not advertise, and the start fails.
    if (effort !== undefined && effort !== "") settings.push({ configId: "thinkingEffort", value: effort });
    // Each answer to a setting lists the options as they stand: the last one that does says the model the session runs.
    let listed: unknown = result["configOptions"];
    for (const setting of settings) {
      const applied = await request(
        session,
        "session/set_config_option",
        { sessionId: reported, configId: setting.configId, value: setting.value },
        "session/set_config_option",
      );
      listed = applied["configOptions"] ?? listed;
    }
    const running = currentModelOf(listed);
    session.reportModel(running);
    return reported;
  }

  /** The text of a prompt: the sections, in the order they are sent. */
  function promptText(prompt: Prompt): string {
    return prompt.sections.map((section) => section.text).join("\n\n");
  }

  /** The session of an id, or a refusal. */
  function sessionOf(id: SessionId, ability: string): AcpSession {
    const session = sessions.get(id.native);
    if (session === undefined || session.ended || session.stopping) {
      throw unavailable(ability, `there is no running session "${id.native}"`);
    }
    return session;
  }

  /**
   * The MCP servers of a session, in the dialect of mcode.
   *
   * mcode takes the environment of a server as a list of pairs, each with its name and its
   * value: the same environment niwa names, carried the way this protocol carries it.
   */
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

  /**
   * Run one turn and wait for its end.
   *
   * The turn ends at the agent's answer and nowhere else: a turn that was refused, cut off or
   * out of time did not end, it failed, and that is a refusal here.
   */
  async function runTurn(
    session: AcpSession,
    text: string,
    ability: string,
    attachments?: readonly Record<string, unknown>[],
  ): Promise<TurnResult> {
    if (session.running) throw unavailable(ability, "a turn is already running");
    session.beginTurn(session.reserveTurn(), ability === "ask");
    // The waiter goes in first: the reply can arrive before the write returns.
    const settled = session.awaitTurn();
    session.sendPrompt(text, attachments);
    try {
      return await settled;
    } catch (error) {
      throw refusal(ability, error);
    }
  }

  /**
   * A turn behind what runs and what already waits: the text is queued, and its result is waited
   * for. A turn that failed is a refusal here.
   */
  async function queueTurn(
    session: AcpSession,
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

  /**
   * A turn on a running session, or behind the turn that runs: a prompt never goes into a session
   * that is busy, because mcode refuses it ("local_session_busy").
   */
  function turnOn(
    session: AcpSession,
    text: string,
    ability: string,
    attachments?: readonly Record<string, unknown>[],
  ): Promise<TurnResult> {
    if (session.held !== undefined) return Promise.reject(unavailable(ability, session.held));
    return session.running
      ? queueTurn(session, text, ability, attachments)
      : runTurn(session, text, ability, attachments);
  }

  /**
   * Take on the turn a loaded session already has active.
   *
   * The turns of mcode run in its daemon, not in the process this side talks to: a turn whose
   * client died (the host was killed, its child with it) runs on, and the session refuses a new
   * prompt until it ends. A loaded session learns of it from `turn_status`. Such a turn is a turn
   * of this session like any other: it has a number, it starts and ends in the signs of life, and
   * what is sent meanwhile waits behind it. Its end is not a reply to a prompt of ours, so it is
   * read off `turn_status` until no turn is active; then what waits goes out. An agent that does
   * not serve `turn_status` cannot say, and nothing is assumed.
   */
  /** The fork's `turn_status` of a session; a reply not of the shape fails like a refusal. */
  async function turnStatus(session: AcpSession): Promise<TurnStatus> {
    return TurnStatusResult.parse(await request(session, TURN_STATUS, { sessionId: session.nativeId }, "the turn status"));
  }

  async function confirmIdle(session: AcpSession): Promise<void> {
    const status = await turnStatus(session);
    if (status.activeTurn !== null || status.queue.pendingCount > 0 || status.queue.paused) {
      throw unavailable("resume", "the exact native session could not be confirmed idle");
    }
  }

  async function adoptActiveTurn(session: AcpSession): Promise<void> {
    if (!session.statusable) return;
    let status: TurnStatus;
    try {
      status = await turnStatus(session);
    } catch (error) {
      // An agent that advertises the request and cannot answer it is one that cannot say: the
      // resume goes on without it, and nothing is assumed.
      if (session.ended || session.stopping || session.recoverDetached !== undefined) throw error;
      session.emit({
        kind: "activity",
        at: Date.now(),
        detail: `the turn status could not be read, so no active turn is assumed: ${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }
    if (status.activeTurn === null) return;
    const turn = session.reserveTurn();
    session.beginTurn(turn);
    if (session.recoverDetached && status.activeTurn.busyReason === "turn") {
      session.nativeTurnId = status.activeTurn.turnId;
      session.recoverDetached(turn, status.activeTurn.turnId);
    } else {
      session.nativeTurnId = undefined;
      void followForeignTurn(session, turn);
    }
  }

  /** Resolve only the original turn. A failed inspection cannot make the session writable. */
  async function followNativeTurn(session: AcpSession, turn: number, nativeTurnId: string): Promise<void> {
    if (session.recoveringNativeTurn) return;
    session.recoveringNativeTurn = true;
    const deadline = Date.now() + turnTimeoutMs + cancelGraceMs;
    const current = () => !session.ended && !session.stopping && session.running && session.current === turn;
    while (current()) {
      let result: ReturnType<typeof NativeTurnResult.parse> | undefined;
      try {
        result = NativeTurnResult.parse(await request(
          session, TURN_RESULT, { sessionId: session.nativeId, turnId: nativeTurnId }, "the native turn result",
        ));
      } catch {
        // The query can fail while the original turn still runs.
      }
      if (!current()) return;
      if (result?.status === "completed") {
        if (session.overdue !== undefined) {
          session.failTurn(session.overdue, "The turn timed out", "failed", undefined, turnFailure("harness", { code: "timeout" }));
        } else if (result.answer === null) {
          session.failTurn(
            new Error("Ncode recorded no final answer"),
            "Ncode recorded no final answer",
            "failed",
            undefined,
            session.resolveFailure(turnFailure("harness", { code: "missing_answer" })),
          );
        } else {
          session.endTurn({ stopReason: STOP_TURN, text: result.answer, chunks: 1, messages: 1 });
        }
        return;
      }
      if (result?.status === "failed" || result?.status === "aborted") {
        const reason = (result.status === "failed" ? result.reason : undefined)
          ?? `Ncode recorded the turn as ${result.status}`;
        session.failTurn(
          new Error(reason),
          reason,
          "failed",
          undefined,
          session.resolveFailure(turnFailure("harness", { code: result.status === "aborted" ? "aborted" : "turn_failed" })),
        );
        return;
      }
      if (Date.now() >= deadline) {
        const reason = "Ncode did not confirm the result of the original turn";
        session.failTurn(new Error(reason), reason, "unknown", reason);
        return;
      }
      await sleep(FOREIGN_TURN_POLL_MS);
    }
  }

  /**
   * Follow a turn this side did not send until the agent says no turn is active.
   *
   * A turn that runs past the turn timeout is cancelled once, and it is still followed: it is over
   * only when the agent says so, or the next prompt would be refused. A turn the agent still holds
   * a grace after its cancel is held: what waits behind it is dropped, and a question that waited
   * is told which turn holds the session, so nobody waits for it without end. The session stays
   * running, so nothing is sent into it. A status that cannot be read fails the turn, and the
   * child that dies ends it.
   */
  async function followForeignTurn(session: AcpSession, turn: number, cancelledAt?: number): Promise<void> {
    const deadline = Date.now() + turnTimeoutMs;
    let cancelled = cancelledAt;
    let dropped = false;
    const mine = (): boolean => !session.ended && !session.stopping && session.running && session.current === turn;
    for (;;) {
      await sleep(FOREIGN_TURN_POLL_MS);
      if (!mine()) return;
      let status: TurnStatus;
      try {
        status = await turnStatus(session);
      } catch (error) {
        if (!mine()) return;
        session.failTurn(
          new Error(`the turn status could not be read: ${error instanceof Error ? error.message : String(error)}`),
          "ACP could not report the status of the turn",
          "unknown",
        );
        return;
      }
      if (!mine()) return;
      // Any active turn makes the session busy, a compaction included: mcode refuses a prompt into
      // either ("local_session_busy").
      if (status.activeTurn === null) {
        // A turn that was cancelled for its time was not answered: it is over, and it failed.
        if (cancelled !== undefined) {
          session.failTurn(
            new Error("the turn did not end in time"),
            "The turn timed out",
            "failed",
            undefined,
            turnFailure("harness", { code: "timeout" }),
          );
        }
        else session.endTurn({ stopReason: STOP_TURN, text: "", chunks: 0, messages: 0 });
        return;
      }
      if (cancelled === undefined && Date.now() >= deadline) {
        cancelled = Date.now();
        session.notify("session/cancel", { sessionId: session.nativeId });
        session.emit({ kind: "activity", at: Date.now(), detail: "the turn did not end in time: it was cancelled" });
      }
      if (!dropped && cancelled !== undefined && Date.now() >= cancelled + cancelGraceMs) {
        dropped = true;
        const reason = `the agent holds turn "${status.activeTurn.turnId}" of the session and did not let it go after it was cancelled`;
        session.emit({ kind: "activity", at: Date.now(), detail: reason });
        session.held = reason;
        session.dropQueue(reason);
      }
    }
  }

  /**
   * Deliver a message the way a send does, and say what became of it.
   *
   * A busy session queues the message behind the running turn, with the turn it will run as; an
   * idle one begins a turn with it. Nothing waits for the turn to end: its end and its failure
   * are signs of life.
   */
  async function deliver(
    session: AcpSession,
    text: string,
    attachments?: readonly Record<string, unknown>[],
  ): Promise<DeliveryReceipt> {
    const at = Date.now();
    const turn = session.reserveTurn();
    if (session.running) {
      // The session is busy: the message waits for the current turn to end, and it goes out
      // as a full session/prompt request, so its delivery is confirmed. The queue is a FIFO.
      session.queued.push({
        text,
        ...(attachments === undefined || attachments.length === 0 ? {} : { attachments }),
        turn,
      });
      return { status: "queued", turn, at };
    }
    session.beginTurn(turn);
    // The waiter for this turn goes in before the prompt goes out: the reply to
    // `session/prompt` is what ends the turn, and it may arrive before this line returns.
    session.awaitTurn().catch(() => undefined);
    const failed = session.sendPrompt(text, attachments);
    if (failed !== undefined) {
      if (failed.dispatch === "unsent") throw new InputNotSent(harnessId, "send", failed.error);
      throw new InputPossiblySent(harnessId, "send", failed.error);
    }
    // An agent that does not read its input leaves a large line waiting in the pipe: the wait is bounded,
    // and what is written of it may still be read, so it is not said to be unsent.
    let accepted: "taken" | "slow";
    try {
      accepted = await Promise.race([session.accepted.then(() => "taken" as const), sleep(callTimeoutMs).then(() => "slow" as const)]);
    } catch (error) {
      // The input took the line and failed it: the message did not go out, and the turn it began never ran.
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
      throw new InputNotSent(harnessId, "send", reason);
    }
    if (accepted === "slow") {
      throw new InputPossiblySent(harnessId, "send", `the agent's input did not take the message within ${callTimeoutMs} ms; part of it may have been read`);
    }
    return { status: "started", turn, at };
  }


  /** The cold resumes in progress, by native session id: a session has one process, however many ask for it. */
  const resuming = new Map<string, Promise<void>>();

  /**
   * The tool mode each named session last ran with (`niwa-only` or an allow-list). A resume that
   * names none re-sends what the session had; a resume that names one must name the same.
   */
  const rememberedTools = new Map<string, ToolsMode>();
  const systemAppends = new SystemAppendStore();
  const rememberedEffort = new Map<string, string>();
  const rememberedPtc = new Map<string, boolean>();

  /**
   * The agent's own word that it held the session to the exact tool set: after binding, the
   * listing must report an allow-list no wider than the one sent. A build that nods at the
   * `_meta` but keeps every tool answers legacy, and the start/resume refuses.
   *
   * When session MCP servers are supplied, Ncode's progressive MCP disclosure may expose
   * `tool_search` alongside those MCP tools; allow it only when session MCP servers are present.
   */
  async function verifyToolPolicyHeld(
    session: AcpSession,
    allow: readonly string[],
    ability: "start" | "resume",
    servers: readonly McpServerSpec[] | undefined,
  ): Promise<void> {
    const result = await request(session, SESSION_TOOLS, { sessionId: session.nativeId }, SESSION_TOOLS);
    const parsed = SessionToolsResultSchema.safeParse(result);
    const held = parsed.success && parsed.data.policy.mode === "allow" ? parsed.data.policy.allow : undefined;
    const progressiveMcp = (servers?.length ?? 0) > 0;
    if (
      !parsed.success ||
      held === undefined ||
      held.some((name) => !allow.includes(name)) ||
      parsed.data.policy.mode !== "allow" ||
      parsed.data.policy.servers === undefined ||
      parsed.data.policy.servers.some((name) => !servers?.some((server) => server.name === name)) ||
      parsed.data.effective.some((name) => !held.includes(name) && !(progressiveMcp && name === "tool_search"))
    ) {
      throw unavailable(ability, "the agent did not hold the session to its tool policy");
    }
    session.toolAllow = held;
    rememberedTools.set(session.nativeId, { allow: held });
  }

  async function resume(id: SessionId, resumeOptions?: ResumeOptions): Promise<void> {
    if (resumeOptions?.effort !== undefined) {
      requireLaunch(harnessId, NCODE_LAUNCH, { effort: resumeOptions.effort });
    }
    const attachments = await resolveImageAttachments("resume", resumeOptions?.prompt?.attachments);
    for (;;) {
      if (disposed) throw unavailable("resume", "the control side is closed");
      checkTools("resume", resumeOptions?.visible);
      const session = sessions.get(id.native);
      const text = resumeOptions?.prompt === undefined ? "" : promptText(resumeOptions.prompt);
      // A session that is still live is resumed by resuming its own process: the agent keeps
      // its context, and the prompt is another turn of it.
      if (session !== undefined && !session.ended && !session.stopping) {
        const requested = resumeOptions?.tools;
        if (requested !== undefined && !sameToolMode(requested, session)) {
          throw new Unsupported(harnessId, "control", "resume", "cannot change the tool mode of a running Ncode process");
        }
        if (resumeOptions?.box !== undefined) {
          throw new Unsupported(harnessId, "control", "resume", LIVE_PROCESS_REFUSAL);
        }
        if (resumeOptions !== undefined && Object.hasOwn(resumeOptions, "systemAppend")) {
          systemAppends.assertLiveUnchanged(harnessId, {
            systemAppend: resumeOptions.systemAppend,
            nativeId: id.native,
          });
        }
        const requestedPtc = ncodeBlockOf(resumeOptions?.blocks)?.ptc;
        if (requestedPtc !== undefined && requestedPtc !== session.ptc) {
          throw new Unsupported(harnessId, "control", "resume", "cannot change ptc on a running Ncode process");
        }
        // The one who resumes names where its reverse requests go from now on.
        if (resumeOptions?.reverse !== undefined) session.reverse = resumeOptions.reverse;
        if (text.length === 0 && attachments.length === 0) return;
        if (session.held !== undefined) throw unavailable("resume", session.held);
        if (session.running) {
          session.queued.push({
            text,
            ...(attachments.length > 0 ? { attachments } : {}),
            turn: session.reserveTurn(),
          });
          return;
        }
        await runTurn(session, text, "resume", attachments);
        return;
      }
      // A resume of this session is already bringing its process up: wait for it, then resume what
      // it brought up, with this caller's own prompt and reverse handler. If it failed, this one tries.
      const inflight = resuming.get(id.native);
      if (inflight !== undefined) {
        await inflight.catch(() => undefined);
        continue;
      }
      const work = resumeCold(id, resumeOptions, session?.cwd, text, attachments);
      resuming.set(id.native, work);
      try {
        await work;
      } finally {
        if (resuming.get(id.native) === work) resuming.delete(id.native);
      }
      return;
    }
  }

  /** Bring a session whose process is gone back up in a new one. */
  async function resumeCold(
    id: SessionId,
    resumeOptions: ResumeOptions | undefined,
    lastCwd: string | undefined,
    text: string,
    attachments: readonly Record<string, unknown>[] = [],
    requireIdle = false,
  ): Promise<void> {
    const mode = modeOf(resumeOptions?.mode, options.mode, NCODE_LAUNCH);
    const effort = resumeOptions?.effort ?? rememberedEffort.get(id.native) ?? defaultEffort;
    requireLaunch(harnessId, NCODE_LAUNCH, { mode, effort });
    // A resume that names no tool mode keeps the session's own: this side
    // re-sends what it last ran with, so a fresh process cannot widen the
    // session to legacy tools by omission. A session that was started with
    // an exact tool set keeps it for its whole life: naming another mode on
    // resume is refused, never silently dropped.
    const remembered = rememberedTools.get(id.native);
    const tools = resumeOptions?.tools ?? remembered;
    if (remembered !== undefined && typeof remembered === "object" && !sameToolAllowance(tools, remembered)) {
      throw new Unsupported(
        harnessId,
        "control",
        "resume",
        "cannot change the tool mode of a session on resume: it was started with an exact tool set",
      );
    }
    const systemAppend = systemAppends.resolveColdResume(id.native, resumeOptions);
    const requestedPtc = ncodeBlockOf(resumeOptions?.blocks)?.ptc;
    const ptc = requestedPtc ?? rememberedPtc.get(id.native) ?? defaultPtc;
    const plan = {
      ...(resumeOptions ?? {}),
      ...(tools === undefined ? {} : { tools }),
      ...(systemAppend === undefined ? {} : { systemAppend }),
      ptc,
    };
    const fresh = await startProcess("resume", resumeOptions?.cwd ?? lastCwd ?? process.cwd(), plan);
    fresh.reverse = resumeOptions?.reverse;
    try {
      const nativeId = await handshake(fresh, resumeOptions?.model ?? defaultModel, effort, mode, id.native, resumeOptions?.servers, tools, requireIdle);
      if (typeof tools === "object") await verifyToolPolicyHeld(fresh, tools.allow, "resume", resumeOptions?.servers);
      systemAppends.remember(nativeId, systemAppend);
      if (effort !== undefined && effort !== "") rememberedEffort.set(nativeId, effort);
      else rememberedEffort.delete(nativeId);
      rememberedPtc.set(nativeId, ptc);
      // The session may still have a turn running: the one that was cut off with the process
      // that sent it. What comes next waits behind it.
      if (requireIdle) await confirmIdle(fresh);
      else await adoptActiveTurn(fresh);
      sessions.set(nativeId, fresh);
      if (text.length > 0 || attachments.length > 0) await turnOn(fresh, text, "resume", attachments);
    } catch (error) {
      await stopSession(fresh, !requireIdle);
      throw refusal("resume", error);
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

  // -- the control side -----------------------------------------------------

  return {
    contextChannels: { turnContext: true, emptyStart: true, systemAppend: { start: true, coldResume: true } },
    delegation,
    async attachIdle(id: SessionId, plan: Omit<ResumeOptions, "prompt">): Promise<void> {
      if (disposed || sessions.has(id.native) || resuming.has(id.native)) {
        throw unavailable("resume", "the session already has a process or a launch");
      }
      checkTools("resume", plan.visible);
      const work = resumeCold(id, plan, undefined, "", [], true);
      resuming.set(id.native, work);
      try {
        await work;
      } finally {
        if (resuming.get(id.native) === work) resuming.delete(id.native);
      }
    },
    async start(startOptions: StartOptions): Promise<StartedSession> {
      if (disposed) throw unavailable("start", "the control side is closed");
      checkTools("start", startOptions.visible);
      const attachments = await resolveImageAttachments("start", startOptions.prompt.attachments);
      const model = startOptions.model ?? defaultModel;
      const effort = startOptions.effort ?? defaultEffort;
      const mode = modeOf(startOptions.mode, options.mode, NCODE_LAUNCH);
      requireLaunch(harnessId, NCODE_LAUNCH, { model, effort, mode });
      const ptc = ncodeBlockOf(startOptions.blocks)?.ptc ?? defaultPtc;
      const cwd = startOptions.cwd ?? process.cwd();
      const session = await startProcess("start", cwd, { ...startOptions, ptc });
      session.reverse = startOptions.reverse;
      let nativeId: string;
      try {
        nativeId = await handshake(
          session,
          model,
          effort,
          mode,
          undefined,
          startOptions.servers,
          startOptions.tools,
        );
        if (typeof startOptions.tools === "object") {
          await verifyToolPolicyHeld(session, startOptions.tools.allow, "start", startOptions.servers);
        }
      } catch (error) {
        // A session whose start failed is not handed to anyone, so nobody could stop it later.
        await stopSession(session);
        throw refusal("start", error);
      }
      sessions.set(nativeId, session);
      systemAppends.remember(nativeId, startOptions.systemAppend);
      if (effort !== undefined && effort !== "") {
        rememberedEffort.set(nativeId, effort);
      } else {
        rememberedEffort.delete(nativeId);
      }
      rememberedPtc.set(nativeId, ptc);
      const id = makeSessionId(harnessId, nativeId);
      // The caller knows the session before its prompt goes: a start cut off while its first turn
      // is on the way still finds it. A session whose name could not be kept is given no work.
      try {
        await startOptions.named?.(id);
      } catch (error) {
        await stopSession(session);
        throw error;
      }
      // The session exists once the agent has named it. The prompt is its first turn, delivered
      // like a send: the start does not wait for the agent to finish it.
      const text = promptText(startOptions.prompt);
      if (text.length === 0 && attachments.length === 0) return { session: id, mode };
      try {
        return { session: id, first: await deliver(session, text, attachments), mode };
      } catch (error) {
        // A start whose first message did not go out is not a start: nobody holds the id to stop it.
        await stopSession(session);
        throw error instanceof InputNotSent ? unavailable("start", `the first message could not be written: ${error.message}`) : error;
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
      if (sendOptions?.into === "turn" && attachments.length === 0 && session.running && session.steerable) {
        // Into the running turn: mcode joins the text to the turn between its tool calls and
        // answers with the turn it joined. If it refuses (the turn ended in the meantime, say),
        // the message goes the ordinary way below, which starts a turn or queues behind one. That
        // is so only for a refusal that says the message was not taken: any other failure may
        // have come after mcode took it, and the message is not sent again on a guess.
        const turn = session.current;
        try {
          await request(session, "mcode/session/steer", { sessionId: session.nativeId, text: message }, "the steer");
          return { status: "delivered", turn, at };
        } catch (error) {
          // The process went with the steer on its way, no reply came at all, or the steer failed
          // in a way that does not say it was not taken: mcode may have taken the message.
          // Structured `prompt-turn-stopping` / `prompt-turn-settling` errors explicitly guarantee
          // nothing was queued and may fall through to a new `session/prompt`.
          if (session.ended || session.stopping) throw new InputPossiblySent(harnessId, "send", refusal("send", error).message);
          const steerNotTaken =
            error instanceof AgentRefusal &&
            isSteerNotTakenError(parseNcodeSessionError(error.code, error.data));
          if (!steerNotTaken && (!(error instanceof RequestFailed) || error.dispatch === "uncertain")) {
            const reason = error instanceof Error ? error.message : String(error);
            throw new InputPossiblySent(harnessId, "send", `${reason}; whether the message reached the turn is unknown`);
          }
        }
      }
      return await deliver(session, message, attachments);
    },

    async interrupt(id: SessionId): Promise<void> {
      const session = sessionOf(id, "interrupt");
      if (!session.running) throw unavailable("interrupt", "no turn is running");
      // An explicit stop drops what waited behind the turn: firing it would be a surprise.
      session.dropQueue("the turn was interrupted");
      // The cancel is a hint; only the agent ending the turn proves it.
      session.notify("session/cancel", { sessionId: session.nativeId });
      // A cancelled turn is answered with cancelled to what it still asks, as ACP wants.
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
      // The schema travels to the agent as a JSON schema, and the answer is checked against
      // the zod schema here: an answer that does not pass is not an answer.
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

      // A busy session takes the question after what runs and what already waits, as its own
      // turn: the question is a queued turn whose answer is waited for.
      const result = await turnOn(session, instruction, "ask", attachments);
      if (result.stopReason !== STOP_TURN) {
        throw unavailable("ask", `the agent ended the question with "${result.stopReason}"`);
      }
      const parsed = parseJson(result.text);
      const checked = schema.safeParse(parsed.value);
      if (checked.success) return { session: id, value: checked.data, at: timestamp(Date.now()) };

      throw new AskAnswerValidationError(
        harnessId, checked.error.issues,
        `the answer did not pass the schema: ${issueKinds(checked.error)}; ACP ${answerShape(parsed)}, ${result.text.length} chars, ${result.chunks} text chunks, ${result.messages} named messages`,
      );
    },

    life(id: SessionId): AsyncIterable<LifeEvent> {
      const session = sessionOf(id, "life");
      return session.hub.stream();
    },

    async state(id: SessionId): Promise<SessionState> {
      const session = sessions.get(id.native);
      // A session not held, or whose child is gone, proves nothing about now.
      if (session === undefined || session.ended || session.stopping) return "unknown";
      return session.running ? "running" : "idle";
    },

    /** The fork's own listing: the session's policy, the stable catalog, the effective set. */
    async toolsOf(id: SessionId): Promise<SessionToolsResult> {
      const session = sessionOf(id, "toolsOf");
      const result = await request(session, SESSION_TOOLS, { sessionId: id.native }, SESSION_TOOLS);
      const parsed = SessionToolsResultSchema.safeParse(result);
      if (!parsed.success) {
        throw unavailable("toolsOf", `${SESSION_TOOLS} answered a shape this side cannot read`);
      }
      return parsed.data;
    },

    delegationGet,
    delegationStop,
    delegationMessage,
    delegationTranscript,

    /** The release the shared contract names: stops this session's process and no other. */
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
      // A start that is still launching its process reaps it itself once the process exists.
      await Promise.allSettled([...launching]);
      await Promise.all([...owned].map((session) => stopSession(session)));
      owned.clear();
      sessions.clear();
      rememberedTools.clear();
      systemAppends.clear();
      rememberedEffort.clear();
      rememberedPtc.clear();
    },
  };

  /** Stop one child: an in-protocol cancel, then SIGTERM to the group, then SIGKILL. */
  async function stopSession(session: AcpSession, cancelTurn = true): Promise<void> {
    owned.delete(session);
    forget(session);
    const child = session.child;
    const gone = (): boolean => child.exitCode !== null || child.signalCode !== null;
    if (!gone() && !session.stopping) {
      // The polite way first, while writes still go out: the agent stops the turn itself.
      if (cancelTurn && session.nativeId !== "") session.notify("session/cancel", { sessionId: session.nativeId });
      session.stopping = true;
    }
    // Everyone waiting is released now: a stop does not leave a call hanging.
    session.end(undefined);
    if (child.pid === undefined) return;
    await stopProcessGroup(child, { graceMs: stopGraceMs });
    // The MCP servers the agent was given are not in its group: they go by their mark.
    // Skip the search when no servers were given to this session.
    if (session.hasMarkedServers) await stopMarked(session.mark);
  }
}

/** The environment variable that marks the MCP servers of one agent. */
const MARK_ENV = "NIWA_MCP_OWNER";

/** The pids of the processes that carry a mark in their environment. */
function markedPids(mark: string): number[] {
  // "ps e" shows the environment of the processes of the same user after the command. With every
  // environment the list easily passes the default 1 MB, and a list cut there misses the servers.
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
  // The agent may wrap the JSON in a fence; the first object or array in it is the answer.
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
