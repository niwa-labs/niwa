/**
 * Git metadata verification and plain sandbox path grant resolution.
 *
 * Inspects `.git` pointers, `gitdir:`, `commondir`, `objects/info/alternates`, and submodule
 * pointers using `O_NOFOLLOW` regular-file reads and canonical directory checks, returning plain
 * serializable `{ read, write }` path lists so `@niwa-labs/sandbox` stays completely unaware of Git.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import type { PluginApi } from "@niwa-labs/plugin";

import { WorktreeSandboxGrants } from "./record-types.ts";
import { registeredWorktree } from "./registration.ts";

export { WorktreeSandboxGrants } from "./record-types.ts";

const MAX_POINTER_BYTES = 8192;
const MAX_ALTERNATE_DEPTH = 5;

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

/** Options for inspecting a linked checkout (registered or external). */
export interface InspectLinkedCheckoutOptions {
  readonly registered?: WorktreeTarget;
  readonly authorized?: readonly { readonly path: string; readonly mode: "read" | "write" }[];
  readonly isClosed?: (path: string) => boolean;
}

/** Whether `root` equals or contains `target`. */
function covers(root: string, target: string): boolean {
  return root === target || target.startsWith(root.endsWith("/") ? root : `${root}/`);
}

/** Format a path as a `box.read@<target>` rule target for refusal guidance. */
function placeTarget(path: string): string {
  const escaped = (char: string): string =>
    [...new TextEncoder().encode(char)].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join("");
  return path.replace(/[\s*@:{}%]/g, escaped);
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

/** Parse one non-comment line from `objects/info/alternates`. */
function parseAlternateEntry(line: string): string | undefined {
  if (line === "" || line.startsWith("#")) return undefined;
  if (line.includes("\0")) throw new Error("invalid NUL in alternates entry");
  if (!line.startsWith("\"")) return line;
  if (line.length < 2 || !line.endsWith("\"")) throw new Error("unterminated quoted alternates entry");
  let out = "";
  for (let i = 1; i < line.length - 1; i += 1) {
    const ch = line[i] as string;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= line.length - 1) throw new Error("dangling escape in alternates entry");
    const next = line[i] as string;
    if (next === "\\" || next === "\"") out += next;
    else if (next === "t") out += "\t";
    else throw new Error("unsupported escape in alternates entry");
  }
  if (out === "" || out.includes("\0")) throw new Error("invalid quoted alternates entry");
  return out;
}

/**
 * Safely inspect `objects/info/alternates` (and chained alternates up to Git's depth limit) using
 * `O_NOFOLLOW` regular-file reads and canonical directory validation.
 */
function resolveAlternates(
  objectsDir: string,
  checkTarget: (target: string, altFile: string) => void,
  seen = new Set<string>([objectsDir]),
  depth = 0,
): string[] {
  const infoDir = join(objectsDir, "info");
  const infoStat = lstatSync(infoDir, { throwIfNoEntry: false });
  if (infoStat !== undefined && !infoStat.isDirectory()) throw new Error("objects/info is not a directory");
  if (infoStat === undefined) return [];

  const altFile = join(infoDir, "alternates");
  const altStat = lstatSync(altFile, { throwIfNoEntry: false });
  if (altStat === undefined) return [];
  if (!altStat.isFile()) throw new Error("objects/info/alternates is not a regular file");
  if (depth >= MAX_ALTERNATE_DEPTH) throw new Error("alternates chain exceeds maximum depth");

  const content = readGitPointer(altFile, { allowEmpty: true });
  const results: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const entry = parseAlternateEntry(rawLine);
    if (entry === undefined) continue;
    const target = resolve(objectsDir, entry);
    if (!isCanonicalDirectory(target)) throw new Error(`alternate objects directory is not a canonical directory: ${target}`);
    checkTarget(target, altFile);
    if (seen.has(target)) continue;
    seen.add(target);
    results.push(target);
    results.push(...resolveAlternates(target, checkTarget, seen, depth + 1));
  }
  return results;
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
    const subRel = match[1] as string;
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
 * bidirectional `gitdir`/`commondir` pointers, `objects`/`refs`/`logs`, submodules, and alternates)
 * and return plain serializable sandbox path grants.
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

    verifySubmodules(path, common, admin);
    const alternates = resolveAlternates(join(common, "objects"), () => {});

    return {
      read: [common, ...alternates],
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

/**
 * Inspect external Git metadata for a directory (registered managed worktree or external linked
 * checkout). Only a verified host registration supplies additional grants; an external linked
 * checkout validates that its `gitdir`, `commondir`, and any `alternates` are already covered by
 * `authorized` and not closed.
 */
export function inspectLinkedCheckout(dir: string, options: InspectLinkedCheckoutOptions = {}): WorktreeSandboxGrants {
  const registered = options.registered;
  const authorized = options.authorized ?? [];
  const isClosed = options.isClosed ?? (() => false);

  const refuse = (why: string): never => {
    throw new GitMetadataRefusal("not-granted", `Git metadata for ${dir}: ${why}`);
  };
  const requireOpen = (target: string, label: string) => {
    if (isClosed(target)) {
      throw new GitMetadataRefusal(
        "closed",
        `Git metadata for ${dir}: ${label} ${target} is closed. Choose a checkout whose Git metadata the box may read`,
      );
    }
  };
  const checkDirectory = (target: string, label: string): boolean => {
    requireOpen(target, label);
    const grant = authorized.find((need) => covers(need.path, target));
    if (grant === undefined) {
      return refuse(
        `${label} ${target} needs explicit read access. After verifying it, add ${JSON.stringify({ read: target })} to box.allow or box.only and authorize box.read@${placeTarget(target)} if required`,
      );
    }
    return directoryChainIsReal(grant.path, target);
  };

  for (let at = dir; ; at = dirname(at)) {
    const dot = join(at, ".git");
    let entry;
    try {
      entry = lstatSync(dot, { throwIfNoEntry: false });
    } catch {
      return refuse(`cannot inspect ${dot}`);
    }
    const expected = registered?.path === at ? registered : undefined;
    if (expected || entry) {
      if (entry?.isDirectory() && !expected) return { read: [], write: [] };
      const invalid = () =>
        refuse(
          `cannot verify ${expected ? "registered checkout" : "checkout pointer"} at ${dot}. From the checkout, run git rev-parse --path-format=absolute --git-dir --git-common-dir`,
        );
      if (!entry?.isFile() || entry.size > MAX_POINTER_BYTES) return invalid();
      if (expected) {
        try {
          const grants = resolveWorktreeGrants(expected);
          for (const p of [...grants.read, ...grants.write]) requireOpen(p, "Git directory");
          return grants;
        } catch (error) {
          if (error instanceof GitMetadataRefusal && error.code === "closed") throw error;
          return invalid();
        }
      }
      try {
        requireOpen(dot, "checkout pointer");
        const name = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readGitPointer(dot))?.[1];
        if (!name || name.includes("\0")) return invalid();
        const pointed = resolve(at, name);
        if (!checkDirectory(pointed, "checkout Git directory")) return invalid();
        const commonFile = join(pointed, "commondir");
        requireOpen(commonFile, "Git common directory pointer");
        let common = pointed;
        if (lstatSync(commonFile, { throwIfNoEntry: false }) !== undefined) {
          const commonName = /^([^\r\n\0]+)\r?\n?$/.exec(readGitPointer(commonFile))?.[1];
          if (!commonName) return invalid();
          common = resolve(pointed, commonName);
          if (!checkDirectory(common, "common Git directory")) return invalid();
        }
        resolveAlternates(join(common, "objects"), (altTarget, altFile) => {
          requireOpen(altFile, "Git alternates pointer");
          if (!checkDirectory(altTarget, "Git alternate objects directory")) {
            throw new Error("alternate directory symlink check failed");
          }
        });
        return { read: [], write: [] };
      } catch (error) {
        if (error instanceof GitMetadataRefusal) throw error;
        return invalid();
      }
    }
    if (dirname(at) === at) return { read: [], write: [] };
  }
}

/** Resolve plain sandbox read/write grants for a live host-registered managed worktree containing `cwd`. */
export function worktreeGrantsFor(api: Pick<PluginApi, "home" | "journal">, cwd: string): WorktreeSandboxGrants | undefined {
  const worktree = registeredWorktree(api, cwd);
  return worktree === undefined ? undefined : resolveWorktreeGrants(worktree);
}
