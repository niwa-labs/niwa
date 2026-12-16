/**
 * The records of the git module: a worktree was made, a worktree was removed, the head of a worktree moved.
 *
 * A worktree is a checkout of a repository on a branch of its own, in a directory niwa keeps
 * (`<home>/worktrees/<id>`), so an agent works beside the owner's checkout and not in it. The records
 * hold where the worktree is and what it was made from, never the content of a file.
 */

import { EntityDescription, SessionRefSchema, idSchema, record } from "@niwa-labs/core";
import type { Id } from "@niwa-labs/core";
import { z } from "zod";

/** The id of a worktree: `wt-3fa9c2`. Niwa issues it; the branch of the worktree has the same name. */
export const WorktreeId = idSchema("worktree");
export type WorktreeId = Id<"worktree">;

/** The id of a registered root checkout: `root-<32 lowercase hex>`. */
export const RootId = z.string().regex(/^root-[0-9a-f]{32}$/);
export type RootId = z.infer<typeof RootId>;

/** Monotonically increasing positive revision number for a registered root checkout. */
export const RootRev = z.int().positive();

/** Canonical absolute local path for a root checkout, working directory, or worktrees store. */
export const RootLocal = z
  .string()
  .min(2)
  .max(4096)
  .regex(/^(?:\/|[a-zA-Z]:[\\/])/)
  .refine((v) => !/[\x00-\x1f]/.test(v));

/** Human-readable unique (case-insensitive) name of a registered root checkout. */
export const RootName = z
  .string()
  .trim()
  .min(1)
  .max(48)
  .regex(/^[^/\\\x00-\x1f]+$/);

/** Local base branch name verified for a registered root checkout. */
export const RootBase = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^\s\x00-\x1f]+$/);

/** Normalized server remote pair `{ host, path }` without credentials or `.git` suffix. */
export const RootRemote = z.strictObject({
  host: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^\s/@\\]+$/),
  path: z
    .string()
    .min(1)
    .max(1024)
    .regex(/^[^\s/\\]+(?:\/[^\s/\\]+)*$/),
});
export type RootRemote = z.infer<typeof RootRemote>;

/** Ownership source of a registered root checkout. */
export const RootSource = z.enum(["action", "config"]);
export type RootSource = z.infer<typeof RootSource>;

/** Public representation of a registered root checkout without local filesystem paths. */
export const RootRecord = z.strictObject({
  id: RootId,
  rev: RootRev,
  name: RootName,
  remote: RootRemote.nullable(),
  base: RootBase,
  source: RootSource,
});
export type RootRecord = z.infer<typeof RootRecord>;

/** Journal payload emitted when a root checkout is registered, updated, or unregistered. */
export const RootEventPayload = z.strictObject({
  id: RootId,
  rev: RootRev,
  source: RootSource,
});
export type RootEventPayload = z.infer<typeof RootEventPayload>;

/** A root checkout was explicitly registered. */
export const GitRootRegistered = record("git.root.registered", RootEventPayload);

/** A config-managed root checkout updated its name or base branch while keeping its identity. */
export const GitRootUpdated = record("git.root.updated", RootEventPayload);

/** A root checkout registration was removed (tombstoned without touching Git files). */
export const GitRootUnregistered = record("git.root.unregistered", RootEventPayload);

/** A full commit id. */
export const CommitId = z.string().regex(/^[0-9a-f]{40,64}$/, "a full commit id");

/** A worktree as it was made. */
export const Worktree = z.object({
  /** The id, which is also the name of its branch and of its directory. */
  id: WorktreeId,
  /** A few words a list shows. */
  description: EntityDescription,
  /** The top of the repository the worktree was made from. */
  repo: z.string().min(1),
  /** The directory of the worktree. */
  path: z.string().min(1),
  /** The branch the worktree is on: the id. */
  branch: z.string().min(1),
  /** What the worktree was made from: a branch name, or a commit when the repository's HEAD was detached. */
  base: z.string().min(1),
  /** The commit `base` named when the worktree was made. */
  baseSha: CommitId,
});
export type Worktree = z.infer<typeof Worktree>;

/** Durable holder key identifying one independent pin on a managed worktree. */
export const WorktreePinHolder = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((v) => !/[\x00-\x1f]/.test(v), "a worktree pin holder must not contain control characters");
export type WorktreePinHolder = z.infer<typeof WorktreePinHolder>;

/** Shared cleanup policy for a managed worktree at workflow or mission completion. */
export const WorktreeCleanupPolicy = z.enum(["on-land", "always", "keep"]);
export type WorktreeCleanupPolicy = z.infer<typeof WorktreeCleanupPolicy>;

/**
 * What a worktree is going to be made from, written before its checkout is: a create cut off after the checkout
 * and made again takes the checkout it made from the same repository, base commit, branch and directory, not from
 * what the base is by then. The id of the worktree is issued from this record.
 */
export const WorktreeReserved = record(
  "git.worktree.reserved",
  Worktree.extend({
    /** The checkout asked for, when it differs from the repository that owns it. */
    source: z.string().min(1).optional(),
    /** The active registered root checkout that owned the canonical repository when reserved. */
    rootId: RootId.optional(),
    /** Optional durable holder key pinned atomically as part of managed creation. */
    holder: WorktreePinHolder.optional(),
  }),
);

/** A worktree was made. */
export const WorktreeCreated = record("git.worktree.created", Worktree);

export const WorktreeCoordinates = Worktree.pick({id: true, path: true, repo: true});

/** Plain serializable read/write path grants needed by a sandboxed process in a Git worktree. */
export const WorktreeSandboxGrants = z.strictObject({
  read: z.array(z.string().min(1)),
  write: z.array(z.string().min(1)),
});
export type WorktreeSandboxGrants = z.infer<typeof WorktreeSandboxGrants>;

/** The git plugin attests the checkout as the host before publishing its creation. */
export const CheckoutVerified = record("git.worktree.verified", WorktreeCoordinates.extend({
  creation: z.string().min(1),
  directories: z.array(z.string()).length(3),
}));

/** The exact registered checkout and project expected by an automated cleanup. */
export const RemovalMatch = Worktree.pick({ repo: true, path: true, branch: true }).extend({
  head: CommitId,
  project: z.strictObject({ host: z.string().min(1), path: z.string().min(1) }),
}).strict();
export type RemovalMatch = z.infer<typeof RemovalMatch>;

/** A removal was authorized against a particular checkout before invoking Git. */
export const WorktreeRemovalClaimed = record(
  "git.worktree.removal.claimed",
  z.object({ id: WorktreeId, onlyIf: RemovalMatch }),
);

/** A managed checkout was removed. Ordinary removal deletes the branch as well. */
export const WorktreeRemoved = record(
  "git.worktree.removed",
  z.object({
    id: WorktreeId,
    /** Whether it was removed past a refusal (dirty, ahead of its base). */
    forced: z.boolean(),
    branchKept: z.literal(true).optional(),
  }),
);

/**
 * The head of a worktree is on another commit than the last one recorded for it (its base commit, at first): work
 * was committed, or the checkout moved. It names the session whose turn ended when it was seen, when that is who
 * moved it; without one, the record is of whoever wrote it (the run that looked).
 */
export const HeadMoved = record(
  "git.head.moved",
  z.object({
    worktree: WorktreeId,
    /** The top of the repository the worktree was made from. */
    repo: z.string().min(1),
    /** The directory of the worktree. */
    path: z.string().min(1),
    /** The branch the head is on; absent when it is detached. */
    branch: z.string().min(1).optional(),
    head: CommitId,
    /** The commit recorded for it before. */
    previous: CommitId,
    /** The session, as `<harness> <native>`, whose turn ended in the worktree when the head was seen to move. */
    session: SessionRefSchema.optional(),
  }),
);

/**
 * The remote a worktree's work goes to, as the repository's own configuration says it: the remote a push of its
 * base goes to. It is shown only when it is verified: the remote is configured, its fetch and push URLs name the
 * same project, and that project is on a server (`host`, lower case, no port) at a path of at least a group and a
 * name, without `.git`. A remote on this machine, or one that pushes elsewhere, is not shown.
 */
export const WorktreeRemote = z.object({
  /** The name of the remote in the repository. */
  name: z.string().min(1),
  host: z.string().min(1),
  path: z.string().min(1),
});
export type WorktreeRemote = z.infer<typeof WorktreeRemote>;

/**
 * The verified remote of a worktree is another than the last one recorded for it (none, at first): it was set, it
 * changed, or it is gone or no longer verifies. The project it names is by path; which project that is on the
 * server is for the module that talks to the server.
 */
export const RemoteUpdated = record(
  "git.remote.updated",
  z.object({
    worktree: WorktreeId,
    /** The top of the repository the worktree was made from. */
    repo: z.string().min(1),
    /** The remote now; absent when there is none that verifies. */
    remote: WorktreeRemote.optional(),
  }),
);

/** A durable holder pinned a managed worktree against automated removal. */
export const WorktreePinned = record(
  "git.worktree.pinned",
  z.strictObject({
    id: WorktreeId,
    holder: WorktreePinHolder,
    owner: z.string().min(1),
  }),
);

/** A durable holder released its pin on a managed worktree. */
export const WorktreeUnpinned = record(
  "git.worktree.unpinned",
  z.strictObject({
    id: WorktreeId,
    holder: WorktreePinHolder,
    owner: z.string().min(1),
  }),
);

/** Every record type of the git module. */
export const GIT_TYPES = [
  WorktreeReserved,
  CheckoutVerified,
  WorktreeCreated,
  WorktreePinned,
  WorktreeUnpinned,
  WorktreeRemovalClaimed,
  WorktreeRemoved,
  HeadMoved,
  RemoteUpdated,
  GitRootRegistered,
  GitRootUpdated,
  GitRootUnregistered,
] as const;
