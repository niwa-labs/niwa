/**
 * The control side for the Claude Agent SDK.
 *
 * The SDK runs the owner's Claude Code (the `claude` on the PATH, unless the instance names
 * another program), so a session it starts is an ordinary Claude Code session: the same files,
 * the same ids. A new session is named at launch (`sessionId` + `initializationResult`) before the
 * first prompt goes out, so empty starts and `named` callbacks work cleanly; the model is updated
 * from `system/init`. Every query has an AbortController, its spawned process leads its own
 * process group, and `close`/`stop`/`dispose` tear down the group cleanly.
 */

import { randomUUID } from "node:crypto";
import type { UUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

import { BUILTIN_TOOL_NAMES, query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import type {
  CanUseTool,
  McpServerConfig,
  ModelInfo,
  Options as SdkOptions,
  PermissionResult,
  SDKControlInitializeResponse,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
  SettingSource,
  SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import type { Answer, Question } from "@niwa-labs/core";
import { timestamp } from "@niwa-labs/core";
import {
  ContextModeSchema,
  DEFAULT_CONTEXT_MODE,
  InputNotSent,
  LifeEventHub,
  deliveredFailure,
  modeOf,
  requireLaunch,
  AskAnswerValidationError,
  Unavailable,
  Unsupported,
  DEFAULT_TURN_TIMEOUT_MS,
  modelName,
  HarnessIdSchema,
  sessionId as makeSessionId,
} from "@niwa-labs/harness";
import type {
  ContextMode,
  LaunchCapabilities,
  SessionMode,
  AskAnswer,
  AskOptions,
  DeliveryReceipt,
  McpServerState,
  HarnessModel,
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
  HarnessId,
  SessionId,
  ReverseHandler,
  TurnFailure,
  TurnUsage,
} from "@niwa-labs/harness";
import {
  DEFAULT_STOP_GRACE_MS,
  LIVE_PROCESS_REFUSAL,
  requireBox,
  signalProcessGroup,
  spawnAgentNow,
  stopProcessGroup,
} from "@niwa-labs/sandbox";
import type { AgentProcess } from "@niwa-labs/sandbox";

import { resolveClaudeImages } from "../attachments.ts";
import type { ResolvedClaudeImage } from "../attachments.ts";
import { claudeAssistantFailure, claudeRateLimitFailure, claudeResultFailure } from "../failure.ts";
import type { ClaudeRateLimitSnapshot } from "../failure.ts";
import { claudeResultUsage } from "../usage.ts";

import { sandboxOptionOf } from "../confinement.ts";
import { localClaude } from "../code/control.ts";
import { claudeHomeEnv, claudePrivateEnv, claudeTempEnv } from "../code/needs.ts";
import type { ClaudeBoxedApiKey } from "../code/needs.ts";
import { ClaudeCodeReading } from "../code/reading.ts";
import { StartupDiagnostics } from "../startup-diagnostics.ts";
import { toolGuardHooks } from "../tool-guard.ts";
import { claudeBlockOf, claudeEnv } from "../code/options.ts";
import type { ClaudeOptions } from "../code/options.ts";

import { signsOf } from "./messages.ts";
import { answerText, permissionQuestion, permissionResult, questionsOf, rawRequest } from "./reverse.ts";
import { MessageStream } from "./stream.ts";

/**
 * What a session's process is given beyond the options of the query: its environment, its tools,
 * its box, its servers, its directory, its tool switches and its effort. A question over the
 * session and a process launched again are given the same.
 */
type ProcessPlan = Pick<StartOptions, "systemAppend" | "env" | "tools" | "box" | "reverse" | "servers" | "cwd" | "visible" | "posture"> & {
  readonly mode: SessionMode;
  readonly context: ContextMode;
  readonly claude: ClaudeOptions;
  readonly model: string | undefined;
  readonly effort: string | undefined;
  /** Constant/stable prompt sections passed to an empty start, kept until the first turn creates the transcript. */
  readonly startSystem?: string;
};

type ProcessSdkOptions = Omit<SdkOptions, "spawnClaudeCodeProcess"> & {
  spawnClaudeCodeProcess: (options: SpawnOptions) => ReturnType<typeof spawnAgentNow>;
};

/** The SDK's tool that asks a person questions. */
const ASK_USER_QUESTION = "AskUserQuestion";

function resultError(result: SDKResultMessage): string | undefined {
  if (result.subtype !== "success") return result.errors.join("\n");
  return result.is_error ? result.result : undefined;
}

function resultAccessFailure(result: SDKResultMessage): string | undefined {
  const diagnostics = new StartupDiagnostics();
  diagnostics.error(resultError(result));
  return diagnostics.accessFailure();
}

/** A tool the session asks to use. */
export interface PermissionRequest {
  readonly tool: string;
  readonly input: unknown;
  readonly toolUseId: string | undefined;
}

/** What the owner decided about a tool. */
export type PermissionDecision =
  | { readonly behavior: "allow"; readonly updatedInput?: Record<string, unknown> }
  | { readonly behavior: "deny"; readonly message?: string };

/**
 * What happens when a tool asks for permission.
 *
 * `"allow"` (the default) lets the tool run. `"deny"` refuses every one of them. A function is
 * asked for each request and decides; a function that throws denies.
 */
export type PermissionPolicy =
  | "allow"
  | "deny"
  | ((request: PermissionRequest) => Promise<PermissionDecision> | PermissionDecision);

/**
 * What the control side uses of the SDK's `query`: a stream of messages in, a stream of messages
 * out, and the two calls that stop it. The real `query` is one; a test supplies another.
 */
export type SdkQuery = (params: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: SdkOptions;
}) => AsyncIterable<SDKMessage> & {
  interrupt(): Promise<unknown>;
  close(): void;
  initializationResult?(): Promise<SDKControlInitializeResponse>;
  supportedModels?(): Promise<ModelInfo[]>;
};

/** The effort levels of the SDK's `effort` option. */
const EffortLevel = z.enum(["low", "medium", "high", "xhigh", "max"]);

/**
 * What a Claude Agent SDK session takes at launch: a model, the SDK's effort level, and its
 * permission mode: `ask` is `default`, `auto` is `auto` (a classifier decides each call), `full`
 * is `bypassPermissions`.
 */
export const CLAUDE_SDK_LAUNCH: LaunchCapabilities = {
  model: true,
  effort: [...EffortLevel.options],
  modes: ["ask", "auto", "full"],
};

/** The SDK's permission mode for each working mode. */
const PERMISSION_MODES = { ask: "default", auto: "auto", full: "bypassPermissions" } as const;

/** Filesystem settings sources Claude Code loads for each context isolation mode. */
const SETTING_SOURCES: Record<ContextMode, readonly SettingSource[]> = {
  isolated: [],
  project: ["project"],
  owner: ["user", "project", "local"],
};

/** What the control side needs. */
export interface ClaudeSdkControlOptions {
  /** Existing host secret for direct Anthropic API access in a box. */
  readonly boxedApiKey?: ClaudeBoxedApiKey;
  /** The harness instance id: half of a session's identity. */
  readonly harness: string;
  /** The model, when the caller does not choose one per start. */
  readonly model?: string;
  /** The effort level, when the caller does not choose one per start. */
  readonly effort?: string;
  /** The working mode, when the caller does not choose one per start. Default: `auto`. */
  readonly mode?: SessionMode;
  /** How much ambient user and workspace configuration a session reads when the caller does not choose per start. Default: `isolated`. */
  readonly context?: ContextMode;
  /** What happens when a tool asks for permission, in the modes that can ask. */
  readonly permissions?: PermissionPolicy;
  /** How long a turn waits for its result, in milliseconds. */
  readonly turnTimeoutMs?: number;
  /** How long a start waits for the SDK to initialize/name the session, in milliseconds. */
  readonly startTimeoutMs?: number;
  /** How long a graceful stop waits before hard-killing the process group, in milliseconds. */
  readonly stopGraceMs?: number;
  /**
   * The Claude Code program the SDK runs, as a path. It defaults to the `claude` on the PATH: the
   * owner's own Claude Code, never the copy the SDK carries. A start with neither this nor a
   * `claude` on the PATH fails and says so.
   */
  readonly executable?: string;
  /** The options of the Claude kind, when the caller does not give them per start. */
  readonly claude?: ClaudeOptions;
  /**
   * The directory of the Claude Code installation the instance reads. Its processes are bound to
   * it, so the sessions they write are the ones the reading side finds.
   */
  readonly home?: string;
  /** The SDK's `query`. Default: the real one, over the executable; a test gives a fake that runs no process. */
  readonly query?: SdkQuery;
}

const DEFAULT_START_TIMEOUT_MS = 120_000;

/** What waits behind the turn that runs: a message, or a question that is a turn of the session. */
interface Pending {
  /** The turn the entry will be, as it was announced when it was queued. */
  readonly turn: number;
  /** Starts the entry: a message is written into the query, a question opens its own. */
  readonly begin: () => void;
  /** The entry will never begin: the session is gone, or the one who waited gave up. */
  readonly drop: (reason: string) => void;
}

/** A question that runs in a query of its own, as a turn of the session it is about. */
interface Questioning<T> {
  readonly session: LiveSession;
  readonly done: Promise<T>;
}

/** One live session: its query, its turn accounting, and the people waiting on it. */
class LiveSession {
  /** The turn that runs, or ran last. */
  turn = 0;
  /** The last turn number given out, to a message or a question that may still wait. */
  assigned = 0;
  /** Whether a message of this query is a turn that runs. */
  running = false;
  /** The query of the question that is the turn that runs, when one is. */
  questioned: LiveSession | undefined;
  /**
   * What waits behind the turn that runs, in order. A message is written into the query only when
   * the turn before it has its result, so every message is a turn of its own: the SDK merges
   * messages that are written together into one turn.
   */
  readonly pending: Pending[] = [];
  ended = false;
  /** Whether startup/initialization of this query has completed. */
  initialized = false;
  /** The reason passed to `end()`, if the session has ended. */
  endReason: string | undefined;
  /** The id the SDK gave the session; empty until named or `system/init`. */
  nativeId: string;
  /** The model the program named for the session in its `system/init` message; unset until then. */
  model: ModelName | undefined;
  /** Structured rate limit / failure captured during the current turn before `result`. */
  rejectedRateLimit: ClaudeRateLimitSnapshot | undefined;
  turnFailure: TurnFailure | undefined;
  /** Outcome details from the last finished turn of this query (used when a question runs in its own query). */
  lastDiagnostic: string | undefined;
  lastFailure: TurnFailure | undefined;
  lastUsage: TurnUsage | undefined;
  /** Running `total_cost_usd` seen from the SDK on this query so per-turn deltas do not double-count. */
  lastTotalCostUsd: number | undefined;
  /** Where the session's reverse requests go; the one who resumes it names it afresh. */
  reverse: ReverseHandler | undefined;
  /** The reverse requests waiting for an answer: aborted when the SDK stops waiting for them. */
  readonly #asking = new Set<AbortController>();
  readonly #life = new LifeEventHub();
  readonly resultWaiters: Array<(result: SDKResultMessage | undefined) => void> = [];
  readonly nameWaiters: Array<{ resolve: (id: string) => void; reject: (error: Error) => void }> =
    [];
  readonly endWaiters: Array<(reason: string) => void> = [];
  /** Resolves when the query consumer loop exits. */
  done: Promise<void> = Promise.resolve();
  /** The spawned child process (if any), leader of its own process group. */
  child: AgentProcess | undefined;
  /** Resolves when the spawned child process (if any) closes. */
  childClosed: Promise<void> | undefined;
  /** True once the spawned child process has fired `close`. */
  childExited = false;

  constructor(
    readonly query: ReturnType<SdkQuery>,
    readonly input: MessageStream,
    readonly abort: AbortController,
    nativeId: string,
    reverse: ReverseHandler | undefined,
  ) {
    this.nativeId = nativeId;
    this.reverse = reverse;
  }

  /**
   * A reverse request begins to wait. Its signal is aborted when the SDK cancels the call, when the
   * turn ends, or when the query is gone: whenever nobody waits for the answer any more.
   */
  startAsking(cancelled: AbortSignal): { readonly signal: AbortSignal; readonly done: () => void } {
    const controller = new AbortController();
    const cancel = (): void => controller.abort();
    if (cancelled.aborted) cancel();
    cancelled.addEventListener("abort", cancel, { once: true });
    this.#asking.add(controller);
    return {
      signal: controller.signal,
      done: () => {
        cancelled.removeEventListener("abort", cancel);
        this.#asking.delete(controller);
      },
    };
  }

  #stopAsking(): void {
    for (const controller of this.#asking) controller.abort();
  }

  /** Names the session (idempotent once named). */
  named(nativeId: string): void {
    if (this.nativeId !== "") return;
    this.nativeId = nativeId;
    for (const waiter of this.nameWaiters.splice(0)) waiter.resolve(nativeId);
  }

  /** Stream of signs of life; the first watcher also gets buffered pre-watch events. */
  life(): AsyncIterable<LifeEvent> {
    return this.#life.stream();
  }

  emit(event: LifeEvent): void {
    this.#life.emit(event);
  }

  /** Whether a turn runs: a message of this query, or a question over the session. */
  get busy(): boolean {
    return this.running || this.questioned !== undefined;
  }

  /** Resolves with the next result, or `undefined` on timeout or when the query is gone. */
  awaitResult(timeoutMs: number): Promise<SDKResultMessage | undefined> {
    if (this.ended) return Promise.resolve(undefined);
    return new Promise<SDKResultMessage | undefined>((resolve) => {
      const waiter = (result: SDKResultMessage | undefined): void => {
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        const at = this.resultWaiters.indexOf(waiter);
        if (at !== -1) this.resultWaiters.splice(at, 1);
        resolve(undefined);
      }, timeoutMs);
      this.resultWaiters.push(waiter);
    });
  }

  /** A turn begins: the session is told which. */
  #begin(turn: number): void {
    this.turn = turn;
    this.rejectedRateLimit = undefined;
    this.turnFailure = undefined;
    this.lastDiagnostic = undefined;
    this.lastFailure = undefined;
    this.lastUsage = undefined;
    this.emit({ kind: "turn-started", turn, at: Date.now() });
  }

  /** A message: written now when nothing runs, else queued behind what runs and what already waits. */
  submit(text: string, images: readonly ResolvedClaudeImage[] = [], uuid?: UUID): DeliveryReceipt {
    this.assigned += 1;
    const turn = this.assigned;
    const at = Date.now();
    const write = (): void => {
      this.running = true;
      this.input.push(userMessage(text, images, uuid));
      this.#begin(turn);
    };
    if (this.busy) {
      this.pending.push({ turn, begin: write, drop: () => {} });
      return { status: "queued", turn, at };
    }
    write();
    return { status: "started", turn, at };
  }

  /**
   * A question over this session, as a turn of it: it begins when what runs and what waits before
   * it are over, and nothing else is written meanwhile. `open` starts the question's own query at
   * that moment, so the turn and the query begin together.
   */
  question<T>(open: () => Questioning<T>, waitMs: number, fail: (reason: string) => Error): Promise<T> {
    this.assigned += 1;
    const turn = this.assigned;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const begin = (): void => {
        clearTimeout(timer);
        let asked: Questioning<T>;
        try {
          asked = open();
        } catch (error) {
          reject(error);
          this.#drain();
          return;
        }
        this.questioned = asked.session;
        this.#begin(turn);
        asked.done
          .then(
            (value) => {
              resolve(value);
              return "completed" as const;
            },
            (error: unknown) => {
              reject(error);
              return "failed" as const;
            },
          )
          .then((outcome) => {
            this.questioned = undefined;
            const diagnostic = outcome === "failed" ? asked.session.lastDiagnostic : undefined;
            const failure = outcome === "failed" ? asked.session.lastFailure : undefined;
            const usage = asked.session.lastUsage;
            this.emit({
              kind: "turn-ended", turn, at: Date.now(), outcome,
              ...(diagnostic === undefined ? {} : { diagnostic }),
              ...(failure === undefined ? {} : { failure }),
              ...(usage === undefined ? {} : { usage }),
            });
            this.#drain();
          });
      };
      if (!this.busy) {
        begin();
        return;
      }
      const entry: Pending = { turn, begin, drop: (reason) => reject(fail(reason)) };
      this.pending.push(entry);
      timer = setTimeout(() => {
        const at = this.pending.indexOf(entry);
        if (at === -1) return;
        this.pending.splice(at, 1);
        reject(fail("the turn before the question did not end in time"));
      }, waitMs);
    });
  }

  /** The result ended the running turn; what waited is the next turn. */
  endTurn(result: SDKResultMessage): void {
    const ran = this.running;
    this.running = false;
    this.#stopAsking();
    const capturedFailure = this.turnFailure;
    this.rejectedRateLimit = undefined;
    this.turnFailure = undefined;
    if (ran) {
      const outcome = result.subtype === "success" && !result.is_error ? "completed" : "failed";
      const diagnostic = resultAccessFailure(result);
      // The SDK's own result message settled the turn: it ran, and a failure it names — the
      // result's own or one its assistant and rate-limit messages reported during the turn — is
      // final. A timeout or a lost session never reaches this message.
      const failure =
        outcome === "failed"
          ? deliveredFailure(capturedFailure ?? claudeResultFailure(result, diagnostic))
          : undefined;
      const extracted = claudeResultUsage(result, this.model, this.lastTotalCostUsd, outcome !== "completed");
      if (extracted !== undefined) this.lastTotalCostUsd = extracted.totalCostUsd;
      const usage = extracted?.usage;
      this.lastDiagnostic = diagnostic;
      this.lastFailure = failure;
      this.lastUsage = usage;
      this.emit({
        kind: "turn-ended", turn: this.turn, at: Date.now(), outcome,
        ...(result.subtype === "success" && !result.is_error && diagnostic === undefined ? { answer: result.result } : {}),
        ...(diagnostic === undefined ? {} : { diagnostic }),
        ...(failure === undefined ? {} : { failure }),
        ...(usage === undefined ? {} : { usage }),
      });
    }
    for (const waiter of this.resultWaiters.splice(0)) waiter(result);
    this.#drain();
  }

  /** Drop every queued entry waiting behind the active turn. */
  dropPending(reason: string): void {
    for (const entry of this.pending.splice(0)) {
      entry.drop(reason);
      this.emit({ kind: "turn-discarded", turn: entry.turn });
    }
  }

  /** The next entry that waits begins, when nothing runs. */
  #drain(): void {
    while (!this.ended && !this.busy) {
      const next = this.pending.shift();
      if (next === undefined) return;
      next.begin();
    }
  }

  /** The query is gone: everyone waiting is released and the watchers are told to finish. */
  end(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.endReason = reason;
    const wasRunning = this.running;
    this.running = false;
    if (wasRunning) {
      this.emit({ kind: "turn-ended", turn: this.turn, at: Date.now(), outcome: "unknown" });
    }
    this.dropPending(reason);
    this.#stopAsking();
    for (const waiter of this.resultWaiters.splice(0)) waiter(undefined);
    for (const waiter of this.nameWaiters.splice(0)) waiter.reject(new Error(reason));
    for (const waiter of this.endWaiters.splice(0)) waiter(reason);
    this.#life.close();
  }

  /** Aborts the query, closes its input and releases everyone waiting. */
  stop(reason: string): void {
    this.abort.abort();
    this.input.close();
    this.query.close();
    this.end(reason);
  }

  /** Briefly wait for a spawned child process's stdio/close event so startup stderr finishes draining. */
  async waitForChildDrain(ms = 100): Promise<void> {
    if (this.childClosed === undefined || this.childExited) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.childClosed,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Stops the query and waits for the underlying process group (if any) and consumer loop to exit. */
  async closeAndWait(reason: string, graceMs = DEFAULT_STOP_GRACE_MS): Promise<void> {
    this.stop(reason);
    if (this.child !== undefined) {
      await stopProcessGroup(this.child, {
        graceMs,
        killGraceMs: Math.min(graceMs, 1_000),
        closeStdin: true,
        closed: this.childExited,
      });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.done,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.min(graceMs, 1_000));
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** The control side of the Claude Agent SDK. */
export class ClaudeSdkControl implements SessionControl {
  readonly contextChannels = { turnContext: true, emptyStart: true, systemAppend: { start: true, coldResume: true } };

  readonly #harness: HarnessId;
  readonly #model: string | undefined;
  readonly #effort: string | undefined;
  readonly #mode: SessionMode | undefined;
  readonly #context: ContextMode;
  readonly #permissions: PermissionPolicy;
  readonly #turnTimeoutMs: number;
  readonly #startTimeoutMs: number;
  readonly #stopGraceMs: number;
  readonly #query: SdkQuery;
  readonly #claude: ClaudeOptions;
  readonly #home: string | undefined;
  readonly #privateEnv: ReturnType<typeof claudePrivateEnv>;
  readonly #reading: ClaudeCodeReading;
  /** The sessions reachable by id. */
  readonly #sessions = new Map<string, LiveSession>();
  /** Every query this side started and has not seen end, so none can be forgotten. */
  readonly #owned = new Set<LiveSession>();
  /**
   * The last resume or question per session id: they run one after the other, so a process that is
   * launched again never runs beside a question over the same session. Two queries writing one
   * session at once would be two writers.
   */
  readonly #operations = new Map<string, Promise<unknown>>();
  /** What each session's process was given, so a question over the session runs under the same limits. */
  readonly #plans = new Map<string, ProcessPlan>();
  /** Native session IDs started empty that have not yet persisted a transcript turn on disk. */
  readonly #unpersisted = new Set<string>();
  /** Cached models returned by a live query's `initializationResult()` or `supportedModels()`, when available. */
  #cachedModels: readonly HarnessModel[] | undefined;
  #disposed = false;

  constructor(options: ClaudeSdkControlOptions) {
    this.#harness = HarnessIdSchema.parse(options.harness);
    this.#model = options.model;
    this.#effort = options.effort;
    this.#mode = options.mode;
    this.#context = options.context === undefined ? DEFAULT_CONTEXT_MODE : ContextModeSchema.parse(options.context);
    this.#claude = options.claude ?? {};
    this.#home = options.home;
    this.#privateEnv = claudePrivateEnv(options.boxedApiKey);
    this.#reading = new ClaudeCodeReading({ harness: this.#harness, home: options.home ?? join(homedir(), ".claude") });
    this.#permissions = options.permissions ?? "allow";
    this.#turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    this.#startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    this.#stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
    this.#query = options.query ?? ((params) => this.#localQuery(options.executable, params));
  }

  /** The SDK's own `query`, run over the owner's Claude Code: the executable given, else the `claude` on the PATH. */
  #localQuery(executable: string | undefined, params: Parameters<SdkQuery>[0]): ReturnType<SdkQuery> {
    let program: string;
    try {
      program = executable ?? localClaude();
    } catch (error) {
      throw this.#unavailable("start", error instanceof Error ? error.message : String(error));
    }
    return sdkQuery({ ...params, options: { ...params.options, pathToClaudeCodeExecutable: program } });
  }

  /**
   * Start a session; when `initializationResult` is available (real SDK), the session is named
   * with a fresh UUID and `options.named` is called before any first prompt goes out, so empty
   * starts are supported and no orphaned session is created if `named` fails.
   */
  async start(options: StartOptions): Promise<StartedSession> {
    const { system, turn } = splitPrompt(options.prompt);
    const images = await resolveClaudeImages(this.#harness, "start", options.prompt.attachments);
    const model = options.model ?? this.#model;
    const effort = options.effort ?? this.#effort;
    const mode = modeOf(options.mode, this.#mode, CLAUDE_SDK_LAUNCH);
    const context = options.context === undefined ? this.#context : ContextModeSchema.parse(options.context);
    requireLaunch(this.#harness, CLAUDE_SDK_LAUNCH, { model, effort, mode });
    await requireBox(options.box);
    const hasInitialPrompt = turn !== "" || images.length > 0;
    const plan: ProcessPlan = {
      systemAppend: options.systemAppend,
      env: options.env,
      tools: options.tools,
      box: options.box,
      reverse: options.reverse,
      servers: options.servers,
      cwd: options.cwd,
      visible: options.visible,
      posture: options.posture,
      model,
      effort,
      mode,
      context,
      claude: { ...this.#claude, ...claudeBlockOf(options.blocks) },
      ...(system !== "" && !hasInitialPrompt ? { startSystem: system } : {}),
    };
    const requestedSessionId = randomUUID();
    const startup = new StartupDiagnostics();
    const session = this.#open(
      { ...this.#sdkOptions(model, system, plan), sessionId: requestedSessionId },
      "",
      plan.reverse,
      startup,
    );
    let first: DeliveryReceipt | undefined;
    const nativeId = await this.#ownedBy(session, async () => {
      const hasPrompt = turn !== "" || images.length > 0;
      if (typeof session.query.initializationResult === "function") {
        const init = await this.#awaitInit(session, startup, "start");
        if (Array.isArray(init.models) && init.models.length > 0) {
          this.#cachedModels = mapSdkModels(init.models, this.#model);
        }
        session.initialized = true;
        session.named(requestedSessionId);
        await options.named?.(makeSessionId(this.#harness, requestedSessionId));
        if (this.#disposed) throw this.#unavailable("start", "the control side is disposed");
        if (hasPrompt) first = this.#submit(session, turn, images);
        return requestedSessionId;
      }
      if (!hasPrompt) {
        session.initialized = true;
        session.named(requestedSessionId);
        await options.named?.(makeSessionId(this.#harness, requestedSessionId));
        if (this.#disposed) throw this.#unavailable("start", "the control side is disposed");
        return requestedSessionId;
      }
      first = this.#submit(session, turn, images);
      const id = await this.#awaitName(session, startup);
      session.initialized = true;
      await options.named?.(makeSessionId(this.#harness, id));
      if (this.#disposed) throw this.#unavailable("start", "the control side is disposed");
      return id;
    });
    this.#sessions.set(nativeId, session);
    this.#plans.set(nativeId, { ...plan, model: session.model ?? plan.model });
    if (first === undefined) this.#unpersisted.add(nativeId);
    const id = makeSessionId(this.#harness, nativeId);
    return first === undefined ? { session: id, mode } : { session: id, first, mode };
  }

  /** Resume a session; the SDK reads the same files back. */
  async resume(id: SessionId, options?: ResumeOptions): Promise<void> {
    await this.#inTurn(id, () => this.#resumeOnce(id, options));
  }

  /** Runs `work` after the resume or question before it on the session id is over. */
  async #inTurn<T>(id: SessionId, work: () => Promise<T>): Promise<T> {
    const previous = this.#operations.get(id.native);
    const run = (previous ?? Promise.resolve()).catch(() => {}).then(work);
    this.#operations.set(id.native, run);
    try {
      return await run;
    } finally {
      if (this.#operations.get(id.native) === run) this.#operations.delete(id.native);
    }
  }

  /** Send into a session and say what became of the message. */
  async send(id: SessionId, message: string, options?: SendOptions): Promise<DeliveryReceipt> {
    // The message goes into the SDK's input stream in this process: a send fails only before it is pushed.
    const session = this.#sessions.get(id.native);
    if (session === undefined) {
      throw new InputNotSent(this.#harness, "send", `the session ${id.native} is not held by this control side`);
    }
    if (options?.into === "turn" && session.busy) {
      throw new Unsupported(this.#harness, "control", "send", "the SDK cannot deliver into a running turn");
    }
    const images = await resolveClaudeImages(this.#harness, "send", options?.attachments);
    return this.#submit(session, message, images);
  }

  /** Interrupt the running turn; clears queued turns and leaves the session usable. */
  async interrupt(id: SessionId): Promise<void> {
    const session = this.#require(id, "interrupt");
    if (!session.busy) throw this.#unavailable("interrupt", "no turn is running");
    // An explicit stop clears the queue: firing messages that waited behind a cancelled turn would be a surprise.
    session.dropPending("the turn was interrupted");
    // The turn that runs is a question's when one is: it is the query of its own that holds it.
    const running = session.questioned ?? session;
    try {
      await running.query.interrupt();
    } catch (error) {
      throw this.#unavailable("interrupt", `the SDK refused the interrupt: ${String(error)}`);
    }
    if (running.running && (await running.awaitResult(this.#turnTimeoutMs)) === undefined) {
      throw this.#unavailable("interrupt", "the turn did not end after the interrupt");
    }
  }

  /**
   * Ask a session and return a value that passed the schema.
   *
   * The question is a turn of the session, queued behind what runs and what already waits, like a
   * send: it runs in a query of its own over the same session, and nothing else is written to the
   * session until it is over, so two queries are never two writers. A question runs under the
   * limits the session was launched with, so it needs the session to be held (started, or resumed
   * after the host restarted): a process opened with none of them would be a session without its
   * tools, box and servers.
   */
  async ask<T>(id: SessionId, options: AskOptions<T>): Promise<AskAnswer<T>> {
    const { turn } = splitPrompt(options.prompt);
    const images = await resolveClaudeImages(this.#harness, "send", options.prompt.attachments);
    if (turn === "" && images.length === 0) {
      throw new Unsupported(this.#harness, "control", "ask", "a question needs a volatile section");
    }
    return await this.#inTurn(id, () => this.#askOnce(id, options, images));
  }

  async #askOnce<T>(id: SessionId, options: AskOptions<T>, images: readonly ResolvedClaudeImage[]): Promise<AskAnswer<T>> {
    const { system, turn } = splitPrompt(options.prompt);
    const stored = this.#plans.get(id.native);
    if (stored === undefined) {
      throw this.#unavailable("ask", `the session ${id.native} is not held by this control side: resume it, so it keeps the limits it was launched with`);
    }
    // What the question asks of its client goes where the session's does.
    const held = this.#sessions.get(id.native);
    const plan: ProcessPlan = { ...stored, claude: { ...stored.claude, ...claudeBlockOf(options.blocks) }, reverse: held?.reverse ?? stored.reverse };
    await requireBox(plan.box);
    // Its own query over the same session id, under the limits the session's own process was given.
    // An empty start creates no transcript until the first turn runs, so the first ask must create
    // the conversation with `sessionId` rather than `resume` (which fails with "No conversation found").
    const open = (): Questioning<AskAnswer<T>> => {
      const fresh = this.#unpersisted.has(id.native);
      const effectiveSystem = fresh ? [plan.startSystem, system].filter(Boolean).join("\n\n") : system;
      const session = this.#open(
        {
          ...this.#sdkOptions(held?.model ?? stored.model ?? this.#model, effectiveSystem, plan),
          ...(fresh ? { sessionId: id.native } : { resume: id.native }),
          outputFormat: { type: "json_schema", schema: jsonSchemaOf(options.schema) },
        },
        id.native,
        plan.reverse,
      );
      session.initialized = true;
      session.submit(turn, images);
      const done = (async (): Promise<AskAnswer<T>> => {
        try {
          const result = await this.#runTurn(session);
          const raw = result.structured_output ?? parseJson(result.result);
          const answer = options.schema.safeParse(raw);
          if (!answer.success) throw new AskAnswerValidationError(this.#harness, answer.error.issues);
          return { session: id, value: answer.data, at: timestamp(Date.now()) };
        } finally {
          await session.closeAndWait("the question is over", this.#stopGraceMs);
        }
      })();
      return { session, done };
    };
    if (held === undefined || held.ended) return await open().done;
    return await held.question(open, this.#turnTimeoutMs, (reason) => this.#unavailable("ask", reason));
  }

  /** The signs of life, as they happen. */
  life(id: SessionId): AsyncIterable<LifeEvent> {
    return this.#require(id, "life").life();
  }

  /** Models offered by a live SDK query, else cached or canonical selectable Claude models. */
  async listModels(): Promise<readonly HarnessModel[]> {
    if (this.#disposed) {
      throw this.#unavailable("listModels", "the control side is disposed");
    }
    for (const session of this.#sessions.values()) {
      if (session.ended || typeof session.query.supportedModels !== "function") continue;
      try {
        const raw = await session.query.supportedModels();
        const mapped = mapSdkModels(raw, this.#model);
        if (mapped.length > 0) {
          this.#cachedModels = mapped;
          return mapped;
        }
      } catch {
        // Fall back to cached or canonical models if the live query cannot answer right now.
      }
    }
    if (this.#cachedModels !== undefined && this.#cachedModels.length > 0) {
      return this.#cachedModels;
    }
    const configuredDefault = this.#model?.trim() || undefined;
    const seen = new Set<string>();
    const models: HarnessModel[] = [];
    for (const canonical of CLAUDE_CANONICAL_MODELS) {
      seen.add(canonical.id);
      models.push({
        ...canonical,
        ...(configuredDefault === canonical.id ? { default: true } : {}),
      });
    }
    for (const session of this.#sessions.values()) {
      if (session.model !== undefined && session.model !== "" && !seen.has(session.model)) {
        seen.add(session.model);
        models.push({
          id: session.model,
          provider: "anthropic",
          ...(configuredDefault === session.model ? { default: true } : {}),
        });
      }
    }
    if (configuredDefault !== undefined && !seen.has(configuredDefault)) {
      seen.add(configuredDefault);
      models.push({ id: configuredDefault, provider: "anthropic", default: true });
    }
    return models;
  }

  /** What the session is doing; `unknown` when this side cannot know. */
  async state(id: SessionId): Promise<SessionState> {
    const session = this.#sessions.get(id.native);
    if (session === undefined || session.ended) return "unknown";
    return session.busy ? "running" : "idle";
  }

  /** Stops the query of one session and waits for its process group to exit: the session is the harness's to resume later. */
  async close(id: SessionId): Promise<void> {
    const session = this.#sessions.get(id.native);
    if (session === undefined) return;
    this.#sessions.delete(id.native);
    await session.closeAndWait("the session was closed", this.#stopGraceMs);
  }

  /** Stops a session and the process group it owns. */
  async stop(id: SessionId): Promise<void> {
    await this.close(id);
  }

  /** Stops every query this side started, including a start still in progress. */
  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#cachedModels = undefined;
    this.#sessions.clear();
    await Promise.all([...this.#owned].map((session) => session.closeAndWait("the control side is disposed", this.#stopGraceMs)));
  }

  // -- the internals --------------------------------------------------------

  /** Starts a query that reads its messages from a stream; it is owned from here on. */
  #open(options: ProcessSdkOptions, nativeId: string, reverse: ReverseHandler | undefined, startup?: StartupDiagnostics): LiveSession {
    if (this.#disposed) throw this.#unavailable("start", "the control side is disposed");
    const input = new MessageStream();
    const abort = new AbortController();
    // `full` lets every tool run and asks nothing, but a session with a place for its reverse
    // requests still takes the questions of its agent (`AskUserQuestion`).
    const gated = options.permissionMode !== "bypassPermissions" || reverse !== undefined;
    const spawn = options.spawnClaudeCodeProcess;
    let spawnedChild: AgentProcess | undefined;
    let childClosed: Promise<void> | undefined;
    let childExited = false;
    const startupFailure = async (reason: string): Promise<string> => {
      // The SDK can settle on exit before a custom spawn's stderr pipe finishes draining.
      if (childClosed !== undefined && !childExited) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            childClosed,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 100);
              timer.unref?.();
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      startup?.finishStderr();
      return startup?.describe(reason) ?? reason;
    };
    let sessionRef: LiveSession | undefined;
    let query: ReturnType<SdkQuery>;
    const suppressShadowedWarning = options.permissionMode === "bypassPermissions" && gated;
    try {
      query = withoutShadowedWarning(suppressShadowedWarning, () =>
        this.#query({
          prompt: input,
          options: {
            ...options,
            abortController: abort,
            ...(gated ? { canUseTool: (tool, toolInput, context) => this.#canUseTool(session, tool, toolInput, context) } : {}),
            spawnClaudeCodeProcess: (spawnOptions) => {
              const child = spawn(spawnOptions);
              spawnedChild = child;
              if (startup !== undefined) {
                const stderr = child.stderr;
                stderr.setEncoding("utf8");
                stderr.on("data", startup.stderr);
                child.once("error", (error) => startup.error(error));
                child.once("exit", (code) => startup.exit(code));
              }
              childClosed = new Promise<void>((resolve) => {
                child.once("close", () => {
                  childExited = true;
                  if (sessionRef !== undefined) sessionRef.childExited = true;
                  // Reap any orphaned descendants still lingering in the child's process group.
                  signalProcessGroup(child, "SIGKILL");
                  resolve();
                });
              });
              if (sessionRef !== undefined) {
                sessionRef.child = child;
                sessionRef.childClosed = childClosed;
                sessionRef.childExited = childExited;
              }
              return child;
            },
          },
        }),
      );
    } catch (error) {
      if (startup === undefined || error instanceof Unavailable) throw error;
      abort.abort();
      startup.error(error);
      throw this.#unavailable("start", startup.describe("Claude SDK query creation failed"));
    }
    const session = new LiveSession(query, input, abort, nativeId, reverse);
    sessionRef = session;
    session.child = spawnedChild;
    session.childClosed = childClosed;
    session.childExited = childExited;
    this.#owned.add(session);
    session.done = (async () => {
      try {
        for await (const message of query) {
          if (startup !== undefined && session.nativeId === "" && message.type === "result") {
            startup.error(resultError(message));
            session.end(await startupFailure("Claude SDK returned a result before system/init"));
            return;
          }
          if ((message.type === "system" && message.subtype === "init") || (session.nativeId !== "" && message.type === "result")) {
            session.initialized = true;
            startup?.finishStderr();
          }
          this.#handle(session, message);
        }
        session.end(startup !== undefined && !session.initialized
          ? await startupFailure("Claude SDK query ended before system/init")
          : "the query ended");
      } catch (error) {
        if (startup !== undefined && !session.initialized) {
          startup.error(error);
          session.end(await startupFailure("Claude SDK query failed before system/init"));
        } else {
          session.end(`the query failed: ${String(error)}`);
        }
      } finally {
        this.#owned.delete(session);
      }
    })();
    return session;
  }

  /** The options of the SDK, built from what the caller asked for. */
  #sdkOptions(model: string | undefined, system: string, plan: ProcessPlan): ProcessSdkOptions {
    const append = [system, plan.systemAppend].filter(Boolean).join("\n\n");
    const claude = claudeEnv(plan.claude);
    const home = claudeHomeEnv(this.#home);
    const keepClaudeCode = plan.env !== undefined && Object.hasOwn(plan.env, "CLAUDECODE");
    const env = Object.keys(home).length === 0 && Object.keys(claude).length === 0 ? plan.env : { ...home, ...plan.env, ...claude };
    let sdkEnv: Record<string, string | undefined> | undefined;
    if (env !== undefined) {
      sdkEnv = { ...process.env, ...env };
      if (!keepClaudeCode) delete sdkEnv.CLAUDECODE;
    }
    const restricted = plan.tools !== undefined && plan.tools !== "all";
    const allowedTools = !restricted ? undefined : plan.tools === "niwa-only" ? [] : [...plan.tools.allow];
    const settingSources = [...SETTING_SOURCES[plan.context]];
    const strictMcp = plan.context !== "owner" || restricted;
    // User auto-memory lives under ~/.claude/projects/<cwd>/memory/, so keep it off unless the owner opted in.
    const settings = plan.context === "owner" ? undefined : { autoMemoryEnabled: false };
    const servers = mcpServersOf(plan.servers);
    const guardHooks = restricted
      ? toolGuardHooks(
          { tools: allowedTools, servers: (plan.servers ?? []).map((server) => server.name) },
          BUILTIN_TOOL_NAMES,
        )
      : [];
    const disabledTools = [
      ...new Set([
        ...(plan.visible?.disabledTools ?? []),
        ...(plan.reverse === undefined ? [ASK_USER_QUESTION] : []),
      ]),
    ];
    const options: ProcessSdkOptions = {
      ...(model === undefined ? {} : { model }),
      ...(plan.cwd === undefined ? {} : { cwd: plan.cwd }),
      ...(plan.effort === undefined || plan.effort === "" ? {} : { effort: EffortLevel.parse(plan.effort) }),
      ...(sdkEnv === undefined ? {} : { env: sdkEnv }),
      // The SDK's own allowlist of its built-in tools: none for a session of niwa's tools only.
      ...(allowedTools === undefined ? {} : { tools: allowedTools }),
      settingSources,
      ...(settings === undefined ? {} : { settings }),
      // The servers of the session. Isolated/project workers and tool-restricted sessions receive only
      // the servers niwa passes so ambient user MCP servers do not leak.
      // Owner-installed Claude Code may predate SDK-bundled `--await-initialize` mcpServers support,
      // so pin `argv` delivery explicitly rather than relying on the deprecated implicit default.
      ...(Object.keys(servers).length === 0 ? {} : { mcpServers: servers, mcpServersDelivery: "argv" as const }),
      ...(strictMcp ? { strictMcpConfig: true } : {}),
      // Second line of defense: PreToolUse hook blocks built-ins outside allow-list and ungranted MCP servers.
      ...(guardHooks.length === 0 ? {} : { hooks: { PreToolUse: [{ hooks: guardHooks, onFailure: "block" }] } }),
      // The process is born in the funnel, like every other.
      spawnClaudeCodeProcess: (spawnOptions) => this.#spawn(spawnOptions, plan),
      // Constant and stable sections are the system prompt, so the cacheable prefix stays stable.
      ...(append === ""
        ? {}
        : { systemPrompt: { type: "preset", preset: "claude_code", append } }),
      ...(disabledTools.length === 0 ? {} : { disallowedTools: disabledTools }),
    };
    // In a box the box is the confinement: the program's own sandbox is pinned off, nothing else of its settings.
    Object.assign(options, sandboxOptionOf(plan.posture));
    options.permissionMode = PERMISSION_MODES[plan.mode];
    if (plan.mode === "full") options.allowDangerouslySkipPermissions = true;
    return options;
  }

  /**
   * The SDK's spawn hook: the process of a query goes through the funnel. The SDK hands over its
   * whole environment, and the funnel takes what differs from the inherited one as the additions,
   * so a box is given only what is listed, not everything this process holds.
   */
  #spawn(spawnOptions: SpawnOptions, plan: ProcessPlan): ReturnType<typeof spawnAgentNow> {
    const keepClaudeCode = plan.env !== undefined && Object.hasOwn(plan.env, "CLAUDECODE");
    const additions: Record<string, string> = {};
    const explicit = { ...claudeHomeEnv(this.#home), ...plan.env, ...claudeEnv(plan.claude) };
    for (const [name, value] of Object.entries(spawnOptions.env)) {
      if (name === "CLAUDECODE" && !keepClaudeCode) continue;
      if (value !== undefined && (Object.hasOwn(explicit, name) || process.env[name] !== value)) additions[name] = value;
    }
    // Claude Code refuses to start inside another Claude Code session, so unset CLAUDECODE unless explicitly provided.
    const unset = Object.keys(process.env).filter((name) => !(name in spawnOptions.env));
    if (!keepClaudeCode && !unset.includes("CLAUDECODE")) unset.push("CLAUDECODE");
    const child = spawnAgentNow({
      harness: this.#harness,
      program: spawnOptions.command,
      args: spawnOptions.args,
      cwd: spawnOptions.cwd,
      // The child leads its own process group so stopProcessGroup reaches everything it started.
      detached: true,
      env: { ...additions, ...claudeTempEnv(plan.box !== undefined, plan.env) },
      privateEnv: this.#privateEnv,
      unset,
      box: plan.box,
    });
    // The SDK reads no stderr; an undrained pipe would stall the process.
    child.stderr.resume();
    spawnOptions.signal.addEventListener("abort", () => signalProcessGroup(child, "SIGTERM"), { once: true });
    return child;
  }

  /**
   * The permission handler of the SDK. A session with a place for its reverse requests sends them
   * there; any other is answered by the policy of this side.
   */
  async #canUseTool(
    session: LiveSession,
    tool: string,
    input: Record<string, unknown>,
    context: Parameters<CanUseTool>[2],
  ): Promise<PermissionResult> {
    const reverse = session.reverse;
    if (reverse === undefined) return await this.#byPolicy(tool, input, context.toolUseID);
    const asking = session.startAsking(context.signal);
    const raw = rawRequest(tool, input, context);
    const id = makeSessionId(this.#harness, session.nativeId);
    // Whatever happens to the handler, the SDK is answered: a turn never hangs on a question.
    const ask = async (question: Question): Promise<Answer> => {
      try {
        return await reverse(id, { question, raw, signal: asking.signal });
      } catch {
        return { cancelled: true };
      }
    };
    try {
      if (tool !== ASK_USER_QUESTION) {
        const question = permissionQuestion(tool, input, context);
        return permissionResult(question, await ask(question), input);
      }
      return await this.#answerQuestions(input, ask, asking.signal);
    } finally {
      asking.done();
    }
  }

  /**
   * The questions of an AskUserQuestion call go one by one, each its own niwa question; the answers
   * go back in the input of the call, keyed by the question's text. A question nobody answers ends
   * the call: the tool is told so.
   */
  async #answerQuestions(
    input: Record<string, unknown>,
    ask: (question: Question) => Promise<Answer>,
    signal: AbortSignal,
  ): Promise<PermissionResult> {
    const asked = questionsOf(input);
    if (asked === undefined) return { behavior: "deny", message: "the questions of the tool call are not well formed" };
    const answers: Record<string, string> = {};
    for (const { key, question } of asked) {
      const text = answerText(question, await ask(question));
      if (text === undefined || signal.aborted) return { behavior: "deny", message: "the questions were not answered" };
      answers[key] = text;
    }
    return { behavior: "allow", updatedInput: { ...input, answers } };
  }

  /** What the policy of this side decides; a policy that fails denies. */
  async #byPolicy(tool: string, input: Record<string, unknown>, toolUseId: string | undefined): Promise<PermissionResult> {
    const policy = this.#permissions;
    let decision: PermissionDecision;
    if (policy === "allow") {
      decision = { behavior: "allow" };
    } else if (policy === "deny") {
      decision = { behavior: "deny" };
    } else {
      try {
        decision = await policy({ tool, input, toolUseId });
      } catch (error) {
        decision = { behavior: "deny", message: `the permission check failed: ${String(error)}` };
      }
    }
    return decision.behavior === "allow"
      ? { behavior: "allow", updatedInput: decision.updatedInput ?? input }
      : { behavior: "deny", message: decision.message ?? "the tool is not allowed" };
  }

  /** One message of the SDK, as a sign of life. */
  #handle(session: LiveSession, message: SDKMessage): void {
    if (message.type === "result") {
      if (session.nativeId !== "" && message.subtype === "success" && !message.is_error) {
        this.#unpersisted.delete(session.nativeId);
      }
      session.endTurn(message);
      return;
    }
    if (message.type === "assistant" && session.nativeId !== "") {
      this.#unpersisted.delete(session.nativeId);
    }
    if (message.type === "rate_limit_event" && message.rate_limit_info.status === "rejected") {
      session.rejectedRateLimit = message.rate_limit_info;
      session.turnFailure = claudeRateLimitFailure(message.rate_limit_info);
    } else if (message.type === "assistant" && message.error !== undefined) {
      session.turnFailure = claudeAssistantFailure(message.error, session.rejectedRateLimit);
    }
    if (message.type === "system" && message.subtype === "init") {
      session.named(message.session_id);
      // The model the program says it runs: the alias a start asked for is resolved by now.
      if (message.model !== "") {
        session.model = modelName(message.model);
        const storedPlan = this.#plans.get(session.nativeId);
        if (storedPlan !== undefined) this.#plans.set(session.nativeId, { ...storedPlan, model: session.model });
        session.emit({ kind: "model", model: session.model });
      }
      const servers = message.mcp_servers ?? [];
      if (servers.length > 0) {
        const at = Date.now();
        for (const server of servers) {
          if (typeof server.name !== "string" || server.name.length === 0) continue;
          const status = claudeMcpState(server.status);
          const source = "source" in server && typeof server.source === "string" && server.source.length > 0 ? server.source : undefined;
          session.emit({
            kind: "mcp-status",
            at,
            server: server.name,
            status,
            ...(source === undefined ? {} : { source }),
          });
        }
        const readStatus = (session.query as { mcpServerStatus?: () => Promise<readonly {
          readonly name: string;
          readonly status: string;
          readonly error?: string;
          readonly scope?: string;
          readonly source?: string;
          readonly tools?: readonly unknown[];
        }[]> }).mcpServerStatus;
        if (typeof readStatus === "function") {
          void readStatus.call(session.query).then((details) => {
            if (session.ended || !Array.isArray(details)) return;
            const detailAt = Date.now();
            for (const entry of details) {
              if (typeof entry.name !== "string" || entry.name.length === 0) continue;
              const status = claudeMcpState(entry.status);
              const error = typeof entry.error === "string" && entry.error.trim() !== "" ? entry.error.trim() : undefined;
              const source = typeof entry.source === "string" && entry.source.length > 0
                ? entry.source
                : typeof entry.scope === "string" && entry.scope.length > 0
                  ? entry.scope
                  : undefined;
              const toolCount = Array.isArray(entry.tools) ? entry.tools.length : undefined;
              session.emit({
                kind: "mcp-status",
                at: detailAt,
                server: entry.name,
                status,
                ...(error === undefined ? {} : { error }),
                ...(toolCount === undefined ? {} : { toolCount }),
                ...(source === undefined ? {} : { source }),
              });
            }
          }).catch(() => {});
        }
      }
    }
    for (const sign of signsOf(message, Date.now())) session.emit(sign);
  }

  /** Writes a user message and says what became of it; "delivered" is never claimed. */
  #submit(session: LiveSession, text: string, images: readonly ResolvedClaudeImage[] = [], uuid?: UUID): DeliveryReceipt {
    if (session.ended || session.input.closed) {
      throw new InputNotSent(this.#harness, "send", "the session is not running");
    }
    return session.submit(text, images, uuid);
  }

  /** Waits for the running turn and returns its result; a failed turn throws. */
  async #runTurn(session: LiveSession, startup?: StartupDiagnostics): Promise<SDKResultMessage & { subtype: "success" }> {
    const result = await session.awaitResult(this.#turnTimeoutMs);
    if (result === undefined) {
      if (startup !== undefined && !session.initialized) {
        await session.waitForChildDrain();
        startup.finishStderr();
        throw this.#unavailable("turn", session.endReason ?? startup.describe("the turn did not end in time"));
      }
      throw this.#unavailable("turn", "the turn did not end in time");
    }
    if (result.subtype !== "success" || result.is_error) {
      const reason = resultError(result);
      throw this.#unavailable("turn", resultAccessFailure(result) ?? (reason || `the turn failed: ${result.subtype}`));
    }
    return result;
  }

  /**
   * Waits for `initializationResult()` with `#startTimeoutMs`, racing against an early crash or
   * exit of the session so startup failures report immediately via `StartupDiagnostics`.
   */
  async #awaitInit(
    session: LiveSession,
    startup: StartupDiagnostics,
    ability: "start" | "resume",
  ): Promise<SDKControlInitializeResponse> {
    const initFn = session.query.initializationResult;
    if (typeof initFn !== "function") {
      throw this.#unavailable(ability, "initializationResult is unavailable");
    }
    let timedOut = false;
    let endedEarlyReason: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error("Claude SDK timed out waiting for initializationResult"));
      }, this.#startTimeoutMs);
      timer.unref?.();
    });
    let releaseEndWaiter: (() => void) | undefined;
    const endedEarly = new Promise<never>((_resolve, reject) => {
      if (session.ended) {
        endedEarlyReason = session.endReason ?? "Claude SDK query ended before system/init";
        reject(new Error(endedEarlyReason));
        return;
      }
      const waiter = (reason: string) => {
        endedEarlyReason = reason;
        reject(new Error(reason));
      };
      session.endWaiters.push(waiter);
      releaseEndWaiter = () => {
        const at = session.endWaiters.indexOf(waiter);
        if (at !== -1) session.endWaiters.splice(at, 1);
      };
    });
    const initPromise = Promise.resolve().then(() => initFn.call(session.query));
    initPromise.catch(() => {});
    endedEarly.catch(() => {});
    try {
      const result = await Promise.race([initPromise, endedEarly, timeoutPromise]);
      startup.finishStderr();
      return result;
    } catch (error) {
      if (endedEarlyReason !== undefined) {
        throw this.#unavailable(ability, endedEarlyReason);
      }
      startup.error(error);
      await session.waitForChildDrain();
      startup.finishStderr();
      const base = timedOut
        ? "Claude SDK timed out waiting for system/init"
        : "Claude SDK query failed before system/init";
      throw this.#unavailable(ability, startup.describe(base));
    } finally {
      clearTimeout(timer);
      releaseEndWaiter?.();
    }
  }

  /**
   * Waits for the SDK to name the session (fallback path when `initializationResult` is absent).
   *
   * A first turn that ends before the session was named never will be: that is a refusal, not a
   * wait until the timeout.
   */
  #awaitName(session: LiveSession, startup: StartupDiagnostics): Promise<string> {
    if (session.nativeId !== "") return Promise.resolve(session.nativeId);
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(this.#unavailable("start", startup.describe("Claude SDK timed out waiting for system/init")));
      }, this.#startTimeoutMs);
      session.nameWaiters.push({
        resolve: (id) => {
          clearTimeout(timer);
          resolve(id);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(this.#unavailable("start", error.message));
        },
      });
    });
  }

  /** Resumes a session; a session already held continues in its own query. */
  async #resumeOnce(id: SessionId, options?: ResumeOptions): Promise<void> {
    const { system, turn } =
      options?.prompt === undefined ? { system: "", turn: "" } : splitPrompt(options.prompt);
    const images = await resolveClaudeImages(this.#harness, "resume", options?.prompt?.attachments);
    const visible = options?.visible;

    const held = this.#sessions.get(id.native);
    if (held !== undefined && !held.ended) {
      if (options?.tools !== undefined || options?.box !== undefined) {
        throw new Unsupported(this.#harness, "control", "resume", LIVE_PROCESS_REFUSAL);
      }
      const heldPlan = this.#plans.get(id.native);
      const heldDisabled = heldPlan?.visible?.disabledTools ?? [];
      const disabledChanged = visible !== undefined && !sameTools(visible.disabledTools, heldDisabled);
      const contextChanged =
        options?.context !== undefined && ContextModeSchema.parse(options.context) !== (heldPlan?.context ?? this.#context);
      if (system !== "" || options?.systemAppend || disabledChanged || contextChanged) {
        throw new Unsupported(
          this.#harness,
          "control",
          "resume",
          contextChanged
            ? "a running session cannot change its context isolation"
            : "a running session cannot take a new system prompt or tool set",
        );
      }
      // The one who resumes names where the session's reverse requests go from now on.
      if (options?.reverse !== undefined) {
        held.reverse = options.reverse;
        const plan = this.#plans.get(id.native);
        if (plan !== undefined) this.#plans.set(id.native, { ...plan, reverse: options.reverse });
      }
      if (turn !== "" || images.length > 0) this.#submit(held, turn, images);
      return;
    }

    // A process launched again keeps what the session was started with that the resume does not name:
    // its directory, the tools it switched off, its effort and its Claude options (the ones the resume
    // names, niwa records them, else the ones this side held).
    const before = this.#plans.get(id.native);
    const model = options?.model ?? before?.model ?? this.#model;
    const context = options?.context !== undefined ? ContextModeSchema.parse(options.context) : (before?.context ?? this.#context);
    const plan: ProcessPlan = {
      systemAppend: options !== undefined && Object.hasOwn(options, "systemAppend") ? options.systemAppend : before?.systemAppend,
      env: options?.env,
      tools: options?.tools,
      box: options?.box,
      reverse: options?.reverse,
      servers: options?.servers,
      cwd: options?.cwd ?? before?.cwd,
      visible: visible ?? before?.visible,
      posture: options?.posture,
      model,
      effort: options?.effort ?? before?.effort ?? this.#effort,
      mode: modeOf(options?.mode, this.#mode, CLAUDE_SDK_LAUNCH),
      context,
      claude: { ...(before?.claude ?? this.#claude), ...claudeBlockOf(options?.blocks) },
    };
    requireLaunch(this.#harness, CLAUDE_SDK_LAUNCH, { model, effort: plan.effort, mode: plan.mode });
    await requireBox(plan.box);
    const fresh = this.#unpersisted.has(id.native);
    const effectiveSystem = fresh ? [before?.startSystem, system].filter(Boolean).join("\n\n") : system;
    const startup = new StartupDiagnostics();
    const session = this.#open(
      {
        ...this.#sdkOptions(model, effectiveSystem, plan),
        ...(fresh ? { sessionId: id.native } : { resume: id.native }),
      },
      id.native,
      plan.reverse,
      startup,
    );
    const hasPrompt = turn !== "" || images.length > 0;
    await this.#ownedBy(session, async () => {
      if (typeof session.query.initializationResult === "function") {
        const init = await this.#awaitInit(session, startup, "resume");
        if (Array.isArray(init.models) && init.models.length > 0) {
          this.#cachedModels = mapSdkModels(init.models, this.#model);
        }
        session.initialized = true;
      }
      // The prompt is delivered like a send: the resume returns once the query has taken the
      // message, never once the turn has ended, so a reverse request of that turn raised while it
      // runs is answered by the caller the resume returned to.
      if (hasPrompt) this.#submit(session, turn, images);
      session.initialized = true;
      if (this.#disposed) throw this.#unavailable("resume", "the control side is disposed");
    });
    this.#plans.set(id.native, { ...plan, model: session.model ?? plan.model });
    this.#sessions.set(id.native, session);
  }

  /** Runs `work` on the query; if it fails, the query and its process group are stopped before the error goes up. */
  async #ownedBy<T>(session: LiveSession, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      await session.closeAndWait(String(error), this.#stopGraceMs);
      throw error;
    }
  }

  /** The session with that id, or a refusal. */
  #require(id: SessionId, ability: string): LiveSession {
    const session = this.#sessions.get(id.native);
    if (session === undefined) {
      throw this.#unavailable(ability, `the session ${id.native} is not held by this control side`);
    }
    return session;
  }

  #unavailable(ability: string, detail: string): Unavailable {
    return new Unavailable(this.#harness, "control", ability, detail);
  }
}

/** The servers of a session, in the SDK's shape: each by the name the session knows it by. */
function mcpServersOf(servers: readonly McpServerSpec[] | undefined): Record<string, McpServerConfig> {
  return Object.fromEntries(
    (servers ?? []).map((server) => [
      server.name,
      { type: "stdio" as const, command: server.command, args: [...server.args], env: { ...server.env } },
    ]),
  );
}

/** A user message, in the SDK's shape. */
function userMessage(text: string, images: readonly ResolvedClaudeImage[] = [], uuid?: UUID): SDKUserMessage {
  const content: SDKUserMessage["message"]["content"] =
    images.length === 0
      ? text
      : [
          ...(text === "" ? [] : [{ type: "text" as const, text }]),
          ...images.map((image) => ({
            type: "image" as const,
            source: { type: "base64" as const, media_type: image.mime, data: image.base64 },
          })),
        ];
  return {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
    ...(uuid === undefined ? {} : { uuid }),
  };
}

/** Canonical selectable Claude Code model aliases offered before any live SDK query has run. */
const CLAUDE_CANONICAL_MODELS: readonly HarnessModel[] = [
  { id: "opus", name: "Claude Opus", provider: "anthropic", reasoning: true },
  { id: "sonnet", name: "Claude Sonnet", provider: "anthropic", reasoning: true },
  { id: "haiku", name: "Claude Haiku", provider: "anthropic", reasoning: false },
];

/** Map Claude Agent SDK `ModelInfo[]` into deduplicated `HarnessModel[]`. */
function mapSdkModels(models: readonly ModelInfo[], defaultModel: string | undefined): HarnessModel[] {
  const seen = new Set<string>();
  const out: HarnessModel[] = [];
  for (const info of models) {
    const id = info.resolvedModel !== undefined && info.resolvedModel !== "" ? info.resolvedModel : info.value;
    if (id === "" || seen.has(id)) continue;
    seen.add(id);
    const reasoning =
      info.supportsEffort !== undefined || info.supportsAdaptiveThinking !== undefined
        ? Boolean(info.supportsEffort || info.supportsAdaptiveThinking)
        : undefined;
    const isDefault = info.value === "default" || (defaultModel !== undefined && (info.value === defaultModel || id === defaultModel));
    out.push({
      id,
      ...(info.displayName !== "" ? { name: info.displayName } : {}),
      provider: "anthropic",
      ...(reasoning === undefined ? {} : { reasoning }),
      ...(isDefault ? { default: true } : {}),
    });
  }
  return out;
}

/**
 * Constant and stable sections are the system prompt, constant first so the cacheable prefix
 * stays stable; volatile sections are the turn.
 */
function splitPrompt(prompt: Prompt): { system: string; turn: string } {
  const texts = (...tiers: string[]): string =>
    tiers
      .flatMap((tier) => prompt.sections.filter((section) => section.tier === tier))
      .map((section) => section.text)
      .filter((text) => text !== "")
      .join("\n\n");
  return { system: texts("constant", "stable"), turn: texts("volatile") };
}

/** The JSON Schema of a zod schema, as the SDK wants it. */
function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, { io: "output" });
  return rest;
}

/** Whether two lists name the same tools, in any order. */
function sameTools(a: readonly string[], b: readonly string[]): boolean {
  const one = new Set(a);
  const two = new Set(b);
  return one.size === two.size && [...one].every((tool) => two.has(tool));
}

/** Parse JSON, when the text is JSON. */
function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function claudeMcpState(status: string): McpServerState {
  switch (status) {
    case "connected":
    case "failed":
    case "needs-auth":
    case "pending":
    case "disabled":
      return status;
    default:
      return "failed";
  }
}

const SHADOWED_WARNING_CODE = "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED";

function isShadowedWarning(warning: string | Error, second?: unknown, third?: unknown): boolean {
  if (typeof second === "object" && second !== null && "code" in second && (second as { code?: unknown }).code === SHADOWED_WARNING_CODE) {
    return true;
  }
  if (typeof third === "string" && third === SHADOWED_WARNING_CODE) return true;
  if (warning instanceof Error && "code" in warning && (warning as { code?: unknown }).code === SHADOWED_WARNING_CODE) {
    return true;
  }
  return false;
}

/**
 * Silence `@anthropic-ai/claude-agent-sdk`'s synchronous `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` warning
 * only while `fn()` runs in `bypassPermissions` mode with `canUseTool` wired for `AskUserQuestion`.
 * Every other warning passes straight through and `process.emitWarning` is always restored.
 */
function withoutShadowedWarning<T>(suppress: boolean, fn: () => T): T {
  if (!suppress) return fn();
  const original = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (isShadowedWarning(warning, rest[0], rest[1])) return;
    return (original as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    return fn();
  } finally {
    process.emitWarning = original;
  }
}
