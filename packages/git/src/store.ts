/**
 * Indexed Drizzle ORM persistence for `@niwa-labs/git`.
 *
 * Replaces O(N) `since(seq(0))` folds over worktrees, heads, remotes, and `session.started`
 * with indexed SQLite tables (`git_worktrees` and `git_session_cwds`).
 */

import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, ne } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

import {
  ID_HASH_MAX,
  ID_HASH_MIN,
  ID_PREFIXES,
  UnknownId,
  issueId,
  resolveId,
} from "@niwa-labs/core";
import type { IssuedId, RecordId, StoredRecord } from "@niwa-labs/core";
import { shortIdCondition } from "@niwa-labs/plugin";
import type { DrizzleDb, PluginDb, PluginMigration } from "@niwa-labs/plugin";

import { WorktreeId, WorktreeReserved } from "./record-types.ts";
import type { Worktree, WorktreeRemote } from "./record-types.ts";

/** Drizzle table holding managed git worktrees, their last observed head, and verified remote. */
export const gitWorktreesTable = sqliteTable(
  "git_worktrees",
  {
    id: text("id").primaryKey(),
    seedRecordId: text("seed_record_id").notNull(),
    status: text("status").notNull(),
    description: text("description").notNull(),
    repo: text("repo").notNull(),
    path: text("path").notNull(),
    branch: text("branch").notNull(),
    base: text("base").notNull(),
    baseSha: text("base_sha").notNull(),
    createdAt: integer("created_at").notNull().default(0),
    createdSeq: integer("created_seq").notNull().default(0),
    lastHead: text("last_head"),
    lastRemoteJson: text("last_remote_json"),
  },
  (table) => [
    index("idx_git_worktrees_status").on(table.status, table.createdSeq),
    index("idx_git_worktrees_seed_record_id").on(table.seedRecordId),
    index("idx_git_worktrees_path").on(table.path),
  ],
);

/** Drizzle table indexing active session working directories without scanning `session.started`. */
export const gitSessionCwdsTable = sqliteTable("git_session_cwds", {
  session: text("session").primaryKey(),
  cwd: text("cwd").notNull(),
});

/** Additive migrations owned by `@niwa-labs/git`. */
export const GIT_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_git_tables",
    sql: `
CREATE TABLE IF NOT EXISTS git_worktrees (
  id               TEXT    PRIMARY KEY,
  seed_record_id   TEXT    NOT NULL,
  status           TEXT    NOT NULL,
  description      TEXT    NOT NULL,
  repo             TEXT    NOT NULL,
  path             TEXT    NOT NULL,
  branch           TEXT    NOT NULL,
  base             TEXT    NOT NULL,
  base_sha         TEXT    NOT NULL,
  created_at       INTEGER NOT NULL DEFAULT 0,
  created_seq      INTEGER NOT NULL DEFAULT 0,
  last_head        TEXT,
  last_remote_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_git_worktrees_status ON git_worktrees(status, created_seq);
CREATE INDEX IF NOT EXISTS idx_git_worktrees_seed_record_id ON git_worktrees(seed_record_id);
CREATE INDEX IF NOT EXISTS idx_git_worktrees_path ON git_worktrees(path);

CREATE TABLE IF NOT EXISTS git_session_cwds (
  session TEXT PRIMARY KEY,
  cwd     TEXT NOT NULL
);
`,
  },
];

type WorktreeRow = typeof gitWorktreesTable.$inferSelect;

/** Materialized worktree state as the git actions read it. */
export interface WorktreeEntry {
  readonly worktree: Worktree;
  readonly at: number;
  readonly createdSeq: number;
  readonly removed: boolean;
  readonly lastHead?: string;
  readonly lastRemote?: WorktreeRemote;
}

function candidateWorktreeIds(seed: RecordId): string[] {
  const hash = createHash("sha256").update(`worktree\0${seed}`).digest("hex");
  const out: string[] = [];
  for (let len = ID_HASH_MIN; len <= ID_HASH_MAX; len += 1) {
    out.push(`${ID_PREFIXES.worktree}-${hash.slice(0, len)}`);
  }
  return out;
}

function decodeEntry(row: WorktreeRow): WorktreeEntry {
  const worktree: Worktree = {
    id: WorktreeId.parse(row.id),
    description: row.description as Worktree["description"],
    repo: row.repo,
    path: row.path,
    branch: row.branch,
    base: row.base,
    baseSha: row.baseSha as Worktree["baseSha"],
  };
  return {
    worktree,
    at: row.createdAt,
    createdSeq: row.createdSeq,
    removed: row.status === "removed",
    ...(row.lastHead === null ? {} : { lastHead: row.lastHead }),
    ...(row.lastRemoteJson === null ? {} : { lastRemote: JSON.parse(row.lastRemoteJson) as WorktreeRemote }),
  };
}

/** Indexed Drizzle-backed store for managed worktrees and session working directories. */
export class GitStore {
  constructor(private readonly db: PluginDb) {}

  /** Issue a deterministic `wt-...` id for a seed record using indexed lookups. */
  issueId(seed: RecordId): WorktreeId {
    if (!this.db.open) return issueId("worktree", seed, []);
    const client = this.db.client;
    const existing = client
      .select({ id: gitWorktreesTable.id })
      .from(gitWorktreesTable)
      .where(eq(gitWorktreesTable.seedRecordId, seed))
      .limit(1)
      .get();
    if (existing !== undefined) return WorktreeId.parse(existing.id);

    const candidates = candidateWorktreeIds(seed);
    const taken = client
      .select({ id: gitWorktreesTable.id, seed: gitWorktreesTable.seedRecordId })
      .from(gitWorktreesTable)
      .where(inArray(gitWorktreesTable.id, candidates))
      .all() as IssuedId[];
    return issueId("worktree", seed, taken);
  }

  /** Resolve a worktree id, unique prefix, or unique suffix; returns undefined when none matches. */
  resolveId(text: string): WorktreeId | undefined {
    if (!this.db.open) return undefined;
    const exact = this.db.client
      .select({ id: gitWorktreesTable.id })
      .from(gitWorktreesTable)
      .where(eq(gitWorktreesTable.id, text))
      .get();
    if (exact !== undefined) return WorktreeId.parse(exact.id);

    const cond = shortIdCondition(gitWorktreesTable.id, text);
    const base = this.db.client.select({ id: gitWorktreesTable.id }).from(gitWorktreesTable);
    const ids = (cond === undefined ? base : base.where(cond))
      .orderBy(asc(gitWorktreesTable.createdSeq), asc(gitWorktreesTable.id))
      .all()
      .map((row) => row.id);
    const matched = resolveId(text, ids, "worktree");
    return matched === undefined ? undefined : WorktreeId.parse(matched);
  }

  /** Resolve a worktree id or throw `UnknownId` / `AmbiguousId`. */
  requireId(text: string): WorktreeId {
    const id = this.resolveId(text);
    if (id === undefined) throw new UnknownId(text, "worktree");
    return id;
  }

  /** Lookup one created (active or removed) worktree by id; reserved-only rows return undefined. */
  get(id: string): WorktreeEntry | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client
      .select()
      .from(gitWorktreesTable)
      .where(and(eq(gitWorktreesTable.id, id), ne(gitWorktreesTable.status, "reserved")))
      .get();
    return row === undefined ? undefined : decodeEntry(row);
  }

  /** List all active (non-removed, created) worktrees in creation order. */
  live(): WorktreeEntry[] {
    if (!this.db.open) return [];
    return this.db.client
      .select()
      .from(gitWorktreesTable)
      .where(eq(gitWorktreesTable.status, "active"))
      .orderBy(asc(gitWorktreesTable.createdSeq), asc(gitWorktreesTable.id))
      .all()
      .map(decodeEntry);
  }

  /** List active worktrees newest first for paginated listing. */
  liveNewestFirst(): WorktreeEntry[] {
    if (!this.db.open) return [];
    return this.db.client
      .select()
      .from(gitWorktreesTable)
      .where(eq(gitWorktreesTable.status, "active"))
      .orderBy(desc(gitWorktreesTable.createdSeq), desc(gitWorktreesTable.id))
      .all()
      .map(decodeEntry);
  }

  /** O(1) lookup of the working directory a session was started in. */
  sessionCwd(session: string): string | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client
      .select({ cwd: gitSessionCwdsTable.cwd })
      .from(gitSessionCwdsTable)
      .where(eq(gitSessionCwdsTable.session, session))
      .get();
    return row?.cwd;
  }

  /** Direct write helpers for atomic action transactions. */
  recordReserved(client: DrizzleDb, d: ReturnType<typeof WorktreeReserved.schema.parse>, record: Pick<StoredRecord, "id" | "at" | "seq">): void {
    client
      .insert(gitWorktreesTable)
      .values({
        id: d.id,
        seedRecordId: record.id,
        status: "reserved",
        description: d.description,
        repo: d.repo,
        path: d.path,
        branch: d.branch,
        base: d.base,
        baseSha: d.baseSha,
        createdAt: record.at,
        createdSeq: record.seq,
        lastHead: null,
        lastRemoteJson: null,
      })
      .onConflictDoNothing({ target: gitWorktreesTable.id })
      .run();
  }

  recordCreated(client: DrizzleDb, d: Worktree, record: Pick<StoredRecord, "id" | "at" | "seq">): void {
    client
      .insert(gitWorktreesTable)
      .values({
        id: d.id,
        seedRecordId: record.id,
        status: "active",
        description: d.description,
        repo: d.repo,
        path: d.path,
        branch: d.branch,
        base: d.base,
        baseSha: d.baseSha,
        createdAt: record.at,
        createdSeq: record.seq,
        lastHead: null,
        lastRemoteJson: null,
      })
      .onConflictDoUpdate({
        target: gitWorktreesTable.id,
        set: {
          status: "active",
          description: d.description,
          repo: d.repo,
          path: d.path,
          branch: d.branch,
          base: d.base,
          baseSha: d.baseSha,
          createdAt: record.at,
          createdSeq: record.seq,
        },
      })
      .run();
  }

  recordRemoved(client: DrizzleDb, id: string): void {
    client
      .update(gitWorktreesTable)
      .set({ status: "removed" })
      .where(and(eq(gitWorktreesTable.id, id), ne(gitWorktreesTable.status, "reserved")))
      .run();
  }

  recordHead(client: DrizzleDb, worktree: string, head: string): void {
    client
      .update(gitWorktreesTable)
      .set({ lastHead: head })
      .where(eq(gitWorktreesTable.id, worktree))
      .run();
  }

  recordRemote(client: DrizzleDb, worktree: string, remote: WorktreeRemote | undefined): void {
    client
      .update(gitWorktreesTable)
      .set({ lastRemoteJson: remote === undefined ? null : JSON.stringify(remote) })
      .where(eq(gitWorktreesTable.id, worktree))
      .run();
  }

  /** Record a session's working directory from a durable `session.started` event. */
  recordSessionStarted(session: string, cwd: string): void {
    if (!this.db.open) return;
    this.db.client
      .insert(gitSessionCwdsTable)
      .values({ session, cwd })
      .onConflictDoUpdate({ target: gitSessionCwdsTable.session, set: { cwd } })
      .run();
  }

  /** Remove a session's working directory on a durable `session.ended` event. */
  recordSessionEnded(session: string): void {
    if (!this.db.open) return;
    this.db.client.delete(gitSessionCwdsTable).where(eq(gitSessionCwdsTable.session, session)).run();
  }
}
