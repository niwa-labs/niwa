// Explicit root checkout registry (`git.root.*`) and declarative startup `git.roots` config.
// Covers Section 1-4 invariants and acceptance criteria on real temporary Git repositories.

import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { HostError, connect, connectAsOwner, createNiwa, tempDir, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";
import { plugin } from "@niwa-labs/plugin";
import { grant, principalOf, record } from "@niwa-labs/core";
import { z } from "zod";

import {
  GitRootRegistered,
  GitRootUnregistered,
  GitRootUpdated,
  RootRefusal,
  WorktreeReserved,
  git,
  gitRootGet,
  gitRootList,
  gitRootMatch,
  gitRootRegister,
  gitRootResolve,
  gitRootUnregister,
  gitWorktreeCreate,
  gitWorktreeGet,
  gitWorktreeList,
  gitWorktreeRemove,
  worktreesOf,
} from "../src/index.ts";
import type { GitOptions, RootRefusalCode } from "../src/index.ts";
import { gitIn, makeRepo } from "./git-repo.ts";
import { closeAll, opened } from "./served.ts";

const held = opened();
afterEach(() => closeAll(held));

/** Start a served host with `@niwa-labs/git` and custom options on a fresh or existing home. */
async function startGitHost(
  opts: GitOptions = { cleanup: false },
  existingHome?: string,
): Promise<{ host: Host; home: string }> {
  let homePath = existingHome;
  if (homePath === undefined) {
    const tmp = await tempHome();
    held.homes.push(tmp);
    homePath = tmp.path;
  }
  const host = createNiwa({ home: homePath });
  host.use(git({ cleanup: false, ...opts }));
  await host.serve();
  held.hosts.push(host);
  return { host, home: realpathSync(homePath) };
}

/** Create a non-bare main repo with an origin remote and optional remote HEAD metadata. */
async function makeRemoteRepo(
  remoteUrl = "https://forge.example/team/api.git",
  opts: { readonly branch?: string; readonly setOriginHead?: boolean } = {},
): Promise<string> {
  const repo = await makeRepo();
  const branch = opts.branch ?? "main";
  if (branch !== "main") {
    gitIn(repo, "checkout", "-q", "-b", branch);
  }
  gitIn(repo, "remote", "add", "origin", remoteUrl);
  if (opts.setOriginHead !== false) {
    const sha = gitIn(repo, "rev-parse", `refs/heads/${branch}`);
    gitIn(repo, "update-ref", `refs/remotes/origin/${branch}`, sha);
    gitIn(repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`);
  }
  return repo;
}

/** Expect a `RootRefusal` with the exact contract error code and return the caught refusal. */
async function expectRootRefusal(call: Promise<unknown>, code: RootRefusalCode): Promise<RootRefusal> {
  try {
    await call;
  } catch (error) {
    expect(error).toBeInstanceOf(RootRefusal);
    const refusal = error as RootRefusal;
    expect(refusal.code).toBe(code);
    return refusal;
  }
  throw new Error(`expected RootRefusal("${code}") but call succeeded`);
}

/** Read all committed records of one record type from the host journal. */
async function recordsOf(host: Host, type: { readonly name: string }) {
  return (await host.records.read()).filter((row) => row.type === type.name);
}

/** Issue a limited token for a test principal on a served host. */
async function issueLimitedClient(home: string, host: Host, rules: readonly string[]) {
  const principal = principalOf("session", `test-${Math.random().toString(16).slice(2, 10)}`);
  let issuedToken: string | undefined;
  host.use(
    plugin("token-issuer", (api) => {
      api.service(() => {
        issuedToken = api.issueToken("session", principal.id, {
          grant: grant(rules),
          parent: { kind: "host" },
        });
        return () => {};
      });
    }),
  );
  if (issuedToken === undefined) throw new Error("failed to issue test token");
  return await connect({ home, id: "limited-test", token: issuedToken });
}

test("registers two independent clones of the same remote with distinct IDs/names and strips credentials", async () => {
  const token = "glpat-SUPERSECRETTOKEN12345";
  const repo1 = await makeRemoteRepo(`https://oauth2:${token}@forge.example/team/api.git`);
  const repo2 = await makeRemoteRepo("git@forge.example:team/api.git");
  const { host, home } = await startGitHost();

  const first = await host.call(gitRootRegister, { local: repo1 });
  expect(first.root.id).toMatch(/^root-[0-9a-f]{32}$/);
  expect(first.root.rev).toBe(1);
  expect(first.root.name).toBe("api");
  expect(first.root.remote).toEqual({ host: "forge.example", path: "team/api" });
  expect(first.root.base).toBe("main");
  expect(first.root.source).toBe("action");
  expect(first.local).toBe(repo1);
  expect(first.worktreesRoot).toBe(worktreesOf(home));

  // Second clone of the same remote collides on default case-insensitive name.
  await expectRootRefusal(host.call(gitRootRegister, { local: repo2 }), "CONFLICT");
  await expectRootRefusal(host.call(gitRootRegister, { local: repo2, name: "API" }), "CONFLICT");

  // With a distinct name, the second independent clone registers with its own stable ID.
  const second = await host.call(gitRootRegister, { local: repo2, name: "api-mirror" });
  expect(second.root.id).toMatch(/^root-[0-9a-f]{32}$/);
  expect(second.root.id).not.toBe(first.root.id);
  expect(second.root.name).toBe("api-mirror");
  expect(second.root.remote).toEqual({ host: "forge.example", path: "team/api" });

  // Roots never appear in git.worktree.list and never store credentials in records.
  expect((await host.call(gitWorktreeList, {})).items).toEqual([]);
  const registeredRecords = await recordsOf(host, GitRootRegistered);
  expect(registeredRecords.map((r) => r.data)).toEqual([
    { id: first.root.id, rev: 1, source: "action" },
    { id: second.root.id, rev: 1, source: "action" },
  ]);
  expect(JSON.stringify(registeredRecords)).not.toContain(token);
});

test("canonicalizes symlinks, treats exact repeats as idempotent, and rejects differing updates with CONFLICT", async () => {
  const repo = await makeRemoteRepo();
  const linkDir = realpathSync(await tempDir("git-root-link"));
  const symlinkPath = join(linkDir, "repo-link");
  symlinkSync(repo, symlinkPath);
  const { host } = await startGitHost();

  const first = await host.call(gitRootRegister, { local: repo });
  const beforeCount = (await recordsOf(host, GitRootRegistered)).length;

  // Exact repeat via symlink returns existing record without emitting a duplicate event.
  const repeated = await host.call(gitRootRegister, { local: symlinkPath });
  expect(repeated).toEqual(first);
  expect((await recordsOf(host, GitRootRegistered)).length).toBe(beforeCount);

  // Differing alias or case change on the same canonical checkout fails with CONFLICT.
  await expectRootRefusal(host.call(gitRootRegister, { local: symlinkPath, name: "other-alias" }), "CONFLICT");
  await expectRootRefusal(host.call(gitRootRegister, { local: repo, name: "Api" }), "CONFLICT");

  // Second branch with differing base also fails with CONFLICT (must unregister and re-register).
  gitIn(repo, "branch", "develop");
  await expectRootRefusal(host.call(gitRootRegister, { local: repo, base: "develop" }), "CONFLICT");
});

test("rejects invalid paths, bare repos, subdirectories, linked worktrees, bad remotes, and invalid/ambiguous bases", async () => {
  const { host, home } = await startGitHost();
  const scratch = realpathSync(await tempDir("git-root-invalid"));
  const plainFile = join(scratch, "file.txt");
  writeFileSync(plainFile, "hi\n");
  const nonGitDir = join(scratch, "not-a-repo");
  mkdirSync(nonGitDir);
  const bareDir = join(scratch, "bare.git");
  mkdirSync(bareDir);
  gitIn(bareDir, "init", "--bare", "-q");

  const repo = await makeRemoteRepo("https://user:secret-tok@forge.example/org/app.git");
  const linkedExternal = join(scratch, "linked-wt");
  gitIn(repo, "worktree", "add", "-q", "-b", "linked-branch", linkedExternal, "main");
  const managedChild = await host.call(gitWorktreeCreate, { repo, description: "child checkout" });

  // Invalid checkout targets -> INVALID_ROOT.
  await expectRootRefusal(host.call(gitRootRegister, { local: join(scratch, "missing") }), "INVALID_ROOT");
  await expectRootRefusal(host.call(gitRootRegister, { local: plainFile }), "INVALID_ROOT");
  await expectRootRefusal(host.call(gitRootRegister, { local: nonGitDir }), "INVALID_ROOT");
  await expectRootRefusal(host.call(gitRootRegister, { local: `${repo}/../${repo.split("/").at(-1)!}` }), "INVALID_ROOT");
  await expectRootRefusal(host.call(gitRootRegister, { local: join(repo, "src") }), "INVALID_ROOT");
  await expectRootRefusal(host.call(gitRootRegister, { local: bareDir }), "INVALID_ROOT");
  await expectRootRefusal(host.call(gitRootRegister, { local: linkedExternal }), "INVALID_ROOT");
  await expectRootRefusal(host.call(gitRootRegister, { local: managedChild.path }), "INVALID_ROOT");
  await expectRootRefusal(host.call(gitRootRegister, { local: worktreesOf(home) }), "INVALID_ROOT");

  // Remote verification: unverified configured remote, mismatched remote, ambiguous multiple remotes, never leaking tokens.
  const badRemoteRepo = await makeRepo();
  gitIn(badRemoteRepo, "remote", "add", "origin", "/tmp/local-only-remote.git");
  await expectRootRefusal(host.call(gitRootRegister, { local: badRemoteRepo, base: "main" }), "INVALID_ROOT");
  const noRemoteRepo = await makeRepo();
  await expectRootRefusal(
    host.call(gitRootRegister, { local: noRemoteRepo, remote: { host: "forge.example", path: "org/app" }, base: "main" }),
    "REMOTE_MISMATCH",
  );
  const mismatchErr = await expectRootRefusal(
    host.call(gitRootRegister, { local: repo, remote: { host: "forge.example", path: "org/wrong" }, base: "main" }),
    "REMOTE_MISMATCH",
  );
  expect(mismatchErr.message).not.toContain("secret-tok");

  gitIn(repo, "remote", "add", "upstream", "https://forge.example/upstream/app.git");
  await expectRootRefusal(host.call(gitRootRegister, { local: repo, base: "main" }), "REMOTE_MISMATCH");
  const pickedUpstream = await host.call(gitRootRegister, {
    local: repo,
    remote: { host: "forge.example", path: "upstream/app" },
    base: "main",
  });
  expect(pickedUpstream.root.remote).toEqual({ host: "forge.example", path: "upstream/app" });

  // Base verification: never guesses main or random checked-out feature branch when metadata is absent or ambiguous.
  const noMetaRepo = await makeRemoteRepo("https://forge.example/org/nometa.git", { setOriginHead: false });
  await expectRootRefusal(host.call(gitRootRegister, { local: noMetaRepo }), "BASE_INVALID");

  gitIn(noMetaRepo, "checkout", "-q", "-b", "feat/random");
  const sha = gitIn(noMetaRepo, "rev-parse", "main");
  gitIn(noMetaRepo, "update-ref", "refs/remotes/origin/main", sha);
  gitIn(noMetaRepo, "update-ref", "refs/remotes/origin/develop", sha);
  await expectRootRefusal(host.call(gitRootRegister, { local: noMetaRepo }), "BASE_INVALID");

  // Invalid explicit base names or commit SHAs -> BASE_INVALID.
  await expectRootRefusal(host.call(gitRootRegister, { local: noMetaRepo, base: "nonexistent" }), "BASE_INVALID");
  await expectRootRefusal(host.call(gitRootRegister, { local: noMetaRepo, base: sha }), "BASE_INVALID");
  await expectRootRefusal(host.call(gitRootRegister, { local: noMetaRepo, base: "bad..name" }), "BASE_INVALID");
  await expectRootRefusal(host.call(gitRootRegister, { local: noMetaRepo, base: "-flag" }), "BASE_INVALID");
  await expectRootRefusal(host.call(gitRootRegister, { local: noMetaRepo, base: "refs/heads/main" }), "BASE_INVALID");

  // Setting refs/remotes/origin/HEAD resolves unambiguously even while HEAD is on feat/random.
  gitIn(noMetaRepo, "branch", "develop");
  gitIn(noMetaRepo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
  const autoBase = await host.call(gitRootRegister, { local: noMetaRepo });
  expect(autoBase.root.base).toBe("develop");
});

test("links child worktrees via root_id and git.worktree.reserved.rootId, and keeps files and child lifecycle intact on unregister", async () => {
  const repo = await makeRemoteRepo("https://forge.example/team/service.git");
  const { host, home } = await startGitHost();

  // Worktree created before root registration leaves rootId absent / NULL.
  const beforeTree = await host.call(gitWorktreeCreate, { repo, description: "before registration" });
  const beforeReserved = (await recordsOf(host, WorktreeReserved)).find(
    (r) => (r.data as { id: string }).id === beforeTree.id,
  );
  expect((beforeReserved?.data as { rootId?: string }).rootId).toBeUndefined();

  // Register root, then create a child worktree against it.
  const registered = await host.call(gitRootRegister, { local: repo });
  const linkedTree = await host.call(gitWorktreeCreate, { repo, description: "linked child checkout" });
  const linkedReserved = (await recordsOf(host, WorktreeReserved)).find(
    (r) => (r.data as { id: string }).id === linkedTree.id,
  );
  expect((linkedReserved?.data as { rootId?: string }).rootId).toBe(registered.root.id);

  // Verify SQLite git_worktrees.root_id FK values directly.
  const ro = new Database(join(home, "journal.db"), { readonly: true });
  try {
    const rows = ro
      .query<{ id: string; root_id: string | null }, []>("SELECT id, root_id FROM git_worktrees")
      .all();
    expect(rows.find((r) => r.id === beforeTree.id)?.root_id).toBeNull();
    expect(rows.find((r) => r.id === linkedTree.id)?.root_id).toBe(registered.root.id);
  } finally {
    ro.close();
  }

  // Only child worktrees appear in git.worktree.list.
  const listedWorktrees = await host.call(gitWorktreeList, {});
  expect(listedWorktrees.items.map((w) => w.id).sort()).toEqual([beforeTree.id, linkedTree.id].sort());

  // Unregister root: never deletes repo files or child worktree; child lifecycle keeps working.
  const removed = await host.call(gitRootUnregister, { id: registered.root.id, rev: registered.root.rev });
  expect(removed).toEqual({ id: registered.root.id, rev: 2, removed: true });
  expect(existsSync(join(repo, "README.md"))).toBe(true);
  expect(existsSync(join(linkedTree.path, "README.md"))).toBe(true);

  const childEntity = await host.call(gitWorktreeGet, { id: linkedTree.id });
  expect(childEntity.id).toBe(linkedTree.id);
  const childRemoved = await host.call(gitWorktreeRemove, { id: linkedTree.id });
  expect(childRemoved).toEqual({ id: linkedTree.id, removed: true });
  expect(existsSync(join(repo, "README.md"))).toBe(true);
});

test("supports paginated git.root.list, git.root.get, and pure string git.root.match", async () => {
  const repoA = await makeRemoteRepo("https://forge.example/team/alpha.git");
  const repoB = await makeRemoteRepo("https://forge.example/team/beta.git");
  const repoC = await makeRemoteRepo("https://forge.example/team/gamma.git");
  const { host, home } = await startGitHost();

  const a = await host.call(gitRootRegister, { local: repoA });
  const b = await host.call(gitRootRegister, { local: repoB });
  const c = await host.call(gitRootRegister, { local: repoC });
  const child = await host.call(gitWorktreeCreate, { repo: repoA, description: "alpha feature" });

  // Paginate list in ascending ID order; RootRecord omits local paths.
  const page1 = await host.call(gitRootList, { limit: 2 });
  expect(page1.items).toHaveLength(2);
  expect(page1.nextCursor).toBe(page1.items[1]!.id);
  expect("local" in page1.items[0]!).toBe(false);
  expect("worktreesRoot" in page1.items[0]!).toBe(false);

  const page2 = await host.call(gitRootList, { limit: 2, cursor: page1.nextCursor! });
  expect(page2.items).toHaveLength(1);
  expect(page2.nextCursor).toBeNull();

  const allIds = [...page1.items, ...page2.items].map((r) => r.id);
  expect(allIds).toEqual([a.root.id, b.root.id, c.root.id].sort());

  // git.root.get returns saved binding with local and worktreesRoot.
  const gotA = await host.call(gitRootGet, { id: a.root.id });
  expect(gotA).toEqual({ root: a.root, local: repoA, worktreesRoot: worktreesOf(home) });

  // git.root.match matches exact roots, subdirectories, separator normalization, and child worktrees.
  expect(await host.call(gitRootMatch, { cwd: repoA })).toEqual({ root: a.root, worktree: null });
  expect(await host.call(gitRootMatch, { cwd: `${repoA}/src/nested` })).toEqual({ root: a.root, worktree: null });
  expect(await host.call(gitRootMatch, { cwd: `${repoA}\\src\\nested\\` })).toEqual({ root: a.root, worktree: null });
  expect(await host.call(gitRootMatch, { cwd: `${repoA}-sibling` })).toEqual({ root: null, worktree: null });
  expect(await host.call(gitRootMatch, { cwd: child.path })).toEqual({ root: a.root, worktree: child.id });
  expect(await host.call(gitRootMatch, { cwd: `${child.path}/src` })).toEqual({ root: a.root, worktree: child.id });
  expect(await host.call(gitRootMatch, { cwd: join(worktreesOf(home), "wt-untracked") })).toEqual({
    root: null,
    worktree: null,
  });
  expect(await host.call(gitRootMatch, { cwd: "/unknown/outside/path" })).toEqual({ root: null, worktree: null });
  await expectRootRefusal(host.call(gitRootMatch, { cwd: `${repoA}/src/../README.md` }), "INVALID_ROOT");

  // Unregistering removes from list/get and clears root in match (child worktree still matches its wt id).
  await host.call(gitRootUnregister, { id: a.root.id, rev: 1 });
  await expectRootRefusal(host.call(gitRootGet, { id: a.root.id }), "NOT_FOUND");
  expect((await host.call(gitRootList, {})).items.map((r) => r.id)).not.toContain(a.root.id);
  expect(await host.call(gitRootMatch, { cwd: repoA })).toEqual({ root: null, worktree: null });
  expect(await host.call(gitRootMatch, { cwd: child.path })).toEqual({ root: null, worktree: child.id });
});

test("git.root.resolve allows base SHA advancement, detects stale rev and live drift without mutating DB", async () => {
  const repo = await makeRemoteRepo("https://forge.example/team/resolve-app.git");
  const { host, home } = await startGitHost();

  const reg = await host.call(gitRootRegister, { local: repo });

  // Advancing base branch commit SHA and checking out a feature branch still resolves cleanly.
  writeFileSync(join(repo, "README.md"), "updated\n");
  gitIn(repo, "add", "README.md");
  gitIn(repo, "commit", "-q", "-m", "advance base");
  gitIn(repo, "checkout", "-q", "-b", "feat/work");

  const resolved = await host.call(gitRootResolve, { id: reg.root.id, rev: reg.root.rev });
  expect(resolved).toEqual({ root: reg.root, local: repo, worktreesRoot: worktreesOf(home) });

  // Stale rev -> REVISION.
  await expectRootRefusal(host.call(gitRootResolve, { id: reg.root.id, rev: 99 }), "REVISION");

  // Changed remote URL -> ROOT_CHANGED without mutating stored DB record.
  gitIn(repo, "remote", "set-url", "origin", "https://forge.example/other/changed.git");
  await expectRootRefusal(host.call(gitRootResolve, { id: reg.root.id, rev: reg.root.rev }), "ROOT_CHANGED");
  expect((await host.call(gitRootGet, { id: reg.root.id })).root.remote).toEqual({
    host: "forge.example",
    path: "team/resolve-app",
  });

  // Restore remote URL, then delete base branch -> ROOT_CHANGED without mutating DB.
  gitIn(repo, "remote", "set-url", "origin", "https://forge.example/team/resolve-app.git");
  gitIn(repo, "branch", "-D", "main");
  await expectRootRefusal(host.call(gitRootResolve, { id: reg.root.id, rev: reg.root.rev }), "ROOT_CHANGED");
  expect((await host.call(gitRootGet, { id: reg.root.id })).root.base).toBe("main");

  // Recreate base branch, then remove directory -> ROOT_CHANGED.
  gitIn(repo, "branch", "main");
  rmSync(repo, { recursive: true, force: true });
  await expectRootRefusal(host.call(gitRootResolve, { id: reg.root.id, rev: reg.root.rev }), "ROOT_CHANGED");

  // Unregistered root -> NOT_FOUND.
  await host.call(gitRootUnregister, { id: reg.root.id, rev: reg.root.rev });
  await expectRootRefusal(host.call(gitRootResolve, { id: reg.root.id, rev: reg.root.rev }), "NOT_FOUND");
});

test("git.root.unregister enforces CAS, idempotent tombstone replay, new ID on re-register, and CONFIG_OWNED", async () => {
  const repoAction = await makeRemoteRepo("https://forge.example/team/act.git");
  const repoConfig = await makeRemoteRepo("https://forge.example/team/cfg.git");
  const { host } = await startGitHost({
    cleanup: false,
    roots: [{ local: repoConfig, name: "cfg", base: "main" }],
  });

  const actionReg = await host.call(gitRootRegister, { local: repoAction });
  const cfgRoot = (await host.call(gitRootList, {})).items.find((r) => r.name === "cfg")!;

  // Config-owned root refuses unregister via action with CONFIG_OWNED.
  await expectRootRefusal(host.call(gitRootUnregister, { id: cfgRoot.id, rev: cfgRoot.rev }), "CONFIG_OWNED");

  // Wrong rev fails with REVISION.
  await expectRootRefusal(host.call(gitRootUnregister, { id: actionReg.root.id, rev: 2 }), "REVISION");

  // Matching rev tombstones row and emits one event.
  const firstRemove = await host.call(gitRootUnregister, { id: actionReg.root.id, rev: 1 });
  expect(firstRemove).toEqual({ id: actionReg.root.id, rev: 2, removed: true });
  expect((await recordsOf(host, GitRootUnregistered)).map((r) => r.data)).toEqual([
    { id: actionReg.root.id, rev: 2, source: "action" },
  ]);

  // Idempotent replay with original pre-tombstone rev returns the exact same answer and emits nothing.
  const replayRemove = await host.call(gitRootUnregister, { id: actionReg.root.id, rev: 1 });
  expect(replayRemove).toEqual({ id: actionReg.root.id, rev: 2, removed: true });
  expect(await recordsOf(host, GitRootUnregistered)).toHaveLength(1);

  // Wrong rev on tombstone -> NOT_FOUND.
  await expectRootRefusal(host.call(gitRootUnregister, { id: actionReg.root.id, rev: 2 }), "NOT_FOUND");

  // Re-registering the same repo issues a fresh ID at rev 1.
  const reRegistered = await host.call(gitRootRegister, { local: repoAction });
  expect(reRegistered.root.id).not.toBe(actionReg.root.id);
  expect(reRegistered.root.rev).toBe(1);
});

test("reconciles startup git.roots atomically: preserves ID on name/base update, rejects invalid configs with zero partial writes, never hijacks action rows, and clears config roots on []", async () => {
  const repo1 = await makeRemoteRepo("https://forge.example/team/one.git");
  gitIn(repo1, "branch", "develop");
  const repo2 = await makeRemoteRepo("https://forge.example/team/two.git");
  const repoAction = await makeRemoteRepo("https://forge.example/team/three.git");

  const homeTmp = await tempHome();
  held.homes.push(homeTmp);
  const homePath = homeTmp.path;

  // Boot 1: register two config roots and one action root.
  const boot1 = await startGitHost(
    {
      roots: [
        { local: repo1, name: "one", base: "main" },
        { local: repo2, name: "two", base: "main" },
      ],
    },
    homePath,
  );
  const list1 = (await boot1.host.call(gitRootList, {})).items;
  expect(list1).toHaveLength(2);
  const one1 = list1.find((r) => r.name === "one")!;
  const two1 = list1.find((r) => r.name === "two")!;
  expect(one1.source).toBe("config");
  expect(two1.source).toBe("config");

  // Exact repeat of action register on a config root returns the existing config record with 0 new events.
  const beforeRegEvents = (await recordsOf(boot1.host, GitRootRegistered)).length;
  const repeatOnConfig = await boot1.host.call(gitRootRegister, { local: repo1, name: "one", base: "main" });
  expect(repeatOnConfig.root).toEqual(one1);
  expect((await recordsOf(boot1.host, GitRootRegistered)).length).toBe(beforeRegEvents);

  const actionRoot = (await boot1.host.call(gitRootRegister, { local: repoAction, name: "three" })).root;
  await boot1.host.close();

  // Boot 2: roots omitted (undefined) -> leaves all rows untouched with zero new events.
  const boot2 = await startGitHost({ roots: undefined }, homePath);
  expect((await boot2.host.call(gitRootList, {})).items).toHaveLength(3);
  expect(await recordsOf(boot2.host, GitRootUpdated)).toHaveLength(0);
  expect(await recordsOf(boot2.host, GitRootUnregistered)).toHaveLength(0);
  await boot2.host.close();

  // Boot 3: swap config root names and change repo1 base -> preserves IDs, bumps rev, emits git.root.updated.
  const boot3 = await startGitHost(
    {
      roots: [
        { local: repo1, name: "two", base: "develop" },
        { local: repo2, name: "one", base: "main" },
      ],
    },
    homePath,
  );
  const list3 = (await boot3.host.call(gitRootList, {})).items;
  const one3 = list3.find((r) => r.id === one1.id)!;
  const two3 = list3.find((r) => r.id === two1.id)!;
  expect(one3).toMatchObject({ id: one1.id, rev: 2, name: "two", base: "develop", source: "config" });
  expect(two3).toMatchObject({ id: two1.id, rev: 2, name: "one", base: "main", source: "config" });
  expect((await recordsOf(boot3.host, GitRootUpdated)).map((r) => r.data)).toEqual([
    { id: one1.id, rev: 2, source: "config" },
    { id: two1.id, rev: 2, source: "config" },
  ]);
  await boot3.host.close();

  // Boot 4: invalid second entry in config -> rejects entire config with diagnostic and ZERO partial writes.
  const errSpy = spyOn(console, "error").mockImplementation(() => {});
  try {
    const boot4 = await startGitHost(
      {
        roots: [
          { local: repo1, name: "should-not-apply", base: "main" },
          { local: "/nonexistent/invalid/checkout" },
        ],
      },
      homePath,
    );
    const list4 = (await boot4.host.call(gitRootList, {})).items;
    expect(list4.find((r) => r.id === one1.id)).toEqual(one3);
    expect(list4.find((r) => r.id === two1.id)).toEqual(two3);
    expect(list4.find((r) => r.id === actionRoot.id)).toEqual(actionRoot);
    expect(errSpy).toHaveBeenCalled();
    await boot4.host.close();

    // Boot 5: conflict with existing action-registered root -> never hijacks, rejects entire config atomically.
    errSpy.mockClear();
    const boot5 = await startGitHost(
      {
        roots: [
          { local: repo1, name: "should-not-apply-2", base: "main" },
          { local: repoAction, name: "hijack-attempt", base: "main" },
        ],
      },
      homePath,
    );
    const list5 = (await boot5.host.call(gitRootList, {})).items;
    expect(list5.find((r) => r.id === one1.id)).toEqual(one3);
    expect(list5.find((r) => r.id === two1.id)).toEqual(two3);
    expect(list5.find((r) => r.id === actionRoot.id)).toEqual(actionRoot);
    expect(errSpy).toHaveBeenCalled();
    await boot5.host.close();
  } finally {
    errSpy.mockRestore();
  }

  // Boot 6: identity change (remote URL changed on repo1) -> tombstones old ID and creates new ID.
  gitIn(repo1, "remote", "set-url", "origin", "https://forge.example/team/one-moved.git");
  const boot6 = await startGitHost(
    {
      roots: [
        { local: repo1, name: "two", base: "develop" },
        { local: repo2, name: "one", base: "main" },
      ],
    },
    homePath,
  );
  const list6 = (await boot6.host.call(gitRootList, {})).items;
  const moved1 = list6.find((r) => r.name === "two")!;
  expect(moved1.id).not.toBe(one1.id);
  expect(moved1.rev).toBe(1);
  expect(moved1.remote).toEqual({ host: "forge.example", path: "team/one-moved" });
  expect(list6.find((r) => r.id === two1.id)).toEqual(two3);
  await boot6.host.close();

  // Boot 7: empty roots array [] -> removes all config-owned roots, leaving action-owned roots intact.
  const boot7 = await startGitHost({ roots: [] }, homePath);
  const list7 = (await boot7.host.call(gitRootList, {})).items;
  expect(list7).toEqual([actionRoot]);
  await boot7.host.close();
});

test("enforces principal/grant authorization and propagates exact spec error codes over the socket wire", async () => {
  const repo = await makeRemoteRepo("https://forge.example/team/auth-app.git");
  const allowedBase = realpathSync(await tempDir("git-root-allowed"));
  const symlinkEscape = join(allowedBase, "escape-link");
  symlinkSync(repo, symlinkEscape);

  const { host, home } = await startGitHost();
  const owner = await connectAsOwner(home);
  const wildcardClient = await issueLimitedClient(home, host, ["git.*"]);
  const listOnlyClient = await issueLimitedClient(home, host, ["git.root.list"]);
  const explicitClient = await issueLimitedClient(home, host, [
    "git.root.register",
    "git.root.unregister",
    "git.root.get",
    "git.root.resolve",
  ]);
  const scopedClient = await issueLimitedClient(home, host, [`git.root.register@${allowedBase}/*`]);

  try {
    // Wildcard git.* is NOT enough for register/unregister -> FORBIDDEN over wire with 0 Git spawns.
    const spawnSpy = spyOn(Bun, "spawn");
    try {
      await wildcardClient.call(gitRootRegister, { local: repo });
      throw new Error("expected FORBIDDEN");
    } catch (error) {
      expect(error).toBeInstanceOf(HostError);
      expect((error as HostError).code).toBe("FORBIDDEN");
    }
    expect(spawnSpy).not.toHaveBeenCalled();

    // Symlink pointing outside path-scoped grant is refused with FORBIDDEN before Git runs.
    try {
      await scopedClient.call(gitRootRegister, { local: symlinkEscape });
      throw new Error("expected FORBIDDEN");
    } catch (error) {
      expect(error).toBeInstanceOf(HostError);
      expect((error as HostError).code).toBe("FORBIDDEN");
    }
    expect(spawnSpy).not.toHaveBeenCalled();
    spawnSpy.mockRestore();

    // Explicit delegated grant can register and unregister cleanly.
    const registered = await explicitClient.call(gitRootRegister, { local: repo });
    expect(registered.root.name).toBe("auth-app");

    // Wildcard git.* CAN read via list/get/resolve, but CANNOT unregister.
    expect((await wildcardClient.call(gitRootGet, { id: registered.root.id })).local).toBe(repo);
    try {
      await wildcardClient.call(gitRootUnregister, { id: registered.root.id, rev: registered.root.rev });
      throw new Error("expected FORBIDDEN");
    } catch (error) {
      expect(error).toBeInstanceOf(HostError);
      expect((error as HostError).code).toBe("FORBIDDEN");
    }

    // List-only client can list without seeing paths, and is denied on get/resolve.
    const listed = await listOnlyClient.call(gitRootList, {});
    expect(listed.items).toHaveLength(1);
    await expect(listOnlyClient.call(gitRootGet, { id: registered.root.id })).rejects.toThrow();
    await expect(listOnlyClient.call(gitRootResolve, { id: registered.root.id, rev: 1 })).rejects.toThrow();

    // Owner receives exact spec error codes over the socket wire.
    try {
      await owner.call(gitRootResolve, { id: registered.root.id, rev: 99 });
      throw new Error("expected REVISION");
    } catch (error) {
      expect(error).toBeInstanceOf(HostError);
      expect((error as HostError).code).toBe("REVISION");
    }

    const removed = await explicitClient.call(gitRootUnregister, { id: registered.root.id, rev: 1 });
    expect(removed).toEqual({ id: registered.root.id, rev: 2, removed: true });
  } finally {
    await owner.close().catch(() => {});
    await wildcardClient.close().catch(() => {});
    await listOnlyClient.close().catch(() => {});
    await explicitClient.close().catch(() => {});
    await scopedClient.close().catch(() => {});
  }
});

test("performs zero FS/Git calls on empty startup, git.root.list, git.root.get, git.root.match, and new session events", async () => {
  const repo = await makeRemoteRepo("https://forge.example/team/zero-io.git");
  const SessionStarted = record("session.started", z.object({ session: z.string(), cwd: z.string() }));

  // 1. Empty startup (roots omitted) triggers zero Git spawns.
  const startupSpawn = spyOn(Bun, "spawn");
  const startupSpawnSync = spyOn(Bun, "spawnSync");
  const homeTmp = await tempHome();
  held.homes.push(homeTmp);
  const host = createNiwa({ home: homeTmp.path });
  let emitSessionStarted: ((cwd: string) => Promise<unknown>) | undefined;
  host.use(
    git({ cleanup: false }),
    plugin("session-stub", (api) => {
      api.declare(SessionStarted);
      api.service((svc) => {
        emitSessionStarted = (cwd: string) => svc.emit(SessionStarted, { session: "stub s1", cwd });
        return () => {};
      });
    }),
  );
  try {
    await host.serve();
    held.hosts.push(host);
    expect(startupSpawn).not.toHaveBeenCalled();
    expect(startupSpawnSync).not.toHaveBeenCalled();
  } finally {
    startupSpawn.mockRestore();
    startupSpawnSync.mockRestore();
  }

  // Register one root and create one child worktree (FS/Git allowed here).
  const reg = await host.call(gitRootRegister, { local: repo });
  const child = await host.call(gitWorktreeCreate, { repo, description: "child for zero-io match" });

  // 2. list, get, match, and session.started perform ZERO FS and ZERO Git calls.
  const watchedSubtrees = [...new Set([repo, child.path, homeTmp.path])];
  const repoParent = dirname(repo);
  const touchesWatched = (calls: readonly (readonly unknown[])[]) =>
    calls.filter(([arg]) => {
      if (typeof arg !== "string") return false;
      if (arg === repoParent) return true;
      return watchedSubtrees.some((root) => arg === root || arg.startsWith(`${root}/`));
    });
  const spawnSpy = spyOn(Bun, "spawn");
  const spawnSyncSpy = spyOn(Bun, "spawnSync");
  const statSpy = spyOn(fs, "statSync");
  const lstatSpy = spyOn(fs, "lstatSync");
  const realpathSpy = spyOn(fs, "realpathSync");
  const existsSpy = spyOn(fs, "existsSync");
  const readdirSpy = spyOn(fs, "readdirSync");
  try {
    const listed = await host.call(gitRootList, {});
    expect(listed.items).toEqual([reg.root]);

    const got = await host.call(gitRootGet, { id: reg.root.id });
    expect(got.local).toBe(repo);

    expect(await host.call(gitRootMatch, { cwd: `${repo}/src` })).toEqual({ root: reg.root, worktree: null });
    expect(await host.call(gitRootMatch, { cwd: `${child.path}/src` })).toEqual({ root: reg.root, worktree: child.id });
    expect(await host.call(gitRootMatch, { cwd: dirname(repo) })).toEqual({ root: null, worktree: null });

    await emitSessionStarted?.(repo);
    await Bun.sleep(50);

    expect(spawnSpy).not.toHaveBeenCalled();
    expect(spawnSyncSpy).not.toHaveBeenCalled();
    expect(touchesWatched(statSpy.mock.calls)).toEqual([]);
    expect(touchesWatched(lstatSpy.mock.calls)).toEqual([]);
    expect(touchesWatched(realpathSpy.mock.calls)).toEqual([]);
    expect(touchesWatched(existsSpy.mock.calls)).toEqual([]);
    expect(touchesWatched(readdirSpy.mock.calls)).toEqual([]);
  } finally {
    spawnSpy.mockRestore();
    spawnSyncSpy.mockRestore();
    statSpy.mockRestore();
    lstatSpy.mockRestore();
    realpathSpy.mockRestore();
    existsSpy.mockRestore();
    readdirSpy.mockRestore();
  }
});

test("supports remote-less local repositories via action and startup config with remote: null and drift detection", async () => {
  const localOnly = await makeRepo();
  const multiBranchLocal = await makeRepo();
  gitIn(multiBranchLocal, "branch", "develop");

  const homeTmp = await tempHome();
  held.homes.push(homeTmp);
  const homePath = homeTmp.path;

  const boot1 = await startGitHost(
    {
      roots: [{ local: multiBranchLocal, name: "multi-local", base: "main" }],
    },
    homePath,
  );

  // Config-managed local-only repo registers with remote: null.
  const cfgItem = (await boot1.host.call(gitRootList, {})).items.find((r) => r.name === "multi-local")!;
  expect(cfgItem.remote).toBeNull();
  expect(cfgItem.base).toBe("main");
  expect(cfgItem.source).toBe("config");

  // Action-registered local-only repo derives name from basename and sole local branch automatically.
  const reg = await boot1.host.call(gitRootRegister, { local: localOnly });
  expect(reg.root.remote).toBeNull();
  expect(reg.root.base).toBe("main");
  expect(reg.root.name).toBe(localOnly.split("/").at(-1)!);
  expect(await boot1.host.call(gitRootRegister, { local: localOnly })).toEqual(reg);
  expect((await boot1.host.call(gitRootGet, { id: reg.root.id })).root.remote).toBeNull();
  expect(await boot1.host.call(gitRootMatch, { cwd: `${localOnly}/src` })).toEqual({ root: reg.root, worktree: null });
  expect((await boot1.host.call(gitRootResolve, { id: reg.root.id, rev: reg.root.rev })).root.remote).toBeNull();

  // Local-only repo with multiple branches requires explicit base when registering without base.
  const ambiguousLocal = await makeRepo();
  gitIn(ambiguousLocal, "branch", "extra");
  await expectRootRefusal(boot1.host.call(gitRootRegister, { local: ambiguousLocal }), "BASE_INVALID");

  // Unborn local-only repo accepts its exact initial HEAD branch and rejects mismatched branch names.
  const unbornLocal = realpathSync(await tempDir("git-root-unborn"));
  gitIn(unbornLocal, "init", "-q", "-b", "master");
  await expectRootRefusal(boot1.host.call(gitRootRegister, { local: unbornLocal, base: "main" }), "BASE_INVALID");
  const unbornReg = await boot1.host.call(gitRootRegister, { local: unbornLocal });
  expect(unbornReg.root.remote).toBeNull();
  expect(unbornReg.root.base).toBe("master");
  expect((await boot1.host.call(gitRootResolve, { id: unbornReg.root.id, rev: unbornReg.root.rev })).root.base).toBe(
    "master",
  );

  // Adding a remote to a registered local-only root triggers ROOT_CHANGED on resolve.
  gitIn(localOnly, "remote", "add", "origin", "https://forge.example/team/promoted.git");
  await expectRootRefusal(boot1.host.call(gitRootResolve, { id: reg.root.id, rev: reg.root.rev }), "ROOT_CHANGED");

  await boot1.host.close();

  // Rebooting with the same config preserves the config-managed local-only root ID.
  const boot2 = await startGitHost(
    {
      roots: [{ local: multiBranchLocal, name: "multi-local", base: "main" }],
    },
    homePath,
  );
  const cfgAfterReboot = (await boot2.host.call(gitRootList, {})).items.find((r) => r.name === "multi-local")!;
  expect(cfgAfterReboot).toEqual(cfgItem);
  await boot2.host.close();

  // Adding a remote to the config-managed local-only root replaces its identity cleanly on next boot.
  gitIn(multiBranchLocal, "remote", "add", "origin", "https://forge.example/team/multi-local.git");
  const boot3 = await startGitHost(
    {
      roots: [{ local: multiBranchLocal, name: "multi-local", base: "main" }],
    },
    homePath,
  );
  const promoted = (await boot3.host.call(gitRootList, {})).items.find((r) => r.name === "multi-local")!;
  expect(promoted.id).not.toBe(cfgItem.id);
  expect(promoted.remote).toEqual({ host: "forge.example", path: "team/multi-local" });
  await boot3.host.close();
});
