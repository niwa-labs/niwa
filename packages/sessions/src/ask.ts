/**
 * Asking a session means: give it a prompt, get back a value that passed a schema.
 *
 * The harness declares which of two ways it has:
 *
 * - it does structured output natively: it is asked and answers with a value;
 * - it does not: niwa registers an in-memory turn-bound structured-answer slot, delivers
 *   the prompt directly to the session's turn/send pipeline, and resolves it when that
 *   session calls `submit-answer` with a value passing the Zod schema.
 *
 * An answer that does not pass the schema is refused with clear validation errors and the
 * pending slot stays open so the session can retry within the same turn.
 */

import { randomUUID } from "node:crypto";

import { z } from "zod";

import { JsonSchemaValue, ValidationError, action, toJsonSchema } from "@niwa-labs/core";
import type { Action, ActionContext, Caller } from "@niwa-labs/core";
import { PromptSchema } from "@niwa-labs/harness";
import type { DeliveryReceipt, PromptAttachment, TurnFailure } from "@niwa-labs/harness";

import type { SessionRef } from "./identity.ts";
import { SessionRefusal } from "./refusal.ts";

/** Error raised when a non-native `session.ask` turn ends before submitting a valid answer. */
export class AskTurnEndedError extends Error {
  override name = "AskTurnEndedError";
  readonly how: string;
  readonly turn: number;
  readonly failure?: TurnFailure;

  constructor(session: SessionRef, turn: number, how: string, failure?: TurnFailure) {
    super(`turn ${turn} of session "${session}" ended (${how}) without submitting a valid answer`);
    this.how = how;
    this.turn = turn;
    this.failure = failure;
  }
}

/** The name of the action a session calls when the harness cannot answer natively. */
export const SUBMIT_ANSWER_ACTION = "submit-answer";

/**
 * What a resume says when the harness never wrote the session down: the session ran no turn, so a
 * process that is gone cannot be attached again. The refusal carries this code, which is what a
 * workflow composite reads as the proof that the session was never persisted — a message is the
 * harness's to word, the code is ours.
 */
export const ZERO_TURN_MISSING_SESSION = "never ran a turn, so the harness has nothing to attach";

/** The refusal code a resume of a session that never ran a turn answers the operation with. */
export const SESSION_NOT_FOUND_CODE = "session-not-found";

/** A message naming something other than a session: a missing file or model says nothing of one. */
const OTHER_MISSING = /\b(?:file|model|path|binary|command|tool|directory|script|module|route|variable|image|template)\b/i;

/**
 * Whether a harness message says it knows no such session. Narrow on purpose: a session's own
 * message names a session, and a plain "resource not found" counts only when what follows it is not
 * a path or a file name — a harness that cannot find its binary or a model file is saying something
 * else, and no session is replaced on the strength of it.
 */
export function isMissingSessionMessage(message: string): boolean {
  if (OTHER_MISSING.test(message)) return false;
  if (/\bno\s+such\s+session\b|\bunknown\s+session\b/i.test(message)) return true;
  if (
    /\bsession\b[^,;]{0,60}\b(?:not\s+found|missing|does\s+not\s+exist|never\s+(?:created|started|persisted|written|stored))\b/i.test(
      message,
    )
  ) {
    return true;
  }
  const resource = /^\s*resource\s+not\s+found\b\s*[:(-]?\s*(\S*)/i.exec(message);
  if (resource === null) return false;
  const tail = resource[1] ?? "";
  // A bare "resource not found" is how a harness with nothing to add says the same thing; what
  // follows it only matters when it names something else.
  return tail.length === 0 || !/[\\/]|\.\w{1,6}$/.test(tail);
}

/** Maximum settled question ids retained to distinguish stale/already-settled answers from unknown ones. */
const MAX_SETTLED = 512;

/** Maximum unclaimed turn-started entries buffered per session for out-of-order unnumbered receipts. */
const MAX_UNCLAIMED_STARTS = 64;

/** What was asked of a session, as the session reads it: a prompt is its sections' text. */
function promptText(prompt: unknown): string {
  const parsed = PromptSchema.safeParse(prompt);
  if (parsed.success) return parsed.data.sections.map((section) => section.text).join("\n");
  return typeof prompt === "string" ? prompt : (JSON.stringify(prompt, null, 2) ?? "");
}

/**
 * The prompt delivered directly to a non-native session for a turn-bound structured answer.
 *
 * The question id is stated twice: the session passes it as `question` to `submit-answer`,
 * and the pending slot is bound strictly to that id and owning session.
 */
export function formatAskPrompt(args: {
  /** The id of the pending structured-answer slot. */
  readonly id: string;
  /** What is asked: the prompt of the session. */
  readonly prompt: unknown;
  /** The JSON Schema the answer must pass. */
  readonly schema: JsonSchemaValue;
}): string {
  return [
    "niwa asks you for a structured answer.",
    `Question id: ${args.id}`,
    "",
    "What is asked:",
    promptText(args.prompt),
    "",
    "The value must pass this schema:",
    JSON.stringify(args.schema, null, 2),
    "",
    `Answer with the niwa tool ${SUBMIT_ANSWER_ACTION}, question id ${args.id}.`,
    `Call it with question set to "${args.id}" and value set to the answer matching the schema above (an object as an object, a number as a number). If your tool layer can pass value only as text, pass the JSON of the answer as that text. If the answer fails validation, fix the reported issues and call ${SUBMIT_ANSWER_ACTION} again in this same turn.`,
  ].join("\n");
}

/** An active pending structured-answer slot, bound strictly to one session and turn. */
interface PendingSlot {
  readonly id: string;
  readonly session: SessionRef;
  readonly schema: z.ZodType<unknown>;
  readonly jsonSchema: JsonSchemaValue;
  readonly registeredSeq: number;
  readonly registeredAt: number;
  readonly registeredStartSeq: number;
  turn?: number;
  steeredIntoRunningTurn: boolean;
  delivered: boolean;
  settled: boolean;
  readonly deliveryDone: PromiseWithResolvers<void>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly onAnswered?: (value: unknown) => void;
  readonly cleanup: () => void;
}

/** Snapshot of an active pending turn ask exposed to in-memory surface observers. */
export interface PendingAskSummary {
  readonly id: string;
  readonly session: SessionRef;
  readonly schema: JsonSchemaValue;
  readonly registeredSeq: number;
  readonly registeredAt: number;
  readonly delivered: boolean;
  readonly turn?: number;
}

/** Handle returned by `PendingTurnAsks.register` for the owning `askNonNative` call. */
export interface PendingAskHandle {
  readonly id: string;
  readonly promise: Promise<unknown>;
  markDelivered(receipt?: DeliveryReceipt): void;
  fail(error: Error): void;
}

/** An open question exposed for the session's MCP tool schema injection. */
export interface OpenAskQuestion {
  readonly request: string;
  readonly schema: JsonSchemaValue;
}

/** Format Zod validation issues into concise, actionable text for the answering agent. */
function formatIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => {
      const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
      return `${path}${issue.message}`;
    })
    .join("; ");
}

/** Normalize an abort signal's reason into an Error. */
function abortError(reason: unknown, id: string): Error {
  if (reason instanceof Error) return reason;
  if (typeof reason === "string" && reason.length > 0) return new Error(reason);
  const error = new Error(`question "${id}" was aborted`);
  error.name = "AbortError";
  return error;
}

/**
 * In-memory registry of active turn-bound structured-answer slots.
 *
 * Every slot is bound strictly to `(session, id, turn, schema, abortSignal)` and cleaned up
 * on valid answer, delivery failure, turn completion/failure/discard, interrupt, abort,
 * session close/detach/handoff, or host dispose.
 */
export class PendingTurnAsks {
  private readonly active = new Map<string, PendingSlot>();
  private readonly settled = new Map<string, { readonly session: SessionRef; readonly status: "answered" | "closed" }>();
  private readonly unclaimedStarts = new Map<SessionRef, Array<{ readonly seq: number; readonly turn: number }>>();
  private readonly changeListeners = new Set<(changedIds: readonly string[], generation: number) => void>();
  private nextSeq = 0;
  private startSeq = 0;
  private changeGen = 0;

  /** Number of currently active pending slots (for diagnostics and tests). */
  get size(): number {
    return this.active.size;
  }

  /** Monotonic registration sequence watermark for scoping detach cleanup to prior slots. */
  currentSeq(): number {
    return this.nextSeq;
  }

  /** Monotonic in-memory change generation paired with `onChange`. */
  generation(): number {
    return this.changeGen;
  }

  /** Subscribe to in-memory pending ask opens, deliveries, answers, and closures (zero journal writes). */
  onChange(listener: (changedIds: readonly string[], generation: number) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /** List all currently open pending turn asks across all sessions. */
  listAll(): PendingAskSummary[] {
    const out: PendingAskSummary[] = [];
    for (const slot of this.active.values()) {
      out.push(this.toSummary(slot));
    }
    return out;
  }

  /** Look up one active pending ask by id. */
  get(id: string): PendingAskSummary | undefined {
    const slot = this.active.get(id);
    return slot === undefined ? undefined : this.toSummary(slot);
  }

  private toSummary(slot: PendingSlot): PendingAskSummary {
    return {
      id: slot.id,
      session: slot.session,
      schema: slot.jsonSchema,
      registeredSeq: slot.registeredSeq,
      registeredAt: slot.registeredAt,
      delivered: slot.delivered,
      ...(slot.turn === undefined ? {} : { turn: slot.turn }),
    };
  }

  private emitChange(ids: readonly string[]): void {
    if (ids.length === 0) return;
    this.changeGen += 1;
    const gen = this.changeGen;
    for (const listener of this.changeListeners) {
      try {
        listener(ids, gen);
      } catch {
        // Ignore observer errors.
      }
    }
  }

  /** Open questions currently awaiting an answer from `session`. */
  openFor(session: SessionRef): OpenAskQuestion[] {
    const out: OpenAskQuestion[] = [];
    for (const slot of this.active.values()) {
      if (slot.session === session) out.push({ request: slot.id, schema: slot.jsonSchema });
    }
    return out;
  }

  /** Register a pending structured-answer slot before delivering the prompt to the session. */
  register(args: {
    readonly id?: string;
    readonly session: SessionRef;
    readonly schema: z.ZodType<unknown>;
    readonly jsonSchema: JsonSchemaValue;
    readonly signal?: AbortSignal;
    readonly onAnswered?: (value: unknown) => void;
  }): PendingAskHandle {
    const id = args.id ?? `ask-${randomUUID()}`;
    if (args.signal?.aborted) {
      const error = abortError(args.signal.reason, id);
      return {
        id,
        promise: Promise.reject(error),
        markDelivered: () => {},
        fail: () => {},
      };
    }

    const deferred = Promise.withResolvers<unknown>();
    const deliveryDone = Promise.withResolvers<void>();

    const onAbort = (): void => {
      fail(abortError(args.signal?.reason, id));
    };

    const slot: PendingSlot = {
      id,
      session: args.session,
      schema: args.schema,
      jsonSchema: args.jsonSchema,
      registeredSeq: ++this.nextSeq,
      registeredAt: Date.now(),
      registeredStartSeq: this.startSeq,
      steeredIntoRunningTurn: false,
      delivered: false,
      settled: false,
      deliveryDone,
      resolve: deferred.resolve,
      reject: deferred.reject,
      ...(args.onAnswered === undefined ? {} : { onAnswered: args.onAnswered }),
      cleanup: () => {
        args.signal?.removeEventListener("abort", onAbort);
        this.active.delete(id);
      },
    };

    const fail = (error: Error): void => {
      if (slot.settled) return;
      slot.settled = true;
      slot.cleanup();
      this.rememberSettled(id, slot.session, "closed");
      this.emitChange([id]);
      slot.deliveryDone.resolve();
      slot.reject(error);
    };

    const markDelivered = (receipt?: DeliveryReceipt): void => {
      if (slot.settled) return;
      if (receipt?.status === "handled") {
        fail(new Error(`session "${slot.session}" handled the prompt without starting a turn or submitting an answer`));
        return;
      }
      slot.delivered = true;
      if (receipt?.turn !== undefined) {
        slot.turn = receipt.turn;
        const queue = this.unclaimedStarts.get(slot.session);
        if (queue !== undefined) {
          const idx = queue.findIndex((entry) => entry.turn === receipt.turn);
          if (idx >= 0) {
            queue.splice(idx, 1);
            if (queue.length === 0) this.unclaimedStarts.delete(slot.session);
          }
        }
      } else if (receipt?.status === "delivered") {
        slot.steeredIntoRunningTurn = true;
      } else {
        const queue = this.unclaimedStarts.get(slot.session);
        if (queue !== undefined) {
          const idx = queue.findIndex((entry) => entry.seq > slot.registeredStartSeq);
          if (idx >= 0) {
            slot.turn = queue.splice(idx, 1)[0]!.turn;
            if (queue.length === 0) this.unclaimedStarts.delete(slot.session);
          }
        }
      }
      this.emitChange([id]);
      slot.deliveryDone.resolve();
    };

    this.active.set(id, slot);
    args.signal?.addEventListener("abort", onAbort, { once: true });
    this.emitChange([id]);

    return {
      id,
      promise: deferred.promise,
      markDelivered,
      fail,
    };
  }

  /** Validate caller identity and payload, persisting durably before resolving the active slot once valid. */
  submit(args: {
    readonly question: string;
    readonly value: unknown;
    readonly caller: Caller;
    readonly sessionOfMark: (mark: string) => SessionRef | undefined;
    readonly lookupDurableQuestion?: (question: string) => { readonly answered: boolean; readonly session?: SessionRef } | undefined;
  }): { accepted: true } {
    const slot = this.active.get(args.question);
    if (slot === undefined) {
      const prev = this.settled.get(args.question);
      if (prev !== undefined) {
        authorizeAnswerer(args.caller, prev.session, args.question, args.sessionOfMark);
        throw new SessionRefusal(
          "stale-question",
          `question "${args.question}" is already ${prev.status} and no longer accepts answers`,
        );
      }
      const durable = args.lookupDurableQuestion?.(args.question);
      if (durable !== undefined) {
        if (durable.session !== undefined) {
          authorizeAnswerer(args.caller, durable.session, args.question, args.sessionOfMark);
        }
        throw new SessionRefusal(
          "stale-question",
          `question "${args.question}" is already ${durable.answered ? "answered" : "closed"} and no longer accepts answers`,
        );
      }
      throw new SessionRefusal(
        "unknown-question",
        `question "${args.question}" does not exist or is no longer active`,
      );
    }

    // Validate caller identity BEFORE validating payload so a wrong session cannot probe the schema or burn the slot.
    authorizeAnswerer(args.caller, slot.session, args.question, args.sessionOfMark);

    const parsed = parseAnswerValue(slot.schema, args.value);
    if (!parsed.ok) {
      throw new ValidationError(parsed.message, parsed.issues);
    }

    // Persist validated answer durably BEFORE acknowledging `submit-answer` or resolving the waiter.
    slot.onAnswered?.(parsed.value);

    slot.settled = true;
    slot.cleanup();
    this.rememberSettled(slot.id, slot.session, "answered");
    this.emitChange([slot.id]);
    slot.deliveryDone.resolve();
    slot.resolve(parsed.value);
    return { accepted: true };
  }

  /** Wait until any in-flight ask deliveries for `session` have bound their turn receipts. */
  async waitForDeliveries(session: SessionRef): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const slot of this.active.values()) {
      if (slot.session === session && !slot.delivered) {
        pending.push(slot.deliveryDone.promise);
      }
    }
    if (pending.length > 0) await Promise.all(pending);
  }

  /**
   * Record that `turn` started on `session` and bind the oldest delivered unnumbered slot to it.
   * When no delivered slot consumes `turn`, buffers `{ seq, turn }` in a bounded per-session queue
   * so an in-flight `send()` whose unnumbered `queued` receipt returns afterwards binds to the
   * exact started turn (even across host restarts or turn number gaps).
   */
  noteTurnStarted(session: SessionRef, turn: number): void {
    this.bindNextTurn(session, turn);
  }

  /** Bind the oldest delivered slot of `session` with no turn number yet (e.g. unnumbered `queued`) to `turn`. */
  bindNextTurn(session: SessionRef, turn: number): void {
    for (const slot of this.active.values()) {
      if (slot.session !== session || !slot.delivered || slot.turn !== undefined || slot.steeredIntoRunningTurn) {
        continue;
      }
      slot.turn = turn;
      return;
    }
    const queue = this.unclaimedStarts.get(session) ?? [];
    queue.push({ seq: ++this.startSeq, turn });
    if (queue.length > MAX_UNCLAIMED_STARTS) {
      queue.splice(0, queue.length - MAX_UNCLAIMED_STARTS);
    }
    this.unclaimedStarts.set(session, queue);
  }

  /** Clean up and reject any pending slot bound to `turn` of `session` when that turn ends unanswered. */
  failTurn(session: SessionRef, turn: number, how: string, failure?: TurnFailure): void {
    for (const slot of [...this.active.values()]) {
      if (slot.session !== session || !slot.delivered) continue;
      if (slot.turn === turn || (slot.turn === undefined && slot.steeredIntoRunningTurn)) {
        this.closeSlot(slot, new AskTurnEndedError(session, turn, how, failure));
      }
    }
  }

  /** Clean up and reject active pending slots belonging to `session`, optionally bounded to `maxSeq`. */
  failSession(session: SessionRef, reason: string, opts?: { readonly maxSeq?: number }): void {
    for (const slot of [...this.active.values()]) {
      if (slot.session !== session) continue;
      if (opts?.maxSeq !== undefined && slot.registeredSeq > opts.maxSeq) continue;
      this.closeSlot(slot, new Error(reason));
    }
    if (opts?.maxSeq === undefined) {
      this.unclaimedStarts.delete(session);
    }
  }

  /** Clean up and reject every active pending slot on host shutdown/dispose. */
  dispose(reason = "the host is stopping"): void {
    for (const slot of [...this.active.values()]) {
      this.closeSlot(slot, new Error(reason));
    }
    this.unclaimedStarts.clear();
  }

  private closeSlot(slot: PendingSlot, error: Error): void {
    if (slot.settled) return;
    slot.settled = true;
    slot.cleanup();
    this.rememberSettled(slot.id, slot.session, "closed");
    this.emitChange([slot.id]);
    slot.deliveryDone.resolve();
    slot.reject(error);
  }

  private rememberSettled(id: string, session: SessionRef, status: "answered" | "closed"): void {
    this.settled.delete(id);
    this.settled.set(id, { session, status });
    while (this.settled.size > MAX_SETTLED) {
      const oldest = this.settled.keys().next().value;
      if (oldest === undefined) break;
      this.settled.delete(oldest);
    }
  }
}

/** Verify that `caller` is allowed to submit an answer for `expectedSession`. */
function authorizeAnswerer(
  caller: Caller,
  expectedSession: SessionRef,
  question: string,
  sessionOfMark: (mark: string) => SessionRef | undefined,
): void {
  if (caller.kind === "host" || caller.kind === "handler") return;
  if (caller.kind === "client") {
    if (caller.principal?.kind === "owner") return;
    if (caller.principal?.kind === "session") {
      const callerSession = sessionOfMark(caller.principal.id);
      if (callerSession === expectedSession) return;
    }
  }
  throw new SessionRefusal("foreign-session", `only the owning session can answer question "${question}"`);
}

/** Validate a submitted answer against `schema`, falling back to parsing JSON text when a tool layer stringifies values. */
function parseAnswerValue(
  schema: z.ZodType<unknown>,
  value: unknown,
): { ok: true; value: unknown } | { ok: false; message: string; issues: readonly z.core.$ZodIssue[] } {
  const direct = schema.safeParse(value);
  if (direct.success) return { ok: true, value: direct.data };

  const firstError = `the answer is not valid: ${formatIssues(direct.error.issues)}`;
  const decoded = jsonText(value);
  if (decoded === undefined) {
    return { ok: false, message: firstError, issues: direct.error.issues };
  }

  const parsed = schema.safeParse(decoded.value);
  if (parsed.success) return { ok: true, value: parsed.data };

  return {
    ok: false,
    message: `${firstError} (read as the JSON it holds: ${formatIssues(parsed.error.issues)})`,
    issues: parsed.error.issues,
  };
}

/**
 * Ask a session that cannot answer natively.
 *
 * Registers an in-memory pending structured-answer slot bound strictly to `(session, id, schema, signal)`,
 * delivers the prompt directly through the session's turn/send pipeline, and resolves once the owning
 * session submits a valid answer via `submit-answer`.
 */
export async function askNonNative(
  ctx: ActionContext,
  args: {
    /** Optional deterministic question id / nonce for durable persistence. */
    readonly id?: string;
    /** The session that may answer. */
    readonly session: SessionRef;
    /** What is asked: the prompt of the session. */
    readonly prompt: unknown;
    /** What the value of the answer must pass. */
    readonly schema: z.ZodType<unknown>;
    /** Pre-computed JSON Schema of `schema`, when already available. */
    readonly jsonSchema?: JsonSchemaValue;
    /** In-memory pending structured-answer registry. */
    readonly pending: PendingTurnAsks;
    /** Optional hook invoked synchronously to durably persist a valid answer before acknowledging `submit-answer`. */
    readonly onAnswered?: (questionId: string, value: unknown) => void;
    /** Deliver the formatted prompt directly into the session's turn/send pipeline. */
    readonly deliver: (message: string, attachments?: readonly PromptAttachment[]) => Promise<DeliveryReceipt>;
  },
): Promise<unknown> {
  const parsedPrompt = PromptSchema.safeParse(args.prompt);
  const attachments =
    parsedPrompt.success && parsedPrompt.data.attachments !== undefined && parsedPrompt.data.attachments.length > 0
      ? parsedPrompt.data.attachments
      : undefined;
  ctx.signal?.throwIfAborted();
  const jsonSchema = args.jsonSchema ?? JsonSchemaValue.parse(toJsonSchema(args.schema, "input"));
  const slot = args.pending.register({
    ...(args.id === undefined ? {} : { id: args.id }),
    session: args.session,
    schema: args.schema,
    jsonSchema,
    signal: ctx.signal,
    ...(args.onAnswered === undefined ? {} : { onAnswered: (value) => args.onAnswered!(slot.id, value) }),
  });
  // Avoid unhandled rejections if abort or delivery failure rejects before we await `slot.promise`.
  void slot.promise.catch(() => {});
  try {
    const message = formatAskPrompt({
      id: slot.id,
      prompt: args.prompt,
      schema: jsonSchema,
    });
    const receipt = await args.deliver(message, attachments);
    slot.markDelivered(receipt);
  } catch (error) {
    slot.fail(error instanceof Error ? error : new Error(String(error)));
    throw error;
  }
  return await slot.promise;
}

/**
 * The action a session calls to submit a structured answer for its active non-native `session.ask` turn.
 */
export function submitAnswerAction(
  pending: PendingTurnAsks,
  sessionOfMark: (mark: string) => SessionRef | undefined,
  lookupDurableQuestion?: (question: string) => { readonly answered: boolean; readonly session?: SessionRef } | undefined,
): Action<{ question: string; value: unknown }, { accepted: boolean }> {
  return action(SUBMIT_ANSWER_ACTION, {
    description: "Submit the structured JSON answer matching an active question id prompted in this session.",
    input: z.object({
      question: z.string().min(1).describe("Question id shown in the turn prompt"),
      value: z.unknown().describe("JSON value (or JSON text) matching the question schema"),
    }),
    output: z.object({ accepted: z.boolean() }),
    recovery: "repeat",
    effect: "record",
    world: "niwa",
    async run(input, ctx) {
      return pending.submit({
        question: input.question,
        value: input.value,
        caller: ctx.caller,
        sessionOfMark,
        lookupDurableQuestion,
      });
    },
  });
}

/** The JSON a text holds, when the value is a text that is JSON and not a bare string. */
function jsonText(value: unknown): { value: unknown } | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "string" ? undefined : { value: parsed };
  } catch {
    return undefined;
  }
}
