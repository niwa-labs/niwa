/**
 * Read-only SQLite helper shared by harness reading sides.
 *
 * A reading side never writes to a harness's database. Opening read-only avoids taking a write
 * lock, and a short busy timeout lets reads ride out brief writer checkpoints.
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import type { Database } from "bun:sqlite";

const loadBuiltin = createRequire(import.meta.url);
let databaseCtor: typeof Database | undefined;

/** Load `bun:sqlite` lazily so Node-hosted extensions (e.g. pi inserts) can import `@niwa-labs/harness`. */
function sqliteDatabase(): typeof Database {
  if (databaseCtor === undefined) {
    databaseCtor = (loadBuiltin("bun:sqlite") as { readonly Database: typeof Database }).Database;
  }
  return databaseCtor;
}

/**
 * Open a SQLite database read-only: no write lock is ever taken.
 *
 * A cleanly closed WAL database has no `-wal` or `-shm` sidecars; SQLite refuses to create `-shm`
 * on a read-only handle (`SQLITE_CANTOPEN`), so re-open immutable only when both sidecars are
 * absent (all committed pages are already checkpointed in the main file).
 */
export function openReadonlySqlite(
  path: string,
  options?: { readonly busyTimeoutMs?: number },
): Database {
  const SqliteDatabase = sqliteDatabase();
  const rawTimeout = options?.busyTimeoutMs;
  const busyTimeoutMs =
    rawTimeout !== undefined && Number.isFinite(rawTimeout) ? Math.max(0, Math.round(rawTimeout)) : 250;
  const openOne = (target: string): Database => {
    const db = new SqliteDatabase(target, { readonly: true });
    try {
      db.run(`pragma busy_timeout = ${busyTimeoutMs}`);
      db.query("select 1 from sqlite_master limit 1").get();
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  };
  try {
    return openOne(path);
  } catch (error) {
    if (
      (error as { code?: unknown })?.code === "SQLITE_CANTOPEN" &&
      existsSync(path) &&
      !existsSync(`${path}-wal`) &&
      !existsSync(`${path}-shm`)
    ) {
      return openOne(`${pathToFileURL(path).href}?mode=ro&immutable=1`);
    }
    throw error;
  }
}
