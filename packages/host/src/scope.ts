/**
 * Live scopes: restrictions that are computed per request and held together with a standing grant.
 *
 * A scope never replaces the grant a principal stands on. Both are asked, and a call goes through
 * only when both let it through: `standing ∩ policy`, built fresh for every request and thrown away
 * after it. Nothing here writes a grant, so a policy that is revoked takes effect at the next
 * request and leaves the stored grant as the owner gave it.
 *
 * A policy that cannot be computed is no policy: whatever it throws, rejects or returns that is not
 * a grant or a list of rules is a denial. A principal that is declared scoped and has no policy
 * bound is denied too: nothing is let through for want of a restriction.
 */

import type { Caller, Grant, NarrowOptions, Principal, RuleSpec, Standing } from "@niwa-labs/core";
import { OWNER_GRANT_ID, RuleSpecSchema, grant, grantId, intersect, ruleText, specOf } from "@niwa-labs/core";
import type { ScopePolicy, ScopePolicyFn } from "@niwa-labs/core";
import { z } from "zod";

/** The id the grant of a live scope has when no stored grant stands under it: only a scope speaks for it. */
export const SCOPE_GRANT_ID = grantId("scope");

/** What resolving the live policies of a request came to. */
export type ScopeVerdict =
  /** The request is held to this grant too. */
  | { readonly kind: "scoped"; readonly grant: Grant }
  /** The policy could not be had: the request is denied. */
  | { readonly kind: "failed"; readonly reason: string };

/** The key of a principal in the tables of bindings. */
function keyOf(principal: Principal): string {
  return `${principal.kind}:${principal.id}`;
}

/** A policy as a grant: a grant is checked again, rules are parsed as they are written; anything else throws. */
export function policyGrant(value: unknown): Grant {
  if (Array.isArray(value)) return grant(z.array(RuleSpecSchema).parse(value));
  if (value !== null && typeof value === "object" && Array.isArray((value as { rules?: unknown }).rules)) {
    const rules = (value as { rules: readonly Parameters<typeof specOf>[0][] }).rules;
    return grant(rules.map(specOf));
  }
  throw new TypeError("a policy is a grant or a list of rules");
}

/** The live policies bound to principals: for the work a session or a run does while the binding stands. */
export class ScopeBindings {
  private readonly bound = new Map<string, Set<ScopePolicyFn>>();
  private readonly required = new Map<string, number>();

  /** Hold a principal to a policy until the returned function is called. Policies bound to one principal all apply. */
  bind(principal: Principal, policy: ScopePolicyFn): () => void {
    if (typeof policy !== "function") throw new TypeError("a scope policy is a function");
    const key = keyOf(principal);
    const held = this.bound.get(key) ?? new Set<ScopePolicyFn>();
    // A function bound twice is two bindings: each is released by its own call.
    const entry: ScopePolicyFn = (caller) => policy(caller);
    held.add(entry);
    this.bound.set(key, held);
    return () => {
      const now = this.bound.get(key);
      now?.delete(entry);
      if (now?.size === 0) this.bound.delete(key);
    };
  }

  /** Declare that a principal must be held to a bound policy: with none bound, every call it makes is denied. */
  require(principal: Principal): () => void {
    const key = keyOf(principal);
    this.required.set(key, (this.required.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.required.get(key) ?? 1) - 1;
      if (left <= 0) this.required.delete(key);
      else this.required.set(key, left);
    };
  }

  /** The policies of a principal; undefined when it is not scoped at all. An empty list is a scoped principal with no policy bound. */
  of(principal: Principal): readonly ScopePolicyFn[] | undefined {
    const key = keyOf(principal);
    const held = this.bound.get(key);
    if (held !== undefined) return [...held];
    return this.required.has(key) ? [] : undefined;
  }

  /** Whether any principal is scoped: the hot path of a call skips the work when none is. */
  get any(): boolean {
    return this.bound.size > 0 || this.required.size > 0;
  }
}

/** Compute the live policies of one request and hold them together: a failure of any is a failure of all. */
export async function resolveScope(policies: readonly ScopePolicyFn[], caller?: Caller): Promise<ScopeVerdict> {
  if (policies.length === 0) return { kind: "failed", reason: "no live scope is bound for this principal: it is denied" };
  let held: Grant | undefined;
  for (const policy of policies) {
    let next: Grant;
    try {
      const value: ScopePolicy = await policy(caller);
      next = policyGrant(value);
    } catch (error) {
      return { kind: "failed", reason: `the live policy failed, so the call is denied: ${error instanceof Error ? error.message : String(error)}` };
    }
    held = held === undefined ? next : intersect(held, next);
  }
  return { kind: "scoped", grant: held ?? grant([]) };
}

/**
 * What a principal stands on once the live policy is held to it: the stored grant narrowed to what the
 * policy lets through, or the policy alone for a caller nothing limits. Closed and switched-off standings
 * stay as they are: the policy cannot open what the grant shut.
 */
export function scopedStanding(standing: Standing, policy: Grant, opts: NarrowOptions): Standing {
  switch (standing.kind) {
    case "closed":
    case "off":
      return standing;
    case "unlimited":
      return { kind: "limited", id: SCOPE_GRANT_ID, grant: policy };
    case "limited":
      // The owner's `*` is its own: a mask of the owner's does not stand for what the policy names by itself.
      return standing.id === OWNER_GRANT_ID
        ? { kind: "limited", id: SCOPE_GRANT_ID, grant: policy }
        : { kind: "limited", id: standing.id, grant: intersect(standing.grant, policy, opts) };
  }
}

/**
 * The `call` rules of a grant as they are written, without the `call:` of the default verb and with
 * `@target` and `ask` kept: what a session's `visible.actions` takes.
 */
export function visibleRules(of: Grant): RuleSpec[] {
  return of.rules
    .filter((entry) => entry.verb === "call")
    .map((entry) => {
      const text = ruleText(entry).replace(/^call:/, "");
      return entry.ask ? { do: text, ask: true as const } : text;
    });
}
