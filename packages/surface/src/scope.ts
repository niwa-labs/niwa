/**
 * Audience clamping, timezone local-hour resolution, and realpath-safe git root/worktree scope resolution (§2.4).
 */

import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";

import { isOwnerGrant, type Caller, type Grant, type Principal } from "@niwa-labs/core";

import type { Audience, ResolvedScope, ScopeHint, ScopeRootEntry } from "./contract.ts";

const AUDIENCE_RANK: Readonly<Record<Audience, number>> = {
  publicLine: 0,
  model: 1,
  delegate: 2,
  owner: 3,
};

/** Compute the server-enforced ceiling audience for a caller's identity and grant. */
export function maxAudienceFor(
  caller: Caller,
  principal: Principal,
  grant: Grant | "unlimited",
): Audience {
  if (caller.kind === "host") return "owner";
  if (principal.kind === "owner" && (grant === "unlimited" || isOwnerGrant(grant))) {
    return "owner";
  }
  if (principal.kind === "session" || principal.kind === "run") {
    return "model";
  }
  if (principal.kind === "plugin" || principal.kind === "client") {
    // Unauthenticated or default-only client (no real privileges) is clamped to publicLine.
    if (grant === "unlimited") return "delegate";
    if (grant.rules.length === 0) return "publicLine";
    return "delegate";
  }
  return "publicLine";
}

/** Clamp requested audience against the server-allowed ceiling (client may only narrow, never elevate). */
export function resolveAudience(
  caller: Caller,
  principal: Principal,
  grant: Grant | "unlimited",
  requested?: Audience,
): Audience {
  const ceiling = maxAudienceFor(caller, principal, grant);
  if (requested === undefined) return ceiling;
  return AUDIENCE_RANK[requested] <= AUDIENCE_RANK[ceiling] ? requested : ceiling;
}

/** Extract the canonical Principal for any Caller. */
export function principalOfCaller(caller: Caller): Principal {
  if (caller.kind === "host") {
    return { kind: "owner", id: "host" as Principal["id"] };
  }
  if (caller.kind === "handler") {
    return { kind: "plugin", id: String(caller.handler) as Principal["id"] };
  }
  if (caller.principal !== undefined) {
    return caller.principal;
  }
  return { kind: "client", id: String(caller.id) as Principal["id"] };
}

/** Safely normalize a filesystem path using realpath when it exists, falling back to `path.resolve`. */
function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/** Check strict directory boundary containment: `candidate` equals `base` or lies strictly inside `base/`. */
function pathWithin(candidate: string, base: string): boolean {
  if (candidate === base) return true;
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  return candidate.startsWith(prefix);
}

/**
 * Resolve a `ScopeHint` against accessible registered git roots and worktrees.
 * - Matches `cwd` via realpath and strict directory boundaries (never `/repo-foo` for `/repo`).
 * - Active worktree takes priority over parent repo root when both match.
 * - Never auto-binds parallel sessions from a shared `cwd`.
 * - Explicit unknown/inaccessible `root` yields `{ kind: "empty", reason: "unknown_or_inaccessible_root" }`.
 */
export function resolveScope(
  hint: ScopeHint | undefined,
  roots: readonly ScopeRootEntry[],
): ResolvedScope {
  if (hint === undefined || hint.global === true) {
    return { kind: "global" };
  }

  // Explicit run scope
  if (hint.run !== undefined && hint.session === undefined && hint.root === undefined && hint.cwd === undefined) {
    return { kind: "run", run: hint.run };
  }

  // Resolve project from explicit root or cwd
  let matchedRoot: ScopeRootEntry | undefined;
  let matchedWorktree: { readonly path: string; readonly branch?: string; readonly id?: string } | undefined;
  let resolvedCwd: string | undefined;

  if (hint.root !== undefined) {
    matchedRoot = roots.find((r) => r.id === hint.root || r.name === hint.root);
    if (matchedRoot === undefined) {
      // Unknown explicitly requested project returns empty scope with safe reason (no leak of private names).
      return { kind: "empty", reason: "unknown_or_inaccessible_root" };
    }
  }

  if (hint.cwd !== undefined) {
    resolvedCwd = safeRealpath(hint.cwd);
    let bestLen = -1;
    let bestRoot: ScopeRootEntry | undefined;
    let bestWt: { readonly path: string; readonly branch?: string; readonly id?: string } | undefined;

    for (const root of roots) {
      if (matchedRoot !== undefined && root.id !== matchedRoot.id) continue;
      // Check worktrees first (more specific than parent root).
      for (const wt of root.worktrees ?? []) {
        const wtReal = safeRealpath(wt.path);
        if (pathWithin(resolvedCwd, wtReal) && wtReal.length > bestLen) {
          bestLen = wtReal.length;
          bestRoot = root;
          bestWt = wt;
        }
      }
      const rootReal = safeRealpath(root.path);
      if (pathWithin(resolvedCwd, rootReal) && rootReal.length > bestLen) {
        bestLen = rootReal.length;
        bestRoot = root;
        bestWt = undefined;
      }
    }

    if (bestRoot !== undefined) {
      matchedRoot = bestRoot;
      matchedWorktree = bestWt;
    }
  }

  if (hint.session !== undefined) {
    return {
      kind: "session",
      session: hint.session,
      ...(hint.run === undefined ? {} : { run: hint.run }),
      ...(matchedRoot === undefined
        ? {}
        : {
            root: matchedRoot.id,
            rootPath: matchedRoot.path,
            ...(matchedRoot.name === undefined ? {} : { rootName: matchedRoot.name }),
            ...((matchedWorktree?.branch ?? matchedRoot.branch) === undefined
              ? {}
              : { branch: matchedWorktree?.branch ?? matchedRoot.branch }),
          }),
      ...(matchedWorktree === undefined ? {} : { worktree: matchedWorktree.id ?? matchedWorktree.path }),
      ...(resolvedCwd === undefined ? {} : { cwd: resolvedCwd }),
    };
  }

  if (hint.run !== undefined) {
    return {
      kind: "run",
      run: hint.run,
      ...(matchedRoot === undefined
        ? {}
        : {
            root: matchedRoot.id,
            rootPath: matchedRoot.path,
            ...(matchedRoot.name === undefined ? {} : { rootName: matchedRoot.name }),
          }),
    };
  }

  if (matchedRoot !== undefined) {
    const branch = matchedWorktree?.branch ?? matchedRoot.branch;
    return {
      kind: "project",
      root: matchedRoot.id,
      rootPath: matchedRoot.path,
      ...(matchedRoot.name === undefined ? {} : { rootName: matchedRoot.name }),
      ...(branch === undefined ? {} : { branch }),
      ...(matchedWorktree === undefined ? {} : { worktree: matchedWorktree.id ?? matchedWorktree.path }),
      ...(resolvedCwd === undefined ? {} : { cwd: resolvedCwd }),
    };
  }

  // `cwd` did not match any known git root -> stay global cleanly (no false empty error).
  return resolvedCwd === undefined ? { kind: "global" } : { kind: "global", cwd: resolvedCwd };
}

/** Deterministic string key for a normalized `ResolvedScope` (used in derived cache keys). */
export function scopeCacheKey(scope: ResolvedScope): string {
  return [
    scope.kind,
    scope.root ?? "",
    scope.worktree ?? "",
    scope.session ?? "",
    scope.run ?? "",
  ].join("|");
}

/** Compute local hour (0-23) in the configured IANA timezone (or host local time). */
export function localHourAt(nowMs: number, timeZone?: string): number {
  const date = new Date(nowMs);
  if (timeZone !== undefined && timeZone.length > 0) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        hour: "numeric",
        hour12: false,
        timeZone,
      }).formatToParts(date);
      const hourPart = parts.find((p) => p.type === "hour")?.value;
      if (hourPart !== undefined) {
        const h = Number(hourPart);
        if (Number.isInteger(h)) return h % 24;
      }
    } catch {
      // Fallback to host local hour if timezone string is invalid.
    }
  }
  return date.getHours();
}
