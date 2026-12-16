/**
 * Lightweight session metadata MiniMax Code / Ncode keeps in its runtime state:
 * `<home>/v2/sqlite/runtime-state.sqlite`, table `local_runtime_sessions`, keyed by `session_id`.
 * Modern v2 sessions persist `title`, `workspace_dir`, `project_workspace_dir`, and
 * `parent_session_id` here rather than inside transcript preambles.
 *
 * The database is the harness's own runtime state: it is opened read-only, and one that is not
 * there, cannot be read or has no such table gives no metadata. Columns are inspected once via
 * `PRAGMA table_info(local_runtime_sessions)` so older schemas (e.g. with only `title`) stay
 * compatible, and `record_json` blobs are never selected.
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

/** Lightweight columns read from `local_runtime_sessions` (never touches `record_json`). */
const META_COLUMNS = ["title", "workspace_dir", "project_workspace_dir", "parent_session_id"] as const;

function normalizeTitle(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const title = raw.replace(/\s+/g, " ").trim();
  return title.length > 0 ? title : undefined;
}

function normalizeNonEmpty(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  return value.length > 0 ? value : undefined;
}

/** Lightweight metadata for one session from `local_runtime_sessions`. */
export interface RuntimeSessionMeta {
  readonly title?: string;
  readonly workspaceDir?: string;
  readonly parentSessionId?: string;
}

/** Lazy primary-key lookup into `local_runtime_sessions`, avoiding full-table scans over huge blobs. */
export interface RuntimeSessionMetaLookup {
  get(native: string): RuntimeSessionMeta | undefined;
  close(): void;
}

/** Lazy primary-key lookup for session titles in `local_runtime_sessions`. */
export interface RuntimeTitleLookup {
  get(native: string): string | undefined;
  close(): void;
}

/**
 * Open a lazy point-lookup handle for lightweight session metadata in `runtime-state.sqlite`.
 *
 * `local_runtime_sessions` stores `record_json` (which can span gigabytes across rows) before
 * `workspace_dir` and `title`. Point lookups by the `session_id` primary key avoid scanning
 * unrelated rows and their overflow pages when listing or resuming sessions.
 */
export function openRuntimeSessionMeta(path: string): RuntimeSessionMetaLookup {
  const cache = new Map<string, RuntimeSessionMeta | undefined>();
  let db: Database | undefined;
  let stmt: ReturnType<Database["query"]> | undefined;
  let unavailable = !existsSync(path);

  const close = (): void => {
    unavailable = true;
    stmt = undefined;
    try {
      db?.close();
    } catch {
      // Closing a read-only handle never fails listing or resume.
    } finally {
      db = undefined;
    }
  };

  const ensureReady = (): boolean => {
    if (unavailable) return false;
    if (stmt !== undefined) return true;
    try {
      db = openReadonlySqlite(path);
      const info = db.query("pragma table_info(local_runtime_sessions)").all() as Array<{ name?: unknown }>;
      const columns = new Set<string>();
      for (const col of info) {
        if (typeof col.name === "string") columns.add(col.name);
      }
      if (!columns.has("session_id")) {
        close();
        return false;
      }
      const selected = META_COLUMNS.filter((name) => columns.has(name));
      if (selected.length === 0) {
        close();
        return false;
      }
      stmt = db.query(`select ${selected.join(", ")} from local_runtime_sessions where session_id = ? limit 1`);
      return true;
    } catch {
      close();
      return false;
    }
  };

  return {
    get(native: string): RuntimeSessionMeta | undefined {
      if (cache.has(native)) return cache.get(native);
      if (!ensureReady()) {
        cache.set(native, undefined);
        return undefined;
      }
      try {
        const row = stmt!.get(native) as {
          title?: unknown;
          workspace_dir?: unknown;
          project_workspace_dir?: unknown;
          parent_session_id?: unknown;
        } | null;
        if (row === null) {
          cache.set(native, undefined);
          return undefined;
        }
        const title = normalizeTitle(row.title);
        const workspaceDir = normalizeNonEmpty(row.workspace_dir) ?? normalizeNonEmpty(row.project_workspace_dir);
        const parentSessionId = normalizeNonEmpty(row.parent_session_id);
        const meta: RuntimeSessionMeta | undefined =
          title === undefined && workspaceDir === undefined && parentSessionId === undefined
            ? undefined
            : {
                ...(title === undefined ? {} : { title }),
                ...(workspaceDir === undefined ? {} : { workspaceDir }),
                ...(parentSessionId === undefined ? {} : { parentSessionId }),
              };
        cache.set(native, meta);
        return meta;
      } catch {
        close();
        cache.set(native, undefined);
        return undefined;
      }
    },
    close,
  };
}

/**
 * Open a lazy point-lookup handle for session titles in `runtime-state.sqlite`.
 */
export function openRuntimeTitles(path: string): RuntimeTitleLookup {
  const lookup = openRuntimeSessionMeta(path);
  return {
    get: (native: string) => lookup.get(native)?.title,
    close: () => lookup.close(),
  };
}

/** Single-shot point lookup for one session's lightweight metadata from `runtime-state.sqlite`. */
export function runtimeSessionMeta(home: string, native: string): RuntimeSessionMeta | undefined {
  if (native.length === 0) return undefined;
  const lookup = openRuntimeSessionMeta(runtimeStatePathOf(home));
  try {
    return lookup.get(native);
  } finally {
    lookup.close();
  }
}

/** Single-shot point lookup for one session's persisted workspace directory from `runtime-state.sqlite`. */
export function runtimeSessionWorkspaceDir(home: string, native: string): string | undefined {
  return runtimeSessionMeta(home, native)?.workspaceDir;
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
