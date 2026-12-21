/**
 * Ergonomic `SessionHandle` supporting `await using` (`Symbol.asyncDispose`).
 *
 * Wraps a logical session id with unified `turn()`, `wait()`, `ask()`, `interrupt()`, and
 * idempotent logical `end()` — so short-lived sessions can use `await using` while long-lived
 * sessions continue by id without manual OS process management.
 */

import type { z } from "zod";

import type { ActionTarget, JsonSchemaValue } from "@niwa-labs/core";
import type { ContextMode, Prompt, PromptAttachment, SessionMode } from "@niwa-labs/harness";

import {
  SessionTurnHandle,
  sessionAsk,
  sessionCompact,
  sessionFork,
  sessionEnd,
  sessionInterrupt,
  sessionStart,
  sessionTurn,
  sessionTurnWait,
} from "./actions.ts";
import type { NiwaSessionId, SessionRef } from "./identity.ts";

/** Minimal action-calling surface satisfied by both `Host` and connected `Client`. */
export interface SessionCaller {
  call<I, O, In = I>(target: ActionTarget<I, O, In>, input: In): Promise<O>;
}

/** Options for `SessionHandle.turn(...)`. */
export interface SessionTurnOptions {
  /** Deliver into the running turn instead of queuing after it. */
  readonly into?: "turn";
  /** JSON Schema for validating the turn's answer. */
  readonly schema?: JsonSchemaValue;
  /** Multimodal attachments (images or files) delivered with this turn. */
  readonly attachments?: readonly PromptAttachment[];
  /** Wait for the turn to settle before returning (default `true`); pass `false` for split start/wait. */
  readonly wait?: boolean;
  /** Optional wait timeout in milliseconds when `wait !== false`. */
  readonly timeoutMs?: number;
  /** Caller-supplied idempotency key for safe retries. */
  readonly operation?: string;
}

export interface SessionHandleInfo {
  readonly id: NiwaSessionId;
  readonly ref: SessionRef;
  readonly cwd?: string;
  readonly mode?: SessionMode;
  readonly context?: ContextMode;
}

/**
 * Ergonomic handle for a logical session supporting `await using` (`[Symbol.asyncDispose]()`).
 *
 * Calling `end()` or exiting an `await using` block ends the logical session idempotently
 * (closing its grant and releasing its warm pool slot while keeping transcript history on disk).
 */
export class SessionHandle implements AsyncDisposable {
  readonly id: NiwaSessionId;
  readonly ref: SessionRef;
  readonly cwd?: string;
  readonly mode?: SessionMode;
  readonly context?: ContextMode;
  readonly #caller: SessionCaller;
  readonly #disposeReason: string;
  #ended = false;
  #ending?: Promise<{ ended: boolean }>;

  constructor(caller: SessionCaller, info: SessionHandleInfo, disposeReason = "session handle disposed") {
    this.#caller = caller;
    this.id = info.id;
    this.ref = info.ref;
    this.cwd = info.cwd;
    this.mode = info.mode;
    this.context = info.context;
    this.#disposeReason = disposeReason;
  }

  /** Whether this handle has already completed logical `end()`. */
  get ended(): boolean {
    return this.#ended;
  }

  /** Send a prompt turn (waits for settlement by default; pass `{ wait: false }` for split start/wait). */
  async turn(
    prompt: string | Prompt,
    options: SessionTurnOptions = {},
  ): Promise<z.output<typeof sessionTurn.output>> {
    return await this.#caller.call(sessionTurn, {
      session: this.id,
      prompt,
      ...(options.into === undefined ? {} : { into: options.into }),
      ...(options.schema === undefined ? {} : { schema: options.schema }),
      ...(options.attachments === undefined ? {} : { attachments: options.attachments }),
      ...(options.wait === undefined ? {} : { wait: options.wait }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.operation === undefined ? {} : { operation: options.operation }),
    });
  }

  /** Wait for a handle returned by `turn(..., { wait: false })`. */
  async wait(
    handle: z.output<typeof SessionTurnHandle>,
    timeoutMs?: number,
  ): Promise<z.output<typeof sessionTurnWait.output>> {
    return await this.#caller.call(sessionTurnWait, {
      ...handle,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  }

  /** Ask the session for a schema-validated structured answer via `session.ask`. */
  async ask(prompt: string | Prompt, schema: JsonSchemaValue, opts?: { readonly context?: ContextMode }): Promise<unknown> {
    const out = await this.#caller.call(sessionAsk, {
      session: this.id,
      prompt,
      schema,
      ...(opts?.context === undefined ? {} : { context: opts.context }),
    });
    return out.value;
  }

  /** Interrupt the currently running turn. */
  async interrupt(): Promise<{ interrupted: boolean }> {
    return await this.#caller.call(sessionInterrupt, { session: this.id });
  }

  /** Compact the session's conversation context when the session is idle and supported by its harness. */
  async compact(options?: { readonly customInstructions?: string }): Promise<z.output<typeof sessionCompact.output>> {
    return await this.#caller.call(sessionCompact, {
      session: this.id,
      ...(options?.customInstructions === undefined ? {} : { customInstructions: options.customInstructions }),
    });
  }

  /** Fork this idle session into a new independent warm child session when supported by its harness. */
  async fork(options?: { readonly at?: string }): Promise<z.output<typeof sessionFork.output>> {
    return await this.#caller.call(sessionFork, {
      session: this.id,
      ...(options?.at === undefined ? {} : { at: options.at }),
    });
  }

  /** Logically end this session idempotently. Safe to call multiple times or after `await using`. */
  async end(reason = this.#disposeReason): Promise<{ ended: boolean }> {
    if (this.#ended) return { ended: false };
    if (this.#ending !== undefined) return await this.#ending;
    this.#ending = this.#caller
      .call(sessionEnd, { session: this.id, reason })
      .then((res) => {
        this.#ended = true;
        return res;
      })
      .finally(() => {
        this.#ending = undefined;
      });
    return await this.#ending;
  }

  /** Ends the logical session idempotently on `await using` scope exit. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.end(this.#disposeReason);
  }
}

export interface OpenedSessionHandle extends SessionHandle {
  /** Raw output of the `session.start` call that opened this session. */
  readonly started: z.output<typeof sessionStart.output>;
}

/**
 * Start a logical session and return an `AsyncDisposable` `SessionHandle` for `await using`.
 *
 * Example:
 * ```ts
 * await using session = await openSession(client, { harness: "claude", prompt: "", cwd });
 * const turn = await session.turn("Explain this diff");
 * ```
 */
export async function openSession(
  caller: SessionCaller,
  input: z.input<typeof sessionStart.input>,
  opts?: { readonly disposeReason?: string },
): Promise<OpenedSessionHandle> {
  const started = await caller.call(sessionStart, input);
  const handle = new SessionHandle(
    caller,
    {
      id: started.session,
      ref: started.ref as SessionRef,
      ...(started.cwd === undefined ? {} : { cwd: started.cwd }),
      ...(started.mode === undefined ? {} : { mode: started.mode }),
      ...(started.context === undefined ? {} : { context: started.context }),
    },
    opts?.disposeReason,
  );
  return Object.assign(handle, { started });
}

/** Wrap an already-opened logical session id in an `AsyncDisposable` `SessionHandle`. */
export function attachSession(
  caller: SessionCaller,
  info: SessionHandleInfo,
  opts?: { readonly disposeReason?: string },
): SessionHandle {
  return new SessionHandle(caller, info, opts?.disposeReason);
}
