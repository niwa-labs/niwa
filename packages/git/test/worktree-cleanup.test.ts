import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createNiwa, tempHome, timers, workflow } from "@niwa-labs/testing";

import {
  WorktreeCleanupPolicy,
  git,
  gitCleanupConfig,
  gitWorktreeCleanup,
  gitWorktreeCreate,
  gitWorktreeGet,
  gitWorktreePin,
} from "../src/index.ts";
import * as gitRecords from "../src/records.ts";
import { gitIn, makeRepo } from "./git-repo.ts";
import { closeAll, opened, served } from "./served.ts";

const held = opened();
afterEach(() => closeAll(held));

describe("git worktree cleanup policy", () => {
  test("exports WorktreeCleanupPolicy and gitWorktreeCleanup via root and ./records, and defaults daily cleanup to 7 days", async () => {
    expect(gitRecords.WorktreeCleanupPolicy.options).toEqual(["on-land", "always", "keep"]);
    expect(WorktreeCleanupPolicy.options).toEqual(["on-land", "always", "keep"]);
    expect(gitRecords.gitWorktreeCleanup.name).toBe("git.worktree.cleanup");
    expect(gitWorktreeCleanup.name).toBe("git.worktree.cleanup");

    const home = await tempHome();
    held.homes.push(home);
    const host = createNiwa({ home: home.path });
    host.use(timers([]), git(), workflow());
    await host.serve();
    held.hosts.push(host);
    expect(await host.call(gitCleanupConfig, {})).toEqual({ days: 7 });
  });

  test("policy keep retains the worktree and releases the caller holder pin when provided", async () => {
    const repo = await makeRepo();
    const { host } = await served(held);
    const wt = await host.call(gitWorktreeCreate, {
      repo,
      description: "kept worktree",
      holder: "wf:run-keep",
    });

    expect(
      await host.call(gitWorktreeCleanup, {
        id: wt.id,
        policy: "keep",
        holder: "wf:run-keep",
      }),
    ).toEqual({
      id: wt.id,
      policy: "keep",
      removed: false,
      unpinned: true,
      retainedReason: "policy-keep",
    });
    expect(existsSync(wt.path)).toBe(true);
    const got = await host.call(gitWorktreeGet, { id: wt.id });
    expect(got.pinned).toBeUndefined();
    expect(got.pinCount).toBeUndefined();

    // Without holder, `unpinned` is omitted.
    expect(await host.call(gitWorktreeCleanup, { id: wt.id, policy: "keep" })).toEqual({
      id: wt.id,
      policy: "keep",
      removed: false,
      retainedReason: "policy-keep",
    });
  });

  test("policy on-land removes clean merged worktrees and deletes their branch, and is idempotent", async () => {
    const repo = await makeRepo();
    const { host } = await served(held);
    const wt = await host.call(gitWorktreeCreate, {
      repo,
      description: "merged clean worktree",
      holder: "wf:run-clean",
    });

    expect(
      await host.call(gitWorktreeCleanup, {
        id: wt.id,
        holder: "wf:run-clean",
      }),
    ).toEqual({
      id: wt.id,
      policy: "on-land",
      removed: true,
      unpinned: true,
    });
    expect(existsSync(wt.path)).toBe(false);
    expect(gitIn(repo, "branch", "--list", wt.branch)).toBe("");

    // Idempotent repeat after removal.
    expect(await host.call(gitWorktreeCleanup, { id: wt.id })).toEqual({
      id: wt.id,
      policy: "on-land",
      removed: false,
      retainedReason: "already-removed",
    });
  });

  test("policy on-land retains dirty worktrees and preserves holder pin unless unpinOnRetain is true", async () => {
    const repo = await makeRepo();
    const { host } = await served(held);
    const wt = await host.call(gitWorktreeCreate, {
      repo,
      description: "dirty worktree",
      holder: "wf:run-dirty",
    });
    writeFileSync(join(wt.path, "draft.txt"), "uncommitted\n");

    expect(
      await host.call(gitWorktreeCleanup, {
        id: wt.id,
        policy: "on-land",
        holder: "wf:run-dirty",
      }),
    ).toEqual({
      id: wt.id,
      policy: "on-land",
      removed: false,
      retainedReason: "dirty",
    });
    expect(existsSync(wt.path)).toBe(true);
    expect((await host.call(gitWorktreeGet, { id: wt.id })).pinned).toBe(true);

    // Explicitly unpinning on retain releases the pin while still keeping the dirty tree.
    expect(
      await host.call(gitWorktreeCleanup, {
        id: wt.id,
        policy: "on-land",
        holder: "wf:run-dirty",
        unpinOnRetain: true,
      }),
    ).toEqual({
      id: wt.id,
      policy: "on-land",
      removed: false,
      unpinned: true,
      retainedReason: "dirty",
    });
    expect(existsSync(wt.path)).toBe(true);
    expect((await host.call(gitWorktreeGet, { id: wt.id })).pinned).toBeUndefined();
  });

  test("policy on-land retains unlanded or head-mismatched commits, and removes clean landed checkouts while keeping branch", async () => {
    const repo = await makeRepo();
    const { host } = await served(held);
    const wt = await host.call(gitWorktreeCreate, {
      repo,
      description: "ahead worktree",
      holder: "wf:run-land",
    });
    writeFileSync(join(wt.path, "feature.txt"), "shipped\n");
    gitIn(wt.path, "add", "feature.txt");
    gitIn(wt.path, "commit", "-q", "-m", "ship feature");
    const head = gitIn(wt.path, "rev-parse", "HEAD");

    // Ahead of base without `landed: true` -> retained as unlanded.
    expect(
      await host.call(gitWorktreeCleanup, {
        id: wt.id,
        policy: "on-land",
        holder: "wf:run-land",
      }),
    ).toEqual({
      id: wt.id,
      policy: "on-land",
      removed: false,
      retainedReason: "unlanded",
    });
    expect(existsSync(wt.path)).toBe(true);

    // Landed with wrong expectedHead -> retained as head-mismatch.
    expect(
      await host.call(gitWorktreeCleanup, {
        id: wt.id,
        policy: "on-land",
        landed: true,
        expectedHead: wt.baseSha,
        holder: "wf:run-land",
      }),
    ).toEqual({
      id: wt.id,
      policy: "on-land",
      removed: false,
      retainedReason: "head-mismatch",
    });
    expect(existsSync(wt.path)).toBe(true);

    // Landed with matching expectedHead -> checkout removed cleanly, branch kept so commits are never lost.
    expect(
      await host.call(gitWorktreeCleanup, {
        id: wt.id,
        policy: "on-land",
        landed: true,
        expectedHead: head,
        holder: "wf:run-land",
      }),
    ).toEqual({
      id: wt.id,
      policy: "on-land",
      removed: true,
      unpinned: true,
    });
    expect(existsSync(wt.path)).toBe(false);
    expect(gitIn(repo, "rev-parse", wt.branch)).toBe(head);
    expect(await host.records.read()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "git.worktree.removed", data: { id: wt.id, forced: false, branchKept: true } }),
      ]),
    );
  });

  test("policy on-land refuses to remove a detached landed checkout whose commits are not on its branch", async () => {
    const repo = await makeRepo();
    const { host } = await served(held);
    const wt = await host.call(gitWorktreeCreate, { repo, description: "detached landed" });
    gitIn(wt.path, "switch", "-q", "--detach");
    writeFileSync(join(wt.path, "detached.txt"), "keep\n");
    gitIn(wt.path, "add", "detached.txt");
    gitIn(wt.path, "commit", "-q", "-m", "detached commit");
    const head = gitIn(wt.path, "rev-parse", "HEAD");

    expect(
      await host.call(gitWorktreeCleanup, {
        id: wt.id,
        policy: "on-land",
        landed: true,
        expectedHead: head,
      }),
    ).toEqual({
      id: wt.id,
      policy: "on-land",
      removed: false,
      retainedReason: "detached-head",
    });
    expect(existsSync(wt.path)).toBe(true);
  });

  test("policy on-land and always respect pins held by other holders", async () => {
    const repo = await makeRepo();
    const { host } = await served(held);
    const wt = await host.call(gitWorktreeCreate, {
      repo,
      description: "shared pinned worktree",
      holder: "holder-a",
    });
    await host.call(gitWorktreePin, { id: wt.id, holder: "holder-b" });

    // Releasing holder-a still leaves holder-b pinning the worktree.
    expect(
      await host.call(gitWorktreeCleanup, {
        id: wt.id,
        policy: "on-land",
        holder: "holder-a",
      }),
    ).toEqual({
      id: wt.id,
      policy: "on-land",
      removed: false,
      unpinned: true,
      retainedReason: "pinned",
    });
    expect(existsSync(wt.path)).toBe(true);

    // Even policy "always" respects active pins held by others.
    expect(await host.call(gitWorktreeCleanup, { id: wt.id, policy: "always" })).toEqual({
      id: wt.id,
      policy: "always",
      removed: false,
      retainedReason: "pinned",
    });
    expect(existsSync(wt.path)).toBe(true);

    // Once holder-b releases its pin under policy "always", even dirty/ahead trees are force-removed.
    writeFileSync(join(wt.path, "dirty.txt"), "discard me\n");
    expect(
      await host.call(gitWorktreeCleanup, {
        id: wt.id,
        policy: "always",
        holder: "holder-b",
      }),
    ).toEqual({
      id: wt.id,
      policy: "always",
      removed: true,
      unpinned: true,
    });
    expect(existsSync(wt.path)).toBe(false);
    expect(gitIn(repo, "branch", "--list", wt.branch)).toBe("");
  });
});
