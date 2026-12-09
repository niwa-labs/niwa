/**
 * The titles MiniMax Code gives its sessions: `<home>/v2/sqlite/runtime-state.sqlite`, table
 * `local_runtime_sessions`, columns `session_id` and `title`. The harness writes the title itself
 * (a short summary of what the session is about).
 *
 * The database is the harness's own runtime state: it is opened read-only, and one that is not
 * there, cannot be read or has no such table gives no titles. A title is a nicety, so nothing is
 * told when it is missing.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

import type { Database } from "bun:sqlite";

import { openReadonlySqlite } from "@niwa-labs/harness";

/** The runtime state of an installation, beside its sessions. */
export function runtimeStatePathOf(home: string): string {
  return join(home, "v2", "sqlite", "runtime-state.sqlite");
}

/** How many ids one `IN (...)` batch queries at most. */
const MAX_NAMED = 500;

function normalizeTitle(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const title = raw.replace(/\s+/g, " ").trim();
  return title.length > 0 ? title : undefined;
}

/** Lazy primary-key lookup into `local_runtime_sessions`, avoiding full-table scans over huge blobs. */
export interface RuntimeTitleLookup {
  get(native: string): string | undefined;
  close(): void;
}

/**
 * Open a lazy point-lookup handle for `runtime-state.sqlite`.
 *
 * `local_runtime_sessions` stores `record_json` (which can span gigabytes across rows) before
 * `title`. Point lookups by the `session_id` primary key avoid scanning unrelated rows and their
 * overflow pages when listing sessions.
 */
export function openRuntimeTitles(path: string): RuntimeTitleLookup {
  const cache = new Map<string, string | undefined>();
  let db: Database | undefined;
  let stmt: ReturnType<Database["query"]> | undefined;
  let unavailable = !existsSync(path);

  const close = (): void => {
    unavailable = true;
    stmt = undefined;
    try {
      db?.close();
    } catch {
      // Closing a read-only handle never fails listing.
    } finally {
      db = undefined;
    }
  };

  const ensureReady = (): boolean => {
    if (unavailable) return false;
    if (stmt !== undefined) return true;
    try {
      db = openReadonlySqlite(path);
      stmt = db.query("select title from local_runtime_sessions where session_id = ? and title is not null limit 1");
      return true;
    } catch {
      close();
      return false;
    }
  };

  return {
    get(native: string): string | undefined {
      if (cache.has(native)) return cache.get(native);
      if (!ensureReady()) {
        cache.set(native, undefined);
        return undefined;
      }
      try {
        const row = stmt!.get(native) as { title?: unknown } | null;
        const title = normalizeTitle(row?.title);
        cache.set(native, title);
        return title;
      } catch {
        close();
        cache.set(native, undefined);
        return undefined;
      }
    },
    close,
  };
}

/** The titles of the sessions, by native id; of only `natives` when given, and capped by `limit` when given. */
export function sessionTitles(path: string, natives?: readonly string[], limit?: number): Map<string, string> {
  const titles = new Map<string, string>();
  if ((limit !== undefined && limit <= 0) || (natives !== undefined && natives.length === 0) || !existsSync(path)) {
    return titles;
  }
  let db: Database | undefined;
  try {
    db = openReadonlySqlite(path);
    if (natives !== undefined) {
      for (let start = 0; start < natives.length; start += MAX_NAMED) {
        const remaining = limit === undefined ? undefined : limit - titles.size;
        if (remaining !== undefined && remaining <= 0) break;
        const chunk = natives.slice(start, start + MAX_NAMED);
        const sql =
          `select session_id as id, title from local_runtime_sessions where title is not null and session_id in (${chunk.map(() => "?").join(", ")})` +
          (remaining !== undefined ? " limit ?" : "");
        const rows = db
          .query(sql)
          .all(...(remaining !== undefined ? [...chunk, remaining] : chunk)) as { id: unknown; title: unknown }[];
        for (const row of rows) {
          if (typeof row.id !== "string") continue;
          const title = normalizeTitle(row.title);
          if (title !== undefined) {
            titles.set(row.id, title);
            if (limit !== undefined && titles.size >= limit) break;
          }
        }
      }
    } else {
      const sql =
        "select session_id as id, title from local_runtime_sessions where title is not null" +
        (limit !== undefined ? " limit ?" : "");
      const rows = (limit !== undefined ? db.query(sql).all(limit) : db.query(sql).all()) as { id: unknown; title: unknown }[];
      for (const row of rows) {
        if (typeof row.id !== "string") continue;
        const title = normalizeTitle(row.title);
        if (title !== undefined) titles.set(row.id, title);
      }
    }
  } catch {
    // The state cannot be read, or it holds no such table: the sessions are listed without it.
  } finally {
    db?.close();
  }
  return titles;
}
