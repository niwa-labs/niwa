/**
 * Read-only SQLite helper shared by harness reading sides.
 *
 * A reading side never writes to a harness's database. Opening read-only avoids taking a write
 * lock, and a short busy timeout lets reads ride out brief writer checkpoints.
 */

import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { Database } from "bun:sqlite";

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
  const rawTimeout = options?.busyTimeoutMs;
  const busyTimeoutMs =
    rawTimeout !== undefined && Number.isFinite(rawTimeout) ? Math.max(0, Math.round(rawTimeout)) : 250;
  const openOne = (target: string): Database => {
    const db = new Database(target, { readonly: true });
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
