/**
 * Denials: the error a refused call throws, and the two reasons the owner's question ends in.
 * They are contracts any plugin may use; `decide`, which produces them, lives with the journal
 * runtime in intercept.ts.
 */

import type { GrantId, RecordId } from "./types.ts";

/**
 * What a refusal by a grant says: whose grant, and the rule it lacks.
 * The caller sees it as `denied { grant, missing }`; `record` is the decision, for `access.explain`.
 */
export interface DeniedDetails {
  readonly grant: GrantId;
  readonly missing: string;
  readonly record?: RecordId;
}

const DENIED_ERROR_MARK = Symbol.for("@niwa-labs/core/DeniedError");

/** The refusal of a call that was made outside an invocation: the code of the error is "Denied". */
export class DeniedError extends Error {
  readonly [DENIED_ERROR_MARK] = true;
  override name = "Denied";
  readonly code = "Denied";
  /** Why the call was refused. */
  readonly reason: string;
  /** Set when a grant refused it. */
  readonly denied: DeniedDetails | undefined;

  static override [Symbol.hasInstance](value: unknown): boolean {
    return (
      Function.prototype[Symbol.hasInstance].call(this, value) ||
      (typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[DENIED_ERROR_MARK] === true)
    );
  }

  constructor(reason: string, denied?: DeniedDetails) {
    super(reason);
    this.reason = reason;
    this.denied = denied;
  }
}

/** The reason of a call whose question nobody answered: no answer in time, a cancel, or nobody to ask. */
export const NOT_ANSWERED = "not answered";

/** The reason of a call whose question the owner refused. */
export const REFUSED_BY_OWNER = "refused by the owner";
