/**
 * The rules about who may do what to a request, and the pure fold helper over request facts.
 * The first end of a request stands; a later answer, cancel or expiry of the same request is passed over.
 */

import { z } from "zod";

import { CatchableError, answerMismatch, providerWrote, stableJson } from "@niwa-labs/core";
import type { CallerBinding } from "@niwa-labs/plugin";
import type { Answer, ArtifactStore, StoredRecord, Address } from "@niwa-labs/core";

import {
  RequestAnswered,
  RequestCancelledRecord,
  RequestCreated,
  RequestExpiredRecord,
} from "./records.ts";
import { RequestId } from "./records.ts";
import { hydratedAnswer, hydratedCreated } from "./offload.ts";
import { heldAnswerCheckOf } from "./question.ts";

/** What is read from a record: its type and its data. */
export type Fact = Pick<StoredRecord, "type" | "data"> & Partial<Pick<StoredRecord, "actor">>;

/** A request as it was created. */
export type Created = z.infer<typeof RequestCreated.schema>;

/** What a request is now. An end says who ended it, when the caller was bound to an address. */
export type RequestState =
  | { readonly status: "open"; readonly created: Created }
  | { readonly status: "answered"; readonly created: Created; readonly answer: Answer; readonly by?: Address }
  | { readonly status: "cancelled"; readonly created: Created; readonly by?: Address }
  | { readonly status: "expired"; readonly created: Created };

/** A refusal: a command that breaks a rule. */
export class RequestRefusal extends Error {
  override name = "RequestRefusal";
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * The request was cancelled: nobody chose to answer it any more.
 *
 * The one waiting catches it and decides what happens next; the wait ends, and the request is
 * not open any more.
 */
export class RequestCancelled extends CatchableError {
  override name = "RequestCancelled";
  override readonly code = "RequestCancelled";
  /** The request that was cancelled. */
  readonly request: RequestId;

  constructor(request: RequestId, message = `the request "${request}" was cancelled`) {
    super(message);
    this.request = request;
  }
}

/**
 * The request expired: the time ran out and nobody answered.
 *
 * The one waiting catches it and decides what happens next; the wait ends, and the request is
 * not open any more.
 */
export class RequestExpired extends CatchableError {
  override name = "RequestExpired";
  override readonly code = "RequestExpired";
  /** The request that expired. */
  readonly request: RequestId;

  constructor(request: RequestId, message = `the request "${request}" expired`) {
    super(message);
    this.request = request;
  }
}

/** The state of every request, in the order the facts happened. */
export function fold(
  facts: readonly Fact[],
  bind?: CallerBinding,
  artifacts?: ArtifactStore,
): Map<RequestId, RequestState> {
  const states = new Map<RequestId, RequestState>();
  for (const fact of facts) applyFact(states, fact, bind, artifacts);
  return states;
}

/** Whether the authenticated writer can speak for the owner. */
export function operatorAnswered(fact: Fact, bind?: CallerBinding): boolean {
  const who = fact.actor;
  if (who === undefined || !providerWrote({ actor: who }, "requests") || who.kind === "host") return false;
  if (who.kind === "client") return who.principal?.kind === "owner";
  // A handler is installed host code. Its binding certifies the owner on a running host;
  // offline readers have its host-stamped actor and the binding recorded by the action.
  return bind === undefined ? RequestAnswered.schema.safeParse(fact.data).data?.by?.kind === "owner" : bind(who)?.kind === "owner";
}

/** Apply a birth or the first accepted end of an open request. */
function applyFact(
  states: Map<RequestId, RequestState>,
  fact: Fact,
  bind?: CallerBinding,
  artifacts?: ArtifactStore,
): Created | undefined {
  if (!fact.actor || !providerWrote({ actor: fact.actor }, "requests")) return undefined;
  if (fact.type === RequestCreated.name) {
    const parsed = RequestCreated.schema.safeParse(fact.data);
    if (!parsed.success) return undefined;
    const created = artifacts === undefined ? parsed.data : hydratedCreated(parsed.data, artifacts);
    if (states.has(created.id)) return undefined;
    states.set(created.id, { status: "open", created });
    return created;
  }
  const end = endOf(fact, artifacts);
  if (end === undefined) return undefined;
  const state = states.get(end.id);
  if (state === undefined || state.status !== "open") return undefined;
  if (state.created.answerPolicy === "owner-only" && fact.type === RequestAnswered.name && !operatorAnswered(fact, bind)) return undefined;
  states.set(end.id, end.close(state.created));
  return undefined;
}

/** The request a fact ends, and the state it leaves the request in. */
function endOf(
  fact: Fact,
  artifacts?: ArtifactStore,
): { id: RequestId; close: (created: Created) => RequestState } | undefined {
  if (fact.type === RequestAnswered.name) {
    const data = RequestAnswered.schema.safeParse(fact.data);
    if (!data.success) return undefined;
    const { id, by } = data.data;
    const answer =
      artifacts === undefined
        ? data.data.answer
        : hydratedAnswer(data.data.answer, data.data.answerArtifact, artifacts);
    return { id, close: (created) => ({ status: "answered", created, answer, ...(by === undefined ? {} : { by }) }) };
  }
  if (fact.type === RequestCancelledRecord.name) {
    const data = RequestCancelledRecord.schema.safeParse(fact.data);
    if (!data.success) return undefined;
    const { id, by } = data.data;
    return { id, close: (created) => ({ status: "cancelled", created, ...(by === undefined ? {} : { by }) }) };
  }
  if (fact.type === RequestExpiredRecord.name) {
    const data = RequestExpiredRecord.schema.safeParse(fact.data);
    if (!data.success) return undefined;
    return { id: data.data.id, close: (created) => ({ status: "expired", created }) };
  }
  return undefined;
}

/** Are two addresses the same one? They are when they say the same thing, kind included. */
export function sameAddress(one: Address, other: Address): boolean {
  return stableJson(one) === stableJson(other);
}

/**
 * What an answer does to the state of a request.
 *
 * - "write": the answer is written and the request is answered by it.
 * - "repeat": the same address gave the same answer to a request that is already answered by
 *   it; nothing is written and the answer stands.
 * - "late": the request was cancelled or expired before the answer came; nothing is written and
 *   the answerer is told why, not refused.
 */
export type AnswerVerdict =
  | { readonly kind: "write" }
  | { readonly kind: "repeat" }
  | { readonly kind: "late"; readonly reason: "cancelled" | "expired" };

/**
 * What an answer does. Only the addressee answers an open request, once; the same address
 * giving the same answer again changes nothing ("repeat"), and anything else is refused.
 *
 * An answer to a request that was cancelled or expired does nothing ("late"): the request is
 * over, and the answerer is told so instead of being refused.
 *
 * The answer is checked against the schema of the question when it comes. An answer that does
 * not pass it is refused, and nothing is written: the request stays open, and a right answer
 * may still come.
 */
export function decideAnswer(
  id: RequestId,
  state: RequestState | undefined,
  by: Address | undefined,
  answer: Answer,
): AnswerVerdict {
  if (by === undefined) {
    throw new RequestRefusal("unbound", "the caller is not bound to an address, so it cannot answer");
  }
  if (
    state?.status === "answered" &&
    state.by !== undefined &&
    sameAddress(by, state.by) &&
    stableJson(answer) === stableJson(state.answer)
  ) {
    return { kind: "repeat" };
  }
  if (state?.status === "cancelled") return { kind: "late", reason: "cancelled" };
  if (state?.status === "expired") return { kind: "late", reason: "expired" };
  const open = requireOpen(id, state);
  if (!sameAddress(by, open.to)) {
    throw new RequestRefusal("not-addressee", `only the addressee of the request "${id}" may answer it`);
  }
  checkAnswer(open, answer);
  return { kind: "write" };
}

/**
 * The answer must fit the question of the request it answers: its kind says which answers there
 * are, and its options and its schema say which of them. An answer that cancels is no answer:
 * cancelling is what `request.cancel` is for.
 *
 * While the ask waits in this process, the zod schema of the value of its form is held and checks
 * the value whole, refinements included, which JSON Schema cannot say.
 */
export function checkAnswer(request: Pick<Created, "id" | "question" | "input">, answer: Answer): void {
  const mismatch = answerMismatch(request.input, answer);
  if (mismatch !== undefined) {
    throw new RequestRefusal("bad-answer", `the answer to "${request.question}" is not valid: ${mismatch}`);
  }
  const held = heldAnswerCheckOf(request.id);
  if (held === undefined || !("form" in answer)) return;
  const checked = held.safeParse(answer.form);
  if (!checked.success) {
    throw new RequestRefusal("bad-answer", `the answer to "${request.question}" is not valid: ${checked.error.message}`);
  }
}

/**
 * What a cancel does. Only the asker or the addressee cancels an open request; the same
 * address cancelling again changes nothing ("repeat").
 */
export function decideCancel(
  id: RequestId,
  state: RequestState | undefined,
  by: Address | undefined,
): "write" | "repeat" {
  if (by === undefined) {
    throw new RequestRefusal("unbound", "the caller is not bound to an address, so it cannot cancel");
  }
  if (state?.status === "cancelled" && state.by !== undefined && sameAddress(by, state.by)) {
    return "repeat";
  }
  const open = requireOpen(id, state);
  const parties = [open.to, ...(open.from === undefined ? [] : [open.from])];
  if (!parties.some((party) => sameAddress(by, party))) {
    throw new RequestRefusal("not-party", `only the asker or the addressee of the request "${id}" may cancel it`);
  }
  return "write";
}

/** The request, when it is open. */
function requireOpen(id: RequestId, state: RequestState | undefined): Created {
  if (state === undefined) throw new RequestRefusal("unknown", `the request "${id}" does not exist`);
  if (state.status !== "open") {
    throw new RequestRefusal(state.status, `the request "${id}" is already ${state.status}`);
  }
  return state.created;
}

/** An invocation that is paused: it waits for a decision between typed choices. */
export interface Paused {
  readonly invocation: string;
  readonly choices: readonly string[];
  readonly key?: string;
  readonly reason?: string;
}
