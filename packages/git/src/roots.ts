/**
 * Explicit root checkout registry (`git.root.*`) and startup `git.roots` reconciliation.
 *
 * Hard invariants:
 * - Zero automatic discovery: never scans directories, globs, sessions, or external services.
 * - `list`, `get`, and `match` read SQLite only (0 filesystem / Git calls).
 * - Local Git is invoked only for one explicit path during `register` / config reconciliation,
 *   and for one pinned root ID during `resolve`, without mutating Git state.
 * - Safe structured errors (`RootRefusal`) never leak Git stderr, credentials, or raw config text.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";

import { CatchableError, closedPlacesOf, match as matchGrant } from "@niwa-labs/core";
import type { AskScope, Caller, Grant } from "@niwa-labs/core";
import type { PluginApi, PluginDbTransaction } from "@niwa-labs/plugin";

import { rootPathTarget } from "./actions.ts";
import type { RootRegisterInput, RootsConfig } from "./actions.ts";
import { gitRun, gitRunSync, remoteProject } from "./git.ts";
import type { GitResult } from "./git.ts";
import {
  GitRootRegistered,
  GitRootUnregistered,
  GitRootUpdated,
  RootBase,
  RootId,
  RootName,
  RootRemote,
} from "./record-types.ts";
import type { RootRecord, WorktreeId } from "./record-types.ts";
import { toRootRecord } from "./store.ts";
import type { GitStore, StoredRootRow } from "./store.ts";

/** Structured error codes defined by the `git.root.*` contract. */
export type RootRefusalCode =
  | "FORBIDDEN"
  | "INVALID_ROOT"
  | "REMOTE_MISMATCH"
  | "BASE_INVALID"
  | "CONFLICT"
  | "CONFIG_OWNED"
  | "NOT_FOUND"
  | "REVISION"
  | "ROOT_CHANGED";

/** Safe catchable refusal for root registry actions and startup config validation. */
export class RootRefusal extends CatchableError {
  override name = "RootRefusal";
  override readonly code: RootRefusalCode;
  readonly effectPossible = false;

  constructor(code: RootRefusalCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Canonical managed worktrees directory for a Niwa home (`<realpath(home)>/worktrees`). */
export function worktreesOf(home: string): string {
  return join(fs.realpathSync(home), "worktrees");
}

/** Generate a new root checkout ID: `root-<32 lowercase hex>`. */
export function newRootId(): RootId {
  return RootId.parse(`root-${randomUUID().replaceAll("-", "")}`);
}

/** Whether a path contains any `..` parent traversal segment across POSIX or Windows separators. */
export function hasParentTraversal(raw: string): boolean {
  return raw.split(/[\\/]/).some((segment) => segment === "..");
}

/**
 * Pure string normalization for `git.root.match` and prefix comparisons (zero FS calls).
 * Rejects `..` segments, converts `\` to `/`, collapses duplicate slashes and `.`, and trims
 * trailing slashes while preserving POSIX `/` or lowercase Windows drive root `c:/`.
 */
export function normalizeMatchPath(raw: string): string {
  if (hasParentTraversal(raw)) {
    throw new RootRefusal("INVALID_ROOT", "path must not contain parent directory traversal segments");
  }
  const slashed = raw.replaceAll("\\", "/");
  const winDrive = /^([a-zA-Z]):\//.exec(slashed);
  if (winDrive !== null) {
    const drive = `${winDrive[1]!.toLowerCase()}:/`;
    const rest = slashed
      .slice(3)
      .split("/")
      .filter((segment) => segment !== "" && segment !== ".");
    return rest.length === 0 ? drive : `${drive}${rest.join("/")}`;
  }
  if (slashed.startsWith("/")) {
    const rest = slashed
      .slice(1)
      .split("/")
      .filter((segment) => segment !== "" && segment !== ".");
    return rest.length === 0 ? "/" : `/${rest.join("/")}`;
  }
  throw new RootRefusal("INVALID_ROOT", "path must be an absolute path");
}

/** Whether `target` equals `prefix` or lies beneath it on a whole path segment boundary. */
export function isSegmentPrefix(prefix: string, target: string): boolean {
  const normPrefix = normalizeMatchPath(prefix);
  const normTarget = normalizeMatchPath(target);
  if (normTarget === normPrefix) return true;
  const boundary = normPrefix.endsWith("/") ? normPrefix : `${normPrefix}/`;
  return normTarget.startsWith(boundary);
}

/** Active child worktree projection read from SQLite for `git.root.match`. */
export interface ActiveWorktreeMatchRow {
  readonly id: WorktreeId;
  readonly path: string;
  readonly repo: string;
  readonly rootId: RootId | null;
}

/**
 * Pure SQLite-backed matching of `cwd` against active registered roots and active child worktree
 * paths (zero stat, zero realpath, zero Git calls).
 */
export function matchCwd(
  cwd: string,
  activeRoots: readonly StoredRootRow[],
  activeWorktrees: readonly ActiveWorktreeMatchRow[],
  worktreesRoot: string | undefined,
): { root: RootRecord | null; worktree: string | null } {
  const normCwd = normalizeMatchPath(cwd);
  if (activeRoots.length === 0 && activeWorktrees.length === 0) {
    return { root: null, worktree: null };
  }

  const activeById = new Map<RootId, RootRecord>();
  const activeByLocal = new Map<string, RootRecord>();
  for (const row of activeRoots) {
    const record = toRootRecord(row);
    activeById.set(row.id, record);
    activeByLocal.set(normalizeMatchPath(row.local), record);
  }

  const insideWorktrees = worktreesRoot !== undefined && isSegmentPrefix(worktreesRoot, normCwd);

  let best:
    | {
        readonly len: number;
        readonly kind: "root" | "worktree";
        readonly root: RootRecord | null;
        readonly worktree: string | null;
      }
    | undefined;

  if (!insideWorktrees) {
    for (const row of activeRoots) {
      const normRoot = normalizeMatchPath(row.local);
      if (!isSegmentPrefix(normRoot, normCwd)) continue;
      if (best === undefined || normRoot.length > best.len) {
        best = { len: normRoot.length, kind: "root", root: activeById.get(row.id)!, worktree: null };
      }
    }
  }

  for (const wt of activeWorktrees) {
    const normWt = normalizeMatchPath(wt.path);
    if (!isSegmentPrefix(normWt, normCwd)) continue;
    const linkedRoot =
      wt.rootId !== null
        ? (activeById.get(wt.rootId) ?? null)
        : (activeByLocal.get(normalizeMatchPath(wt.repo)) ?? null);
    if (best === undefined || normWt.length > best.len || (normWt.length === best.len && best.kind === "root")) {
      best = { len: normWt.length, kind: "worktree", root: linkedRoot, worktree: wt.id };
    }
  }

  return best === undefined ? { root: null, worktree: null } : { root: best.root, worktree: best.worktree };
}

/** Whether `caller` is the host owner. */
function isOwnerCaller(caller: Caller): boolean {
  return caller.kind === "client" && caller.principal?.kind === "owner";
}

/**
 * Enforce owner or explicit non-wildcard grant for `git.root.register` / `git.root.unregister`
 * before any filesystem or Git access.
 */
export function authorizeRootWrite(
  actionName: "git.root.register" | "git.root.unregister",
  caller: Caller,
  rights: Grant | "unlimited",
  target: string | undefined,
  answered: AskScope | undefined,
): void {
  if (rights === "unlimited" || isOwnerCaller(caller)) return;
  const matched = matchGrant(rights, "call", actionName, target, { irreversible: true });
  if (matched === undefined || (matched.ask && answered === undefined)) {
    throw new RootRefusal("FORBIDDEN", `${actionName} requires the owner or an explicit grant for this action`);
  }
}

/** Enforce read access for `git.root.get` / `git.root.resolve` before returning paths or touching Git. */
export function authorizeRootRead(
  actionName: "git.root.get" | "git.root.resolve",
  caller: Caller,
  rights: Grant | "unlimited",
  id: RootId,
  answered: AskScope | undefined,
): void {
  if (rights === "unlimited" || isOwnerCaller(caller)) return;
  const matched = matchGrant(rights, "call", actionName, id);
  if (matched === undefined || (matched.ask && answered === undefined)) {
    throw new RootRefusal("FORBIDDEN", `${actionName} is not permitted by the caller's grant`);
  }
}

/** Result of verifying one explicit local root checkout against local Git metadata. */
export interface VerifiedRoot {
  readonly local: string;
  readonly commonDir: string;
  readonly remote: RootRemote | null;
  readonly base: string;
  readonly name: string;
}

interface VerifiedRemoteCandidate {
  readonly name: string;
  readonly host: string;
  readonly path: string;
}

/** Restricted paths that a registered root may never reside inside. */
function restrictedPathsOf(home: string, secretsDir: string | undefined): string[] {
  const paths = [...closedPlacesOf(home)];
  if (secretsDir !== undefined && secretsDir.length > 0) {
    try {
      paths.push(fs.realpathSync(secretsDir));
    } catch {
      paths.push(secretsDir);
    }
  }
  return paths;
}

/**
 * Validate the explicit `local` directory before invoking Git: no `..` traversal, exists and is a
 * directory, resolves via realpath, lies outside `worktreesRoot` and restricted host directories,
 * and satisfies any caller path target restriction on the canonical realpath.
 */
function verifyLocalDirectory(
  rawLocal: string,
  worktreesRoot: string,
  restrictedPaths: readonly string[],
  recheckTarget?: (realLocal: string) => void,
): string {
  if (hasParentTraversal(rawLocal)) {
    throw new RootRefusal("INVALID_ROOT", "root path must not contain parent directory traversal segments");
  }
  let localReal: string;
  try {
    const stat = fs.statSync(rawLocal);
    if (!stat.isDirectory()) {
      throw new RootRefusal("INVALID_ROOT", "root path is not a directory");
    }
    localReal = fs.realpathSync(rawLocal);
  } catch (error) {
    if (error instanceof RootRefusal) throw error;
    throw new RootRefusal("INVALID_ROOT", "root path does not exist or cannot be resolved");
  }

  let worktreesReal = worktreesRoot;
  try {
    if (fs.existsSync(worktreesRoot)) worktreesReal = fs.realpathSync(worktreesRoot);
  } catch {
    // Keep canonical home-derived worktreesRoot if the directory does not yet exist.
  }
  if (isSegmentPrefix(worktreesReal, localReal)) {
    throw new RootRefusal("INVALID_ROOT", "managed worktrees directory cannot be registered as a root");
  }

  for (const restricted of restrictedPaths) {
    if (isSegmentPrefix(restricted, localReal)) {
      throw new RootRefusal("FORBIDDEN", "root path lies inside a restricted host directory");
    }
  }

  recheckTarget?.(localReal);
  return localReal;
}

/** Validate `rev-parse` output proving `localReal` is a non-bare main checkout matching `topOf` and `commonDirOf`. */
function parseCheckoutRevParse(localReal: string, result: GitResult): string {
  if (result.code !== 0) {
    throw new RootRefusal("INVALID_ROOT", "path is not a valid local Git repository checkout");
  }
  const lines = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < 5) {
    throw new RootRefusal("INVALID_ROOT", "path is not a valid local Git repository checkout");
  }
  const [isBare, insideWorkTree, topLine, gitDirLine, commonDirLine] = lines as [
    string,
    string,
    string,
    string,
    string,
  ];
  if (isBare !== "false" || insideWorkTree !== "true") {
    throw new RootRefusal("INVALID_ROOT", "bare repositories cannot be registered as roots");
  }
  let topReal: string;
  let gitDirReal: string;
  let commonDirReal: string;
  try {
    topReal = fs.realpathSync(topLine);
    gitDirReal = fs.realpathSync(gitDirLine);
    commonDirReal = fs.realpathSync(commonDirLine);
  } catch {
    throw new RootRefusal("INVALID_ROOT", "could not resolve canonical Git checkout directories");
  }
  if (topReal !== localReal) {
    throw new RootRefusal("INVALID_ROOT", "root path must match the repository top-level directory exactly");
  }
  if (gitDirReal !== commonDirReal) {
    throw new RootRefusal("INVALID_ROOT", "linked Git worktrees cannot be registered as roots");
  }
  if (basename(commonDirReal) === ".git") {
    try {
      if (fs.realpathSync(dirname(commonDirReal)) !== localReal) {
        throw new RootRefusal("INVALID_ROOT", "root checkout does not own its Git common directory");
      }
    } catch (error) {
      if (error instanceof RootRefusal) throw error;
      throw new RootRefusal("INVALID_ROOT", "root checkout does not own its Git common directory");
    }
  }
  return commonDirReal;
}

/** Validate a single remote's fetch and push URLs against `remoteProject` and `RootRemote`. */
function parseVerifiedRemote(
  remoteName: string,
  fetchResult: GitResult,
  pushResult: GitResult,
): VerifiedRemoteCandidate | undefined {
  if (fetchResult.code !== 0) return undefined;
  const project = remoteProject(fetchResult.stdout.trim());
  if (project === undefined || !RootRemote.safeParse(project).success) return undefined;
  const pushUrls = pushResult.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (pushResult.code !== 0 || pushUrls.length === 0) return undefined;
  for (const url of pushUrls) {
    const pushed = remoteProject(url);
    if (pushed === undefined || pushed.host !== project.host || pushed.path !== project.path) {
      return undefined;
    }
  }
  return { name: remoteName, host: project.host, path: project.path };
}

/** Select the single verified remote matching optional expected remote and optional explicit branch remote config. */
function selectVerifiedRemote(
  verifiedRemotes: readonly VerifiedRemoteCandidate[],
  expectedRemote: RootRemote | undefined,
  explicitBranchRemote: string | undefined,
): VerifiedRemoteCandidate {
  if (expectedRemote !== undefined) {
    const wantHost = expectedRemote.host.toLowerCase();
    const wantPath = expectedRemote.path;
    const matching = verifiedRemotes.filter((r) => r.host === wantHost && r.path === wantPath);
    if (matching.length === 0) {
      throw new RootRefusal("REMOTE_MISMATCH", "configured git remotes do not match the expected remote");
    }
    if (explicitBranchRemote !== undefined) {
      if (explicitBranchRemote === ".") {
        throw new RootRefusal("REMOTE_MISMATCH", "base branch is configured to push locally only");
      }
      const byBranch = matching.find((r) => r.name === explicitBranchRemote);
      if (byBranch === undefined) {
        throw new RootRefusal("REMOTE_MISMATCH", "base branch remote does not match the expected remote");
      }
      return byBranch;
    }
    return matching.find((r) => r.name === "origin") ?? matching[0]!;
  }

  if (verifiedRemotes.length === 0) {
    throw new RootRefusal("INVALID_ROOT", "repository has no verified server remote");
  }

  if (explicitBranchRemote !== undefined) {
    if (explicitBranchRemote === ".") {
      throw new RootRefusal("REMOTE_MISMATCH", "base branch is configured to push locally only");
    }
    const byBranch = verifiedRemotes.find((r) => r.name === explicitBranchRemote);
    if (byBranch === undefined) {
      throw new RootRefusal("REMOTE_MISMATCH", "base branch remote could not be verified");
    }
    return byBranch;
  }

  const distinctProjects = new Set(verifiedRemotes.map((r) => `${r.host}\0${r.path}`));
  if (distinctProjects.size > 1) {
    throw new RootRefusal("REMOTE_MISMATCH", "repository has multiple remotes; specify remote explicitly");
  }

  return verifiedRemotes.find((r) => r.name === "origin") ?? verifiedRemotes[0]!;
}

/** Basic lexical guard before passing a candidate branch name to `git check-ref-format`. */
function isLexicallySafeBranch(base: string): boolean {
  return (
    RootBase.safeParse(base).success &&
    !base.startsWith("-") &&
    !base.startsWith("refs/") &&
    base !== "HEAD" &&
    base !== "@"
  );
}

/** Parse `git config --get-regexp '^branch\..*\.remote$'` into branches pointing at `remoteName`. */
function parseTrackingBranchesForRemote(raw: string, remoteName: string): string[] {
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const space = trimmed.lastIndexOf(" ");
    if (space <= 0) continue;
    const key = trimmed.slice(0, space);
    const value = trimmed.slice(space + 1);
    if (value !== remoteName) continue;
    if (!key.startsWith("branch.") || !key.endsWith(".remote")) continue;
    const branch = key.slice("branch.".length, -".remote".length);
    if (branch !== "") out.push(branch);
  }
  return out;
}

/** Derive and validate the root name (explicit, last segment of `remote.path`, or directory basename for local-only repos). */
function resolveRootName(explicitName: string | undefined, remote: RootRemote | null, localReal: string): string {
  if (explicitName !== undefined) {
    const parsed = RootName.safeParse(explicitName);
    if (!parsed.success) {
      throw new RootRefusal("INVALID_ROOT", "root name is invalid");
    }
    return parsed.data;
  }
  const derived = remote !== null ? (remote.path.split("/").at(-1) ?? "") : basename(localReal);
  const parsed = RootName.safeParse(derived);
  if (!parsed.success) {
    throw new RootRefusal(
      "INVALID_ROOT",
      remote !== null
        ? "default root name from remote path is invalid; specify name explicitly"
        : "default root name from local directory is invalid; specify name explicitly",
    );
  }
  return parsed.data;
}

/** Parse `git for-each-ref --format=%(refname) refs/heads` into local branch names. */
function parseLocalBranches(raw: string): string[] {
  const prefix = "refs/heads/";
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length))
    .filter((branch) => branch !== "");
}

const REV_PARSE_CHECKOUT_ARGS = [
  "rev-parse",
  "--is-bare-repository",
  "--is-inside-work-tree",
  "--show-toplevel",
  "--path-format=absolute",
  "--git-dir",
  "--git-common-dir",
] as const;

/** Verify one root checkout asynchronously using `gitRun` (for `git.root.register` and `git.root.resolve`). */
export async function verifyRootAsync(
  input: RootRegisterInput,
  opts: {
    readonly home: string;
    readonly worktreesRoot: string;
    readonly secretsDir?: string;
    readonly recheckTarget?: (realLocal: string) => void;
  },
): Promise<VerifiedRoot> {
  const restricted = restrictedPathsOf(opts.home, opts.secretsDir);
  const localReal = verifyLocalDirectory(input.local, opts.worktreesRoot, restricted, opts.recheckTarget);

  const checkout = await gitRun(localReal, REV_PARSE_CHECKOUT_ARGS);
  const commonDir = parseCheckoutRevParse(localReal, checkout);

  const remoteList = await gitRun(localReal, ["remote"]);
  const remoteNames =
    remoteList.code === 0
      ? [...new Set(remoteList.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== ""))]
      : [];

  const verifiedRemotes: VerifiedRemoteCandidate[] = [];
  for (const name of remoteNames) {
    const fetchResult = await gitRun(localReal, ["remote", "get-url", name]);
    const pushResult = await gitRun(localReal, ["remote", "get-url", "--push", "--all", name]);
    const parsed = parseVerifiedRemote(name, fetchResult, pushResult);
    if (parsed !== undefined) verifiedRemotes.push(parsed);
  }

  const configuredValue = async (key: string): Promise<string | undefined> => {
    const res = await gitRun(localReal, ["config", "--get", key]);
    const val = res.code === 0 ? res.stdout.trim() : "";
    return val === "" ? undefined : val;
  };

  const explicitBranchRemote = async (branch: string): Promise<string | undefined> => {
    return (
      (await configuredValue(`branch.${branch}.pushRemote`)) ??
      (await configuredValue("remote.pushDefault")) ??
      (await configuredValue(`branch.${branch}.remote`))
    );
  };

  const validateAndVerifyBase = async (
    candidate: string,
    opts?: { readonly allowUnbornHead?: boolean },
  ): Promise<string> => {
    if (!isLexicallySafeBranch(candidate)) {
      throw new RootRefusal("BASE_INVALID", "base branch name is invalid");
    }
    const fmtFull = await gitRun(localReal, ["check-ref-format", `refs/heads/${candidate}`]);
    const fmtBranch = await gitRun(localReal, ["check-ref-format", "--branch", candidate]);
    if (fmtFull.code !== 0 || fmtBranch.code !== 0 || fmtBranch.stdout.trim() !== candidate) {
      throw new RootRefusal("BASE_INVALID", "base branch name is invalid");
    }
    const headCommit = await gitRun(localReal, ["rev-parse", "--verify", "-q", `refs/heads/${candidate}^{commit}`]);
    const directCommit = await gitRun(localReal, ["rev-parse", "--verify", "-q", `${candidate}^{commit}`]);
    const headSha = headCommit.code === 0 ? headCommit.stdout.trim() : "";
    const directSha = directCommit.code === 0 ? directCommit.stdout.trim() : "";
    if (headSha === "" || directSha !== headSha) {
      if (opts?.allowUnbornHead) {
        const localRefs = await gitRun(localReal, ["for-each-ref", "--format=%(refname)", "refs/heads"]);
        const localBranches = localRefs.code === 0 ? parseLocalBranches(localRefs.stdout) : [];
        const symHead = await gitRun(localReal, ["symbolic-ref", "-q", "HEAD"]);
        if (localBranches.length === 0 && symHead.code === 0 && symHead.stdout.trim() === `refs/heads/${candidate}`) {
          return candidate;
        }
      }
      throw new RootRefusal("BASE_INVALID", "base branch does not resolve to a local commit");
    }
    return candidate;
  };

  if (remoteNames.length === 0 && input.remote === undefined) {
    let resolvedBase: string;
    if (input.base !== undefined) {
      resolvedBase = await validateAndVerifyBase(input.base, { allowUnbornHead: true });
    } else {
      const localRefs = await gitRun(localReal, ["for-each-ref", "--format=%(refname)", "refs/heads"]);
      const localBranches = localRefs.code === 0 ? parseLocalBranches(localRefs.stdout) : [];
      if (localBranches.length === 1) {
        resolvedBase = await validateAndVerifyBase(localBranches[0]!);
      } else if (localBranches.length === 0) {
        const symHead = await gitRun(localReal, ["symbolic-ref", "-q", "HEAD"]);
        const target = symHead.code === 0 ? symHead.stdout.trim() : "";
        if (!target.startsWith("refs/heads/")) {
          throw new RootRefusal("BASE_INVALID", "cannot determine default base branch unambiguously; specify base explicitly");
        }
        resolvedBase = await validateAndVerifyBase(target.slice("refs/heads/".length), { allowUnbornHead: true });
      } else {
        throw new RootRefusal("BASE_INVALID", "cannot determine default base branch unambiguously; specify base explicitly");
      }
    }
    const name = resolveRootName(input.name, null, localReal);
    return { local: localReal, commonDir, remote: null, base: resolvedBase, name };
  }

  let selectedRemote: VerifiedRemoteCandidate;
  let resolvedBase: string;

  if (input.base !== undefined) {
    const branchRemote = await explicitBranchRemote(input.base);
    selectedRemote = selectVerifiedRemote(verifiedRemotes, input.remote, branchRemote);
    resolvedBase = await validateAndVerifyBase(input.base);
  } else {
    selectedRemote = selectVerifiedRemote(verifiedRemotes, input.remote, undefined);
    const prefix = `refs/remotes/${selectedRemote.name}/`;
    const symHead = await gitRun(localReal, ["symbolic-ref", "-q", `${prefix}HEAD`]);
    let discovered: string | undefined;
    if (symHead.code === 0) {
      const target = symHead.stdout.trim();
      if (target.startsWith(prefix)) {
        discovered = target.slice(prefix.length);
      }
    }
    if (discovered === undefined) {
      const remoteRefs = await gitRun(localReal, [
        "for-each-ref",
        "--format=%(refname)",
        `refs/remotes/${selectedRemote.name}`,
      ]);
      const remoteBranches =
        remoteRefs.code === 0
          ? remoteRefs.stdout
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => line.startsWith(prefix) && line !== `${prefix}HEAD`)
              .map((line) => line.slice(prefix.length))
          : [];
      if (remoteBranches.length > 1) {
        throw new RootRefusal("BASE_INVALID", "remote default branch is ambiguous; specify base explicitly");
      }
      const trackingRaw = await gitRun(localReal, ["config", "--get-regexp", "^branch\\..*\\.remote$"]);
      const tracking = trackingRaw.code === 0 ? parseTrackingBranchesForRemote(trackingRaw.stdout, selectedRemote.name) : [];

      if (remoteBranches.length === 1) {
        const sole = remoteBranches[0]!;
        if (tracking.length > 1 || (tracking.length === 1 && tracking[0] !== sole)) {
          throw new RootRefusal("BASE_INVALID", "remote default branch is ambiguous; specify base explicitly");
        }
        discovered = sole;
      } else if (tracking.length === 1) {
        const sole = tracking[0]!;
        const merge = await configuredValue(`branch.${sole}.merge`);
        const currentHead = await gitRun(localReal, ["symbolic-ref", "--short", "-q", "HEAD"]);
        const currentBranch = currentHead.code === 0 ? currentHead.stdout.trim() : "";
        if (merge === `refs/heads/${sole}` && currentBranch === sole) {
          discovered = sole;
        }
      }
    }
    if (discovered === undefined) {
      throw new RootRefusal("BASE_INVALID", "cannot determine default base branch unambiguously; specify base explicitly");
    }
    resolvedBase = await validateAndVerifyBase(discovered);
    // Ensure discovered branch does not explicitly push to a different or local-only remote.
    const branchRemote = await explicitBranchRemote(resolvedBase);
    if (branchRemote !== undefined) {
      selectedRemote = selectVerifiedRemote(verifiedRemotes, input.remote ?? { host: selectedRemote.host, path: selectedRemote.path }, branchRemote);
    }
  }

  const remote: RootRemote = { host: selectedRemote.host, path: selectedRemote.path };
  const name = resolveRootName(input.name, remote, localReal);
  return { local: localReal, commonDir, remote, base: resolvedBase, name };
}

/** Verify one root checkout synchronously using `gitRunSync` (for atomic startup `git.roots` reconciliation). */
export function verifyRootSync(
  input: RootRegisterInput,
  opts: {
    readonly home: string;
    readonly worktreesRoot: string;
    readonly secretsDir?: string;
  },
): VerifiedRoot {
  const restricted = restrictedPathsOf(opts.home, opts.secretsDir);
  const localReal = verifyLocalDirectory(input.local, opts.worktreesRoot, restricted);

  const checkout = gitRunSync(localReal, REV_PARSE_CHECKOUT_ARGS);
  const commonDir = parseCheckoutRevParse(localReal, checkout);

  const remoteList = gitRunSync(localReal, ["remote"]);
  const remoteNames =
    remoteList.code === 0
      ? [...new Set(remoteList.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== ""))]
      : [];

  const verifiedRemotes: VerifiedRemoteCandidate[] = [];
  for (const name of remoteNames) {
    const fetchResult = gitRunSync(localReal, ["remote", "get-url", name]);
    const pushResult = gitRunSync(localReal, ["remote", "get-url", "--push", "--all", name]);
    const parsed = parseVerifiedRemote(name, fetchResult, pushResult);
    if (parsed !== undefined) verifiedRemotes.push(parsed);
  }

  const configuredValue = (key: string): string | undefined => {
    const res = gitRunSync(localReal, ["config", "--get", key]);
    const val = res.code === 0 ? res.stdout.trim() : "";
    return val === "" ? undefined : val;
  };

  const explicitBranchRemote = (branch: string): string | undefined => {
    return (
      configuredValue(`branch.${branch}.pushRemote`) ??
      configuredValue("remote.pushDefault") ??
      configuredValue(`branch.${branch}.remote`)
    );
  };

  const validateAndVerifyBase = (
    candidate: string,
    opts?: { readonly allowUnbornHead?: boolean },
  ): string => {
    if (!isLexicallySafeBranch(candidate)) {
      throw new RootRefusal("BASE_INVALID", "base branch name is invalid");
    }
    const fmtFull = gitRunSync(localReal, ["check-ref-format", `refs/heads/${candidate}`]);
    const fmtBranch = gitRunSync(localReal, ["check-ref-format", "--branch", candidate]);
    if (fmtFull.code !== 0 || fmtBranch.code !== 0 || fmtBranch.stdout.trim() !== candidate) {
      throw new RootRefusal("BASE_INVALID", "base branch name is invalid");
    }
    const headCommit = gitRunSync(localReal, ["rev-parse", "--verify", "-q", `refs/heads/${candidate}^{commit}`]);
    const directCommit = gitRunSync(localReal, ["rev-parse", "--verify", "-q", `${candidate}^{commit}`]);
    const headSha = headCommit.code === 0 ? headCommit.stdout.trim() : "";
    const directSha = directCommit.code === 0 ? directCommit.stdout.trim() : "";
    if (headSha === "" || directSha !== headSha) {
      if (opts?.allowUnbornHead) {
        const localRefs = gitRunSync(localReal, ["for-each-ref", "--format=%(refname)", "refs/heads"]);
        const localBranches = localRefs.code === 0 ? parseLocalBranches(localRefs.stdout) : [];
        const symHead = gitRunSync(localReal, ["symbolic-ref", "-q", "HEAD"]);
        if (localBranches.length === 0 && symHead.code === 0 && symHead.stdout.trim() === `refs/heads/${candidate}`) {
          return candidate;
        }
      }
      throw new RootRefusal("BASE_INVALID", "base branch does not resolve to a local commit");
    }
    return candidate;
  };

  if (remoteNames.length === 0 && input.remote === undefined) {
    let resolvedBase: string;
    if (input.base !== undefined) {
      resolvedBase = validateAndVerifyBase(input.base, { allowUnbornHead: true });
    } else {
      const localRefs = gitRunSync(localReal, ["for-each-ref", "--format=%(refname)", "refs/heads"]);
      const localBranches = localRefs.code === 0 ? parseLocalBranches(localRefs.stdout) : [];
      if (localBranches.length === 1) {
        resolvedBase = validateAndVerifyBase(localBranches[0]!);
      } else if (localBranches.length === 0) {
        const symHead = gitRunSync(localReal, ["symbolic-ref", "-q", "HEAD"]);
        const target = symHead.code === 0 ? symHead.stdout.trim() : "";
        if (!target.startsWith("refs/heads/")) {
          throw new RootRefusal("BASE_INVALID", "cannot determine default base branch unambiguously; specify base explicitly");
        }
        resolvedBase = validateAndVerifyBase(target.slice("refs/heads/".length), { allowUnbornHead: true });
      } else {
        throw new RootRefusal("BASE_INVALID", "cannot determine default base branch unambiguously; specify base explicitly");
      }
    }
    const name = resolveRootName(input.name, null, localReal);
    return { local: localReal, commonDir, remote: null, base: resolvedBase, name };
  }

  let selectedRemote: VerifiedRemoteCandidate;
  let resolvedBase: string;

  if (input.base !== undefined) {
    const branchRemote = explicitBranchRemote(input.base);
    selectedRemote = selectVerifiedRemote(verifiedRemotes, input.remote, branchRemote);
    resolvedBase = validateAndVerifyBase(input.base);
  } else {
    selectedRemote = selectVerifiedRemote(verifiedRemotes, input.remote, undefined);
    const prefix = `refs/remotes/${selectedRemote.name}/`;
    const symHead = gitRunSync(localReal, ["symbolic-ref", "-q", `${prefix}HEAD`]);
    let discovered: string | undefined;
    if (symHead.code === 0) {
      const target = symHead.stdout.trim();
      if (target.startsWith(prefix)) {
        discovered = target.slice(prefix.length);
      }
    }
    if (discovered === undefined) {
      const remoteRefs = gitRunSync(localReal, [
        "for-each-ref",
        "--format=%(refname)",
        `refs/remotes/${selectedRemote.name}`,
      ]);
      const remoteBranches =
        remoteRefs.code === 0
          ? remoteRefs.stdout
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => line.startsWith(prefix) && line !== `${prefix}HEAD`)
              .map((line) => line.slice(prefix.length))
          : [];
      if (remoteBranches.length > 1) {
        throw new RootRefusal("BASE_INVALID", "remote default branch is ambiguous; specify base explicitly");
      }
      const trackingRaw = gitRunSync(localReal, ["config", "--get-regexp", "^branch\\..*\\.remote$"]);
      const tracking = trackingRaw.code === 0 ? parseTrackingBranchesForRemote(trackingRaw.stdout, selectedRemote.name) : [];

      if (remoteBranches.length === 1) {
        const sole = remoteBranches[0]!;
        if (tracking.length > 1 || (tracking.length === 1 && tracking[0] !== sole)) {
          throw new RootRefusal("BASE_INVALID", "remote default branch is ambiguous; specify base explicitly");
        }
        discovered = sole;
      } else if (tracking.length === 1) {
        const sole = tracking[0]!;
        const merge = configuredValue(`branch.${sole}.merge`);
        const currentHead = gitRunSync(localReal, ["symbolic-ref", "--short", "-q", "HEAD"]);
        const currentBranch = currentHead.code === 0 ? currentHead.stdout.trim() : "";
        if (merge === `refs/heads/${sole}` && currentBranch === sole) {
          discovered = sole;
        }
      }
    }
    if (discovered === undefined) {
      throw new RootRefusal("BASE_INVALID", "cannot determine default base branch unambiguously; specify base explicitly");
    }
    resolvedBase = validateAndVerifyBase(discovered);
    const branchRemote = explicitBranchRemote(resolvedBase);
    if (branchRemote !== undefined) {
      selectedRemote = selectVerifiedRemote(verifiedRemotes, input.remote ?? { host: selectedRemote.host, path: selectedRemote.path }, branchRemote);
    }
  }

  const remote: RootRemote = { host: selectedRemote.host, path: selectedRemote.path };
  const name = resolveRootName(input.name, remote, localReal);
  return { local: localReal, commonDir, remote, base: resolvedBase, name };
}

/** Whether a verified candidate exactly matches an existing active root row on every bound field. */
export function isExactRootMatch(row: StoredRootRow, verified: VerifiedRoot): boolean {
  return (
    row.local === verified.local &&
    row.commonDir === verified.commonDir &&
    row.remoteHost === (verified.remote?.host ?? "") &&
    row.remotePath === (verified.remote?.path ?? "") &&
    row.base === verified.base &&
    row.name === verified.name
  );
}

/** Identity key for config-owned roots: same `(local, commonDir, remote)` keeps the existing ID. */
function configIdentityKey(item: {
  readonly local: string;
  readonly commonDir: string;
  readonly remoteHost: string;
  readonly remotePath: string;
}): string {
  return `${item.local}\0${item.commonDir}\0${item.remoteHost}\0${item.remotePath}`;
}

/**
 * Validate all declarative `git.roots` entries before any DB write, then apply the desired set of
 * `source="config"` roots atomically in a single SQLite + journal transaction.
 *
 * - Empty array `[]` unregisters all active `source="config"` roots with zero FS/Git calls.
 * - Never hijacks or modifies `source="action"` roots; conflicts abort the entire config atomically.
 * - Preserves `id` and bumps `rev` (`git.root.updated`) when `name` or `base` changes on the same
 *   `(local, commonDir, remote)` identity; identity changes tombstone the old row and create a new ID.
 */
export function reconcileRootsConfig(
  api: Pick<PluginApi, "db" | "home" | "secrets">,
  store: GitStore,
  roots: RootsConfig,
  now: number,
  onWorktreesRoot?: (worktreesRoot: string) => void,
): void {
  // Empty array removes all config-owned roots without touching FS or Git.
  if (roots.length === 0) {
    api.db.transaction((tx: PluginDbTransaction) => {
      const activeConfig = store.activeRoots(tx.client).filter((row) => row.source === "config");
      for (const row of activeConfig) {
        const nextRev = row.rev + 1;
        if (store.markRootRemoved(tx.client, row.id, row.rev, nextRev, now)) {
          tx.emit(GitRootUnregistered, { id: row.id, rev: nextRev, source: "config" });
        }
      }
    });
    return;
  }

  // Phase 1: Validate every configured entry before mutating anything.
  const home = api.home();
  const worktreesRoot = worktreesOf(home);
  onWorktreesRoot?.(worktreesRoot);
  const secretsDir = api.secrets?.dir;

  const desired: VerifiedRoot[] = [];
  const seenLocal = new Set<string>();
  const seenCommon = new Set<string>();
  const seenNameLower = new Set<string>();

  for (let i = 0; i < roots.length; i += 1) {
    const entry = roots[i]!;
    let verified: VerifiedRoot;
    try {
      verified = verifyRootSync(entry, { home, worktreesRoot, secretsDir });
    } catch (error) {
      if (error instanceof RootRefusal) {
        throw new RootRefusal(error.code, `git.roots[${String(i)}]: ${error.message}`);
      }
      throw new RootRefusal("INVALID_ROOT", `git.roots[${String(i)}]: failed to verify root checkout`);
    }
    const nameKey = verified.name.toLowerCase();
    if (seenLocal.has(verified.local) || seenCommon.has(verified.commonDir) || seenNameLower.has(nameKey)) {
      throw new RootRefusal("CONFLICT", `git.roots[${String(i)}] conflicts with another configured root`);
    }
    seenLocal.add(verified.local);
    seenCommon.add(verified.commonDir);
    seenNameLower.add(nameKey);
    desired.push(verified);
  }

  // Phase 2: Reconcile atomically in one SQLite + journal transaction.
  api.db.transaction((tx: PluginDbTransaction) => {
    const activeAll = store.activeRoots(tx.client);
    const activeAction = activeAll.filter((row) => row.source === "action");
    const activeConfig = activeAll.filter((row) => row.source === "config");

    for (let i = 0; i < desired.length; i += 1) {
      const item = desired[i]!;
      const nameLower = item.name.toLowerCase();
      const collision = activeAction.find(
        (row) =>
          row.local === item.local ||
          row.commonDir === item.commonDir ||
          row.name.toLowerCase() === nameLower,
      );
      if (collision !== undefined) {
        throw new RootRefusal(
          "CONFLICT",
          `git.roots[${String(i)}] conflicts with an existing action-registered root`,
        );
      }
    }

    const configByIdentity = new Map<string, StoredRootRow>();
    for (const row of activeConfig) {
      configByIdentity.set(configIdentityKey(row), row);
    }

    const matchedIds = new Set<RootId>();
    const toUpdate: Array<{ readonly existing: StoredRootRow; readonly desired: VerifiedRoot }> = [];
    const toInsert: VerifiedRoot[] = [];

    for (const item of desired) {
      const existing = configByIdentity.get(
        configIdentityKey({
          local: item.local,
          commonDir: item.commonDir,
          remoteHost: item.remote?.host ?? "",
          remotePath: item.remote?.path ?? "",
        }),
      );
      if (existing !== undefined) {
        matchedIds.add(existing.id);
        if (existing.name !== item.name || existing.base !== item.base) {
          toUpdate.push({ existing, desired: item });
        }
      } else {
        toInsert.push(item);
      }
    }

    const toUnregister = activeConfig.filter((row) => !matchedIds.has(row.id));

    // Step 1: Tombstone removed / identity-changed config roots first to release unique keys.
    const unregisteredEvents: Array<{ readonly id: RootId; readonly rev: number }> = [];
    for (const row of toUnregister) {
      const nextRev = row.rev + 1;
      if (store.markRootRemoved(tx.client, row.id, row.rev, nextRev, now)) {
        unregisteredEvents.push({ id: row.id, rev: nextRev });
      }
    }

    // Step 2: Update name/base on surviving identities (two-phase temp names avoid swap collisions).
    // Valid root names forbid "/", so a slash-prefixed sentinel can never collide with any valid name.
    if (toUpdate.length > 0) {
      for (const { existing, desired: item } of toUpdate) {
        if (existing.name.toLowerCase() !== item.name.toLowerCase()) {
          store.renameRootTemp(tx.client, existing.id, `__niwa_swap/${existing.id}/${randomUUID()}`);
        }
      }
    }
    const updatedEvents: Array<{ readonly id: RootId; readonly rev: number }> = [];
    for (const { existing, desired: item } of toUpdate) {
      const nextRev = existing.rev + 1;
      const ok = store.updateRootMeta(tx.client, existing.id, existing.rev, {
        name: item.name,
        base: item.base,
        rev: nextRev,
        updatedAt: now,
      });
      if (!ok) {
        throw new RootRefusal("REVISION", "config root changed concurrently during reconciliation");
      }
      updatedEvents.push({ id: existing.id, rev: nextRev });
    }

    // Step 3: Insert newly configured identities with fresh IDs.
    const registeredEvents: Array<{ readonly id: RootId; readonly rev: number }> = [];
    for (const item of toInsert) {
      const id = newRootId();
      store.insertRoot(tx.client, {
        id,
        rev: 1,
        name: item.name,
        local: item.local,
        commonDir: item.commonDir,
        remoteHost: item.remote?.host ?? "",
        remotePath: item.remote?.path ?? "",
        base: item.base,
        source: "config",
        createdAt: now,
        updatedAt: now,
      });
      registeredEvents.push({ id, rev: 1 });
    }

    // Step 4: Emit one journal record per actual state change.
    for (const event of unregisteredEvents) {
      tx.emit(GitRootUnregistered, { id: event.id, rev: event.rev, source: "config" });
    }
    for (const event of updatedEvents) {
      tx.emit(GitRootUpdated, { id: event.id, rev: event.rev, source: "config" });
    }
    for (const event of registeredEvents) {
      tx.emit(GitRootRegistered, { id: event.id, rev: event.rev, source: "config" });
    }
  });
}
