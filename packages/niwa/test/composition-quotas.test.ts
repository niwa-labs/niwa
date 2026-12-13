import { expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { decodeHostMessage, encode } from "@niwa-labs/client";
import { CallError, FaultSchema } from "@niwa-labs/core";
import { createNiwa } from "@niwa-labs/host";
import {
  NO_CONTROL,
  NO_INSERT,
  NO_READING,
  defineHarnessKind,
} from "@niwa-labs/harness";
import type { InstanceOptions } from "@niwa-labs/harness";
import { eventually, tempHome } from "@niwa-labs/testing";

import * as niwa from "../src/index.ts";

function makeStubKind(name: string) {
  return defineHarnessKind<InstanceOptions>({
    name,
    capabilities: {
      reading: NO_READING,
      control: NO_CONTROL,
      insert: NO_INSERT,
    },
    implements: [],
    home: () => "/tmp/stub-home",
    bind: () => ({}),
    profile: { status: "verified", of: () => ({}) },
  });
}

test("CallError carrying Fault.retryAfterMs round-trips intact through client wire framing", () => {
  const err = new CallError({
    code: "LIMIT",
    retryable: true,
    retryAfterMs: 45_000,
    message: "subscription pool cooling down",
  });
  const wireFrame = {
    id: 42,
    ok: false as const,
    error: err.message,
    code: err.code,
    details: err.details,
  };
  const decoded = decodeHostMessage(JSON.parse(encode(wireFrame)));
  expect(decoded).toEqual(wireFrame);
  if ("ok" in decoded && !decoded.ok && decoded.details !== undefined) {
    const reconstructed = new CallError(decoded.details);
    expect(reconstructed.code).toBe("LIMIT");
    expect(reconstructed.details).toEqual(FaultSchema.parse(err.details));
    expect(reconstructed.details.retryAfterMs).toBe(45_000);
  } else {
    throw new Error("expected error wire frame with details");
  }
});

test("defaultComposition forwards quotas, caps, and pool into sessions()", async () => {
  const home = await tempHome();
  try {
    const kindA = makeStubKind("stub-alpha");
    const kindB = makeStubKind("stub-beta");
    const kinds = new niwa.HarnessKindRegistry();
    kinds.register(kindA);
    kinds.register(kindB);
    const harnesses = new niwa.HarnessInstanceRegistry(kinds);
    harnesses.register(kindA.bind({ id: "alpha-one", quotaPool: "plan-a" }));
    harnesses.register(kindB.bind({ id: "beta-one" }));

    const plugins = niwa.defaultComposition({
      home: home.path,
      harnesses,
      git: { cleanup: false },
      pool: { maxWarm: 4, idleMs: 60_000 },
      caps: { "alpha-one": 2 },
      quotas: {
        strict: true,
        pools: {
          "plan-a": { concurrency: 5, lanes: { heavy: 2 } },
          "plan-b": { concurrency: 3 },
        },
        routes: {
          "alpha-one": { default: { pool: "plan-a" }, models: { "model-heavy": { pool: "plan-a", lane: "heavy" } } },
          "beta-one": { default: { pool: "plan-b" } },
        },
      },
    });

    const host = createNiwa({ home: home.path });
    host.use(...plugins);
    await host.serve();
    try {
      const listed = await host.call(niwa.sessionPoolList, {});
      expect(listed.items.map((item) => item.id).sort()).toEqual(["plan-a", "plan-b"]);
      const planA = listed.items.find((item) => item.id === "plan-a");
      expect(planA?.cap).toBe(5);
      expect(planA?.lanes).toEqual([
        expect.objectContaining({ id: "heavy", cap: 2, active: 0, scope: "lane:plan-a:heavy" }),
      ]);

      const resolvedHeavy = await host.call(niwa.sessionPoolResolve, {
        harness: "alpha-one",
        model: "model-heavy",
      });
      expect(resolvedHeavy).toMatchObject({
        pool: "plan-a",
        lane: "heavy",
        available: true,
      });

      const resolvedBeta = await host.call(niwa.sessionPoolResolve, {
        harness: "beta-one",
      });
      expect(resolvedBeta).toMatchObject({
        pool: "plan-b",
        available: true,
      });

      const summary = await host.call(niwa.sessionPoolSummary, {});
      expect(summary.capFinite).toBe(8);
      expect(summary.activeFinite).toBe(0);
    } finally {
      await host.close();
    }
  } finally {
    await home.cleanup();
  }
}, 60_000);

test("built-in worktree-cleanup workflow skips pinned clean worktrees while removing unpinned ones", async () => {
  const home = await tempHome();
  try {
    const repo = join(home.path, "repo");
    mkdirSync(repo);
    const runGit = (...args: string[]) => {
      const res = Bun.spawnSync(["git", "-C", repo, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "niwa test",
          GIT_AUTHOR_EMAIL: "test@niwa.invalid",
          GIT_COMMITTER_NAME: "niwa test",
          GIT_COMMITTER_EMAIL: "test@niwa.invalid",
        },
      });
      if (res.exitCode !== 0) throw new Error(res.stderr.toString());
    };
    runGit("init", "-q", "-b", "main");
    await Bun.write(join(repo, "README.md"), "demo\n");
    runGit("add", ".");
    runGit("commit", "-q", "-m", "initial");

    const hostHome = join(home.path, "niwa");
    const host = createNiwa({ home: hostHome });
    host.use(
      niwa.timers([niwa.timer.every(200, { id: niwa.CLEANUP_TIMER })]),
      niwa.git({ cleanup: { days: 0 } }),
      niwa.workflow(),
    );
    await host.serve();
    try {
      const pinnedTree = await host.call(niwa.gitWorktreeCreate, {
        repo,
        description: "pinned worktree",
        holder: "active-mission",
      });
      const unpinnedTree = await host.call(niwa.gitWorktreeCreate, {
        repo,
        description: "old unpinned worktree",
      });

      await eventually(async () => {
        const listed = await host.call(niwa.gitWorktreeList, {});
        return !listed.items.some((item) => item.id === unpinnedTree.id);
      }, 20_000);

      // Give one more timer tick to verify the pinned tree stays untouched across cleanup runs.
      await Bun.sleep(400);
      expect(existsSync(pinnedTree.path)).toBe(true);
      expect(existsSync(unpinnedTree.path)).toBe(false);
      const gotPinned = await host.call(niwa.gitWorktreeGet, { id: pinnedTree.id });
      expect(gotPinned).toMatchObject({ id: pinnedTree.id, pinned: true, pinCount: 1 });
    } finally {
      await host.close();
    }
  } finally {
    await home.cleanup();
  }
}, 60_000);
