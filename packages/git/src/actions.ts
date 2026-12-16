/**
 * The actions of the git module, as typed references.
 *
 * The module's factory builds its real actions from the same references, so the schemas here are
 * the ones the host checks against. `WorktreeOption` is what `session.start` and `ask()` take as
 * `worktree`: the sugar that makes a worktree and starts the session in it.
 */

import { z } from "zod";

import { EntityDescription, IdText, SessionRefSchema, actionRef, isCallTarget } from "@niwa-labs/core";

import {
  CommitId,
  RemovalMatch,
  RootBase,
  RootId,
  RootLocal,
  RootName,
  RootRecord,
  RootRemote,
  RootRev,
  Worktree,
  WorktreeCleanupPolicy,
  WorktreeId,
  WorktreePinHolder,
  WorktreeRemote,
  WorktreeSandboxGrants,
} from "./record-types.ts";

/** What a worktree is made from for `session.start`, `session()` and `ask()`: `true`, or the parts to choose. */
export const WorktreeOption = z.union([
  z.literal(true),
  z.strictObject({
    /** The repository: any directory inside it. Default: the session's cwd, else the host's directory. */
    repo: z.string().min(1).optional(),
    /** The branch or commit to start from. Default: the repository's current branch (its commit when HEAD is detached). */
    base: z.string().min(1).optional(),
    description: EntityDescription.optional(),
  }),
]);
export type WorktreeOption = z.infer<typeof WorktreeOption>;
export type WorktreeOptionGiven = z.input<typeof WorktreeOption>;

/** The worktree a session runs in, as `session.start` answers it. */
export const SessionWorktree = Worktree.pick({ id: true, path: true, branch: true });
export type SessionWorktree = z.infer<typeof SessionWorktree>;

/** A created worktree together with optional resolved plain sandbox read/write path grants. */
export const CreatedWorktree = Worktree.extend({
  /** Plain sandbox path grants resolved from the checkout's verified Git metadata; included only when `includeSandbox: true`. */
  sandbox: WorktreeSandboxGrants.optional(),
  /** Present and `true` when the worktree holds one or more active durable pins. */
  pinned: z.literal(true).optional(),
});
export type CreatedWorktree = z.infer<typeof CreatedWorktree>;

export const gitWorktreeCreate = actionRef("git.worktree.create", {
  description:
    "Create an isolated Git worktree and branch managed by Niwa, copying .worktreeinclude files. Pass includeSandbox for sandbox path rules, or holder to pin atomically on creation.",
  input: z.strictObject({
    repo: z.string().min(1).describe("Path to local Git repository or subdirectory"),
    base: z.string().min(1).optional().describe("Starting branch or commit (defaults to current branch/HEAD)"),
    description: EntityDescription.describe("One-line purpose summary (3-60 chars)"),
    includeSandbox: z.boolean().optional().describe("Include resolved .git read/write sandbox paths"),
    holder: WorktreePinHolder.optional().describe("Durable pin holder key acquired atomically on creation"),
  }),
  output: CreatedWorktree,
});

/** Where a worktree in the list stands: as recorded, its directory gone, or a directory with no record. */
export const WorktreeState = z.enum(["ok", "missing", "orphan"]);
export type WorktreeState = z.infer<typeof WorktreeState>;

/** Filter states accepted by `git.worktree.list`. */
export const WorktreeStateFilter = z.enum(["ok", "missing", "orphan", "clean", "dirty", "gone"]);
export type WorktreeStateFilter = z.infer<typeof WorktreeStateFilter>;

/** One worktree summary item returned by `git.worktree.list` (`branch` omitted when equal to `id`). */
export const WorktreeListItem = z.object({
  id: WorktreeId,
  description: EntityDescription,
  state: WorktreeState,
  path: z.string().min(1),
  /** Branch name when different from `id` (`branch ?? id`). */
  branch: z.string().min(1).optional(),
  repo: z.string().min(1).optional(),
  base: z.string().min(1).optional(),
  /** Days since it was made; absent for an orphan. */
  ageDays: z.number().nonnegative().optional(),
  /** Uncommitted changes or untracked files; absent for an orphan or missing directory. */
  dirty: z.boolean().optional(),
  aheadOfBase: z.number().int().nonnegative().optional(),
  /** The commit its head is on now; absent for an orphan and a worktree whose directory is gone. */
  head: CommitId.optional(),
  /** The verified remote of its base; absent when none is. */
  remote: WorktreeRemote.optional(),
  /** Present and `true` when one or more durable holder pins protect this worktree from automated removal. */
  pinned: z.literal(true).optional(),
});
export type WorktreeListItem = z.infer<typeof WorktreeListItem>;

export const gitWorktreeList = actionRef("git.worktree.list", {
  description:
    "List managed Git worktrees with branch, head, dirty/ahead status, age in days, and verified remote (default limit 20; filter by repo or state).",
  input: z.object({
    repo: z.string().min(1).optional().describe("Filter by source repository path"),
    state: WorktreeStateFilter.optional().describe("Filter by worktree state (e.g. \"ok\", \"missing\", \"orphan\")"),
    limit: z.number().int().min(1).max(100).optional().describe("Max worktrees per page (default 20, max 100)"),
    cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    items: z.array(WorktreeListItem),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

/** One worktree as `git.worktree.get` shows it: as made, and how it stands now. */
export const WorktreeEntity = Worktree.extend({
  /** Uncommitted changes or untracked files (ignored files do not count). */
  dirty: z.boolean(),
  /** The commits on its branch that its base does not have. */
  aheadOfBase: z.number().int().nonnegative(),
  /** The commit its head is on now; absent when its directory is gone. */
  head: CommitId.optional(),
  /** The verified remote of its base; absent when none is. */
  remote: WorktreeRemote.optional(),
  /** Plain sandbox path grants resolved from the checkout's verified Git metadata; included only when `includeSandbox: true`. */
  sandbox: WorktreeSandboxGrants.optional(),
  /** Present and `true` when one or more durable holder pins protect this worktree from automated removal. */
  pinned: z.literal(true).optional(),
  /** Count of active durable holder pins; present when pinned. */
  pinCount: z.number().int().positive().optional(),
});
export type WorktreeEntity = z.infer<typeof WorktreeEntity>;

export const gitWorktreeGet = actionRef("git.worktree.get", {
  description:
    "Read one managed Git worktree's status, base, head, dirty/ahead state, and verified remote by id or fragment. Pass includeSandbox for sandbox paths.",
  input: z.object({
    id: IdText.describe("Worktree id (wt-...) or unique fragment"),
    includeSandbox: z.boolean().optional().describe("Include resolved .git read/write sandbox paths"),
  }),
  output: WorktreeEntity,
});

export const WorktreePinResult = z.strictObject({
  id: WorktreeId,
  holder: WorktreePinHolder,
  pinned: z.literal(true),
  pinCount: z.number().int().positive(),
});
export type WorktreePinResult = z.infer<typeof WorktreePinResult>;

export const WorktreeUnpinResult = z.strictObject({
  id: WorktreeId,
  holder: WorktreePinHolder,
  unpinned: z.boolean(),
  pinCount: z.number().int().nonnegative(),
});
export type WorktreeUnpinResult = z.infer<typeof WorktreeUnpinResult>;

export const gitWorktreePin = actionRef("git.worktree.pin", {
  description:
    "Pin a managed Git worktree under a durable holder key so automated cleanup and unforced removal refuse to delete it.",
  input: z.strictObject({
    id: IdText.describe("Worktree id (wt-...) or unique fragment"),
    holder: WorktreePinHolder.describe("Durable holder key owning this pin"),
  }),
  output: WorktreePinResult,
  target: (input) => input.id,
});

export const gitWorktreeUnpin = actionRef("git.worktree.unpin", {
  description:
    "Release a durable holder pin from a managed Git worktree. Automated removal stays blocked until all holders unpin.",
  input: z.strictObject({
    id: IdText.describe("Worktree id (wt-...) or unique fragment"),
    holder: WorktreePinHolder.describe("Durable holder key to release"),
  }),
  output: WorktreeUnpinResult,
  target: (input) => input.id,
});

export const gitWorktreeRemove = actionRef("git.worktree.remove", {
  description:
    "Remove a clean, merged, unpinned Git worktree and its branch. Refuses dirty, unmerged, or pinned checkouts unless force=true; pass onlyIf for guarded cleanup.",
  input: z
    .strictObject({
      id: z.string().min(1).describe("Worktree id (wt-...) to remove"),
      force: z.boolean().optional().describe("Remove dirty, ahead-of-base, or orphan worktrees"),
      onlyIf: RemovalMatch.optional().describe("Guarded match ({repo, path, branch, head, project}) retaining branch"),
    })
    .refine((input) => input.force !== true || input.onlyIf === undefined, {
      message: "onlyIf cannot be combined with force",
    }),
  output: z.object({ id: z.string().min(1), removed: z.boolean() }),
});

export const WorktreeCleanupResult = z.strictObject({
  id: WorktreeId,
  policy: WorktreeCleanupPolicy,
  removed: z.boolean(),
  unpinned: z.boolean().optional(),
  retainedReason: z.string().min(1).optional(),
});
export type WorktreeCleanupResult = z.infer<typeof WorktreeCleanupResult>;

export const gitWorktreeCleanup = actionRef("git.worktree.cleanup", {
  description:
    "Clean up a managed Git worktree using policy (\"on-land\" default, \"always\", or \"keep\"), optionally releasing a holder pin and retaining dirty, unlanded, mismatched, or still-pinned checkouts.",
  input: z.strictObject({
    id: IdText.describe("Worktree id (wt-...) or unique fragment"),
    policy: WorktreeCleanupPolicy.optional().describe("Cleanup policy (\"on-land\" default, \"always\", or \"keep\")"),
    landed: z.boolean().optional().describe("Confirm commits ahead of base are landed/merged upstream"),
    expectedHead: CommitId.optional().describe("Expected HEAD commit sha guard"),
    holder: WorktreePinHolder.optional().describe("Durable pin holder key to release during cleanup"),
    unpinOnRetain: z
      .boolean()
      .optional()
      .describe("Also release holder pin when retaining under on-land policy (default false)"),
  }),
  output: WorktreeCleanupResult,
  target: (input) => input.id,
});

export const gitHeadObserve = actionRef("git.head.observe", {
  description:
    "Check managed worktrees for head commit or remote changes and record movements (default 20 moved entries; pass cursor for more).",
  input: z.strictObject({
    worktree: z.string().min(1).optional().describe("Specific worktree id (omit to check all managed worktrees)"),
    session: SessionRefSchema.optional().describe("Session attribution as \"<harness> <native>\""),
    limit: z.number().int().min(1).max(100).optional().describe("Max moved entries per page (default 20, max 100)"),
    cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor for stored movement receipt"),
  }),
  output: z.object({
    movedCount: z.number().int().nonnegative(),
    moved: z.array(z.object({ worktree: WorktreeId, head: CommitId })),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const gitCleanupConfig = actionRef("git.cleanup.config", {
  description: "How the built-in cleanup of old worktrees is set: how many days a worktree is kept before it may be removed.",
  input: z.object({}),
  output: z.object({ days: z.number().int().min(0) }),
  internal: true,
});

/** Encode an absolute path as a safe grant call target without touching the filesystem. */
export function rootPathTarget(path: string): string | undefined {
  const normalized = path.replaceAll("\\", "/");
  const isPosix = normalized.startsWith("/");
  const rawSegments = normalized.split("/");
  const segments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") return undefined;
    segments.push(segment);
  }
  if (segments.length === 0) return undefined;
  const escaped = (char: string): string =>
    [...new TextEncoder().encode(char)]
      .map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`)
      .join("");
  const joined = `${isPosix ? "/" : ""}${segments.join("/")}`.replace(/[\s*@:{}%]/g, escaped);
  return isCallTarget(joined) ? joined : undefined;
}

/** Input to explicitly register a local main Git checkout as a root project. */
export const RootRegisterInput = z.strictObject({
  local: RootLocal,
  name: RootName.optional(),
  remote: RootRemote.optional(),
  base: RootBase.optional(),
});
export type RootRegisterInput = z.input<typeof RootRegisterInput>;

/** Declarative list of config-managed root checkouts accepted by `git({ roots })`. */
export const RootsConfig = z.array(RootRegisterInput);
export type RootsConfig = z.input<typeof RootsConfig>;

/** Registered root checkout together with its canonical local path and managed worktrees directory. */
export const RootItem = z.strictObject({
  root: RootRecord,
  local: RootLocal,
  worktreesRoot: RootLocal,
});
export type RootItem = z.infer<typeof RootItem>;

/** Pagination input for listing active registered root checkouts. */
export const RootPageInput = z.strictObject({
  limit: z.int().min(1).max(100).default(50),
  cursor: RootId.optional(),
});

/** Lookup input identifying one registered root checkout by ID. */
export const RootByIdInput = z.strictObject({
  id: RootId,
});

/** Revision-pinned input identifying one registered root checkout by `(id, rev)`. */
export const RootPinInput = z.strictObject({
  id: RootId,
  rev: RootRev,
});

export const gitRootRegister = actionRef("git.root.register", {
  description:
    "Explicitly register a verified local main Git checkout with its remote and base branch (no directory scanning).",
  input: RootRegisterInput,
  output: RootItem,
  target: (input) => rootPathTarget(input.local),
});

export const gitRootList = actionRef("git.root.list", {
  description:
    "List active registered root checkouts from SQLite in ascending ID order without filesystem or Git access.",
  input: RootPageInput,
  output: z.strictObject({
    items: z.array(RootRecord).max(100),
    nextCursor: RootId.nullable(),
  }),
});

export const gitRootGet = actionRef("git.root.get", {
  description:
    "Read one active registered root checkout binding and local paths from SQLite without filesystem or Git access.",
  input: RootByIdInput,
  output: RootItem,
  target: (input) => input.id,
});

export const gitRootResolve = actionRef("git.root.resolve", {
  description:
    "Re-verify one pinned active root checkout against live local Git state without mutating the registry.",
  input: RootPinInput,
  output: RootItem,
  target: (input) => input.id,
});

export const gitRootUnregister = actionRef("git.root.unregister", {
  description:
    "Tombstone an action-owned root checkout registration by pinned revision without touching Git files or worktrees.",
  input: RootPinInput,
  output: z.strictObject({
    id: RootId,
    rev: RootRev,
    removed: z.literal(true),
  }),
  target: (input) => input.id,
});

export const gitRootMatch = actionRef("git.root.match", {
  description:
    "Match a normalized absolute cwd against active registered roots and active child worktree paths in SQLite only.",
  input: z.strictObject({
    cwd: RootLocal,
  }),
  output: z.strictObject({
    root: RootRecord.nullable(),
    worktree: z.string().min(1).nullable(),
  }),
});
