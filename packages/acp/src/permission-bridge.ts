/**
 * Reusable `session/request_permission` ↔ `ReverseHandler` bridge for ACP harnesses.
 *
 * Encapsulates:
 * - parsing `session/request_permission` params into a Niwa permission `Question` (offering only
 *   once-only options so Niwa owns durable grants) and encoding the answer back as standard ACP
 *   `{ outcome: { outcome: "selected", optionId } }` or `{ outcome: { outcome: "cancelled" } }`;
 * - non-interactive policy modes (`"allow"`, `"deny"`, or a custom async/sync policy function that
 *   fails closed on throw);
 * - per-request and per-tool-call cancellation (`$/cancel_request`, turn cancel, or session stop)
 *   with immediate single-shot cancellation replies even if an external handler ignores `signal`.
 */

import { z } from "zod";

import { OptionIdSchema, pickedOptions, stableJson } from "@niwa-labs/core";
import type { Answer, Question, QuestionOption } from "@niwa-labs/core";
import type { ReverseHandler, SessionId } from "@niwa-labs/harness";

import type { AgentRequest, RequestId } from "./client.ts";

/** Standard ACP `session/request_permission` outcome. */
export type AcpPermissionOutcome =
  | { readonly outcome: "selected"; readonly optionId: string }
  | { readonly outcome: "cancelled" };

/** Standard ACP `session/request_permission` JSON-RPC response payload. */
export interface AcpPermissionReply {
  readonly outcome: AcpPermissionOutcome;
}

/** Singleton cancelled outcome. */
export const ACP_PERMISSION_CANCELLED: AcpPermissionOutcome = { outcome: "cancelled" };

/** Build a standard ACP permission reply envelope. */
export function acpPermissionReply(outcome: AcpPermissionOutcome): AcpPermissionReply {
  return { outcome };
}

/** One permission option offered by the agent. */
export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name?: string;
  readonly kind?: string;
}

/** Supplemental tool-call metadata remembered from earlier `session/update` notifications. */
export interface AcpToolCallInfo {
  readonly title?: string;
  readonly name?: string;
  readonly kind?: string;
  readonly rawInput?: unknown;
  readonly locations?: ReadonlyArray<{ readonly path: string }>;
}

/** Parsed view of a `session/request_permission` request passed to a custom policy function. */
export interface AcpPermissionRequest {
  readonly requestId: RequestId;
  readonly sessionId?: string;
  readonly tool: string;
  readonly toolCallId?: string;
  readonly title?: string;
  readonly kind?: string;
  readonly input: unknown;
  readonly locations: readonly string[];
  readonly options: readonly AcpPermissionOption[];
  readonly raw: unknown;
}

/** Decision returned by a custom permission policy function. */
export type AcpPermissionDecision =
  | { readonly behavior: "allow"; readonly optionId?: string }
  | { readonly behavior: "deny"; readonly optionId?: string; readonly message?: string };

/** Policy used when no interactive `ReverseHandler` is installed. */
export type AcpPermissionPolicy =
  | "allow"
  | "deny"
  | ((request: AcpPermissionRequest, signal: AbortSignal) => Promise<AcpPermissionDecision> | AcpPermissionDecision);

/** A permission request translated to a Niwa `Question`, paired with its ACP outcome encoder. */
export interface AcpPermissionAsk {
  readonly question: Question;
  readonly outcomeOf: (answer: Answer) => AcpPermissionOutcome;
}

/** Configuration for {@link AcpPermissionBridge}. */
export interface AcpPermissionBridgeOptions {
  /** Fallback policy when no interactive `reverse` handler is configured. Default: `"deny"`. */
  readonly policy?: AcpPermissionPolicy;
  /** Optional interactive reverse handler (can also be updated at runtime via `setReverse`). */
  readonly reverse?: ReverseHandler;
  /** Supplies the Niwa `SessionId` passed to `reverse(sessionId, request)`. */
  readonly sessionId?: () => SessionId | undefined;
  /** Optional native session id guard; requests carrying a different `sessionId` are cancelled. */
  readonly expectedSessionId?: () => string | undefined;
  /** Optional reply sink invoked at most once per request (immediately on abort or completion). */
  readonly reply?: (id: RequestId, result: AcpPermissionReply) => void;
  /** Optional enrichment callback supplying metadata remembered from earlier `tool_call` updates. */
  readonly enrich?: (toolCallId: string) => AcpToolCallInfo | undefined;
  /** Optional custom `AcpPermissionAsk` builder (defaults to {@link acpPermissionAsk}). */
  readonly buildAsk?: (params: unknown) => AcpPermissionAsk;
}

/** Per-call overrides for {@link AcpPermissionBridge.handle}. */
export interface AcpPermissionHandleOptions {
  readonly reverse?: ReverseHandler;
  readonly sessionId?: SessionId;
  readonly reply?: (id: RequestId, result: AcpPermissionReply) => void;
}

const DETAIL_CHARS = 500;
const REJECT_ONLY: QuestionOption = {
  id: OptionIdSchema.parse("cancel"),
  label: "Cancel",
  flavor: "reject_once",
};

const OfferedOptionSchema = z.object({
  optionId: z.string().min(1),
  name: z.string().optional(),
  kind: z.string().optional(),
});

const ToolCallSchema = z.object({
  toolCallId: z.string().optional(),
  title: z.string().optional(),
  name: z.string().min(1).optional(),
  kind: z.string().min(1).optional(),
  rawInput: z.unknown().optional(),
  locations: z.array(z.object({ path: z.string() })).optional(),
});

const PermissionParamsSchema = z.object({
  sessionId: z.string().optional(),
  toolCall: ToolCallSchema.catch({}).default({}),
  options: z.array(z.unknown()).default([]),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePermissionParams(params: unknown, enrich?: (toolCallId: string) => AcpToolCallInfo | undefined) {
  const parsed = PermissionParamsSchema.safeParse(params);
  const base = parsed.success ? parsed.data : { sessionId: undefined, toolCall: {}, options: [] };
  const offered: AcpPermissionOption[] = base.options.flatMap((entry) => {
    const option = OfferedOptionSchema.safeParse(entry);
    return option.success ? [option.data] : [];
  });
  const callId = base.toolCall.toolCallId;
  const known = callId !== undefined && callId !== "" ? enrich?.(callId) : undefined;
  const toolCall: z.output<typeof ToolCallSchema> = known === undefined
    ? base.toolCall
    : {
        ...base.toolCall,
        title: base.toolCall.title ?? known.title,
        name: base.toolCall.name ?? known.name ?? known.title,
        kind: base.toolCall.kind ?? known.kind,
        rawInput: base.toolCall.rawInput !== undefined ? base.toolCall.rawInput : known.rawInput,
        locations: base.toolCall.locations ?? (known.locations ? [...known.locations] : undefined),
      };

  const enrichedParams = known === undefined
    ? params
    : isRecord(params)
      ? {
          ...params,
          toolCall: {
            ...(isRecord(params["toolCall"]) ? params["toolCall"] : {}),
            ...(toolCall.title === undefined ? {} : { title: toolCall.title }),
            ...(toolCall.name === undefined ? {} : { name: toolCall.name }),
            ...(toolCall.kind === undefined ? {} : { kind: toolCall.kind }),
            ...(toolCall.rawInput === undefined ? {} : { rawInput: toolCall.rawInput }),
            ...(toolCall.locations === undefined ? {} : { locations: toolCall.locations }),
          },
        }
      : { toolCall, options: offered };

  return { sessionId: base.sessionId, toolCall, offered, enrichedParams };
}

/**
 * Pick an offered option matching `behavior` (`"allow"` or `"deny"`), optionally preferring
 * `preferredId`. Only returns an `optionId` actually offered by the agent; returns `undefined`
 * when no matching option exists (which callers encode as `{ outcome: "cancelled" }`).
 */
export function pickPermissionOption(
  options: readonly AcpPermissionOption[],
  behavior: "allow" | "deny",
  preferredId?: string,
): string | undefined {
  if (preferredId !== undefined) {
    return options.find((option) => option.optionId === preferredId)?.optionId;
  }
  if (behavior === "allow") {
    return (
      options.find((option) => option.kind === "allow_once")?.optionId ??
      options.find((option) => option.kind !== "allow_always" && option.kind?.startsWith("allow"))?.optionId ??
      options.find(
        (option) =>
          option.kind !== "allow_always" &&
          option.optionId.startsWith("allow") &&
          !option.optionId.includes("always"),
      )?.optionId
    );
  }
  return (
    options.find((option) => option.kind === "reject_once")?.optionId ??
    options.find((option) => option.kind?.startsWith("reject"))?.optionId ??
    options.find((option) => option.optionId.startsWith("reject") || option.optionId.startsWith("deny"))?.optionId
  );
}

/**
 * Convert standard ACP `session/request_permission` params into a Niwa permission `Question` and
 * an encoder that maps the resulting `Answer` back into an {@link AcpPermissionOutcome}.
 *
 * Only once-only options (`allow_once`, `reject_once`) are exposed so Niwa manages persistent
 * grants itself and never selects `allow_always` or `reject_always` on the harness.
 */
export function acpPermissionAsk(params: unknown): AcpPermissionAsk {
  const { toolCall, offered } = parsePermissionParams(params);
  const title = toolCall.title ?? toolCall.name ?? "a tool";
  const once: QuestionOption[] = offered.flatMap((option) =>
    option.kind === "allow_once" || option.kind === "reject_once"
      ? [{ id: OptionIdSchema.parse(option.optionId), label: option.name ?? option.kind, flavor: option.kind }]
      : [],
  );
  const paths = toolCall.locations?.map((location) => location.path) ?? [];
  const question: Question = {
    kind: "permission",
    title,
    ...(toolCall.rawInput === undefined ? {} : { detail: stableJson(toolCall.rawInput).slice(0, DETAIL_CHARS) }),
    options: once.length === 0 ? [REJECT_ONLY] : once,
    subject: {
      ...(toolCall.name === undefined ? {} : { tool: toolCall.name }),
      kind: toolCall.kind ?? "other",
      target: paths.length > 0 ? paths.join("\n") : toolCall.rawInput === undefined ? title : stableJson(toolCall.rawInput),
    },
  };
  return {
    question,
    outcomeOf: (answer) => {
      if ("cancelled" in answer) return ACP_PERMISSION_CANCELLED;
      const picks = pickedOptions(question, answer);
      const picked = picks.length === 1 ? picks[0] : undefined;
      if (picked === undefined || !once.some((option) => option.id === picked.id)) {
        return ACP_PERMISSION_CANCELLED;
      }
      return { outcome: "selected", optionId: picked.id };
    },
  };
}

interface PendingPermission {
  readonly requestId: RequestId;
  readonly toolCallId: string | undefined;
  readonly controller: AbortController;
}

/**
 * Stateful per-session bridge handling `session/request_permission` requests through either an
 * interactive `ReverseHandler` or a policy (`"allow"`, `"deny"`, or custom function), with full
 * abort/cancellation lifecycle tracking.
 */
export class AcpPermissionBridge {
  #policy: AcpPermissionPolicy;
  #reverse: ReverseHandler | undefined;
  readonly #sessionId: (() => SessionId | undefined) | undefined;
  readonly #expectedSessionId: (() => string | undefined) | undefined;
  readonly #reply: ((id: RequestId, result: AcpPermissionReply) => void) | undefined;
  readonly #enrich: ((toolCallId: string) => AcpToolCallInfo | undefined) | undefined;
  readonly #buildAsk: (params: unknown) => AcpPermissionAsk;
  readonly #pending = new Map<RequestId, PendingPermission>();
  #disposed = false;

  constructor(options: AcpPermissionBridgeOptions = {}) {
    this.#policy = options.policy ?? "deny";
    this.#reverse = options.reverse;
    this.#sessionId = options.sessionId;
    this.#expectedSessionId = options.expectedSessionId;
    this.#reply = options.reply;
    this.#enrich = options.enrich;
    this.#buildAsk = options.buildAsk ?? acpPermissionAsk;
  }

  /** Number of permission requests currently awaiting a decision. */
  get pending(): number {
    return this.#pending.size;
  }

  /** Whether {@link dispose} has been called on this bridge. */
  get disposed(): boolean {
    return this.#disposed;
  }

  /** Replace or clear the interactive `ReverseHandler` (for example on warm resume). */
  setReverse(reverse: ReverseHandler | undefined): void {
    this.#reverse = reverse;
  }

  /** Replace the non-interactive fallback policy. */
  setPolicy(policy: AcpPermissionPolicy): void {
    this.#policy = policy;
  }

  /**
   * Handle one `session/request_permission` request and return its ACP reply.
   *
   * When a `reply` sink is configured (in constructor options or `overrides`), the reply is also
   * written to that sink at most once — immediately when aborted or as soon as a decision arrives.
   */
  async handle(request: AgentRequest, overrides: AcpPermissionHandleOptions = {}): Promise<AcpPermissionReply> {
    const replySink = overrides.reply ?? this.#reply;
    let replied = false;
    const finish = (outcome: AcpPermissionOutcome): AcpPermissionReply => {
      const envelope = acpPermissionReply(outcome);
      if (!replied) {
        replied = true;
        replySink?.(request.id, envelope);
      }
      return envelope;
    };

    if (this.#disposed || this.#pending.has(request.id)) {
      return finish(ACP_PERMISSION_CANCELLED);
    }

    const { sessionId, toolCall, offered, enrichedParams } = parsePermissionParams(request.params, this.#enrich);
    const expected = this.#expectedSessionId?.();
    if (expected !== undefined && expected !== "" && sessionId !== expected) {
      return finish(ACP_PERMISSION_CANCELLED);
    }

    const controller = new AbortController();
    const entry: PendingPermission = {
      requestId: request.id,
      toolCallId: toolCall.toolCallId,
      controller,
    };
    this.#pending.set(request.id, entry);

    let onAbortResolve!: (reply: AcpPermissionReply) => void;
    const aborted = new Promise<AcpPermissionReply>((resolve) => {
      onAbortResolve = resolve;
    });
    const onAbort = (): void => {
      onAbortResolve(finish(ACP_PERMISSION_CANCELLED));
    };
    controller.signal.addEventListener("abort", onAbort, { once: true });

    const reverse = overrides.reverse ?? this.#reverse;
    const sid = overrides.sessionId ?? this.#sessionId?.();

    const evaluate = async (): Promise<AcpPermissionReply> => {
      if (reverse !== undefined && sid !== undefined) {
        try {
          const ask = this.#buildAsk(enrichedParams);
          const answer = await reverse(sid, {
            question: ask.question,
            raw: { method: request.method, params: request.params },
            signal: controller.signal,
          });
          if (controller.signal.aborted) return finish(ACP_PERMISSION_CANCELLED);
          return finish("cancelled" in answer ? ACP_PERMISSION_CANCELLED : ask.outcomeOf(answer));
        } catch {
          return finish(ACP_PERMISSION_CANCELLED);
        }
      }

      const policy = this.#policy;
      let decision: AcpPermissionDecision;
      if (policy === "allow") {
        decision = { behavior: "allow" };
      } else if (policy === "deny") {
        decision = { behavior: "deny" };
      } else {
        const parsedRequest: AcpPermissionRequest = {
          requestId: request.id,
          ...(sessionId === undefined ? {} : { sessionId }),
          tool: toolCall.title ?? toolCall.name ?? "",
          ...(toolCall.toolCallId === undefined ? {} : { toolCallId: toolCall.toolCallId }),
          ...(toolCall.title === undefined ? {} : { title: toolCall.title }),
          ...(toolCall.kind === undefined ? {} : { kind: toolCall.kind }),
          input: toolCall.rawInput,
          locations: toolCall.locations?.map((location) => location.path) ?? [],
          options: offered,
          raw: request.params,
        };
        try {
          decision = await policy(parsedRequest, controller.signal);
        } catch {
          decision = { behavior: "deny" };
        }
      }

      if (controller.signal.aborted) return finish(ACP_PERMISSION_CANCELLED);
      const picked = pickPermissionOption(offered, decision.behavior, decision.optionId);
      return finish(picked === undefined ? ACP_PERMISSION_CANCELLED : { outcome: "selected", optionId: picked });
    };

    try {
      const work = evaluate();
      // Consume late settlement when `aborted` wins the race so a stalled handler never rejects unhandled.
      work.catch(() => undefined);
      return await Promise.race([work, aborted]);
    } finally {
      controller.signal.removeEventListener("abort", onAbort);
      if (this.#pending.get(request.id) === entry) {
        this.#pending.delete(request.id);
      }
    }
  }

  /** Cancel one pending permission request by its JSON-RPC `requestId` (e.g. on `$/cancel_request`). */
  cancel(requestId: RequestId): boolean {
    const entry = this.#pending.get(requestId);
    if (entry === undefined) return false;
    this.#pending.delete(requestId);
    entry.controller.abort();
    return true;
  }

  /** Cancel all pending permission requests associated with `toolCallId`. Returns count cancelled. */
  cancelToolCall(toolCallId: string): number {
    let count = 0;
    for (const [id, entry] of [...this.#pending]) {
      if (entry.toolCallId !== toolCallId) continue;
      this.#pending.delete(id);
      entry.controller.abort();
      count += 1;
    }
    return count;
  }

  /** Cancel all pending permission requests (e.g. on turn end or `session/cancel`). Returns count cancelled. */
  cancelAll(): number {
    const entries = [...this.#pending.values()];
    this.#pending.clear();
    for (const entry of entries) entry.controller.abort();
    return entries.length;
  }

  /** Mark the bridge disposed (future requests immediately cancel) and cancel all pending requests. */
  dispose(): number {
    this.#disposed = true;
    return this.cancelAll();
  }
}
