// What looking at the heads of worktrees records: a change once, even when two looks overlap, and the remote a
// worktree's work goes to when it changes.

import { afterEach, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { git, gitCleanupConfig, gitHeadObserve, gitWorktreeCreate, gitWorktreeList } from "../src/index.ts";
import { gitIn, makeRepo } from "./git-repo.ts";
import { closeAll, opened, served } from "./served.ts";

const held = opened();
afterEach(() => closeAll(held));

test("two looks at a worktree that overlap record its moved head once", async () => {
  const repo = await makeRepo();
  const { host } = await served(held);
  const made = await host.call(gitWorktreeCreate, { repo, description: "two observers" });
  writeFileSync(join(made.path, "work.txt"), "work\n");
  gitIn(made.path, "add", "work.txt");
  gitIn(made.path, "commit", "-q", "-m", "work");

  const [first, second] = await Promise.all([host.call(gitHeadObserve, {}), host.call(gitHeadObserve, {})]);

  const head = gitIn(made.path, "rev-parse", "HEAD");
  expect([...first.moved, ...second.moved]).toEqual([{ worktree: made.id, head }]);
  expect((await host.records.read()).filter((row) => row.type === "git.head.moved")).toHaveLength(1);
});

test("a change of the remote a worktree's work goes to is recorded when it is seen, and its removal too", async () => {
  const repo = await makeRepo();
  gitIn(repo, "remote", "add", "origin", "https://forge.example/acme/app.git");
  const { host } = await served(held);
  const made = await host.call(gitWorktreeCreate, { repo, description: "a worktree with a remote" });
  const remotes = async () =>
    (await host.records.read()).filter((row) => row.type === "git.remote.updated").map((row) => row.data as { worktree: string; remote?: { host: string; path: string } });

  await host.call(gitHeadObserve, {});
  await host.call(gitHeadObserve, {});
  expect(await remotes()).toEqual([{ worktree: made.id, repo, remote: { name: "origin", host: "forge.example", path: "acme/app" } }]);

  gitIn(repo, "remote", "set-url", "origin", "https://forge.example/acme/renamed.git");
  await host.call(gitHeadObserve, {});
  gitIn(repo, "remote", "remove", "origin");
  await host.call(gitHeadObserve, {});
  await host.call(gitHeadObserve, {});

  expect((await remotes()).map((row) => row.remote?.path)).toEqual(["acme/app", "acme/renamed", undefined]);
});

test("git.worktree.list filters by repo/state, omits branch===id, paginates, and git.head.observe paginates stored receipt", async () => {
  expect(git().summary).toBe("Managed Git worktrees, branches, and head tracking");
  const repoA = await makeRepo();
  const repoB = await makeRepo();
  const { host } = await served(held);

  expect(gitCleanupConfig.internal).toBe(true);

  const w1 = await host.call(gitWorktreeCreate, { repo: repoA, description: "repoA clean" });
  const w2 = await host.call(gitWorktreeCreate, { repo: repoA, description: "repoA dirty" });
  const w3 = await host.call(gitWorktreeCreate, { repo: repoB, description: "repoB moved" });
  writeFileSync(join(w2.path, "dirty.txt"), "uncommitted\n");

  // Default list omits branch when branch === id and paginates newest-first
  const p1 = await host.call(gitWorktreeList, { limit: 2 });
  expect(p1.items.map((i) => i.id)).toEqual([w3.id, w2.id]);
  expect(p1.items[0]?.branch).toBeUndefined();
  expect(p1.hasMore).toBe(true);
  const p2 = await host.call(gitWorktreeList, { limit: 2, cursor: p1.nextCursor });
  expect(p2.items.map((i) => i.id)).toEqual([w1.id]);
  expect(p2.hasMore).toBeUndefined();

  // Filter by repo before git subprocesses
  const onlyB = await host.call(gitWorktreeList, { repo: repoB });
  expect(onlyB.items.map((i) => i.id)).toEqual([w3.id]);

  // Filter by computed state clean / dirty / missing (gone)
  const dirtyOnly = await host.call(gitWorktreeList, { repo: repoA, state: "dirty" });
  expect(dirtyOnly.items.map((i) => i.id)).toEqual([w2.id]);
  const cleanOnly = await host.call(gitWorktreeList, { repo: repoA, state: "clean" });
  expect(cleanOnly.items.map((i) => i.id)).toEqual([w1.id]);

  // Removing directory reports state: "missing" without false dirty: false
  rmSync(w1.path, { recursive: true, force: true });
  const goneOnly = await host.call(gitWorktreeList, { repo: repoA, state: "gone" });
  expect(goneOnly.items).toHaveLength(1);
  expect(goneOnly.items[0]?.id).toBe(w1.id);
  expect(goneOnly.items[0]?.state).toBe("missing");
  expect(goneOnly.items[0]?.dirty).toBeUndefined();

  // git.head.observe paginates stored receipt without re-observing
  for (const wt of [w2, w3]) {
    writeFileSync(join(wt.path, "commit.txt"), "data\n");
    gitIn(wt.path, "add", "commit.txt");
    gitIn(wt.path, "commit", "-q", "-m", "advance");
  }
  const obs1 = await host.call(gitHeadObserve, { limit: 1 });
  expect(obs1.movedCount).toBe(2);
  expect(obs1.moved).toHaveLength(1);
  expect(obs1.hasMore).toBe(true);
  const obs2 = await host.call(gitHeadObserve, { limit: 1, cursor: obs1.nextCursor });
  expect(obs2.movedCount).toBe(2);
  expect(obs2.moved).toHaveLength(1);
  expect(obs2.hasMore).toBeUndefined();
  expect([...obs1.moved, ...obs2.moved].map((m) => m.worktree).sort()).toEqual([w2.id, w3.id].sort());
});
