import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";

import { grant, principalOf } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import { connect, createNiwa, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import {
  WorktreeRefusal,
  git,
  gitWorktreeCreate,
  gitWorktreeGet,
  gitWorktreeList,
  gitWorktreePin,
  gitWorktreeRemove,
  gitWorktreeUnpin,
} from "../src/index.ts";
import * as gitRecords from "../src/records.ts";
import { gitIn, makeRepo } from "./git-repo.ts";
import { closeAll, opened, refusalOf, served } from "./served.ts";

const held = opened();
afterEach(() => closeAll(held));

async function issueClient(
  home: string,
  host: Host,
  kind: "owner" | "session" | "run",
  rules: readonly string[],
) {
  const principal = principalOf(kind, `${kind}-${Math.random().toString(16).slice(2, 10)}`);
  let issuedToken: string | undefined;
  host.use(
    plugin(`issuer-${principal.id}`, (api) => {
      api.service(() => {
        issuedToken = api.issueToken(kind, principal.id, {
          grant: grant(rules),
          parent: { kind: "host" },
        });
        return () => {};
      });
    }),
  );
  if (issuedToken === undefined) throw new Error("failed to issue test token");
  return await connect({ home, id: `client-${principal.id}`, token: issuedToken });
}

describe("git worktree pins", () => {
  test("exports pin/unpin action refs and record schemas via ./records", () => {
    expect(gitRecords.gitWorktreePin.name).toBe("git.worktree.pin");
    expect(gitRecords.gitWorktreeUnpin.name).toBe("git.worktree.unpin");
    expect(gitRecords.WorktreePinned.name).toBe("git.worktree.pinned");
    expect(gitRecords.WorktreeUnpinned.name).toBe("git.worktree.unpinned");
    expect(gitRecords.GIT_TYPES).toContain(gitRecords.WorktreePinned);
    expect(gitRecords.GIT_TYPES).toContain(gitRecords.WorktreeUnpinned);
  });

  test("atomic create with holder pins immediately and refuses automated removal until unpinned", async () => {
    const repo = await makeRepo();
    const { host } = await served(held);

    const made = await host.call(gitWorktreeCreate, {
      repo,
      description: "pinned at creation",
      holder: "mission:alpha:ws-1",
    });
    expect(made.pinned).toBe(true);

    const got = await host.call(gitWorktreeGet, { id: made.id });
    expect(got).toMatchObject({ id: made.id, pinned: true, pinCount: 1 });

    const listed = await host.call(gitWorktreeList, {});
    expect(listed.items).toMatchObject([{ id: made.id, pinned: true }]);

    // Unforced removal is refused while pinned.
    expect(await refusalOf(host.call(gitWorktreeRemove, { id: made.id }))).toBe("pinned");
    expect(existsSync(made.path)).toBe(true);
    expect(gitIn(repo, "branch", "--list", made.branch)).not.toBe("");

    // Guarded `onlyIf` automated removal is also refused while pinned.
    gitIn(repo, "remote", "add", "origin", "https://forge.example/team/demo.git");
    expect(
      await refusalOf(
        host.call(gitWorktreeRemove, {
          id: made.id,
          onlyIf: {
            repo: made.repo,
            path: made.path,
            branch: made.branch,
            head: made.baseSha,
            project: { host: "forge.example", path: "team/demo" },
          },
        }),
      ),
    ).toBe("pinned");
    expect(existsSync(made.path)).toBe(true);

    // Unpinning releases the pin and allows clean removal.
    expect(await host.call(gitWorktreeUnpin, { id: made.id, holder: "mission:alpha:ws-1" })).toEqual({
      id: made.id,
      holder: "mission:alpha:ws-1",
      unpinned: true,
      pinCount: 0,
    });
    // Idempotent second unpin.
    expect(await host.call(gitWorktreeUnpin, { id: made.id, holder: "mission:alpha:ws-1" })).toEqual({
      id: made.id,
      holder: "mission:alpha:ws-1",
      unpinned: false,
      pinCount: 0,
    });

    const afterUnpin = await host.call(gitWorktreeGet, { id: made.id });
    expect(afterUnpin.pinned).toBeUndefined();
    expect(afterUnpin.pinCount).toBeUndefined();

    expect(await host.call(gitWorktreeRemove, { id: made.id })).toEqual({ id: made.id, removed: true });
    expect(existsSync(made.path)).toBe(false);
  });

  test("tracks multiple independent holders and blocks removal until the last holder unpins", async () => {
    const repo = await makeRepo();
    const { host } = await served(held);
    const made = await host.call(gitWorktreeCreate, { repo, description: "multi-holder tree" });

    expect(await host.call(gitWorktreePin, { id: made.id, holder: "holder-a" })).toEqual({
      id: made.id,
      holder: "holder-a",
      pinned: true,
      pinCount: 1,
    });
    // Re-pinning the same holder is idempotent.
    expect(await host.call(gitWorktreePin, { id: made.id, holder: "holder-a" })).toEqual({
      id: made.id,
      holder: "holder-a",
      pinned: true,
      pinCount: 1,
    });
    expect(await host.call(gitWorktreePin, { id: made.id, holder: "holder-b" })).toEqual({
      id: made.id,
      holder: "holder-b",
      pinned: true,
      pinCount: 2,
    });

    expect(await host.call(gitWorktreeUnpin, { id: made.id, holder: "holder-a" })).toEqual({
      id: made.id,
      holder: "holder-a",
      unpinned: true,
      pinCount: 1,
    });
    expect(await refusalOf(host.call(gitWorktreeRemove, { id: made.id }))).toBe("pinned");

    expect(await host.call(gitWorktreeUnpin, { id: made.id, holder: "holder-b" })).toEqual({
      id: made.id,
      holder: "holder-b",
      unpinned: true,
      pinCount: 0,
    });
    expect(await host.call(gitWorktreeRemove, { id: made.id })).toEqual({ id: made.id, removed: true });
  });

  test("pins survive host restart via durable SQLite table and force removal clears pins", async () => {
    const repo = await makeRepo();
    const home = await tempHome();
    held.homes.push(home);

    const first = createNiwa({ home: home.path });
    first.use(git({ cleanup: false }));
    await first.serve();
    const made = await first.call(gitWorktreeCreate, {
      repo,
      description: "survives restart",
      holder: "durable-holder",
    });
    await first.close();

    const second = createNiwa({ home: home.path });
    second.use(git({ cleanup: false }));
    await second.serve();
    held.hosts.push(second);

    expect(await second.call(gitWorktreeGet, { id: made.id })).toMatchObject({
      id: made.id,
      pinned: true,
      pinCount: 1,
    });
    expect(await refusalOf(second.call(gitWorktreeRemove, { id: made.id }))).toBe("pinned");
    expect(await second.call(gitWorktreeRemove, { id: made.id, force: true })).toEqual({
      id: made.id,
      removed: true,
    });
    expect(existsSync(made.path)).toBe(false);
  });

  test("enforces owner/explicit-grant scoping and isolates non-owner session holders while supporting run handoff", async () => {
    const repo = await makeRepo();
    const { host, home } = await served(held);
    const made = await host.call(gitWorktreeCreate, { repo, description: "scoped pin tree" });

    // Wildcard `git.*` grant cannot invoke irreversible pin/unpin or create with holder.
    const wildcardClient = await issueClient(home, host, "session", ["git.*"]);
    try {
      await expect(wildcardClient.call(gitWorktreePin, { id: made.id, holder: "wild" })).rejects.toThrow(
        /requires the owner or an explicit grant/,
      );
      await expect(
        wildcardClient.call(gitWorktreeCreate, { repo, description: "wild holder", holder: "wild-2" }),
      ).rejects.toThrow(/requires the owner or an explicit grant/);
    } finally {
      await wildcardClient.close();
    }

    // Explicitly granted sessions can manage only their own pins.
    const sessionA = await issueClient(home, host, "session", ["git.worktree.pin", "git.worktree.unpin"]);
    const sessionB = await issueClient(home, host, "session", ["git.worktree.pin", "git.worktree.unpin"]);
    try {
      expect(await sessionA.call(gitWorktreePin, { id: made.id, holder: "sess-a-holder" })).toMatchObject({
        pinned: true,
        pinCount: 1,
      });
      await expect(sessionB.call(gitWorktreeUnpin, { id: made.id, holder: "sess-a-holder" })).rejects.toThrow(
        /belongs to another owner/,
      );
      await expect(sessionB.call(gitWorktreePin, { id: made.id, holder: "sess-a-holder" })).rejects.toThrow(
        /belongs to another owner/,
      );
      expect(await sessionA.call(gitWorktreeUnpin, { id: made.id, holder: "sess-a-holder" })).toMatchObject({
        unpinned: true,
        pinCount: 0,
      });
    } finally {
      await sessionA.close();
      await sessionB.close();
    }

    // Explicitly granted workflow runs can transfer run-owned holders across epochs, never owner holders.
    await host.call(gitWorktreePin, { id: made.id, holder: "owner-hold" });
    const run1 = await issueClient(home, host, "run", ["git.worktree.pin", "git.worktree.unpin"]);
    const run2 = await issueClient(home, host, "run", ["git.worktree.pin", "git.worktree.unpin"]);
    try {
      expect(await run1.call(gitWorktreePin, { id: made.id, holder: "mission:1:ws" })).toMatchObject({
        pinned: true,
        pinCount: 2,
      });
      // Successor run cannot release an owner-held pin.
      await expect(run2.call(gitWorktreeUnpin, { id: made.id, holder: "owner-hold" })).rejects.toThrow(
        /belongs to another owner/,
      );
      // Successor run CAN release the predecessor run's holder.
      expect(await run2.call(gitWorktreeUnpin, { id: made.id, holder: "mission:1:ws" })).toMatchObject({
        unpinned: true,
        pinCount: 1,
      });
    } finally {
      await run1.close();
      await run2.close();
    }

    // Owner/host can release any pin.
    expect(await host.call(gitWorktreeUnpin, { id: made.id, holder: "owner-hold" })).toEqual({
      id: made.id,
      holder: "owner-hold",
      unpinned: true,
      pinCount: 0,
    });
    expect(await host.call(gitWorktreeRemove, { id: made.id })).toEqual({ id: made.id, removed: true });
    expect(new WorktreeRefusal("pinned", "test").code).toBe("pinned");
  });
});
