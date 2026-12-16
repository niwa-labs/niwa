/**
 * The git module: worktrees an agent works in, beside the owner's checkout.
 *
 * - **git.worktree.create** makes a worktree of a repository on a new branch `wt-<hex>`, the same as
 *   its id, in `<home>/worktrees/<id>`. The base is the one asked for, else the repository's current
 *   branch (its commit when HEAD is detached). The ignored files `<repo>/.worktreeinclude` lists are
 *   copied in, as clones where the file system makes them.
 * - **git.worktree.list** shows the worktrees, and flags a recorded one whose directory is gone and a
 *   directory in the store that no record names.
 * - **git.worktree.get** shows one, with how it stands now: dirty, commits ahead of its base, its
 *   head and the verified remote of its base.
 * - **git.worktree.remove** removes the directory and the branch. It refuses a worktree that is
 *   dirty, ahead of its base (on its branch or on the head of its checkout) or cannot be read,
 *   unless forced; git's own refusal (a locked worktree) stands without force.
 * - **git.head.observe** records `git.head.moved` for each worktree whose head is on another commit
 *   than the last one recorded for it, and `git.remote.updated` for each whose verified remote is
 *   another than the last recorded. The module looks by itself when a session's turn ends in a
 *   worktree, and names that session in the record; a run that looks is who its record is of.
 *
 * The list and a get show each worktree's head and the remote its base pushes to, verified from the
 * repository's configuration, so what happens on a forge can be tied to the worktrees of its project.
 *
 * The cleanup of old worktrees is a built-in workflow of the module (`workflows/worktree-cleanup.ts`), on a timer
 * the module offers: every day it reads the list and removes what is older than `cleanup.days`, clean and merged.
 * `git({ cleanup: false })` turns it off; the host needs the timers and the workflow module for it.
 *
 * Niwa never merges: the branch is what the work left, and merging it is the agent's or the owner's.
 * The id is issued from the record that reserves the worktree (its repository, base commit, branch and
 * directory, written before the checkout), so a replayed create finds what it made and makes the same.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import {
  CatchableError,
  DEFAULT_PAGE_LIMIT,
  EntityDescription,
  ValidationError,
  action,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  idSchema,
  match as matchGrant,
  recordId,
  stableJson,
} from "@niwa-labs/core";
import type { ActionContext, AskScope, Caller, Grant, RecordId, SessionRef } from "@niwa-labs/core";
import { BUILTIN_WORKFLOW, TIMER_OFFER, plugin } from "@niwa-labs/plugin";
import type { Plugin, Subscriber } from "@niwa-labs/plugin";
import { GLANCE_SLICE, SCOPE_ROOTS_PROVIDER, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/surface/contract";

import {
  RootsConfig,
  gitCleanupConfig,
  gitHeadObserve,
  gitRootGet,
  gitRootList,
  gitRootMatch,
  gitRootRegister,
  gitRootResolve,
  gitRootUnregister,
  gitWorktreeCleanup,
  gitWorktreeCreate,
  gitWorktreeGet,
  gitWorktreeList,
  gitWorktreePin,
  gitWorktreeRemove,
  gitWorktreeUnpin,
  rootPathTarget,
} from "./actions.ts";
import type { WorktreeEntity, WorktreeListItem, WorktreeStateFilter } from "./actions.ts";
import { aheadOf, branchOf, commitOf, commonDirOf, copyIncluded, currentBase, gitOut, gitRun, headOf, isDirty, repoOf, topOf, verifiedRemote } from "./git.ts";
import { registeredWorktree, verifyCheckout } from "./registration.ts";
export { registeredWorktree } from "./registration.ts";
import {
  RootRefusal,
  authorizeRootRead,
  authorizeRootWrite,
  isExactRootMatch,
  matchCwd,
  newRootId,
  reconcileRootsConfig,
  verifyRootAsync,
  worktreesOf,
} from "./roots.ts";
import type { VerifiedRoot } from "./roots.ts";
export { RootRefusal, worktreesOf } from "./roots.ts";
export type { RootRefusalCode } from "./roots.ts";
import { tryResolveWorktreeGrants } from "./sandbox.ts";
export {
  GitMetadataRefusal,
  linkedCheckoutReads,
  WorktreeSandboxGrants,
  resolveWorktreeGrants,
  tryResolveWorktreeGrants,
  worktreeGrantsFor,
} from "./sandbox.ts";
export type { GitSandboxRefusalCode, WorktreeTarget } from "./sandbox.ts";
import {
  CheckoutVerified,
  GitRootRegistered,
  GitRootUnregistered,
  GitRootUpdated,
  HeadMoved,
  RemoteUpdated,
  WorktreeCreated,
  WorktreePinned,
  WorktreeRemovalClaimed,
  WorktreeRemoved,
  WorktreeReserved,
  WorktreeUnpinned,
} from "./record-types.ts";
import type { RemovalMatch, Worktree, WorktreeCleanupPolicy, WorktreeId } from "./record-types.ts";
import {
  GIT_MIGRATIONS,
  GitStore,
  gitRootsTable,
  gitSessionCwdsTable,
  gitWorktreePinsTable,
  gitWorktreesTable,
  toRootRecord,
} from "./store.ts";
import type { StoredRootRow, StoredWorktreePin, WorktreeEntry } from "./store.ts";
import { createGitSurface } from "./surface.ts";

const DAY_MS = 86_400_000;

/** Why a worktree action did not do what it was asked. */
export type WorktreeRefusalCode =
  | "not-a-repo"
  | "unknown-base"
  | "occupied"
  | "dirty"
  | "ahead"
  | "orphan"
  | "unverifiable"
  | "changed"
  | "pinned"
  | "forbidden";

/**
 * A refusal of the git module: the code says which, the message says why. It is the caller's to
 * catch (a cleanup that finds a worktree changed since it looked keeps it and goes on), so it is not
 * a failed step.
 */
export class WorktreeRefusal extends CatchableError {
  override name = "WorktreeRefusal";
  override readonly code: WorktreeRefusalCode;

  constructor(code: WorktreeRefusalCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Stable owner scope string recorded on durable worktree pins. */
function pinOwnerOf(caller: Caller): string {
  if (caller.kind === "host") return "host";
  if (caller.kind === "handler") return `handler:${caller.handler}`;
  if (caller.principal !== undefined) return `${caller.principal.kind}:${caller.principal.id}`;
  return `client:${caller.id}`;
}

/** Whether `caller` has owner or host-level authority over worktree pins. */
function isPinOwnerCaller(caller: Caller, rights: Grant | "unlimited"): boolean {
  return (
    rights === "unlimited" ||
    caller.kind === "host" ||
    caller.kind === "handler" ||
    (caller.kind === "client" && caller.principal?.kind === "owner")
  );
}

/** Enforce owner or explicit non-wildcard grant for `git.worktree.pin` / `git.worktree.unpin`. */
function authorizeWorktreePin(
  actionName: "git.worktree.pin" | "git.worktree.unpin",
  caller: Caller,
  rights: Grant | "unlimited",
  id: WorktreeId,
  answered: AskScope | undefined,
): void {
  if (rights === "unlimited" || isPinOwnerCaller(caller, rights)) return;
  const matched = matchGrant(rights, "call", actionName, id, { irreversible: true });
  if (matched === undefined || (matched.ask && answered === undefined)) {
    throw new WorktreeRefusal("forbidden", `${actionName} requires the owner or an explicit grant for this action`);
  }
}

/** Enforce owner or explicit non-wildcard grant for releasing a pin inside `git.worktree.cleanup`. */
function authorizeWorktreeCleanupUnpin(
  caller: Caller,
  rights: Grant | "unlimited",
  id: WorktreeId,
  answered: AskScope | undefined,
): void {
  if (rights === "unlimited" || isPinOwnerCaller(caller, rights)) return;
  const matched =
    matchGrant(rights, "call", "git.worktree.cleanup", id, { irreversible: true }) ??
    matchGrant(rights, "call", "git.worktree.unpin", id, { irreversible: true });
  if (matched === undefined || (matched.ask && answered === undefined)) {
    throw new WorktreeRefusal("forbidden", "git.worktree.cleanup with holder requires the owner or an explicit grant");
  }
}

/**
 * Whether `caller` may release or re-assert an existing holder pin owned by `existingOwner`.
 * Owners/handlers may manage any pin; explicitly granted workflow runs may manage run-owned pins
 * across continuation epochs (`continueAsNew`); other principals may only manage their own pins.
 */
function canManageExistingPin(caller: Caller, rights: Grant | "unlimited", existingOwner: string): boolean {
  if (isPinOwnerCaller(caller, rights)) return true;
  if (pinOwnerOf(caller) === existingOwner) return true;
  if (caller.kind === "client" && caller.principal?.kind === "run" && existingOwner.startsWith("run:")) {
    return true;
  }
  return false;
}

/** The record an action writes first: the seed of what it makes, the same when the step is made again. */
function birthOf(ctx: ActionContext): RecordId {
  return recordId(`${ctx.operationId}/emit/1`);
}

/** The path with its links resolved, when it exists. */
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Whether `path` is `dir` or inside it. */
function within(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}${sep}`);
}

/** How a worktree stands, as the list and a get show it. */
type Standing = Pick<WorktreeEntity, "dirty" | "aheadOfBase" | "head" | "remote">;

/** How a worktree stands, and what removing it would need to know. */
interface Inspected {
  readonly standing: Standing;
  readonly repo: string | undefined;
  /** The commit its branch is on, when it has one. */
  readonly tip: string | undefined;
  /** Whether what was read can be trusted: the repository and the checkout answered. What cannot be read is not known to be clean. */
  readonly sound: boolean;
}

/**
 * How a worktree stands now: dirty, ahead of its base, its head and the remote of its base.
 *
 * Ahead counts what is reachable from the branch and from the head of the checkout, so work committed after
 * detaching the head is not lost with the branch.
 */
async function inspect(worktree: Worktree): Promise<Inspected> {
  const present = existsSync(worktree.path);
  // A record can name a linked source checkout that went away. Recover the owner from the
  // surviving checkout so its refs can still be inspected and updated after it is removed.
  const owner = existsSync(worktree.repo) ? worktree.repo : await repoOf(worktree.path);
  const repo = owner === real(worktree.path) ? undefined : owner;
  let sound = repo !== undefined && (await commonDirOf(repo)) !== undefined;
  let dirty = false;
  let head: string | undefined;
  let tip: string | undefined;
  let aheadOfBase = 0;
  let remote: Awaited<ReturnType<typeof verifiedRemote>>;
  try {
    if (present) {
      dirty = await isDirty(worktree.path);
      head = await headOf(worktree.path);
      if (head === undefined) sound = false;
    }
    if (repo !== undefined) {
      tip = await commitOf(repo, `refs/heads/${worktree.branch}`);
      // Ahead of the base as it is now: a base branch that took the commits makes them merged.
      const base = (await commitOf(repo, worktree.base)) === undefined ? worktree.baseSha : worktree.base;
      const tips = [...new Set([tip, head].filter((commit): commit is string => commit !== undefined))];
      aheadOfBase = tips.length === 0 ? 0 : await aheadOf(repo, base, tips);
      remote = await verifiedRemote(repo, worktree.base);
    }
  } catch {
    sound = false;
  }
  return {
    standing: { dirty, aheadOfBase, ...(head === undefined ? {} : { head }), ...(remote === undefined ? {} : { remote }) },
    repo,
    tip,
    sound,
  };
}

const standing = async (worktree: Worktree): Promise<Standing> => (await inspect(worktree)).standing;

/** Why a worktree may not be removed, or undefined when it may. */
function refusalOf(id: string, inspected: Inspected): WorktreeRefusal | undefined {
  const state = inspected.standing;
  if (!inspected.sound) {
    return new WorktreeRefusal("unverifiable", `the worktree "${id}" and its repository cannot both be read, so nothing says what would be lost`);
  }
  if (state.dirty) return new WorktreeRefusal("dirty", `the worktree "${id}" has uncommitted changes`);
  if (state.aheadOfBase > 0) {
    return new WorktreeRefusal("ahead", `the worktree "${id}" has ${String(state.aheadOfBase)} commit(s) its base does not have`);
  }
  return undefined;
}

/** What is removed with a worktree: where its repository is, if it is anywhere, its directory and its branch. */
interface Dismantled {
  readonly repo: string | undefined;
  readonly path: string;
  readonly branch: string;
}

/** The worktree paths and refs Git still has registered, including locked or missing checkouts. */
async function registeredWorktrees(repo: string): Promise<Array<{ path: string; ref: string | undefined }>> {
  const listed = await gitRun(repo, ["worktree", "list", "--porcelain", "-z"]);
  if (listed.code !== 0) {
    throw new WorktreeRefusal("unverifiable", `git could not list the worktrees of ${repo}: ${listed.stderr.trim()}`);
  }
  return listed.stdout.split("\0\0").flatMap((row) => {
    const [worktree, ...details] = row.split("\0");
    if (!worktree?.startsWith("worktree ")) return [];
    return [{ path: worktree.slice("worktree ".length), ref: details.find((field) => field.startsWith("branch "))?.slice("branch ".length) }];
  });
}

/** An update-ref can delete a branch in use, so check the other worktrees first. */
function keepCheckedOutBranch(worktrees: Awaited<ReturnType<typeof registeredWorktrees>>, branch: string, except?: string): void {
  const other = worktrees.find((worktree) => worktree.ref === `refs/heads/${branch}` &&
    (except === undefined || real(worktree.path) !== real(except)));
  if (other !== undefined) {
    throw new WorktreeRefusal("changed", `the branch "${branch}" is checked out at ${other.path}`);
  }
}

/**
 * Remove the directory and the branch of a worktree; what is gone already stays gone.
 *
 * Without `force`, git decides whether the directory may go (it keeps a dirty or locked one), and the branch goes
 * only if it is still on the commit that was checked. Force may remove an orphaned directory without
 * a readable checkout. Either way, what was asked to go is checked to be gone before this returns.
 */
async function dismantle(target: Dismantled, force: boolean, seen?: Inspected, keepBranch = false): Promise<void> {
  const { repo, path, branch } = target;
  const known = repo !== undefined && existsSync(repo);
  const checkouts = known ? await registeredWorktrees(repo) : [];
  const present = existsSync(path);
  const atPath = (worktree: { path: string }): boolean => real(worktree.path) === real(path);
  if (!keepBranch) keepCheckedOutBranch(checkouts, branch, path);
  if (present || checkouts.some(atPath)) {
    const common = present ? await commonDirOf(path) : undefined;
    if (common !== undefined && (!known || common !== (await commonDirOf(repo)))) {
      throw new WorktreeRefusal("changed", `${path} belongs to another repository`);
    }
    if (!force && present && (await headOf(path)) !== seen?.standing.head) {
      throw new WorktreeRefusal("changed", `the HEAD of ${path} moved while the worktree was being removed`);
    }
    if (!force && keepBranch && present && (await branchOf(path)) !== branch) {
      throw new WorktreeRefusal("changed", `the branch of ${path} changed while the worktree was being removed`);
    }
    const removed = known ? await gitRun(repo, ["worktree", "remove", ...(force ? ["--force", "--force"] : []), path]) : undefined;
    if (removed?.code !== 0) {
      if (!force || common !== undefined || (known && (await registeredWorktrees(repo)).some(atPath)) ||
        (await commonDirOf(path)) !== undefined) {
        throw new WorktreeRefusal("changed", `git keeps ${path}: ${removed?.stderr.trim() ?? "its repository cannot be read"}`);
      }
      rmSync(path, { recursive: true, force: true });
    }
    if (existsSync(path)) throw new Error(`${path} is still there after it was removed`);
  }
  if (!known || keepBranch) return;
  const now = await commitOf(repo, `refs/heads/${branch}`);
  if (now === undefined) return;
  if (!force && now !== seen?.tip) {
    throw new WorktreeRefusal("changed", `the branch "${branch}" moved while the worktree was being removed, and is kept`);
  }
  keepCheckedOutBranch(await registeredWorktrees(repo), branch);
  const deleted = await gitRun(repo, ["update-ref", "-d", `refs/heads/${branch}`, now]);
  if (deleted.code !== 0) throw new WorktreeRefusal("changed", `git keeps the branch "${branch}": ${deleted.stderr.trim()}`);
  if ((await commitOf(repo, `refs/heads/${branch}`)) !== undefined) throw new Error(`the branch "${branch}" is still there after it was removed`);
}

/**
 * Make the checkout of a worktree from its reservation, or take the one a create that was cut off made: the same
 * path, on the same branch and base commit, of the same repository.
 */
async function checkout(reserved: Worktree, retry: boolean): Promise<void> {
  const { repo, path, branch, baseSha } = reserved;
  if (existsSync(path)) {
    const top = await topOf(path);
    const common = await commonDirOf(repo);
    if (retry && common !== undefined && top !== undefined && real(top) === real(path) &&
      (await commonDirOf(path)) === common && (await branchOf(path)) === branch && (await headOf(path)) === baseSha) return;
    throw new WorktreeRefusal("occupied", `${path} exists and is not the worktree of the branch "${branch}" of ${repo}`);
  }
  mkdirSync(dirname(path), { recursive: true });
  await gitRun(repo, ["worktree", "prune"]);
  if ((await commitOf(repo, `refs/heads/${branch}`)) !== undefined) {
    throw new WorktreeRefusal("occupied", `the branch "${branch}" already exists`);
  }
  await gitOut(repo, ["worktree", "add", "-b", branch, path, baseSha]);
}

/** The timer of the cleanup, the one its script starts on. */
export const CLEANUP_TIMER = "git-worktree-cleanup";

/** The script of the cleanup, as it ships with the module. */
const CLEANUP_SCRIPT = fileURLToPath(new URL("./workflows/worktree-cleanup.ts", import.meta.url));

/** How the cleanup of old worktrees runs. */
export interface CleanupOptions {
  /** The time of day it runs, "HH:MM" in local time. Default: "04:00". */
  readonly daily?: string;
  /** How many days a worktree is kept before it may be removed. Default: 7. */
  readonly days?: number;
}

/** What the git module is given. */
export interface GitOptions {
  /** The daily cleanup of old worktrees, a built-in workflow: on unless it is `false`. */
  readonly cleanup?: CleanupOptions | false;
  /** Declarative list of config-managed root checkouts reconciled atomically on startup. */
  readonly roots?: RootsConfig;
}

/** Run async `fn` across `items` with bounded concurrency, preserving order. */
async function mapBounded<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = next;
      next += 1;
      if (idx >= items.length) return;
      out[idx] = await fn(items[idx]!);
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);
  return out;
}

const LIST_CONCURRENCY = 4;
const MAX_OBSERVE_RECEIPTS = 64;
const WORKTREE_LIST_CURSOR_KEY = z.tuple([z.union([z.literal(0), z.literal(1)]), z.number().int().nonnegative(), z.string().min(1)]);
const OBSERVE_CURSOR_KEY = z.number().int().min(1);

function matchesStateFilter(item: WorktreeListItem, state: WorktreeStateFilter | undefined): boolean {
  if (state === undefined) return true;
  if (state === "ok") return item.state === "ok";
  if (state === "missing" || state === "gone") return item.state === "missing";
  if (state === "orphan") return item.state === "orphan";
  if (state === "clean") return item.state === "ok" && item.dirty === false;
  if (state === "dirty") return item.state === "ok" && item.dirty === true;
  return false;
}

/** The git module. */
export function git(options: GitOptions = {}): Plugin {
  const cleanup = options.cleanup === false ? undefined : { daily: options.cleanup?.daily ?? "04:00", days: options.cleanup?.days ?? 7 };
  if (cleanup !== undefined && (!Number.isInteger(cleanup.days) || cleanup.days < 0)) {
    throw new TypeError(`git({ cleanup }): days is a whole number of days, not ${String(cleanup.days)}`);
  }
  const configuredRoots = options.roots === undefined ? undefined : RootsConfig.parse(options.roots);

  return plugin(
    "git",
    (api) => {
    // The cleanup is a workflow the module ships, on a timer it offers: the host lists neither.
    if (cleanup !== undefined) {
      api.offer(TIMER_OFFER, { id: CLEANUP_TIMER, daily: cleanup.daily, description: "The daily cleanup of old git worktrees" });
      api.offer(BUILTIN_WORKFLOW, {
        name: "worktree-cleanup",
        file: CLEANUP_SCRIPT,
        description: "Remove old worktrees that are clean and merged",
        triggers: ["timer.fired"],
      });
      api.action(action(gitCleanupConfig, { recovery: "repeat", effect: "read", world: "niwa", run: () => ({ days: cleanup.days }) }));
    }

    const journal = () => api.journal?.();
    api.db.migrate(GIT_MIGRATIONS);
    const worktrees = new GitStore(api.db);
    const store = () => join(api.home(), "worktrees");
    let cachedWorktreesRoot: string | undefined;
    const resolveWorktreesRoot = (): string => {
      const root = worktreesOf(api.home());
      cachedWorktreesRoot = root;
      return root;
    };
    const worktreesRootFromCache = (): string => {
      cachedWorktreesRoot ??= join(api.home(), "worktrees");
      return cachedWorktreesRoot;
    };
    const gitSurface = createGitSurface({
      store: worktrees,
      worktreesRoot: worktreesRootFromCache,
    });
    api.offer(SCOPE_ROOTS_PROVIDER, gitSurface.scopeRootsProvider);
    for (const source of gitSurface.sources) api.offer(SURFACE_SOURCE, source);
    for (const slice of gitSurface.slices) api.offer(GLANCE_SLICE, slice);
    api.offer(UI_MODULE, gitSurface.uiModule);
    const observeReceipts = new Map<string, ReadonlyArray<{ worktree: WorktreeId; head: string }>>();

    api.declare(
      CheckoutVerified,
      WorktreeReserved,
      WorktreeCreated,
      WorktreePinned,
      WorktreeUnpinned,
      WorktreeRemovalClaimed,
      WorktreeRemoved,
      HeadMoved,
      RemoteUpdated,
      GitRootRegistered,
      GitRootUpdated,
      GitRootUnregistered,
    );

    // Observations, pins, and removals of a worktree read its state and record their result one at a time.
    const turns = new Map<string, Promise<unknown>>();
    const worktreeTurn = async <T>(worktree: string, act: () => Promise<T>): Promise<T> => {
      const turn = (turns.get(worktree) ?? Promise.resolve()).then(act);
      const done = turn.catch(() => undefined);
      turns.set(worktree, done);
      try {
        return await turn;
      } finally {
        if (turns.get(worktree) === done) turns.delete(worktree);
      }
    };

    if (configuredRoots !== undefined) {
      api.service((svc) => {
        reconcileRootsConfig(api, worktrees, configuredRoots, svc.now(), (root) => {
          cachedWorktreesRoot = root;
        });
        return () => {};
      });
    }

    api.action(
      action(gitWorktreeCreate, {
        // A create made again finds what it made: the id comes from the step, and the checkout of
        // that id is taken as it is.
        recovery: "repeat",
        effect: "write",
        world: "local",
        async run(input, ctx) {
          const birth = birthOf(ctx);
          const id = worktrees.issueId(birth);
          const rights = api.rights?.(ctx.caller) ?? "unlimited";
          if (input.holder !== undefined) {
            authorizeWorktreePin("git.worktree.pin", ctx.caller, rights, id, ctx.answered);
          }
          const known = worktrees.get(id);
          if (known !== undefined) {
            const sandbox = input.includeSandbox === true ? tryResolveWorktreeGrants(known.worktree) : undefined;
            const pinned = worktrees.pinCount(known.worktree.id) > 0;
            return {
              ...known.worktree,
              ...(sandbox === undefined ? {} : { sandbox }),
              ...(pinned ? { pinned: true as const } : {}),
            };
          }
          // What an earlier attempt reserved is what this one makes: the base is not read again.
          const earlier = journal()?.get(birth);
          let reserved: ReturnType<typeof WorktreeReserved.schema.parse>;
          if (earlier === undefined) {
            const top = await topOf(resolve(input.repo));
            if (top === undefined) throw new WorktreeRefusal("not-a-repo", `${input.repo} is not inside a git repository`);
            const source = real(top);
            const repo = real((await repoOf(source)) ?? source);
            const base = input.base ?? (await currentBase(source));
            const baseSha = await commitOf(source, base);
            if (baseSha === undefined) throw new WorktreeRefusal("unknown-base", `"${base}" names no commit of ${repo}`);
            const path = join(real(api.home()), "worktrees", id);
            reserved = {
              id,
              description: input.description,
              repo,
              path,
              branch: id,
              base,
              baseSha,
              ...(repo === source ? {} : { source }),
              ...(input.holder === undefined ? {} : { holder: input.holder }),
            };
          } else {
            reserved = WorktreeReserved.schema.parse(earlier.data);
            const top = await topOf(resolve(input.repo));
            if (top === undefined || reserved.id !== id || reserved.branch !== id ||
                reserved.path !== join(real(api.home()), "worktrees", id) ||
                reserved.repo !== real((await repoOf(real(top))) ?? top) ||
                (reserved.source ?? reserved.repo) !== real(top) ||
                (input.holder !== undefined && reserved.holder !== undefined && reserved.holder !== input.holder)) {
              throw new WorktreeRefusal("changed", "the reserved checkout differs from the requested repository");
            }
          }
          const effectiveHolder = reserved.holder ?? input.holder;
          const pinOwner = effectiveHolder === undefined ? undefined : pinOwnerOf(ctx.caller);
          ctx.db.transaction((tx) => {
            if (earlier === undefined) {
              const matchedRoot = worktrees.activeRootByLocal(tx.client, reserved.repo);
              if (matchedRoot !== undefined) {
                reserved = { ...reserved, rootId: matchedRoot.id };
              }
            }
            const record = tx.emit(WorktreeReserved, reserved);
            worktrees.recordReserved(tx.client, reserved, record);
            if (effectiveHolder !== undefined && pinOwner !== undefined) {
              worktrees.addPin(tx.client, {
                worktreeId: id,
                holder: effectiveHolder,
                owner: pinOwner,
                createdAt: Date.now(),
              });
            }
          });
          const { source, rootId, holder: _reservedHolder, ...worktree } = reserved;
          cachedWorktreesRoot = dirname(worktree.path);
          await checkout(worktree, earlier !== undefined);
          await copyIncluded(source ?? worktree.repo, worktree.path);
          await verifyCheckout(api, worktree, `${ctx.operationId}/emit/2`);
          ctx.db.transaction((tx) => {
            const record = tx.emit(WorktreeCreated, worktree);
            worktrees.recordCreated(tx.client, worktree, record, rootId);
            if (effectiveHolder !== undefined && pinOwner !== undefined) {
              worktrees.addPin(tx.client, {
                worktreeId: worktree.id,
                holder: effectiveHolder,
                owner: pinOwner,
                createdAt: Date.now(),
              });
              tx.emit(WorktreePinned, { id: worktree.id, holder: effectiveHolder, owner: pinOwner });
            }
          });
          const sandbox = input.includeSandbox === true ? tryResolveWorktreeGrants(worktree) : undefined;
          const pinned = effectiveHolder !== undefined || worktrees.pinCount(worktree.id) > 0;
          return {
            ...worktree,
            ...(sandbox === undefined ? {} : { sandbox }),
            ...(pinned ? { pinned: true as const } : {}),
          };
        },
      }),
    );

    api.action(
      action(gitWorktreeList, {
        recovery: "repeat",
        effect: "read",
        world: "local",
        async run(input) {
          const pageLimit = input.limit ?? DEFAULT_PAGE_LIMIT;
          const repoFilter = input.repo === undefined ? undefined : real(resolve(input.repo));
          const filterHash = hashCursorFilter({
            repo: repoFilter ?? null,
            state: input.state ?? null,
          });
          const after =
            input.cursor === undefined
              ? undefined
              : decodeCursor(input.cursor, {
                  action: "git.worktree.list",
                  filterHash,
                  keySchema: WORKTREE_LIST_CURSOR_KEY,
                }).key;

          const allLive = worktrees.liveNewestFirst();
          const pinnedIds = worktrees.pinnedWorktreeIds();
          const named = new Set<string>(allLive.map((entry) => entry.worktree.id));
          const filteredLive =
            repoFilter === undefined
              ? allLive
              : allLive.filter((entry) => entry.worktree.repo === repoFilter || real(entry.worktree.repo) === repoFilter);

          type Candidate =
            | { readonly kind: "recorded"; readonly key: readonly [0, number, string]; readonly entry: WorktreeEntry }
            | { readonly kind: "orphan"; readonly key: readonly [1, number, string]; readonly name: string };

          const candidates: Candidate[] = [];
          if (input.state !== "orphan") {
            for (const entry of filteredLive) {
              candidates.push({ kind: "recorded", key: [0, entry.createdSeq, entry.worktree.id], entry });
            }
          }
          if (repoFilter === undefined && (input.state === undefined || input.state === "orphan")) {
            const orphanNames = orphanDirs(store())
              .filter((name) => !named.has(name))
              .sort((a, b) => a.localeCompare(b));
            for (const name of orphanNames) {
              candidates.push({ kind: "orphan", key: [1, 0, name], name });
            }
          }

          const afterCandidate = (key: Candidate["key"]): boolean => {
            if (after === undefined) return true;
            if (key[0] !== after[0]) return key[0] > after[0];
            if (key[0] === 0) {
              // Recorded entries are ordered createdSeq DESC, id DESC.
              return key[1] < after[1] || (key[1] === after[1] && key[2] < after[2]);
            }
            // Orphans are ordered name ASC.
            return key[2] > after[2];
          };

          const remaining = candidates.filter((c) => afterCandidate(c.key));
          const now = Date.now();
          const inspectCandidate = async (
            candidate: Candidate,
          ): Promise<{ readonly key: Candidate["key"]; readonly item: WorktreeListItem }> => {
            if (candidate.kind === "orphan") {
              return {
                key: candidate.key,
                item: {
                  id: idSchema("worktree").parse(candidate.name),
                  description: description("a directory no record names"),
                  state: "orphan",
                  path: join(store(), candidate.name),
                },
              };
            }
            const { worktree, at } = candidate.entry;
            const ageDays = Math.floor(Math.max(0, (now - at) / DAY_MS) * 100) / 100;
            const branchField = worktree.branch === worktree.id ? {} : { branch: worktree.branch };
            const pinnedField = pinnedIds.has(worktree.id) ? { pinned: true as const } : {};
            if (!existsSync(worktree.path)) {
              const inspected = await inspect(worktree);
              return {
                key: candidate.key,
                item: {
                  id: worktree.id,
                  description: worktree.description,
                  state: "missing",
                  path: worktree.path,
                  ...branchField,
                  repo: worktree.repo,
                  base: worktree.base,
                  ageDays,
                  aheadOfBase: inspected.standing.aheadOfBase,
                  ...(inspected.standing.remote === undefined ? {} : { remote: inspected.standing.remote }),
                  ...pinnedField,
                },
              };
            }
            const inspected = await inspect(worktree);
            // Re-check presence after git subprocesses so a concurrent directory removal never yields a false dirty: false.
            const stillPresent = existsSync(worktree.path);
            if (!stillPresent) {
              return {
                key: candidate.key,
                item: {
                  id: worktree.id,
                  description: worktree.description,
                  state: "missing",
                  path: worktree.path,
                  ...branchField,
                  repo: worktree.repo,
                  base: worktree.base,
                  ageDays,
                  aheadOfBase: inspected.standing.aheadOfBase,
                  ...(inspected.standing.remote === undefined ? {} : { remote: inspected.standing.remote }),
                  ...pinnedField,
                },
              };
            }
            return {
              key: candidate.key,
              item: {
                id: worktree.id,
                description: worktree.description,
                state: "ok",
                path: worktree.path,
                ...branchField,
                repo: worktree.repo,
                base: worktree.base,
                ageDays,
                ...(inspected.sound ? { dirty: inspected.standing.dirty } : {}),
                aheadOfBase: inspected.standing.aheadOfBase,
                ...(inspected.standing.head === undefined ? {} : { head: inspected.standing.head }),
                ...(inspected.standing.remote === undefined ? {} : { remote: inspected.standing.remote }),
                ...pinnedField,
              },
            };
          };

          const matched: Array<{ readonly key: Candidate["key"]; readonly item: WorktreeListItem }> = [];
          const windowSize = Math.min(Math.max(pageLimit + 1, 8), 32);
          for (let offset = 0; offset < remaining.length && matched.length < pageLimit + 1; offset += windowSize) {
            const batch = remaining.slice(offset, offset + windowSize);
            const evaluated = await mapBounded(batch, LIST_CONCURRENCY, inspectCandidate);
            for (const row of evaluated) {
              if (!matchesStateFilter(row.item, input.state)) continue;
              matched.push(row);
              if (matched.length >= pageLimit + 1) break;
            }
          }

          const hasMore = matched.length > pageLimit;
          const page = matched.slice(0, pageLimit);
          const last = page.at(-1);
          return {
            items: page.map((row) => row.item),
            ...(hasMore && last !== undefined
              ? {
                  nextCursor: encodeCursor({
                    a: "git.worktree.list",
                    f: filterHash,
                    k: last.key,
                  }),
                  hasMore: true as const,
                }
              : {}),
          };
        },
      }),
    );

    api.action(
      action(gitWorktreeGet, {
        recovery: "repeat",
        effect: "read",
        world: "local",
        async run(input) {
          const id = worktrees.requireId(input.id);
          const entry = worktrees.get(id);
          if (entry === undefined || entry.removed) throw new WorktreeRefusal("orphan", `the worktree "${id}" was removed`);
          const sandbox = input.includeSandbox === true ? tryResolveWorktreeGrants(entry.worktree) : undefined;
          const pinCount = worktrees.pinCount(entry.worktree.id);
          return {
            ...entry.worktree,
            ...(await standing(entry.worktree)),
            ...(sandbox === undefined ? {} : { sandbox }),
            ...(pinCount > 0 ? { pinned: true as const, pinCount } : {}),
          };
        },
      }),
    );

    api.action(
      action(gitWorktreePin, {
        recovery: "repeat",
        effect: "write",
        world: "niwa",
        async run(input, ctx) {
          const id = worktrees.requireId(input.id);
          const rights = api.rights?.(ctx.caller) ?? "unlimited";
          authorizeWorktreePin("git.worktree.pin", ctx.caller, rights, id, ctx.answered);
          return worktreeTurn(id, async () =>
            ctx.db.transaction((tx) => {
              const entry = worktrees.get(id, tx.client);
              if (entry === undefined || entry.removed) {
                throw new WorktreeRefusal("orphan", `the worktree "${id}" was removed`);
              }
              const existing = worktrees.getPin(id, input.holder, tx.client);
              if (existing !== undefined) {
                if (!canManageExistingPin(ctx.caller, rights, existing.owner)) {
                  throw new WorktreeRefusal(
                    "forbidden",
                    `holder "${input.holder}" on worktree "${id}" belongs to another owner`,
                  );
                }
                return {
                  id,
                  holder: input.holder,
                  pinned: true as const,
                  pinCount: worktrees.pinCount(id, tx.client),
                };
              }
              const owner = pinOwnerOf(ctx.caller);
              worktrees.addPin(tx.client, { worktreeId: id, holder: input.holder, owner, createdAt: Date.now() });
              tx.emit(WorktreePinned, { id, holder: input.holder, owner });
              return {
                id,
                holder: input.holder,
                pinned: true as const,
                pinCount: worktrees.pinCount(id, tx.client),
              };
            }),
          );
        },
      }),
    );

    api.action(
      action(gitWorktreeUnpin, {
        recovery: "repeat",
        effect: "write",
        world: "niwa",
        async run(input, ctx) {
          const id = worktrees.requireId(input.id);
          const rights = api.rights?.(ctx.caller) ?? "unlimited";
          authorizeWorktreePin("git.worktree.unpin", ctx.caller, rights, id, ctx.answered);
          return worktreeTurn(id, async () =>
            ctx.db.transaction((tx) => {
              const existing = worktrees.getPin(id, input.holder, tx.client);
              if (existing === undefined) {
                return {
                  id,
                  holder: input.holder,
                  unpinned: false,
                  pinCount: worktrees.pinCount(id, tx.client),
                };
              }
              if (!canManageExistingPin(ctx.caller, rights, existing.owner)) {
                throw new WorktreeRefusal(
                  "forbidden",
                  `holder "${input.holder}" on worktree "${id}" belongs to another owner`,
                );
              }
              worktrees.removePin(tx.client, id, input.holder);
              tx.emit(WorktreeUnpinned, { id, holder: input.holder, owner: pinOwnerOf(ctx.caller) });
              return {
                id,
                holder: input.holder,
                unpinned: true,
                pinCount: worktrees.pinCount(id, tx.client),
              };
            }),
          );
        },
      }),
    );

    api.action(
      action(gitHeadObserve, {
        // What is recorded is the last one known: looking again writes nothing new, and a look cut off is made
        // again by writing what it wrote under the same identity, then going on.
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        async run(input, ctx) {
          const pageLimit = input.limit ?? DEFAULT_PAGE_LIMIT;
          const filterHash = hashCursorFilter({
            worktree: input.worktree ?? null,
            session: input.session ?? null,
          });
          if (input.cursor !== undefined) {
            const decoded = decodeCursor(input.cursor, {
              action: "git.head.observe",
              filterHash,
              keySchema: OBSERVE_CURSOR_KEY,
            });
            const receiptId = typeof decoded.snapshot === "string" ? decoded.snapshot : undefined;
            const stored = receiptId === undefined ? undefined : observeReceipts.get(receiptId);
            if (stored === undefined) {
              throw new ValidationError("the cursor for git.head.observe has expired: call git.head.observe without cursor");
            }
            const offset = decoded.key;
            const page = stored.slice(offset, offset + pageLimit);
            const nextOffset = offset + page.length;
            const hasMore = nextOffset < stored.length;
            return {
              movedCount: stored.length,
              moved: [...page],
              ...(hasMore && receiptId !== undefined
                ? {
                    nextCursor: encodeCursor({
                      a: "git.head.observe",
                      f: filterHash,
                      s: receiptId,
                      k: nextOffset,
                    }),
                    hasMore: true as const,
                  }
                : {}),
            };
          }

          const only = input.worktree === undefined ? undefined : worktrees.requireId(input.worktree);
          const moved: Array<{ worktree: WorktreeId; head: string }> = [];
          // The records are numbered in the order they are written: an attempt that was cut off wrote the first
          // ones, and they are written again as they were, so the new ones follow them and are not taken for them.
          for (let ordinal = 1; ; ordinal += 1) {
            const written = journal()?.get(recordId(`${ctx.operationId}/emit/${String(ordinal)}`));
            if (written === undefined) break;
            if (written.type === RemoteUpdated.name) {
              await ctx.emit(RemoteUpdated, RemoteUpdated.schema.parse(written.data));
              continue;
            }
            const head = HeadMoved.schema.parse(written.data);
            await ctx.emit(HeadMoved, head);
            moved.push({ worktree: head.worktree, head: head.head });
          }
          for (const candidate of worktrees.live()) {
            if (only !== undefined && candidate.worktree.id !== only) continue;
            await worktreeTurn(candidate.worktree.id, async () => {
              const current = worktrees.get(candidate.worktree.id);
              if (current === undefined || current.removed) return;
              const { worktree } = current;
              if (!existsSync(worktree.path)) return;
              const head = await headOf(worktree.path);
              const previous = current.lastHead ?? worktree.baseSha;
              if (head !== undefined && head !== previous) {
                const branch = await branchOf(worktree.path);
                ctx.db.transaction((tx) => {
                  tx.emit(HeadMoved, {
                    worktree: worktree.id,
                    repo: worktree.repo,
                    path: worktree.path,
                    ...(branch === undefined ? {} : { branch }),
                    head,
                    previous,
                    ...(input.session === undefined ? {} : { session: input.session }),
                  });
                  worktrees.recordHead(tx.client, worktree.id, head);
                });
                moved.push({ worktree: worktree.id, head });
              }
              const remote = existsSync(worktree.repo) ? await verifiedRemote(worktree.repo, worktree.base) : undefined;
              const recorded = current.lastRemote;
              if (stableJson(remote ?? null) !== stableJson(recorded ?? null)) {
                ctx.db.transaction((tx) => {
                  tx.emit(RemoteUpdated, { worktree: worktree.id, repo: worktree.repo, ...(remote === undefined ? {} : { remote }) });
                  worktrees.recordRemote(tx.client, worktree.id, remote);
                });
              }
            });
          }
          const movedCount = moved.length;
          const page = moved.slice(0, pageLimit);
          const hasMore = movedCount > pageLimit;
          let nextCursor: string | undefined;
          if (hasMore) {
            const receiptId = randomUUID();
            observeReceipts.set(receiptId, moved);
            if (observeReceipts.size > MAX_OBSERVE_RECEIPTS) {
              const oldest = observeReceipts.keys().next().value;
              if (oldest !== undefined) observeReceipts.delete(oldest);
            }
            nextCursor = encodeCursor({
              a: "git.head.observe",
              f: filterHash,
              s: receiptId,
              k: page.length,
            });
          }
          return {
            movedCount,
            moved: page,
            ...(hasMore && nextCursor !== undefined ? { nextCursor, hasMore: true as const } : {}),
          };
        },
      }),
    );

    // Track session working directories and observe moved worktree heads in one ordered durable
    // subscriber so `session.started` always lands before any `session.turn-ended` for that session.
    let firstServed: number | undefined;
    api.subscribers(() => {
      const reader = journal();
      if (reader === undefined) return [];
      firstServed ??= reader.last();
      const turns: Subscriber = {
        id: "head-on-turn-end",
        queries: [{ types: ["session.started", "session.ended", "session.turn-ended"] }],
        from: firstServed,
        handler: async (data, ctx, stored) => {
          const payload = data as { session?: unknown; cwd?: unknown };
          const session = payload.session;
          if (typeof session !== "string") return;
          if (stored.type === ("session.started" as typeof stored.type)) {
            if (typeof payload.cwd === "string") worktrees.recordSessionStarted(session, payload.cwd);
            return;
          }
          if (stored.type === ("session.ended" as typeof stored.type)) {
            worktrees.recordSessionEnded(session);
            return;
          }
          const cwd = worktrees.sessionCwd(session);
          if (cwd === undefined) return;
          const at = real(cwd);
          for (const { worktree } of worktrees.live()) {
            if (!within(at, real(worktree.path))) continue;
            await ctx.call(gitHeadObserve, { worktree: worktree.id, session: session as SessionRef });
          }
        },
      };
      return [turns];
    });

    /** Remove a recorded worktree: refused unless it may go or it is forced, then written. */
    const removeEntry = async (
      entry: WorktreeEntry,
      force: boolean,
      emit: (data: { id: WorktreeId; forced: boolean }) => Promise<void>,
    ): Promise<void> => {
      const { worktree } = entry;
      const pinCount = worktrees.pinCount(worktree.id);
      if (pinCount > 0 && !force) {
        throw new WorktreeRefusal("pinned", `the worktree "${worktree.id}" is pinned by ${String(pinCount)} active holder(s)`);
      }
      const seen = await inspect(worktree);
      const refusal = refusalOf(worktree.id, seen);
      if (refusal !== undefined && !force) throw refusal;
      await dismantle({ ...worktree, repo: seen.repo }, force, seen);
      await emit({ id: idSchema("worktree").parse(worktree.id), forced: refusal !== undefined || pinCount > 0 });
    };

    /** Remove the expected checkout without deleting the branch or any reachable commits. */
    const removeMatchingCheckout = async (worktree: Worktree, onlyIf: RemovalMatch, ctx: ActionContext): Promise<void> => {
      const { id, repo, branch, path } = worktree;
      const pinCount = worktrees.pinCount(id);
      if (pinCount > 0) {
        throw new WorktreeRefusal("pinned", `the worktree "${id}" is pinned by ${String(pinCount)} active holder(s)`);
      }
      if (repo !== onlyIf.repo || branch !== onlyIf.branch || path !== onlyIf.path) {
        throw new WorktreeRefusal("changed", `the worktree "${id}" no longer matches the saved checkout`);
      }
      const prior = journal()?.get(birthOf(ctx));
      const resumed = prior?.type === WorktreeRemovalClaimed.name;
      const checkouts = await registeredWorktrees(repo);
      const registration = checkouts.find((checkout) => checkout.path === path);
      if (!resumed || registration !== undefined || existsSync(path)) {
        if (registration?.ref !== `refs/heads/${branch}` || registeredWorktree(api, path)?.id !== id) {
          throw new WorktreeRefusal("changed", `the registered checkout "${id}" is missing, replaced, or on another branch`);
        }
      }
      await ctx.emit(WorktreeRemovalClaimed, { id, onlyIf });
      if (registration !== undefined || existsSync(path)) {
        const remote = await verifiedRemote(repo, worktree.base);
        if (remote?.host !== onlyIf.project.host || remote.path !== onlyIf.project.path) {
          throw new WorktreeRefusal("changed", `the worktree "${id}" no longer points to the saved forge project`);
        }
        // Git checks its lock and ordinary changes itself. Include ignored files here as Git's removal
        // test does not protect them and this checkout may contain local-only files.
        const status = await gitRun(path, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"]);
        if (status.code !== 0) throw new WorktreeRefusal("unverifiable", `cannot read worktree "${id}": ${status.stderr.trim()}`);
        if (status.stdout !== "") throw new WorktreeRefusal("dirty", `the worktree "${id}" has local files or changes`);
        if ((await branchOf(path)) !== branch || (await headOf(path)) !== onlyIf.head || registeredWorktree(api, path)?.id !== id) {
          throw new WorktreeRefusal("changed", `the worktree "${id}" moved after its pull request was registered`);
        }
        const removed = await gitRun(repo, ["worktree", "remove", "--", path]);
        if (removed.code !== 0) throw new WorktreeRefusal("changed", `git keeps ${path}: ${removed.stderr.trim()}`);
      }
      if (existsSync(path)) throw new WorktreeRefusal("changed", `the worktree "${id}" is still present`);
      ctx.db.transaction((tx) => {
        const activePins = worktrees.pinCount(id, tx.client);
        if (activePins > 0) {
          throw new WorktreeRefusal("pinned", `the worktree "${id}" is pinned by ${String(activePins)} active holder(s)`);
        }
        tx.emit(WorktreeRemoved, { id, forced: false, branchKept: true });
        worktrees.recordRemoved(tx.client, id);
      });
    };

    api.action(
      action(gitWorktreeRemove, {
        // Removing what is removed already is a no-op, so it may be made again.
        recovery: "repeat",
        effect: "write",
        world: "local", destructive: true,
        async run(input, ctx) {
          const force = input.force ?? false;
          const id = worktrees.resolveId(input.id);
          return worktreeTurn(id ?? input.id, async () => {
            const entry = id === undefined ? undefined : worktrees.get(id);
            if (input.onlyIf !== undefined) {
              if (entry === undefined || input.id !== entry.worktree.id) return { id: input.id, removed: false };
              if (entry.removed) {
                const outcome = journal()?.get(recordId(`${ctx.operationId}/emit/2`));
                return { id: entry.worktree.id, removed: outcome?.type === WorktreeRemoved.name };
              }
              await removeMatchingCheckout(entry.worktree, input.onlyIf, ctx);
              return { id: entry.worktree.id, removed: true };
            }
            if (entry !== undefined && !entry.removed) {
              await removeEntry(entry, force, async (data) => {
                ctx.db.transaction((tx) => {
                  const activePins = worktrees.pinCount(data.id, tx.client);
                  if (activePins > 0 && !force) {
                    throw new WorktreeRefusal(
                      "pinned",
                      `the worktree "${data.id}" is pinned by ${String(activePins)} active holder(s)`,
                    );
                  }
                  if (force) worktrees.clearPins(tx.client, data.id);
                  tx.emit(WorktreeRemoved, data);
                  worktrees.recordRemoved(tx.client, data.id);
                });
              });
              return { id: entry.worktree.id, removed: true };
            }
            // A directory of the store that no record names, or that took the place of a worktree that was removed.
            const orphan = entry === undefined ? idSchema("worktree").safeParse(input.id) : idSchema("worktree").safeParse(entry.worktree.id);
            const path = orphan.success ? join(store(), orphan.data) : undefined;
            if (!orphan.success || path === undefined || !existsSync(path)) return { id: orphan.success ? orphan.data : input.id, removed: false };
            if (!force) throw new WorktreeRefusal("orphan", `${path} has no record, so nothing says what it holds: remove it with force`);
            const common = await commonDirOf(path);
            const repo = common === undefined ? undefined : basename(common) === ".git" ? dirname(common) : undefined;
            await dismantle({ repo, path, branch: orphan.data }, true);
            return { id: orphan.data, removed: true };
          });
        },
      }),
    );

    api.action(
      action(gitWorktreeCleanup, {
        recovery: "repeat",
        effect: "write",
        world: "local",
        destructive: true,
        async run(input, ctx) {
          const policy: WorktreeCleanupPolicy = input.policy ?? "on-land";
          const id = worktrees.requireId(input.id);
          const rights = api.rights?.(ctx.caller) ?? "unlimited";

          const releaseHolder = (): boolean | undefined => {
            if (input.holder === undefined) return undefined;
            const holder = input.holder;
            authorizeWorktreeCleanupUnpin(ctx.caller, rights, id, ctx.answered);
            return ctx.db.transaction((tx) => {
              const existing = worktrees.getPin(id, holder, tx.client);
              if (existing === undefined) return false;
              if (!canManageExistingPin(ctx.caller, rights, existing.owner)) {
                throw new WorktreeRefusal(
                  "forbidden",
                  `holder "${holder}" on worktree "${id}" belongs to another owner`,
                );
              }
              worktrees.removePin(tx.client, id, holder);
              tx.emit(WorktreeUnpinned, { id, holder, owner: pinOwnerOf(ctx.caller) });
              return true;
            });
          };

          return worktreeTurn(id, async () => {
            const entry = worktrees.get(id);
            if (entry === undefined || entry.removed) {
              const unpinned = releaseHolder();
              return {
                id,
                policy,
                removed: false,
                ...(unpinned === undefined ? {} : { unpinned }),
                retainedReason: "already-removed",
              };
            }

            if (policy === "keep") {
              const unpinned = releaseHolder();
              return {
                id,
                policy,
                removed: false,
                ...(unpinned === undefined ? {} : { unpinned }),
                retainedReason: "policy-keep",
              };
            }

            if (policy === "always") {
              const unpinned = releaseHolder();
              if (worktrees.pinCount(id) > 0) {
                return {
                  id,
                  policy,
                  removed: false,
                  ...(unpinned === undefined ? {} : { unpinned }),
                  retainedReason: "pinned",
                };
              }
              const seen = await inspect(entry.worktree);
              const forced = refusalOf(id, seen) !== undefined;
              try {
                await dismantle({ ...entry.worktree, repo: seen.repo }, true, seen);
              } catch (error) {
                if (error instanceof WorktreeRefusal && error.code !== "forbidden") {
                  return {
                    id,
                    policy,
                    removed: false,
                    ...(unpinned === undefined ? {} : { unpinned }),
                    retainedReason: error.code,
                  };
                }
                throw error;
              }
              ctx.db.transaction((tx) => {
                tx.emit(WorktreeRemoved, { id, forced });
                worktrees.recordRemoved(tx.client, id);
              });
              return {
                id,
                policy,
                removed: true,
                ...(unpinned === undefined ? {} : { unpinned }),
              };
            }

            // policy === "on-land"
            const seen = await inspect(entry.worktree);
            const retain = (reason: string) => {
              const unpinned = input.unpinOnRetain === true ? releaseHolder() : undefined;
              return {
                id,
                policy,
                removed: false,
                ...(unpinned === undefined ? {} : { unpinned }),
                retainedReason: reason,
              };
            };

            if (!seen.sound) return retain("unverifiable");
            if (seen.standing.dirty) return retain("dirty");

            const head = seen.standing.head;
            if (input.expectedHead !== undefined && head !== input.expectedHead) {
              return retain("head-mismatch");
            }
            if (seen.standing.aheadOfBase > 0 && input.landed !== true) {
              return retain("unlanded");
            }

            const keepBranch = seen.standing.aheadOfBase > 0 && input.landed === true;
            if (keepBranch && existsSync(entry.worktree.path)) {
              const currentBranch = await branchOf(entry.worktree.path);
              if (currentBranch !== entry.worktree.branch || seen.tip !== head) {
                return retain("detached-head");
              }
            }

            const unpinned = releaseHolder();
            if (worktrees.pinCount(id) > 0) {
              return {
                id,
                policy,
                removed: false,
                ...(unpinned === undefined ? {} : { unpinned }),
                retainedReason: "pinned",
              };
            }

            try {
              await dismantle({ ...entry.worktree, repo: seen.repo }, false, seen, keepBranch);
            } catch (error) {
              if (error instanceof WorktreeRefusal && error.code !== "forbidden") {
                return {
                  id,
                  policy,
                  removed: false,
                  ...(unpinned === undefined ? {} : { unpinned }),
                  retainedReason: error.code,
                };
              }
              throw error;
            }

            ctx.db.transaction((tx) => {
              tx.emit(WorktreeRemoved, { id, forced: false, ...(keepBranch ? { branchKept: true as const } : {}) });
              worktrees.recordRemoved(tx.client, id);
            });
            return {
              id,
              policy,
              removed: true,
              ...(unpinned === undefined ? {} : { unpinned }),
            };
          });
        },
      }),
    );

    // --- Explicit root checkout registry (`git.root.*`) ---

    api.action(
      action(gitRootRegister, {
        recovery: "repeat",
        effect: "write",
        world: "local",
        async run(input, ctx) {
          const rights = api.rights?.(ctx.caller) ?? "unlimited";
          authorizeRootWrite("git.root.register", ctx.caller, rights, rootPathTarget(input.local), ctx.answered);

          const home = api.home();
          const worktreesRoot = resolveWorktreesRoot();
          const verified = await verifyRootAsync(input, {
            home,
            worktreesRoot,
            secretsDir: api.secrets?.dir,
            recheckTarget: (realLocal) => {
              authorizeRootWrite("git.root.register", ctx.caller, rights, rootPathTarget(realLocal), ctx.answered);
            },
          });

          return ctx.db.transaction((tx) => {
            const conflicts = worktrees.findActiveRootConflicts(tx.client, {
              local: verified.local,
              commonDir: verified.commonDir,
              name: verified.name,
            });
            if (conflicts.length === 1 && isExactRootMatch(conflicts[0]!, verified)) {
              const existing = conflicts[0]!;
              return { root: toRootRecord(existing), local: existing.local, worktreesRoot };
            }
            if (conflicts.length > 0) {
              throw new RootRefusal(
                "CONFLICT",
                "an active root with this path, repository, or name is already registered",
              );
            }
            const id = newRootId();
            const now = Date.now();
            worktrees.insertRoot(tx.client, {
              id,
              rev: 1,
              name: verified.name,
              local: verified.local,
              commonDir: verified.commonDir,
              remoteHost: verified.remote?.host ?? "",
              remotePath: verified.remote?.path ?? "",
              base: verified.base,
              source: "action",
              createdAt: now,
              updatedAt: now,
            });
            tx.emit(GitRootRegistered, { id, rev: 1, source: "action" });
            return {
              root: {
                id,
                rev: 1,
                name: verified.name,
                remote: verified.remote,
                base: verified.base,
                source: "action" as const,
              },
              local: verified.local,
              worktreesRoot,
            };
          });
        },
      }),
    );

    api.action(
      action(gitRootList, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run(input) {
          return worktrees.activeRootsPage(input.limit, input.cursor);
        },
      }),
    );

    api.action(
      action(gitRootGet, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run(input, ctx) {
          const rights = api.rights?.(ctx.caller) ?? "unlimited";
          authorizeRootRead("git.root.get", ctx.caller, rights, input.id, ctx.answered);
          const row = worktrees.activeRootById(input.id);
          if (row === undefined) {
            throw new RootRefusal("NOT_FOUND", "root not found");
          }
          return {
            root: toRootRecord(row),
            local: row.local,
            worktreesRoot: worktreesRootFromCache(),
          };
        },
      }),
    );

    api.action(
      action(gitRootResolve, {
        recovery: "repeat",
        effect: "read",
        world: "local",
        async run(input, ctx) {
          const rights = api.rights?.(ctx.caller) ?? "unlimited";
          authorizeRootRead("git.root.resolve", ctx.caller, rights, input.id, ctx.answered);

          const before = worktrees.activeRootById(input.id);
          if (before === undefined) {
            throw new RootRefusal("NOT_FOUND", "root not found");
          }
          if (before.rev !== input.rev) {
            throw new RootRefusal("REVISION", "root revision mismatch");
          }

          const home = api.home();
          const worktreesRoot = resolveWorktreesRoot();
          const storedRemote =
            before.remoteHost === "" && before.remotePath === ""
              ? undefined
              : { host: before.remoteHost, path: before.remotePath };
          let verified: VerifiedRoot;
          try {
            verified = await verifyRootAsync(
              {
                local: before.local,
                name: before.name,
                ...(storedRemote === undefined ? {} : { remote: storedRemote }),
                base: before.base,
              },
              { home, worktreesRoot, secretsDir: api.secrets?.dir },
            );
          } catch (error) {
            if (error instanceof RootRefusal && error.code === "FORBIDDEN") throw error;
            throw new RootRefusal(
              "ROOT_CHANGED",
              "registered root no longer matches its recorded checkout, remote, or base",
            );
          }

          if (
            verified.local !== before.local ||
            verified.commonDir !== before.commonDir ||
            (verified.remote?.host ?? "") !== before.remoteHost ||
            (verified.remote?.path ?? "") !== before.remotePath ||
            verified.base !== before.base
          ) {
            throw new RootRefusal(
              "ROOT_CHANGED",
              "registered root no longer matches its recorded checkout, remote, or base",
            );
          }

          const after = worktrees.activeRootById(input.id);
          if (after === undefined) {
            throw new RootRefusal("NOT_FOUND", "root was unregistered during resolution");
          }
          if (after.rev !== input.rev) {
            throw new RootRefusal("REVISION", "root revision changed during resolution");
          }

          return { root: toRootRecord(after), local: after.local, worktreesRoot };
        },
      }),
    );

    api.action(
      action(gitRootUnregister, {
        recovery: "repeat",
        effect: "write",
        world: "niwa",
        run(input, ctx) {
          const rights = api.rights?.(ctx.caller) ?? "unlimited";
          authorizeRootWrite("git.root.unregister", ctx.caller, rights, input.id, ctx.answered);

          return ctx.db.transaction((tx) => {
            const row = worktrees.rootById(input.id, tx.client);
            if (row === undefined) {
              throw new RootRefusal("NOT_FOUND", "root not found");
            }
            if (row.removedAt !== null) {
              if (row.source === "action" && row.rev === input.rev + 1) {
                return { id: row.id, rev: row.rev, removed: true as const };
              }
              throw new RootRefusal("NOT_FOUND", "root not found");
            }
            if (row.source === "config") {
              throw new RootRefusal("CONFIG_OWNED", "config-owned roots cannot be unregistered via action");
            }
            if (row.rev !== input.rev) {
              throw new RootRefusal("REVISION", "root revision mismatch");
            }
            const nextRev = row.rev + 1;
            const now = Date.now();
            const updated = worktrees.markRootRemoved(tx.client, row.id, row.rev, nextRev, now);
            if (!updated) {
              throw new RootRefusal("REVISION", "root revision mismatch");
            }
            tx.emit(GitRootUnregistered, { id: row.id, rev: nextRev, source: "action" });
            return { id: row.id, rev: nextRev, removed: true as const };
          });
        },
      }),
    );

    api.action(
      action(gitRootMatch, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run(input) {
          const activeRoots = worktrees.activeRoots();
          const activeWorktrees = worktrees.activeWorktreePaths();
          const worktreesRoot =
            activeRoots.length === 0 && activeWorktrees.length === 0 ? undefined : worktreesRootFromCache();
          return matchCwd(input.cwd, activeRoots, activeWorktrees, worktreesRoot);
        },
      }),
    );

  },
    { summary: "Managed Git worktrees, branches, and head tracking" },
  );
}

/** A fixed description of the module's own. */
function description(text: string): EntityDescription {
  return EntityDescription.parse(text);
}

/** The directories of the store named like a worktree id. */
function orphanDirs(store: string): string[] {
  if (!existsSync(store)) return [];
  const pattern = idSchema("worktree");
  return readdirSync(store, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && pattern.safeParse(entry.name).success)
    .map((entry) => entry.name);
}

export {
  CreatedWorktree,
  RootByIdInput,
  RootItem,
  RootPageInput,
  RootPinInput,
  RootRegisterInput,
  RootsConfig,
  SessionWorktree,
  WorktreeListItem,
  WorktreeStateFilter,
  gitCleanupConfig,
  gitHeadObserve,
  gitRootGet,
  gitRootList,
  gitRootMatch,
  gitRootRegister,
  gitRootResolve,
  gitRootUnregister,
  WorktreeCleanupResult,
  WorktreeEntity,
  WorktreeOption,
  WorktreePinResult,
  WorktreeState,
  WorktreeUnpinResult,
  gitWorktreeCleanup,
  gitWorktreeCreate,
  gitWorktreeGet,
  gitWorktreeList,
  gitWorktreePin,
  gitWorktreeRemove,
  gitWorktreeUnpin,
} from "./actions.ts";
export type { WorktreeOptionGiven } from "./actions.ts";
export {
  CommitId,
  GIT_TYPES,
  GitRootRegistered,
  GitRootUnregistered,
  GitRootUpdated,
  HeadMoved,
  RemoteUpdated,
  RootBase,
  RootEventPayload,
  RootId,
  RootLocal,
  RootName,
  RootRecord,
  RootRemote,
  RootRev,
  RootSource,
  Worktree,
  WorktreeCleanupPolicy,
  WorktreeCreated,
  WorktreeId,
  WorktreePinHolder,
  WorktreePinned,
  WorktreeRemote,
  WorktreeRemovalClaimed,
  WorktreeRemoved,
  WorktreeReserved,
  WorktreeUnpinned,
} from "./record-types.ts";
export {
  GIT_MIGRATIONS,
  GitStore,
  gitRootsTable,
  gitSessionCwdsTable,
  gitWorktreePinsTable,
  gitWorktreesTable,
  toRootRecord,
} from "./store.ts";
export type { StoredRootRow, StoredWorktreePin, WorktreeEntry } from "./store.ts";
export {
  createGitSurface,
  gitUiModule,
  isPathWithin,
  resolveCwdToRootAndWorktree,
  safeRealpath,
} from "./surface.ts";
export type {
  GitRootSafeRow,
  GitRootSurfaceRow,
  GitStandingInfo,
  GitSurfaceDeps,
  GitWorktreeSafeRow,
  GitWorktreeSurfaceRow,
  ResolvableWorktree,
  ResolvedCwdMatch,
} from "./surface.ts";
