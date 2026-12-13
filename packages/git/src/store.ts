/**
 * Indexed Drizzle ORM persistence for `@niwa-labs/git`.
 *
 * Replaces O(N) `since(seq(0))` folds over worktrees, heads, remotes, and `session.started`
 * with indexed SQLite tables (`git_worktrees` and `git_session_cwds`).
 */

import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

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

import { RootId, RootSource, WorktreeId, WorktreeReserved } from "./record-types.ts";
import type { RootRecord, Worktree, WorktreeRemote } from "./record-types.ts";

/** Drizzle table holding explicitly registered main Git root checkouts (active and tombstoned). */
export const gitRootsTable = sqliteTable("git_roots", {
  id: text("id").primaryKey().notNull(),
  rev: integer("rev").notNull(),
  name: text("name").notNull(),
  local: text("local").notNull(),
  commonDir: text("common_dir").notNull(),
  remoteHost: text("remote_host").notNull(),
  remotePath: text("remote_path").notNull(),
  base: text("base").notNull(),
  source: text("source").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  removedAt: integer("removed_at"),
});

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
    rootId: text("root_id"),
  },
  (table) => [
    index("idx_git_worktrees_status").on(table.status, table.createdSeq),
    index("idx_git_worktrees_seed_record_id").on(table.seedRecordId),
    index("idx_git_worktrees_path").on(table.path),
    index("git_worktrees_root").on(table.rootId),
  ],
);

/** Drizzle table indexing active session working directories without scanning `session.started`. */
export const gitSessionCwdsTable = sqliteTable("git_session_cwds", {
  session: text("session").primaryKey(),
  cwd: text("cwd").notNull(),
});

/** Drizzle table holding durable worktree pin holders that protect worktrees from automated removal. */
export const gitWorktreePinsTable = sqliteTable(
  "git_worktree_pins",
  {
    worktreeId: text("worktree_id")
      .notNull()
      .references(() => gitWorktreesTable.id, { onDelete: "cascade" }),
    holder: text("holder").notNull(),
    owner: text("owner").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.worktreeId, table.holder] }),
    index("idx_git_worktree_pins_holder").on(table.holder),
  ],
);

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
  {
    version: 2,
    name: "create_git_roots",
    sql: `
CREATE TABLE IF NOT EXISTS git_roots (
  id          TEXT    PRIMARY KEY NOT NULL,
  rev         INTEGER NOT NULL CHECK(rev > 0),
  name        TEXT    NOT NULL,
  local       TEXT    NOT NULL,
  common_dir  TEXT    NOT NULL,
  remote_host TEXT    NOT NULL,
  remote_path TEXT    NOT NULL,
  base        TEXT    NOT NULL,
  source      TEXT    NOT NULL CHECK(source IN ('config', 'action')),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  removed_at  INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS git_root_local  ON git_roots(local)               WHERE removed_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS git_root_common ON git_roots(common_dir)          WHERE removed_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS git_root_name   ON git_roots(name COLLATE NOCASE) WHERE removed_at IS NULL;
`,
    up: ({ sqlite }) => {
      const cols = sqlite
        .query<{ name: string }, []>("PRAGMA table_info(git_worktrees)")
        .all();
      if (!cols.some((col) => col.name === "root_id")) {
        sqlite.exec("ALTER TABLE git_worktrees ADD COLUMN root_id TEXT REFERENCES git_roots(id);");
      }
      sqlite.exec("CREATE INDEX IF NOT EXISTS git_worktrees_root ON git_worktrees(root_id);");
    },
  },
  {
    version: 3,
    name: "create_git_worktree_pins",
    sql: `
CREATE TABLE IF NOT EXISTS git_worktree_pins (
  worktree_id TEXT    NOT NULL REFERENCES git_worktrees(id) ON DELETE CASCADE,
  holder      TEXT    NOT NULL,
  owner       TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (worktree_id, holder)
);
CREATE INDEX IF NOT EXISTS idx_git_worktree_pins_holder ON git_worktree_pins(holder);
`,
  },
];

type WorktreeRow = typeof gitWorktreesTable.$inferSelect;
type RootRow = typeof gitRootsTable.$inferSelect;
type WorktreePinRow = typeof gitWorktreePinsTable.$inferSelect;

/** Materialized durable worktree pin row stored in `git_worktree_pins`. */
export interface StoredWorktreePin {
  readonly worktreeId: WorktreeId;
  readonly holder: string;
  readonly owner: string;
  readonly createdAt: number;
}

function decodePin(row: WorktreePinRow): StoredWorktreePin {
  return {
    worktreeId: WorktreeId.parse(row.worktreeId),
    holder: row.holder,
    owner: row.owner,
    createdAt: row.createdAt,
  };
}

/** Materialized root row stored in `git_roots`. */
export interface StoredRootRow {
  readonly id: RootId;
  readonly rev: number;
  readonly name: string;
  readonly local: string;
  readonly commonDir: string;
  readonly remoteHost: string;
  readonly remotePath: string;
  readonly base: string;
  readonly source: RootSource;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly removedAt: number | null;
}

/** Public `RootRecord` projection of a stored `git_roots` row without filesystem paths. */
export function toRootRecord(row: StoredRootRow): RootRecord {
  return {
    id: row.id,
    rev: row.rev,
    name: row.name,
    remote: row.remoteHost === "" && row.remotePath === "" ? null : { host: row.remoteHost, path: row.remotePath },
    base: row.base,
    source: row.source,
  };
}

function decodeRoot(row: RootRow): StoredRootRow {
  return {
    id: RootId.parse(row.id),
    rev: row.rev,
    name: row.name,
    local: row.local,
    commonDir: row.commonDir,
    remoteHost: row.remoteHost,
    remotePath: row.remotePath,
    base: row.base,
    source: RootSource.parse(row.source),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    removedAt: row.removedAt,
  };
}

/** Materialized worktree state as the git actions read it. */
export interface WorktreeEntry {
  readonly worktree: Worktree;
  readonly at: number;
  readonly createdSeq: number;
  readonly removed: boolean;
  readonly lastHead?: string;
  readonly lastRemote?: WorktreeRemote;
  readonly rootId?: RootId;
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
    ...(row.rootId === null ? {} : { rootId: RootId.parse(row.rootId) }),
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
  get(id: string, client?: DrizzleDb): WorktreeEntry | undefined {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return undefined;
    const row = db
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
        rootId: d.rootId ?? null,
      })
      .onConflictDoNothing({ target: gitWorktreesTable.id })
      .run();
  }

  recordCreated(client: DrizzleDb, d: Worktree, record: Pick<StoredRecord, "id" | "at" | "seq">, rootId?: RootId): void {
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
        rootId: rootId ?? null,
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
          ...(rootId === undefined ? {} : { rootId }),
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

  // --- Durable worktree pins (`git_worktree_pins`) ---

  /** Lookup one durable pin by `(worktreeId, holder)`. */
  getPin(worktreeId: string, holder: string, client?: DrizzleDb): StoredWorktreePin | undefined {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return undefined;
    const row = db
      .select()
      .from(gitWorktreePinsTable)
      .where(and(eq(gitWorktreePinsTable.worktreeId, worktreeId), eq(gitWorktreePinsTable.holder, holder)))
      .limit(1)
      .get();
    return row === undefined ? undefined : decodePin(row);
  }

  /** Count active durable pins on one worktree. */
  pinCount(worktreeId: string, client?: DrizzleDb): number {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return 0;
    const row = db
      .select({ count: sql<number>`count(*)` })
      .from(gitWorktreePinsTable)
      .where(eq(gitWorktreePinsTable.worktreeId, worktreeId))
      .get();
    return Number(row?.count ?? 0);
  }

  /** List all durable pins held on one worktree. */
  listPins(worktreeId: string, client?: DrizzleDb): StoredWorktreePin[] {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return [];
    return db
      .select()
      .from(gitWorktreePinsTable)
      .where(eq(gitWorktreePinsTable.worktreeId, worktreeId))
      .orderBy(asc(gitWorktreePinsTable.createdAt), asc(gitWorktreePinsTable.holder))
      .all()
      .map(decodePin);
  }

  /** Set of all worktree IDs that currently have at least one active durable pin. */
  pinnedWorktreeIds(client?: DrizzleDb): Set<string> {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return new Set();
    const rows = db
      .selectDistinct({ worktreeId: gitWorktreePinsTable.worktreeId })
      .from(gitWorktreePinsTable)
      .all();
    return new Set(rows.map((row) => row.worktreeId));
  }

  /** Insert a durable worktree pin idempotently; returns `true` when newly inserted. */
  addPin(
    client: DrizzleDb,
    pin: { readonly worktreeId: string; readonly holder: string; readonly owner: string; readonly createdAt: number },
  ): boolean {
    const inserted = client
      .insert(gitWorktreePinsTable)
      .values({
        worktreeId: pin.worktreeId,
        holder: pin.holder,
        owner: pin.owner,
        createdAt: pin.createdAt,
      })
      .onConflictDoNothing({ target: [gitWorktreePinsTable.worktreeId, gitWorktreePinsTable.holder] })
      .returning({ holder: gitWorktreePinsTable.holder })
      .all();
    return inserted.length === 1;
  }

  /** Remove one durable pin by `(worktreeId, holder)`; returns `true` when a row was deleted. */
  removePin(client: DrizzleDb, worktreeId: string, holder: string): boolean {
    const deleted = client
      .delete(gitWorktreePinsTable)
      .where(and(eq(gitWorktreePinsTable.worktreeId, worktreeId), eq(gitWorktreePinsTable.holder, holder)))
      .returning({ holder: gitWorktreePinsTable.holder })
      .all();
    return deleted.length === 1;
  }

  /** Remove all pins held on one worktree (used when an owner explicitly forces removal). */
  clearPins(client: DrizzleDb, worktreeId: string): void {
    client.delete(gitWorktreePinsTable).where(eq(gitWorktreePinsTable.worktreeId, worktreeId)).run();
  }

  // --- Root registry persistence (SQLite only) ---

  /** Paginate active registered roots in ascending ID order. */
  activeRootsPage(limit: number, cursor?: RootId): { items: RootRecord[]; nextCursor: RootId | null } {
    if (!this.db.open) return { items: [], nextCursor: null };
    const where =
      cursor === undefined
        ? isNull(gitRootsTable.removedAt)
        : and(isNull(gitRootsTable.removedAt), gt(gitRootsTable.id, cursor));
    const rows = this.db.client
      .select()
      .from(gitRootsTable)
      .where(where)
      .orderBy(asc(gitRootsTable.id))
      .limit(limit + 1)
      .all()
      .map(decodeRoot);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore && page.length > 0 ? page.at(-1)!.id : null;
    return { items: page.map(toRootRecord), nextCursor };
  }

  /** Lookup one active registered root by ID. */
  activeRootById(id: RootId, client?: DrizzleDb): StoredRootRow | undefined {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return undefined;
    const row = db
      .select()
      .from(gitRootsTable)
      .where(and(eq(gitRootsTable.id, id), isNull(gitRootsTable.removedAt)))
      .limit(1)
      .get();
    return row === undefined ? undefined : decodeRoot(row);
  }

  /** Lookup one registered root by ID, including tombstones. */
  rootById(id: RootId, client?: DrizzleDb): StoredRootRow | undefined {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return undefined;
    const row = db.select().from(gitRootsTable).where(eq(gitRootsTable.id, id)).limit(1).get();
    return row === undefined ? undefined : decodeRoot(row);
  }

  /** Lookup an active root by its canonical local path inside a transaction. */
  activeRootByLocal(client: DrizzleDb, local: string): StoredRootRow | undefined {
    const row = client
      .select()
      .from(gitRootsTable)
      .where(and(eq(gitRootsTable.local, local), isNull(gitRootsTable.removedAt)))
      .limit(1)
      .get();
    return row === undefined ? undefined : decodeRoot(row);
  }

  /** List all active registered roots ordered by ID ascending. */
  activeRoots(client?: DrizzleDb): StoredRootRow[] {
    const db = client ?? (this.db.open ? this.db.client : undefined);
    if (db === undefined) return [];
    return db
      .select()
      .from(gitRootsTable)
      .where(isNull(gitRootsTable.removedAt))
      .orderBy(asc(gitRootsTable.id))
      .all()
      .map(decodeRoot);
  }

  /** List active child worktree paths and optional linked root IDs from SQLite only. */
  activeWorktreePaths(): Array<{ readonly id: WorktreeId; readonly path: string; readonly repo: string; readonly rootId: RootId | null }> {
    if (!this.db.open) return [];
    return this.db.client
      .select({
        id: gitWorktreesTable.id,
        path: gitWorktreesTable.path,
        repo: gitWorktreesTable.repo,
        rootId: gitWorktreesTable.rootId,
      })
      .from(gitWorktreesTable)
      .where(eq(gitWorktreesTable.status, "active"))
      .orderBy(asc(gitWorktreesTable.id))
      .all()
      .map((row) => ({
        id: WorktreeId.parse(row.id),
        path: row.path,
        repo: row.repo,
        rootId: row.rootId === null ? null : RootId.parse(row.rootId),
      }));
  }

  /** Find any active root rows colliding on local path, common Git dir, or case-insensitive name. */
  findActiveRootConflicts(
    client: DrizzleDb,
    candidate: { readonly local: string; readonly commonDir: string; readonly name: string },
  ): StoredRootRow[] {
    return client
      .select()
      .from(gitRootsTable)
      .where(
        and(
          isNull(gitRootsTable.removedAt),
          or(
            eq(gitRootsTable.local, candidate.local),
            eq(gitRootsTable.commonDir, candidate.commonDir),
            sql`${gitRootsTable.name} = ${candidate.name} COLLATE NOCASE`,
          ),
        ),
      )
      .all()
      .map(decodeRoot);
  }

  /** Insert a new active root row inside an atomic transaction. */
  insertRoot(client: DrizzleDb, row: Omit<StoredRootRow, "removedAt">): void {
    client
      .insert(gitRootsTable)
      .values({
        id: row.id,
        rev: row.rev,
        name: row.name,
        local: row.local,
        commonDir: row.commonDir,
        remoteHost: row.remoteHost,
        remotePath: row.remotePath,
        base: row.base,
        source: row.source,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        removedAt: null,
      })
      .run();
  }

  /** Temporarily rename an active root inside a transaction to allow atomic config name swaps. */
  renameRootTemp(client: DrizzleDb, id: RootId, tempName: string): void {
    client
      .update(gitRootsTable)
      .set({ name: tempName })
      .where(and(eq(gitRootsTable.id, id), isNull(gitRootsTable.removedAt)))
      .run();
  }

  /** Update an active config-managed root's name/base and bump its revision with CAS check. */
  updateRootMeta(
    client: DrizzleDb,
    id: RootId,
    expectedRev: number,
    next: { readonly name: string; readonly base: string; readonly rev: number; readonly updatedAt: number },
  ): boolean {
    const updated = client
      .update(gitRootsTable)
      .set({
        name: next.name,
        base: next.base,
        rev: next.rev,
        updatedAt: next.updatedAt,
      })
      .where(and(eq(gitRootsTable.id, id), eq(gitRootsTable.rev, expectedRev), isNull(gitRootsTable.removedAt)))
      .returning({ id: gitRootsTable.id })
      .all();
    return updated.length === 1;
  }

  /** Tombstone an active root row with CAS on `(id, rev)` and bump its revision. */
  markRootRemoved(client: DrizzleDb, id: RootId, expectedRev: number, nextRev: number, now: number): boolean {
    const updated = client
      .update(gitRootsTable)
      .set({
        rev: nextRev,
        updatedAt: now,
        removedAt: now,
      })
      .where(and(eq(gitRootsTable.id, id), eq(gitRootsTable.rev, expectedRev), isNull(gitRootsTable.removedAt)))
      .returning({ id: gitRootsTable.id })
      .all();
    return updated.length === 1;
  }
}
