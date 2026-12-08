/**
 * Call decision: what runs before an action.
 *
 * `decide` is the one point every call passes through. The order is the contract:
 * validate the input, class the call by that input, match the caller's grant, and settle
 * an `ask` rule when one applies. The caller records the decision, then the intent, and
 * only then runs the action.
 */

import type { Standing } from "../access.ts";
import { effectOfCall } from "../action.ts";
import { NOT_ANSWERED, REFUSED_BY_OWNER } from "../denied.ts";
import { OWNER_GRANT_ID, isCallTarget, match, ruleText } from "../grant.ts";
import type { Action, Ask, AskScope, Caller, Effect, GrantId, Verb } from "../types.ts";

/** The issues of a schema that refused a value: what the schema reported. */
export type Issues = readonly { path: readonly PropertyKey[]; message: string }[];

/** What the grant of a caller said about one verb on one name. */
export type Permit =
  /** It may go on; `rule` is the one that allowed it, `answered` the answer of the owner that let it through. */
  | { readonly allowed: true; readonly grant?: GrantId; readonly rule?: string; readonly answered?: AskScope }
  /** It may not: `reason` says why, `missing` the rule that would have allowed it; `asks` says the rule asks. */
  | {
      readonly allowed: false;
      readonly reason: string;
      readonly grant?: GrantId;
      readonly rule?: string;
      readonly missing?: string;
      readonly asks?: true;
    };

/**
 * The grant's match for one `call` or `emit`: no rule is a denial, a rule allows, and a rule
 * with `ask` is a denial that says it asks: `decide` puts the question to the owner for a call.
 * Whatever else decides with `permit` (an `emit`) takes it as the denial it is. A call of an
 * irreversible action is matched only by a rule that names it, except under the owner's grant.
 */
export function permit(standing: Standing, verb: Verb, name: string, target?: string, effect?: Effect): Permit {
  const wanted = `${verb}:${name}${target === undefined ? "" : `@${target}`}`;
  switch (standing.kind) {
    case "unlimited":
      return { allowed: true };
    case "off":
      return { allowed: false, reason: "all access is switched off", missing: wanted };
    case "closed":
      return { allowed: false, reason: `its grant was closed: ${standing.reason}`, grant: standing.id, missing: wanted };
    case "limited": {
      // Data cannot widen a rule: a target with a wildcard or an empty segment is not one place.
      if (target !== undefined && !isCallTarget(target)) {
        return { allowed: false, reason: `${JSON.stringify(target)} is not the target of a call`, grant: standing.id, missing: wanted };
      }
      // The owner's `*` is the owner's own: for anyone else a mask does not grant an irreversible action.
      const irreversible = effect === "irreversible" && standing.id !== OWNER_GRANT_ID;
      const found = match(standing.grant, verb, name, target, { irreversible });
      if (found === undefined) {
        const reason = irreversible && match(standing.grant, verb, name, target) !== undefined
          ? `"${name}" is irreversible: only a rule that names it grants it, not a mask`
          : `"${name}" is not in the grant`;
        return { allowed: false, reason, grant: standing.id, missing: wanted };
      }
      if (found.ask) {
        return { allowed: false, reason: "ask", asks: true, grant: standing.id, rule: ruleText(found), missing: wanted };
      }
      return { allowed: true, grant: standing.id, rule: ruleText(found) };
    }
  }
}

/** What a rule that asks needs to put its question to the owner. */
export interface SettleAsk {
  readonly caller: Caller;
  readonly name: string;
  readonly target?: string;
  readonly input: unknown;
  readonly reason?: string;
  /** Without it, a rule that asks is a denial: nobody is asked. */
  readonly ask?: Ask;
}

/**
 * The answer of a `permit` that asks, settled: the owner is asked about the call and the answer
 * lets it through or not. Anything else a `permit` said is returned as it is. Only a client with a
 * principal is asked for; for any other caller a rule that asks is a call nobody answered.
 */
export async function settleAsk(access: Permit, call: SettleAsk): Promise<Permit> {
  if (access.allowed || access.asks !== true || access.grant === undefined || access.rule === undefined) return access;
  const { grant, rule } = access;
  const { caller } = call;
  const outcome =
    call.ask === undefined || caller.kind !== "client" || caller.principal === undefined
      ? "unanswered"
      : await call.ask({
          principal: caller.principal,
          grant,
          name: call.name,
          ...(call.target === undefined ? {} : { target: call.target }),
          rule,
          input: call.input,
          ...(call.reason === undefined ? {} : { reason: call.reason }),
        });
  return outcome === "unanswered" || outcome === "refused"
    ? { ...access, reason: outcome === "refused" ? REFUSED_BY_OWNER : NOT_ANSWERED }
    : { allowed: true, grant, rule, answered: outcome };
}

/** What was decided about one call. */
export type Decision<I> =
  /** The call may run, with this input. */
  | {
      readonly kind: "allowed";
      readonly requested: I;
      readonly final: I;
      /** The class of the call, as the action classes its input. */
      readonly effect: Effect;
      /** What the grant said, when one decided the call. */
      readonly access?: Permit;
    }
  /** The call was refused, with this reason. */
  | {
      readonly kind: "denied";
      readonly requested: I;
      readonly final: I;
      readonly reason: string;
      /** The class of the call, when it was classed before it was refused. */
      readonly effect?: Effect;
      /** What the grant said, when the grant is what refused it. */
      readonly access?: Extract<Permit, { allowed: false }>;
    }
  /** The input did not fit the action's schema. */
  | {
      readonly kind: "invalid";
      /** The input as it was requested. */
      readonly requested: unknown;
      /** The input that did not fit. */
      readonly final: unknown;
      /** The issues of the schema that refused it. */
      readonly issues: Issues;
    };

/** What one call needs to be decided. */
export interface DecideOptions<I, In = I> {
  /** The action that is being called. */
  readonly action: Action<I, any, In>;
  /** The input as it was requested. */
  readonly input: unknown;
  /** Who is calling. */
  readonly caller: Caller;
  /**
   * What the caller stands on. Given for the call a client makes at the door: a call a running
   * action makes inside itself is the plugin's own work and is not matched against the grant again.
   */
  readonly standing?: Standing;
  /** Why the caller makes the call: it is shown in the question the owner is asked. */
  readonly reason?: string;
  /**
   * Put a question to the owner. Given for the call a client makes at the door; without it a rule
   * that asks is a denial: a step inside an invocation never waits for the owner.
   */
  readonly ask?: Ask;
}

/** Decide one call: a step inside an invocation and a call from outside both come here. */
export async function decide<I, In = I>(opts: DecideOptions<I, In>): Promise<Decision<I>> {
  // 1. Validate the input against the action's schema.
  const requested = opts.action.input.safeParse(opts.input);
  if (!requested.success) {
    return {
      kind: "invalid",
      requested: opts.input,
      final: opts.input,
      issues: requested.error.issues,
    };
  }

  // 2. Class the call from its parsed input. A call that cannot be classed does not run.
  const classed = await effectOfCall(opts.action, requested.data);
  if ("refused" in classed) {
    return { kind: "denied", requested: requested.data, final: requested.data, reason: classed.refused };
  }
  const { effect } = classed;

  // 3. Match the caller's grant and settle an `ask` rule if one applies.
  const target = opts.action.target?.(requested.data);
  let access = opts.standing === undefined ? undefined : permit(opts.standing, "call", opts.action.name, target, effect);
  if (access !== undefined) {
    access = await settleAsk(access, {
      caller: opts.caller,
      name: opts.action.name,
      input: requested.data,
      ...(opts.ask === undefined ? {} : { ask: opts.ask }),
      ...(target === undefined ? {} : { target }),
      ...(opts.reason === undefined ? {} : { reason: opts.reason }),
    });
  }
  if (access !== undefined && !access.allowed) {
    return { kind: "denied", requested: requested.data, final: requested.data, reason: access.reason, effect, access };
  }

  return {
    kind: "allowed",
    requested: requested.data,
    final: requested.data,
    effect,
    ...(access === undefined ? {} : { access }),
  };
}
