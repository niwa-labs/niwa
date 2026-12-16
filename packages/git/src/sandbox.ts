/**
 * Git metadata verification and plain sandbox path grant resolution.
 *
 * Inspects `.git` pointers, `gitdir:`, `commondir`, and submodule pointers using `O_NOFOLLOW`
 * regular-file reads and canonical directory checks, returning plain serializable `{ read, write }`
 * path lists so `@niwa-labs/sandbox` stays completely unaware of Git.
 *
 * Read grants are NEVER derived from files inside writable Git directories (such as
 * `objects/info/alternates`), so a boxed process cannot widen its own read access across launches.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import type { PluginApi } from "@niwa-labs/plugin";

import { WorktreeSandboxGrants } from "./record-types.ts";
import { registeredWorktree } from "./registration.ts";

export { WorktreeSandboxGrants } from "./record-types.ts";

/**
 * An externally created linked checkout has no Niwa registration. Accept only Git's
 * absolute, reciprocal pointers. Never inherit a managed checkout's write grants.
 */
export function linkedCheckoutReads(path: string): string[] | undefined {
  try {
    if (!isCanonicalDirectory(path)) return;
    const dot = join(path, ".git");
    const admin = /^gitdir: (\/[^\r\n\0]+)\r?\n?$/.exec(readGitPointer(dot))?.[1];
    if (!admin || resolve(admin) !== admin || !isCanonicalDirectory(admin)) return;
    const common = dirname(dirname(admin));
    if (basename(common) !== ".git" || basename(dirname(admin)) !== "worktrees") return;
    if (readGitPointer(join(admin, "gitdir")).trimEnd() !== dot ||
        readGitPointer(join(admin, "commondir")).trimEnd() !== "../..") return;
    if (!tryResolveWorktreeGrants({ path, repo: dirname(common), id: basename(admin) })) return;

    const reads = [join(common, "objects"), join(common, "refs")];
    if (!reads.every(isCanonicalDirectory)) return;
    const head = readGitPointer(join(admin, "HEAD")).trimEnd();
    if (!/^(?:ref: refs\/heads\/[^\s\0]+|[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) return;
    // Homebrew Git treats an inaccessible local config as fatal even for status.
    if (!lstatSync(join(common, "HEAD")).isFile()) return;
    const files = ["HEAD", "commondir", "gitdir", "index"].map(name => join(admin, name));
    files.push(join(common, "config"));
    for (const name of ["packed-refs", "info/exclude"]) {
      const file = join(common, name);
      if (lstatSync(file, { throwIfNoEntry: false })) files.push(file);
    }
    for (const file of files) {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || realpathSync(file) !== file) return;
      reads.push(file);
    }
    return reads;
  } catch {
    return undefined;
  }
}

const MAX_POINTER_BYTES = 8192;

/** Coordinates of a registered managed Git worktree. */
export interface WorktreeTarget {
  readonly id: string;
  readonly path: string;
  readonly repo: string;
}

/** Why Git metadata verification for a checkout was refused. */
export type GitSandboxRefusalCode = "not-granted" | "closed" | "invalid-metadata";

/** Raised when a checkout's Git metadata cannot be safely verified or authorized for a sandbox. */
export class GitMetadataRefusal extends Error {
  override name = "GitMetadataRefusal";
  readonly code: GitSandboxRefusalCode;

  constructor(code: GitSandboxRefusalCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Whether `root` equals or contains `target`. */
function covers(root: string, target: string): boolean {
  return root === target || target.startsWith(root.endsWith("/") ? root : `${root}/`);
}

/** Read a small regular metadata file without following symlinks or blocking on special files. */
function readGitPointer(path: string, options: { readonly allowEmpty?: boolean } = {}): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_POINTER_BYTES || (!options.allowEmpty && stat.size === 0)) {
      throw new Error("invalid Git pointer");
    }
    if (stat.size === 0) return "";
    const buffer = Buffer.alloc(stat.size + 1);
    if (readSync(fd, buffer, 0, buffer.length, 0) !== stat.size) throw new Error("Git pointer changed");
    return buffer.toString("utf8", 0, stat.size);
  } finally {
    closeSync(fd);
  }
}

/** Check that `path` exists, is a real directory (not a symlink), and is already canonical. */
function isCanonicalDirectory(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && realpathSync(path) === path;
  } catch {
    return false;
  }
}

/** Check every directory from `root` down to `target` with `lstatSync` so symlinks cannot redirect traversal. */
function directoryChainIsReal(root: string, target: string): boolean {
  if (!covers(root, target)) return false;
  const dirs = [target];
  for (let cur = target; cur !== root;) {
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
    dirs.push(cur);
  }
  return dirs.reverse().every((dir) => {
    try {
      return lstatSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
}

/** Parse a plain or double-quoted value from a `.gitmodules` `path = ...` line. */
function parseGitConfigPath(raw: string): string {
  if (!raw.startsWith("\"")) return raw;
  if (raw.length < 2 || !raw.endsWith("\"")) throw new Error("unterminated quoted path in .gitmodules");
  let out = "";
  for (let i = 1; i < raw.length - 1; i += 1) {
    const ch = raw[i] as string;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length - 1) throw new Error("dangling escape in .gitmodules");
    const next = raw[i] as string;
    if (next === "\\" || next === "\"") out += next;
    else if (next === "t") out += "\t";
    else throw new Error("unsupported escape in .gitmodules");
  }
  return out;
}

/**
 * Verify that `objects/info` and `objects/info/alternates` are not symlinks. Alternates are NEVER
 * converted into sandbox read grants because `<common>/objects` is writable by the box.
 */
function verifyAlternatesNotSymlinked(common: string): void {
  const infoDir = join(common, "objects", "info");
  const infoStat = lstatSync(infoDir, { throwIfNoEntry: false });
  if (infoStat === undefined) return;
  if (!infoStat.isDirectory()) throw new Error("objects/info is not a directory");

  const altFile = join(infoDir, "alternates");
  const altStat = lstatSync(altFile, { throwIfNoEntry: false });
  if (altStat !== undefined && !altStat.isFile()) {
    throw new Error("objects/info/alternates is not a regular file");
  }
}

/**
 * Verify optional submodule metadata inside a managed worktree: `<common>/modules` and
 * `<admin>/modules` must not be symlinks, `.gitmodules` must be a regular file if present, and any
 * initialized submodule `.git` file inside the checkout must resolve strictly under canonical
 * `<common>/modules` or `<admin>/modules`.
 */
function verifySubmodules(checkoutPath: string, common: string, admin: string): void {
  const commonModules = join(common, "modules");
  const adminModules = join(admin, "modules");
  for (const dir of [commonModules, adminModules]) {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat !== undefined && !stat.isDirectory()) throw new Error(`submodule directory ${dir} is not a directory`);
  }

  const gitmodules = join(checkoutPath, ".gitmodules");
  const modStat = lstatSync(gitmodules, { throwIfNoEntry: false });
  if (modStat === undefined) return;
  if (!modStat.isFile()) throw new Error(".gitmodules is not a regular file");

  const content = readGitPointer(gitmodules, { allowEmpty: true });
  for (const rawLine of content.split(/\r?\n/)) {
    const match = /^\s*path\s*=\s*(.+?)\s*$/.exec(rawLine);
    if (!match) continue;
    const subRel = parseGitConfigPath(match[1] as string);
    if (!subRel || subRel.includes("\0") || isAbsolute(subRel)) throw new Error("invalid submodule path in .gitmodules");
    const subDir = resolve(checkoutPath, subRel);
    if (!covers(checkoutPath, subDir) || subDir === checkoutPath) throw new Error("submodule path escapes checkout");

    const subStat = lstatSync(subDir, { throwIfNoEntry: false });
    if (subStat === undefined) continue;
    if (!subStat.isDirectory()) throw new Error(`submodule path ${subDir} is not a directory`);
    if (!directoryChainIsReal(checkoutPath, subDir)) throw new Error(`submodule path ${subDir} traverses a symlink`);

    const subDot = join(subDir, ".git");
    const subDotStat = lstatSync(subDot, { throwIfNoEntry: false });
    if (subDotStat === undefined || subDotStat.isDirectory()) continue;
    if (!subDotStat.isFile() || subDotStat.size > MAX_POINTER_BYTES) throw new Error(`invalid submodule .git pointer at ${subDot}`);

    const name = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readGitPointer(subDot))?.[1];
    if (!name || name.includes("\0")) throw new Error(`invalid submodule gitdir in ${subDot}`);
    const pointed = resolve(subDir, name);
    if (!isCanonicalDirectory(pointed)) throw new Error(`submodule gitdir ${pointed} is not a canonical directory`);

    const inCommon = covers(commonModules, pointed) && isCanonicalDirectory(commonModules) && directoryChainIsReal(commonModules, pointed);
    const inAdmin = covers(adminModules, pointed) && isCanonicalDirectory(adminModules) && directoryChainIsReal(adminModules, pointed);
    if (!inCommon && !inAdmin) throw new Error(`submodule gitdir ${pointed} lies outside repository modules`);
  }
}

/**
 * Verify a registered managed worktree's on-disk Git metadata (`O_NOFOLLOW`, canonical directories,
 * bidirectional `gitdir`/`commondir` pointers, `objects`/`refs`/`logs`, and submodules) and return
 * plain serializable sandbox path grants covering only `<common>` (read) and `<admin>`, `objects`,
 * `refs`, `logs` (write).
 */
export function resolveWorktreeGrants(worktree: WorktreeTarget): WorktreeSandboxGrants {
  const { id, path, repo } = worktree;
  const dot = join(path, ".git");
  const invalid = (): never => {
    throw new GitMetadataRefusal(
      "invalid-metadata",
      `Git metadata for ${path}: cannot verify registered checkout at ${dot}. From the checkout, run git rev-parse --path-format=absolute --git-dir --git-common-dir`,
    );
  };

  if (!isAbsolute(repo) || !isAbsolute(path) || basename(id) !== id || !id || id === "." || id === "..") {
    return invalid();
  }

  let entry;
  try {
    entry = lstatSync(dot, { throwIfNoEntry: false });
  } catch {
    throw new GitMetadataRefusal("not-granted", `Git metadata for ${path}: cannot inspect ${dot}`);
  }
  if (!entry?.isFile() || entry.size > MAX_POINTER_BYTES) return invalid();

  try {
    if (!isCanonicalDirectory(path)) return invalid();
    const common = join(repo, ".git");
    const admin = join(common, "worktrees", id);
    if (!isCanonicalDirectory(common) || !isCanonicalDirectory(admin)) return invalid();

    const name = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readGitPointer(dot))?.[1];
    if (!name || name.includes("\0")) return invalid();
    const pointed = resolve(path, name);
    if (pointed !== admin) return invalid();

    const pointer = (file: string) => resolve(admin, readGitPointer(join(admin, file)).trimEnd());
    if (pointer("gitdir") !== dot || pointer("commondir") !== common) return invalid();

    const write: string[] = [admin];
    for (const part of ["objects", "refs", "logs"]) {
      const partPath = join(common, part);
      const stat = lstatSync(partPath, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) return invalid();
      write.push(partPath);
    }

    verifyAlternatesNotSymlinked(common);
    verifySubmodules(path, common, admin);

    return {
      read: [common],
      write,
    };
  } catch (error) {
    if (error instanceof GitMetadataRefusal) throw error;
    return invalid();
  }
}

/** Resolve plain sandbox grants for a worktree, returning `undefined` if missing or unverifiable. */
export function tryResolveWorktreeGrants(worktree: WorktreeTarget): WorktreeSandboxGrants | undefined {
  try {
    return resolveWorktreeGrants(worktree);
  } catch (error) {
    if (error instanceof GitMetadataRefusal) return undefined;
    throw error;
  }
}

/** Resolve plain sandbox read/write grants for a live host-registered managed worktree containing `cwd`. */
export function worktreeGrantsFor(api: Pick<PluginApi, "home" | "journal">, cwd: string): WorktreeSandboxGrants | undefined {
  const worktree = registeredWorktree(api, cwd);
  return worktree === undefined ? undefined : resolveWorktreeGrants(worktree);
}
