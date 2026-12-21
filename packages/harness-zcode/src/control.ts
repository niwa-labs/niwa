/**
 * The control side for ZCode: how niwa starts, steers and stops sessions over
 * `zcode app-server --stdio`.
 *
 * The wire is NDJSON, one JSON object per line: `{id, method, params}` out, `{id, result|error}`
 * back, no `jsonrpc` field and no handshake; `runtime/capabilities` is the readiness ping. The
 * server also asks things of the client while a session materializes and while a turn runs, and
 * every one of those is answered, or the turn waits forever.
 *
 * Each session owns one child in its own process group, as the owner asked: no process is reused.
 * The session's MCP servers, tool allow-list and tool deny-list go in `session/create` (and in a
 * cold `session/resume`), where the server reads them.
 * The native session id is ZCode's own (`sess_<uuid>`). The model is not set at create (ZCode
 * fails the create on it) but goes with every `session/send`, with the effort as its reasoning
 * level. A message to a busy session is queued by default and becomes a turn of its own when the
 * current turn ends; only a caller that asks for it is steered into the running turn. ZCode refuses a
 * `session/send` while a prompt runs, so a steer goes through `v4/command`, as a `sendText` that asks
 * for the delivery `guide`; a ZCode without that method refuses the steer by name.
 */

import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

import { z } from "zod";

import { assertNever, timestamp } from "@niwa-labs/core";
import type { Answer, Question } from "@niwa-labs/core";
import {
  DEFAULT_TURN_TIMEOUT_MS,
  HarnessIdSchema,
  InputNotSent,
  InputPossiblySent,
  LifeEventHub,
  inputFailure,
  AskAnswerValidationError,
  Unavailable,
  Unsupported,
  deliveredFailure,
  modeOf,
  modelName,
  normalizeSystemAppend,
  requireAttachments,
  requireLaunch,
  sessionId as makeSessionId,
  unknownVariantSigns,
} from "@niwa-labs/harness";
import type {
  AskAnswer,
  AskOptions,
  DeliveryReceipt,
  Dispatch,
  ForkOptions,
  ForkResult,
  HarnessId,
  HarnessModel,
  LaunchCapabilities,
  LifeEvent,
  McpServerSpec,
  Prompt,
  PromptAttachment,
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
  TurnUsage,
  VisibleActions,
} from "@niwa-labs/harness";
import { LIVE_PROCESS_REFUSAL, signalProcessGroup, spawnAgent, stopProcessGroup } from "@niwa-labs/sandbox";
import type { AgentProcess, BoxRequest } from "@niwa-labs/sandbox";

import {
  extractZcodeCompaction,
  extractZcodeStepUsage,
  extractZcodeSubagent,
  extractZcodeTool,
  notificationAction,
  requestAction,
  zcodeTurnFailure,
} from "./dispatch.ts";
import type { Answered, TurnEnd, ZcodeStepUsage } from "./dispatch.ts";
import { SessionMessageSchema } from "./protocol/generated/zcode-protocol.ts";
import type { RequestPermissionParams, RequestUserInputParams } from "./protocol/generated/zcode-protocol.ts";
import { readNotification, readRequest, unknownDetail, unknownVariantName, ZCODE_PROTOCOL } from "./protocol/index.ts";
import type { SessionEvent, UnknownVariant } from "./protocol/index.ts";
import { extractZcodeLiveModels, readZcodeConfiguredModels } from "./models.ts";
import { directoryOf, persistedModeOf, persistedModelOf } from "./reading.ts";
import { INPUT_CANCELLED, readPermission, readUserInput } from "./reverse.ts";
import { boxedStorage, installationStorage } from "./storage.ts";

/**
 * What a ZCode session takes at launch: a model as `providerId/modelId`, and the reasoning level
 * of it. The levels are the ones the GLM models list as their variants; a model with a level of
 * its own (`enabled`) is left to its default.
 */
export const ZCODE_LAUNCH: LaunchCapabilities = { model: true, effort: ["low", "high", "max"], modes: ["ask", "auto", "full"] };

/** The mode of a ZCode session for each working mode: `guarded` asks, `edit` takes edits, `yolo` asks nothing. */
const SESSION_MODES = { ask: "guarded", auto: "edit", full: "yolo" } as const satisfies Record<SessionMode, string>;

/** What happens when a tool asks for permission: the answer to a request the session still makes. */
export type ZcodePermissionPolicy = "allow" | "deny";

export interface ZcodeControlOptions {
  /** The harness instance id: half of a session's identity. */
  readonly harness: string;
  /** The `zcode` binary, resolved through PATH when it is a bare name. */
  readonly binary?: string;
  /**
   * The directory of the installation, which holds `cli/db/db.sqlite`: where a session to resume is
   * asked which directory it ran in, and where the children store their sessions and a box may write.
   * Without it a child keeps to `~/.zcode`.
   */
  readonly home?: string;
  /** The working mode of sessions, when the caller does not choose one per start. Default: `auto`. */
  readonly mode?: SessionMode;
  /**
   * What happens when a tool asks for permission: `"allow"` (the default) grants the request,
   * `"deny"` refuses it. A session in `full` mode is never asked.
   */
  readonly permissions?: ZcodePermissionPolicy;
  /** The model sessions talk to, as `providerId/modelId`, when the caller does not choose one per start. */
  readonly model?: string;
  /** The reasoning level, when the caller does not choose one per start. */
  readonly effort?: string;
  /** Additional environment variables for ZCode processes and model discovery (e.g. `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`). */
  readonly env?: Readonly<Record<string, string>>;
  /** How long one call waits for its answer, in milliseconds. */
  readonly callTimeoutMs?: number;
  /** How long a turn waits for its end, in milliseconds. */
  readonly turnTimeoutMs?: number;
  /** How long a graceful stop waits before each signal, in milliseconds. */
  readonly stopGraceMs?: number;
  /**
   * What ZCode's `mcpServers` entry of a server takes beyond niwa's own spec, by the name of the
   * server. A server not named here gets ZCode's own defaults.
   */
  readonly mcp?: Readonly<Record<string, ZcodeMcpOptions>>;
}

/** The optional fields of a ZCode `mcpServers` entry, as ZCode's protocol names them. */
export interface ZcodeMcpOptions {
  readonly alwaysLoad?: boolean;
  readonly timeoutMs?: number;
  readonly isolation?: "session" | "workspace";
  readonly scope?: "user" | "workspace";
  readonly cwd?: string;
  readonly protocolVersion?: "legacy" | "auto" | "2026-07-28";
}

/** A `SessionControl` that also owns the processes it started. */
export interface ZcodeSessionControl extends SessionControl {
  /** Models currently offered by this installation (live advertised models or local provider configs). */
  listModels(): Promise<readonly HarnessModel[]>;

  /** Stops a session and lets it go: the contract's release of one session. */
  close(id: SessionId): Promise<void>;

  /** Stops a session and the process group it owns. */
  stop(id: SessionId): Promise<void>;

  /** Stops every session this control side owns, including ones still starting. */
  dispose(): Promise<void>;
}

const DEFAULT_CALL_TIMEOUT_MS = 180_000;
const TERMINAL_HISTORY_GRACE_MS = 1_000;
const TERMINAL_READ_TIMEOUT_MS = 2_000;
const TERMINAL_RETRY_MS = 100;
const TERMINAL_MAX_RETRY_MS = 1_000;
/** A node process that writes its database needs time to drain after its input ends. */
const DEFAULT_STOP_GRACE_MS = 1_500;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const STDERR_TAIL_CHARS = 2000;

/** The subscription kind the server takes, newest spelling first: the enum moved between bundles. */
const DELIVERY_KINDS = ["desktop-continuous", "desktop"] as const;


/**
 * One envelope: a response, a notification or a request of the server, by which fields are present.
 * ZCode's own `zcodeProtocolMessageSchema` is a union of those four that, once it is not strict, takes an
 * error for a result, so the kind of an envelope is told by its fields, here.
 */
const FrameSchema = z.looseObject({
  id: z.union([z.number(), z.string(), z.null()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.looseObject({ code: z.number().optional(), message: z.string().optional() }).optional(),
});

/** What ZCode answers a command of `v4/command` with: whether it took it, and how. */
const CommandAckSchema = z.looseObject({
  status: z.enum(["accepted", "rejected", "stale", "duplicate", "noop", "failed"]),
  reasonCode: z.string().optional(),
  message: z.string().optional(),
  result: z.looseObject({
    delivery: z.enum(["startNow", "queue", "guide"]).optional(),
    inputId: z.string().min(1).optional(),
  }).optional(),
});

/** JSON-RPC's code for a method the server does not have. */
const METHOD_NOT_FOUND = -32601;

/**
 * What `runtime/capabilities` answers: a report of what the installation offers, one flag each. The
 * flags are ZCode's to add, so only the shape of the report is required of it.
 */
const CapabilitiesSchema = z.looseObject({});

/** What ZCode answers a `session/send` with when it takes the message. */
const SendAckSchema = z.looseObject({ accepted: z.literal(true), sessionId: z.string() });

/** What a `session/messages` result is made of; each message is read by the snapshot's schema on its own, so one it does not know costs only itself. */
const MessagesResultSchema = z.object({ messages: z.array(z.unknown()) });

// Subset of ZCode's zcodeSessionReadParamsSchema used by the driver.
type SessionReadParams = {
  readonly sessionId: string;
  readonly messageLimit: number;
  readonly contentProfile: "index";
};

/** Fields of the ZCode session/read snapshot used to reconcile an ambiguous terminal. */
const SessionReadResultSchema = z.object({
  projection: z.object({
    sessionId: z.string().min(1),
    status: z.enum(["idle", "running", "waiting", "paused", "completed", "error"]),
    currentTurnId: z.string().min(1).optional(),
    lastError: z.looseObject({ type: z.string().min(1), message: z.string().min(1) }).optional(),
  }),
  messages: z.array(z.unknown()),
  runtime: z.object({
    eventSeq: z.number().int().nonnegative(),
    stateRevision: z.number().int().nonnegative(),
    pendingRequestIds: z.array(z.string()),
    activeTurnId: z.string().min(1).optional(),
    activeTurnKind: z.enum(["regular", "compact", "rewind"]).optional(),
  }),
});

const IdleSnapshotSchema = z.object({
  projection: SessionReadResultSchema.shape.projection,
  runtime: SessionReadResultSchema.shape.runtime,
});

/** The result of one call. A refusal is an outcome, not a rejection. */
interface Outcome {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
  /** The code of the error the server answered with, when it gave one. */
  readonly code?: number;
  /** How far a call that failed got: never written, refused by the CLI, or written and never answered. */
  readonly dispatch?: Dispatch;
}

/** The model a send names, and the reasoning level it thinks with. */
interface ModelSelection {
  readonly providerId: string;
  readonly modelId: string;
  readonly options?: { readonly reasoningLevel: string };
}

/** How a turn ended, and which message of the transcript began it, when the server said. */
interface EndedTurn extends TurnEnd {
  readonly messageId?: string | undefined;
}

interface NativeTurnStart {
  readonly seq: number;
  readonly turnId: string | undefined;
  readonly messageId: string | undefined;
  reconciliation?: TurnEnd[];
}

type TranscriptMessage = z.output<typeof SessionMessageSchema>;
type TerminalEvent = Extract<SessionEvent, { type: "turn.completed" | "turn.failed" }>;
type StartEvent = Extract<SessionEvent, { type: "turn.started" }>;
type TurnEvent = { event: StartEvent; fresh: boolean } | { event: TerminalEvent; end: TurnEnd };

interface PendingSteer {
  readonly events: TurnEvent[];
  readonly ready: PromiseWithResolvers<void>;
  redirected?: { turn: number; text: string; inputId: string };
}

interface TurnWait {
  readonly done: Promise<EndedTurn | undefined>;
  cancel(): void;
}

/** A request of the server that waits for the client's answer, and every id it was announced under. */
interface Asking {
  readonly requestId: string;
  readonly toolCallId: string | undefined;
  /** The server announces a request again, under a new id, while it waits: each id is answered. */
  readonly ids: Array<number | string>;
  readonly controller: AbortController;
}

/** How many answered requests are remembered, to answer an announcement that was already on its way. */
const SETTLED_LIMIT = 32;

/**
 * What a session's process was launched with. A process that replaces it is launched with the
 * same: what a resume does not name again stays what it was.
 */
interface Launch {
  readonly env: Readonly<Record<string, string>> | undefined;
  readonly box: BoxRequest | undefined;
  readonly servers: readonly McpServerSpec[] | undefined;
  readonly tools: ToolsMode | undefined;
  readonly visible: VisibleActions | undefined;
  readonly blocks: StartOptions["blocks"] | undefined;
}

/** A turn that waits for the running one; an ask also waits for its answer. */
interface QueuedTurn {
  readonly turn: number;
  readonly text: string;
  readonly attachments?: readonly ZcodeAttachment[];
  readonly ask?: { resolve: (end: string) => void; reject: (error: unknown) => void };
}

/** One attachment entry accepted by ZCode's `session/send` (`jqc` in zcode.cjs). */
interface ZcodeAttachment {
  readonly kind: "image" | "file";
  readonly filename: string;
  readonly localPath?: string;
  readonly dataBase64?: string;
  readonly mimeType?: string;
}

const ZCODE_ATTACHMENTS = { image: true, file: true } as const;

function validateZcodeAttachments(
  harness: HarnessId,
  ability: "start" | "resume" | "send",
  attachments: readonly PromptAttachment[] | undefined,
): void {
  requireAttachments(harness, ability, ZCODE_ATTACHMENTS, attachments);
  for (const attachment of attachments ?? []) {
    if ("artifact" in attachment.source) {
      throw new Unsupported(harness, "control", ability, "artifact attachments must be resolved to path or base64 before delivery");
    }
  }
}

function zcodeAttachmentsOf(
  harness: HarnessId,
  ability: "start" | "resume" | "send",
  cwd: string,
  attachments: readonly PromptAttachment[] | undefined,
): readonly ZcodeAttachment[] | undefined {
  validateZcodeAttachments(harness, ability, attachments);
  if (attachments === undefined || attachments.length === 0) return undefined;
  return attachments.map((attachment): ZcodeAttachment => {
    if ("path" in attachment.source) {
      const localPath = resolve(cwd, attachment.source.path);
      return {
        kind: attachment.kind,
        filename: attachment.name ?? basename(localPath),
        localPath,
      };
    }
    if ("base64" in attachment.source) {
      return {
        kind: attachment.kind,
        filename: attachment.name ?? (attachment.kind === "image" ? "image" : "attachment"),
        dataBase64: attachment.source.base64,
        mimeType: attachment.source.mime,
      };
    }
    throw new Unsupported(harness, "control", ability, "artifact attachments must be resolved to path or base64 before delivery");
  });
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000_000) / 1_000_000_000;
}

/** Combine `step-finish` parts and `turn.completed.payload.usage` into one per-turn `TurnUsage`. */
function mergeZcodeTurnUsage(
  steps: ReadonlyMap<string, ZcodeStepUsage>,
  turnUsage: TurnUsage | undefined,
  model: string | undefined,
  contextWindow: number | undefined,
): TurnUsage | undefined {
  const withMeta = (base: TurnUsage): TurnUsage => ({
    ...base,
    ...(base.contextWindow === undefined && contextWindow !== undefined && contextWindow > 0
      ? { contextWindow: Math.round(contextWindow) }
      : {}),
    ...(base.model === undefined && model !== undefined && model !== "" ? { model: modelName(model) } : {}),
    scope: "turn",
  });
  if (steps.size > 0) {
    let input = 0;
    let output = 0;
    let thought = 0;
    let cachedRead = 0;
    let cachedWrite = 0;
    let total = 0;
    let hasTotal = false;
    let costUsd = 0;
    for (const step of steps.values()) {
      input += step.input;
      output += step.output;
      thought += step.thought;
      cachedRead += step.cachedRead;
      cachedWrite += step.cachedWrite;
      if (step.total !== undefined) {
        total += step.total;
        hasTotal = true;
      }
      costUsd = roundUsd(costUsd + step.costUsd);
    }
    const finalTotal = hasTotal ? total : input + output + thought + cachedRead + cachedWrite;
    return withMeta({
      input,
      output,
      cachedRead,
      cachedWrite,
      ...(thought > 0 ? { thought } : {}),
      total: finalTotal,
      costUsd: costUsd > 0 ? costUsd : (turnUsage?.costUsd ?? 0),
    });
  }
  return turnUsage === undefined ? undefined : withMeta(turnUsage);
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

class LiveSession {
  nativeId = "";
  /** The turns niwa has started; the running one, if any, has this number. */
  turn = 0;
  assigned = 0;
  busy = false;
  /** Whether the running turn's start was reported. */
  began = false;
  turnInput = "";
  turnInputId = "";
  eventSeq = -1;
  lastNativeStartSeq = -1;
  nativeTurnStart: NativeTurnStart | undefined;
  bareTurnStart: NativeTurnStart | undefined;
  steer: PendingSteer | undefined;
  /** Start identities already bound in this process, including those of completed turns. */
  readonly seenStarts = new Set<string>();
  stopping = false;
  closing: Promise<void> | undefined;
  ended = false;
  /** The surface (servers, allow-list, deny-list) the process was given, as JSON; a resume compares it. */
  surface = "{}";
  /** What the process was launched with. */
  launch: Launch = { env: undefined, box: undefined, servers: undefined, tools: undefined, visible: undefined, blocks: undefined };
  cwd: string | undefined;
  failure: string | undefined;
  stderrTail = "";
  readonly queue: QueuedTurn[] = [];
  /** The model every send names; none when the session runs the installation's default. */
  selection: ModelSelection | undefined;
  /** The last confirmed model emitted to watchers, so confirmed updates are emitted once. */
  reportedModel: string | undefined;
  /** Context window reported by `session.created`, when present. */
  contextWindow: number | undefined;
  /** Per-step token/cost usage for the active turn, keyed by `partId`. */
  readonly stepUsage = new Map<string, ZcodeStepUsage>();
  /** Compaction keys already emitted as `SessionEvent("compaction")`. */
  readonly emittedCompactions = new Set<string>();
  /** Tool call ids already emitted as `SessionEvent("tool-call")`. */
  readonly emittedToolCalls = new Set<string>();
  /** Tool call ids already emitted as `SessionEvent("tool-result")`. */
  readonly emittedToolResults = new Set<string>();
  /** Subagent child ids already announced as started. */
  readonly startedSubagents = new Set<string>();
  /** Subagent child ids already announced as finished. */
  readonly finishedSubagents = new Set<string>();
  /** The subscription kind the server took. */
  delivery: string | undefined;
  nextId = 1;
  /** Where this session's reverse requests go, when it has been given a place for them. */
  reverse: ReverseHandler | undefined;
  /** The reverse requests waiting for an answer, by the server's own id of them. */
  readonly asking = new Map<string, Asking>();
  /** The answers given to the last requests, by the server's own id of them. */
  readonly settled = new Map<string, Answered>();

  hub = new LifeEventHub();
  readonly pending = new Map<number, (outcome: Outcome) => void>();
  private readonly turnWaiters: Array<(end: EndedTurn | undefined) => void> = [];

  constructor(readonly child: AgentProcess) {}

  /** Transfer the life hub to a replacement process so watchers stay attached without closing. */
  detachHub(): LifeEventHub {
    const carried = this.hub;
    this.hub = new LifeEventHub();
    this.hub.close();
    return carried;
  }

  /** The server stops waiting for a request, or for all of them: what they asked is no longer wanted. */
  cancelAsking(which?: { readonly requestId: string | undefined; readonly toolCallId: string | undefined }): void {
    for (const asking of [...this.asking.values()]) {
      if (which !== undefined) {
        const same = which.requestId !== undefined ? asking.requestId === which.requestId : asking.toolCallId === which.toolCallId;
        if (!same) continue;
      }
      asking.controller.abort();
    }
  }

  /** Fail every queued ask, and drop the queue; returns how many turns were dropped. */
  dropQueue(reason: string): number {
    const dropped = this.queue.splice(0);
    for (const entry of dropped) {
      entry.ask?.reject(new Error(reason));
      this.emit({ kind: "turn-discarded", turn: entry.turn });
    }
    return dropped.length;
  }

  emit(event: LifeEvent): void {
    this.hub.emit(event);
  }

  expectTurn(timeoutMs: number): TurnWait {
    if (this.ended) return { done: Promise.resolve(undefined), cancel: () => {} };
    let waiter: (end: EndedTurn | undefined) => void = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const drop = (): void => {
      clearTimeout(timer);
      const at = this.turnWaiters.indexOf(waiter);
      if (at !== -1) this.turnWaiters.splice(at, 1);
    };
    const done = new Promise<EndedTurn | undefined>((resolve) => {
      waiter = (end) => {
        clearTimeout(timer);
        resolve(end);
      };
      this.turnWaiters.push(waiter);
      timer = setTimeout(() => {
        drop();
        resolve(undefined);
      }, timeoutMs);
    });
    return { done, cancel: drop };
  }

  settleTurn(end: EndedTurn | undefined): void {
    for (const waiter of this.turnWaiters.splice(0)) waiter(end);
  }

  /** The child is gone: every call in flight and every waiter is released, every watcher told. */
  end(failure?: string): void {
    if (this.ended) return;
    this.ended = true;
    this.busy = false;
    this.steer?.ready.resolve();
    this.steer = undefined;
    this.cancelAsking();
    const lost = this.dropQueue(failure ?? "the session ended");
    if (failure !== undefined) {
      this.failure = failure;
      this.emit({ kind: "activity", at: Date.now(), detail: failure });
    }
    if (lost > 0) {
      this.emit({ kind: "activity", at: Date.now(), detail: `${lost} queued message(s) were never delivered: the session ended` });
    }
    const reason = this.failure ?? "the session process closed";
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const settle of pending) settle({ ok: false, error: reason, dispatch: "uncertain" });
    this.settleTurn(undefined);
    this.hub.close();
  }
}

/** The control side for ZCode. It owns every process it starts and terminates them itself. */
export function zcodeControl(options: ZcodeControlOptions): ZcodeSessionControl {
  const binary = options.binary ?? "zcode";
  const permissions = options.permissions ?? "allow";
  const callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
  const stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
  const harnessId = HarnessIdSchema.parse(options.harness);

  // The installation is resolved once. The reading side opens its database; the child is told the same
  // directory and database (a child left to itself uses `~/.zcode`). What a box gives it is the
  // installation's profile, resolved with the rest of the box.
  const home = options.home === undefined ? undefined : resolve(options.home);
  const effectiveHome =
    home ??
    (options.env?.["ZCODE_STORAGE_DIR"]?.trim()
      ? resolve(options.env["ZCODE_STORAGE_DIR"].trim())
      : process.env["ZCODE_STORAGE_DIR"]?.trim()
        ? resolve(process.env["ZCODE_STORAGE_DIR"].trim())
        : join(homedir(), ".zcode"));
  const installationEnv = installationStorage(home);

  /** The sessions by id; `owned` also holds those still starting. */
  const sessions = new Map<string, LiveSession>();
  const owned = new Set<LiveSession>();
  /** Per-session remembered effort for cold resume when omitted. */
  const rememberedEfforts = new Map<string, string>();
  /** The launches under way: a process that is being born is not yet in `owned`. */
  const launching = new Set<Promise<unknown>>();
  /** The resumes under way, by session: the last of those waiting for the session's turn at it. */
  const resuming = new Map<string, Promise<void>>();
  /** Live models captured from server responses when available. */
  let cachedLiveModels: readonly HarnessModel[] | undefined;
  let disposed = false;

  function noteLiveModels(payload: unknown): void {
    if (disposed) return;
    const live = extractZcodeLiveModels(payload, options.model);
    if (live.length > 0) cachedLiveModels = live;
  }

  function unavailable(ability: string, detail: string): Unavailable {
    return new Unavailable(harnessId, "control", ability, detail);
  }

  // -- the client ----------------------------------------------------------

  function writeLine(session: LiveSession, line: string): void {
    const stdin = session.child.stdin;
    if (stdin === null || stdin.destroyed || session.stopping || session.ended) {
      throw unavailable("send", session.failure ?? "the session is not running");
    }
    stdin.write(`${line}\n`);
  }

  /** One call, matched to its answer by id. It never rejects. */
  function call(session: LiveSession, method: string, params: Record<string, unknown>, timeoutMs = callTimeoutMs): Promise<Outcome> {
    const id = session.nextId;
    session.nextId += 1;
    return new Promise<Outcome>((resolve) => {
      const timer = setTimeout(() => {
        if (session.pending.delete(id)) resolve({ ok: false, error: `the call ${method} timed out`, dispatch: "uncertain" });
      }, timeoutMs);
      session.pending.set(id, (outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      });
      try {
        writeLine(session, JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        session.pending.delete(id);
        resolve({ ok: false, error: error instanceof Error ? error.message : String(error), dispatch: "unsent" });
      }
    });
  }

  // -- the demux ------------------------------------------------------------

  function handleLine(session: LiveSession, line: string): void {
    if (line.length === 0) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      session.emit({ kind: "activity", at: Date.now(), detail: `a line of the output stream could not be read: ${String(error)}` });
      return;
    }
    const read = FrameSchema.safeParse(value);
    if (!read.success) {
      session.emit({ kind: "activity", at: Date.now(), detail: `a line of the output stream is not an envelope: ${line.slice(0, 200)}` });
      return;
    }
    const frame = read.data;
    if (frame.method === undefined) {
      if (typeof frame.id !== "number") return;
      const settle = session.pending.get(frame.id);
      if (settle === undefined) return;
      session.pending.delete(frame.id);
      settle(
        frame.error === undefined
          ? { ok: true, result: frame.result }
          : {
              ok: false,
              error: frame.error.message ?? "the call failed",
              ...(frame.error.code === undefined ? {} : { code: frame.error.code }),
              dispatch: "refused",
            },
      );
    } else if (frame.id !== undefined && frame.id !== null) {
      answerServerRequest(session, frame.id, frame.method, frame.params);
    } else {
      handleNotification(session, frame.method, frame.params);
    }
  }

  /** A message the snapshot does not know: the typed unknown, and the words of it in the log. */
  function emitUnknown(session: LiveSession, unknown: UnknownVariant): void {
    for (const sign of unknownVariantSigns(Date.now(), ZCODE_PROTOCOL, unknownVariantName(unknown), unknown.raw, unknownDetail(unknown))) {
      session.emit(sign);
    }
  }

  /**
   * Answer a request the server makes of the client, whichever it is: unanswered, the turn waits
   * forever, and an answer that does not fit the schema of its method is refused by the server.
   * What each request comes to is `requestAction`'s: a permission and a question go to the place
   * the session's reverse requests go, and a session with none answers a permission by its policy
   * and declines a question, since nobody is there to ask. A request the snapshot does not know
   * gets an empty answer, which the server takes (the language of the reply), and is told in the log.
   */
  function answerServerRequest(session: LiveSession, id: number | string, method: string, params: unknown): void {
    const read = readRequest(id, method, params);
    if (read.unknown !== undefined) emitUnknown(session, read.unknown);
    const action = requestAction(read.request, { asksQuestions: session.reverse !== undefined });
    switch (action.do) {
      case "answer":
        reply(session, [id], action.result);
        return;
      case "error":
        replyError(session, id, action.code, action.message);
        return;
      case "permission":
        if (session.reverse !== undefined) void askPermission(session, session.reverse, id, action.params, params);
        else reply(session, [id], { decision: permissions, reason: `niwa ${permissions === "allow" ? "allowed" : "denied"} this request` });
        return;
      case "user-input":
        if (session.reverse !== undefined) void askUserInput(session, session.reverse, id, action.params, params);
        else reply(session, [id], { action: "decline", reason: "niwa has no one to ask" });
        return;
      default:
        assertNever(action, "request action");
    }
  }

  /** Answer the server's requests, once each; a child that is going away has nobody to answer. */
  function reply(session: LiveSession, ids: readonly (number | string)[], result: Answered): void {
    for (const id of ids) {
      try {
        writeLine(session, JSON.stringify({ id, result }));
      } catch {
        // The child is going away; there is no one to answer.
      }
    }
  }

  /** Refuse a request the way JSON-RPC does: with an error in place of a result. */
  function replyError(session: LiveSession, id: number | string, code: number, message: string): void {
    try {
      writeLine(session, JSON.stringify({ id, error: { code, message } }));
    } catch {
      // The child is going away; there is no one to answer.
    }
  }

  /**
   * Begin to wait for the answer to a request. The server announces a request again, under a new id,
   * while it waits for it: that is the same request, answered when the first is. Nothing is returned
   * for an announcement of a request already waited for, or already answered.
   */
  function beginAsking(session: LiveSession, id: number | string, requestId: string, toolCallId: string | undefined): Asking | undefined {
    const waiting = session.asking.get(requestId);
    if (waiting !== undefined) {
      waiting.ids.push(id);
      return undefined;
    }
    const answered = session.settled.get(requestId);
    if (answered !== undefined) {
      reply(session, [id], answered);
      return undefined;
    }
    const asking: Asking = { requestId, toolCallId, ids: [id], controller: new AbortController() };
    session.asking.set(requestId, asking);
    return asking;
  }

  /** The request is answered: every id it was announced under gets the answer. */
  function endAsking(session: LiveSession, asking: Asking, answer: Answered): void {
    session.asking.delete(asking.requestId);
    session.settled.set(asking.requestId, answer);
    if (session.settled.size > SETTLED_LIMIT) {
      const oldest = session.settled.keys().next().value;
      if (oldest !== undefined) session.settled.delete(oldest);
    }
    reply(session, asking.ids, answer);
  }

  /**
   * Hand a question to the place a session's reverse requests go, and wait for the answer.
   * The server's wait is the request's: the signal is aborted when the server stops waiting. A
   * handler that fails answers nothing.
   */
  async function reverseAnswer(
    session: LiveSession,
    handler: ReverseHandler,
    asking: Asking,
    question: Question,
    raw: { readonly method: string; readonly params: unknown },
  ): Promise<Answer> {
    try {
      return await handler(makeSessionId(harnessId, session.nativeId), { question, raw, signal: asking.controller.signal });
    } catch {
      return { cancelled: true };
    }
  }

  /** A permission request, as a question for whoever answers for the session. */
  async function askPermission(
    session: LiveSession,
    handler: ReverseHandler,
    id: number | string,
    request: RequestPermissionParams,
    raw: unknown,
  ): Promise<void> {
    const read = readPermission(request);
    const asking = beginAsking(session, id, read.requestId, read.toolCallId);
    if (asking === undefined) return;
    const answer = await reverseAnswer(session, handler, asking, read.ask.question, { method: "interaction/requestPermission", params: raw });
    endAsking(session, asking, read.ask.answer(answer));
  }

  /**
   * A user input request: its questions go one by one, each as a question of its own, and the answers
   * go back together. A question left with no answer, or one the server stopped waiting for, ends the request.
   */
  async function askUserInput(
    session: LiveSession,
    handler: ReverseHandler,
    id: number | string,
    request: RequestUserInputParams,
    raw: unknown,
  ): Promise<void> {
    const read = readUserInput(request);
    const asking = beginAsking(session, id, read.requestId, read.toolCallId);
    if (asking === undefined) return;
    const texts: string[] = [];
    for (const entry of read.ask.questions) {
      const answer = asking.controller.signal.aborted
        ? ({ cancelled: true } as const)
        : await reverseAnswer(session, handler, asking, entry.question, { method: "interaction/requestUserInput", params: raw });
      const text = entry.textOf(answer);
      if (text === undefined) {
        endAsking(session, asking, INPUT_CANCELLED);
        return;
      }
      texts.push(text);
    }
    endAsking(session, asking, read.ask.answer(texts));
  }

  /**
   * The notifications of the server: the end of a turn matters, the rest is a sign of life or nothing.
   * What each comes to is `notificationAction`'s; what the snapshot does not know is told in the log.
   */
  function handleNotification(session: LiveSession, method: string, params: unknown): void {
    const read = readNotification(method, params);
    switch (read.kind) {
      case "known":
        break;
      // The conversation view of ZCode's own desktop: nothing a session's driver has use for.
      case "side-channel":
        return;
      case "unknown":
        emitUnknown(session, read.unknown);
        return;
      default:
        assertNever(read, "notification");
    }
    const notification = read.notification;
    const action = notificationAction(notification);
    if (action.do === "mcp-telemetry") {
      const telemetry = action.telemetry;
      const at = telemetry.occurredAt || Date.now();
      switch (telemetry.kind) {
        case "process_start":
          session.emit({
            kind: "mcp-status",
            at,
            server: telemetry.mcpId,
            status: "pending",
            source: telemetry.mcpSource,
            reason: "process_start",
          });
          return;
        case "process_crash": {
          const detail = [
            telemetry.exitCode === null ? undefined : `exitCode=${telemetry.exitCode}`,
            telemetry.signal === null ? undefined : `signal=${telemetry.signal}`,
            `uptimeMs=${Math.round(telemetry.uptimeMs)}`,
          ]
            .filter(Boolean)
            .join(", ");
          session.emit({
            kind: "mcp-status",
            at,
            server: telemetry.mcpId,
            status: "failed",
            source: telemetry.mcpSource,
            reason: "process_crash",
            error: detail === "" ? "MCP process crashed" : `MCP process crashed (${detail})`,
          });
          return;
        }
        case "session_startup": {
          if (session.nativeId !== "" && telemetry.sessionId !== session.nativeId) return;
          if (telemetry.failedCount > 0) {
            session.emit({
              kind: "mcp-status",
              at,
              server: "session-mcp",
              status: "failed",
              reason: "session_startup",
              error: `${telemetry.failedCount} of ${telemetry.configuredCount} MCP servers failed to start (${telemetry.connectedCount} connected)`,
            });
          } else if (telemetry.configuredCount > 0 && telemetry.connectedCount > 0) {
            session.emit({
              kind: "mcp-status",
              at,
              server: "session-mcp",
              status: "connected",
              reason: "session_startup",
            });
          }
          return;
        }
        case "memory":
          return;
      }
    }
    // The server says it no longer waits for a request when it resolves it, by whom or why: that is
    // all niwa sees of a cancel. A subagent's request is asked under this session, so it is closed by its id.
    if (action.do === "stop-asking") {
      if (action.requestId !== undefined || action.toolCallId !== undefined) {
        session.cancelAsking({ requestId: action.requestId, toolCallId: action.toolCallId });
      }
      session.emit({ kind: "activity", at: Date.now(), detail: action.detail });
      return;
    }
    // A subagent's turn is not this session's, but its progress is still a sign of life so the parent does not appear stuck.
    const event = notification.method === "session/event" ? notification.params : undefined;
    if (event !== undefined && event.sessionId !== session.nativeId) {
      const at = Date.now();
      const childId = event.sessionId;
      if (event.type === "session.created" || event.type === "turn.started") {
        if (!session.startedSubagents.has(childId) && !session.finishedSubagents.has(childId)) {
          session.startedSubagents.add(childId);
          session.emit({ kind: "subagent", at, phase: "started", childId, status: "running" });
        }
      } else if (event.type === "turn.completed" || event.type === "turn.failed" || event.type === "session.closed") {
        if (!session.finishedSubagents.has(childId)) {
          session.startedSubagents.add(childId);
          session.finishedSubagents.add(childId);
          session.emit({
            kind: "subagent",
            at,
            phase: "finished",
            childId,
            status: event.type === "turn.failed" ? "failed" : "completed",
          });
        }
      }
      const tool = action.do === "activity" ? action.tool : undefined;
      session.emit({ kind: "activity", at, detail: `subagent:${event.type}`, ...(tool === undefined ? {} : { tool }) });
      return;
    }
    if (event?.type === "session.created" && event.payload?.contextWindow !== undefined && event.payload.contextWindow > 0) {
      session.contextWindow = Math.round(event.payload.contextWindow);
    }
    const fresh = event !== undefined && event.seq > session.eventSeq;
    if (fresh) session.eventSeq = event.seq;
    if (event?.type === "turn.started") handleTurnEvent(session, { event, fresh });
    switch (action.do) {
      case "end-turn":
        if (event?.type === "turn.completed" || event?.type === "turn.failed") {
          handleTurnEvent(session, { event, end: action.end });
        }
        return;
      case "activity": {
        const at = Date.now();
        if (event !== undefined) {
          const stepUsage = extractZcodeStepUsage(event);
          if (stepUsage !== undefined) {
            session.stepUsage.set(stepUsage.partId, stepUsage);
          }
          const compacted = extractZcodeCompaction(event);
          if (compacted !== undefined && !session.emittedCompactions.has(compacted.key)) {
            session.emittedCompactions.add(compacted.key);
            session.emit({
              kind: "compaction",
              at,
              trigger: compacted.trigger,
              ...(compacted.summary === undefined ? {} : { summary: compacted.summary }),
              ...(compacted.tokensBefore === undefined ? {} : { tokensBefore: compacted.tokensBefore }),
              ...(compacted.tokensAfter === undefined ? {} : { tokensAfter: compacted.tokensAfter }),
            });
          }
          const toolNotice = extractZcodeTool(event);
          if (toolNotice !== undefined) {
            const hasInput =
              toolNotice.input !== undefined &&
              (typeof toolNotice.input !== "object" || toolNotice.input === null || Array.isArray(toolNotice.input) || Object.keys(toolNotice.input).length > 0);
            const shouldEmitCall =
              !session.emittedToolCalls.has(toolNotice.callId) &&
              (toolNotice.phase !== "pending" || hasInput);
            if (shouldEmitCall) {
              session.emittedToolCalls.add(toolNotice.callId);
              session.emit({
                kind: "tool-call",
                at,
                callId: toolNotice.callId,
                name: toolNotice.name,
                category: toolNotice.category,
                ...(toolNotice.target === undefined ? {} : { target: toolNotice.target }),
                ...(toolNotice.paths === undefined ? {} : { paths: [...toolNotice.paths] }),
                ...(toolNotice.input === undefined ? {} : { input: toolNotice.input }),
                detail: toolNotice.detail,
              });
            }
            if ((toolNotice.phase === "completed" || toolNotice.phase === "error") && !session.emittedToolResults.has(toolNotice.callId)) {
              session.emittedToolResults.add(toolNotice.callId);
              session.emit({
                kind: "tool-result",
                at,
                callId: toolNotice.callId,
                name: toolNotice.name,
                category: toolNotice.category,
                ok: toolNotice.phase === "completed",
                ...(toolNotice.output === undefined ? {} : { output: toolNotice.output }),
                detail: toolNotice.detail,
              });
              return;
            }
            if (shouldEmitCall) return;
          }
          const subagent = extractZcodeSubagent(event);
          if (subagent !== undefined) {
            const { childId, parentCallId, role, status } = subagent;
            if (subagent.phase === "finished") {
              if (!session.finishedSubagents.has(childId)) {
                session.startedSubagents.add(childId);
                session.finishedSubagents.add(childId);
                session.emit({
                  kind: "subagent",
                  at,
                  phase: "finished",
                  childId,
                  ...(parentCallId === undefined ? {} : { parentCallId }),
                  ...(role === undefined ? {} : { role }),
                  ...(status === undefined ? {} : { status }),
                });
              }
            } else if (!session.finishedSubagents.has(childId)) {
              const phase = !session.startedSubagents.has(childId)
                ? "started"
                : subagent.phase === "updated"
                  ? "updated"
                  : undefined;
              if (phase !== undefined) {
                session.startedSubagents.add(childId);
                session.emit({
                  kind: "subagent",
                  at,
                  phase,
                  childId,
                  ...(parentCallId === undefined ? {} : { parentCallId }),
                  ...(role === undefined ? {} : { role }),
                  ...(status === undefined ? {} : { status }),
                });
              }
            }
          }
        }
        session.emit({ kind: "activity", at, detail: action.detail, ...(action.tool === undefined ? {} : { tool: action.tool }) });
        return;
      }
      case "ignore":
        return;
      default:
        assertNever(action, "notification action");
    }
  }

  function handleTurnEvent(session: LiveSession, frame: TurnEvent): void {
    // The old turn can end before the command response. Hold the following lifecycle frames
    // until the response tells us whether the command owns a new turn.
    if (!session.busy && session.steer !== undefined) {
      session.steer.events.push(frame);
      return;
    }
    if ("end" in frame) {
      handleTerminal(session, frame.event, frame.end);
    } else if (session.busy && session.nativeTurnStart === undefined) {
      const { turnId, seq, payload } = frame.event;
      const inputId = payload?.inputId;
      const messageId = payload?.messageId;
      const keys = [
        ...(turnId === undefined ? [] : [`turn:${turnId}`]),
        ...(inputId === undefined ? [] : [`input:${inputId}`]),
        ...(messageId === undefined ? [] : [`message:${messageId}`]),
      ];
      if (seq > session.lastNativeStartSeq
        && (inputId === session.turnInputId
          || (inputId === undefined && (payload?.input === session.turnInput || (payload === undefined && turnId !== undefined))))
        && !keys.some((key) => session.seenStarts.has(key))) {
        session.nativeTurnStart = { seq, turnId, messageId };
        session.lastNativeStartSeq = seq;
        for (const key of keys) session.seenStarts.add(key);
      } else if (frame.fresh && turnId === undefined && payload === undefined) {
        // This only provides a sequence floor for session/read. It supplies no ownership.
        session.bareTurnStart ??= { seq, turnId, messageId };
      }
    }
  }

  function handleTerminal(session: LiveSession, event: TerminalEvent, end: TurnEnd): void {
    const note = (detail: string): void => session.emit({ kind: "activity", at: Date.now(), detail });
    const start = session.nativeTurnStart ?? session.bareTurnStart;
    if (!session.busy) {
      note(`a turn ended while none was running (${end.outcome})`);
      return;
    }
    if (start !== undefined && event.seq <= start.seq) {
      note("ignored a ZCode terminal event without a matching start");
      return;
    }
    const inputId = event.payload?.inputId;
    if ((inputId !== undefined && inputId !== session.turnInputId)
      || (event.turnId !== undefined && start?.turnId !== undefined && event.turnId !== start.turnId)
      || (event.turnId !== undefined && start?.turnId === undefined && session.seenStarts.has(`turn:${event.turnId}`))) {
      note("ignored a ZCode terminal event for another turn");
      return;
    }
    if (inputId === session.turnInputId || (event.turnId !== undefined && event.turnId === start?.turnId)) {
      endTurn(session, end);
    } else if (start !== undefined) {
      note("ignored an uncorrelated ZCode terminal event");
      if (start.reconciliation === undefined) {
        start.reconciliation = [end];
        void reconcileTerminal(session, start, event.seq, start.reconciliation);
      } else {
        start.reconciliation.push(end);
      }
    } else {
      note("ignored a ZCode terminal event without a matching start");
    }
  }

  function confirmedTerminal(last: TranscriptMessage | undefined, candidates: TurnEnd[]): TurnEnd | undefined {
    if (last?.info.role === "assistant" && last.info.time.completed !== undefined) {
      const response = messageText(last);
      for (const end of candidates) {
        if (end.outcome === "completed" && last.info.error === undefined && last.info.finish !== "tool-calls"
          && (end.response === "" || end.response === response)) return { outcome: "completed", response };
        if (end.outcome === "failed" && end.error !== undefined && last.info.error?.["message"] === end.error) {
          // The transcript ZCode wrote holds the error of this very turn: the turn is settled.
          return { ...end, failure: deliveredFailure(zcodeTurnFailure(last.info.error)) };
        }
      }
    }
    return undefined;
  }

  async function reconcileTerminal(session: LiveSession, start: NativeTurnStart, terminalSeq: number, candidates: TurnEnd[]): Promise<void> {
    const current = (): boolean => session.busy && !session.stopping && (session.nativeTurnStart ?? session.bareTurnStart) === start;
    const timeout = Math.min(callTimeoutMs, TERMINAL_READ_TIMEOUT_MS);
    let retry = TERMINAL_RETRY_MS;
    let idleSince: number | undefined;
    const params: SessionReadParams = { sessionId: session.nativeId, messageLimit: 1, contentProfile: "index" };
    while (current()) {
      const read = await call(session, "session/read", params, timeout);
      if (!current()) return;
      const snapshot = SessionReadResultSchema.safeParse(read.result);
      if (read.ok && snapshot.success) {
        const { projection, runtime, messages } = snapshot.data;
        // currentTurnId is the last projected turn. Only runtime identifies active work.
        const idle = projection.sessionId === session.nativeId && runtime.eventSeq >= terminalSeq
          && runtime.activeTurnId === undefined && runtime.activeTurnKind === undefined
          && runtime.pendingRequestIds.length === 0
          && (projection.status === "idle" || projection.status === "completed" || projection.status === "error")
          && (start.turnId === undefined || projection.currentTurnId === start.turnId);
        if (idle) {
          if (start.turnId !== undefined && projection.status === "error" && projection.lastError !== undefined) {
            const error = projection.lastError;
            // The projection identifies the failed turn. An uncorrelated notification can repeat
            // its error text even when its provider details belong to a different turn.
            endTurn(session, { outcome: "failed", response: "", error: error.message, failure: deliveredFailure(zcodeTurnFailure(error)) });
            return;
          }
          if (start.messageId === undefined) break;
          idleSince ??= performance.now();
          // The bounded snapshot often contains the answer. If it doesn't, history can lag;
          // look for the assistant message linked to the exact user message.
          const parent = start.messageId;
          const assistantForTurn = (message: TranscriptMessage): boolean => message.info.role === "assistant"
            && message.info.sessionId === params.sessionId && message.info.parentMessageId === parent;
          const matchingEnd = (message: TranscriptMessage | undefined): TurnEnd | undefined => {
            const end = confirmedTerminal(message, candidates);
            return end !== undefined && (projection.status === "error") === (end.outcome === "failed") ? end : undefined;
          };
          const fromSnapshot = SessionMessageSchema.safeParse(messages.at(-1));
          const projectedEnd = fromSnapshot.success && assistantForTurn(fromSnapshot.data) ? matchingEnd(fromSnapshot.data) : undefined;
          const end = projectedEnd ?? matchingEnd((await transcript(session, timeout)).findLast(assistantForTurn));
          if (!current()) return;
          if (end !== undefined) {
            endTurn(session, end);
            return;
          }
          if (performance.now() - idleSince >= TERMINAL_HISTORY_GRACE_MS) break;
          retry = TERMINAL_RETRY_MS;
        } else {
          idleSince = undefined;
        }
      } else {
        idleSince = undefined;
      }
      await Bun.sleep(retry);
      retry = Math.min(retry * 2, TERMINAL_MAX_RETRY_MS);
    }
    if (!current()) return;
    // ZCode is idle, but its terminal cannot be attributed. Close the writer and discard the queue
    // with individual outcomes before another turn can change the evidence.
    const reason = "could not correlate a ZCode terminal event with the running turn";
    session.stopping = true;
    const at = Date.now();
    announceTurn(session, at);
    session.emit({ kind: "turn-ended", turn: session.turn, at, outcome: "unknown" });
    session.end(reason);
    await stopSession(session);
  }

  function announceTurn(session: LiveSession, at: number): void {
    if (session.began) return;
    session.began = true;
    session.emit({ kind: "turn-started", turn: session.turn, at });
  }

  function endTurn(session: LiveSession, end: TurnEnd): void {
    const at = Date.now();
    // The turn is over: nothing it asked is waited for any more.
    session.cancelAsking();
    // The end of a turn that came before the answer to its send is still preceded by its start.
    announceTurn(session, at);
    session.busy = false;
    if (end.error !== undefined) session.emit({ kind: "activity", at, detail: end.error });
    // A turn that was cut or broke did not complete.
    if (end.outcome === "completed" && home !== undefined && session.nativeId !== "") {
      const confirmed = persistedModelOf(home, session.nativeId);
      if (confirmed !== undefined && confirmed !== session.reportedModel) {
        session.reportedModel = confirmed;
        session.emit({ kind: "model", model: modelName(confirmed) });
      }
    }
    const messageId = session.nativeTurnStart?.messageId;
    const failed = end.outcome !== "completed";
    const stderr = failed ? session.stderrTail.trim() : "";
    const activeModel =
      session.reportedModel ??
      (session.selection === undefined ? undefined : `${session.selection.providerId}/${session.selection.modelId}`);
    const usage = mergeZcodeTurnUsage(session.stepUsage, end.usage, activeModel, session.contextWindow);
    session.stepUsage.clear();
    session.emit({
      kind: "turn-ended", turn: session.turn, at, outcome: failed ? "failed" : "completed", answer: end.response,
      ...(failed && end.error !== undefined ? { diagnostic: end.error } : {}),
      ...(stderr !== "" ? { stderr } : {}),
      ...(end.failure === undefined ? {} : { failure: end.failure }),
      ...(usage === undefined ? {} : { usage }),
      ...(messageId === undefined ? {} : { readAnswer: () => turnAnswer(session, messageId) }),
    });
    session.settleTurn({ ...end, messageId });
    // A message that waited for this turn becomes a turn of its own.
    drainQueue(session);
  }

  // -- the child ------------------------------------------------------------

  /** Ends the input and lets the child drain, then SIGTERM to the process group, then SIGKILL. */
  function stopSession(session: LiveSession): Promise<void> {
    return session.closing ??= finishStopping(session);
  }

  async function finishStopping(session: LiveSession): Promise<void> {
    session.stopping = true;
    await stopProcessGroup(session.child, { graceMs: stopGraceMs, closeStdin: true });
    session.end();
  }

  /** Spawns a child and pings it. A child that does not answer is stopped. */
  async function spawnSession(cwd: string | undefined, plan: Pick<StartOptions, "env" | "box">): Promise<LiveSession> {
    const launch = launchSession(cwd, plan);
    launching.add(launch);
    try {
      return await launch;
    } finally {
      launching.delete(launch);
    }
  }

  async function launchSession(cwd: string | undefined, plan: Pick<StartOptions, "env" | "box">): Promise<LiveSession> {
    if (disposed) throw unavailable("start", "the control side is disposed");
    // The bound installation supplies its storage defaults after the session environment.
    const env = { ...options.env, ...plan.env, ...installationEnv };
    const launch = plan.box === undefined ? { env } : await boxedStorage(plan.box, env, cwd);
    const child = await spawnAgent({
      harness: harnessId,
      program: binary,
      args: ["app-server", "--stdio", ...(cwd === undefined ? [] : ["--cwd", cwd])],
      cwd,
      // Its own process group, so a stop reaches everything ZCode started and nothing else.
      detached: true,
      ...launch,
    });
    const session = new LiveSession(child);
    owned.add(session);

    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        try {
          handleLine(session, line);
        } catch (error) {
          session.emit({ kind: "activity", at: Date.now(), detail: `a frame failed: ${String(error)}` });
        }
      }
      if (buffer.length > MAX_FRAME_BYTES) {
        buffer = "";
        session.end("a line of the output stream was longer than the frame budget");
        void stopSession(session);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      session.stderrTail = (session.stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
    });
    // A write to a dead child is reported by the closing child, not thrown as an unhandled event.
    child.stdin.on("error", () => {});
    child.on("error", (error) => {
      owned.delete(session);
      session.end(`the session process failed: ${error.message}`);
    });
    child.on("close", (code, signal) => {
      owned.delete(session);
      signalProcessGroup(child, "SIGKILL");
      session.end(
        session.stopping ? "the session was stopped" : `the session process exited (${code ?? signal}): ${session.stderrTail.trim()}`,
      );
    });

    // The control side was disposed while the process was being born: it is not served, and not left running.
    if (disposed) {
      await stopSession(session);
      throw unavailable("start", "the control side was disposed while the process was starting");
    }

    // Ready is an answer that is a capabilities report: anything else is not an app-server of ZCode.
    const ready = await call(session, "runtime/capabilities", {});
    const report = ready.ok ? CapabilitiesSchema.safeParse(ready.result) : undefined;
    if (!ready.ok || report?.success !== true) {
      await stopSession(session);
      throw unavailable("start", ready.ok ? "the CLI answered the readiness ping with no capabilities report" : (ready.error ?? "the CLI did not answer the readiness ping"));
    }
    noteLiveModels(ready.result);
    return session;
  }

  /** Subscribes to the events of a session: without it the server streams none, and no turn can be seen to end. */
  async function subscribe(session: LiveSession): Promise<void> {
    let refusal: string | undefined;
    for (const deliveryKind of DELIVERY_KINDS) {
      const subscribed = await call(session, "session/subscribe", {
        sessionId: session.nativeId,
        deliveryKind,
        includeSnapshot: false,
      });
      if (subscribed.ok) {
        session.delivery = deliveryKind;
        return;
      }
      refusal = subscribed.error;
    }
    throw unavailable("start", refusal ?? "the CLI took no subscription to the events of the session");
  }

  // -- the turns ------------------------------------------------------------

  function promptText(prompt: Prompt): string {
    return prompt.sections.map((section) => section.text).join("\n\n");
  }

  function beginTurn(session: LiveSession, turn: number, text: string, inputId: string): void {
    session.turn = turn;
    session.busy = true;
    session.began = false;
    session.turnInput = text;
    session.turnInputId = inputId;
    session.nativeTurnStart = undefined;
    session.bareTurnStart = undefined;
    session.stepUsage.clear();
  }

  /**
   * Ask ZCode to take a message as a turn. The wait for the turn's end is registered before the
   * request is written, so a turn that ends in the same read as its answer is not missed.
   */
  async function startTurn(
    session: LiveSession,
    text: string,
    turn = ++session.assigned,
    attachments?: readonly ZcodeAttachment[],
  ): Promise<{ turn: number; wait: TurnWait }> {
    if (session.busy) throw new InputNotSent(harnessId, "send", "a turn is already running");
    beginTurn(session, turn, text, randomUUID());
    const wait = session.expectTurn(turnTimeoutMs);
    const params: Record<string, unknown> = { sessionId: session.nativeId, content: text, inputId: session.turnInputId };
    if (session.selection !== undefined) params["modelSelection"] = session.selection;
    if (attachments !== undefined && attachments.length > 0) params["attachments"] = attachments;
    const sent = await call(session, "session/send", params);
    // An answer that is no acceptance of this session's message, after the message was written, may
    // be an acceptance that was garbled: the message may be running.
    const accepted = sent.ok ? SendAckSchema.safeParse(sent.result) : undefined;
    const answer: Outcome =
      accepted === undefined || (accepted.success && accepted.data.sessionId === session.nativeId)
        ? sent
        : { ok: false, error: "the CLI's answer to the send was not an acceptance of it", dispatch: "uncertain" };
    if (!answer.ok) {
      const dispatch = answer.dispatch ?? "uncertain";
      const failure = inputFailure(harnessId, "send", dispatch, answer.error ?? "the CLI refused the message");
      if (dispatch === "uncertain") {
        // The send may have taken effect. Keep later inputs queued until ZCode reports an end.
        wait.cancel();
        throw failure;
      }
      // The message was never taken: its turn never was, and what waited behind it goes on.
      wait.cancel();
      if (session.turn === turn) session.busy = false;
      drainQueue(session);
      throw failure;
    }
    if (session.turn === turn) announceTurn(session, Date.now());
    return { turn, wait };
  }

  /** Wait for a started turn; anything but a completed turn is an error. Returns its answer. */
  async function finishTurn(session: LiveSession, wait: TurnWait, text: string): Promise<string> {
    const end = await wait.done;
    if (end === undefined) throw unavailable("send", session.failure ?? "the turn did not end");
    if (end.outcome !== "completed") throw unavailable("send", `the turn was ${end.outcome}: ${end.error ?? "no reason given"}`);
    return end.response !== "" ? end.response : await turnAnswer(session, end.messageId, text);
  }

  function messageText(message: TranscriptMessage): string {
    return message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
  }

  async function transcript(session: LiveSession, timeoutMs?: number): Promise<TranscriptMessage[]> {
    const read = await call(session, "session/messages", { sessionId: session.nativeId }, timeoutMs);
    const messages = MessagesResultSchema.safeParse(read.result);
    if (!read.ok || !messages.success) return [];
    const known: TranscriptMessage[] = [];
    for (const item of messages.data.messages) {
      const message = SessionMessageSchema.safeParse(item);
      if (message.success) {
        if (message.data.info.sessionId === session.nativeId) known.push(message.data);
        continue;
      }
      // One message the snapshot does not know costs that message, not the answer.
      const unknown: UnknownVariant = { protocol: "zcode", discriminator: "method", value: "session/messages", why: "does not fit the snapshot", raw: item };
      emitUnknown(session, unknown);
    }
    return known;
  }

  /** Read the answer by its parent ID. Legacy ask also supports older starts without a message ID. */
  async function turnAnswer(session: LiveSession, started: string | undefined, sent?: string): Promise<string> {
    const known = await transcript(session);
    const beginning =
      started ?? (sent === undefined ? undefined : known.findLast((message) =>
        message.info.role === "user" && messageText(message).trim() === sent.trim())?.info.messageId);
    if (beginning === undefined) return "";
    let answer = "";
    for (const message of known) {
      if (message.info.role !== "assistant" || message.info.parentMessageId !== beginning) continue;
      const text = messageText(message);
      if (text.trim() !== "") answer = text;
    }
    return answer;
  }

  async function runTurn(
    session: LiveSession,
    text: string,
    attachments?: readonly ZcodeAttachment[],
  ): Promise<string> {
    const { wait } = await startTurn(session, text, ++session.assigned, attachments);
    return finishTurn(session, wait, text);
  }

  /**
   * Starts the turn that waited for the turn that just ended, in the order the messages came.
   * The caller of a message does not wait for its turn; the caller of an ask waits for the answer.
   */
  function drainQueue(session: LiveSession): void {
    if (session.ended || session.stopping || session.busy) return;
    const steer = session.steer;
    if (steer !== undefined) {
      const redirected = steer.redirected;
      if (redirected !== undefined) {
        beginTurn(session, redirected.turn, redirected.text, redirected.inputId);
        announceTurn(session, Date.now());
        releaseSteer(session, steer);
      }
      return;
    }
    const next = session.queue.shift();
    if (next === undefined) return;
    void startTurn(session, next.text, next.turn, next.attachments)
      .then(({ wait }) => {
        if (next.ask === undefined) {
          wait.cancel();
          return undefined;
        }
        return finishTurn(session, wait, next.text).then(next.ask.resolve, next.ask.reject);
      })
      .catch((error: unknown) => {
        next.ask?.reject(error);
        if (error instanceof InputNotSent) session.emit({ kind: "turn-discarded", turn: next.turn });
        // The messages behind it are released by the start that failed, when its message was never taken.
        session.emit({ kind: "activity", at: Date.now(), detail: `a queued message could not be started: ${String(error)}` });
      });
  }

  /** Deliver a message the way a send does and say what became of it; nothing waits for the turn to end. */
  async function deliver(
    session: LiveSession,
    message: string,
    attachments?: readonly ZcodeAttachment[],
  ): Promise<DeliveryReceipt> {
    const at = Date.now();
    if (session.busy || session.steer !== undefined) {
      const turn = ++session.assigned;
      session.queue.push({ turn, text: message, ...(attachments === undefined ? {} : { attachments }) });
      return { status: "queued", turn, at };
    }
    const { turn, wait } = await startTurn(session, message, ++session.assigned, attachments);
    wait.cancel();
    return { status: "started", turn, at };
  }

  /**
   * Delivers the prompt of a resume the way a send does, and never waits for its turn to end.
   *
   * A prompt ZCode may have taken is not a failed resume: the caller already holds the id, and a
   * resume that threw would be tried again and say the prompt twice. Its turn is reported through
   * the signs of life, and a reverse request it raises is answered by the caller the resume
   * returned to.
   */
  async function deliverResume(
    session: LiveSession,
    text: string,
    attachments?: readonly ZcodeAttachment[],
  ): Promise<void> {
    try {
      await deliver(session, text, attachments);
    } catch (error) {
      if (!(error instanceof InputPossiblySent)) throw error;
    }
  }

  /**
   * Put a message into the turn that runs. ZCode refuses a `session/send` while a prompt runs, so this
   * is a `sendText` command that asks for the delivery `guide`; its acknowledgement says what became of
   * it. A ZCode that has no such command refuses by name, and nothing is sent.
   */
  async function steer(
    session: LiveSession,
    message: string,
    attachments?: readonly ZcodeAttachment[],
  ): Promise<DeliveryReceipt> {
    while (session.steer !== undefined) await session.steer.ready.promise;
    if (!session.busy) return deliver(session, message, attachments);
    if (attachments !== undefined && attachments.length > 0) {
      throw new Unsupported(harnessId, "control", "send", "ZCode cannot deliver attachments when steering a running turn");
    }
    const at = Date.now();
    const turn = session.turn;
    const commandId = `niwa-${randomUUID()}`;
    const pending: PendingSteer = { events: [], ready: Promise.withResolvers<void>() };
    session.steer = pending;
    try {
      const delivery = await steerCommand(session, message, commandId, at);
      if (delivery?.delivery !== "startNow") return { status: "delivered", turn, at };
      const redirected = { turn: ++session.assigned, text: message, inputId: delivery.inputId ?? commandId };
      pending.redirected = redirected;
      drainQueue(session);
      return { status: "started", turn: redirected.turn, at };
    } finally {
      if (pending.redirected === undefined) releaseSteer(session, pending);
    }
  }

  function releaseSteer(session: LiveSession, pending: PendingSteer): void {
    if (session.steer !== pending) return;
    session.steer = undefined;
    pending.ready.resolve();
    for (const frame of pending.events) handleTurnEvent(session, frame);
    drainQueue(session);
  }

  async function steerCommand(session: LiveSession, message: string, commandId: string, at: number) {
    const sent = await call(session, "v4/command", {
      ...(session.cwd === undefined ? {} : wire(session.cwd)),
      commandId,
      clientId: "niwa",
      sessionId: session.nativeId,
      type: "sendText",
      payload: { text: message, requestedDelivery: "guide" },
      issuedAt: at,
    });
    if (!sent.ok) {
      if (sent.code === METHOD_NOT_FOUND) {
        throw new Unsupported(harnessId, "control", "send", "this ZCode cannot steer a running turn: it has no v4/command");
      }
      throw inputFailure(harnessId, "send", sent.dispatch ?? "uncertain", sent.error ?? "the CLI refused the message");
    }
    // An answer that is no acknowledgement of the command is taken for a message that may have gone.
    const ack = CommandAckSchema.safeParse(sent.result);
    if (!ack.success) throw inputFailure(harnessId, "send", "uncertain", "the CLI's answer to the steer was not an acknowledgement");
    switch (ack.data.status) {
      case "accepted":
      case "duplicate":
        return ack.data.result;
      case "rejected":
      case "stale":
      case "noop":
      case "failed":
        throw new InputNotSent(harnessId, "send", `the CLI did not take the steer (${ack.data.status}): ${ack.data.reasonCode ?? ack.data.message ?? "no reason given"}`);
      default:
        return assertNever(ack.data.status, "command status");
    }
  }

  function requireSession(id: SessionId, ability: string): LiveSession {
    const session = sessions.get(id.native);
    if (session === undefined) throw unavailable(ability, `the session ${id.native} is not held by this control side`);
    return session;
  }

  /** The model and level a session's sends name; `reported` is the model the server says the session has. */
  function selectionOf(model: string | undefined, effort: string | undefined, reported: ModelRef | undefined): ModelSelection | undefined {
    const ref = model === undefined || model === "" ? reported : parseModel(harnessId, model);
    const level = effort === undefined || effort === "" ? undefined : effort;
    if (ref === undefined) {
      if (level === undefined) return undefined;
      throw new Unsupported(harnessId, "control", "start", `the effort "${level}" needs a model: none was chosen and the CLI named none`);
    }
    // No model chosen and no level: the session runs what the installation has, and the sends say nothing.
    if (ref === reported && level === undefined) return undefined;
    return { ...ref, ...(level === undefined ? {} : { options: { reasoningLevel: level } }) };
  }

  const wire = (cwd: string): { workspace: { workspacePath: string; workspaceKey: string } } => ({
    workspace: { workspacePath: cwd, workspaceKey: cwd },
  });

  /**
   * The model the snapshot of a session names is the model it runs only when no model was asked
   * for: a model that was asked for goes with every send, and ZCode names none back, so the
   * model of such a session is not known and the request is not taken for it.
   */
  function reportModel(session: LiveSession, asked: string | undefined, reported: ModelRef | undefined): void {
    if ((asked === undefined || asked === "") && reported !== undefined) {
      const full = `${reported.providerId}/${reported.modelId}`;
      session.reportedModel = full;
      session.emit({ kind: "model", model: modelName(full) });
    }
  }

  function dynamicWorkflowOf(blocks: StartOptions["blocks"]): Record<string, unknown> {
    const raw = blocks?.["zcode"];
    if (typeof raw !== "object" || raw === null) return {};
    const value = (raw as { dynamicWorkflow?: unknown }).dynamicWorkflow;
    if (value === true) return { dynamicWorkflowEnabled: true, dynamicWorkflowMode: "alwaysOn" };
    if (value === false) return { dynamicWorkflowEnabled: false };
    if (value === "alwaysOn" || value === "onDemand") return { dynamicWorkflowEnabled: true, dynamicWorkflowMode: value };
    return {};
  }

  function rejectSystemAppend(ability: "start" | "resume" | "fork", value: string | undefined): void {
    if (normalizeSystemAppend(value) !== undefined) {
      throw new Unsupported(harnessId, "control", ability, "ZCode does not support native systemAppend");
    }
  }

  function isConfirmedIdle(nativeId: string, result: unknown): boolean {
    const snapshot = IdleSnapshotSchema.safeParse(result);
    if (!snapshot.success) return false;
    const { projection, runtime } = snapshot.data;
    return projection.sessionId === nativeId
      && runtime.activeTurnId === undefined
      && runtime.activeTurnKind === undefined
      && runtime.pendingRequestIds.length === 0
      && (projection.status === "idle" || projection.status === "completed" || projection.status === "error");
  }

  /**
   * Takes the session on in a process of this side, and says what is left to do once it is: the turn of
   * the resume's prompt, which the caller runs after letting go of the session.
   */
  async function resumeSession(id: SessionId, resumeOptions?: ResumeOptions, requireIdle = false): Promise<(() => Promise<void>) | undefined> {
    rejectSystemAppend("resume", resumeOptions?.systemAppend);
    if (resumeOptions?.effort !== undefined) {
      requireLaunch(harnessId, ZCODE_LAUNCH, { effort: resumeOptions.effort });
    }
    if (!requireIdle) {
      validateZcodeAttachments(harnessId, "resume", resumeOptions?.prompt?.attachments);
    }
    if (resumeOptions?.model !== undefined && resumeOptions.model !== "") parseModel(harnessId, resumeOptions.model);
    const text = requireIdle || resumeOptions?.prompt === undefined ? "" : promptText(resumeOptions.prompt);
    const rawAttachments = requireIdle ? undefined : resumeOptions?.prompt?.attachments;
    const named = {
      ...surfaceOf(resumeOptions?.servers, resumeOptions?.tools, resumeOptions?.visible, options.mcp),
      ...dynamicWorkflowOf(resumeOptions?.blocks),
    };
    let launch: Launch = {
      env: resumeOptions?.env,
      box: resumeOptions?.box,
      servers: resumeOptions?.servers,
      tools: resumeOptions?.tools,
      visible: resumeOptions?.visible,
      blocks: resumeOptions?.blocks,
    };

    // A held session continues in its own child: a second child would be a second writer.
    const held = sessions.get(id.native);
    if (requireIdle && held !== undefined && !held.ended) {
      throw unavailable("resume", "the session already has a process");
    }
    if (held?.closing !== undefined) await held.closing;
    let carriedHub: LifeEventHub | undefined;
    let surface: ReturnType<typeof surfaceOf>;
    let workflow: ReturnType<typeof dynamicWorkflowOf>;
    let cwd: string;
    let attachments: readonly ZcodeAttachment[] | undefined;
    if (held !== undefined && !held.ended && !held.stopping) {
      if (resumeOptions?.box !== undefined) throw new Unsupported(harnessId, "control", "resume", LIVE_PROCESS_REFUSAL);
      // What the process was born with is what it keeps: a surface that is the same changes
      // nothing, and one that differs is given to a new process, which takes the session on
      // again. That cannot be done under a running turn. What the resume does not name stays as it
      // was: the new process gets the box, the environment and the restrictions of the old one.
      launch = {
        env: resumeOptions?.env ?? held.launch.env,
        box: held.launch.box,
        servers: resumeOptions?.servers ?? held.launch.servers,
        tools: resumeOptions?.tools ?? held.launch.tools,
        visible: resumeOptions?.visible ?? held.launch.visible,
        blocks: resumeOptions?.blocks ?? held.launch.blocks,
      };
      surface = surfaceOf(launch.servers, launch.tools, launch.visible, options.mcp);
      workflow = dynamicWorkflowOf(launch.blocks);
      const changed = Object.keys(named).length > 0 && JSON.stringify({ ...surface, ...workflow }) !== held.surface;
      if (!changed) {
        // The resume is accepted: its caller names where the reverse requests go from now on.
        if (resumeOptions?.reverse !== undefined) held.reverse = resumeOptions.reverse;
        if (resumeOptions?.effort !== undefined) {
          rememberedEfforts.set(id.native, resumeOptions.effort);
          if (held.selection !== undefined) {
            held.selection = {
              providerId: held.selection.providerId,
              modelId: held.selection.modelId,
              options: { reasoningLevel: resumeOptions.effort },
            };
          } else if (held.reportedModel !== undefined) {
            held.selection = selectionOf(held.reportedModel, resumeOptions.effort, undefined);
          }
        }
        const warmAttachments = zcodeAttachmentsOf(harnessId, "resume", held.cwd ?? process.cwd(), rawAttachments);
        if (text === "" && (warmAttachments === undefined || warmAttachments.length === 0)) return undefined;
        // The prompt of a resume waits behind a running turn, as a send does; it is not an error.
        if (held.busy || held.steer !== undefined) {
          held.queue.push({ turn: ++held.assigned, text, ...(warmAttachments === undefined ? {} : { attachments: warmAttachments }) });
          return undefined;
        }
        // The prompt is delivered like a send: the resume returns once ZCode has taken it, never
        // once its turn has ended, so a reverse request of that turn is answered while it runs.
        return async () => void (await deliverResume(held, text, warmAttachments));
      }
      if (held.busy || held.steer !== undefined) {
        throw unavailable("resume", "a turn is running: the servers and tools of the session change only when it is idle");
      }
      // Validate all throwing inputs before detaching the held hub or stopping the held process.
      cwd = (home === undefined ? undefined : directoryOf(home, id.native)) ?? resumeOptions?.cwd ?? held.cwd ?? process.cwd();
      attachments = zcodeAttachmentsOf(harnessId, "resume", cwd, rawAttachments);
      // The watchers follow the session, not the process: they are handed to the new one.
      carriedHub = held.detachHub();
      sessions.delete(id.native);
    } else {
      surface = surfaceOf(launch.servers, launch.tools, launch.visible, options.mcp);
      workflow = dynamicWorkflowOf(launch.blocks);
      // The session is resumed in the directory it ran in: the database's, else the one the caller says
      // it started in. One neither knows is resumed where this process is, and the CLI says whether it has it.
      cwd = (home === undefined ? undefined : directoryOf(home, id.native)) ?? resumeOptions?.cwd ?? held?.cwd ?? process.cwd();
      attachments = zcodeAttachmentsOf(harnessId, "resume", cwd, rawAttachments);
    }
    let session: LiveSession | undefined;
    try {
      if (carriedHub !== undefined && held !== undefined) {
        await stopSession(held);
      }
      session = await spawnSession(cwd, launch);
      session.cwd = cwd;
      session.reverse = resumeOptions?.reverse ?? held?.reverse;
      session.surface = JSON.stringify({ ...surface, ...workflow });
      session.launch = launch;
      const resumed = await call(session, "session/resume", {
        sessionId: id.native,
        ...wire(cwd),
        ...surface,
        ...workflow,
      });
      if (!resumed.ok) throw unavailable("resume", resumed.error ?? "the CLI did not resume the session");
      if (requireIdle && !isConfirmedIdle(id.native, resumed.result)) {
        throw unavailable("resume", "the exact native session could not be confirmed idle");
      }
      // ZCode restores the mode of a resumed session itself, from its last assistant message (the
      // project's default when it has none), and a resume names none: a session that comes back in
      // another mode than niwa started it in is not run.
      if (resumeOptions?.mode !== undefined) {
        const wanted = SESSION_MODES[resumeOptions.mode];
        const restored = home === undefined ? undefined : persistedModeOf(home, id.native);
        if (restored === undefined) {
          throw unavailable("resume", `the mode ZCode restores the session in cannot be read, so it cannot be compared with "${wanted}" (${resumeOptions.mode}); it was not resumed`);
        }
        if (restored !== wanted) {
          throw unavailable(
            "resume",
            `ZCode restores the session in the mode "${restored}", but niwa started it in "${wanted}" (${resumeOptions.mode}); it was not resumed`,
          );
        }
      }
      session.nativeId = id.native;
      const persisted = resumeOptions?.model === undefined && home !== undefined ? persistedModelOf(home, id.native) : undefined;
      if (persisted !== undefined) session.reportedModel = persisted;
      const asked = resumeOptions?.model ?? persisted ?? options.model;
      const reported = modelRefOf(asRecord(asRecord(resumed.result)["session"])["model"]);
      const effectiveEffort = resumeOptions?.effort ?? rememberedEfforts.get(id.native) ?? options.effort;
      if (resumeOptions?.effort !== undefined) rememberedEfforts.set(id.native, resumeOptions.effort);
      // A process that replaces a held one keeps the model and the effort of the session it replaces unless overridden.
      session.selection =
        held !== undefined && resumeOptions?.model === undefined && resumeOptions?.effort === undefined
          ? held.selection
          : selectionOf(asked, effectiveEffort, reported);
      if (carriedHub !== undefined) {
        session.hub = carriedHub;
        carriedHub = undefined;
      }
      reportModel(session, asked, reported);
      sessions.set(id.native, session);
      await subscribe(session);
    } catch (error) {
      if (session !== undefined) {
        // Only its own entry: another process that took the session on in the meantime is not this one's to drop.
        if (sessions.get(id.native) === session) sessions.delete(id.native);
        await stopSession(session);
      }
      carriedHub?.close();
      throw error;
    }
    const live = session;
    return text === "" && (attachments === undefined || attachments.length === 0)
      ? undefined
      : async () => void (await deliverResume(live, text, attachments));
  }

  // -- the contract ---------------------------------------------------------

  async function runResume(id: SessionId, resumeOptions?: ResumeOptions, requireIdle = false): Promise<void> {
    // Resumes of one session go one at a time through the lookup, the launch and the publishing of its
    // process: two that both found it absent would launch two app-servers, and the later would hide the
    // earlier. The lock is let go before the prompt's turn, which can run for hours.
    const previous = resuming.get(id.native);
    let release: () => void = () => {};
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = (previous ?? Promise.resolve()).then(() => mine);
    resuming.set(id.native, tail);
    let afterwards: (() => Promise<void>) | undefined;
    try {
      await previous;
      afterwards = await resumeSession(id, resumeOptions, requireIdle);
    } finally {
      release();
      if (resuming.get(id.native) === tail) resuming.delete(id.native);
    }
    await afterwards?.();
  }

  return {
    contextChannels: { turnContext: true, emptyStart: true },

    async start(startOptions: StartOptions): Promise<StartedSession> {
      // Everything ZCode cannot do is refused before the child is spawned.
      rejectSystemAppend("start", startOptions.systemAppend);
      const model = startOptions.model ?? options.model;
      const effort = startOptions.effort ?? options.effort;
      const mode = modeOf(startOptions.mode, options.mode, ZCODE_LAUNCH);
      requireLaunch(harnessId, ZCODE_LAUNCH, { model, effort, mode });
      const cwd = startOptions.cwd ?? process.cwd();
      const attachments = zcodeAttachmentsOf(harnessId, "start", cwd, startOptions.prompt.attachments);
      const surface = surfaceOf(startOptions.servers, startOptions.tools, startOptions.visible, options.mcp);
      const workflow = dynamicWorkflowOf(startOptions.blocks);
      if (model !== undefined && model !== "") parseModel(harnessId, model);

      const session = await spawnSession(cwd, startOptions);
      session.cwd = cwd;
      session.reverse = startOptions.reverse;
      session.surface = JSON.stringify({ ...surface, ...workflow });
      session.launch = {
        env: startOptions.env,
        box: startOptions.box,
        servers: startOptions.servers,
        tools: startOptions.tools,
        visible: startOptions.visible,
        blocks: startOptions.blocks,
      };
      try {
        const created = await call(session, "session/create", {
          ...wire(cwd),
          // The mode is always named: left out, the session would take the one the user's or the project's config sets.
          mode: SESSION_MODES[mode],
          ...surface,
          ...workflow,
        });
        if (!created.ok) throw unavailable("start", created.error ?? "the CLI did not create a session");
        noteLiveModels(created.result);
        const snapshot = asRecord(asRecord(created.result)["session"]);
        noteLiveModels(snapshot);
        const native = stringOf(snapshot["sessionId"]);
        if (native === undefined) throw unavailable("start", "the CLI created a session without naming it");
        session.nativeId = native;
        const reported = modelRefOf(snapshot["model"]);
        session.selection = selectionOf(model, effort, reported);
        if (startOptions.effort !== undefined) rememberedEfforts.set(native, startOptions.effort);
        reportModel(session, model, reported);
        sessions.set(native, session);
        await subscribe(session);
      } catch (error) {
        if (sessions.get(session.nativeId) === session) sessions.delete(session.nativeId);
        await stopSession(session);
        throw error;
      }
      const id = makeSessionId(harnessId, session.nativeId);
      // The caller knows the session before its prompt goes: a start cut off while its first turn
      // is on the way still finds it. A session whose name could not be kept is given no work.
      try {
        await startOptions.named?.(id);
      } catch (error) {
        if (sessions.get(session.nativeId) === session) sessions.delete(session.nativeId);
        await stopSession(session);
        throw error;
      }
      // The session exists once ZCode has named it. The prompt is its first turn, delivered like a
      // send: the start waits for ZCode to accept the turn, never for the turn to end.
      const text = promptText(startOptions.prompt);
      if (text === "" && (attachments === undefined || attachments.length === 0)) return { session: id, mode };
      try {
        return { session: id, first: await deliver(session, text, attachments), mode };
      } catch (error) {
        if (sessions.get(session.nativeId) === session) sessions.delete(session.nativeId);
        await stopSession(session);
        throw error;
      }
    },

    resume(id: SessionId, resumeOptions?: ResumeOptions): Promise<void> {
      return runResume(id, resumeOptions, false);
    },

    async attachIdle(id: SessionId, plan: Omit<ResumeOptions, "prompt">): Promise<void> {
      const held = sessions.get(id.native);
      if (disposed || (held !== undefined && !held.ended) || resuming.has(id.native)) {
        throw unavailable("resume", "the session already has a process or a launch");
      }
      await runResume(id, plan, true);
    },

    /**
     * Forks an idle ZCode session via `session/fork` (the app-server client->server RPC;
     * `appControl/forkSession` is a reverse server->client request).
     *
     * Runs `session/fork` inside a fresh ephemeral child-authorized `zcode app-server` process
     * so the warm parent process is never disturbed and the parent's env/box/reverse authority
     * is never exposed to the forked child. Confirms `session/close` returns `{ closed: true }`
     * and terminates the ephemeral fork server before attaching the child in its own process
     * with its full surface and workflow configuration.
     */
    async fork(id: SessionId, forkOptions?: ForkOptions): Promise<ForkResult> {
      if (disposed) throw unavailable("fork", "the control side is disposed");
      rejectSystemAppend("fork", forkOptions?.systemAppend);
      const parent = requireSession(id, "fork");
      if (parent.ended || parent.stopping) {
        throw unavailable("fork", parent.failure ?? "the parent session process has ended");
      }
      if (parent.busy || parent.steer !== undefined) {
        throw unavailable("fork", "cannot fork while a turn is running");
      }
      const model = forkOptions?.model ?? options.model;
      const effort = forkOptions?.effort ?? rememberedEfforts.get(id.native) ?? options.effort;
      const mode = forkOptions?.mode;
      requireLaunch(harnessId, ZCODE_LAUNCH, { model, effort, mode });
      if (model !== undefined && model !== "") parseModel(harnessId, model);
      // Validate surface and workflow block before spawning any process or mutating ZCode state.
      const surface = surfaceOf(forkOptions?.servers, forkOptions?.tools, forkOptions?.visible, options.mcp);
      const workflow = dynamicWorkflowOf(forkOptions?.blocks);

      const childCwd =
        (home === undefined ? undefined : directoryOf(home, id.native)) ??
        forkOptions?.cwd ??
        parent.cwd ??
        process.cwd();
      const childLaunch: Launch = {
        env: forkOptions?.env,
        box: forkOptions?.box,
        servers: forkOptions?.servers,
        tools: forkOptions?.tools,
        visible: forkOptions?.visible,
        blocks: forkOptions?.blocks,
      };

      const forker = await spawnSession(childCwd, childLaunch);
      forker.cwd = childCwd;
      forker.reverse = forkOptions?.reverse;
      forker.nativeId = id.native;
      let childNativeId: string;
      let reportedAt: string;
      try {
        const resumed = await call(forker, "session/resume", {
          sessionId: id.native,
          ...wire(childCwd),
          ...surface,
          ...workflow,
        });
        if (!resumed.ok) {
          throw unavailable("fork", resumed.error ?? "the CLI did not resume the parent session in the fork server");
        }
        let targetMessageId = forkOptions?.at;
        if (targetMessageId === undefined) {
          const known = await transcript(forker);
          const last = known.at(-1);
          if (last === undefined) {
            throw unavailable("fork", "cannot fork an empty session: no messages are persisted yet");
          }
          targetMessageId = last.info.messageId;
        }
        const forked = await call(forker, "session/fork", {
          sessionId: id.native,
          target: { kind: "message", messageId: targetMessageId },
        });
        if (!forked.ok) {
          throw unavailable("fork", forked.error ?? "the CLI did not fork the session");
        }
        const result = asRecord(forked.result);
        const parsedChildId = stringOf(result["forkedSessionId"]);
        if (parsedChildId === undefined) {
          throw unavailable("fork", "the CLI forked the session without naming the child");
        }
        if (parsedChildId === id.native) {
          throw unavailable("fork", "the CLI did not create a distinct session id for the fork");
        }
        childNativeId = parsedChildId;
        reportedAt = stringOf(result["targetMessageId"]) ?? targetMessageId;

        // Require confirmed release of the child runtime before attaching a fresh process.
        const closed = await call(forker, "session/close", { sessionId: childNativeId });
        if (!closed.ok || asRecord(closed.result)["closed"] !== true) {
          throw unavailable(
            "fork",
            closed.ok
              ? "the CLI did not confirm releasing the forked child runtime before reattachment"
              : (closed.error ?? "the CLI failed to release the forked child runtime before reattachment"),
          );
        }
      } finally {
        await stopSession(forker);
      }

      const childId = makeSessionId(harnessId, childNativeId);
      await forkOptions?.named?.(childId);

      const childResume: ResumeOptions = {
        ...(forkOptions?.blocks === undefined ? {} : { blocks: forkOptions.blocks }),
        ...(forkOptions?.mode === undefined ? {} : { mode: forkOptions.mode }),
        ...(forkOptions?.effort === undefined ? {} : { effort: forkOptions.effort }),
        ...(forkOptions?.model === undefined ? {} : { model: forkOptions.model }),
        ...(childCwd === undefined ? {} : { cwd: childCwd }),
        ...(forkOptions?.servers === undefined ? {} : { servers: forkOptions.servers }),
        ...(forkOptions?.visible === undefined ? {} : { visible: forkOptions.visible }),
        ...(forkOptions?.env === undefined ? {} : { env: forkOptions.env }),
        ...(forkOptions?.tools === undefined ? {} : { tools: forkOptions.tools }),
        ...(forkOptions?.context === undefined ? {} : { context: forkOptions.context }),
        ...(forkOptions?.box === undefined ? {} : { box: forkOptions.box }),
        ...(forkOptions?.posture === undefined ? {} : { posture: forkOptions.posture }),
        ...(forkOptions?.reverse === undefined ? {} : { reverse: forkOptions.reverse }),
      };
      await runResume(childId, childResume, false);
      return {
        session: childId,
        ...(mode === undefined ? {} : { mode }),
        at: reportedAt,
      };
    },

    async send(id: SessionId, message: string, sendOptions?: SendOptions): Promise<DeliveryReceipt> {
      validateZcodeAttachments(harnessId, "send", sendOptions?.attachments);
      const session = sessions.get(id.native);
      if (session === undefined) {
        throw new InputNotSent(harnessId, "send", `the session ${id.native} is not held by this control side`);
      }
      const attachments = zcodeAttachmentsOf(harnessId, "send", session.cwd ?? process.cwd(), sendOptions?.attachments);
      // Only a caller that asks for it is steered into the running turn.
      if ((session.busy || session.steer !== undefined) && sendOptions?.into === "turn") {
        return steer(session, message, attachments);
      }
      return deliver(session, message, attachments);
    },

    async interrupt(id: SessionId): Promise<void> {
      const session = requireSession(id, "interrupt");
      if (!session.busy) throw unavailable("interrupt", "no turn is running");
      // An explicit stop clears the queue: the messages that waited behind a turn the caller
      // just stopped must not fire as a surprise.
      session.dropQueue("the turn was interrupted");
      // `session/stop` bypasses the queue of the server, so it lands while the turn streams.
      const stopped = await call(session, "session/stop", { sessionId: id.native });
      if (!stopped.ok) throw unavailable("interrupt", stopped.error ?? "the CLI refused the interrupt");
      // A stopped turn waits for nothing, and the server says so on no wire.
      session.cancelAsking();
    },

    async ask<T>(id: SessionId, askOptions: AskOptions<T>): Promise<AskAnswer<T>> {
      const session = requireSession(id, "ask");
      const attachments = zcodeAttachmentsOf(harnessId, "send", session.cwd ?? process.cwd(), askOptions.prompt.attachments);
      // The schema travels as text, and the answer is checked against the zod schema here: an
      // answer that does not pass is not an answer.
      const jsonSchema = z.toJSONSchema(askOptions.schema, { io: "output", unrepresentable: "any" });
      const instruction = [
        promptText(askOptions.prompt),
        "",
        "Answer with JSON only, matching this schema exactly:",
        JSON.stringify(jsonSchema),
      ].join("\n");
      // An ask into a busy session waits for its turn, behind what is already queued.
      const text = session.busy || session.steer !== undefined
        ? await new Promise<string>((resolve, reject) => {
            session.queue.push({
              turn: ++session.assigned,
              text: instruction,
              ...(attachments === undefined ? {} : { attachments }),
              ask: { resolve, reject },
            });
          })
        : await runTurn(session, instruction, attachments);
      if (text.trim() === "") throw unavailable("ask", "the turn left no answer");
      const checked = askOptions.schema.safeParse(parseJson(text));
      if (!checked.success) {
        throw new AskAnswerValidationError(harnessId, checked.error.issues,
          `the answer did not pass the schema: ${checked.error.issues.map((issue) => issue.path.join(".")).join(", ")}`);
      }
      return { session: id, value: checked.data, at: timestamp(Date.now()) };
    },

    life(id: SessionId): AsyncIterable<LifeEvent> {
      return requireSession(id, "life").hub.stream();
    },

    async listModels(): Promise<readonly HarnessModel[]> {
      if (disposed) throw unavailable("listModels", "the control side is disposed");
      if (cachedLiveModels !== undefined && cachedLiveModels.length > 0) {
        return cachedLiveModels;
      }
      return readZcodeConfiguredModels(effectiveHome, {
        ...(options.model === undefined ? {} : { defaultModel: options.model }),
        ...(options.env === undefined ? {} : { env: options.env }),
      });
    },

    async state(id: SessionId): Promise<SessionState> {
      const session = sessions.get(id.native);
      // A session not held, or whose child is gone, proves nothing about now.
      if (session === undefined || session.ended || session.stopping) return "unknown";
      return session.busy ? "running" : "idle";
    },

    /** The release the shared contract names: stops this session's process and no other. */
    async close(id: SessionId): Promise<void> {
      const session = sessions.get(id.native);
      if (session === undefined) return;
      sessions.delete(id.native);
      await stopSession(session);
    },

    async stop(id: SessionId): Promise<void> {
      const session = sessions.get(id.native);
      if (session === undefined) return;
      sessions.delete(id.native);
      await stopSession(session);
    },

    async dispose(): Promise<void> {
      disposed = true;
      cachedLiveModels = undefined;
      sessions.clear();
      await Promise.all([...owned].map((session) => stopSession(session)));
      // A launch that is still under way stops its own child when it finds the control side disposed.
      await Promise.allSettled([...launching]);
    },
  };
}

/** A model as ZCode names it: the provider and the model in it. */
interface ModelRef {
  readonly providerId: string;
  readonly modelId: string;
}

/** `providerId/modelId`, split at the first slash: a model id may hold slashes of its own. */
function parseModel(harness: HarnessId, model: string): ModelRef {
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) {
    throw new Unsupported(harness, "control", "start", `a model is named "providerId/modelId", not "${model}"`);
  }
  return { providerId: model.slice(0, slash), modelId: model.slice(slash + 1) };
}

/** The model a snapshot of a session names. */
function modelRefOf(value: unknown): ModelRef | undefined {
  const record = asRecord(value);
  const providerId = stringOf(record["providerId"]);
  const modelId = stringOf(record["modelId"]);
  return providerId === undefined || modelId === undefined ? undefined : { providerId, modelId };
}

/**
 * What `session/create` and `session/resume` take of a session's surface (ZCode's
 * `zcodeSessionCreateParamsSchema` and `zcodeSessionResumeParamsSchema`): `mcpServers`, with each
 * `env` as `[{name, value}]` rather than a record, `toolAllowlist` and `toolDenylist`. A resume
 * takes the same three, because a cold resume rebuilds the runtime and would drop them otherwise.
 * The keys are left out when empty, so a session with nothing asked for sends what it always did.
 *
 * niwa's tool mode is the allow-list (`niwa-only` names none of ZCode's own tools) and the
 * `disabledTools` of the visible actions the deny-list; both are the harness's own tool names. ZCode's allow-list is an exact-name filter on
 * every tool of the session, the MCP tools (`mcp__<server>__<tool>`) among them. So when there is
 * an allow-list, the tools niwa knows its servers list (`McpServerSpec.tools`: niwa's own server)
 * are appended to it as `mcp__<server>__<tool>`; a foreign server lists none here, and its tools
 * pass only when the allow-list names them itself. What the installation sets for a server by its
 * name (`ZcodeControlOptions.mcp`) is added to that server's entry.
 */
/** ZCode registers MCP tools with non-alphanumeric runs collapsed to single underscores. */
function sanitizeMcpSegment(value: string): string {
  const sanitized = value.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/_+/g, "_");
  return sanitized.length > 0 ? sanitized : "unknown";
}

function mcpToolNames(serverName: string, toolName: string): string[] {
  const exact = `mcp__${serverName}__${toolName}`;
  const sanitized = `mcp__${sanitizeMcpSegment(serverName)}__${sanitizeMcpSegment(toolName)}`;
  return sanitized === exact ? [exact] : [exact, sanitized];
}

function surfaceOf(
  servers: readonly McpServerSpec[] | undefined,
  mode: ToolsMode | undefined,
  visible: VisibleActions | undefined,
  mcp: Readonly<Record<string, ZcodeMcpOptions>> | undefined,
): Record<string, unknown> {
  const denied = visible?.disabledTools ?? [];
  const hasServers = servers !== undefined && servers.length > 0;
  // Only niwa's tools is an allow-list of none of ZCode's own.
  const own = mode === undefined || mode === "all" ? undefined : mode === "niwa-only" ? [] : mode.allow;
  const served =
    own === undefined
      ? []
      : (servers ?? []).flatMap((server) => (server.tools ?? []).flatMap((tool) => mcpToolNames(server.name, tool)));
  const allowed = own === undefined ? undefined : [...new Set([...own, ...served])];
  return {
    ...(hasServers
      ? {
          mcpServers: servers.map((server) => ({
            name: server.name,
            command: server.command,
            args: [...server.args],
            env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
            ...mcp?.[server.name],
          })),
        }
      : {}),
    ...(allowed === undefined ? {} : { toolAllowlist: allowed }),
    ...(denied.length === 0 ? {} : { toolDenylist: [...denied] }),
  };
}

/** The JSON an answer holds: the answer as it is, in a fence, or after words; text that has none is the text. */
function parseJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  const body = fenced?.[1]?.trim() ?? trimmed;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    const start = body.search(/[[{]/);
    if (start === -1) return body;
    try {
      return JSON.parse(body.slice(start)) as unknown;
    } catch {
      return body;
    }
  }
}
