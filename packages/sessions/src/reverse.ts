/**
 * Reverse requests, routed.
 *
 * A harness adapter hands over a `Question` and the raw request of its harness, and gets an
 * answer back. This module decides where the answer comes from:
 *
 * 1. a permission the session's grant covers (a `tool:` rule that does not ask), or a tool of niwa's own MCP server
 *    (the server of a session that sees niwa actions: the grant is what shows its tools), is allowed;
 * 2. a permission the starter already answered "allow always" for, in this session, is allowed;
 * 3. everything else is a request to the one who started the session, through `request.ask`.
 *
 * Every question writes `session.reverse.asked` (the question, the raw request, which of the
 * three routes it took) and `session.reverse.answered` (the answer, and who gave it). niwa has no
 * deadline of its own: the request waits for the harness, which cancels it when it stops waiting.
 */

import { randomUUID } from "node:crypto";

import { z } from "zod";

import { AnswerSchema, isToolSubject, match, OptionIdSchema, optionOfFlavor, permissionKey, pickedOptions, QuestionSchema, record, seq, Address } from "@niwa-labs/core";
import type { Answer, Grant, HandlerContext, Question, QuestionOption } from "@niwa-labs/core";
import type { PluginApi } from "@niwa-labs/plugin";
import type { RequestId } from "@niwa-labs/requests/records";
import type { ReverseHandler } from "@niwa-labs/harness";
import {
  QuestionName,
  RequestAnswered,
  RequestCancelledRecord,
  RequestCreated,
  RequestExpiredRecord,
  requestAsk,
  requestCancel,
  requestFind,
} from "@niwa-labs/requests/records";

import { SessionRefSchema, sessionRef } from "./identity.ts";
import type { SessionRef } from "./identity.ts";
import { hydrateRequestAnswered } from "./hydrate.ts";
import { SessionDetached, SessionEnded } from "./records.ts";

/** The id of one reverse request. */
export const ReverseIdSchema = z.string().min(1).brand<"ReverseId">();
export type ReverseId = z.output<typeof ReverseIdSchema>;

/** The name of the question the starter is asked. */
export const REVERSE_QUESTION = "session.reverse";
const QUESTION_NAME = QuestionName.parse(REVERSE_QUESTION);

/** The id of the option niwa adds to a permission, so that the starter may allow it for the rest of the session. */
const ALWAYS_OPTION_ID = OptionIdSchema.parse("niwa.allow_always");

/** Where an answer comes from. */
const ReverseRouteSchema = z.enum(["starter", "grant", "remembered"]);

/** What the harness asked, as it came. */
const RawRequestSchema = z.object({ method: z.string(), params: z.unknown() });

/** A harness asked its client for something: the question, and the harness's own request whole. */
export const SessionReverseAsked = record(
  "session.reverse.asked",
  z.object({
    id: ReverseIdSchema,
    session: SessionRefSchema,
    /** Who answers it: the starter, the session's own grant, or niwa's memory of an "allow always". */
    route: ReverseRouteSchema,
    /** The one who started the session, when it is the one asked. */
    starter: Address,
    /** The question as the starter sees it: a permission carries the option to allow it always. */
    question: QuestionSchema,
    raw: RawRequestSchema,
  }),
);

/** The question was answered, and by whom: the starter, a grant, or the memory of an "allow always"; or it ended with no answer. */
export const SessionReverseAnswered = record(
  "session.reverse.answered",
  z.object({
    id: ReverseIdSchema,
    session: SessionRefSchema,
    by: z.enum(["starter", "grant", "remembered", "cancelled"]),
    /** The answer the adapter was given. */
    answer: AnswerSchema,
    /** For the rest of the session, a permission of this key is allowed: set when the starter said "allow always". */
    always: z.string().optional(),
  }),
);

/** The harness stopped waiting for the answer. */
export const SessionReverseCancelled = record(
  "session.reverse.cancelled",
  z.object({
    id: ReverseIdSchema,
    session: SessionRefSchema,
    starter: Address,
  }),
);

/** The record types of reverse requests. */
export const REVERSE_TYPES = [SessionReverseAsked, SessionReverseAnswered, SessionReverseCancelled] as const;

/** A permission question with the option to allow it for the rest of the session, when it can be allowed at all. */
function withAlways(question: Question): Question {
  if (question.kind !== "permission" || optionOfFlavor(question, "allow_once") === undefined) return question;
  const always: QuestionOption = { id: ALWAYS_OPTION_ID, label: "Allow always (this session)", flavor: "allow_always" };
  const [first, ...rest] = question.options;
  return first === undefined ? question : { ...question, options: [first, ...rest, always] };
}

/**
 * The answer the adapter is given, and what niwa remembers, from what the starter answered.
 *
 * niwa never hands "allow always" to a harness: it answers the option that allows once, and
 * remembers the key.
 */
function settled(asked: Question, answer: Answer): { answer: Answer; always?: string } {
  if (asked.kind !== "permission" || !isToolSubject(asked.subject)) return { answer };
  const picked = pickedOptions(asked, answer)[0];
  const once = optionOfFlavor(asked, "allow_once");
  if (picked?.flavor !== "allow_always" || once === undefined) return { answer };
  return { answer: { ids: [once.id] }, always: permissionKey(asked.subject) };
}

/** Summary of an open `session.reverse` request awaiting an answer for a session. */
export interface OpenReverseRequest {
  readonly id: RequestId;
  readonly question: string;
  readonly title: string;
  readonly kind: Question["kind"];
  readonly to: Address;
}

/** What the plugin gives a session's launch for its reverse requests. */
export interface ReverseRouting {
  /**
   * The handler a control side calls for the reverse requests of a session whose grant is `rules`, started by `starter`.
   * `ownToolPrefix` is what the harness's names of the tools of niwa's own MCP server start with, when the session was
   * given that server: those tools are allowed without asking.
   */
  handlerFor(rules: Grant, starter: Address, ownToolPrefix: string | undefined): ReverseHandler;
  /** Open `session.reverse` requests currently awaiting an answer for `session`. */
  openFor(session: SessionRef): OpenReverseRequest[];
  /** Subscribe to newly opened `session.reverse` requests for `session`; returns an unsubscribe function. */
  onOpen(session: SessionRef, listener: () => void): () => void;
}

/** Install the handlers of reverse requests into the plugin. */
export function installReverse(api: PluginApi): ReverseRouting {
  /** The handlers of this process that wait for an answer, by request: a process that was restarted has none. */
  const waiting = new Map<ReverseId, { session: SessionRef; resolve: (answer: Answer) => void }>();

  /**
   * The request the starter was asked for a reverse question, when there is one: what the handler of
   * the question wrote while it ran on the record of the question. The requests module finds it.
   */
  const requestOf = async (ctx: HandlerContext, reverse: ReverseId): Promise<RequestId | undefined> => {
    const asked = api.journal?.()?.find({ type: SessionReverseAsked.name, field: "id", equals: reverse }).at(0);
    if (asked === undefined) return undefined;
    return (await ctx.call(requestFind, { cause: asked.id, question: QUESTION_NAME })).id;
  };

  /** Is a permission of this key allowed for the rest of the attachment? Only the answers since the last detach or end count. */
  const remembered = (session: SessionRef, key: string): boolean => {
    const journal = api.journal?.();
    if (journal === undefined) return false;
    const bounded = Math.max(
      journal.find({ type: SessionEnded.name, field: "session", equals: session }).at(-1)?.seq ?? seq(0),
      journal.find({ type: SessionDetached.name, field: "session", equals: session }).at(-1)?.seq ?? seq(0),
    );
    return journal
      .find({ type: SessionReverseAnswered.name, field: "session", equals: session })
      .some((stored) => stored.seq > bounded && SessionReverseAnswered.schema.safeParse(stored.data).data?.always === key);
  };

  /** The route that decides a permission without asking anybody, when one does. */
  const decidedWithout = (session: SessionRef, rules: Grant, ownToolPrefix: string | undefined, question: Question): "grant" | "remembered" | undefined => {
    if (question.kind !== "permission" || optionOfFlavor(question, "allow_once") === undefined) return undefined;
    const subject = question.subject;
    if (!isToolSubject(subject)) return undefined;
    if (subject.tool !== undefined) {
      if (ownToolPrefix !== undefined && subject.tool.startsWith(ownToolPrefix)) return "grant";
      const covering = match(rules, "tool", subject.tool);
      if (covering !== undefined && !covering.ask) return "grant";
    }
    return remembered(session, permissionKey(subject)) ? "remembered" : undefined;
  };

  /** Close what the starter was asked: answer with nothing, in the record. */
  const closeUnanswered = async (ctx: HandlerContext, data: z.output<typeof SessionReverseAsked.schema>): Promise<void> => {
    await ctx.emit(SessionReverseAnswered, { id: data.id, session: data.session, by: "cancelled", answer: { cancelled: true } });
  };

  const pendingByRequest = new Map<string, z.output<typeof SessionReverseAsked.schema>>();
  const requestByReverse = new Map<string, RequestId>();
  const settling = new Set<string>();
  const openListeners = new Map<SessionRef, Set<() => void>>();

  const notifyOpen = (session: SessionRef): void => {
    const listeners = openListeners.get(session);
    if (listeners === undefined) return;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Never allow a waiter callback to disrupt reverse request routing.
      }
    }
  };

  const terminalEventOf = (requestId: string): { readonly type: string; readonly data: unknown } | undefined => {
    const reader = api.journal?.();
    if (reader === undefined) return undefined;
    for (const type of [RequestAnswered, RequestCancelledRecord, RequestExpiredRecord]) {
      const hit = reader.find({ type: type.name, field: "id", equals: requestId })[0];
      if (hit !== undefined) return { type: hit.type, data: hit.data };
    }
    return undefined;
  };

  const settleReverse = async (
    requestId: string,
    event: { readonly type: string; readonly data: unknown },
    ctx: HandlerContext,
  ): Promise<void> => {
    if (settling.has(requestId)) return;
    const data = pendingByRequest.get(requestId);
    if (data === undefined) return;
    settling.add(requestId);
    try {
      if (event.type === RequestAnswered.name) {
        const answered = hydrateRequestAnswered(
          event.data as z.output<typeof RequestAnswered.schema>,
          api.artifacts,
        );
        const given = settled(data.question, answered.answer);
        await ctx.emit(SessionReverseAnswered, {
          id: data.id,
          session: data.session,
          by: "starter",
          answer: given.answer,
          ...(given.always === undefined ? {} : { always: given.always }),
        });
        waiting.get(data.id)?.resolve(given.answer);
      } else {
        await closeUnanswered(ctx, data);
        waiting.get(data.id)?.resolve({ cancelled: true });
      }
      pendingByRequest.delete(requestId);
      requestByReverse.delete(data.id);
    } finally {
      settling.delete(requestId);
    }
  };

  // Open a non-blocking request to the starter and settle reactively when the request ends.
  api.on(SessionReverseAsked, { id: "session-reverse-ask", concurrency: Number.POSITIVE_INFINITY }, async (data, ctx) => {
    if (data.route !== "starter") return;
    if (!waiting.has(data.id)) {
      const request = await requestOf(ctx, data.id);
      if (request !== undefined) await ctx.outcome(requestCancel, { id: request, by: data.starter, reason: "nobody waits for the answer" });
      await closeUnanswered(ctx, data);
      return;
    }
    const asked = await ctx.call(requestAsk, { to: data.starter, question: QUESTION_NAME, input: data.question });
    if (!waiting.has(data.id)) {
      await ctx.outcome(requestCancel, { id: asked.id, by: data.starter, reason: "nobody waits for the answer" });
      await closeUnanswered(ctx, data);
      return;
    }
    pendingByRequest.set(asked.id, data);
    requestByReverse.set(data.id, asked.id);
    const already = terminalEventOf(asked.id);
    if (already !== undefined) {
      await settleReverse(asked.id, already, ctx);
    } else {
      notifyOpen(data.session);
    }
  });

  api.on(
    [RequestAnswered, RequestCancelledRecord, RequestExpiredRecord],
    { id: "session-reverse-resolve", concurrency: Number.POSITIVE_INFINITY },
    async (event, ctx) => {
      await settleReverse(event.data.id, event, ctx);
    },
  );

  api.on(SessionReverseCancelled, { id: "session-reverse-cancel", concurrency: Number.POSITIVE_INFINITY }, async (data, ctx) => {
    const request = requestByReverse.get(data.id) ?? (await requestOf(ctx, data.id));
    if (request !== undefined) await ctx.outcome(requestCancel, { id: request, by: data.starter, reason: "the harness stopped waiting" });
    if (!waiting.has(data.id) && !requestByReverse.has(data.id)) {
      const answered = api.journal?.()?.find({ type: SessionReverseAnswered.name, field: "id", equals: data.id }) ?? [];
      if (answered.length === 0) {
        await ctx.emit(SessionReverseAnswered, { id: data.id, session: data.session, by: "cancelled", answer: { cancelled: true } });
      }
    }
  });

  // When a process detaches, cancel any unanswered reverse requests belonging to that attachment.
  api.on(SessionDetached, { id: "session-reverse-detach", concurrency: Number.POSITIVE_INFINITY }, async (data, ctx, detached) => {
    for (const [id, entry] of [...waiting.entries()]) {
      if (entry.session !== data.session) continue;
      entry.resolve({ cancelled: true });
      waiting.delete(id);
    }
    const journal = api.journal?.();
    if (journal === undefined) return;
    const answered = new Set(
      journal.find({ type: SessionReverseAnswered.name, field: "session", equals: data.session })
        .flatMap((row) => {
          const parsed = SessionReverseAnswered.schema.safeParse(row.data);
          return parsed.success ? [parsed.data.id] : [];
        }),
    );
    const cancelled = new Set(
      journal.find({ type: SessionReverseCancelled.name, field: "session", equals: data.session })
        .flatMap((row) => {
          const parsed = SessionReverseCancelled.schema.safeParse(row.data);
          return parsed.success ? [parsed.data.id] : [];
        }),
    );
    for (const row of journal.find({ type: SessionReverseAsked.name, field: "session", equals: data.session })) {
      if (row.seq >= detached.seq) continue;
      const parsed = SessionReverseAsked.schema.safeParse(row.data);
      if (!parsed.success || parsed.data.route !== "starter") continue;
      if (answered.has(parsed.data.id) || cancelled.has(parsed.data.id)) continue;
      await ctx.emit(
        SessionReverseCancelled,
        { id: parsed.data.id, session: data.session, starter: parsed.data.starter },
        { id: `detach-cancel:${detached.id}:${parsed.data.id}` },
      );
    }
  });

  // On host boot, no in-process harness is waiting for reverse questions from an earlier host epoch:
  // cancel any unanswered starter reverse requests so their open niwa requests and parked handlers close.
  api.service(() => {
    const journal = api.journal?.();
    if (journal === undefined) return () => {};
    const answered = new Set(
      journal.since(seq(0), [SessionReverseAnswered.name]).flatMap((row) => {
        const parsed = SessionReverseAnswered.schema.safeParse(row.data);
        return parsed.success ? [parsed.data.id] : [];
      }),
    );
    const cancelled = new Set(
      journal.since(seq(0), [SessionReverseCancelled.name]).flatMap((row) => {
        const parsed = SessionReverseCancelled.schema.safeParse(row.data);
        return parsed.success ? [parsed.data.id] : [];
      }),
    );
    const orphans: Array<{ id: ReverseId; session: SessionRef; starter: Address }> = [];
    for (const row of journal.since(seq(0), [SessionReverseAsked.name])) {
      const parsed = SessionReverseAsked.schema.safeParse(row.data);
      if (!parsed.success || parsed.data.route !== "starter") continue;
      if (answered.has(parsed.data.id) || cancelled.has(parsed.data.id) || waiting.has(parsed.data.id)) continue;
      orphans.push({ id: parsed.data.id, session: parsed.data.session, starter: parsed.data.starter });
    }
    if (orphans.length > 0) {
      void (async () => {
        for (const orphan of orphans) {
          await api.emit(SessionReverseCancelled, orphan, { id: `reverse-orphan-cancel:${orphan.id}` }).catch(() => undefined);
        }
      })();
    }
    return () => {};
  });

  // The harness may stop waiting before the handler of the question has written its request: the
  // handler above then finds nothing to close, so the request is closed when it is written.
  api.on(RequestCreated, { id: "session-reverse-late-cancel", concurrency: Number.POSITIVE_INFINITY }, async (data, ctx, created) => {
    if (data.question !== REVERSE_QUESTION || created.cause === null) return;
    const journal = api.journal?.();
    const asked = SessionReverseAsked.schema.safeParse(journal?.get(created.cause)?.data);
    if (journal === undefined || !asked.success) return;
    if (journal.find({ type: SessionReverseCancelled.name, field: "id", equals: asked.data.id }).length === 0) return;
    await ctx.outcome(requestCancel, { id: data.id, by: asked.data.starter, reason: "the harness stopped waiting" });
  });

  const openFor = (session: SessionRef): OpenReverseRequest[] => {
    const seen = new Set<string>();
    const out: OpenReverseRequest[] = [];
    for (const [requestId, data] of pendingByRequest.entries()) {
      if (data.session !== session) continue;
      if (terminalEventOf(requestId) !== undefined) continue;
      seen.add(requestId);
      out.push({
        id: requestId as RequestId,
        question: REVERSE_QUESTION,
        title: data.question.title,
        kind: data.question.kind,
        to: data.starter,
      });
    }
    const reader = api.journal?.();
    if (reader !== undefined) {
      const answered = new Set(
        reader.find({ type: SessionReverseAnswered.name, field: "session", equals: session }).flatMap((row) => {
          const parsed = SessionReverseAnswered.schema.safeParse(row.data);
          return parsed.success ? [parsed.data.id] : [];
        }),
      );
      const cancelled = new Set(
        reader.find({ type: SessionReverseCancelled.name, field: "session", equals: session }).flatMap((row) => {
          const parsed = SessionReverseCancelled.schema.safeParse(row.data);
          return parsed.success ? [parsed.data.id] : [];
        }),
      );
      const openAsked = new Map<string, z.output<typeof SessionReverseAsked.schema>>();
      for (const row of reader.find({ type: SessionReverseAsked.name, field: "session", equals: session })) {
        const parsed = SessionReverseAsked.schema.safeParse(row.data);
        if (!parsed.success || parsed.data.route !== "starter") continue;
        if (answered.has(parsed.data.id) || cancelled.has(parsed.data.id)) continue;
        openAsked.set(row.id, parsed.data);
      }
      if (openAsked.size > 0) {
        for (const row of reader.find({ type: RequestCreated.name, field: "question", equals: REVERSE_QUESTION })) {
          if (row.cause === null) continue;
          const asked = openAsked.get(row.cause);
          if (asked === undefined) continue;
          const created = RequestCreated.schema.safeParse(row.data);
          if (!created.success || seen.has(created.data.id)) continue;
          if (terminalEventOf(created.data.id) !== undefined) continue;
          seen.add(created.data.id);
          out.push({
            id: created.data.id,
            question: REVERSE_QUESTION,
            title: asked.question.title,
            kind: asked.question.kind,
            to: asked.starter,
          });
        }
      }
    }
    return out;
  };

  const onOpen = (session: SessionRef, listener: () => void): (() => void) => {
    const set = openListeners.get(session) ?? new Set<() => void>();
    set.add(listener);
    openListeners.set(session, set);
    return () => {
      const current = openListeners.get(session);
      if (current === undefined) return;
      current.delete(listener);
      if (current.size === 0) openListeners.delete(session);
    };
  };

  return {
    openFor,
    onOpen,
    handlerFor: (rules, starter, ownToolPrefix) => async (id, request) => {
      const session = sessionRef(id);
      const reverse = ReverseIdSchema.parse(`rev_${randomUUID()}`);
      const original = request.question;
      const route = decidedWithout(session, rules, ownToolPrefix, original);
      if (route !== undefined) {
        const once = optionOfFlavor(original, "allow_once");
        if (once === undefined) return { cancelled: true };
        await api.emit(SessionReverseAsked, { id: reverse, session, route, starter, question: original, raw: request.raw });
        const answer: Answer = { ids: [once.id] };
        await api.emit(SessionReverseAnswered, { id: reverse, session, by: route, answer });
        return answer;
      }

      const answered = new Promise<Answer>((resolve) => waiting.set(reverse, { session, resolve }));
      const stopped = (): void => {
        waiting.get(reverse)?.resolve({ cancelled: true });
        waiting.delete(reverse);
        void api.emit(SessionReverseCancelled, { id: reverse, session, starter }).catch(() => {});
      };
      try {
        await api.emit(SessionReverseAsked, { id: reverse, session, route: "starter", starter, question: withAlways(original), raw: request.raw });
      } catch (error) {
        waiting.delete(reverse);
        throw error;
      }
      if (request.signal.aborted) stopped();
      else request.signal.addEventListener("abort", stopped, { once: true });
      try {
        return await answered;
      } finally {
        request.signal.removeEventListener("abort", stopped);
        waiting.delete(reverse);
      }
    },
  };
}
