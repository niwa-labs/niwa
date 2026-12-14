/**
 * Surface sources, glance slices, scope-roots provider, and UI module manifest for `@niwa-labs/git`.
 *
 * Pure server module (zero React or UI SDK imports):
 * - Provides realpath-safe, segment-boundary `resolveCwdToRootAndWorktree(...)` and `SCOPE_ROOTS_PROVIDER`.
 * - Exposes `git.roots.source` and `git.worktrees.source` with keyed `affected(commit)` invalidation.
 * - Enforces auth-before-count and local-path redaction for `publicLine` and `model` audiences in `visible()`.
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import {
  defineSlice,
  defineSource,
  defineUiModule,
  target,
  type Change,
  type Commit,
  type Item,
  type Measure,
  type ReadContext,
  type ResolvedScope,
  type ScopeRootEntry,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/surface/contract";

import {
  gitHeadObserve,
  gitRootList,
  gitRootRegister,
  gitRootUnregister,
  gitWorktreeCreate,
  gitWorktreeList,
  gitWorktreePin,
  gitWorktreeRemove,
  gitWorktreeUnpin,
} from "./actions.ts";
import {
  CheckoutVerified,
  GitRootRegistered,
  GitRootUnregistered,
  GitRootUpdated,
  HeadMoved,
  RemoteUpdated,
  RootId,
  WorktreeCreated,
  WorktreePinned,
  WorktreeRemovalClaimed,
  WorktreeRemoved,
  WorktreeReserved,
  WorktreeUnpinned,
  type RootRemote,
  type RootSource,
  type WorktreeId,
  type WorktreeRemote,
} from "./record-types.ts";
import type { GitStore, StoredRootRow, WorktreeEntry } from "./store.ts";

const ROOT_RECORD_TYPES = new Set<string>([
  GitRootRegistered.name,
  GitRootUpdated.name,
  GitRootUnregistered.name,
]);

const WORKTREE_ID_RECORD_TYPES = new Set<string>([
  WorktreeReserved.name,
  CheckoutVerified.name,
  WorktreeCreated.name,
  WorktreePinned.name,
  WorktreeUnpinned.name,
  WorktreeRemovalClaimed.name,
  WorktreeRemoved.name,
]);

const WORKTREE_REF_RECORD_TYPES = new Set<string>([
  HeadMoved.name,
  RemoteUpdated.name,
]);

/** Safely resolve symlinks via `realpathSync`, walking up to the deepest existing ancestor if needed. */
export function safeRealpath(rawPath: string): string {
  const resolved = resolve(rawPath);
  try {
    return realpathSync(resolved);
  } catch {
    let current = resolved;
    const tail: string[] = [];
    for (;;) {
      const parent = dirname(current);
      if (parent === current) return resolved;
      tail.push(basename(current));
      current = parent;
      try {
        const realParent = realpathSync(current);
        return join(realParent, ...tail.reverse());
      } catch {
        // Continue walking up to an existing ancestor directory.
      }
    }
  }
}

/** Check strict directory segment-boundary containment: `/repo` never matches `/repo-2`. */
export function isPathWithin(candidate: string, base: string): boolean {
  const normBase = base.length > 1 && base.endsWith(sep) ? base.slice(0, -1) : base;
  const normCandidate = candidate.length > 1 && candidate.endsWith(sep) ? candidate.slice(0, -1) : candidate;
  if (normCandidate === normBase) return true;
  if (normBase === sep) return normCandidate.startsWith(sep);
  return normCandidate.startsWith(`${normBase}${sep}`);
}

/** Flat or materialized worktree shape accepted by `resolveCwdToRootAndWorktree`. */
export type ResolvableWorktree =
  | WorktreeEntry
  | {
      readonly id: WorktreeId;
      readonly path: string;
      readonly repo: string;
      readonly branch?: string;
      readonly rootId?: RootId | null;
    };

export interface ResolvedCwdMatch {
  readonly realCwd: string;
  readonly root: StoredRootRow | null;
  readonly worktree: ResolvableWorktree | null;
  readonly worktreeId: WorktreeId | null;
  readonly branch?: string;
}

function unwrapWorktree(entry: ResolvableWorktree): {
  readonly id: WorktreeId;
  readonly path: string;
  readonly repo: string;
  readonly branch?: string;
  readonly rootId: RootId | null;
} {
  if ("worktree" in entry) {
    return {
      id: entry.worktree.id,
      path: entry.worktree.path,
      repo: entry.worktree.repo,
      branch: entry.worktree.branch,
      rootId: entry.rootId ?? null,
    };
  }
  return {
    id: entry.id,
    path: entry.path,
    repo: entry.repo,
    ...(entry.branch === undefined ? {} : { branch: entry.branch }),
    rootId: entry.rootId ?? null,
  };
}

/**
 * Resolve a working directory `cwd` against registered roots and active worktrees using
 * `realpathSync` (with safe fallback when paths do not exist) and strict segment-boundary matching.
 */
export function resolveCwdToRootAndWorktree(
  cwd: string,
  roots: readonly StoredRootRow[],
  worktrees: readonly ResolvableWorktree[],
  worktreesRoot?: string,
): ResolvedCwdMatch {
  const realCwd = safeRealpath(cwd);
  if (roots.length === 0 && worktrees.length === 0) {
    return { realCwd, root: null, worktree: null, worktreeId: null };
  }

  const rootById = new Map<RootId, StoredRootRow>();
  const rootByRealLocal = new Map<string, StoredRootRow>();
  for (const root of roots) {
    rootById.set(root.id, root);
    rootByRealLocal.set(safeRealpath(root.local), root);
  }

  const realWorktreesRoot = worktreesRoot === undefined ? undefined : safeRealpath(worktreesRoot);
  const insideWorktrees = realWorktreesRoot !== undefined && isPathWithin(realCwd, realWorktreesRoot);

  let best:
    | {
        readonly len: number;
        readonly kind: "root" | "worktree";
        readonly root: StoredRootRow | null;
        readonly worktree: ResolvableWorktree | null;
        readonly worktreeId: WorktreeId | null;
        readonly branch?: string;
      }
    | undefined;

  if (!insideWorktrees) {
    for (const root of roots) {
      const realRoot = safeRealpath(root.local);
      if (!isPathWithin(realCwd, realRoot)) continue;
      if (best === undefined || realRoot.length > best.len) {
        best = {
          len: realRoot.length,
          kind: "root",
          root,
          worktree: null,
          worktreeId: null,
          branch: root.base,
        };
      }
    }
  }

  for (const rawWt of worktrees) {
    const wt = unwrapWorktree(rawWt);
    const realWt = safeRealpath(wt.path);
    if (!isPathWithin(realCwd, realWt)) continue;
    const linkedRoot =
      (wt.rootId !== null ? rootById.get(wt.rootId) : undefined) ??
      rootByRealLocal.get(safeRealpath(wt.repo)) ??
      null;
    if (best === undefined || realWt.length > best.len || (realWt.length === best.len && best.kind === "root")) {
      best = {
        len: realWt.length,
        kind: "worktree",
        root: linkedRoot,
        worktree: rawWt,
        worktreeId: wt.id,
        ...(wt.branch === undefined ? {} : { branch: wt.branch }),
      };
    }
  }

  if (best === undefined) {
    return { realCwd, root: null, worktree: null, worktreeId: null };
  }
  return {
    realCwd,
    root: best.root,
    worktree: best.worktree,
    worktreeId: best.worktreeId,
    ...(best.branch === undefined ? {} : { branch: best.branch }),
  };
}

/** Optional live git standing details for a root or worktree. */
export interface GitStandingInfo {
  readonly branch?: string;
  readonly head?: string;
  readonly dirty?: boolean;
  readonly ahead?: number;
}

/** Lightweight, zero-subprocess `.git/HEAD` reader for checked-out branch/commit info when present. */
function readGitHeadInfo(dir: string): { readonly branch?: string; readonly head?: string } {
  try {
    const dotGit = join(dir, ".git");
    if (!existsSync(dotGit)) return {};
    const stat = statSync(dotGit);
    let gitDir = dotGit;
    if (stat.isFile()) {
      const pointer = readFileSync(dotGit, "utf8").trim();
      if (!pointer.startsWith("gitdir:")) return {};
      const targetDir = pointer.slice("gitdir:".length).trim();
      gitDir = resolve(dir, targetDir);
    } else if (!stat.isDirectory()) {
      return {};
    }
    const headFile = join(gitDir, "HEAD");
    if (!existsSync(headFile)) return {};
    const raw = readFileSync(headFile, "utf8").trim();
    if (raw.startsWith("ref: ")) {
      const refName = raw.slice("ref: ".length).trim();
      const branch = refName.startsWith("refs/heads/") ? refName.slice("refs/heads/".length) : refName;
      let head: string | undefined;
      const refFile = join(gitDir, refName);
      if (existsSync(refFile)) {
        const refSha = readFileSync(refFile, "utf8").trim();
        if (/^[0-9a-f]{40,64}$/i.test(refSha)) head = refSha;
      }
      return { branch, ...(head === undefined ? {} : { head }) };
    }
    if (/^[0-9a-f]{40,64}$/i.test(raw)) {
      return { head: raw };
    }
  } catch {
    // Ignore unreadable or non-standard git metadata.
  }
  return {};
}

export interface GitRootSurfaceRow {
  readonly id: RootId;
  readonly rev: number;
  readonly name: string;
  readonly local: string;
  readonly remote: RootRemote | null;
  readonly base: string;
  readonly source: RootSource;
  readonly branch: string;
  readonly head?: string;
  readonly dirty?: boolean;
  readonly ahead?: number;
  readonly worktreeCount: number;
  readonly pinnedWorktreeCount: number;
  readonly updatedAt: number;
}

export interface GitRootSafeRow {
  readonly id: RootId;
  readonly rev: number;
  readonly name: string;
  /** Omitted for `publicLine` and `model` audiences. */
  readonly local?: string;
  readonly remote: RootRemote | null;
  readonly base: string;
  readonly source: RootSource;
  readonly branch: string;
  readonly head?: string;
  readonly dirty?: boolean;
  readonly ahead?: number;
  readonly worktreeCount: number;
  readonly pinnedWorktreeCount: number;
  readonly updatedAt: number;
  readonly redacted: boolean;
}

export interface GitWorktreeSurfaceRow {
  readonly id: WorktreeId;
  readonly description: string;
  readonly repo: string;
  readonly path: string;
  readonly branch: string;
  readonly base: string;
  readonly baseSha: string;
  readonly head?: string;
  readonly remote?: WorktreeRemote;
  readonly rootId?: RootId;
  readonly rootName?: string;
  readonly pinned: boolean;
  readonly pinCount: number;
  readonly dirty?: boolean;
  readonly ahead?: number;
  readonly createdAt: number;
}

export interface GitWorktreeSafeRow {
  readonly id: WorktreeId;
  readonly description: string;
  /** Omitted for `publicLine` and `model` audiences. */
  readonly repo?: string;
  /** Omitted for `publicLine` and `model` audiences. */
  readonly path?: string;
  readonly branch: string;
  readonly base: string;
  readonly baseSha: string;
  readonly head?: string;
  readonly remote?: WorktreeRemote;
  readonly rootId?: RootId;
  readonly rootName?: string;
  readonly pinned: boolean;
  readonly pinCount: number;
  readonly dirty?: boolean;
  readonly ahead?: number;
  readonly createdAt: number;
  readonly redacted: boolean;
}

export interface GitSurfaceDeps {
  readonly store: GitStore;
  readonly worktreesRoot?: () => string | undefined;
  readonly inspectRoot?: (row: StoredRootRow) => GitStandingInfo | undefined;
  readonly inspectWorktree?: (entry: WorktreeEntry) => GitStandingInfo | undefined;
}

function canViewGit(auth: ReadContext): boolean {
  return auth.isOwner || auth.canCall(gitRootList.name) || auth.canCall(gitWorktreeList.name);
}

function shouldRedactPaths(auth: ReadContext): boolean {
  return auth.audience === "publicLine" || auth.audience === "model";
}

function linkWorktreeToRoot(
  entry: WorktreeEntry,
  rootsById: ReadonlyMap<RootId, StoredRootRow>,
  rootsByRealLocal: ReadonlyMap<string, StoredRootRow>,
): StoredRootRow | undefined {
  if (entry.rootId !== undefined) {
    const byId = rootsById.get(entry.rootId);
    if (byId !== undefined) return byId;
  }
  return rootsByRealLocal.get(safeRealpath(entry.worktree.repo));
}

function shortSha(sha: string | undefined): string | undefined {
  return sha === undefined ? undefined : sha.slice(0, 7);
}

/** Build git `ScopeRootEntry[]` provider, sources, glance slices, and UI module manifest. */
export function createGitSurface(deps: GitSurfaceDeps): {
  readonly scopeRootsProvider: () => readonly ScopeRootEntry[];
  readonly rootsSource: Source<string, GitRootSurfaceRow, GitRootSafeRow>;
  readonly worktreesSource: Source<string, GitWorktreeSurfaceRow, GitWorktreeSafeRow>;
  readonly sources: readonly Source<any, any, any>[];
  readonly slices: readonly SliceSpec<any>[];
  readonly uiModule: UiModule;
} {
  const buildRootMaps = () => {
    const activeRoots = deps.store.activeRoots();
    const byId = new Map<RootId, StoredRootRow>();
    const byRealLocal = new Map<string, StoredRootRow>();
    for (const root of activeRoots) {
      byId.set(root.id, root);
      byRealLocal.set(safeRealpath(root.local), root);
    }
    return { activeRoots, byId, byRealLocal };
  };

  const buildRootRow = (
    row: StoredRootRow,
    liveWorktrees: readonly WorktreeEntry[],
    pinnedIds: ReadonlySet<string>,
    rootsById: ReadonlyMap<RootId, StoredRootRow>,
    rootsByRealLocal: ReadonlyMap<string, StoredRootRow>,
  ): GitRootSurfaceRow => {
    let worktreeCount = 0;
    let pinnedWorktreeCount = 0;
    for (const wt of liveWorktrees) {
      const owner = linkWorktreeToRoot(wt, rootsById, rootsByRealLocal);
      if (owner?.id === row.id) {
        worktreeCount += 1;
        if (pinnedIds.has(wt.worktree.id)) pinnedWorktreeCount += 1;
      }
    }
    const inspected = deps.inspectRoot?.(row);
    const headInfo = inspected === undefined ? readGitHeadInfo(row.local) : undefined;
    const branch = inspected?.branch ?? headInfo?.branch ?? row.base;
    const head = inspected?.head ?? headInfo?.head;
    return {
      id: row.id,
      rev: row.rev,
      name: row.name,
      local: row.local,
      remote: row.remoteHost === "" && row.remotePath === "" ? null : { host: row.remoteHost, path: row.remotePath },
      base: row.base,
      source: row.source,
      branch,
      ...(head === undefined ? {} : { head }),
      ...(inspected?.dirty === undefined ? {} : { dirty: inspected.dirty }),
      ...(inspected?.ahead === undefined ? {} : { ahead: inspected.ahead }),
      worktreeCount,
      pinnedWorktreeCount,
      updatedAt: row.updatedAt,
    };
  };

  const buildWorktreeRow = (
    entry: WorktreeEntry,
    rootsById: ReadonlyMap<RootId, StoredRootRow>,
    rootsByRealLocal: ReadonlyMap<string, StoredRootRow>,
  ): GitWorktreeSurfaceRow => {
    const owner = linkWorktreeToRoot(entry, rootsById, rootsByRealLocal);
    const pinCount = deps.store.pinCount(entry.worktree.id);
    const inspected = deps.inspectWorktree?.(entry);
    const headInfo = inspected === undefined ? readGitHeadInfo(entry.worktree.path) : undefined;
    const head = inspected?.head ?? entry.lastHead ?? headInfo?.head ?? entry.worktree.baseSha;
    const branch = inspected?.branch ?? headInfo?.branch ?? entry.worktree.branch;
    return {
      id: entry.worktree.id,
      description: entry.worktree.description,
      repo: entry.worktree.repo,
      path: entry.worktree.path,
      branch,
      base: entry.worktree.base,
      baseSha: entry.worktree.baseSha,
      ...(head === undefined ? {} : { head }),
      ...(entry.lastRemote === undefined ? {} : { remote: entry.lastRemote }),
      ...(owner === undefined ? {} : { rootId: owner.id, rootName: owner.name }),
      pinned: pinCount > 0,
      pinCount,
      ...(inspected?.dirty === undefined ? {} : { dirty: inspected.dirty }),
      ...(inspected?.ahead === undefined ? {} : { ahead: inspected.ahead }),
      createdAt: entry.at,
    };
  };

  const scopeRootsProvider = (): readonly ScopeRootEntry[] => {
    const { activeRoots, byId, byRealLocal } = buildRootMaps();
    const liveWorktrees = deps.store.live();
    const grouped = new Map<RootId, Array<{ readonly id: string; readonly path: string; readonly branch: string }>>();
    for (const entry of liveWorktrees) {
      const owner = linkWorktreeToRoot(entry, byId, byRealLocal);
      if (owner === undefined) continue;
      let list = grouped.get(owner.id);
      if (list === undefined) {
        list = [];
        grouped.set(owner.id, list);
      }
      list.push({
        id: entry.worktree.id,
        path: safeRealpath(entry.worktree.path),
        branch: entry.worktree.branch,
      });
    }
    return activeRoots.map((root) => {
      const headInfo = readGitHeadInfo(root.local);
      const wts = grouped.get(root.id);
      return {
        id: root.id,
        path: safeRealpath(root.local),
        name: root.name,
        branch: headInfo.branch ?? root.base,
        ...(wts === undefined || wts.length === 0 ? {} : { worktrees: wts }),
      };
    });
  };

  const rootsSource = defineSource<string, GitRootSurfaceRow, GitRootSafeRow>({
    id: "git.roots.source",
    warmPartitions: ["default"],
    key: (row) => row.id,
    affected(commit: Commit): readonly Change<string>[] {
      const keys = new Set<string>();
      let needsReset = false;
      const { byId, byRealLocal } = buildRootMaps();

      for (const record of commit.records) {
        if (ROOT_RECORD_TYPES.has(record.type)) {
          const id = (record.data as { readonly id?: unknown } | undefined)?.id;
          if (typeof id === "string" && id.length > 0) {
            keys.add(id);
          } else {
            needsReset = true;
          }
          continue;
        }

        if (WORKTREE_ID_RECORD_TYPES.has(record.type) || WORKTREE_REF_RECORD_TYPES.has(record.type)) {
          const data = record.data as {
            readonly id?: unknown;
            readonly worktree?: unknown;
            readonly rootId?: unknown;
            readonly repo?: unknown;
          } | undefined;
          if (typeof data?.rootId === "string" && data.rootId.length > 0) {
            keys.add(data.rootId);
            continue;
          }
          const wtId = WORKTREE_REF_RECORD_TYPES.has(record.type) ? data?.worktree : data?.id;
          if (typeof wtId === "string" && wtId.length > 0) {
            const entry = deps.store.get(wtId);
            if (entry !== undefined) {
              const owner = linkWorktreeToRoot(entry, byId, byRealLocal);
              if (owner !== undefined) {
                keys.add(owner.id);
                continue;
              }
            }
          }
          if (typeof data?.repo === "string" && data.repo.length > 0) {
            const owner = byRealLocal.get(safeRealpath(data.repo));
            if (owner !== undefined) keys.add(owner.id);
          }
        }
      }

      if (needsReset) return [{ kind: "reset", partition: "default" }];
      return keys.size > 0 ? [{ kind: "keys", keys: [...keys] }] : [];
    },
    snapshot(_partition, at) {
      const { activeRoots, byId, byRealLocal } = buildRootMaps();
      const liveWorktrees = deps.store.live();
      const pinnedIds = deps.store.pinnedWorktreeIds();
      const rows = activeRoots.map((root) => buildRootRow(root, liveWorktrees, pinnedIds, byId, byRealLocal));
      return { rows, rev: `git-roots:${String(at.seq)}:${String(rows.length)}`, observedAt: at.at };
    },
    lookup(keys, at) {
      const { byId, byRealLocal } = buildRootMaps();
      const liveWorktrees = deps.store.live();
      const pinnedIds = deps.store.pinnedWorktreeIds();
      const rows: GitRootSurfaceRow[] = [];
      for (const key of keys) {
        const parsed = RootId.safeParse(key);
        if (!parsed.success) continue;
        const root = deps.store.activeRootById(parsed.data);
        if (root !== undefined) {
          rows.push(buildRootRow(root, liveWorktrees, pinnedIds, byId, byRealLocal));
        }
      }
      return { rows, rev: `git-roots:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth: ReadContext, row: GitRootSurfaceRow): GitRootSafeRow | null {
      if (!canViewGit(auth)) return null;
      if (shouldRedactPaths(auth)) {
        const { local: _omitted, ...safe } = row;
        return { ...safe, redacted: true };
      }
      return { ...row, redacted: false };
    },
    inScope(scope: ResolvedScope, row: GitRootSafeRow): boolean {
      if (scope.kind === "empty") return false;
      if (scope.root !== undefined) return row.id === scope.root;
      if (scope.cwd !== undefined) {
        const matched = resolveCwdToRootAndWorktree(
          scope.cwd,
          deps.store.activeRoots(),
          deps.store.live(),
          deps.worktreesRoot?.(),
        );
        if (matched.root !== null) return row.id === matched.root.id;
        return scope.kind === "global";
      }
      return true;
    },
  });

  const worktreesSource = defineSource<string, GitWorktreeSurfaceRow, GitWorktreeSafeRow>({
    id: "git.worktrees.source",
    warmPartitions: ["default"],
    key: (row) => row.id,
    affected(commit: Commit): readonly Change<string>[] {
      const keys = new Set<string>();
      let needsReset = false;

      for (const record of commit.records) {
        if (WORKTREE_ID_RECORD_TYPES.has(record.type)) {
          const id = (record.data as { readonly id?: unknown } | undefined)?.id;
          if (typeof id === "string" && id.length > 0) {
            keys.add(id);
          } else {
            needsReset = true;
          }
          continue;
        }

        if (WORKTREE_REF_RECORD_TYPES.has(record.type)) {
          const wt = (record.data as { readonly worktree?: unknown } | undefined)?.worktree;
          if (typeof wt === "string" && wt.length > 0) {
            keys.add(wt);
          } else {
            needsReset = true;
          }
          continue;
        }

        if (ROOT_RECORD_TYPES.has(record.type)) {
          const id = (record.data as { readonly id?: unknown } | undefined)?.id;
          const parsed = RootId.safeParse(id);
          if (!parsed.success) {
            needsReset = true;
            continue;
          }
          const rootRow = deps.store.rootById(parsed.data);
          const realRootLocal = rootRow === undefined ? undefined : safeRealpath(rootRow.local);
          for (const wt of deps.store.live()) {
            if (wt.rootId === parsed.data || (realRootLocal !== undefined && safeRealpath(wt.worktree.repo) === realRootLocal)) {
              keys.add(wt.worktree.id);
            }
          }
        }
      }

      if (needsReset) return [{ kind: "reset", partition: "default" }];
      return keys.size > 0 ? [{ kind: "keys", keys: [...keys] }] : [];
    },
    snapshot(_partition, at) {
      const { byId, byRealLocal } = buildRootMaps();
      const rows = deps.store.live().map((entry) => buildWorktreeRow(entry, byId, byRealLocal));
      return { rows, rev: `git-worktrees:${String(at.seq)}:${String(rows.length)}`, observedAt: at.at };
    },
    lookup(keys, at) {
      const { byId, byRealLocal } = buildRootMaps();
      const rows: GitWorktreeSurfaceRow[] = [];
      for (const key of keys) {
        const entry = deps.store.get(key);
        if (entry !== undefined && !entry.removed) {
          rows.push(buildWorktreeRow(entry, byId, byRealLocal));
        }
      }
      return { rows, rev: `git-worktrees:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth: ReadContext, row: GitWorktreeSurfaceRow): GitWorktreeSafeRow | null {
      if (!canViewGit(auth)) return null;
      if (shouldRedactPaths(auth)) {
        const { repo: _repo, path: _path, ...safe } = row;
        return {
          ...safe,
          description: auth.audience === "publicLine" ? "Рабочее дерево" : row.description,
          redacted: true,
        };
      }
      return { ...row, redacted: false };
    },
    inScope(scope: ResolvedScope, row: GitWorktreeSafeRow): boolean {
      if (scope.kind === "empty") return false;
      if (scope.root !== undefined) return row.rootId === scope.root;
      if (scope.worktree !== undefined) return row.id === scope.worktree;
      if (scope.cwd !== undefined) {
        const matched = resolveCwdToRootAndWorktree(
          scope.cwd,
          deps.store.activeRoots(),
          deps.store.live(),
          deps.worktreesRoot?.(),
        );
        if (matched.root !== null) return row.rootId === matched.root.id;
        if (matched.worktreeId !== null) return row.id === matched.worktreeId;
        return scope.kind === "global";
      }
      return true;
    },
  });

  const hereSlice = defineSlice<GitRootSafeRow>({
    id: "git.here",
    source: rootsSource,
    title: "Текущий репозиторий",
    more: target.screen("git.workspace"),
    scopeMode: "project",
    select(row, ctx): boolean {
      if (ctx.scope.root !== undefined) {
        return row.id === ctx.scope.root;
      }
      if (ctx.scope.cwd !== undefined) {
        const matched = resolveCwdToRootAndWorktree(
          ctx.scope.cwd,
          deps.store.activeRoots(),
          deps.store.live(),
          deps.worktreesRoot?.(),
        );
        return matched.root?.id === row.id;
      }
      return false;
    },
    project(row, ctx): Item | null {
      let activeWt: WorktreeEntry | undefined;
      if (ctx.scope.worktree !== undefined) {
        const candidate = deps.store.get(ctx.scope.worktree);
        if (candidate !== undefined && !candidate.removed) activeWt = candidate;
      } else if (ctx.scope.cwd !== undefined) {
        const matched = resolveCwdToRootAndWorktree(
          ctx.scope.cwd,
          deps.store.activeRoots(),
          deps.store.live(),
          deps.worktreesRoot?.(),
        );
        if (matched.worktree !== null && "worktree" in matched.worktree) {
          activeWt = matched.worktree;
        }
      }

      const wtStanding = activeWt === undefined ? undefined : deps.inspectWorktree?.(activeWt);
      const wtHeadInfo =
        activeWt !== undefined && wtStanding === undefined ? readGitHeadInfo(activeWt.worktree.path) : undefined;
      const branch =
        wtStanding?.branch ??
        wtHeadInfo?.branch ??
        activeWt?.worktree.branch ??
        ctx.scope.branch ??
        row.branch;
      const head =
        wtStanding?.head ??
        activeWt?.lastHead ??
        wtHeadInfo?.head ??
        activeWt?.worktree.baseSha ??
        row.head;
      const dirty = wtStanding?.dirty ?? row.dirty;
      const ahead = wtStanding?.ahead ?? row.ahead;

      const measures: Measure[] = [];
      if (ahead !== undefined && ahead > 0) {
        measures.push({ kind: "count", value: ahead, label: "ahead" });
      }
      if (row.worktreeCount > 0) {
        measures.push({ kind: "count", value: row.worktreeCount, label: "worktrees" });
      }

      const detailParts: string[] = [];
      const sha = shortSha(head);
      if (sha !== undefined) detailParts.push(`HEAD ${sha}`);
      if (dirty === true) detailParts.push("dirty");
      else if (dirty === false) detailParts.push("clean");
      if (ahead !== undefined && ahead > 0) detailParts.push(`+${String(ahead)} ahead`);
      if (activeWt !== undefined) detailParts.push(`worktree ${activeWt.worktree.id}`);
      if (!row.redacted && row.local !== undefined) detailParts.push(row.local);

      return {
        id: activeWt === undefined ? `git/here/${row.id}` : `git/here/${row.id}/${activeWt.worktree.id}`,
        subject: { kind: "git-root", id: row.id },
        severity: dirty === true ? "notice" : "info",
        short: `${row.name} (${branch})${dirty === true ? " *" : ""}${ahead !== undefined && ahead > 0 ? ` +${String(ahead)}` : ""}`,
        title: activeWt === undefined ? `${row.name} · ${branch}` : `${row.name} · ${branch} (${activeWt.worktree.id})`,
        ...(detailParts.length === 0 ? {} : { subtitle: detailParts.join(" · ") }),
        origin: "system",
        measures,
        open: target.screen("git.workspace", { root: row.id }),
        commands: [gitWorktreeCreate.name, gitHeadObserve.name],
        root: row.id,
        sortAt: row.updatedAt,
      };
    },
  });

  const worktreesSlice = defineSlice<GitWorktreeSafeRow>({
    id: "git.worktrees",
    source: worktreesSource,
    title: "Рабочие деревья",
    more: target.screen("git.workspace"),
    scopeMode: "project",
    project(row): Item {
      const measures: Measure[] = [];
      if (row.pinned) {
        measures.push({ kind: "count", value: row.pinCount, label: "pins" });
      }
      if (row.ahead !== undefined && row.ahead > 0) {
        measures.push({ kind: "count", value: row.ahead, label: "ahead" });
      }

      const subtitleParts: string[] = [];
      if (row.rootName !== undefined) subtitleParts.push(row.rootName);
      if (row.pinned) subtitleParts.push(`закреплено (${String(row.pinCount)})`);
      if (row.dirty === true) subtitleParts.push("dirty");
      const sha = shortSha(row.head);
      if (sha !== undefined) subtitleParts.push(sha);
      if (!row.redacted && row.path !== undefined) subtitleParts.push(row.path);

      return {
        id: `git/worktree/${row.id}`,
        subject: { kind: "worktree", id: row.id },
        severity: row.dirty === true ? "notice" : row.pinned || (row.ahead !== undefined && row.ahead > 0) ? "info" : "quiet",
        short: `${row.branch}${row.pinned ? " [pin]" : ""}`,
        title: row.redacted
          ? `${row.branch}${row.pinned ? " · закреплено" : ""}`
          : `${row.branch} · ${row.description}`,
        ...(subtitleParts.length === 0 ? {} : { subtitle: subtitleParts.join(" · ") }),
        origin: "system",
        measures,
        open: target.screen("git.workspace", { worktree: row.id }),
        commands: [row.pinned ? gitWorktreeUnpin.name : gitWorktreePin.name, gitWorktreeRemove.name],
        ...(row.rootId === undefined ? {} : { root: row.rootId }),
        sortAt: row.createdAt,
      };
    },
  });

  return {
    scopeRootsProvider,
    rootsSource,
    worktreesSource,
    sources: [rootsSource, worktreesSource],
    slices: [hereSlice, worktreesSlice],
    uiModule: gitUiModule(),
  };
}

/** Static `UiModule` manifest for `@niwa-labs/git`. */
export function gitUiModule(): UiModule {
  return defineUiModule({
    id: "git",
    entry: fileURLToPath(new URL("./ui/index.tsx", import.meta.url)),
    screens: [
      {
        id: "git.workspace",
        title: "Git",
        params: z.object({
          root: z.string().optional(),
          worktree: z.string().optional(),
        }),
        layouts: ["full", "pane"],
        commands: [
          gitRootRegister.name,
          gitRootUnregister.name,
          gitWorktreeCreate.name,
          gitWorktreePin.name,
          gitWorktreeUnpin.name,
          gitWorktreeRemove.name,
          gitHeadObserve.name,
        ],
        description: "Зарегистрированные корни репозиториев и рабочие деревья",
      },
    ],
  });
}
