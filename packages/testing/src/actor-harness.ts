/**
 * A programmable harness: sessions that run a TypeScript actor function instead of a process.
 *
 * The installation implements both sides of a harness (`SessionControl` and `SessionReading`), so a
 * real host can start, steer and observe its sessions while `history.list`, `history.read` and the
 * session reader see their transcripts, tool calls, nested subagents and usage.
 *
 * An actor turn is given the five parts of an environment it needs to play a scenario:
 *
 * 1. the turn's input and what the session was launched with (`role`, `prompt`, `visibleActions`,
 *    `loadedSkills`, `model`, `effort`, ...);
 * 2. virtual time and world synchronisation (`sleep` on the test clock, `waitUntil` on an event or
 *    a predicate);
 * 3. real host calls (`callTool` goes through the host with the session's own `NIWA_ID` token, so
 *    the host's grants, schemas and validators decide);
 * 4. controlled faults (`hang`, `crash`, `timeout`, `malformed` and the `signal` of `interrupt()`);
 * 5. per-session mutable `state`, `LifeEventHub` emissions and recorded transcripts.
 */

import { setTimeout as sleep } from "node:timers/promises";

import { z } from "zod";

import { TOKEN_ENV, actionName, principalOf } from "@niwa-labs/core";
import type { ActionName, Timestamp } from "@niwa-labs/core";
import { connect, token } from "@niwa-labs/client";
import type { NiwaApi } from "@niwa-labs/client";
import type { Host } from "@niwa-labs/host";
import {
  AskAnswerValidationError,
  EMPTY,
  LifeEventHub,
  LocatorSchema,
  NO_VISIBLE_ACTIONS,
  SessionEventSchema,
  SessionRecordSchema,
  TurnUsageSchema,
  harnessId,
  harnessKind,
  machineId,
  promptFromText,
  rawJson,
  sessionId,
  titleFromText,
  turnFailure,
  unavailableCoverage,
} from "@niwa-labs/harness";
import type {
  AskAnswer,
  AskOptions,
  CompactOptions,
  CompactResult,
  Coverage,
  DeliveryReceipt,
  Harness,
  HarnessBinding,
  LifeEvent,
  Locator,
  Prompt,
  PromptAttachment,
  ResumeOptions,
  SendOptions,
  SessionControl,
  SessionEvent,
  SessionEventKind,
  SessionFilter,
  SessionId,
  SessionInfo,
  SessionReading,
  SessionRecord,
  SessionState,
  StartOptions,
  StartedSession,
  ToolCategory,
  TurnFailure,
  TurnOutcome,
  TurnUsage,
  VisibleActions,
} from "@niwa-labs/harness";

import { testClock } from "./index.ts";
import type { TestClock } from "./index.ts";

/** How a turn ended inside the harness. */
export type ActorTurnHow = "completed" | "failed" | "interrupted" | "crashed" | "timed-out";

/** The result an actor returns for one turn. */
export interface ActorTurnResult {
  /** The assistant's answer: recorded in the transcript and carried on the turn's end. */
  readonly text?: string;
  /** Reasoning before the answer: recorded as a `thinking` transcript record. */
  readonly thinking?: string;
  /** The structured value of a schema-shaped `ask`, after the schema checks it. */
  readonly structured?: unknown;
  /** Token, cache, context-window and cost accounting for the turn. */
  readonly usage?: TurnUsage;
  /** How the turn ended. Default: `"completed"`. */
  readonly outcome?: TurnOutcome;
  /** Safe diagnostic recorded when the turn failed or its end is unknown. */
  readonly diagnostic?: string;
  /** Machine-readable failure detail when the turn failed. */
  readonly failure?: TurnFailure;
  /** Child sessions the turn spawned, recorded as `nested` transcript records. */
  readonly nested?: readonly (SessionId | string)[];
}

/** Options of a deterministic wait inside a turn. */
export interface ActorWaitOptions {
  /** Reject with `ActorWaitTimeoutError` after this much virtual time on the test clock. */
  readonly timeoutMs?: number;
  /**
   * Also re-check a predicate every `pollMs` of wall time, for state changed outside the harness.
   * The wait is otherwise driven by harness events and virtual time, with no wall-clock polling.
   */
  readonly pollMs?: number;
  /** Abort the wait: defaults to the turn's signal. */
  readonly signal?: AbortSignal;
}

/** A life event to wait for: its kind, and an optional extra test of the event. */
export interface ActorEventMatcher {
  readonly kind?: SessionEventKind;
  readonly event?: SessionEventKind;
  readonly match?: (event: SessionEvent) => boolean;
}

/** What `ctx.waitUntil` waits for: a predicate or an event (by kind, kind name or matcher). */
export type ActorWaitCondition = (() => boolean | Promise<boolean>) | SessionEventKind | ActorEventMatcher;

/** Options of one `ctx.callTool` call. */
export interface ActorCallToolOptions {
  /** Abort the host call: defaults to the turn's signal. */
  readonly signal?: AbortSignal;
}

/** A child session an actor starts with `ctx.spawnSubagent`. */
export interface ActorSubagentOptions<State extends object = Record<string, unknown>> {
  /** The role of the child actor. Default: `<parent role>:subagent`. */
  readonly role?: string;
  /** The child's first prompt. */
  readonly prompt: string | Prompt;
  /** The actor function of the child. Default: the parent session's actor. */
  readonly actor?: ActorFunction<State>;
  /** The child's native id. Default: `<parent native>.sub-<n>`. */
  readonly native?: string;
  /** The child's title. Default: from its first prompt. */
  readonly title?: string;
  /** Skills reported to the child. Default: the parent's skills. */
  readonly skills?: readonly string[];
  /** The child's initial state. Default: a fresh copy of the harness initial state. */
  readonly state?: State;
}

/** The value `ctx.spawnSubagent` answers with. */
export interface ActorSubagentResult {
  readonly session: SessionId;
  readonly result: ActorTurnResult;
}

/** The environment of one actor turn. */
export interface ActorTurnContext<State extends object = Record<string, unknown>> {
  /** The role the actor plays in this scenario. */
  readonly role: string;
  /** The session's identity: this installation and the native id it gave it. */
  readonly sessionId: SessionId;
  /** The native id of the session, as `SessionId.native`. */
  readonly nativeId: SessionId["native"];
  /** The 1-based ordinal of this turn in its session. */
  readonly turnIndex: number;
  /** The full prompt of the turn: its sections and attachments. */
  readonly prompt: Prompt;
  /** The prompt's sections as plain text, joined by newlines. */
  readonly promptText: string;
  /** The multimodal attachments of the turn. */
  readonly attachments: readonly PromptAttachment[];
  /** The niwa actions the session sees and the harness tools switched off. */
  readonly visibleActions: VisibleActions;
  /** Skills this actor reports as loaded. */
  readonly loadedSkills: readonly string[];
  /** The model the session runs, when one was chosen. */
  readonly model: string | undefined;
  /** The reasoning effort of the session, when one was chosen. */
  readonly effort: string | undefined;

  /** Sleep for `ms` of virtual time, driven by the harness `TestClock`. Rejects on abort. */
  sleep(ms: number): Promise<void>;
  /**
   * Wait until a predicate holds or a life event is emitted. Rejects with the signal's abort error
   * when the turn is interrupted, or with `ActorWaitTimeoutError` after `timeoutMs` of virtual time.
   */
  waitUntil(predicate: () => boolean | Promise<boolean>, options?: ActorWaitOptions): Promise<void>;
  waitUntil(condition: SessionEventKind | ActorEventMatcher, options?: ActorWaitOptions): Promise<SessionEvent>;

  /**
   * Call a host action as this session: a client connects with the session's `NIWA_ID` token, so
   * the host checks its grant, the action's schemas and its validator. The call and its result are
   * recorded in the transcript as a tool call and its result.
   */
  callTool<O = unknown>(
    action: string | { readonly name: string },
    input?: unknown,
    options?: ActorCallToolOptions,
  ): Promise<O>;

  /** Never settle on its own; rejects when the turn is interrupted or cancelled. */
  hang(): Promise<never>;
  /** Crash the session's process: the turn ends with an unknown outcome and the state turns unknown. */
  crash(error?: unknown): never;
  /** Time the turn out: the turn ends as failed with a timeout failure. */
  timeout(detail?: string): never;
  /** Inject a malformed record: an `unknown` transcript record and life event with the raw payload. */
  malformed(raw: unknown): SessionRecord;

  /** Mutable state of this session, kept across its turns. */
  readonly state: State;
  /** Emit a sign of life on the session's hub. Content events are also recorded in the transcript. */
  emit(event: ActorEventInput): void;
  /** Aborted by the host's `interrupt()` (and by cancelling the turn). */
  readonly signal: AbortSignal;
  /** Start a nested child session, record it as `nested`, and await its turn. */
  spawnSubagent(options: ActorSubagentOptions<State>): Promise<ActorSubagentResult>;
}

type WithOptionalAt<T> = T extends { readonly at?: unknown } ? Omit<T, "at"> & { readonly at?: number } : T;

/** A life event an actor may emit: `at` is filled from the test clock when omitted. */
export type ActorEventInput = WithOptionalAt<LifeEvent>;

/** A typed actor function: it plays one turn. */
export type ActorFunction<State extends object = Record<string, unknown>> = (
  ctx: ActorTurnContext<State>,
) => Promise<ActorTurnResult> | ActorTurnResult;

/** What an actor harness is configured with. */
export interface ActorHarnessOptions<State extends object = Record<string, unknown>> {
  /** The installation id. Default: `"actor-harness"`. */
  readonly id?: string;
  /** The harness kind. Default: `"actor-kind"`. */
  readonly kind?: string;
  /** The machine id. Default: `"local"`. */
  readonly machine?: string;
  /** The role reported to the actor. Default: the installation id. */
  readonly role?: string;
  /** The actor function that plays each turn. */
  readonly actor: ActorFunction<State>;
  /** The test clock driving `ctx.sleep` and timestamps. Default: a fresh `testClock()`. */
  readonly clock?: TestClock;
  /** The host home a `ctx.callTool` client connects to. Required to call host actions. */
  readonly home?: string;
  /**
   * The real host object, when the test has it in process: `ctx.callTool` then runs through the
   * host's own authorization (the session's standing grant, its schemas and validators) without a
   * socket. Without it a client connects to `home` with the session's `NIWA_ID` token.
   */
  readonly host?: Host;
  /** Skill names reported as `ctx.loadedSkills`. Default: none. */
  readonly skills?: readonly string[];
  /** Default model of the installation, when a start names none. */
  readonly model?: string;
  /** Default effort of the installation, when a start names none. */
  readonly effort?: string;
  /** Initial state of every session's `ctx.state`; a fresh copy is given to each session. */
  readonly initialState?: State;
  /** How a transcript tool-call's category is chosen. Default: `"mcp"`. */
  readonly toolCategory?: ToolCategory | ((action: string, input: unknown) => ToolCategory);
  /** The title of a session from its first prompt. Default: `titleFromText`. */
  readonly title?: (prompt: Prompt, text: string) => string | undefined;
  /** The client id a `ctx.callTool` connection shows. Default: `"actor:<native>"`. */
  readonly clientId?: (session: SessionId) => string;
}

/** A running actor harness: its installation, both sides, and the binding a host registers. */
export interface ActorHarness<State extends object = Record<string, unknown>> {
  readonly instance: Harness;
  readonly control: SessionControl;
  readonly reading: SessionReading;
  readonly binding: HarnessBinding;
  readonly clock: TestClock;
  readonly role: string;
  /** Stop every session and its life stream. */
  dispose(): Promise<void>;
}

/** The actor called `ctx.crash`. */
export class ActorCrashError extends Error {
  override name = "ActorCrashError";
}

/** The actor called `ctx.timeout`. */
export class ActorTimeoutError extends Error {
  override name = "ActorTimeoutError";
}

/** A `ctx.waitUntil` whose `timeoutMs` of virtual time passed. */
export class ActorWaitTimeoutError extends Error {
  override name = "ActorWaitTimeoutError";
}

/** The turn was interrupted through the control side. */
export class ActorInterruptedError extends Error {
  override name = "ActorInterruptedError";

  constructor() {
    super("the actor turn was interrupted");
  }
}

interface ActiveTurn {
  readonly turn: number;
  readonly controller: AbortController;
  readonly kind: "turn" | "ask";
}

interface QueuedTurn {
  readonly prompt: Prompt;
  readonly kind: "turn" | "ask";
  readonly resolve?: (outcome: ActorTurnOutcome) => void;
}

interface ActorTurnOutcome {
  readonly how: ActorTurnHow;
  readonly result?: ActorTurnResult;
  readonly error?: unknown;
}

/** The little of a client `ctx.callTool` needs. */
interface ActorToolCaller {
  call(name: ActionName, input: unknown, options?: { readonly signal?: AbortSignal }): Promise<unknown>;
  close?(): Promise<void> | void;
}

interface ActorWaiter {
  settled: boolean;
  check?: () => boolean | Promise<boolean>;
  onEvent?: (event: SessionEvent) => boolean;
  finish: (error?: unknown, event?: SessionEvent) => void;
}

interface StoredActorSession {
  readonly id: SessionId;
  readonly role: string;
  readonly hub: LifeEventHub;
  readonly records: SessionRecord[];
  readonly state: Record<string, unknown>;
  readonly queue: QueuedTurn[];
  title?: string;
  cwd?: string;
  startedAt: number;
  updatedAt: number;
  turnCount: number;
  callSeq: number;
  subagentSeq: number;
  model?: string;
  effort?: string;
  visible: VisibleActions;
  skills: readonly string[];
  env: Readonly<Record<string, string>>;
  actor: ActorFunction<Record<string, unknown>>;
  active?: ActiveTurn;
  crashed: boolean;
  crashReason?: string;
  closed: boolean;
  toolCaller?: ActorToolCaller;
  toolCallerPromise?: Promise<ActorToolCaller>;
  toolCallerSecret?: string;
  parent?: SessionId;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A transcript record before the harness gives it a locator and storage fields. */
export type ActorRecordDraft = DistributiveOmit<SessionRecord, "locator" | "incomplete" | "reanchored">;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("the actor turn was aborted");
  error.name = "AbortError";
  return error;
}

function promptText(prompt: Prompt): string {
  return prompt.sections.map((section) => section.text).join("\n");
}

function promptHasTurn(prompt: Prompt): boolean {
  return prompt.sections.some((section) => section.text.trim() !== "") || (prompt.attachments?.length ?? 0) > 0;
}

function promptOf(prompt: string | Prompt): Prompt {
  return typeof prompt === "string" ? promptFromText(prompt) : prompt;
}

function cloneState<State extends object>(value: State | undefined, fallback?: Record<string, unknown>): Record<string, unknown> {
  const source = value ?? fallback ?? {};
  try {
    const cloned = structuredClone(source);
    return typeof cloned === "object" && cloned !== null ? (cloned as Record<string, unknown>) : {};
  } catch {
    return { ...(source as Record<string, unknown>) };
  }
}

function matchesEvent(matcher: ActorEventMatcher, event: SessionEvent): boolean {
  const kind = matcher.kind ?? matcher.event;
  if (kind !== undefined && event.kind !== kind) return false;
  return matcher.match?.(event) ?? true;
}

/**
 * A programmable dual-side harness: control and reading over TypeScript actor functions.
 *
 * The harness keeps every session in memory: each turn records the user prompt, the assistant's
 * thinking and answer, every `ctx.callTool` call and its result, nested subagents and any content
 * event the actor emits. Its reading side lists those sessions and reads their records with
 * distinct, stable locators, so `history.list` and `history.read` observe a simulated session the
 * way they observe a real one.
 */
export function actorHarness<State extends object = Record<string, unknown>>(
  options: ActorHarnessOptions<State>,
): ActorHarness<State> {
  const clock = options.clock ?? testClock();
  const id = options.id ?? "actor-harness";
  const role = options.role ?? id;
  const skills = [...(options.skills ?? [])];
  const harness = harnessId(id);
  const kind = harnessKind(options.kind ?? "actor-kind");
  const machine = machineId(options.machine ?? "local");
  const home = options.home ?? "/work/actor-home";
  const instance: Harness = {
    id: harness,
    kind,
    machine,
    home,
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.effort === undefined ? {} : { effort: options.effort }),
    sides: {
      reading: { list: true, read: true, watch: false },
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: true,
        ask: true,
        structuredOutput: true,
        launch: { model: true, effort: ["low", "medium", "high"], modes: ["ask", "auto", "full"] },
        tools: { niwaOnly: true, allow: true },
        attachments: { image: true, file: true },
        compact: true,
      },
    },
  };

  const sessions = new Map<string, StoredActorSession>();
  const waiters = new Set<ActorWaiter>();
  let nextNative = 0;
  let sweepScheduled = false;

  const toolCategory = (action: string, input: unknown): ToolCategory => {
    const chosen = options.toolCategory;
    if (typeof chosen === "function") return chosen(action, input);
    return chosen ?? "mcp";
  };

  const notify = (): void => {
    if (sweepScheduled) return;
    sweepScheduled = true;
    queueMicrotask(() => {
      sweepScheduled = false;
      sweepWaiters();
    });
  };

  const evaluate = (waiter: ActorWaiter): void => {
    if (waiter.settled || waiter.check === undefined) return;
    let value: boolean | Promise<boolean>;
    try {
      value = waiter.check();
    } catch (error) {
      waiter.finish(error);
      return;
    }
    if (value === true) {
      waiter.finish();
      return;
    }
    if (typeof (value as Promise<boolean>).then === "function") {
      void Promise.resolve(value).then(
        (ok) => {
          if (ok && !waiter.settled) waiter.finish();
        },
        (error: unknown) => {
          if (!waiter.settled) waiter.finish(error);
        },
      );
    }
  };

  const sweepWaiters = (): void => {
    for (const waiter of [...waiters]) evaluate(waiter);
  };

  const pushEvent = (session: StoredActorSession, event: SessionEvent): void => {
    session.hub.emit(event);
    for (const waiter of [...waiters]) {
      if (waiter.onEvent === undefined) continue;
      let matched = false;
      try {
        matched = waiter.onEvent(event);
      } catch (error) {
        waiter.finish(error);
        continue;
      }
      if (matched) waiter.finish(undefined, event);
    }
    notify();
  };

  const append = (session: StoredActorSession, draft: ActorRecordDraft): SessionRecord => {
    const locator = LocatorSchema.parse(`actor:${session.id.native}:${String(session.records.length + 1)}`);
    const at = draft.at ?? clock.now();
    const parsed = SessionRecordSchema.parse({ ...draft, locator, incomplete: false, at });
    const record = parsed as SessionRecord;
    session.records.push(record);
    session.updatedAt = Math.max(session.updatedAt, at);
    notify();
    return record;
  };

  const requireSession = (id: SessionId): StoredActorSession => {
    const found = sessions.get(id.native);
    if (found === undefined) throw new Error(`the actor harness "${harness}" has no session "${id.native}"`);
    return found;
  };

  const createSession = (init: {
    readonly native: string;
    readonly role: string;
    readonly title?: string;
    readonly cwd?: string;
    readonly skills: readonly string[];
    readonly state: Record<string, unknown>;
    readonly actor: ActorFunction<Record<string, unknown>>;
    readonly model?: string;
    readonly effort?: string;
    readonly visible?: VisibleActions;
    readonly env?: Readonly<Record<string, string>>;
    readonly parent?: SessionId;
  }): StoredActorSession => {
    if (sessions.has(init.native)) {
      throw new Error(`the actor harness "${harness}" already has a session "${init.native}"`);
    }
    const now = clock.now();
    const session: StoredActorSession = {
      id: sessionId(harness, init.native),
      role: init.role,
      hub: new LifeEventHub({ bufferActivity: true }),
      records: [],
      state: init.state,
      queue: [],
      ...(init.title === undefined ? {} : { title: init.title }),
      ...(init.cwd === undefined ? {} : { cwd: init.cwd }),
      startedAt: now,
      updatedAt: now,
      turnCount: 0,
      callSeq: 0,
      subagentSeq: 0,
      ...(init.model === undefined ? {} : { model: init.model }),
      ...(init.effort === undefined ? {} : { effort: init.effort }),
      visible: init.visible ?? NO_VISIBLE_ACTIONS,
      skills: [...init.skills],
      env: { ...(init.env ?? {}) },
      actor: init.actor,
      crashed: false,
      closed: false,
      ...(init.parent === undefined ? {} : { parent: init.parent }),
    };
    sessions.set(init.native, session);
    return session;
  };

  const socketCaller = async (session: StoredActorSession): Promise<ActorToolCaller> => {
    const hostHome = options.home;
    if (hostHome === undefined || hostHome.trim() === "") {
      throw new Error(
        "actorHarness callTool needs a real host: create the harness with { host } or with the host's { home }",
      );
    }
    const secret = session.env[TOKEN_ENV];
    if (secret === undefined || secret.trim() === "") {
      throw new Error(
        "the session has no NIWA_ID token: start it through a host so the token carries its grant",
      );
    }
    const client: NiwaApi = await connect({
      home: hostHome,
      id: options.clientId?.(session.id) ?? `actor:${session.id.native}`,
      token: token(secret),
    });
    return {
      call: async (name, input, callOptions) =>
        await client.call<unknown, unknown>(name, input, {
          ...(callOptions?.signal === undefined ? {} : { signal: callOptions.signal }),
        }),
      close: async () => {
        await client.close();
      },
    };
  };

  const sessionMarkOf = async (session: StoredActorSession, signal: AbortSignal): Promise<string> => {
    const host = options.host;
    if (host === undefined) throw new Error("no host to resolve a session mark with");
    // A child session shares its parent's grant, and the host marks the session niwa started.
    const chain: string[] = [];
    let current: StoredActorSession | undefined = session;
    while (current !== undefined) {
      chain.push(`${harness} ${current.id.native}`);
      current = current.parent === undefined ? undefined : sessions.get(current.parent.native);
    }
    const deadline = Date.now() + 10_000;
    for (;;) {
      for (const ref of chain) {
        const rows = await host.records.read({ types: ["session.marked"], filter: { session: ref } });
        const last = rows.at(-1);
        const data = last?.data as { readonly mark?: unknown } | undefined;
        if (typeof data?.mark === "string" && data.mark !== "") return data.mark;
      }
      if (signal.aborted) throw abortError(signal);
      if (Date.now() > deadline) {
        throw new Error(
          `the host has not marked session "${chain[0] ?? session.id.native}": start it through the host's sessions module before calling tools`,
        );
      }
      // The mark is written as the start commits; wait a moment of real time for it.
      await sleep(5);
    }
  };

  const hostCaller = async (session: StoredActorSession, signal: AbortSignal): Promise<ActorToolCaller> => {
    const host = options.host;
    if (host === undefined) throw new Error("no host to call tools with");
    const mark = await sessionMarkOf(session, signal);
    const scope = host.scope(principalOf("session", mark), () => ["*"]);
    return {
      call: async (name, input, callOptions) =>
        await scope.call<unknown, unknown, unknown>(name, input, {
          ...(callOptions?.signal === undefined ? {} : { signal: callOptions.signal }),
        }),
    };
  };

  const toolCallerFor = async (session: StoredActorSession, signal: AbortSignal): Promise<ActorToolCaller> => {
    if (session.toolCallerPromise !== undefined) return await session.toolCallerPromise;
    const secret = session.env[TOKEN_ENV] ?? "";
    if (session.toolCallerSecret !== undefined && session.toolCallerSecret !== secret) {
      await session.toolCaller?.close?.();
      session.toolCaller = undefined;
      session.toolCallerSecret = undefined;
      session.toolCallerPromise = undefined;
    }
    const promise = (options.host !== undefined ? hostCaller(session, signal) : socketCaller(session))
      .then((caller) => {
        session.toolCaller = caller;
        session.toolCallerSecret = secret;
        return caller;
      })
      .catch((error: unknown) => {
        session.toolCallerPromise = undefined;
        throw error;
      });
    session.toolCallerPromise = promise;
    return await promise;
  };

  const callToolFor = async (
    session: StoredActorSession,
    signal: AbortSignal,
    action: string | { readonly name: string },
    input?: unknown,
    callOptions?: ActorCallToolOptions,
  ): Promise<unknown> => {
    const name = actionName(typeof action === "string" ? action : action.name);
    const callId = `call-${session.id.native}-${String(++session.callSeq)}`;
    const category = toolCategory(name, input);
    const inputValue = input === undefined ? undefined : rawJson(input);
    const at = clock.now();
    append(session, {
      kind: "tool-call",
      callId,
      name,
      category,
      ...(inputValue === undefined ? {} : { input: inputValue }),
      at,
    });
    pushEvent(session, {
      kind: "tool-call",
      at,
      callId,
      name,
      category,
      ...(inputValue === undefined ? {} : { input: inputValue }),
    });
    const callSignal = callOptions?.signal ?? signal;
    try {
      const caller = await toolCallerFor(session, signal);
      const result = await caller.call(name, input ?? {}, { signal: callSignal });
      const output = rawJson(result);
      const endedAt = clock.now();
      append(session, { kind: "tool-result", callId, name, category, ok: true, output, at: endedAt });
      pushEvent(session, { kind: "tool-result", at: endedAt, callId, name, category, ok: true, output });
      return result;
    } catch (error) {
      const output = rawJson({ error: messageOf(error) });
      const endedAt = clock.now();
      append(session, { kind: "tool-result", callId, name, category, ok: false, output, at: endedAt });
      pushEvent(session, { kind: "tool-result", at: endedAt, callId, name, category, ok: false, output });
      throw error;
    }
  };

  const waitUntilFor = (
    session: StoredActorSession,
    signal: AbortSignal,
    condition: ActorWaitCondition,
    waitOptions?: ActorWaitOptions,
  ): Promise<SessionEvent | void> => {
    const waitSignal = waitOptions?.signal ?? signal;
    const predicate = typeof condition === "function" ? condition : undefined;
    const matcher: ActorEventMatcher | undefined =
      typeof condition === "function"
        ? undefined
        : typeof condition === "string"
          ? { kind: condition }
          : condition;

    return new Promise<SessionEvent | void>((resolve, reject) => {
      if (waitSignal.aborted) {
        reject(abortError(waitSignal));
        return;
      }
      let cancelTimeout: (() => void) | undefined;
      let settled = false;
      let finish: (error?: unknown, event?: SessionEvent) => void;
      const waiter: ActorWaiter = {
        settled: false,
        ...(predicate === undefined ? {} : { check: predicate }),
        ...(matcher === undefined
          ? {}
          : {
              onEvent: (event: SessionEvent): boolean => {
                if (!matchesEvent(matcher, event)) return false;
                finish(undefined, event);
                return true;
              },
            }),
        finish: (error?: unknown, event?: SessionEvent) => finish(error, event),
      };
      const onAbort = (): void => finish(abortError(waitSignal));
      finish = (error?: unknown, event?: SessionEvent): void => {
        if (settled) return;
        settled = true;
        waiter.settled = true;
        waiters.delete(waiter);
        cancelTimeout?.();
        waitSignal.removeEventListener("abort", onAbort);
        if (error !== undefined) reject(error);
        else resolve(event);
      };
      waitSignal.addEventListener("abort", onAbort, { once: true });
      waiters.add(waiter);
      if (waitOptions?.timeoutMs !== undefined) {
        cancelTimeout = clock.schedule(clock.now() + waitOptions.timeoutMs, () => {
          finish(new ActorWaitTimeoutError(`the wait did not settle within ${String(waitOptions.timeoutMs)} ms of virtual time`));
        });
      }
      if (waitOptions?.pollMs !== undefined) {
        const pollMs = waitOptions.pollMs;
        void (async () => {
          while (!settled) {
            try {
              await sleep(pollMs);
            } catch {
              return;
            }
            if (settled) return;
            evaluate(waiter);
          }
        })();
      }
      if (predicate !== undefined) evaluate(waiter);
    });
  };

  const sleepFor = (session: StoredActorSession, signal: AbortSignal, ms: number): Promise<void> => {
    if (signal.aborted) return Promise.reject(abortError(signal));
    if (!Number.isFinite(ms) || ms < 0) {
      return Promise.reject(new TypeError(`ctx.sleep takes a non-negative finite number of milliseconds, got ${String(ms)}`));
    }
    if (ms === 0) {
      notify();
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      let cancel = (): void => {};
      const onAbort = (): void => {
        cancel();
        reject(abortError(signal));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      cancel = clock.schedule(clock.now() + ms, () => {
        signal.removeEventListener("abort", onAbort);
        session.updatedAt = Math.max(session.updatedAt, clock.now());
        resolve();
        notify();
      });
    });
  };

  const hangFor = (signal: AbortSignal): Promise<never> =>
    new Promise<never>((_resolve, reject) => {
      if (signal.aborted) {
        reject(abortError(signal));
        return;
      }
      signal.addEventListener("abort", () => reject(abortError(signal)), { once: true });
    });

  const recordDraftOfEvent = (session: StoredActorSession, event: SessionEvent): ActorRecordDraft | undefined => {
    const at = event.at ?? clock.now();
    switch (event.kind) {
      case "user":
        return {
          kind: "user",
          text: event.text,
          at,
          ...(event.inserted === undefined ? {} : { inserted: event.inserted }),
          ...(event.images === undefined ? {} : { images: event.images }),
        };
      case "assistant":
        return {
          kind: "assistant",
          text: event.text,
          at,
          ...(event.model === undefined ? {} : { model: event.model }),
          ...(event.roundId === undefined ? {} : { roundId: event.roundId }),
          ...(event.responseId === undefined ? {} : { responseId: event.responseId }),
          ...(event.roundOrdinal === undefined ? {} : { roundOrdinal: event.roundOrdinal }),
          ...(event.final === undefined ? {} : { final: event.final }),
        };
      case "thinking":
        return { kind: "thinking", text: event.text, redacted: event.redacted, at };
      case "tool-call":
        return {
          kind: "tool-call",
          callId: event.callId ?? `call-${session.id.native}-${String(++session.callSeq)}`,
          name: event.name,
          category: event.category,
          at,
          ...(event.target === undefined ? {} : { target: event.target }),
          ...(event.paths === undefined ? {} : { paths: event.paths }),
          ...(event.input === undefined ? {} : { input: event.input }),
          ...(event.detail === undefined ? {} : { detail: event.detail }),
          ...(event.permission === undefined ? {} : { permission: event.permission }),
        };
      case "tool-result":
        return {
          kind: "tool-result",
          callId: event.callId ?? `call-${session.id.native}-${String(++session.callSeq)}`,
          at,
          ...(event.name === undefined ? {} : { name: event.name }),
          ...(event.category === undefined ? {} : { category: event.category }),
          ...(event.output === undefined ? {} : { output: event.output }),
          ...(event.ok === undefined ? {} : { ok: event.ok }),
          ...(event.images === undefined ? {} : { images: event.images }),
          ...(event.detail === undefined ? {} : { detail: event.detail }),
          ...(event.permission === undefined ? {} : { permission: event.permission }),
        };
      case "checklist":
        return {
          kind: "checklist",
          items: event.items,
          at,
          ...(event.callId === undefined ? {} : { callId: event.callId }),
        };
      case "permission":
        return {
          kind: "permission",
          outcome: event.outcome,
          at,
          ...(event.callId === undefined ? {} : { callId: event.callId }),
          ...(event.tool === undefined ? {} : { tool: event.tool }),
          ...(event.category === undefined ? {} : { category: event.category }),
        };
      case "compaction":
        return {
          kind: "compaction",
          summary: event.summary ?? "",
          at,
          ...(event.trigger === undefined ? {} : { trigger: event.trigger }),
          ...(event.tokensBefore === undefined ? {} : { tokensBefore: event.tokensBefore }),
          ...(event.tokensAfter === undefined ? {} : { tokensAfter: event.tokensAfter }),
        };
      case "nested":
        return { kind: "nested", child: event.child, at };
      case "unknown":
        return {
          kind: "unknown",
          raw: event.raw,
          at,
          ...(event.protocol === undefined ? {} : { protocol: event.protocol }),
          ...(event.variant === undefined ? {} : { variant: event.variant }),
          ...(event.metadata === undefined ? {} : { metadata: event.metadata }),
        };
      default:
        return undefined;
    }
  };

  const emitFor = (session: StoredActorSession, input: ActorEventInput): void => {
    const at = input.at ?? clock.now();
    const event = SessionEventSchema.parse({ ...input, at }) as SessionEvent;
    const draft = recordDraftOfEvent(session, event);
    if (draft !== undefined) append(session, draft);
    pushEvent(session, event);
  };

  const malformedFor = (session: StoredActorSession, raw: unknown): SessionRecord => {
    const at = clock.now();
    const record = append(session, { kind: "unknown", raw, at });
    pushEvent(session, { kind: "unknown", raw, at });
    return record;
  };

  const startTurn = (
    session: StoredActorSession,
    prompt: Prompt,
    kindOfTurn: "turn" | "ask",
    parentSignal?: AbortSignal,
  ): { receipt: DeliveryReceipt; done: Promise<ActorTurnOutcome> } => {
    const turn = session.turnCount + 1;
    session.turnCount = turn;
    const controller = new AbortController();
    const active: ActiveTurn = { turn, controller, kind: kindOfTurn };
    session.active = active;
    const done = runTurn(session, active, prompt, parentSignal);
    return { receipt: { status: "started", turn }, done };
  };

  const finishTurn = (
    session: StoredActorSession,
    active: ActiveTurn,
    fields: {
      readonly outcome: TurnOutcome;
      readonly answer?: string;
      readonly usage?: TurnUsage;
      readonly diagnostic?: string;
      readonly failure?: TurnFailure;
    },
    outcome: ActorTurnOutcome,
  ): ActorTurnOutcome => {
    const at = clock.now();
    pushEvent(session, { kind: "turn-ended", turn: active.turn, at, ...fields });
    session.updatedAt = Math.max(session.updatedAt, at);
    if (session.active === active) session.active = undefined;
    if (session.crashed || session.closed) {
      const error = outcome.error ?? new ActorCrashError(session.crashReason ?? "the actor session is gone");
      for (const item of session.queue.splice(0)) item.resolve?.({ how: "crashed", error });
    } else {
      drainQueue(session);
    }
    return outcome;
  };

  const drainQueue = (session: StoredActorSession): void => {
    if (session.active !== undefined || session.queue.length === 0 || session.crashed || session.closed) return;
    const item = session.queue.shift();
    if (item === undefined) return;
    const { done } = startTurn(session, item.prompt, item.kind);
    if (item.resolve !== undefined) void done.then((outcome) => item.resolve?.(outcome));
  };

  const buildContext = (
    session: StoredActorSession,
    active: ActiveTurn,
    prompt: Prompt,
    parentSignal: AbortSignal | undefined,
  ): ActorTurnContext<State> => {
    const signal = active.controller.signal;
    const ctx: ActorTurnContext<State> = {
      role: session.role,
      sessionId: session.id,
      nativeId: session.id.native,
      turnIndex: active.turn,
      prompt,
      promptText: promptText(prompt),
      attachments: [...(prompt.attachments ?? [])],
      visibleActions: { actions: [...session.visible.actions], disabledTools: [...session.visible.disabledTools] },
      loadedSkills: [...session.skills],
      model: session.model,
      effort: session.effort,
      state: session.state as unknown as State,
      signal,
      sleep: (ms: number): Promise<void> => sleepFor(session, signal, ms),
      waitUntil: ((
        condition: ActorWaitCondition,
        waitOptions?: ActorWaitOptions,
      ): Promise<SessionEvent | void> => waitUntilFor(session, signal, condition, waitOptions)) as ActorTurnContext<State>["waitUntil"],
      callTool: async <O = unknown>(
        action: string | { readonly name: string },
        input?: unknown,
        callOptions?: ActorCallToolOptions,
      ): Promise<O> => (await callToolFor(session, signal, action, input, callOptions)) as O,
      hang: (): Promise<never> => hangFor(signal),
      crash: (error?: unknown): never => {
        const reason = error instanceof Error ? new ActorCrashError(error.message) : new ActorCrashError(error === undefined ? "the actor crashed the session" : String(error));
        session.crashed = true;
        session.crashReason = reason.message;
        active.controller.abort(reason);
        throw reason;
      },
      timeout: (detail?: string): never => {
        throw new ActorTimeoutError(detail === undefined ? "the actor turn timed out" : `the actor turn timed out: ${detail}`);
      },
      malformed: (raw: unknown): SessionRecord => malformedFor(session, raw),
      emit: (event: ActorEventInput): void => emitFor(session, event),
      spawnSubagent: async (subagent: ActorSubagentOptions<State>): Promise<ActorSubagentResult> => {
        const childRole = subagent.role ?? `${session.role}:subagent`;
        const native = subagent.native ?? `${session.id.native}.sub-${String(++session.subagentSeq)}`;
        const childPrompt = promptOf(subagent.prompt);
        const text = promptText(childPrompt);
        const child = createSession({
          native,
          role: childRole,
          ...(subagent.title !== undefined
            ? { title: subagent.title }
            : text.trim() === ""
              ? {}
              : { title: options.title?.(childPrompt, text) ?? titleFromText(text) }),
          ...(session.cwd === undefined ? {} : { cwd: session.cwd }),
          skills: subagent.skills ?? session.skills,
          state: cloneState(subagent.state, (options.initialState as Record<string, unknown> | undefined) ?? {}),
          actor: (subagent.actor ?? session.actor) as ActorFunction<Record<string, unknown>>,
          ...(session.model === undefined ? {} : { model: session.model }),
          ...(session.effort === undefined ? {} : { effort: session.effort }),
          visible: session.visible,
          env: session.env,
          parent: session.id,
        });
        const at = clock.now();
        append(session, { kind: "nested", child: child.id, at });
        pushEvent(session, { kind: "subagent", at, phase: "started", childId: child.id.native, role: childRole });
        const { done } = startTurn(child, childPrompt, "turn", parentSignal ?? signal);
        const outcome = await done;
        pushEvent(session, {
          kind: "subagent",
          at: clock.now(),
          phase: "finished",
          childId: child.id.native,
          role: childRole,
          status: outcome.how,
        });
        if (outcome.error !== undefined) throw outcome.error;
        if (outcome.result === undefined) throw new Error(`the subagent turn did not complete (${outcome.how})`);
        return { session: child.id, result: outcome.result };
      },
    };
    return ctx;
  };

  const recordFailure = (
    session: StoredActorSession,
    active: ActiveTurn,
    outcome: ActorTurnHow,
    error: unknown,
    optionsForFailure: { readonly failure?: TurnFailure; readonly diagnostic?: string } = {},
  ): ActorTurnOutcome => {
    const diagnostic = optionsForFailure.diagnostic ?? messageOf(error);
    const fields: {
      outcome: TurnOutcome;
      diagnostic?: string;
      failure?: TurnFailure;
    } = {
      outcome: outcome === "crashed" ? "unknown" : "failed",
      ...(diagnostic === "" ? {} : { diagnostic }),
      ...(optionsForFailure.failure === undefined ? {} : { failure: optionsForFailure.failure }),
    };
    return finishTurn(session, active, fields, { how: outcome, error });
  };

  const runTurn = async (
    session: StoredActorSession,
    active: ActiveTurn,
    prompt: Prompt,
    parentSignal?: AbortSignal,
  ): Promise<ActorTurnOutcome> => {
    const signal = active.controller.signal;
    let removeParent: (() => void) | undefined;
    if (parentSignal !== undefined) {
      const relay = (): void => active.controller.abort(parentSignal.reason);
      if (parentSignal.aborted) relay();
      else {
        parentSignal.addEventListener("abort", relay, { once: true });
        removeParent = () => parentSignal.removeEventListener("abort", relay);
      }
    }
    const at = clock.now();
    session.updatedAt = Math.max(session.updatedAt, at);
    const text = promptText(prompt);
    if (session.title === undefined && text.trim() !== "") {
      const title = options.title?.(prompt, text) ?? titleFromText(text);
      if (title !== undefined) session.title = title;
    }

    pushEvent(session, { kind: "turn-started", turn: active.turn, at });
    append(session, { kind: "user", text, at });

    const ctx = buildContext(session, active, prompt, parentSignal);
    let actorPromise: Promise<ActorTurnResult>;
    try {
      actorPromise = Promise.resolve(session.actor(ctx as ActorTurnContext<Record<string, unknown>>));
    } catch (error) {
      actorPromise = Promise.reject(error);
    }
    const guarded = actorPromise.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const aborted = new Promise<{ readonly ok: false; readonly aborted: true }>((resolve) => {
      if (signal.aborted) {
        resolve({ ok: false, aborted: true });
        return;
      }
      signal.addEventListener("abort", () => resolve({ ok: false, aborted: true }), { once: true });
    });
    const raced = await Promise.race([guarded, aborted]);
    removeParent?.();

    if (raced.ok) {
      if (session.crashed) {
        return recordFailure(session, active, "crashed", new ActorCrashError(session.crashReason ?? "the actor crashed"), {
          diagnostic: session.crashReason ?? "the actor crashed",
          failure: turnFailure("harness", { code: "crash" }),
        });
      }
      if (signal.aborted) {
        return recordFailure(session, active, "interrupted", new ActorInterruptedError(), {
          diagnostic: "interrupted",
        });
      }
      const result = raced.value;
      try {
        if (result.usage !== undefined) TurnUsageSchema.parse(result.usage);
        if (result.thinking !== undefined) {
          append(session, { kind: "thinking", text: result.thinking, redacted: false, at: clock.now() });
        }
        const outcome: TurnOutcome = result.outcome ?? "completed";
        if (result.text !== undefined || outcome === "completed") {
          append(session, {
            kind: "assistant",
            text: result.text ?? "",
            at: clock.now(),
            ...(session.model === undefined ? {} : { model: session.model }),
          });
        }
        for (const child of result.nested ?? []) {
          const childId = typeof child === "string" ? sessionId(harness, child) : child;
          append(session, { kind: "nested", child: childId, at: clock.now() });
        }
        const fields = {
          outcome,
          ...(result.text === undefined ? {} : { answer: result.text }),
          ...(result.usage === undefined ? {} : { usage: result.usage }),
          ...(result.diagnostic === undefined ? {} : { diagnostic: result.diagnostic }),
          ...(result.failure === undefined ? {} : { failure: result.failure }),
        };
        return finishTurn(session, active, fields, {
          how: outcome === "completed" ? "completed" : "failed",
          result,
        });
      } catch (error) {
        if (result.usage !== undefined) {
          return recordFailure(session, active, "failed", error, {
            diagnostic: messageOf(error),
            failure: turnFailure("harness", { code: "invalid-usage" }),
          });
        }
        return recordFailure(session, active, "failed", error, {
          diagnostic: messageOf(error),
          failure: turnFailure("harness", { code: "actor-result" }),
        });
      }
    }

    if ("aborted" in raced) {
      const reason = signal.reason;
      if (reason instanceof ActorCrashError || session.crashed) {
        return recordFailure(session, active, "crashed", reason ?? new ActorCrashError(session.crashReason ?? "the actor crashed"), {
          diagnostic: session.crashReason ?? (reason instanceof Error ? reason.message : "the actor crashed"),
          failure: turnFailure("harness", { code: "crash" }),
        });
      }
      return recordFailure(session, active, "interrupted", reason ?? new ActorInterruptedError(), {
        diagnostic: "interrupted",
      });
    }

    const error = raced.error;
    if (error instanceof ActorTimeoutError) {
      return recordFailure(session, active, "timed-out", error, {
        diagnostic: error.message,
        failure: turnFailure("harness", { code: "timeout" }),
      });
    }
    if (error instanceof ActorCrashError || session.crashed) {
      const reason = error instanceof ActorCrashError ? error : new ActorCrashError(session.crashReason ?? messageOf(error));
      return recordFailure(session, active, "crashed", reason, {
        diagnostic: session.crashReason ?? reason.message,
        failure: turnFailure("harness", { code: "crash" }),
      });
    }
    if (error instanceof ActorInterruptedError) {
      return recordFailure(session, active, "interrupted", error, { diagnostic: "interrupted" });
    }
    return recordFailure(session, active, "failed", error, {
      diagnostic: messageOf(error),
      failure: turnFailure("harness", { code: "actor-error" }),
    });
  };

  const start = async (startOptions: StartOptions): Promise<StartedSession> => {
    nextNative += 1;
    const native = `${role}-session-${String(nextNative)}`;
    const text = promptText(startOptions.prompt);
    const model = startOptions.model ?? options.model;
    const effort = startOptions.effort ?? options.effort;
    const session = createSession({
      native,
      role,
      ...(text.trim() === ""
        ? {}
        : { title: options.title?.(startOptions.prompt, text) ?? titleFromText(text) }),
      ...(startOptions.cwd === undefined ? {} : { cwd: startOptions.cwd }),
      skills,
      state: cloneState(options.initialState),
      actor: options.actor as unknown as ActorFunction<Record<string, unknown>>,
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      visible: startOptions.visible ?? NO_VISIBLE_ACTIONS,
      env: startOptions.env ?? {},
    });
    await startOptions.named?.(session.id);
    if (!promptHasTurn(startOptions.prompt)) {
      return {
        session: session.id,
        ...(startOptions.mode === undefined ? {} : { mode: startOptions.mode }),
      };
    }
    const { receipt, done } = startTurn(session, startOptions.prompt, "turn");
    void done;
    return {
      session: session.id,
      first: receipt,
      ...(startOptions.mode === undefined ? {} : { mode: startOptions.mode }),
    };
  };

  const enqueue = (session: StoredActorSession, prompt: Prompt, kindOfTurn: "turn" | "ask"): DeliveryReceipt | undefined => {
    if (session.closed) throw new Error(`the actor session "${session.id.native}" is closed`);
    if (session.crashed) {
      throw new Error(`the actor session "${session.id.native}" crashed: ${session.crashReason ?? "the actor crashed"}`);
    }
    if (session.active !== undefined) {
      session.queue.push({ prompt, kind: kindOfTurn });
      return undefined;
    }
    const { receipt, done } = startTurn(session, prompt, kindOfTurn);
    void done;
    return receipt;
  };

  const control: SessionControl = {
    start,
    async resume(id: SessionId, resumeOptions?: ResumeOptions): Promise<void> {
      const session = requireSession(id);
      session.crashed = false;
      delete session.crashReason;
      if (resumeOptions !== undefined) {
        if (resumeOptions.visible !== undefined) session.visible = resumeOptions.visible;
        if (resumeOptions.model !== undefined) session.model = resumeOptions.model;
        if (resumeOptions.effort !== undefined) session.effort = resumeOptions.effort;
        if (resumeOptions.cwd !== undefined) session.cwd = resumeOptions.cwd;
        if (resumeOptions.env !== undefined) {
          const secret = resumeOptions.env[TOKEN_ENV];
          const changed = secret !== session.env[TOKEN_ENV];
          session.env = { ...session.env, ...resumeOptions.env };
          if (changed) {
            await session.toolCaller?.close?.();
            session.toolCaller = undefined;
            session.toolCallerPromise = undefined;
            session.toolCallerSecret = undefined;
          }
        }
        if (resumeOptions.prompt !== undefined && promptHasTurn(resumeOptions.prompt)) {
          enqueue(session, resumeOptions.prompt, "turn");
        }
      }
    },
    async send(id: SessionId, message: string, sendOptions?: SendOptions): Promise<DeliveryReceipt> {
      const session = requireSession(id);
      const attachments = sendOptions?.attachments;
      const prompt: Prompt = {
        sections: [{ id: "prompt", tier: "volatile", text: message }],
        ...(attachments === undefined || attachments.length === 0 ? {} : { attachments }),
      };
      if (!promptHasTurn(prompt)) return { status: "handled" };
      const receipt = enqueue(session, prompt, "turn");
      return receipt ?? { status: "queued" };
    },
    async interrupt(id: SessionId): Promise<void> {
      const session = sessions.get(id.native);
      if (session === undefined) return;
      const active = session.active;
      if (active !== undefined && !active.controller.signal.aborted) {
        active.controller.abort(new ActorInterruptedError());
      }
    },
    async ask<T>(id: SessionId, askOptions: AskOptions<T>): Promise<AskAnswer<T>> {
      const session = requireSession(id);
      const outcome = await new Promise<ActorTurnOutcome>((resolve) => {
        if (session.closed) {
          resolve({ how: "crashed", error: new Error(`the actor session "${session.id.native}" is closed`) });
          return;
        }
        if (session.crashed) {
          resolve({
            how: "crashed",
            error: new Error(`the actor session "${session.id.native}" crashed: ${session.crashReason ?? "the actor crashed"}`),
          });
          return;
        }
        if (session.active === undefined) {
          const { done } = startTurn(session, askOptions.prompt, "ask");
          void done.then(resolve);
        } else {
          session.queue.push({ prompt: askOptions.prompt, kind: "ask", resolve });
        }
      });
      if (outcome.error !== undefined) throw outcome.error;
      if (outcome.result === undefined) {
        throw new Error(`the actor ask did not complete (${outcome.how})`);
      }
      const parsed = askOptions.schema.safeParse(outcome.result.structured);
      if (!parsed.success) {
        throw new AskAnswerValidationError(id.harness, parsed.error.issues);
      }
      return { session: id, value: parsed.data, at: clock.now() as Timestamp };
    },
    async compact(id: SessionId, compactOptions?: CompactOptions): Promise<CompactResult> {
      const session = requireSession(id);
      const summary = compactOptions?.customInstructions ?? "compacted";
      append(session, { kind: "compaction", summary, trigger: "manual", at: clock.now() });
      return { summary };
    },
    life(id: SessionId): AsyncIterable<SessionEvent> {
      const session = sessions.get(id.native);
      if (session === undefined) {
        return {
          async *[Symbol.asyncIterator](): AsyncGenerator<SessionEvent> {
            // A session this side never made has no signs of life.
          },
        };
      }
      return session.hub.stream();
    },
    async state(id: SessionId): Promise<SessionState> {
      const session = sessions.get(id.native);
      if (session === undefined || session.closed || session.crashed) return "unknown";
      return session.active === undefined ? "idle" : "running";
    },
    async close(id: SessionId): Promise<void> {
      const session = sessions.get(id.native);
      if (session === undefined) return;
      session.closed = true;
      session.active?.controller.abort(new ActorInterruptedError());
      for (const item of session.queue.splice(0)) {
        item.resolve?.({ how: "crashed", error: new Error(`the actor session "${session.id.native}" is closed`) });
      }
      session.hub.close();
      await session.toolCaller?.close?.();
      session.toolCaller = undefined;
      session.toolCallerPromise = undefined;
      session.toolCallerSecret = undefined;
    },
    async dispose(): Promise<void> {
      for (const session of sessions.values()) {
        await control.close?.(session.id);
      }
    },
  };

  const reading: SessionReading = {
    async *list(filter?: SessionFilter): AsyncIterable<SessionInfo> {
      for (const session of sessions.values()) {
        if (filter?.natives !== undefined && !filter.natives.includes(session.id.native)) continue;
        if (filter?.cwd !== undefined && session.cwd !== filter.cwd) continue;
        if (filter?.since !== undefined && session.updatedAt < filter.since) continue;
        const info: Record<string, unknown> = {
          id: session.id,
          ...(session.title === undefined ? {} : { title: session.title }),
          ...(session.cwd === undefined ? {} : { cwd: session.cwd }),
          startedAt: session.startedAt as Timestamp,
          updatedAt: session.updatedAt as Timestamp,
        };
        if (session.parent !== undefined) {
          // Read by the lineage-aware listing once a child sits under its parent.
          info.parent = `${session.parent.harness} ${session.parent.native}`;
          info.isSubagent = true;
        }
        yield info as unknown as SessionInfo;
      }
    },
    async *read(id: SessionId, from?: Locator): AsyncIterable<SessionRecord> {
      const session = sessions.get(id.native);
      if (session === undefined) return;
      const index = from === undefined ? -1 : session.records.findIndex((record) => record.locator === from);
      const restarted = from !== undefined && index === -1;
      const records = session.records.slice(index + 1);
      for (const [position, record] of records.entries()) {
        yield restarted && position === 0 ? ({ ...record, reanchored: true } as SessionRecord) : record;
      }
    },
    async raw(id: SessionId, locator: Locator): Promise<unknown> {
      const session = sessions.get(id.native);
      return session?.records.find((record) => record.locator === locator);
    },
    rawSchema: z.unknown(),
    async coverage(id: SessionId, from?: Locator): Promise<Coverage> {
      const session = sessions.get(id.native);
      if (session === undefined) return unavailableCoverage(`the actor harness has no session "${id.native}"`);
      if (session.records.length === 0) return EMPTY;
      if (from !== undefined) {
        const index = session.records.findIndex((record) => record.locator === from);
        if (index === session.records.length - 1) return EMPTY;
      }
      return { status: "not-scanned" };
    },
    samePosition(a: Locator, b: Locator): boolean {
      return a === b;
    },
  };

  const binding: HarnessBinding = { instance, control, reading };
  const harnessResult: ActorHarness<State> = {
    instance,
    control,
    reading,
    binding,
    clock,
    role,
    dispose: async (): Promise<void> => {
      await control.dispose?.();
    },
  };
  return harnessResult;
}
