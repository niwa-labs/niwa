import { acpRpcFailure, acpStopFailure } from "@niwa-labs/acp";
import type { AgentNotification, AgentRequest } from "@niwa-labs/acp";
import {
  DEFAULT_TURN_TIMEOUT_MS,
  InputNotSent,
  Unavailable,
  Unsupported,
  inputFailure,
  modelName,
  requireLaunch,
  requireTools,
  sessionId,
} from "@niwa-labs/harness";
import type {
  DeliveryReceipt, Harness, LaunchCapabilities, LifeEvent, ResumeOptions, ReverseHandler, SessionControl, SessionId, StartOptions,
} from "@niwa-labs/harness";
import { LIVE_PROCESS_REFUSAL, realPlace } from "@niwa-labs/sandbox";

import { CANCELLED, permissionAsk } from "./permission.ts";
import { DEEPSEEK_ACP_ARGS, DeepSeekRequestFailed, failureText, openDeepSeek, rejectionText } from "./protocol.ts";
import type { DeepSeekConnection, DeepSeekTurnOutcome } from "./protocol.ts";
import { DSH_BIN_ENV, dshHome } from "./profile.ts";
import {
  CANCEL_GRACE_MS, PROMPT_WRITE_CONFIRM_MS, SESSION_CLOSE_TIMEOUT_MS, SESSION_STOP_GRACE_MS,
} from "./timeouts.ts";

/**
 * The working modes a DeepSeek session can be started in.
 *
 * `ask` is the only one: the harness of DeepSeek pins its own sandbox mode and its own approval
 * policy (`DSH_PERMISSION_MODE`), and the mode of a session is not a parameter its ACP bridge
 * takes. The modes of niwa that mean "work freely" and "full access" are therefore refused by
 * name, before a session is started.
 */
export const DEEPSEEK_MODES = ["ask"] as const;

export const DEEPSEEK_LAUNCH: LaunchCapabilities = { model: true, effort: [], modes: [...DEEPSEEK_MODES] };

/** The tool modes DeepSeek can hold a session to, beyond `all`: none. */
export const DEEPSEEK_TOOLS = { niwaOnly: false, allow: false };

/** The reply to a permission request of the agent that ends without an answer. */
const CANCELLED_REPLY = { outcome: CANCELLED };

export interface DeepSeekControlOptions {
  readonly program?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly callTimeoutMs?: number;
  readonly turnTimeoutMs?: number;
  readonly cancelGraceMs?: number;
  readonly stopGraceMs?: number;
}

export type DeepSeekSessionControl = SessionControl & {
  close(id: SessionId): Promise<void>;
  dispose(): Promise<void>;
};

interface Turn {
  readonly number: number;
  readonly text: string;
  done?: Promise<boolean>;
}

type Listener = (event?: LifeEvent) => void;

class Session {
  readonly queue: Turn[] = [];
  readonly pending = new Map<AgentRequest["id"], AbortController>();
  readonly listeners = new Set<Listener>();
  early: LifeEvent[] | undefined = [];
  lastTurn = 0;
  active?: Turn;
  closing?: Promise<void>;
  ended = false;

  constructor(readonly wire: DeepSeekConnection, public reverse?: ReverseHandler) {}

  emit(event: LifeEvent): void {
    if (this.early && event.kind !== "activity") {
      this.early.push(event);
      if (this.early.length > 64) this.early.shift();
    }
    for (const listener of this.listeners) listener(event);
  }

  cancelPermissions(): void {
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear();
  }

  finish(): void {
    this.ended = true;
    for (const listener of this.listeners) listener();
  }
}

function beforeDeadline<T>(work: Promise<T>, ms: number, orElse: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    work,
    new Promise<T>((complete, reject) => {
      timer = setTimeout(() => {
        try { complete(orElse()); } catch (error) { reject(error); }
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export function deepseekProgram(
  instance: Pick<Harness, "binary">,
  options?: DeepSeekControlOptions,
): [string, ...string[]] {
  const binary = instance.binary?.path ?? (process.env[DSH_BIN_ENV]?.trim() || "dsh");
  const [program = binary, ...args] = options?.program ?? [binary, ...DEEPSEEK_ACP_ARGS];
  return [program, ...args];
}

export function deepseekControl(
  instance: Pick<Harness, "id" | "home" | "binary" | "model">,
  options: DeepSeekControlOptions = {},
): DeepSeekSessionControl {
  const harness = instance.id;
  const [binary, ...args] = deepseekProgram(instance, options);
  const transportOptions = {
    harness, binary, args, home: dshHome(instance.home), env: options.env,
    callTimeoutMs: options.callTimeoutMs, stopGraceMs: options.stopGraceMs ?? SESSION_STOP_GRACE_MS,
    closeTimeoutMs: options.callTimeoutMs ?? SESSION_CLOSE_TIMEOUT_MS,
  };
  const sessions = new Map<string, Session>();
  const remembered = new Map<string, { cwd: string; model?: string }>();
  const launching = new Set<Promise<Session>>();
  const resuming = new Map<string, Promise<void>>();
  let disposed = false;

  const unavailable = (ability: string, detail: string) => new Unavailable(harness, "control", ability, detail);
  const unsupported = (ability: string, detail: string) => new Unsupported(harness, "control", ability, detail);

  function validate(ability: string, plan: Pick<ResumeOptions, "tools" | "mode" | "visible" | "blocks">, effort?: string): void {
    if (disposed) throw unavailable(ability, "the control side is closed");
    requireTools(harness, DEEPSEEK_TOOLS, plan.tools);
    requireLaunch(harness, DEEPSEEK_LAUNCH, { mode: plan.mode, effort });
    if (plan.visible?.disabledTools?.length) throw unsupported(ability, "DeepSeek cannot disable individual tools");
    if (plan.blocks && Object.keys(plan.blocks).some((name) => name !== "deepseek")) {
      throw unsupported(ability, "DeepSeek accepts only its own options block");
    }
  }

  async function answerPermission(session: Session, request: AgentRequest): Promise<void> {
    const { id, method, params } = request;
    const { wire } = session;
    if (method !== "session/request_permission") {
      wire.refuse(id, -32601, "method not supported");
      return;
    }
    if (
      wire.nativeId === "" || !params || typeof params !== "object" ||
      !("sessionId" in params) || params.sessionId !== wire.nativeId ||
      !session.active || session.closing || !session.reverse || session.pending.has(id)
    ) {
      wire.reply(id, CANCELLED_REPLY);
      return;
    }
    const controller = new AbortController();
    session.pending.set(id, controller);
    const cancel = () => wire.reply(id, CANCELLED_REPLY);
    controller.signal.addEventListener("abort", cancel, { once: true });
    try {
      const ask = permissionAsk(params);
      const answer = await session.reverse(sessionId(harness, wire.nativeId), {
        question: ask.question, raw: { method, params }, signal: controller.signal,
      });
      if (!controller.signal.aborted) {
        wire.reply(id, "cancelled" in answer ? CANCELLED_REPLY : { outcome: ask.outcomeOf(answer) });
      }
    } catch {
      if (!controller.signal.aborted) cancel();
    } finally {
      controller.signal.removeEventListener("abort", cancel);
      if (session.pending.get(id) === controller) session.pending.delete(id);
    }
  }

  function onUpdate(session: Session, notification: AgentNotification): void {
    const params = notification.params;
    if (!params || typeof params !== "object") return;
    if (notification.method === "$/cancel_request" && "requestId" in params) {
      const id = params.requestId;
      if (typeof id === "string" || typeof id === "number") session.pending.get(id)?.abort();
    }
    if (notification.method === "session/update" && session.active) {
      session.emit({ kind: "activity", at: Date.now(), detail: "DeepSeek session update" });
    }
  }

  function closeSession(session: Session, lost = false): Promise<void> {
    if (session.closing) return session.closing;
    // Mark the slot before cancelling requests, which can synchronously write to the transport.
    session.closing = Promise.resolve().then(async () => {
      session.cancelPermissions();
      for (const turn of session.queue.splice(0)) session.emit({ kind: "turn-discarded", turn: turn.number });
      if (lost) await session.wire.stop();
      else await session.wire.close();
      await session.active?.done;
      session.finish();
      if (!session.early?.length) forgetClosed(session);
    });
    return session.closing;
  }

  function forgetClosed(session: Session): void {
    if (sessions.get(session.wire.nativeId) === session) sessions.delete(session.wire.nativeId);
  }

  async function open(ability: string, cwd: string, plan: Pick<ResumeOptions, "env" | "box" | "posture" | "servers" | "reverse">, model?: string, native?: string): Promise<Session> {
    const opening = (async () => {
      let session: Session | undefined;
      try {
        const wire = await openDeepSeek({
          ...transportOptions, cwd, sessionEnv: plan.env, box: plan.box, posture: plan.posture,
          onRequest: (request) => { if (session) void answerPermission(session, request); },
          onUpdate: (notification) => { if (session) onUpdate(session, notification); },
          onEnd: () => { if (session) void closeSession(session, true); },
        });
        session = new Session(wire, plan.reverse);
        await wire.initialize();
        if (native === undefined) await wire.create(plan.servers);
        else await wire.resume(native, plan.servers);
        const runningModel = await wire.setModel(model);
        if (disposed || wire.ended) throw unavailable(ability, "the ACP connection closed during setup");
        const previous = sessions.get(wire.nativeId);
        if (previous && !previous.ended) throw unavailable(ability, "DeepSeek returned an already active session ID");
        sessions.set(wire.nativeId, session);
        remembered.set(wire.nativeId, { cwd, model: runningModel });
        if (runningModel) session.emit({ kind: "model", model: modelName(runningModel) });
        return session;
      } catch (error) {
        if (session) await closeSession(session);
        // The prompt goes only after the handshake: a handshake that failed never took the input.
        if (error instanceof DeepSeekRequestFailed) {
          throw inputFailure(harness, ability, "unsent", error.message, error.stderr === undefined ? {} : { stderr: error.stderr });
        }
        if (error instanceof Unavailable) throw error;
        throw unavailable(ability, error instanceof Error ? error.message : "could not start DeepSeek ACP");
      }
    })();
    launching.add(opening);
    try { return await opening; } finally { launching.delete(opening); }
  }

  function run(session: Session, turn: Turn): Promise<void> {
    session.active = turn;
    session.emit({ kind: "turn-started", turn: turn.number, at: Date.now() });
    let take!: () => void;
    const written = new Promise<void>((confirm) => { take = confirm; });
    const result = session.wire.prompt(turn.text, {
      onWritten: take, timeoutMs: options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS,
    });
    turn.done = result.then(({ outcome, stopReason, text }) => {
      const lost = !outcome.ok && outcome.code === undefined;
      if (lost) void closeSession(session, true);
      const completed = outcome.ok && stopReason === "end_turn";
      const diagnostic = outcome.ok
        ? stopReason === "cancelled" ? "DeepSeek cancelled the turn" : `DeepSeek stopped the turn: ${stopReason ?? "unknown"}`
        : outcome.code !== undefined
          ? rejectionText("the prompt", outcome.code, { error: outcome.error, data: outcome.data, stderr: session.wire.stderr })
          : failureText(outcome.timedOut ? "DeepSeek did not finish the turn in time" : "The ACP connection closed during prompt delivery",
            { error: outcome.error, stderr: session.wire.stderr });
      session.cancelPermissions();
      const turnOutcome = completed ? "completed" : lost && !outcome.ok && outcome.dispatch === "uncertain" ? "unknown" : "failed";
      const failure = turnOutcome === "failed" ? (outcome.ok ? acpStopFailure(stopReason) : acpRpcFailure(outcome)) : undefined;
      session.emit({
        kind: "turn-ended", turn: turn.number, at: Date.now(),
        outcome: turnOutcome,
        ...(text || completed ? { answer: text } : {}),
        ...(completed ? {} : { diagnostic, ...(session.wire.stderr ? { stderr: session.wire.stderr } : {}) }),
        ...(failure === undefined ? {} : { failure }),
      });
      session.active = undefined;
      const next = session.closing ? undefined : session.queue.shift();
      if (next) void run(session, next).catch(() => undefined);
      return outcome.ok && stopReason === "cancelled";
    });
    return beforeDeadline(Promise.race([written, result.then(confirmDelivery)]), options.callTimeoutMs ?? PROMPT_WRITE_CONFIRM_MS, () => {
      void closeSession(session, true);
      throw inputFailure(harness, "send", "uncertain", "DeepSeek did not confirm the prompt write");
    });
  }

  function confirmDelivery(result: DeepSeekTurnOutcome): void {
    if (result.outcome.ok) return;
    const { code, dispatch, error, data } = result.outcome;
    throw inputFailure(harness, "send", dispatch, code === undefined
      ? "the prompt write was not confirmed" : rejectionText("the prompt", code, { error, data }));
  }

  async function deliver(session: Session, text: string): Promise<DeliveryReceipt> {
    if (session.closing || session.wire.ended) throw new InputNotSent(harness, "send", "the ACP connection is closed");
    const turn = { number: ++session.lastTurn, text };
    const at = Date.now();
    if (session.active) {
      session.queue.push(turn);
      return { status: "queued", turn: turn.number, at };
    }
    await run(session, turn);
    return { status: "started", turn: turn.number, at };
  }

  return {
    async start(plan: StartOptions) {
      validate("start", plan, plan.effort);
      const session = await open("start", realPlace(plan.cwd ?? process.cwd()), plan, plan.model ?? instance.model);
      const id = sessionId(harness, session.wire.nativeId);
      try { await plan.named?.(id); } catch (error) {
        await closeSession(session);
        throw error;
      }
      const text = plan.prompt.sections.map(({ text }) => text).join("\n\n");
      try {
        const first = text.trim() ? await deliver(session, text) : undefined;
        return { session: id, mode: "ask", ...(first ? { first } : {}) };
      } catch (error) {
        await closeSession(session);
        forgetClosed(session);
        throw error;
      }
    },

    async resume(id, plan = {}) {
      validate("resume", plan);
      // Each caller's explicit prompt belongs to its own resume invocation.
      while (resuming.has(id.native)) await resuming.get(id.native);
      if (disposed) throw unavailable("resume", "the control side is closed");
      const work = (async () => {
        let session = sessions.get(id.native);
        if (session?.closing) await session.closing;
        if (session && !session.ended) {
          if (plan.box) throw unsupported("resume", LIVE_PROCESS_REFUSAL);
          if (plan.reverse) session.reverse = plan.reverse;
        } else {
          const former = remembered.get(id.native);
          const cwd = plan.cwd === undefined ? former?.cwd : realPlace(plan.cwd);
          if (!cwd || (former && cwd !== former.cwd)) throw unavailable("resume", "DeepSeek requires the original working directory");
          session = await open("resume", cwd, plan, plan.model ?? former?.model ?? instance.model, id.native);
        }
        const text = plan.prompt?.sections.map(({ text }) => text).join("\n\n");
        if (text?.trim()) await deliver(session, text);
      })();
      resuming.set(id.native, work);
      try { await work; } finally { resuming.delete(id.native); }
    },

    async send(id, message, plan) {
      if (plan?.into === "turn") throw unsupported("send", "DeepSeek cannot insert a prompt into a running turn");
      const session = sessions.get(id.native);
      if (!session) throw new InputNotSent(harness, "send", "there is no live DeepSeek session");
      return deliver(session, message);
    },

    async interrupt(id) {
      const session = sessions.get(id.native);
      const turn = session?.active;
      if (!session || session.closing || !turn?.done) throw unavailable("interrupt", "there is no running turn");
      session.wire.cancel();
      session.cancelPermissions();
      const cancelled = await beforeDeadline(turn.done, options.cancelGraceMs ?? CANCEL_GRACE_MS, () => {
        void closeSession(session, true);
        return false;
      });
      if (!cancelled) throw unavailable("interrupt", "DeepSeek did not confirm the cancel");
    },

    async ask() {
      throw unsupported(
        "ask",
        "DeepSeek has no structured output: niwa asks a DeepSeek session through a request, which the session answers with niwa's `submit-answer` action",
      );
    },

    async *life(id) {
      const session = sessions.get(id.native);
      if (!session) throw unavailable("life", "there is no DeepSeek session");
      const queue = session.early ?? [];
      session.early = undefined;
      let done = session.ended;
      let wake: (() => void) | undefined;
      const listener: Listener = (event) => {
        if (event) queue.push(event);
        else done = true;
        wake?.();
      };
      session.listeners.add(listener);
      try {
        for (;;) {
          const event = queue.shift();
          if (event) yield event;
          else if (done) return;
          else await new Promise<void>((complete) => { wake = complete; });
        }
      } finally {
        session.listeners.delete(listener);
        if (session.ended) forgetClosed(session);
      }
    },

    async state(id) {
      const session = sessions.get(id.native);
      if (!session || session.closing || session.wire.ended) return "unknown";
      return session.active ? "running" : "idle";
    },

    async close(id) {
      await resuming.get(id.native)?.catch(() => undefined);
      const session = sessions.get(id.native);
      if (session) {
        await closeSession(session);
        forgetClosed(session);
      }
    },

    async dispose() {
      disposed = true;
      await Promise.allSettled(launching);
      await Promise.all([...sessions.values()].map((session) => closeSession(session)));
      sessions.clear();
      remembered.clear();
    },
  };
}
