import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { EntityDescription, recordId, seq, timestamp } from "@niwa-labs/core";
import type { PrincipalId, StoredRecord } from "@niwa-labs/core";
import type { PluginDb, PluginDbTransaction } from "@niwa-labs/plugin";
import { target, type Commit, type ReadContext, type ResolvedScope } from "@niwa-labs/surface/contract";

import {
  CommitId,
  GitRootRegistered,
  GitRootUpdated,
  HeadMoved,
  RemoteUpdated,
  RootId,
  WorktreeCreated,
  WorktreeId,
  WorktreePinned,
  WorktreeRemoved,
} from "../src/record-types.ts";
import { GIT_MIGRATIONS, GitStore, type StoredRootRow } from "../src/store.ts";
import {
  createGitSurface,
  gitUiModule,
  resolveCwdToRootAndWorktree,
} from "../src/surface.ts";
import gitUiBundle from "../src/ui/index.tsx";

const tempDirs: string[] = [];

function makeTempDir(prefix = "niwa-git-surface-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function testStore(): { readonly store: GitStore; readonly client: PluginDb["client"] } {
  const sqlite = new Database(":memory:");
  for (const migration of GIT_MIGRATIONS) {
    if (migration.sql) sqlite.exec(migration.sql);
    migration.up?.({ sqlite } as Parameters<NonNullable<typeof migration.up>>[0]);
  }
  const client = drizzle(sqlite);
  const db: PluginDb = {
    migrate: () => undefined,
    client,
    drizzle: client,
    sqlite,
    open: true,
    appliedMigrations: () => [],
    transaction: <T>(fn: (tx: PluginDbTransaction) => T) =>
      fn(Object.assign(Object.create(client), { client, sqlite }) as PluginDbTransaction),
  };
  return { store: new GitStore(db), client };
}

function makeAuth(overrides: Partial<ReadContext> = {}): ReadContext {
  return {
    caller: { kind: "host" },
    principal: { kind: "owner", id: "owner" as PrincipalId },
    grant: "unlimited",
    policy: "p1",
    audience: "owner",
    scope: { kind: "global" },
    isOwner: true,
    canCall: () => true,
    canEmit: () => true,
    ...overrides,
  };
}

function makeRecord(type: string, data: unknown, n = 1): StoredRecord {
  return {
    id: recordId(`rec-${String(n)}`),
    seq: seq(n),
    at: timestamp(1_700_000_000_000 + n),
    type: type as StoredRecord["type"],
    data,
    actor: { kind: "host" },
    cause: null,
  };
}

function makeRootRow(overrides: Partial<StoredRootRow> & { id: string; name: string; local: string }): StoredRootRow {
  return {
    id: RootId.parse(overrides.id),
    rev: overrides.rev ?? 1,
    name: overrides.name,
    local: overrides.local,
    commonDir: overrides.commonDir ?? join(overrides.local, ".git"),
    remoteHost: overrides.remoteHost ?? "git.example.test",
    remotePath: overrides.remotePath ?? `org/${overrides.name}`,
    base: overrides.base ?? "main",
    source: overrides.source ?? "action",
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    updatedAt: overrides.updatedAt ?? 1_700_000_000_000,
    removedAt: null,
  };
}

const ROOT_A = "root-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ROOT_B = "root-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SHA_1 = CommitId.parse("1111111111111111111111111111111111111111");
const SHA_2 = CommitId.parse("2222222222222222222222222222222222222222");

describe("git surface", () => {
  test("resolveCwdToRootAndWorktree resolves symlinks via realpath and enforces segment boundaries", () => {
    const base = makeTempDir();
    const realBase = realpathSync(base);
    const repoDir = join(realBase, "repo");
    const repoSubDir = join(repoDir, "packages", "core");
    const repoSiblingDir = join(realBase, "repo-2");
    const worktreesRoot = join(realBase, "worktrees");
    const wtDir = join(worktreesRoot, "wt-111111");
    const wtSubDir = join(wtDir, "src");

    mkdirSync(repoSubDir, { recursive: true });
    mkdirSync(repoSiblingDir, { recursive: true });
    mkdirSync(wtSubDir, { recursive: true });

    // Symlinks pointing to the real repo and worktree directories.
    const symlinkToRepo = join(base, "link-repo");
    const symlinkToWt = join(base, "link-wt");
    symlinkSync(repoDir, symlinkToRepo);
    symlinkSync(wtDir, symlinkToWt);

    const rootA = makeRootRow({ id: ROOT_A, name: "repo", local: repoDir });
    const wtEntry = {
      id: WorktreeId.parse("wt-111111"),
      path: wtDir,
      repo: repoDir,
      branch: "wt-111111",
      rootId: rootA.id,
    };

    // Prefix boundary: /repo MUST NOT match /repo-2.
    const siblingMatch = resolveCwdToRootAndWorktree(repoSiblingDir, [rootA], [wtEntry], worktreesRoot);
    expect(siblingMatch.root).toBeNull();
    expect(siblingMatch.worktreeId).toBeNull();

    // Symlinked repo cwd resolves to the canonical root.
    const linkedRepoMatch = resolveCwdToRootAndWorktree(
      join(symlinkToRepo, "packages", "core"),
      [rootA],
      [wtEntry],
      worktreesRoot,
    );
    expect(linkedRepoMatch.root?.id).toBe(rootA.id);
    expect(linkedRepoMatch.worktreeId).toBeNull();
    expect(linkedRepoMatch.realCwd).toBe(repoSubDir);

    // Non-existent nested path under symlinked repo still resolves safely via ancestor realpath.
    const missingChildMatch = resolveCwdToRootAndWorktree(
      join(symlinkToRepo, "future-dir", "nested"),
      [rootA],
      [wtEntry],
      worktreesRoot,
    );
    expect(missingChildMatch.root?.id).toBe(rootA.id);
    expect(missingChildMatch.realCwd).toBe(join(repoDir, "future-dir", "nested"));

    // Symlinked worktree cwd resolves to both the worktree and its owning root.
    const linkedWtMatch = resolveCwdToRootAndWorktree(
      join(symlinkToWt, "src"),
      [rootA],
      [wtEntry],
      worktreesRoot,
    );
    expect(linkedWtMatch.worktreeId).toBe(WorktreeId.parse("wt-111111"));
    expect(linkedWtMatch.root?.id).toBe(rootA.id);
    expect(linkedWtMatch.branch).toBe("wt-111111");
  });

  test("SCOPE_ROOTS_PROVIDER exposes active roots with their active worktrees", () => {
    const base = makeTempDir();
    const realBase = realpathSync(base);
    const repoA = join(realBase, "alpha");
    const repoB = join(realBase, "beta");
    const wtA = join(realBase, "worktrees", "wt-aaaaaa");
    const wtRemoved = join(realBase, "worktrees", "wt-dddddd");

    mkdirSync(join(repoA, ".git"), { recursive: true });
    writeFileSync(join(repoA, ".git", "HEAD"), "ref: refs/heads/feat/demo\n");
    mkdirSync(repoB, { recursive: true });
    mkdirSync(wtA, { recursive: true });

    const { store, client } = testStore();
    store.insertRoot(client, makeRootRow({ id: ROOT_A, name: "alpha", local: repoA, base: "main" }));
    store.insertRoot(client, makeRootRow({ id: ROOT_B, name: "beta", local: repoB, base: "trunk" }));
    store.recordCreated(
      client,
      {
        id: WorktreeId.parse("wt-aaaaaa"),
        description: EntityDescription.parse("Feature branch work"),
        repo: repoA,
        path: wtA,
        branch: "wt-aaaaaa",
        base: "main",
        baseSha: SHA_1,
      },
      { id: recordId("r1"), at: timestamp(1000), seq: seq(1) },
      RootId.parse(ROOT_A),
    );
    store.recordCreated(
      client,
      {
        id: WorktreeId.parse("wt-dddddd"),
        description: EntityDescription.parse("Removed worktree"),
        repo: repoA,
        path: wtRemoved,
        branch: "wt-dddddd",
        base: "main",
        baseSha: SHA_1,
      },
      { id: recordId("r2"), at: timestamp(1001), seq: seq(2) },
      RootId.parse(ROOT_A),
    );
    store.recordRemoved(client, "wt-dddddd");

    const surface = createGitSurface({ store, worktreesRoot: () => join(realBase, "worktrees") });
    const entries = surface.scopeRootsProvider();
    expect(entries).toHaveLength(2);

    const alpha = entries.find((e) => e.id === ROOT_A)!;
    expect(alpha.name).toBe("alpha");
    expect(alpha.path).toBe(repoA);
    expect(alpha.branch).toBe("feat/demo");
    expect(alpha.worktrees).toEqual([{ id: "wt-aaaaaa", path: wtA, branch: "wt-aaaaaa" }]);

    const beta = entries.find((e) => e.id === ROOT_B)!;
    expect(beta.name).toBe("beta");
    expect(beta.branch).toBe("trunk");
    expect(beta.worktrees).toBeUndefined();
  });

  test("git.here and git.worktrees slices project root/worktree status, pins, and open targets", () => {
    const base = makeTempDir();
    const realBase = realpathSync(base);
    const repoA = join(realBase, "alpha");
    const wtA = join(realBase, "worktrees", "wt-111111");
    const linkRepo = join(base, "alpha-link");
    mkdirSync(repoA, { recursive: true });
    mkdirSync(wtA, { recursive: true });
    symlinkSync(repoA, linkRepo);

    const { store, client } = testStore();
    store.insertRoot(client, makeRootRow({ id: ROOT_A, name: "alpha", local: repoA, base: "main" }));
    store.recordCreated(
      client,
      {
        id: WorktreeId.parse("wt-111111"),
        description: EntityDescription.parse("Refactor parser module"),
        repo: repoA,
        path: wtA,
        branch: "wt-111111",
        base: "main",
        baseSha: SHA_1,
      },
      { id: recordId("r1"), at: timestamp(1000), seq: seq(1) },
      RootId.parse(ROOT_A),
    );
    store.recordHead(client, "wt-111111", SHA_2);
    store.addPin(client, {
      worktreeId: "wt-111111",
      holder: "owner:keep",
      owner: "host",
      createdAt: 2000,
    });

    const surface = createGitSurface({
      store,
      worktreesRoot: () => join(realBase, "worktrees"),
      inspectRoot: () => ({ branch: "feat/surfaces", head: SHA_1, dirty: true, ahead: 2 }),
      inspectWorktree: () => ({ branch: "wt-111111", head: SHA_2, dirty: false, ahead: 3 }),
    });

    const auth = makeAuth();
    const at = { seq: 2, at: 5000 };
    const rootSnap = surface.rootsSource.snapshot("default", at);
    if (rootSnap instanceof Promise) throw new Error("expected sync snapshot");
    const safeRoot = surface.rootsSource.visible(auth, rootSnap.rows[0]!)!;

    const hereSlice = surface.slices.find((s) => s.id === "git.here")!;
    expect(hereSlice.scopeMode).toBe("project");

    // Selected via symlinked cwd without pre-resolved root.
    const cwdScope: ResolvedScope = { kind: "global", cwd: linkRepo };
    expect(hereSlice.select?.(safeRoot, { auth, scope: cwdScope, audience: "owner", now: 5000 })).toBe(true);
    const hereItem = hereSlice.project(safeRoot, { auth, scope: cwdScope, audience: "owner", now: 5000 })!;
    expect(hereItem.open).toEqual(target.screen("git.workspace", { root: ROOT_A }));
    expect(hereItem.severity).toBe("notice");
    expect(hereItem.title).toContain("feat/surfaces");
    expect(hereItem.subtitle).toContain(SHA_1.slice(0, 7));
    expect(hereItem.subtitle).toContain("dirty");
    expect(hereItem.subtitle).toContain("+2 ahead");
    expect(hereItem.measures).toContainEqual({ kind: "count", value: 2, label: "ahead" });

    // Selected via explicit project scope + active worktree.
    const wtScope: ResolvedScope = { kind: "project", root: ROOT_A, worktree: "wt-111111" };
    expect(hereSlice.select?.(safeRoot, { auth, scope: wtScope, audience: "owner", now: 5000 })).toBe(true);
    const wtHereItem = hereSlice.project(safeRoot, { auth, scope: wtScope, audience: "owner", now: 5000 })!;
    expect(wtHereItem.open).toEqual(target.screen("git.workspace", { root: ROOT_A }));
    expect(wtHereItem.title).toContain("wt-111111");
    expect(wtHereItem.subtitle).toContain(SHA_2.slice(0, 7));

    // git.worktrees slice projects pinned badge, root link, and screen target.
    const wtSnap = surface.worktreesSource.snapshot("default", at);
    if (wtSnap instanceof Promise) throw new Error("expected sync snapshot");
    const safeWt = surface.worktreesSource.visible(auth, wtSnap.rows[0]!)!;
    const wtSlice = surface.slices.find((s) => s.id === "git.worktrees")!;
    const wtItem = wtSlice.project(safeWt, { auth, scope: { kind: "global" }, audience: "owner", now: 5000 })!;
    expect(wtItem.root).toBe(ROOT_A);
    expect(wtItem.open).toEqual(target.screen("git.workspace", { worktree: "wt-111111" }));
    expect(wtItem.short).toContain("[pin]");
    expect(wtItem.subtitle).toContain("alpha");
    expect(wtItem.measures).toContainEqual({ kind: "count", value: 1, label: "pins" });
  });

  test("visible() enforces auth-before-count and redacts local paths for publicLine and model", () => {
    const secretLocal = "/var/private/secret-workspace/repo-alpha";
    const secretWtPath = "/var/private/secret-workspace/worktrees/wt-111111";

    const { store, client } = testStore();
    store.insertRoot(client, makeRootRow({ id: ROOT_A, name: "alpha", local: secretLocal }));
    store.recordCreated(
      client,
      {
        id: WorktreeId.parse("wt-111111"),
        description: EntityDescription.parse("Private task description"),
        repo: secretLocal,
        path: secretWtPath,
        branch: "wt-111111",
        base: "main",
        baseSha: SHA_1,
      },
      { id: recordId("r1"), at: timestamp(1000), seq: seq(1) },
      RootId.parse(ROOT_A),
    );

    const surface = createGitSurface({ store });
    const at = { seq: 1, at: 1000 };
    const rootRow = (surface.rootsSource.snapshot("default", at) as { rows: readonly any[] }).rows[0]!;
    const wtRow = (surface.worktreesSource.snapshot("default", at) as { rows: readonly any[] }).rows[0]!;

    // Unauthorized caller gets null (auth before count).
    const unauth = makeAuth({
      isOwner: false,
      audience: "model",
      canCall: () => false,
    });
    expect(surface.rootsSource.visible(unauth, rootRow)).toBeNull();
    expect(surface.worktreesSource.visible(unauth, wtRow)).toBeNull();

    // Caller with git.root.list or git.worktree.list grant on publicLine/model gets redacted paths.
    for (const audience of ["publicLine", "model"] as const) {
      const granted = makeAuth({
        isOwner: false,
        audience,
        canCall: (action) => action === "git.root.list",
      });
      const safeRoot = surface.rootsSource.visible(granted, rootRow)!;
      expect(safeRoot.redacted).toBe(true);
      expect(safeRoot.local).toBeUndefined();
      expect(JSON.stringify(safeRoot)).not.toContain(secretLocal);

      const safeWt = surface.worktreesSource.visible(granted, wtRow)!;
      expect(safeWt.redacted).toBe(true);
      expect(safeWt.path).toBeUndefined();
      expect(safeWt.repo).toBeUndefined();
      expect(JSON.stringify(safeWt)).not.toContain(secretWtPath);
      expect(JSON.stringify(safeWt)).not.toContain(secretLocal);

      const hereSlice = surface.slices.find((s) => s.id === "git.here")!;
      const hereItem = hereSlice.project(safeRoot, {
        auth: granted,
        scope: { kind: "project", root: ROOT_A },
        audience,
        now: 1000,
      })!;
      expect(JSON.stringify(hereItem)).not.toContain(secretLocal);

      const wtSlice = surface.slices.find((s) => s.id === "git.worktrees")!;
      const wtItem = wtSlice.project(safeWt, {
        auth: granted,
        scope: { kind: "project", root: ROOT_A },
        audience,
        now: 1000,
      })!;
      expect(JSON.stringify(wtItem)).not.toContain(secretWtPath);
      if (audience === "publicLine") {
        expect(JSON.stringify(wtItem)).not.toContain("Private task description");
      }
    }
  });

  test("keyed affected() invalidates only affected root/worktree ids", () => {
    const { store, client } = testStore();
    store.insertRoot(client, makeRootRow({ id: ROOT_A, name: "alpha", local: "/srv/alpha" }));
    store.insertRoot(client, makeRootRow({ id: ROOT_B, name: "beta", local: "/srv/beta" }));
    store.recordCreated(
      client,
      {
        id: WorktreeId.parse("wt-aaaaaa"),
        description: EntityDescription.parse("Alpha wt"),
        repo: "/srv/alpha",
        path: "/srv/worktrees/wt-aaaaaa",
        branch: "wt-aaaaaa",
        base: "main",
        baseSha: SHA_1,
      },
      { id: recordId("r1"), at: timestamp(1000), seq: seq(1) },
      RootId.parse(ROOT_A),
    );
    store.recordCreated(
      client,
      {
        id: WorktreeId.parse("wt-bbbbbb"),
        description: EntityDescription.parse("Beta wt"),
        repo: "/srv/beta",
        path: "/srv/worktrees/wt-bbbbbb",
        branch: "wt-bbbbbb",
        base: "main",
        baseSha: SHA_1,
      },
      { id: recordId("r2"), at: timestamp(1001), seq: seq(2) },
      RootId.parse(ROOT_B),
    );

    const surface = createGitSurface({ store });

    // Unrelated commit produces [].
    const unrelated: Commit = {
      seq: 3,
      records: [makeRecord("task.created", { id: "task-111111" }, 3)],
    };
    expect(surface.rootsSource.affected(unrelated)).toEqual([]);
    expect(surface.worktreesSource.affected(unrelated)).toEqual([]);

    // git.root.updated invalidates ONLY ROOT_A and ROOT_A's worktree, not ROOT_B / wt-bbbbbb.
    const rootUpdated: Commit = {
      seq: 4,
      records: [makeRecord(GitRootUpdated.name, { id: ROOT_A, rev: 2, source: "config" }, 4)],
    };
    expect(surface.rootsSource.affected(rootUpdated)).toEqual([{ kind: "keys", keys: [ROOT_A] }]);
    expect(surface.worktreesSource.affected(rootUpdated)).toEqual([{ kind: "keys", keys: ["wt-aaaaaa"] }]);

    // git.head.moved & git.remote.updated invalidate ONLY affected worktree and its owning root.
    const headMoved: Commit = {
      seq: 5,
      records: [makeRecord(HeadMoved.name, { worktree: "wt-bbbbbb", repo: "/srv/beta", head: SHA_2 }, 5)],
    };
    expect(surface.worktreesSource.affected(headMoved)).toEqual([{ kind: "keys", keys: ["wt-bbbbbb"] }]);
    expect(surface.rootsSource.affected(headMoved)).toEqual([{ kind: "keys", keys: [ROOT_B] }]);

    const remoteUpdated: Commit = {
      seq: 6,
      records: [makeRecord(RemoteUpdated.name, { worktree: "wt-aaaaaa", repo: "/srv/alpha" }, 6)],
    };
    expect(surface.worktreesSource.affected(remoteUpdated)).toEqual([{ kind: "keys", keys: ["wt-aaaaaa"] }]);
    expect(surface.rootsSource.affected(remoteUpdated)).toEqual([{ kind: "keys", keys: [ROOT_A] }]);

    // git.worktree.pinned / created / removed invalidate ONLY the specific worktree id.
    const pinned: Commit = {
      seq: 7,
      records: [makeRecord(WorktreePinned.name, { id: "wt-aaaaaa", holder: "h", owner: "host" }, 7)],
    };
    expect(surface.worktreesSource.affected(pinned)).toEqual([{ kind: "keys", keys: ["wt-aaaaaa"] }]);
    expect(surface.rootsSource.affected(pinned)).toEqual([{ kind: "keys", keys: [ROOT_A] }]);

    const removed: Commit = {
      seq: 8,
      records: [makeRecord(WorktreeRemoved.name, { id: "wt-bbbbbb", forced: false }, 8)],
    };
    expect(surface.worktreesSource.affected(removed)).toEqual([{ kind: "keys", keys: ["wt-bbbbbb"] }]);
    expect(surface.rootsSource.affected(removed)).toEqual([{ kind: "keys", keys: [ROOT_B] }]);

    // Lookup omits removed worktrees.
    store.recordRemoved(client, "wt-bbbbbb");
    const lookupRes = surface.worktreesSource.lookup(["wt-aaaaaa", "wt-bbbbbb"], { seq: 9, at: 9000 }) as {
      rows: readonly { id: string }[];
    };
    expect(lookupRes.rows.map((r) => r.id)).toEqual(["wt-aaaaaa"]);

    // git.root.registered invalidates the registered root id.
    const registered: Commit = {
      seq: 10,
      records: [makeRecord(GitRootRegistered.name, { id: ROOT_B, rev: 1, source: "action" }, 10)],
    };
    expect(surface.rootsSource.affected(registered)).toEqual([{ kind: "keys", keys: [ROOT_B] }]);

    const created: Commit = {
      seq: 11,
      records: [makeRecord(WorktreeCreated.name, { id: "wt-aaaaaa", repo: "/srv/alpha" }, 11)],
    };
    expect(surface.worktreesSource.affected(created)).toEqual([{ kind: "keys", keys: ["wt-aaaaaa"] }]);
  });

  test("UI_MODULE manifest screen IDs and entry match UiModuleBundle", () => {
    const mod = gitUiModule();
    expect(mod.id).toBe("git");
    expect(existsSync(mod.entry)).toBe(true);
    expect(gitUiBundle.id).toBe("git");
    expect(mod.screens.map((s) => s.id).sort()).toEqual(Object.keys(gitUiBundle.screens).sort());
    expect(mod.screens[0]?.id).toBe("git.workspace");
    expect(mod.screens[0]?.layouts).toEqual(["full", "pane"]);
  });
});
