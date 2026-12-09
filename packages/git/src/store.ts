/**
 * Indexed Drizzle ORM persistence for `@niwa-labs/git`.
 *
 * Replaces O(N) `since(seq(0))` folds over worktrees, heads, remotes, and `session.started`
 * with indexed SQLite tables (`git_worktrees` and `git_session_cwds`).
 */

import { createHash } from "node:crypto";
import { and, asc, eq, gte, inArray, lt, ne, or, sql } from "drizzle-orm";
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
import type { DrizzleDb, PluginDb, PluginMigration } from "@niwa-labs/plugin";

import {
  HeadMoved,
  RemoteUpdated,
  WorktreeCreated,
  WorktreeId,
  WorktreeRemoved,
  WorktreeReserved,
} from "./record-types.ts";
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
  readonly removed: boolean;
  readonly lastHead?: string;
  readonly lastRemote?: WorktreeRemote;
}

function prefixUpperBound(prefix: string): string | undefined {
  const points = Array.from(prefix);
  for (let i = points.length - 1; i >= 0; i -= 1) {
    const cp = points[i]!.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff) return undefined;
    if (cp < 0x10ffff) {
      const next = cp === 0xd7ff ? 0xe000 : cp + 1;
      return points.slice(0, i).join("") + String.fromCodePoint(next);
    }
  }
  return undefined;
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

    const bare = text.replace(/^…/, "");
    const ids =
      bare.length === 0
        ? this.db.client
            .select({ id: gitWorktreesTable.id })
            .from(gitWorktreesTable)
            .orderBy(asc(gitWorktreesTable.createdSeq), asc(gitWorktreesTable.id))
            .all()
            .map((row) => row.id)
        : (() => {
            const upper = prefixUpperBound(bare);
            const prefixCond =
              upper !== undefined
                ? and(gte(gitWorktreesTable.id, bare), lt(gitWorktreesTable.id, upper))
                : sql`substr(${gitWorktreesTable.id}, 1, ${bare.length}) = ${bare}`;
            const suffixCond = sql`length(${gitWorktreesTable.id}) >= ${bare.length} AND substr(${gitWorktreesTable.id}, -${bare.length}) = ${bare}`;
            return this.db.client
              .select({ id: gitWorktreesTable.id })
              .from(gitWorktreesTable)
              .where(or(prefixCond, suffixCond))
              .orderBy(asc(gitWorktreesTable.createdSeq), asc(gitWorktreesTable.id))
              .all()
              .map((row) => row.id);
          })();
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

  /** Synchronize committed external session lifecycle records into `git_session_cwds`. */
  applySessionRecords(records: readonly StoredRecord[]): void {
    if (!this.db.open) return;
    const relevant = records.filter(
      (record) =>
        record.type === ("session.started" as StoredRecord["type"]) ||
        record.type === ("session.ended" as StoredRecord["type"]),
    );
    if (relevant.length === 0) return;

    this.db.transaction((tx) => {
      for (const record of relevant) {
        this.applyOne(tx.client, record);
      }
    });
  }

  /** Apply a batch of git and session records directly (used by replay tests). */
  applyRecords(records: readonly StoredRecord[]): void {
    if (!this.db.open) return;
    const relevant = records.filter(
      (record) =>
        record.type === WorktreeReserved.name ||
        record.type === WorktreeCreated.name ||
        record.type === WorktreeRemoved.name ||
        record.type === HeadMoved.name ||
        record.type === RemoteUpdated.name ||
        record.type === ("session.started" as StoredRecord["type"]) ||
        record.type === ("session.ended" as StoredRecord["type"]),
    );
    if (relevant.length === 0) return;

    this.db.transaction((tx) => {
      for (const record of relevant) {
        this.applyOne(tx.client, record);
      }
    });
  }

  private applyOne(client: DrizzleDb, record: StoredRecord): void {
    if (record.type === WorktreeReserved.name) {
      const parsed = WorktreeReserved.schema.safeParse(record.data);
      if (!parsed.success) return;
      const d = parsed.data;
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
      return;
    }

    if (record.type === WorktreeCreated.name) {
      const parsed = WorktreeCreated.schema.safeParse(record.data);
      if (!parsed.success) return;
      const d = parsed.data;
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
      return;
    }

    if (record.type === WorktreeRemoved.name) {
      const parsed = WorktreeRemoved.schema.safeParse(record.data);
      if (!parsed.success) return;
      client
        .update(gitWorktreesTable)
        .set({ status: "removed" })
        .where(and(eq(gitWorktreesTable.id, parsed.data.id), ne(gitWorktreesTable.status, "reserved")))
        .run();
      return;
    }

    if (record.type === HeadMoved.name) {
      const parsed = HeadMoved.schema.safeParse(record.data);
      if (!parsed.success) return;
      client
        .update(gitWorktreesTable)
        .set({ lastHead: parsed.data.head })
        .where(eq(gitWorktreesTable.id, parsed.data.worktree))
        .run();
      return;
    }

    if (record.type === RemoteUpdated.name) {
      const parsed = RemoteUpdated.schema.safeParse(record.data);
      if (!parsed.success) return;
      client
        .update(gitWorktreesTable)
        .set({ lastRemoteJson: parsed.data.remote === undefined ? null : JSON.stringify(parsed.data.remote) })
        .where(eq(gitWorktreesTable.id, parsed.data.worktree))
        .run();
      return;
    }

    if (record.type === ("session.started" as StoredRecord["type"])) {
      const data = record.data as { session?: unknown; cwd?: unknown };
      if (typeof data.session === "string" && typeof data.cwd === "string") {
        client
          .insert(gitSessionCwdsTable)
          .values({ session: data.session, cwd: data.cwd })
          .onConflictDoUpdate({ target: gitSessionCwdsTable.session, set: { cwd: data.cwd } })
          .run();
      }
      return;
    }

    if (record.type === ("session.ended" as StoredRecord["type"])) {
      const data = record.data as { session?: unknown };
      if (typeof data.session === "string") {
        client.delete(gitSessionCwdsTable).where(eq(gitSessionCwdsTable.session, data.session)).run();
      }
    }
  }
}
