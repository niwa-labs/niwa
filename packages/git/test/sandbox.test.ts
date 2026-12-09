import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  GitMetadataRefusal,
  gitWorktreeCreate,
  gitWorktreeGet,
  inspectLinkedCheckout,
  resolveWorktreeGrants,
  tryResolveWorktreeGrants,
  worktreeGrantsFor,
} from "../src/index.ts";
import { gitIn, makeRepo } from "./git-repo.ts";
import { closeAll, opened, served } from "./served.ts";

const held = opened();
const dirs: string[] = [];

afterEach(async () => {
  await closeAll(held);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempRoot(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "niwa-git-sandbox-")));
  dirs.push(dir);
  return dir;
}

test("resolveWorktreeGrants returns plain serializable grants for a valid worktree and refuses tampered pointers", () => {
  const root = makeTempRoot();
  const main = join(root, "main");
  const tree = join(root, "trees", "wt1");
  mkdirSync(main);
  gitIn(main, "init", "-q");
  gitIn(main, "commit", "-q", "--allow-empty", "-m", "fixture");
  gitIn(main, "worktree", "add", "-qb", "fixture", tree);

  const common = join(main, ".git");
  const admin = join(common, "worktrees", "wt1");
  const worktree = { id: "wt1", path: tree, repo: main };

  const grants = resolveWorktreeGrants(worktree);
  expect(grants).toEqual({
    read: [common],
    write: [admin, join(common, "objects"), join(common, "refs"), join(common, "logs")],
  });
  expect(JSON.parse(JSON.stringify(grants))).toEqual(grants);

  // Mismatched id or path traversal id is refused.
  expect(() => resolveWorktreeGrants({ ...worktree, id: "unrelated" })).toThrow(GitMetadataRefusal);
  expect(() => resolveWorktreeGrants({ ...worktree, id: "../wt1" })).toThrow(GitMetadataRefusal);
  expect(tryResolveWorktreeGrants({ ...worktree, id: "unrelated" })).toBeUndefined();

  // Symlinked objects/refs/logs directory is refused.
  const decoy = join(root, "decoy");
  mkdirSync(decoy);
  const logsPath = join(common, "logs");
  rmSync(logsPath, { recursive: true, force: true });
  symlinkSync(decoy, logsPath);
  expect(() => resolveWorktreeGrants(worktree)).toThrow(GitMetadataRefusal);
  rmSync(logsPath, { force: true });
  mkdirSync(logsPath);
  expect(resolveWorktreeGrants(worktree).write).toContain(logsPath);

  // Symlinked .git pointer file is refused (O_NOFOLLOW).
  const realPointer = join(root, "real-pointer");
  writeFileSync(realPointer, `gitdir: ${admin}\n`);
  rmSync(join(tree, ".git"));
  symlinkSync(realPointer, join(tree, ".git"));
  expect(() => resolveWorktreeGrants(worktree)).toThrow(GitMetadataRefusal);
});

test("resolveWorktreeGrants verifies alternates safely and includes canonical alternates read-only", () => {
  const root = makeTempRoot();
  const main = join(root, "main");
  const shared = join(root, "shared-objects");
  const tree = join(root, "trees", "wt1");
  mkdirSync(main);
  mkdirSync(shared);
  gitIn(main, "init", "-q");
  gitIn(main, "commit", "-q", "--allow-empty", "-m", "fixture");
  gitIn(main, "worktree", "add", "-qb", "fixture", tree);

  const common = join(main, ".git");
  const worktree = { id: "wt1", path: tree, repo: main };
  const infoDir = join(common, "objects", "info");
  mkdirSync(infoDir, { recursive: true });
  const altFile = join(infoDir, "alternates");

  // Valid canonical alternate directory is added to read grants (never write).
  writeFileSync(altFile, `# comment\n${shared}\n`);
  const grants = resolveWorktreeGrants(worktree);
  expect(grants.read).toEqual([common, shared]);
  expect(grants.write).not.toContain(shared);

  // Symlinked alternate target is refused.
  const alias = join(root, "shared-alias");
  symlinkSync(shared, alias);
  writeFileSync(altFile, `${alias}\n`);
  expect(() => resolveWorktreeGrants(worktree)).toThrow(GitMetadataRefusal);

  // Symlinked alternates file itself is refused (O_NOFOLLOW).
  const altTarget = join(root, "alt-file");
  writeFileSync(altTarget, `${shared}\n`);
  rmSync(altFile);
  symlinkSync(altTarget, altFile);
  expect(() => resolveWorktreeGrants(worktree)).toThrow(GitMetadataRefusal);
});

test("resolveWorktreeGrants verifies submodules and refuses escaping or symlinked submodule pointers", () => {
  const root = makeTempRoot();
  const main = join(root, "main");
  const tree = join(root, "trees", "wt1");
  mkdirSync(main);
  gitIn(main, "init", "-q");
  gitIn(main, "commit", "-q", "--allow-empty", "-m", "fixture");
  gitIn(main, "worktree", "add", "-qb", "fixture", tree);

  const common = join(main, ".git");
  const worktree = { id: "wt1", path: tree, repo: main };

  // Valid submodule pointing inside <common>/modules passes.
  const subModuleGitDir = join(common, "modules", "sub");
  mkdirSync(subModuleGitDir, { recursive: true });
  const subDir = join(tree, "deps", "sub");
  mkdirSync(subDir, { recursive: true });
  writeFileSync(join(tree, ".gitmodules"), '[submodule "sub"]\n\tpath = deps/sub\n\turl = https://example.invalid/sub.git\n');
  writeFileSync(join(subDir, ".git"), `gitdir: ${subModuleGitDir}\n`);
  expect(resolveWorktreeGrants(worktree).read).toEqual([common]);

  // Submodule pointing outside <common>/modules or <admin>/modules is refused.
  const escapeDir = join(root, "escape-git");
  mkdirSync(escapeDir);
  writeFileSync(join(subDir, ".git"), `gitdir: ${escapeDir}\n`);
  expect(() => resolveWorktreeGrants(worktree)).toThrow(GitMetadataRefusal);

  // Path traversal in .gitmodules is refused.
  writeFileSync(join(subDir, ".git"), `gitdir: ${subModuleGitDir}\n`);
  writeFileSync(join(tree, ".gitmodules"), '[submodule "bad"]\n\tpath = ../outside\n');
  expect(() => resolveWorktreeGrants(worktree)).toThrow(GitMetadataRefusal);

  // Symlinked .gitmodules is refused.
  const realMod = join(root, "real-gitmodules");
  writeFileSync(realMod, '[submodule "sub"]\n\tpath = deps/sub\n');
  rmSync(join(tree, ".gitmodules"));
  symlinkSync(realMod, join(tree, ".gitmodules"));
  expect(() => resolveWorktreeGrants(worktree)).toThrow(GitMetadataRefusal);
});

test("inspectLinkedCheckout validates unregistered linked checkouts, closed paths, and symlink redirection", () => {
  const root = makeTempRoot();
  const main = join(root, "main");
  const tree = join(root, "trees", "wt1");
  mkdirSync(main);
  gitIn(main, "init", "-q");
  gitIn(main, "commit", "-q", "--allow-empty", "-m", "fixture");
  gitIn(main, "worktree", "add", "-qb", "fixture", tree);

  const common = join(main, ".git");
  const admin = join(common, "worktrees", "wt1");
  const worktree = { id: "wt1", path: tree, repo: main };

  // Ordinary repo subdirectory yields no external grants.
  mkdirSync(join(main, "pkg"));
  expect(inspectLinkedCheckout(join(main, "pkg"))).toEqual({ read: [], write: [] });

  // Unregistered linked checkout requires explicit read grants for both admin and common.
  expect(() => inspectLinkedCheckout(tree)).toThrow(JSON.stringify({ read: admin }));
  expect(() =>
    inspectLinkedCheckout(tree, { authorized: [{ path: admin, mode: "read" }] }),
  ).toThrow(`common Git directory ${common} needs explicit read access`);
  expect(
    inspectLinkedCheckout(tree, { authorized: [{ path: common, mode: "read" }] }),
  ).toEqual({ read: [], write: [] });

  // Closed pointer or metadata directories are refused with code "closed".
  for (const closedPath of [join(tree, ".git"), admin, join(admin, "commondir")]) {
    let caught: unknown;
    try {
      inspectLinkedCheckout(tree, {
        authorized: [{ path: common, mode: "read" }],
        isClosed: (p) => p === closedPath,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GitMetadataRefusal);
    expect((caught as GitMetadataRefusal).code).toBe("closed");
    expect((caught as GitMetadataRefusal).message).toContain(closedPath);
  }

  // Registered worktree returns its full plain grants.
  expect(inspectLinkedCheckout(tree, { registered: worktree })).toEqual({
    read: [common],
    write: [admin, join(common, "objects"), join(common, "refs"), join(common, "logs")],
  });

  // Separate commondir and symlink redirection attacks are caught without leaking target.
  const outside = join(root, "outside-git");
  mkdirSync(outside);
  writeFileSync(join(admin, "commondir"), `${outside}\n`);
  expect(() =>
    inspectLinkedCheckout(tree, { authorized: [{ path: admin, mode: "read" }] }),
  ).toThrow(JSON.stringify({ read: outside }));
  expect(
    inspectLinkedCheckout(tree, {
      authorized: [{ path: admin, mode: "read" }, { path: outside, mode: "read" }],
    }),
  ).toEqual({ read: [], write: [] });

  writeFileSync(join(outside, "commondir"), "/ungranted\n");
  const alias = join(common, "worktrees", "alias");
  symlinkSync(outside, alias);
  writeFileSync(join(tree, ".git"), `gitdir: ${alias}\n`);
  let redirected: unknown;
  try {
    inspectLinkedCheckout(tree, { authorized: [{ path: common, mode: "read" }] });
  } catch (error) {
    redirected = error;
  }
  expect(redirected).toBeInstanceOf(GitMetadataRefusal);
  expect((redirected as GitMetadataRefusal).message).toContain("cannot verify checkout pointer");
  expect((redirected as GitMetadataRefusal).message).not.toContain("/ungranted");
});

test("git.worktree.create, git.worktree.get, and worktreeGrantsFor expose plain serializable sandbox grants", async () => {
  const repo = await makeRepo();
  dirs.push(repo);
  const { host } = await served(held);

  const made = await host.call(gitWorktreeCreate, { repo, description: "with sandbox grants" });
  const expected = {
    read: [join(repo, ".git")],
    write: [
      join(repo, ".git", "worktrees", made.id),
      join(repo, ".git", "objects"),
      join(repo, ".git", "refs"),
      join(repo, ".git", "logs"),
    ],
  };
  expect(made.sandbox).toEqual(expected);

  const got = await host.call(gitWorktreeGet, { id: made.id });
  expect(got.sandbox).toEqual(expected);

  // Removing the directory on disk makes git.worktree.get omit sandbox grants cleanly.
  rmSync(made.path, { recursive: true, force: true });
  const missing = await host.call(gitWorktreeGet, { id: made.id });
  expect(missing.sandbox).toBeUndefined();

  // worktreeGrantsFor returns undefined for an unregistered directory.
  expect(
    worktreeGrantsFor({ home: () => repo, journal: () => undefined }, repo),
  ).toBeUndefined();
});
