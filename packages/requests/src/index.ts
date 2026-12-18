/**
 * The requests module: someone waits for a typed answer from someone.
 *
 * - **request.ask** creates the request and, as a step, waits for the answer in one call, so an
 *   answer cannot arrive between the two and be missed. The wait survives a restart. Called
 *   directly it cannot wait: it returns the id of the open request.
 * - **request.answer** answers a request. The caller is bound to an address by the transport,
 *   never by the payload, and only the addressee may answer. The first answer stands.
 * - **request.cancel** cancels an open request; only its asker or addressee may.
 * - **request.open** lists what waits: open requests, and invocations paused for a decision.
 * - **request.list** and **request.get** read any request, open or ended, by id or short form.
 *
 * The state of a request is folded from the journal (`state.ts`). A plugin may register a
 * resolver to answer a request before it reaches its addressee (`resolver.ts`).
 */

import { z } from "zod";

import {
  DEFAULT_PAGE_LIMIT,
  ValidationError,
  action,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  providerWrote,
  recordId,
  stableJson,
  Address,
} from "@niwa-labs/core";
import type { Action, Answer, Caller, OperationId, RecordId, RecordType, Timestamp } from "@niwa-labs/core";
import { plugin, bindingOf } from "@niwa-labs/plugin";
import type { CallerBinding, Plugin } from "@niwa-labs/plugin";
import { GLANCE_SLICE, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/surface/contract";

import { ACCESS_ASK, PendingAsks, outcomeOf, requestOf } from "./access-ask.ts";
import { AskInput, AskOpen, AskOutput, OpenOutput, requestAnswer, requestAsk, requestCancel, requestCreate, requestFind, requestGet, requestList, requestOpen, requestResolve } from "./actions.ts";
import { entityOf, itemOf, openItemOf } from "./entity.ts";
import { hydratedAnswered, storedAnswer, storedCreated, storedOptionalText } from "./offload.ts";
import { holdAnswerCheck, releaseAnswerCheck } from "./question.ts";
import {
  REQUEST_TYPES,
  Deadline,
  RequestAnswered,
  RequestCancelledRecord,
  RequestCreated,
  RequestExpiredRecord,
  RequestId,
  expiryId,
} from "./records.ts";
import { ResolverRegistry } from "./resolver.ts";
import {
  RequestCancelled,
  RequestExpired,
  RequestRefusal,
  checkAnswer,
  decideAnswer,
  decideCancel,
  operatorAnswered,
  sameAddress,
} from "./state.ts";
import { REQUESTS_MIGRATIONS, RequestStore, requestsTable } from "./store.ts";
import { createRequestsSurface, requestDecisionKey, requestsUiModule } from "./surface.ts";

export { ACCESS_ASK } from "./access-ask.ts";
export { holdAnswerCheck, question, releaseAnswerCheck } from "./question.ts";
export type { DeclaredQuestion } from "./question.ts";
export {
  Deadline,
  QuestionName,
  REQUEST_TYPES,
  RequestAnswered,
  RequestCancelledRecord,
  RequestCreated,
  RequestExpiredRecord,
  RequestId,
  expiryId,
} from "./records.ts";
export { ResolverRegistry } from "./resolver.ts";
export type { Resolver, ResolverInfo, ResolverRequest, ResolverResult } from "./resolver.ts";
export { RequestCancelled, RequestExpired, RequestRefusal, fold } from "./state.ts";
export type { AnswerVerdict, RequestState } from "./state.ts";
export { REQUESTS_MIGRATIONS, RequestStore, requestsTable } from "./store.ts";
export { createRequestsSurface, requestDecisionKey, requestsUiModule } from "./surface.ts";
export type { RequestSafeRow, RequestSurfaceRow } from "./surface.ts";

/** How long the module waits before it tries again to expire a request it could not. */
const EXPIRY_RETRY_MS = 1000;

/** The longest delay a timer takes: a longer one fires at once. The timer is set again then. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** What the plugin is given. */
export interface RequestsOptions {
  /**
   * The binding says what address a caller speaks as: the same one the other modules that speak by
   * address use. Default: a client speaks as itself, the owner as the owner, nobody else as anybody.
   */
  readonly bind?: CallerBinding;
  /** The resolvers that may answer a request before it reaches its addressee. */
  readonly resolvers?: ResolverRegistry;
  /**
   * How long the owner has to answer the question of an `ask` rule, in milliseconds of the host's
   * clock. A call whose question is not answered in time is denied Ten minutes by default.
   */
  readonly askTimeoutMs?: number;
}

/** How long the owner has to answer a question of a grant when nothing says otherwise. */
const DEFAULT_ASK_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * The record a call writes first when it is not inside an invocation, or inside one: the operation
 * and the ordinal of the write (the way the core places a record an action emits). The id of a
 * request is issued from it, so a step made again is the same request.
 */
function createdRecordOf(operation: OperationId): RecordId {
  return recordId(`${operation}/emit/1`);
}

function createOpenRequest(
  bind: CallerBinding,
  store: RequestStore,
  input: z.infer<typeof AskInput>,
  ctx: {
    readonly caller: Caller;
    readonly operationId: OperationId;
    readonly db: {
      transaction<T>(fn: (tx: { client: Parameters<RequestStore["insertCreated"]>[0]; emit<D>(type: RecordType<D>, data: D): { id: RecordId; cause: RecordId | null; seq: import("@niwa-labs/core").Seq } }) => T): T;
    };
  },
): { id: RequestId; seq: import("@niwa-labs/core").Seq } {
  if (input.answerPolicy === "owner-only" && input.to.kind !== "owner") {
    throw new Error("An owner-only request must address the owner");
  }
  const id = store.issueId(createdRecordOf(ctx.operationId));
  const from: Address | undefined =
    ctx.caller.kind === "client" && ctx.caller.principal?.kind === "run"
      ? { kind: "client", id: ctx.caller.id }
      : ((ctx.caller.kind === "client" ? undefined : input.from) ?? bind(ctx.caller));
  const data = {
    id,
    to: input.to,
    ...(input.answerPolicy === undefined ? {} : { answerPolicy: input.answerPolicy }),
    question: input.question,
    input: input.input,
    ...(from === undefined ? {} : { from }),
    ...(input.deadline === undefined ? {} : { deadline: input.deadline }),
  };
  const stored = storedCreated(data, store.artifacts);
  const created = ctx.db.transaction((tx) => {
    const record = tx.emit(RequestCreated, stored);
    store.insertCreated(tx.client, stored, { seedRecordId: record.id, cause: record.cause, seq: record.seq });
    return record;
  });
  return { id, seq: created.seq };
}

/**
 * The action that creates an open request and returns `{ id, status: "open" }` immediately
 * without blocking, even when called from inside a handler or workflow step.
 */
export function createWith(
  bind: CallerBinding,
  store: RequestStore,
): Action<z.infer<typeof AskInput>, z.infer<typeof AskOpen>, z.input<typeof AskInput>> {
  return action(requestCreate, {
    recovery: "repeat",
    effect: "record",
    world: "niwa",
    async run(input, ctx) {
      const { id } = createOpenRequest(bind, store, input, ctx);
      return { id, status: "open" as const };
    },
  });
}

/**
 * The action that asks a question and waits for the answer.
 *
 * The id of the request is issued from the record the ask writes, which follows the operation, so
 * a step made again is the same request. The answer is looked for after the request was written,
 * so one that arrives at once is not missed. A call outside an invocation has nothing to suspend:
 * it returns the request as open.
 *
 * The wait ends with the first of three things: an answer, a cancellation or an expiry. The
 * two latter end the wait with an error the caller catches — `RequestCancelled` or
 * `RequestExpired` — so nobody waits for ever.
 */
export function askWith(bind: CallerBinding, store: RequestStore): Action<z.infer<typeof AskInput>, z.infer<typeof AskOutput>, z.input<typeof AskInput>> {
  return action(requestAsk, {
    // The request is written under the id of the operation, so the question is the same one
    // however many times the call is made: it may be made again, and the wait finds the
    // answer that arrived in the meantime.
    recovery: "repeat",
    effect: "record",
    world: "niwa",
    async run(input, ctx) {
      const { id } = createOpenRequest(bind, store, input, ctx);
      return { id, status: "open" as const };
    },
  });
}

/**
 * Who gives the answer of a resolve: the address a client is bound to, which must be the addressee
 * of the request or the owner. A configured owner surface can give the operator’s explicit answer.
 */
function answerer(caller: Caller, bind: CallerBinding, to: Address, forwarded: boolean): Address | undefined {
  if (caller.kind === "handler" && !forwarded) {
    const surface = bind(caller);
    return surface?.kind === "owner" ? surface : undefined;
  }
  if (caller.kind !== "client") return undefined;
  const by = bind(caller);
  if (by === undefined) {
    throw new RequestRefusal("unbound", "the caller is not bound to an address, so it cannot answer");
  }
  if (by.kind !== "owner" && !sameAddress(by, to)) {
    throw new RequestRefusal("not-addressee", "only the addressee of the request, or the owner, may answer it");
  }
  return by;
}

/**
 * What the actions need of the host's time: its clock, and the write that ends a request whose
 * deadline has passed. The clock is absent until the host serves.
 */
export interface Expiry {
  now(): Timestamp | undefined;
  /** End the request as expired: the one record a request has for it, whoever writes it. */
  expire(id: RequestId): Promise<void>;
}

/**
 * The request an earlier try of this operation already ended with a record of this type, when there
 * is one. The record of an action takes its id from the operation, so a try made again finds it,
 * whatever it called the request by.
 */
function writtenBefore<T extends { id: RequestId }>(store: RequestStore, operation: OperationId, type: RecordType<T>): T | undefined {
  const stored = store.recordOf(createdRecordOf(operation));
  if (stored?.type !== type.name || !providerWrote(stored, "requests")) return undefined;
  const data = type.schema.safeParse(stored.data);
  if (!data.success) return undefined;
  if (type.name === RequestAnswered.name) {
    const answered = data.data as unknown as {
      readonly answer: Answer;
      readonly answerArtifact?: import("@niwa-labs/core").ArtifactRef;
      readonly how?: string;
      readonly howArtifact?: import("@niwa-labs/core").ArtifactRef;
      readonly area?: string;
      readonly areaArtifact?: import("@niwa-labs/core").ArtifactRef;
      readonly source?: string;
      readonly sourceArtifact?: import("@niwa-labs/core").ArtifactRef;
    };
    return hydratedAnswered(answered, store.artifacts) as unknown as T;
  }
  return data.data;
}

/** The actions that read and write the state of requests, from the facts and the binding. */
export function requestActions(store: RequestStore, bind: CallerBinding, resolvers: ResolverRegistry, expiry: Expiry) {
  /**
   * Whether the request is open and its deadline has passed by the clock of the host. It is
   * ended as expired then, before the timer gets to it, so no answer is taken between the two.
   */
  const expiredNow = async (id: RequestId): Promise<boolean> => {
    const state = store.getById(id);
    const now = expiry.now();
    if (state?.status !== "open" || now === undefined) return false;
    const { deadline } = state.created;
    if (deadline === undefined || deadline > now) return false;
    await expiry.expire(id);
    return true;
  };

  /** How the request ended other than by an answer, when it did: an answer written after that does not stand. */
  const endedBefore = (id: RequestId): "cancelled" | "expired" | undefined => {
    const status = store.getById(id)?.status;
    return status === "cancelled" || status === "expired" ? status : undefined;
  };

  /** Whether the answer written for the request is the one that stands: nothing ended it first. */
  const stands = (id: RequestId, answer: Answer): boolean => {
    const state = store.getById(id);
    return state?.status === "answered" && stableJson(state.answer) === stableJson(answer);
  };

  const answer = action(requestAnswer, {
    // The answer is written under the id of the operation, and the first answer stands:
    // a call that was cut off may be made again, and the same answer stands.
    recovery: "repeat",
    effect: "record",
    world: "niwa",
    async run(input, ctx) {
      // A try that was cut off after its answer was written finds it: the request is named by the
      // record of this operation, not by what the call said, which may be a run with no open ask now.
      const written = writtenBefore(store, ctx.operationId, RequestAnswered);
      if (written !== undefined) {
        const reason = endedBefore(written.id);
        return reason === undefined ? { id: written.id, accepted: true } : { id: written.id, accepted: false, reason };
      }
      const by = bind(ctx.caller);
      const id = store.named(input, (request) => by !== undefined && (by.kind === "owner" || sameAddress(by, request.to)));
      const state = store.getById(id);
      if (state?.created.answerPolicy === "owner-only" && (by?.kind !== "owner" ||
          (ctx.caller.kind === "client" ? ctx.caller.principal?.kind !== "owner" : ctx.caller.kind !== "handler"))) {
        throw new RequestRefusal("not-addressee", "Only the owner may answer this request");
      }
      const verdict = decideAnswer(id, state, by, input.answer);
      if (verdict.kind === "late") {
        // The request was over before the answer came: nothing is written, and the answerer is
        // told why its answer does not stand instead of being refused.
        return { id, accepted: false, reason: verdict.reason };
      }
      if (verdict.kind === "write") {
        // An answer that comes after the deadline comes too late, whether or not the timer has run.
        if (await expiredNow(id)) return { id, accepted: false, reason: "expired" };
        const kept = storedAnswer(input.answer, store.artifacts, id);
        ctx.db.transaction((tx) => {
          const record = tx.emit(RequestAnswered, {
            id,
            answer: kept.answer,
            ...(kept.answerArtifact === undefined ? {} : { answerArtifact: kept.answerArtifact }),
            ...(by === undefined ? {} : { by }),
          });
          store.markAnswered(tx.client, id, input.answer, by, operatorAnswered(record, bind));
        });
        // Something may have ended the request while this was written: the first end stands.
        const reason = endedBefore(id);
        if (reason !== undefined) return { id, accepted: false, reason };
      }
      return { id, accepted: true };
    },
  });

  const cancel = action(requestCancel, {
    // The cancellation is written under the id of the operation, and the same address
    // cancelling again changes nothing: a call that was cut off may be made again.
    recovery: "repeat",
    effect: "record",
    world: "niwa",
    async run(input, ctx) {
      const cancelled = writtenBefore(store, ctx.operationId, RequestCancelledRecord);
      if (cancelled !== undefined) return { id: cancelled.id };
      // A client is held to its binding; a handler or the host, in-process, may say who cancels.
      const by = bind(ctx.caller) ?? (ctx.caller.kind === "client" ? undefined : input.by);
      const id = store.named(input, (request) => by !== undefined && (by.kind === "owner" || [request.to, request.from].some((party) => party !== undefined && sameAddress(by, party))));
      const verdict = decideCancel(id, store.getById(id), by);
      if (verdict === "write") {
        const reason = storedOptionalText(input.reason, store.artifacts, id, "cancellation reason");
        ctx.db.transaction((tx) => {
          tx.emit(RequestCancelledRecord, {
            id,
            ...(reason.text === undefined ? {} : { reason: reason.text }),
            ...(reason.artifact === undefined ? {} : { reasonArtifact: reason.artifact }),
            ...(by === undefined ? {} : { by }),
          });
          store.markCancelled(tx.client, id, by);
        });
      }
      return { id };
    },
  });

  const REQUEST_CURSOR_KEY = z.tuple([z.number().int().nonnegative(), z.string().min(1)]);

  const open = action(requestOpen, {
    // A read of what waits changes nothing: it may be made again.
    recovery: "repeat",
    effect: "read",
    world: "niwa",
    async run(input) {
      const pageLimit = input.limit ?? DEFAULT_PAGE_LIMIT;
      const includeInput = input.includeInput === true;
      const filterHash = hashCursorFilter({
        to: input.to ?? null,
        includeInput,
      });
      const beforeCursor =
        input.cursor === undefined
          ? undefined
          : decodeCursor(input.cursor, {
              action: "request.open",
              filterHash,
              keySchema: REQUEST_CURSOR_KEY,
            }).key;
      const rows = store.openPage({
        to: input.to,
        beforeCursor,
        limit: pageLimit + 1,
      });
      const hasMore = rows.length > pageLimit;
      const page = rows.slice(0, pageLimit);
      const last = page.at(-1);
      const requests: z.infer<typeof OpenOutput>["requests"] = page.map(({ created }) => openItemOf(created, includeInput));
      return {
        requests,
        ...(hasMore && last !== undefined
          ? {
              nextCursor: encodeCursor({
                a: "request.open",
                f: filterHash,
                k: [last.createdSeq, last.created.id],
              }),
              hasMore: true as const,
            }
          : {}),
      };
    },
  });

  const list = action(requestList, {
    // A read of what exists changes nothing: it may be made again.
    recovery: "repeat",
    effect: "read",
    world: "niwa",
    async run(input) {
      if (input.status !== undefined && input.allStatuses === true) {
        throw new ValidationError("status and allStatuses cannot be used together");
      }
      const effectiveStatus = input.allStatuses === true ? undefined : (input.status ?? "open");
      const pageLimit = input.limit ?? DEFAULT_PAGE_LIMIT;
      const filterHash = hashCursorFilter({
        status: effectiveStatus ?? null,
        allStatuses: input.allStatuses === true,
        to: input.to ?? null,
        from: input.from ?? null,
        question: input.question ?? null,
      });
      const beforeCursor =
        input.cursor === undefined
          ? undefined
          : decodeCursor(input.cursor, {
              action: "request.list",
              filterHash,
              keySchema: REQUEST_CURSOR_KEY,
            }).key;
      const rows = store.listPage({
        status: effectiveStatus,
        to: input.to,
        from: input.from,
        question: input.question,
        beforeCursor,
        limit: pageLimit + 1,
      });
      const hasMore = rows.length > pageLimit;
      const page = rows.slice(0, pageLimit);
      const last = page.at(-1);
      return {
        items: page.map(({ state }) => itemOf(state)),
        ...(hasMore && last !== undefined
          ? {
              nextCursor: encodeCursor({
                a: "request.list",
                f: filterHash,
                k: [last.createdSeq, last.state.created.id],
              }),
              hasMore: true as const,
            }
          : {}),
      };
    },
  });

  const get = action(requestGet, {
    recovery: "repeat",
    effect: "read",
    world: "niwa",
    async run(input) {
      return entityOf(store.get(input.id), input.detail ?? "summary");
    },
  });

  const resolve = action(requestResolve, {
    // The resolvers only read and answer, and the answer stands: a resolve that was cut
    // off may be made again.
    recovery: "repeat",
    effect: "record",
    world: "niwa",
    async run(input, ctx) {
      // A try that was cut off after its answer was written finds it, whoever gave the answer.
      const written = writtenBefore(store, ctx.operationId, RequestAnswered);
      if (written !== undefined) return { answered: stands(written.id, written.answer) };
      // The id is the whole id of a request: a short form is not tried, so a request that does not
      // exist is never taken for a longer one that starts the same.
      const id = input.id;
      const state = store.getById(id);
      if (state?.created.answerPolicy === "owner-only") return { answered: false };
      // A client that gives an answer is held to its binding as the one who answers is: the
      // addressee, or the owner. `submit-answer` and answers forwarded by another module reach the request here.
      const by = input.answer === undefined || state === undefined ? undefined : answerer(ctx.caller, bind, state.created.to, input.info !== undefined);
      // The same answer to a request it already answered stands: a call made again says so.
      if (
        input.answer !== undefined &&
        state?.status === "answered" &&
        stableJson(input.answer) === stableJson(state.answer)
      ) {
        return { answered: true };
      }
      if (state?.status !== "open") return { answered: false };
      if (await expiredNow(id)) return { answered: false };
      const { question: name, input: asked, to, from } = state.created;
      // An answer given with the resolve is the answer of the request: it is checked against
      // the schema of the question, as the answer of the addressee is.
      if (input.answer !== undefined) {
        checkAnswer(state.created, input.answer);
        const info = input.info;
        const kept = storedAnswer(input.answer, store.artifacts, id);
        const how = storedOptionalText(info?.how, store.artifacts, id, "resolution route");
        const area = storedOptionalText(info?.area, store.artifacts, id, "resolution area");
        const source = storedOptionalText(info?.source, store.artifacts, id, "resolution source");
        ctx.db.transaction((tx) => {
          const record = tx.emit(RequestAnswered, {
            id,
            answer: kept.answer,
            ...(kept.answerArtifact === undefined ? {} : { answerArtifact: kept.answerArtifact }),
            ...(by === undefined ? {} : { by }),
            ...(how.text === undefined ? {} : { how: how.text }),
            ...(how.artifact === undefined ? {} : { howArtifact: how.artifact }),
            ...(area.text === undefined ? {} : { area: area.text }),
            ...(area.artifact === undefined ? {} : { areaArtifact: area.artifact }),
            ...(source.text === undefined ? {} : { source: source.text }),
            ...(source.artifact === undefined ? {} : { sourceArtifact: source.artifact }),
          });
          store.markAnswered(tx.client, id, input.answer!, by, operatorAnswered(record, bind));
        });
        return { answered: stands(id, input.answer) };
      }
      for (const resolver of resolvers.resolversFor(name)) {
        const result = await resolver({ question: name, input: asked, to, ...(from === undefined ? {} : { from }) });
        if (!result.answered) continue;
        // The request went on while the resolver worked: what ended it first stands.
        const current = store.getById(id);
        if (current?.status !== "open") return { answered: false };
        if (await expiredNow(id)) return { answered: false };
        // The answer of a resolver must fit the question as the answer of anyone does; one that
        // does not is no answer, and the request stays open for the next resolver or its addressee.
        try {
          checkAnswer(current.created, result.answer);
        } catch (error) {
          if (!(error instanceof RequestRefusal)) throw error;
          console.error(`niwa: a resolver of "${name}" gave an answer that does not fit the request "${id}": ${error.message}`);
          continue;
        }
        // The answer is the answer of the request: the asker parses it against the schema of
        // its question. How the resolver found it is told apart from it, so that the way it
        // was found does not have to pass the schema of the answer.
        const info = result.info;
        const kept = storedAnswer(result.answer, store.artifacts, id);
        const how = storedOptionalText(info?.how, store.artifacts, id, "resolution route");
        const area = storedOptionalText(info?.area, store.artifacts, id, "resolution area");
        const source = storedOptionalText(info?.source, store.artifacts, id, "resolution source");
        ctx.db.transaction((tx) => {
          const record = tx.emit(RequestAnswered, {
            id,
            answer: kept.answer,
            ...(kept.answerArtifact === undefined ? {} : { answerArtifact: kept.answerArtifact }),
            ...(how.text === undefined ? {} : { how: how.text }),
            ...(how.artifact === undefined ? {} : { howArtifact: how.artifact }),
            ...(area.text === undefined ? {} : { area: area.text }),
            ...(area.artifact === undefined ? {} : { areaArtifact: area.artifact }),
            ...(source.text === undefined ? {} : { source: source.text }),
            ...(source.artifact === undefined ? {} : { sourceArtifact: source.artifact }),
          });
          store.markAnswered(tx.client, id, result.answer, undefined, operatorAnswered(record, bind));
        });
        return { answered: stands(id, result.answer) };
      }
      return { answered: false };
    },
  });

  return { answer, cancel, open, list, get, resolve };
}

/** The requests module. */
export function requests(opts: RequestsOptions = {}): Plugin {
  const bind = opts.bind ?? bindingOf();
  const resolvers = opts.resolvers ?? new ResolverRegistry();

  return plugin("requests", (api) => {
    api.declare(...REQUEST_TYPES);
    api.db.migrate(REQUESTS_MIGRATIONS);
    const store = new RequestStore(api.db, () => api.journal?.(), bind, api.artifacts);
    const surface = createRequestsSurface({ store, bind });
    api.offer(SURFACE_SOURCE, surface.source);
    for (const slice of surface.slices) api.offer(GLANCE_SLICE, slice);
    api.offer(UI_MODULE, surface.uiModule);
    // The clock of the host, known once the service runs: an answer is held to the deadline by it.
    let clock: (() => Timestamp) | undefined;
    const expiry: Expiry = {
      now: () => clock?.(),
      // Atomic row update + RequestExpiredRecord emit in one SQLite transaction.
      expire: async (id) => {
        api.db.transaction((tx) => {
          if (store.markExpired(tx.client, id)) {
            tx.emit(RequestExpiredRecord, { id }, { id: expiryId(id) });
          }
        });
      },
    };
    const written = requestActions(store, bind, resolvers, expiry);
    api.summarize(() => ({ open: store.countOpen() }));

    api.action(createWith(bind, store));
    api.action(askWith(bind, store));
    api.action(written.answer);
    api.action(written.cancel);
    api.action(written.open);
    api.action(written.list);
    api.action(written.get);
    api.action(written.resolve);
    api.action(
      action(requestFind, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        async run(input) {
          return { id: store.findByCause(recordId(input.cause), input.question) };
        },
      }),
    );

    // A call that meets a rule that asks becomes a request to the owner, and waits here for its end.
    const asks = new PendingAsks();
    api.asker(async (asked, now) => {
      // The record is named here, so the id is issued from it as the id of an ask of a call is.
      const born = recordId(`ask:${crypto.randomUUID()}`);
      const id = store.issueId(born);
      const ended = asks.expect(id);
      try {
        const data = requestOf(id, asked, now, opts.askTimeoutMs ?? DEFAULT_ASK_TIMEOUT_MS);
        const stored = storedCreated(data, store.artifacts);
        api.db.transaction((tx) => {
          const record = tx.emit(RequestCreated, stored, { id: born });
          store.insertCreated(tx.client, stored, { seedRecordId: record.id, cause: record.cause, seq: record.seq });
        });
      } catch {
        asks.forget(id);
        return "unanswered";
      }
      return ended;
    });

    // The requests whose time ran out end as expired: the one waiting is woken by it.
    //
    // One timer is set for the nearest deadline of the open requests. It is set again when the
    // service starts and whenever a request is created or ends, so nothing polls. The id of the
    // expiry is a function of the request alone, so a host that starts again after the deadline,
    // or a timer that fires for a request that has just ended, writes the same record or none.
    let rearm: (() => void) | undefined;
    api.service((ctx) => {
      let stopped = false;
      let cancel: (() => void) | undefined;

      const arm = (retry: boolean): void => {
        cancel?.();
        cancel = undefined;
        if (stopped) return;
        const nearest = store.nearestDeadline();
        if (nearest === undefined) return;
        const wait = retry ? EXPIRY_RETRY_MS : Math.min(Math.max(nearest - ctx.now(), 0), MAX_TIMER_MS);
        // The clock of the host: a host whose clock is moved by hand expires what is due.
        cancel = ctx.schedule(ctx.now() + wait, () => expire());
      };

      const expire = async (): Promise<void> => {
        cancel = undefined;
        const now = ctx.now();
        let failed = false;
        for (const id of store.dueExpired(now)) {
          if (stopped) return;
          try {
            api.db.transaction((tx) => {
              if (store.markExpired(tx.client, id)) {
                tx.emit(RequestExpiredRecord, { id }, { id: expiryId(id) });
              }
            });
          } catch (error) {
            // The host is closing, or the write failed: the request stays open and is tried again.
            if (stopped) return;
            failed = true;
            console.error(
              `niwa: the request "${id}" could not be expired: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
        arm(failed);
      };

      rearm = () => arm(false);
      clock = () => ctx.now();
      // Cancel any open `access.ask` requests left dangling from a prior process lifetime:
      // `PendingAsks` lives in memory, so nobody can wake on them and callers must retry.
      const staleAsks = store.openByQuestion(ACCESS_ASK).filter((id) => !asks.has(id));
      if (staleAsks.length > 0) {
        try {
          api.db.transaction((tx) => {
            const cancelled: RequestId[] = [];
            for (const id of staleAsks) {
              if (store.markCancelled(tx.client, id)) cancelled.push(id);
            }
            if (cancelled.length > 0) {
              tx.emitAll(
                cancelled.map((id) => ({
                  type: RequestCancelledRecord,
                  data: { id, reason: "host restarted while waiting for access approval" },
                  opts: { id: recordId(`boot-cancel:${id}`) },
                })),
              );
            }
          });
        } catch (error) {
          if (!stopped) {
            console.error(
              `niwa: could not cancel stale access.ask requests on boot: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
      }
      // The requests that were already past their deadline when the host started end now.
      arm(false);
      return () => {
        stopped = true;
        rearm = undefined;
        clock = undefined;
        cancel?.();
        cancel = undefined;
      };
    });

    // A request that is created or ends changes the nearest deadline.
    // The ones that end a question of a rule that asks let its call go on, or deny it.
    // The decision of an access ask is the owner's only when the owner wrote the record: who did is
    // the actor the host stamped on it, bound as any caller is, never the `by` the data claims.
    api.on(RequestAnswered, (data, _ctx, written) => {
      rearm?.();
      releaseAnswerCheck(data.id);
      const state = store.getById(data.id);
      if (state?.status === "answered" && operatorAnswered(written, bind)) {
        asks.end(data.id, outcomeOf(state.answer), bind(written.actor));
      }
    });
    api.on(RequestCancelledRecord, (data, _ctx, record) => {
      if (!providerWrote(record, "requests")) return;
      rearm?.();
      releaseAnswerCheck(data.id);
      asks.end(data.id, "unanswered");
    });
    api.on(RequestExpiredRecord, (data, _ctx, record) => {
      if (!providerWrote(record, "requests")) return;
      rearm?.();
      releaseAnswerCheck(data.id);
      asks.end(data.id, "unanswered");
    });

    // A request reaches its resolvers as soon as it exists; a resolver that fails leaves it open.
    // A resolver may take its time over one request: the others do not wait for it.
    api.on(RequestCreated, { concurrency: Number.POSITIVE_INFINITY }, async (data, ctx, record) => {
      if (!providerWrote(record, "requests")) return;
      rearm?.();
      if (data.answerPolicy === "owner-only" || resolvers.resolversFor(data.question).length === 0) return;
      await ctx.call(written.resolve, { id: data.id });
    });
  }, { version: "1", summary: "Human and agent questions, forms, and approvals" });
}
export {
  AskAnswered,
  AskInput,
  AskOpen,
  AskOutput,
  CompactQuestionOptionSchema,
  CompactQuestionSchema,
  OpenRequest,
  QuestionKindSchema,
  RequestListItem,
  answeredBy,
  compactQuestion,
  REQUEST_ANSWER,
  REQUEST_ASK,
  REQUEST_CANCEL,
  REQUEST_CREATE,
  REQUEST_FIND,
  REQUEST_GET,
  REQUEST_LIST,
  REQUEST_OPEN,
  REQUEST_RESOLVE,
  RequestEntity,
  RequestStatus,
  requestAnswer,
  requestAsk,
  requestCancel,
  requestCreate,
  requestFind,
  requestGet,
  requestList,
  requestOpen,
  requestResolve,
} from "./actions.ts";
