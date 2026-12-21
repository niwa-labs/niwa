/**
 * Session origin classification.
 *
 * A session started by an internal host or plugin handler is background work: the statusline and
 * activity selectors treat it as system activity instead of a user-facing agent session. Owner,
 * workflow-run, session and interactive client callers stay visible, and an explicit `background`
 * flag on `session.start` overrides the default.
 */

import type { Caller } from "@niwa-labs/core";

import type { OriginKind } from "./contracts.ts";

/** The verified origin category of a caller (the same vocabulary operations use). */
export function originKindOfCaller(caller: Caller): OriginKind {
  if (caller.kind === "host") return "host";
  if (caller.kind === "handler") return "handler";
  if (caller.kind === "client") {
    if (caller.principal?.kind === "owner") return "owner";
    if (caller.principal?.kind === "run") return "workflow";
    if (caller.principal?.kind === "session") return "session";
    return "client";
  }
  return "client";
}

/** Origins that are internal background work unless the caller says otherwise. */
export function isBackgroundOrigin(originKind: OriginKind): boolean {
  return originKind === "host" || originKind === "handler";
}

/**
 * Whether a session is background work.
 *
 * Only non-client internal origins (host and handler) may be background, and they default to it;
 * an explicit `background` flag lets such a caller opt out. Owner, workflow-run, session and
 * interactive client sessions are never background, even when the flag asks for it.
 */
export function classifySessionBackground(originKind: OriginKind, requested?: boolean): boolean {
  if (!isBackgroundOrigin(originKind)) return false;
  return requested ?? true;
}
