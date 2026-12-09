/**
 * Indexed Drizzle ORM persistence for `@niwa-labs/history`.
 *
 * Replaces the O(N) `since(seq(0))` watch/cursor fold and `session.started` ownership lookups
 * with indexed SQLite tables (`history_watches` and `history_owned_sessions`).
 */

import { and, eq } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { LocatorSchema, harnessId, sessionId } from "@niwa-labs/harness";
import type { Locator, SessionId } from "@niwa-labs/harness";
import type { DrizzleDb, PluginDb, PluginMigration } from "@niwa-labs/plugin";

import type { Progress } from "./watch.ts";

/** Drizzle table persisting each watched session's standing, cursor, progress, and pid. */
export const historyWatchesTable = sqliteTable(
  "history_watches",
  {
    harness: text("harness").notNull(),
    native: text("native").notNull(),
    watching: integer("watching").notNull().default(0),
    fromLocator: text("from_locator"),
    progressDone: integer("progress_done"),
    progressTotal: integer("progress_total"),
    paused: integer("paused").notNull().default(0),
    pid: integer("pid"),
  },
  (table) => [
    primaryKey({ columns: [table.harness, table.native] }),
    index("idx_history_watches_watching").on(table.watching),
  ],
);

/** Drizzle table recording sessions started by niwa itself (for exact vs guessed end rules). */
export const historyOwnedSessionsTable = sqliteTable(
  "history_owned_sessions",
  {
    harness: text("harness").notNull(),
    native: text("native").notNull(),
  },
  (table) => [primaryKey({ columns: [table.harness, table.native] })],
);

/** Additive migrations owned by `@niwa-labs/history`. */
export const HISTORY_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_history_tables",
    sql: `
CREATE TABLE IF NOT EXISTS history_watches (
  harness        TEXT    NOT NULL,
  native         TEXT    NOT NULL,
  watching       INTEGER NOT NULL DEFAULT 0,
  from_locator   TEXT,
  progress_done  INTEGER,
  progress_total INTEGER,
  paused         INTEGER NOT NULL DEFAULT 0,
  pid            INTEGER,
  PRIMARY KEY (harness, native)
);
CREATE INDEX IF NOT EXISTS idx_history_watches_watching ON history_watches(watching);

CREATE TABLE IF NOT EXISTS history_owned_sessions (
  harness TEXT NOT NULL,
  native  TEXT NOT NULL,
  PRIMARY KEY (harness, native)
);
`,
  },
];

type WatchRow = typeof historyWatchesTable.$inferSelect;

export interface WatchStanding {
  readonly session: SessionId;
  readonly watching: boolean;
  readonly from?: Locator;
  readonly progress?: Progress;
  readonly paused: boolean;
  readonly pid?: number;
}

function decodeRow(row: WatchRow): WatchStanding {
  const session = sessionId(harnessId(row.harness), row.native);
  return {
    session,
    watching: row.watching !== 0,
    ...(row.fromLocator === null ? {} : { from: LocatorSchema.parse(row.fromLocator) }),
    ...(row.progressDone !== null && row.progressTotal !== null
      ? { progress: { done: row.progressDone, total: row.progressTotal } }
      : {}),
    paused: row.paused !== 0,
    ...(row.pid === null ? {} : { pid: row.pid }),
  };
}

/** Indexed Drizzle-backed store for session watch standings and cursors. */
export class HistoryStore {
  constructor(private readonly db: PluginDb) {}

  /** O(1) lookup of one session's watch standing. */
  standingOf(id: SessionId): WatchStanding | undefined {
    if (!this.db.open) return undefined;
    const row = this.db.client
      .select()
      .from(historyWatchesTable)
      .where(and(eq(historyWatchesTable.harness, id.harness), eq(historyWatchesTable.native, id.native)))
      .get();
    return row === undefined ? undefined : decodeRow(row);
  }

  /** All watches currently active (`watching = 1`). */
  activeWatches(): WatchStanding[] {
    if (!this.db.open) return [];
    return this.db.client
      .select()
      .from(historyWatchesTable)
      .where(eq(historyWatchesTable.watching, 1))
      .all()
      .map(decodeRow);
  }

  /** O(1) check whether niwa itself started this session. */
  isOwned(id: SessionId): boolean {
    if (!this.db.open) return false;
    const row = this.db.client
      .select({ harness: historyOwnedSessionsTable.harness })
      .from(historyOwnedSessionsTable)
      .where(and(eq(historyOwnedSessionsTable.harness, id.harness), eq(historyOwnedSessionsTable.native, id.native)))
      .get();
    return row !== undefined;
  }

  /** Mark a session as watched (preserving prior cursor/progress if re-watched). */
  recordSeen(client: DrizzleDb, id: SessionId, pid?: number): void {
    client
      .insert(historyWatchesTable)
      .values({
        harness: id.harness,
        native: id.native,
        watching: 1,
        fromLocator: null,
        progressDone: null,
        progressTotal: null,
        paused: 0,
        pid: pid ?? null,
      })
      .onConflictDoUpdate({
        target: [historyWatchesTable.harness, historyWatchesTable.native],
        set: { watching: 1, pid: pid ?? null },
      })
      .run();
  }

  /** Mark a watch as stopped (unwatched or ended). */
  recordStopped(client: DrizzleDb, id: SessionId): void {
    client
      .insert(historyWatchesTable)
      .values({
        harness: id.harness,
        native: id.native,
        watching: 0,
        fromLocator: null,
        progressDone: null,
        progressTotal: null,
        paused: 0,
        pid: null,
      })
      .onConflictDoUpdate({
        target: [historyWatchesTable.harness, historyWatchesTable.native],
        set: { watching: 0 },
      })
      .run();
  }

  /** Record a pause cursor for a watched session. */
  recordPaused(client: DrizzleDb, id: SessionId, upto: Locator): void {
    client
      .insert(historyWatchesTable)
      .values({
        harness: id.harness,
        native: id.native,
        watching: 0,
        fromLocator: upto,
        progressDone: null,
        progressTotal: null,
        paused: 1,
        pid: null,
      })
      .onConflictDoUpdate({
        target: [historyWatchesTable.harness, historyWatchesTable.native],
        set: { fromLocator: upto, paused: 1 },
      })
      .run();
  }

  /** Record checklist progress (and optional cursor) for a watched session. */
  recordProgress(client: DrizzleDb, id: SessionId, done: number, total: number, at?: Locator): void {
    client
      .insert(historyWatchesTable)
      .values({
        harness: id.harness,
        native: id.native,
        watching: 0,
        fromLocator: at ?? null,
        progressDone: done,
        progressTotal: total,
        paused: 0,
        pid: null,
      })
      .onConflictDoUpdate({
        target: [historyWatchesTable.harness, historyWatchesTable.native],
        set: {
          progressDone: done,
          progressTotal: total,
          paused: 0,
          ...(at === undefined ? {} : { fromLocator: at }),
        },
      })
      .run();
  }

  /** Record that niwa started `id`. */
  recordOwned(client: DrizzleDb, id: SessionId): void {
    client
      .insert(historyOwnedSessionsTable)
      .values({ harness: id.harness, native: id.native })
      .onConflictDoNothing()
      .run();
  }
}
