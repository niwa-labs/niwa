/**
 * Scheduled turns: run a freeform or typed agent turn on a fresh, dedicated (KV-backed persistent),
 * or existing target session, with deterministic workflow step keys and clean lifecycle management.
 */

import type {
  BoxItem,
  CallOptions,
  Duration,
  ScriptGoal,
  ScriptGoalCreateOptions,
  ScriptGoalPatchOptions,
  ScriptGoalPrompt,
  ScriptPromptAttachment,
  ScriptRetryEffect,
  ScriptSession,
  ScriptTurn,
  SessionPrompt,
} from "@niwa-labs/script";
import type { z } from "zod";

import { checkKey, rethrowFatal, script } from "./script.ts";
import type { ScriptGlobals } from "./script.ts";

/** Default `kv` namespace used by `{ mode: "dedicated" }` to remember persistent session IDs. */
export const DEFAULT_SCHEDULED_SESSIONS_NAMESPACE = "scheduled-sessions";

/** How a scheduled turn resolves and manages its agent session. */
export type ScheduledSessionMode =
  | { readonly mode: "fresh" }
  | {
      readonly mode: "dedicated";
      readonly sessionKey: string;
      readonly namespace?: string;
      readonly compactBeforeTurn?: boolean;
    }
  | { readonly mode: "target"; readonly sessionId: string };

/** Options shared by freeform and typed `runScheduledTurn` calls. */
export interface ScheduledTurnBaseOptions {
  /** Prompt text or structured prompt sections/attachments delivered to the session. */
  prompt: SessionPrompt;
  /** Session lifecycle strategy: fresh, persistent dedicated (via `kv`), or existing target session. */
  session: ScheduledSessionMode;
  /** Harness installation ID (required when starting a new session unless `harness.list` provides a default). */
  harness?: string;
  model?: string;
  effort?: string;
  mode?: "ask" | "auto" | "full";
  cwd?: string;
  tools?: "all" | "niwa-only" | { allow: readonly string[] };
  visible?: string[];
  box?: false | "harness" | { allow: BoxItem[] } | { only: BoxItem[] };
  key?: string;
  label?: string;
  /** Keep a `{ mode: "fresh" }` session open after the turn instead of ending it. */
  keepOpen?: boolean;
  /** Operator-owned Session Goal attached when a fresh session is started. */
  goal?: ScriptGoalPrompt;
}

/** Result of a freeform scheduled turn (no forced JSON wrapper). */
export type ScheduledFreeformTurnResult = {
  readonly session: string;
  readonly mode: ScheduledSessionMode["mode"];
  readonly reused: boolean;
  readonly answer: string;
};

/** Result of a typed scheduled turn validated against a caller-supplied Zod schema. */
export type ScheduledTypedTurnResult<T> = {
  readonly session: string;
  readonly mode: ScheduledSessionMode["mode"];
  readonly reused: boolean;
  readonly output: T;
};

/** Options accepted by `resolveScheduledSession` for multi-turn workflows. */
export type ResolveScheduledSessionOptions = Omit<ScheduledTurnBaseOptions, "prompt">;

/** Open session handle returned by `resolveScheduledSession`. */
export interface ResolvedScheduledSession {
  /** Open `ScriptSession` handle usable across multiple turns. */
  readonly session: ScriptSession;
  /** Resolved Niwa session ID (e.g. `s-...`). */
  readonly id: string;
  /** Which session lifecycle mode produced this session. */
  readonly mode: ScheduledSessionMode["mode"];
  /** True when an existing session was reused (dedicated hit or target), false when freshly started. */
  readonly reused: boolean;
  /** Disposes only `{ mode: "fresh" }` sessions (unless `keepOpen: true`); never closes dedicated/target sessions. */
  [Symbol.asyncDispose](): Promise<void>;
}

type StepOptsFn = (stepName: string) => CallOptions | undefined;

const DURATION_UNITS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

function parseDurationMs(value: Duration): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      throw new TypeError(`duration must be a non-negative finite number, got ${String(value)}`);
    }
    return Math.round(value);
  }
  const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)\s*$/i.exec(value);
  if (!match) {
    throw new TypeError(`invalid duration "${value}": expected milliseconds or "<n>(ms|s|m|h|d)"`);
  }
  const amount = Number(match[1]);
  const unit = DURATION_UNITS[match[2]!.toLowerCase()]!;
  return Math.round(amount * unit);
}

function resolveKey(opts: { key?: string; label?: string }): string | undefined {
  if (opts.key !== undefined && opts.label !== undefined && opts.key !== opts.label) {
    throw new TypeError(`scheduled turn specifies both key "${opts.key}" and label "${opts.label}" with different values`);
  }
  const raw = opts.key ?? opts.label;
  return raw === undefined ? undefined : checkKey(raw, "the key of a scheduled turn");
}

function mergeAttachments(
  fromPrompt: readonly ScriptPromptAttachment[] | undefined,
  fromOpts: readonly ScriptPromptAttachment[] | undefined,
): readonly ScriptPromptAttachment[] | undefined {
  if ((fromPrompt === undefined || fromPrompt.length === 0) && (fromOpts === undefined || fromOpts.length === 0)) {
    return undefined;
  }
  return [...(fromPrompt ?? []), ...(fromOpts ?? [])];
}

function promptMessage(prompt: SessionPrompt): string {
  return typeof prompt === "string" ? prompt : prompt.sections.map((section) => section.text).join("\n\n");
}

function promptForAsk(prompt: SessionPrompt, extra?: readonly ScriptPromptAttachment[]): SessionPrompt {
  const fromPrompt = typeof prompt === "string" ? undefined : prompt.attachments;
  const merged = mergeAttachments(fromPrompt, extra);
  if (typeof prompt === "string") {
    return merged === undefined
      ? prompt
      : { sections: [{ id: "prompt", tier: "volatile", text: prompt }], attachments: merged };
  }
  return merged === undefined ? prompt : { ...prompt, attachments: merged };
}

function answerJsonSchema(g: ScriptGlobals, schema: z.ZodType): Record<string, unknown> {
  return g.z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
}

function extractStoredSessionId(raw: unknown): string | undefined {
  if (raw === null || raw === undefined || typeof raw !== "object") return undefined;
  const entry = (raw as { entry?: unknown }).entry;
  if (entry === null || entry === undefined || typeof entry !== "object") return undefined;
  const value = (entry as { value?: unknown }).value;
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  if (value !== null && typeof value === "object") {
    const nested = (value as { session?: unknown }).session;
    if (typeof nested === "string" && nested.trim().length > 0) return nested.trim();
  }
  return undefined;
}

function sessionAddressOf(id: string, ref: string, fallbackHarness?: string): ScriptSession["address"] {
  const sep = ref.indexOf(" ");
  if (sep > 0) {
    return { kind: "session", harness: ref.slice(0, sep), id: ref.slice(sep + 1) };
  }
  return { kind: "session", harness: fallbackHarness ?? "", id };
}

function makeSessionHandle(params: {
  g: ScriptGlobals;
  id: string;
  ref: string;
  harness?: string;
  autoClose: boolean;
  disposeKey?: string;
}): ScriptSession {
  const { g, id, ref, harness, autoClose, disposeKey } = params;
  let ending: Promise<void> | undefined;
  let previous: Promise<unknown> = Promise.resolve();

  const order = <T>(turn: () => Promise<T>): Promise<T> => {
    if (ending !== undefined) return Promise.reject(new Error("this scheduled session has ended"));
    const next = previous.then(turn, turn);
    previous = next;
    return next;
  };

  const askTurn = (
    prompt: SessionPrompt,
    opts: { schema?: z.ZodType; key?: string; label?: string; attachments?: readonly ScriptPromptAttachment[] } = {},
  ) =>
    order(async () => {
      const schema = opts.schema ?? g.z.object({ answer: g.z.string() });
      const callOpts: CallOptions | undefined =
        opts.key !== undefined || opts.label !== undefined
          ? { ...(opts.key === undefined ? {} : { key: opts.key }), ...(opts.label === undefined ? {} : { label: opts.label }) }
          : undefined;
      const content = promptForAsk(prompt, opts.attachments);
      const output = (await g.call(
        "session.ask",
        { session: id, prompt: content, schema: answerJsonSchema(g, schema) },
        callOpts,
      )) as { value: unknown };
      return schema.parseAsync(output.value);
    });

  const sendTurn = (
    prompt: SessionPrompt,
    opts: CallOptions & {
      schema?: z.ZodType;
      effects?: readonly ScriptRetryEffect[];
      attachments?: readonly ScriptPromptAttachment[];
    } = {},
  ) =>
    order(async () => {
      const schema = opts.schema;
      const message = promptMessage(prompt);
      const attachments = mergeAttachments(typeof prompt === "string" ? undefined : prompt.attachments, opts.attachments);
      const callOpts: CallOptions | undefined =
        opts.key !== undefined || opts.label !== undefined || opts.reason !== undefined
          ? {
              ...(opts.key === undefined ? {} : { key: opts.key }),
              ...(opts.label === undefined ? {} : { label: opts.label }),
              ...(opts.reason === undefined ? {} : { reason: opts.reason }),
            }
          : undefined;
      const sent = (await g.call(
        "session.turn-send",
        {
          session: id,
          message,
          ...(attachments === undefined ? {} : { attachments }),
          ...(opts.effects === undefined ? {} : { effects: opts.effects }),
          ...(schema === undefined ? {} : { schema: answerJsonSchema(g, schema) }),
        },
        callOpts,
      )) as { handle: { session: string; operation: string; turn?: number } };
      const handle = sent.handle;
      const turnHandle: ScriptTurn<unknown> = {
        ...handle,
        async wait(waitOpts: CallOptions & { timeout?: Duration } = {}) {
          const waitCallOpts: CallOptions | undefined =
            waitOpts.key !== undefined || waitOpts.label !== undefined || waitOpts.reason !== undefined
              ? {
                  ...(waitOpts.key === undefined ? {} : { key: waitOpts.key }),
                  ...(waitOpts.label === undefined ? {} : { label: waitOpts.label }),
                  ...(waitOpts.reason === undefined ? {} : { reason: waitOpts.reason }),
                }
              : undefined;
          const result = (await g.call(
            "session.turn-wait",
            {
              ...handle,
              ...(waitOpts.timeout === undefined ? {} : { timeoutMs: parseDurationMs(waitOpts.timeout) }),
            },
            waitCallOpts,
          )) as
            | { status: "completed"; value: unknown }
            | { status: "handled" | "no-answer" | "invalid-answer" | "timed-out" }
            | { status: "ended"; how: string; diagnostic?: string };
          if (result.status === "completed") {
            if (schema !== undefined) return schema.parseAsync(result.value);
            return typeof result.value === "string" ? result.value : String(result.value ?? "");
          }
          if (schema === undefined && (result.status === "no-answer" || result.status === "handled")) {
            return "";
          }
          const turnLabel = handle.turn === undefined ? "session message" : `session turn ${String(handle.turn)}`;
          if (result.status === "timed-out") {
            const error = new Error(`waiting for ${turnLabel} timed out`);
            error.name = "SessionTurnTimedOut";
            throw error;
          }
          if (result.status === "ended") {
            const diagnostic = result.diagnostic === undefined ? "" : ` (${result.diagnostic})`;
            throw new Error(`${turnLabel}: ${result.how}${diagnostic}`);
          }
          throw new Error(`${turnLabel}: ${result.status}`);
        },
      };
      return turnHandle;
    });

  const endSession = (opts?: CallOptions): Promise<void> => {
    const close = async () => {
      await g.call("session.end", { session: id, reason: "scheduled session ended" }, opts);
    };
    return (ending ??= previous.then(close, close));
  };

  const interruptTurn = (opts?: CallOptions): Promise<{ interrupted: boolean }> =>
    g.call("session.interrupt", { session: id }, opts) as Promise<{ interrupted: boolean }>;

  const compactSession = (
    opts?: CallOptions & { customInstructions?: string },
  ): Promise<{ compacted: boolean; summary?: string; tokensBefore?: number; tokensAfter?: number }> =>
    g.call(
      "session.compact",
      {
        session: id,
        ...(opts?.customInstructions === undefined ? {} : { customInstructions: opts.customInstructions }),
      },
      opts,
    ) as Promise<{ compacted: boolean; summary?: string; tokensBefore?: number; tokensAfter?: number }>;

  const goal: ScriptSession["goal"] = {
    get: (opts?: CallOptions) =>
      g.call("session.goal.get", { session: id }, opts) as Promise<{ goal: ScriptGoal | null }>,
    create: (input: ScriptGoalCreateOptions, opts?: CallOptions) =>
      g.call("session.goal.create", { session: id, ...input }, opts) as Promise<{ goal: ScriptGoal }>,
    patch: (input: ScriptGoalPatchOptions, opts?: CallOptions) =>
      g.call("session.goal.patch", { session: id, ...input }, opts) as Promise<{ goal: ScriptGoal }>,
    clear: (opts?: CallOptions) =>
      g.call("session.goal.clear", { session: id }, opts) as Promise<{ cleared: boolean }>,
  };

  return {
    id,
    ref,
    address: sessionAddressOf(id, ref, harness),
    ask: askTurn as ScriptSession["ask"],
    turn: askTurn as ScriptSession["turn"],
    send: sendTurn as ScriptSession["send"],
    startTurn: sendTurn as ScriptSession["startTurn"],
    interrupt: interruptTurn,
    compact: compactSession,
    goal,
    end: endSession,
    async [Symbol.asyncDispose]() {
      if (!autoClose) return;
      if (ending !== undefined) {
        await ending;
        return;
      }
      await endSession(disposeKey === undefined ? undefined : { key: disposeKey });
    },
  };
}

async function resolveHarness(
  g: ScriptGlobals,
  harness: string | undefined,
  stepOpts: StepOptsFn,
): Promise<string> {
  if (harness !== undefined && harness.trim().length > 0) return harness.trim();
  const listed = (await g.call("harness.list", { limit: 20 }, stepOpts("harness-list"))) as {
    items?: Array<{ name: string; primary?: boolean }>;
  };
  const items = listed?.items ?? [];
  const chosen = items.find((item) => item.primary === true)?.name ?? items[0]?.name;
  if (chosen === undefined) {
    throw new Error("runScheduledTurn: no harness specified and harness.list returned no configured harnesses");
  }
  return chosen;
}

async function startSession(
  g: ScriptGlobals,
  options: ResolveScheduledSessionOptions,
  persistent: boolean,
  stepOpts: StepOptsFn,
): Promise<{ id: string; ref: string; harness: string }> {
  const harness = await resolveHarness(g, options.harness, stepOpts);
  const started = (await g.call(
    "session.start",
    {
      harness,
      prompt: "",
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.effort === undefined ? {} : { effort: options.effort }),
      ...(options.mode === undefined ? {} : { mode: options.mode }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.tools === undefined ? {} : { tools: options.tools }),
      ...(options.visible === undefined ? {} : { visible: { actions: [...options.visible] } }),
      ...(options.box === undefined ? {} : { box: options.box }),
      ...(options.goal === undefined ? {} : { goal: options.goal }),
      ...(persistent ? { persistent: true } : {}),
    },
    stepOpts("start"),
  )) as { session: string; ref?: string };
  return { id: started.session, ref: started.ref ?? `${harness} ${started.session}`, harness };
}

async function resolveCore(
  g: ScriptGlobals,
  options: ResolveScheduledSessionOptions,
  stepOpts: StepOptsFn,
  disposeKey?: string,
): Promise<ResolvedScheduledSession> {
  const spec = options.session;

  if (spec.mode === "fresh") {
    const persistent = options.keepOpen === true;
    const started = await startSession(g, options, persistent, stepOpts);
    const handle = makeSessionHandle({
      g,
      id: started.id,
      ref: started.ref,
      harness: started.harness,
      autoClose: !persistent,
      ...(disposeKey === undefined ? {} : { disposeKey }),
    });
    return {
      session: handle,
      id: started.id,
      mode: "fresh",
      reused: false,
      [Symbol.asyncDispose]: () => handle[Symbol.asyncDispose](),
    };
  }

  if (spec.mode === "dedicated") {
    if (typeof spec.sessionKey !== "string" || spec.sessionKey.trim().length === 0) {
      throw new TypeError('scheduled dedicated session requires a non-empty "sessionKey"');
    }
    const sessionKey = spec.sessionKey.trim();
    const namespace = spec.namespace ?? DEFAULT_SCHEDULED_SESSIONS_NAMESPACE;
    const stored = await g.call("kv.get", { namespace, key: sessionKey }, stepOpts("kv-get"));
    const existingId = extractStoredSessionId(stored);

    if (existingId !== undefined) {
      try {
        const resumed = (await g.call("session.resume", { session: existingId }, stepOpts("resume"))) as {
          resumed?: boolean;
          session?: string;
          ref?: string;
        };
        const id = resumed?.session ?? existingId;
        const ref = resumed?.ref ?? existingId;
        if (spec.compactBeforeTurn === true) {
          try {
            await g.call("session.compact", { session: id }, stepOpts("compact"));
          } catch (error) {
            rethrowFatal(error);
            if (!(error instanceof Error && error.name === "Unsupported")) throw error;
          }
        }
        const handle = makeSessionHandle({
          g,
          id,
          ref,
          ...(options.harness === undefined ? {} : { harness: options.harness }),
          autoClose: false,
        });
        return {
          session: handle,
          id,
          mode: "dedicated",
          reused: true,
          [Symbol.asyncDispose]: () => handle[Symbol.asyncDispose](),
        };
      } catch (error) {
        rethrowFatal(error);
        // Session ended, missing, or no longer resumable: transparently recreate a fresh dedicated session below.
      }
    }

    const started = await startSession(g, options, true, stepOpts);
    await g.call("kv.set", { namespace, key: sessionKey, value: started.id }, stepOpts("kv-set"));
    const handle = makeSessionHandle({
      g,
      id: started.id,
      ref: started.ref,
      harness: started.harness,
      autoClose: false,
    });
    return {
      session: handle,
      id: started.id,
      mode: "dedicated",
      reused: false,
      [Symbol.asyncDispose]: () => handle[Symbol.asyncDispose](),
    };
  }

  if (spec.mode === "target") {
    if (typeof spec.sessionId !== "string" || spec.sessionId.trim().length === 0) {
      throw new TypeError('scheduled target session requires a non-empty "sessionId"');
    }
    const targetId = spec.sessionId.trim();
    let id = targetId;
    let ref = targetId;
    try {
      const resumed = (await g.call("session.resume", { session: targetId }, stepOpts("resume"))) as {
        resumed?: boolean;
        session?: string;
        ref?: string;
      };
      if (typeof resumed?.session === "string" && resumed.session.length > 0) id = resumed.session;
      if (typeof resumed?.ref === "string" && resumed.ref.length > 0) ref = resumed.ref;
    } catch (error) {
      rethrowFatal(error);
      // Harnesses without cold resume support can still accept turns while warm/live.
      if (!(error instanceof Error && error.name === "Unsupported")) throw error;
    }
    const handle = makeSessionHandle({
      g,
      id,
      ref,
      ...(options.harness === undefined ? {} : { harness: options.harness }),
      autoClose: false,
    });
    return {
      session: handle,
      id,
      mode: "target",
      reused: true,
      [Symbol.asyncDispose]: () => handle[Symbol.asyncDispose](),
    };
  }

  throw new TypeError(`unsupported scheduled session mode: ${JSON.stringify(spec)}`);
}

/**
 * Resolve and open a scheduled session handle (`fresh`, `dedicated`, or `target`) for multi-turn
 * workflows. Supports `await using resolved = await resolveScheduledSession(...)`: only `"fresh"`
 * sessions (without `keepOpen: true`) are ended on disposal; `"dedicated"` and `"target"` sessions
 * stay alive across runs.
 */
export async function resolveScheduledSession(
  options: ResolveScheduledSessionOptions,
): Promise<ResolvedScheduledSession> {
  const g = script();
  const prefix = resolveKey(options);
  const stepOpts: StepOptsFn = (name) => (prefix === undefined ? undefined : { key: `${prefix}-${name}` });
  const disposeKey = prefix === undefined ? undefined : `${prefix}-end`;
  return resolveCore(g, options, stepOpts, disposeKey);
}

/**
 * Run a typed scheduled turn validated against a Zod schema, returning strongly typed `output`.
 */
export function runScheduledTurn<S extends z.ZodType>(
  options: ScheduledTurnBaseOptions & { schema: S },
): Promise<ScheduledTypedTurnResult<z.output<S>>>;

/**
 * Run a freeform scheduled turn with no forced JSON wrapper, returning the plain string `answer`.
 */
export function runScheduledTurn(
  options: ScheduledTurnBaseOptions & { schema?: undefined },
): Promise<ScheduledFreeformTurnResult>;

export async function runScheduledTurn<S extends z.ZodType>(
  options: ScheduledTurnBaseOptions & { schema?: S },
): Promise<ScheduledFreeformTurnResult | ScheduledTypedTurnResult<z.output<S>>> {
  const g = script();
  const scopeKey = resolveKey(options);

  const execute = async (
    stepOpts: StepOptsFn,
  ): Promise<ScheduledFreeformTurnResult | ScheduledTypedTurnResult<z.output<S>>> => {
    const resolved = await resolveCore(g, options, stepOpts);
    const shouldClose = options.session.mode === "fresh" && options.keepOpen !== true;
    let succeeded = false;
    try {
      if (options.schema !== undefined) {
        const output = await resolved.session.ask(options.prompt, {
          schema: options.schema,
          ...stepOpts("ask"),
        });
        succeeded = true;
        return {
          session: resolved.id,
          mode: resolved.mode,
          reused: resolved.reused,
          output,
        };
      }
      const turn = await resolved.session.send(options.prompt, stepOpts("send"));
      const answer = await turn.wait(stepOpts("wait"));
      succeeded = true;
      return {
        session: resolved.id,
        mode: resolved.mode,
        reused: resolved.reused,
        answer,
      };
    } finally {
      if (shouldClose) {
        try {
          await resolved.session.end(stepOpts("end"));
        } catch (error) {
          rethrowFatal(error);
          if (succeeded) throw error;
        }
      }
    }
  };

  if (scopeKey !== undefined) {
    return g.scope(scopeKey, undefined, () => execute((name) => ({ key: name })));
  }
  return execute(() => undefined);
}
