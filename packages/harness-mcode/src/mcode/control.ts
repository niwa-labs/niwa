/**
 * The control side for upstream MiniMax Code (`@minimax-ai/code`).
 *
 * It speaks ACP — the Agent Client Protocol — over the child's stdin/stdout: a JSON-RPC
 * conversation with `mcode acp`. It never scrapes stdout: the protocol names the session, the
 * turns and the answers, and everything below is read off it.
 *
 * It owns every `mcode` child it starts, each in its own process group, and stops them itself:
 * an in-protocol `session/cancel`, then SIGTERM to the group, then SIGKILL.
 */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { z } from "zod";

import { assertNever, timestamp } from "@niwa-labs/core";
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

import { acpRpcFailure, acpStopFailure, acpVariant, attachStdioAcp, readVariant } from "@niwa-labs/acp";
import type {
  AcpClient,
  AgentNotification,
  AgentRequest,
  RequestId,
  RpcOutcome,
  StdioAcpWire,
  UnknownVariant,
} from "@niwa-labs/acp";

import { formFields, formSteps, isQuestionnaire, permissionAsk } from "./reverse.ts";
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
  MCODE_ACP_PROTOCOL,
  McodeAgentNotification,
  McodeAgentRequest,
  McodeInitializeMeta,
  delegationGetParams,
  delegationMessageParams,
  delegationStopParams,
  delegationTranscriptParams,
  informationalMetaOf,
  mcodeTurnUsage,
  parseMcodePromptResponse,
} from "./protocol.ts";
import type {
  DelegationGetResult,
  DelegationMessageResult,
  DelegationStopResult,
  DelegationTranscriptResult,
  McodeMethod,
  McodePermissionMode,
  McodePromptUsage,
  McodeTurnMeta,
} from "./protocol.ts";

/**
 * What an upstream mcode session takes at launch: a model and the `thinkingEffort` option, set on
 * the session, and the `permissionMode` option for a working mode.
 */
export const MCODE_LAUNCH: LaunchCapabilities = {
  model: true,
  effort: ["default", "off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
  modes: ["ask", "auto", "full"],
};

/** Multimodal prompt/send attachments MiniMax Code ACP supports (`image` via ACP `ImageContent` blocks). */
export const MCODE_ATTACHMENTS: AttachmentCapabilities = { image: true, file: false };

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

/** The `permissionMode` of an mcode session for each working mode. */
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

/** Extension methods served only by the Ncode fork: used to refuse an aliased fork binary. */
const FORK_ONLY_METHODS: readonly string[] = ["mcode/session/turn_status", "session/history"];

/** Whether an initialize reply advertises one of upstream's extension methods. */
function servesMethod(reply: Record<string, unknown>, method: McodeMethod): boolean {
  const meta = McodeInitializeMeta.safeParse(reply["_meta"]);
  return meta.success && meta.data[EXTENSIONS_META].methods.includes(method);
}

/** Whether an initialize reply came from the Ncode fork rather than published `@minimax-ai/code`. */
function isForkReply(reply: Record<string, unknown>): boolean {
  const meta = McodeInitializeMeta.safeParse(reply["_meta"]);
  if (!meta.success) return false;
  const methods = meta.data[EXTENSIONS_META].methods;
  return FORK_ONLY_METHODS.some((method) => methods.includes(method));
}

/** Whether an initialize reply advertises the steer request. */
export function servesSteer(reply: Record<string, unknown>): boolean {
  return servesMethod(reply, "mcode/session/steer");
}

/** The shape of an ACP model option value: `m:<provider>:<model>:<variant>`. */
const OPTION_VALUE = /^m:[^:]*:[^:]+:(?:u|v:.*)$/;

/**
 * The ACP model option value.
 *
 * A model id is `provider/model` or `provider/model#variant`, and it travels as a compact
 * record: `m:<provider>:<model>:<variant>`. The variant is `u` for "none selected" and
 * `v:<variant>` when one is named.
 */
export function mcodeModelOptionValue(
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
    if (suffix !== "u") return wanted;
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
      const v = parts.slice(3).join(":");
      return v.startsWith("v:") && v.length > "v:".length;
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

interface TurnWaiters {
  readonly resolve: (result: TurnResult) => void;
  readonly reject: (error: Error) => void;
}

interface TurnResult {
  readonly stopReason: string;
  readonly text: string;
  readonly chunks: number;
  readonly usage?: McodePromptUsage;
  readonly turn?: McodeTurnMeta;
}

interface QueuedMessage {
  readonly text: string;
  readonly attachments?: readonly Record<string, unknown>[];
  readonly turn: number;
  readonly ask?: TurnWaiters;
}

const STOP_TURN = "end_turn";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// One session
// ---------------------------------------------------------------------------

class AcpSession {
  turn = 0;
  current = 0;
  running = false;
  steerable = false;
  advertisedMethods: ReadonlySet<string> = new Set();
  private lastModel: ModelName | undefined;
  private readonly toolNames = new Map<string, string>();
  ended = false;
  stopping = false;
  nativeId = "";
  /** What marks the MCP servers this agent was given so a stop can reap them. */
  readonly mark = randomUUID();
  get accepted(): Promise<void> {
    return this.wire.lastWrite;
  }
  private text = "";
  private chunks = 0;
  readonly queued: QueuedMessage[] = [];
  reverse: ReverseHandler | undefined;
  private readonly asking = new Map<AbortController, string>();

  readonly hub = new LifeEventHub();
  wire!: StdioAcpWire;
  get client(): AcpClient {
    return this.wire.client;
  }
  turnWaiters: TurnWaiters | undefined;
  private readonly idleWaiters: Array<() => void> = [];
  overdue: Error | undefined;

  constructor(
    readonly child: AgentProcess,
    readonly cwd: string,
    readonly turnTimeoutMs: number,
    readonly cancelGraceMs: number,
  ) {}

  named(nativeId: string): void {
    if (this.nativeId !== "") return;
    this.nativeId = nativeId;
  }

  dropQueue(reason: string): void {
    for (const message of this.queued.splice(0)) {
      message.ask?.reject(new Error(reason));
      this.emit({ kind: "turn-discarded", turn: message.turn });
    }
  }

  emit(event: LifeEvent): void {
    this.hub.emit(event);
  }

  startAsking(requestId: string): { readonly signal: AbortSignal; readonly done: () => void } {
    const controller = new AbortController();
    this.asking.set(controller, requestId);
    return { signal: controller.signal, done: () => this.asking.delete(controller) };
  }

  cancelAsking(requestId?: string): void {
    for (const [controller, asked] of [...this.asking]) {
      if (requestId !== undefined && asked !== requestId) continue;
      this.asking.delete(controller);
      controller.abort();
    }
  }

  reserveTurn(): number {
    this.turn += 1;
    return this.turn;
  }

  appendText(text: string): void {
    if (!this.running) return;
    if (text.length > 0) this.chunks += 1;
    this.text += text;
  }

  reportModel(model: ModelName | undefined): void {
    if (model === undefined || model === this.lastModel) return;
    this.lastModel = model;
    this.emit({ kind: "model", model });
  }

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

  beginTurn(turn: number): void {
    this.current = turn;
    this.toolNames.clear();
    this.running = true;
    this.overdue = undefined;
    this.text = "";
    this.chunks = 0;
    this.emit({ kind: "turn-started", turn, at: Date.now() });
  }

  whenIdle(): Promise<void> {
    if (!this.running) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private settle(
    outcome: TurnOutcome,
    details: { answer?: string; diagnostic?: string; failure?: TurnFailure; usage?: TurnUsage },
  ): void {
    this.running = false;
    const failure = outcome === "failed" ? (details.failure ?? turnFailure("harness")) : undefined;
    this.toolNames.clear();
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

  endTurn(result: TurnResult): void {
    const usage = mcodeTurnUsage(result.usage, result.turn, this.lastModel);
    if (result.stopReason === STOP_TURN) {
      this.settle("completed", {
        answer: result.text,
        ...(usage === undefined ? {} : { usage }),
      });
    } else {
      this.settle("failed", {
        diagnostic: result.stopReason === "unknown"
          ? "ACP returned no recognized stop reason"
          : `ACP stopped the turn: ${result.stopReason}`,
        failure: acpStopFailure(result.stopReason),
        ...(usage === undefined ? {} : { usage }),
      });
    }
    const waiters = this.turnWaiters;
    this.turnWaiters = undefined;
    waiters?.resolve(result);
    this.drain();
  }

  failTurn(
    reason: Error,
    diagnostic: string,
    outcome: TurnOutcome = "failed",
    failure?: TurnFailure,
  ): void {
    this.emit({ kind: "activity", at: Date.now(), detail: `the turn failed: ${reason.message}` });
    this.settle(outcome, { diagnostic, ...(failure === undefined ? {} : { failure }) });
    const waiters = this.turnWaiters;
    this.turnWaiters = undefined;
    waiters?.reject(reason);
    this.drain();
  }

  private drain(): void {
    if (this.ended || this.stopping) return;
    const next = this.queued.shift();
    if (next === undefined) return;
    this.beginTurn(next.turn);
    const settled = this.awaitTurn();
    if (next.ask === undefined) settled.catch(() => undefined);
    else settled.then(next.ask.resolve, next.ask.reject);
    this.sendPrompt(next.text, next.attachments);
  }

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

  awaitTurn(): Promise<TurnResult> {
    if (this.ended) return Promise.reject(new Error("the mcode process is gone"));
    return new Promise<TurnResult>((resolve, reject) => {
      let grace: ReturnType<typeof setTimeout> | undefined;
      const timer = setTimeout(() => {
        if (this.turnWaiters !== waiters) return;
        const overdue = new Error("the turn did not end in time");
        this.overdue = overdue;
        this.notify("session/cancel", { sessionId: this.nativeId });
        this.cancelAsking();
        this.emit({ kind: "activity", at: Date.now(), detail: "the turn did not end in time: it was cancelled" });
        grace = setTimeout(() => {
          if (this.turnWaiters !== waiters) return;
          this.failTurn(overdue, "The turn timed out", "failed", turnFailure("harness", { code: "timeout" }));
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

  notify(method: string, params: Record<string, unknown>): void {
    this.client.notify(method, params);
  }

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
      },
      (outcome) => {
        if (!outcome.ok && (outcome.dispatch === "unsent" || (outcome.dispatch === "uncertain" && outcome.code === undefined && outcome.timedOut === undefined))) {
          failed = { dispatch: outcome.dispatch, error: outcome.error };
        }
        this.promptAnswered(turn, outcome);
      },
      { timeoutMs: null },
    );
    return failed;
  }

  promptAnswered(turn: number, outcome: RpcOutcome): void {
    if (turn !== this.current || !this.running) return;
    if (!outcome.ok) {
      const reason = outcome.code === undefined
        ? new Error(outcome.error)
        : new AgentRefusal(outcome.error, outcome.code, outcome.dispatch, outcome.data);
      const diagnostic = outcome.code !== undefined
        ? `ACP rejected the prompt (RPC code ${outcome.code})`
        : outcome.timedOut ? "ACP did not answer the prompt in time" : "ACP could not deliver the prompt";
      this.failTurn(reason, diagnostic, "failed", acpRpcFailure(outcome));
      return;
    }
    if (this.overdue !== undefined) {
      this.failTurn(this.overdue, "The turn timed out", "failed", turnFailure("harness", { code: "timeout" }));
      return;
    }
    const parsed = parseMcodePromptResponse(outcome.result);
    this.endTurn({
      stopReason: parsed.stopReason,
      text: this.text,
      chunks: this.chunks,
      ...(parsed.usage === undefined ? {} : { usage: parsed.usage }),
      ...(parsed.turn === undefined ? {} : { turn: parsed.turn }),
    });
  }
}

// ---------------------------------------------------------------------------
// The control side
// ---------------------------------------------------------------------------

export function mcodeControl(options: McodeControlOptions): McodeSessionControl {
  const binary = options.binary ?? DEFAULT_BINARY;
  const permissions = options.permissions ?? "allow";
  const callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const cancelGraceMs = options.cancelGraceMs ?? callTimeoutMs;
  const turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
  const stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
  const defaultModel = options.model;
  const defaultEffort = options.effort;
  const harnessId = HarnessIdSchema.parse(options.harness);

  const sessions = new Map<string, AcpSession>();
  const owned = new Set<AcpSession>();
  const launching = new Set<Promise<AcpSession>>();
  let disposed = false;

  /** Upstream mcode refuses every per-tool policy. */
  function checkTools(ability: string, visible: VisibleActions | undefined, tools?: ToolsMode): void {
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
        const { bytes, mime } = await readBoundedImageFile(harnessId, ability, source.path);
        blocks.push({ type: "image", data: bytes.toString("base64"), mimeType: mime });
        continue;
      }
      throw new Unsupported(harnessId, "control", ability, "artifact attachment sources are not supported directly by MiniMax Code");
    }
    return blocks;
  }

  function refusal(ability: string, error: unknown): Error {
    if (error instanceof Unavailable) return error;
    return unavailable(ability, error instanceof Error ? error.message : String(error));
  }

  // -- the wire -------------------------------------------------------------

  function handleGarbage(session: AcpSession, line: string): void {
    session.emit({
      kind: "activity",
      at: Date.now(),
      detail: `a line of the agent's output could not be read: ${line.slice(0, 200)}`,
    });
  }

  const protocol = MCODE_ACP_PROTOCOL;

  function emitUnknown(session: AcpSession, unknown: UnknownVariant): void {
    for (const sign of unknownVariantSigns(Date.now(), unknown.protocol, unknown.variant, unknown.raw)) session.emit(sign);
  }

  function refuse(session: AcpSession, requestId: RequestId, method: string): void {
    session.client.refuse(requestId, -32601, `niwa does not serve ${method}`);
  }

  function refuseParams(session: AcpSession, requestId: RequestId, method: string, invalid: string): void {
    session.client.refuse(requestId, -32602, `invalid params of ${method}: ${invalid}`);
  }

  function answerRequest(session: AcpSession, requestId: RequestId, message: AgentRequest): void {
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
        assertNever(asked, "mcode ACP request");
    }
  }

  function handleNotification(session: AcpSession, message: AgentNotification): void {
    const read = readVariant(McodeAgentNotification, message, protocol, acpVariant);
    if (!read.ok) {
      emitUnknown(session, read.unknown);
      return;
    }
    const notification = read.value;
    const at = Date.now();
    switch (notification.method) {
      case "session/update": {
        if (session.nativeId !== "" && notification.params.sessionId !== session.nativeId) return;
        handleUpdate(session, notification.params.update, at);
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
      case "mcode/session/goal_update":
      case "mcode/session/delegation_update":
        session.emit({ kind: "activity", at, detail: notification.method });
        return;
      default:
        assertNever(notification, "mcode ACP notification");
    }
  }

  function handleUpdate(session: AcpSession, update: Acp.SessionUpdate, at: number): void {
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const info = informationalMetaOf(update);
        if (info !== undefined) {
          if (info.compactionStage === "installed") {
            session.emit({ kind: "compacted", at });
          }
          session.emit({ kind: "activity", at, detail: "informational" });
          return;
        }
        if (update.content.type === "text") {
          session.appendText(update.content.text);
        }
        session.emit({ kind: "activity", at, detail: "text" });
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        const terminal = update.status === "completed" || update.status === "failed";
        const tool = session.noteToolCall(update.toolCallId, update.title, terminal);
        session.emit({
          kind: "activity",
          at,
          detail: update.sessionUpdate,
          ...(tool === undefined ? {} : { tool }),
        });
        return;
      }
      case "config_option_update":
        session.reportModel(currentModelOf(update.configOptions));
        session.emit({ kind: "activity", at, detail: update.sessionUpdate });
        return;
      case "agent_thought_chunk":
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

  function replyTo(session: AcpSession, requestId: RequestId, result: Record<string, unknown>): void {
    session.client.reply(requestId, result);
  }

  // -- the child ------------------------------------------------------------

  function forget(session: AcpSession): void {
    if (sessions.get(session.nativeId) === session) sessions.delete(session.nativeId);
  }

  async function startProcess(cwd: string, plan: Pick<StartOptions, "env" | "box" | "systemAppend">): Promise<AcpSession> {
    const launch = launchProcess(cwd, plan);
    launching.add(launch);
    try {
      return await launch;
    } finally {
      launching.delete(launch);
    }
  }

  async function launchProcess(cwd: string, plan: Pick<StartOptions, "env" | "box" | "systemAppend">): Promise<AcpSession> {
    const args = ["acp"];
    const env: Record<string, string> = { MCODE_DISABLE_TELEMETRY: "1", MCODE_SERVER_MODE: "off", ...plan.env };
    if (plan.systemAppend !== undefined && plan.systemAppend.length > 0) {
      args.push("--append-system-prompt", plan.systemAppend);
    }
    const child = await spawnAgent({
      harness: harnessId,
      program: binary,
      args,
      cwd,
      env,
      detached: true,
      box: plan.box,
    });
    if (disposed) {
      await stopProcessGroup(child, { graceMs: 0, killGraceMs: stopGraceMs });
      throw unavailable("start", "the control side is closed");
    }
    const session = new AcpSession(child, cwd, turnTimeoutMs, cancelGraceMs);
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

  async function handshake(
    session: AcpSession,
    model: string | undefined,
    effort: string | undefined,
    mode: SessionMode,
    existing: string | undefined,
    servers: readonly McpServerSpec[] | undefined,
  ): Promise<string> {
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
    if (isForkReply(initialized)) {
      throw unavailable(
        existing === undefined ? "start" : "resume",
        `${binary} answered as the fork, and this side speaks to the published build`,
      );
    }
    const initMeta = McodeInitializeMeta.safeParse(initialized["_meta"]);
    session.advertisedMethods = new Set(initMeta.success ? initMeta.data[EXTENSIONS_META].methods : []);
    session.steerable = servesSteer(initialized);

    const permissionMode = PERMISSION_MODES[mode];
    const params: Record<string, unknown> = { cwd: session.cwd, mcpServers: mcpServersOf(servers, session.mark) };
    const method = existing === undefined ? "session/new" : "session/load";
    if (existing !== undefined) params["sessionId"] = existing;
    const result = await request(session, method, params, method);
    const reported = existing !== undefined ? existing : result["sessionId"];
    if (typeof reported !== "string" || reported === "") {
      throw new Error(`${method} did not return a session id`);
    }
    if (existing !== undefined && typeof result["sessionId"] === "string" && result["sessionId"] !== existing) {
      throw new Error("the agent named another session than the one that was resumed");
    }
    session.named(reported);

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
      settings.push({ configId: "model", value: mcodeModelOptionValue(model, advertised) });
    }
    if (effort !== undefined && effort !== "") settings.push({ configId: "thinkingEffort", value: effort });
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
    session.reportModel(currentModelOf(listed));
    return reported;
  }

  function promptText(prompt: Prompt): string {
    return prompt.sections.map((section) => section.text).join("\n\n");
  }

  function sessionOf(id: SessionId, ability: string): AcpSession {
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
    session: AcpSession,
    text: string,
    ability: string,
    attachments?: readonly Record<string, unknown>[],
  ): Promise<TurnResult> {
    if (session.running) throw unavailable(ability, "a turn is already running");
    session.beginTurn(session.reserveTurn());
    const settled = session.awaitTurn();
    session.sendPrompt(text, attachments);
    try {
      return await settled;
    } catch (error) {
      throw refusal(ability, error);
    }
  }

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
        });
      });
    } catch (error) {
      throw refusal(ability, error);
    }
  }

  function turnOn(
    session: AcpSession,
    text: string,
    ability: string,
    attachments?: readonly Record<string, unknown>[],
  ): Promise<TurnResult> {
    return session.running
      ? queueTurn(session, text, ability, attachments)
      : runTurn(session, text, ability, attachments);
  }

  async function deliver(
    session: AcpSession,
    text: string,
    attachments?: readonly Record<string, unknown>[],
  ): Promise<DeliveryReceipt> {
    const at = Date.now();
    const turn = session.reserveTurn();
    if (session.running) {
      session.queued.push({
        text,
        ...(attachments === undefined || attachments.length === 0 ? {} : { attachments }),
        turn,
      });
      return { status: "queued", turn, at };
    }
    session.beginTurn(turn);
    session.awaitTurn().catch(() => undefined);
    const failed = session.sendPrompt(text, attachments);
    if (failed !== undefined) {
      if (failed.dispatch === "unsent") throw new InputNotSent(harnessId, "send", failed.error);
      throw new InputPossiblySent(harnessId, "send", failed.error);
    }
    let accepted: "taken" | "slow";
    try {
      accepted = await Promise.race([session.accepted.then(() => "taken" as const), sleep(callTimeoutMs).then(() => "slow" as const)]);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (session.running && session.current === turn) {
        session.failTurn(
          new Error(`the prompt could not be written: ${reason}`),
          "ACP could not write the prompt",
          "failed",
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

  const resuming = new Map<string, Promise<void>>();
  const systemAppends = new SystemAppendStore();
  const rememberedEffort = new Map<string, string>();

  async function resume(id: SessionId, resumeOptions?: ResumeOptions): Promise<void> {
    if (resumeOptions?.effort !== undefined) {
      requireLaunch(harnessId, MCODE_LAUNCH, { effort: resumeOptions.effort });
    }
    const attachments = await resolveImageAttachments("resume", resumeOptions?.prompt?.attachments);
    for (;;) {
      if (disposed) throw unavailable("resume", "the control side is closed");
      checkTools("resume", resumeOptions?.visible, resumeOptions?.tools);
      const session = sessions.get(id.native);
      const text = resumeOptions?.prompt === undefined ? "" : promptText(resumeOptions.prompt);
      if (session !== undefined && !session.ended && !session.stopping) {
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
        if (text.length === 0 && attachments.length === 0) return;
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

  async function resumeCold(
    id: SessionId,
    resumeOptions: ResumeOptions | undefined,
    lastCwd: string | undefined,
    text: string,
    attachments: readonly Record<string, unknown>[] = [],
  ): Promise<void> {
    const mode = modeOf(resumeOptions?.mode, options.mode, MCODE_LAUNCH);
    const effort = resumeOptions?.effort ?? rememberedEffort.get(id.native) ?? defaultEffort;
    requireLaunch(harnessId, MCODE_LAUNCH, { mode, effort });
    const systemAppend = systemAppends.resolveColdResume(id.native, resumeOptions);
    const plan = {
      ...(resumeOptions ?? {}),
      ...(systemAppend === undefined ? {} : { systemAppend }),
    };
    const fresh = await startProcess(resumeOptions?.cwd ?? lastCwd ?? process.cwd(), plan);
    fresh.reverse = resumeOptions?.reverse;
    try {
      const nativeId = await handshake(fresh, resumeOptions?.model ?? defaultModel, effort, mode, id.native, resumeOptions?.servers);
      systemAppends.remember(nativeId, systemAppend);
      if (effort !== undefined && effort !== "") rememberedEffort.set(nativeId, effort);
      else rememberedEffort.delete(nativeId);
      sessions.set(nativeId, fresh);
      if (text.length > 0 || attachments.length > 0) await turnOn(fresh, text, "resume", attachments);
    } catch (error) {
      await stopSession(fresh);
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

  return {
    contextChannels: { turnContext: true, emptyStart: true, systemAppend: { start: true, coldResume: true } },
    delegation,
    async start(startOptions: StartOptions): Promise<StartedSession> {
      if (disposed) throw unavailable("start", "the control side is closed");
      checkTools("start", startOptions.visible, startOptions.tools);
      const attachments = await resolveImageAttachments("start", startOptions.prompt.attachments);
      const model = startOptions.model ?? defaultModel;
      const effort = startOptions.effort ?? defaultEffort;
      const mode = modeOf(startOptions.mode, options.mode, MCODE_LAUNCH);
      requireLaunch(harnessId, MCODE_LAUNCH, { model, effort, mode });
      const cwd = startOptions.cwd ?? process.cwd();
      const session = await startProcess(cwd, startOptions);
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
        );
      } catch (error) {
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
      const id = makeSessionId(harnessId, nativeId);
      try {
        await startOptions.named?.(id);
      } catch (error) {
        await stopSession(session);
        throw error;
      }
      const text = promptText(startOptions.prompt);
      if (text.length === 0 && attachments.length === 0) return { session: id, mode };
      try {
        return { session: id, first: await deliver(session, text, attachments), mode };
      } catch (error) {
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
      const at = Date.now();
      if (sendOptions?.into === "turn" && attachments.length === 0 && session.running && session.steerable) {
        const turn = session.current;
        try {
          await request(session, "mcode/session/steer", { sessionId: session.nativeId, text: message }, "the steer");
          return { status: "delivered", turn, at };
        } catch (error) {
          if (session.ended || session.stopping) throw new InputPossiblySent(harnessId, "send", refusal("send", error).message);
          if (!(error instanceof RequestFailed) || error.dispatch === "uncertain") {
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
        harnessId, checked.error.issues,
        `the answer did not pass the schema: ${issueKinds(checked.error)}; ACP ${answerShape(parsed)}, ${result.text.length} chars, ${result.chunks} text chunks`,
      );
    },

    life(id: SessionId): AsyncIterable<LifeEvent> {
      const session = sessionOf(id, "life");
      return session.hub.stream();
    },

    async state(id: SessionId): Promise<SessionState> {
      const session = sessions.get(id.native);
      if (session === undefined || session.ended || session.stopping) return "unknown";
      return session.running ? "running" : "idle";
    },

    delegationGet,
    delegationStop,
    delegationMessage,
    delegationTranscript,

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
      await Promise.allSettled([...launching]);
      await Promise.all([...owned].map((session) => stopSession(session)));
      owned.clear();
      sessions.clear();
      systemAppends.clear();
      rememberedEffort.clear();
    },
  };

  async function stopSession(session: AcpSession): Promise<void> {
    owned.delete(session);
    forget(session);
    const child = session.child;
    const gone = (): boolean => child.exitCode !== null || child.signalCode !== null;
    if (!gone() && !session.stopping) {
      if (session.nativeId !== "") session.notify("session/cancel", { sessionId: session.nativeId });
      session.stopping = true;
    }
    session.end(undefined);
    if (child.pid === undefined) return;
    await stopProcessGroup(child, { graceMs: stopGraceMs });
    await stopMarked(session.mark);
  }
}

const MARK_ENV = "NIWA_MCP_OWNER";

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

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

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

function issueKinds(error: z.ZodError): string {
  return [...new Set(error.issues.map(({ code, path }) =>
    `${code} at ${path.length === 0 ? "root" : `depth ${path.length}`}`,
  ))].slice(0, 8).join(", ");
}
