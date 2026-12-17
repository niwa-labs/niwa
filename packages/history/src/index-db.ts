/**
 * Persistent SQLite metadata cache and FTS5 full-text search index for `@niwa-labs/history`.
 *
 * Stored in a disposable sidecar database (`<home>/history-index.db`, or `:memory:` when no home
 * is configured) so transcript text never enters `journal.db`.
 *
 * - Metadata cache (`session_meta_cache`): keyed by `(storage_key, native)` with
 *   `(source_path, mtime_ms, size, aux_stamp)` fingerprinting via `SessionReading.probe()`.
 *   Unchanged sessions require zero file opens or JSON/zstd parses on warm listings.
 * - Full-text index (`fts_records` + `fts_records_idx` FTS5): incrementally indexes transcript
 *   records across ALL harnesses (including harnesses unsupported by external accelerators),
 *   re-indexing only sessions whose `(source_path, mtime_ms, size)` changed.
 * - Optional accelerator merge (`HistoryAcceleratorOffer`): delegates healthy, canonically
 *   root-matched storage groups/sources to accelerators (such as `@niwa-labs/cass`) while
 *   transparently searching and merging uncovered groups and fresher/compressed sources via
 *   native FTS5.
 */

import { Database } from "bun:sqlite";
import { mkdirSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { z } from "zod";

import {
  ValidationError,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  previewText,
  timestamp,
} from "@niwa-labs/core";
import {
  NativeSessionIdSchema,
  mapWithConcurrency,
  sameLocatorPosition,
  sessionId,
} from "@niwa-labs/harness";
import type {
  HarnessId,
  SessionFilter,
  SessionId,
  SessionInfo,
  SessionReading,
  SessionRecord,
  SessionSourceFingerprint,
} from "@niwa-labs/harness";
import type {
  HistoryAcceleratorCoverage,
  HistoryAcceleratorHit,
  HistoryAcceleratorOffer,
  HistoryStorageDescriptor,
} from "@niwa-labs/plugin";

import type { ReadingBinding, StorageBindingGroup } from "./read.ts";
import { DEFAULT_SEARCH_LIMIT, MAX_SEARCH_SNIPPET_CHARS } from "./records.ts";
import type { SearchMatch, SearchQuery } from "./records.ts";
import { matchTextDetailed, recordText, searchReadField, searchReadHint } from "./search.ts";

/** Max indexed characters kept per conversation record body (true `total_bytes` is preserved). */
const MAX_INDEXED_CONVERSATION_CHARS = 32_768;
/** Max indexed characters kept per tool call/result record body (true `total_bytes` is preserved). */
const MAX_INDEXED_TOOL_CHARS = 16_384;
/** Upper bound on indexed records per single session to avoid unbounded memory on runaway logs. */
const MAX_RECORDS_PER_SESSION = 4_000;
/** Default synchronous FTS5 catch-up budget per foreground cross-session search query. */
const DEFAULT_SYNC_BUDGET_MS = 15_000;
/** Number of sessions committed per SQLite transaction during FTS5 catch-up. */
const FTS_COMMIT_BATCH = 24;
/** Max hits fetched from each source when merging accelerator + native results. */
const MAX_MERGE_FETCH = 1_000;
/** Reciprocal Rank Fusion constant for cross-engine score blending. */
const RRF_K = 60;

const CrossSearchCursorKeySchema = z.object({
  offset: z.number().int().nonnegative(),
});

interface CachedMetaRow {
  readonly storageKey: string;
  readonly native: string;
  readonly sourcePath: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly auxStamp: string;
  readonly absent: boolean;
  readonly title?: string;
  readonly cwd?: string;
  readonly startedAt?: number;
  readonly updatedAt?: number;
  readonly parent?: string;
  readonly isSubagent?: boolean;
}

interface FtsStateRow {
  readonly sourcePath: string;
  readonly mtimeMs: number;
  readonly size: number;
}

interface IndexedRecordDraft {
  readonly recIndex: number;
  readonly groupIndex: number;
  readonly kind: string;
  readonly locator: string;
  readonly field: "text" | "input" | "output" | "summary" | "raw";
  readonly at?: number;
  readonly totalBytes: number;
  readonly body: string;
}

interface FtsCandidateRow {
  readonly storage_key: string;
  readonly native: string;
  readonly rec_index: number;
  readonly group_index: number;
  readonly kind: string;
  readonly locator: string;
  readonly field: "text" | "input" | "output" | "summary" | "raw";
  readonly at: number | null;
  readonly total_bytes: number;
  readonly body: string;
  readonly source_path: string | null;
  readonly mtime_ms: number | null;
  readonly title: string | null;
  readonly cwd: string | null;
  readonly updated_at: number | null;
}

export interface CrossSessionSearchInput extends SearchQuery {
  readonly harness?: string | undefined;
  readonly cwd?: string | undefined;
  readonly since?: number | undefined;
}

export interface CrossSessionAttribution {
  readonly session: SessionId;
  readonly ref?: string;
  readonly sessionId?: string;
  readonly readHintSession?: unknown;
}

export interface CrossSessionSearchOptions {
  readonly actionName?: string;
  readonly accelerators?: readonly HistoryAcceleratorOffer[];
  /** Sync time budget in ms for foreground native FTS5 catch-up (default 15_000; Infinity for full sync). */
  readonly syncBudgetMs?: number;
  /** Resolve the output session identity (e.g. managed `s-...` id/ref in `session.search`). */
  readonly attribute?: (storageKey: string, defaultHarness: HarnessId, native: string) => CrossSessionAttribution;
}

export interface CrossSessionMatch extends SearchMatch {
  readonly session: SessionId;
  readonly ref?: string;
  readonly sessionId?: string;
  readonly title?: string;
  readonly cwd?: string;
  readonly at?: number;
}

export interface CrossSessionSearchResult {
  readonly matches: CrossSessionMatch[];
  readonly hasMore?: true;
  readonly nextCursor?: string;
  readonly unreadable?: Array<{ harness: HarnessId; reason: string }>;
  readonly pendingIndex?: number;
}

/** Fast O(1) index population statistics returned by `HistoryIndex.stats()`. */
export interface HistoryIndexStats {
  readonly cachedSessions: number;
  readonly indexedSessions: number;
  readonly open: boolean;
}

function canonicalCwdOrSelf(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    return resolve(value);
  }
}

function cwdVariants(cwd: string | undefined): Set<string> | undefined {
  if (cwd === undefined) return undefined;
  const set = new Set<string>([cwd, resolve(cwd), canonicalCwdOrSelf(cwd)]);
  return set;
}

function matchesCwd(candidate: string | undefined, variants: ReadonlySet<string> | undefined): boolean {
  if (variants === undefined) return true;
  if (candidate === undefined) return false;
  if (variants.has(candidate)) return true;
  return variants.has(canonicalCwdOrSelf(candidate));
}

function normalizedKinds(kind: SearchQuery["kind"]): readonly string[] | undefined {
  if (kind === undefined) return undefined;
  return [...new Set(Array.isArray(kind) ? kind : [kind])].sort();
}

function maxCharsForKind(kind: SessionRecord["kind"]): number {
  return kind === "tool-call" || kind === "tool-result" || kind === "permission"
    ? MAX_INDEXED_TOOL_CHARS
    : MAX_INDEXED_CONVERSATION_CHARS;
}

function stripMarkdownBold(text: string): string {
  return text.replace(/\*\*/g, "");
}

function digestReadHint(actionName: string, sessionRef: unknown): string {
  const readAction = actionName === "session.search" ? "session.read" : "history.read";
  return `${readAction}({ session: ${JSON.stringify(sessionRef)}, mode: "digest" })`;
}

/**
 * Convert a plain space-separated keyword query into a safe SQLite FTS5 `MATCH` expression.
 * Returns `null` when the query contains only non-alphanumeric punctuation (signaling SQL fallback).
 */
export function buildFtsMatchQuery(query: string): string | null {
  const words = query
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const word of words) {
    const parts = word.match(/[\p{L}\p{N}]+/gu);
    if (parts === null) continue;
    for (const part of parts) {
      const lower = part.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      terms.push(`"${lower.replace(/"/g, '""')}"*`);
    }
  }
  return terms.length === 0 ? null : terms.join(" AND ");
}

async function collectFingerprints(reading: SessionReading): Promise<SessionSourceFingerprint[] | undefined> {
  if (reading.probe === undefined) return undefined;
  const result = reading.probe();
  if (Symbol.asyncIterator in result) {
    const out: SessionSourceFingerprint[] = [];
    for await (const item of result) out.push(item);
    return out;
  }
  return [...(await result)];
}

/** Compute the physical cache partition key for a binding, separating distinct superset ranks. */
export function cacheKeyOfBinding(binding: ReadingBinding): string {
  const sg = binding.reading?.storageGroup?.();
  if (sg === undefined) return `solo:${binding.instance.id}`;
  const base = `${sg.format}:${sg.root}`;
  return sg.supersetRank === undefined || sg.supersetRank === 0 ? base : `${base}#r${String(sg.supersetRank)}`;
}

/** Descriptor of a storage group suitable for `HistoryAcceleratorOffer`. */
export function descriptorOfGroup(group: StorageBindingGroup): HistoryStorageDescriptor {
  const sg = group.reader.reading?.storageGroup?.();
  return {
    key: group.key,
    format: sg?.format ?? group.reader.instance.kind,
    root: sg?.root ?? group.reader.instance.home,
    canonicalHarness: group.canonical.instance.id,
    harnesses: group.bindings.map((binding) => binding.instance.id),
  };
}

/**
 * Incremental SQLite metadata cache + FTS5 full-text search index for local harness sessions.
 */
export class HistoryIndex {
  readonly #db: Database;
  readonly #path: string;
  #closed = false;

  /** Lazily hydrated in-memory mirror of `session_meta_cache` keyed by `storageKey -> native`. */
  readonly #metaCache = new Map<string, Map<string, CachedMetaRow>>();
  /** Lazily hydrated in-memory mirror of `fts_session_state` keyed by `storageKey -> native`. */
  readonly #ftsState = new Map<string, Map<string, FtsStateRow>>();
  /** In-flight metadata sync coalescing per storage group key. */
  readonly #inflightMeta = new Map<string, Promise<Map<string, CachedMetaRow>>>();
  /** Background warmup cancellation handle. */
  #warmupController: AbortController | undefined;
  #warmupTask: Promise<void> | undefined;

  constructor(dbPath: string = ":memory:") {
    this.#path = dbPath;
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.#db = new Database(dbPath);
    if (dbPath !== ":memory:") {
      this.#db.exec("PRAGMA journal_mode = WAL;");
    }
    this.#db.exec(`
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -32000;

      CREATE TABLE IF NOT EXISTS session_meta_cache (
        storage_key   TEXT    NOT NULL,
        native        TEXT    NOT NULL,
        source_path   TEXT    NOT NULL,
        mtime_ms      INTEGER NOT NULL,
        size          INTEGER NOT NULL,
        aux_stamp     TEXT    NOT NULL DEFAULT '',
        absent        INTEGER NOT NULL DEFAULT 0,
        title         TEXT,
        cwd           TEXT,
        started_at    INTEGER,
        updated_at    INTEGER,
        parent        TEXT,
        is_subagent   INTEGER,
        PRIMARY KEY (storage_key, native)
      );
      CREATE INDEX IF NOT EXISTS idx_session_meta_updated
        ON session_meta_cache (storage_key, absent, updated_at DESC, native ASC);
      CREATE INDEX IF NOT EXISTS idx_session_meta_cwd
        ON session_meta_cache (storage_key, absent, cwd, updated_at DESC);

      CREATE TABLE IF NOT EXISTS fts_session_state (
        storage_key   TEXT    NOT NULL,
        native        TEXT    NOT NULL,
        source_path   TEXT    NOT NULL,
        mtime_ms      INTEGER NOT NULL,
        size          INTEGER NOT NULL,
        indexed_at    INTEGER NOT NULL,
        record_count  INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (storage_key, native)
      );

      CREATE TABLE IF NOT EXISTS fts_records (
        rowid         INTEGER PRIMARY KEY AUTOINCREMENT,
        storage_key   TEXT    NOT NULL,
        native        TEXT    NOT NULL,
        rec_index     INTEGER NOT NULL,
        group_index   INTEGER NOT NULL,
        kind          TEXT    NOT NULL,
        locator       TEXT    NOT NULL,
        field         TEXT    NOT NULL,
        at            INTEGER,
        total_bytes   INTEGER NOT NULL,
        body          TEXT    NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_fts_records_session
        ON fts_records (storage_key, native);
      CREATE INDEX IF NOT EXISTS idx_fts_records_kind
        ON fts_records (storage_key, kind);

      CREATE VIRTUAL TABLE IF NOT EXISTS fts_records_idx USING fts5(
        body,
        content='fts_records',
        content_rowid='rowid',
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TRIGGER IF NOT EXISTS fts_records_ai AFTER INSERT ON fts_records BEGIN
        INSERT INTO fts_records_idx(rowid, body) VALUES (new.rowid, new.body);
      END;
      CREATE TRIGGER IF NOT EXISTS fts_records_ad AFTER DELETE ON fts_records BEGIN
        INSERT INTO fts_records_idx(fts_records_idx, rowid, body) VALUES('delete', old.rowid, old.body);
      END;
    `);
    // Existing sidecar caches predate lineage metadata: add the columns and invalidate once atomically.
    const readMetaColumns = (): Set<string> =>
      new Set(
        this.#db
          .query<{ name: string }, []>("PRAGMA table_info(session_meta_cache)")
          .all()
          .map((row) => row.name),
      );
    const initialMetaColumns = readMetaColumns();
    if (!initialMetaColumns.has("parent") || !initialMetaColumns.has("is_subagent")) {
      const addColumnIfMissing = (ddl: string): boolean => {
        try {
          this.#db.exec(ddl);
          return true;
        } catch (error) {
          if (error instanceof Error && /duplicate column name/i.test(error.message)) {
            return false;
          }
          throw error;
        }
      };
      this.#db.transaction(() => {
        const metaColumns = readMetaColumns();
        let migrated = false;
        if (!metaColumns.has("parent")) {
          migrated = addColumnIfMissing("ALTER TABLE session_meta_cache ADD COLUMN parent TEXT") || migrated;
        }
        if (!metaColumns.has("is_subagent")) {
          migrated = addColumnIfMissing("ALTER TABLE session_meta_cache ADD COLUMN is_subagent INTEGER") || migrated;
        }
        // Rows cached before lineage columns existed know no lineage: clear once in the same transaction.
        if (migrated) this.#db.exec("DELETE FROM session_meta_cache");
      }).immediate();
    }
  }

  get path(): string {
    return this.#path;
  }

  get open(): boolean {
    return !this.#closed;
  }

  /** Fast O(1) count of cached and FTS5-indexed sessions without scanning disk. */
  stats(): HistoryIndexStats {
    if (this.#closed) {
      return { cachedSessions: 0, indexedSessions: 0, open: false };
    }
    const cached = this.#db
      .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM session_meta_cache")
      .get();
    const indexed = this.#db
      .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM fts_session_state")
      .get();
    return {
      cachedSessions: Number(cached?.count ?? 0),
      indexedSessions: Number(indexed?.count ?? 0),
      open: true,
    };
  }

  /** Stop any background warmup and close the SQLite handle. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#warmupController?.abort();
    const task = this.#warmupTask;
    this.#warmupController = undefined;
    this.#warmupTask = undefined;
    if (task !== undefined) {
      await task.catch(() => {});
    }
    this.#closed = true;
    this.#metaCache.clear();
    this.#ftsState.clear();
    this.#db.close();
  }

  /** Hydrate cached metadata rows for `storageKey` into memory once. */
  #loadMetaMap(storageKey: string): Map<string, CachedMetaRow> {
    const existing = this.#metaCache.get(storageKey);
    if (existing !== undefined) return existing;
    const rows = this.#db
      .query<
        {
          native: string;
          source_path: string;
          mtime_ms: number;
          size: number;
          aux_stamp: string;
          absent: number;
          title: string | null;
          cwd: string | null;
          started_at: number | null;
          updated_at: number | null;
          parent: string | null;
          is_subagent: number | null;
        },
        [string]
      >(
        "SELECT native, source_path, mtime_ms, size, aux_stamp, absent, title, cwd, started_at, updated_at, parent, is_subagent FROM session_meta_cache WHERE storage_key = ?",
      )
      .all(storageKey);
    const map = new Map<string, CachedMetaRow>();
    for (const row of rows) {
      map.set(row.native, {
        storageKey,
        native: row.native,
        sourcePath: row.source_path,
        mtimeMs: row.mtime_ms,
        size: row.size,
        auxStamp: row.aux_stamp,
        absent: row.absent !== 0,
        ...(row.title === null ? {} : { title: row.title }),
        ...(row.cwd === null ? {} : { cwd: row.cwd }),
        ...(row.started_at === null ? {} : { startedAt: row.started_at }),
        ...(row.updated_at === null ? {} : { updatedAt: row.updated_at }),
        ...(row.parent === null ? {} : { parent: row.parent }),
        ...(row.is_subagent === null ? {} : { isSubagent: row.is_subagent !== 0 }),
      });
    }
    this.#metaCache.set(storageKey, map);
    return map;
  }

  /** Hydrate FTS5 indexing state for `storageKey` into memory once. */
  #loadFtsStateMap(storageKey: string): Map<string, FtsStateRow> {
    const existing = this.#ftsState.get(storageKey);
    if (existing !== undefined) return existing;
    const rows = this.#db
      .query<{ native: string; source_path: string; mtime_ms: number; size: number }, [string]>(
        "SELECT native, source_path, mtime_ms, size FROM fts_session_state WHERE storage_key = ?",
      )
      .all(storageKey);
    const map = new Map<string, FtsStateRow>();
    for (const row of rows) {
      map.set(row.native, { sourcePath: row.source_path, mtimeMs: row.mtime_ms, size: row.size });
    }
    this.#ftsState.set(storageKey, map);
    return map;
  }

  /**
   * Synchronize on-disk metadata for one storage group via `reading.probe()`, parsing ONLY new or
   * modified files and persisting changes in one SQLite transaction.
   */
  async syncGroupMetadata(groupKey: string, binding: ReadingBinding): Promise<Map<string, CachedMetaRow> | undefined> {
    if (this.#closed || binding.reading === undefined) return undefined;
    const inflight = this.#inflightMeta.get(groupKey);
    if (inflight !== undefined) return await inflight;

    const task = (async (): Promise<Map<string, CachedMetaRow> | undefined> => {
      const fingerprints = await collectFingerprints(binding.reading!);
      if (fingerprints === undefined || this.#closed) return undefined;

      const cache = this.#loadMetaMap(groupKey);
      const seenNatives = new Set<string>();
      const inlineUpdates: CachedMetaRow[] = [];
      const needResolve: SessionSourceFingerprint[] = [];

      for (const fp of fingerprints) {
        seenNatives.add(fp.native);
        const auxStamp = fp.auxStamp ?? "";
        const prev = cache.get(fp.native);
        if (
          prev !== undefined &&
          prev.sourcePath === fp.sourcePath &&
          prev.mtimeMs === fp.mtimeMs &&
          prev.size === fp.size &&
          prev.auxStamp === auxStamp
        ) {
          continue;
        }
        if (fp.info !== undefined) {
          inlineUpdates.push({
            storageKey: groupKey,
            native: fp.native,
            sourcePath: fp.sourcePath,
            mtimeMs: fp.mtimeMs,
            size: fp.size,
            auxStamp,
            absent: false,
            ...(fp.info.title === undefined ? {} : { title: fp.info.title }),
            ...(fp.info.cwd === undefined ? {} : { cwd: fp.info.cwd }),
            ...(fp.info.startedAt === undefined ? {} : { startedAt: fp.info.startedAt }),
            ...(fp.info.updatedAt === undefined ? {} : { updatedAt: fp.info.updatedAt }),
            ...(fp.info.parent === undefined ? {} : { parent: fp.info.parent }),
            ...(fp.info.isSubagent === undefined ? {} : { isSubagent: fp.info.isSubagent }),
          });
        } else {
          needResolve.push(fp);
        }
      }

      const deleted: string[] = [];
      for (const native of cache.keys()) {
        if (!seenNatives.has(native)) deleted.push(native);
      }

      const resolvedRows: CachedMetaRow[] = [...inlineUpdates];
      if (needResolve.length > 0 && !this.#closed) {
        const byNative = new Map<string, SessionSourceFingerprint>();
        for (const fp of needResolve) byNative.set(fp.native, fp);
        const filter: SessionFilter | undefined =
          needResolve.length === fingerprints.length ? undefined : { natives: needResolve.map((fp) => fp.native) };
        const foundNatives = new Set<string>();
        for await (const info of binding.reading!.list(filter)) {
          const fp = byNative.get(info.id.native);
          if (fp === undefined) continue;
          foundNatives.add(info.id.native);
          resolvedRows.push({
            storageKey: groupKey,
            native: fp.native,
            sourcePath: fp.sourcePath,
            mtimeMs: fp.mtimeMs,
            size: fp.size,
            auxStamp: fp.auxStamp ?? "",
            absent: false,
            ...(info.title === undefined ? {} : { title: info.title }),
            ...(info.cwd === undefined ? {} : { cwd: info.cwd }),
            ...(info.startedAt === undefined ? {} : { startedAt: info.startedAt }),
            ...(info.updatedAt === undefined ? {} : { updatedAt: info.updatedAt }),
            ...(info.parent === undefined ? {} : { parent: info.parent }),
            ...(info.isSubagent === undefined ? {} : { isSubagent: info.isSubagent }),
          });
        }
        // Cache negative resolution at the current (mtimeMs, size) so empty sources are not re-opened repeatedly.
        for (const fp of needResolve) {
          if (foundNatives.has(fp.native)) continue;
          resolvedRows.push({
            storageKey: groupKey,
            native: fp.native,
            sourcePath: fp.sourcePath,
            mtimeMs: fp.mtimeMs,
            size: fp.size,
            auxStamp: fp.auxStamp ?? "",
            absent: true,
          });
        }
      }

      if ((resolvedRows.length > 0 || deleted.length > 0) && !this.#closed) {
        const upsertStmt = this.#db.query(
          `INSERT INTO session_meta_cache
            (storage_key, native, source_path, mtime_ms, size, aux_stamp, absent, title, cwd, started_at, updated_at, parent, is_subagent)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(storage_key, native) DO UPDATE SET
            source_path = excluded.source_path,
            mtime_ms    = excluded.mtime_ms,
            size        = excluded.size,
            aux_stamp   = excluded.aux_stamp,
            absent      = excluded.absent,
            title       = excluded.title,
            cwd         = excluded.cwd,
            started_at  = excluded.started_at,
            updated_at  = excluded.updated_at,
            parent      = excluded.parent,
            is_subagent = excluded.is_subagent`,
        );
        const delMetaStmt = this.#db.query("DELETE FROM session_meta_cache WHERE storage_key = ? AND native = ?");
        const delFtsRecsStmt = this.#db.query("DELETE FROM fts_records WHERE storage_key = ? AND native = ?");
        const delFtsStateStmt = this.#db.query("DELETE FROM fts_session_state WHERE storage_key = ? AND native = ?");
        const ftsMap = this.#ftsState.get(groupKey);

        this.#db.transaction(() => {
          for (const row of resolvedRows) {
            upsertStmt.run(
              row.storageKey,
              row.native,
              row.sourcePath,
              row.mtimeMs,
              row.size,
              row.auxStamp,
              row.absent ? 1 : 0,
              row.title ?? null,
              row.cwd ?? null,
              row.startedAt ?? null,
              row.updatedAt ?? null,
              row.parent ?? null,
              row.isSubagent === undefined ? null : row.isSubagent ? 1 : 0,
            );
            cache.set(row.native, row);
            if (row.absent) {
              delFtsRecsStmt.run(groupKey, row.native);
              delFtsStateStmt.run(groupKey, row.native);
              ftsMap?.delete(row.native);
            }
          }
          for (const native of deleted) {
            delMetaStmt.run(groupKey, native);
            delFtsRecsStmt.run(groupKey, native);
            delFtsStateStmt.run(groupKey, native);
            cache.delete(native);
            ftsMap?.delete(native);
          }
        })();
      }

      return cache;
    })();

    this.#inflightMeta.set(groupKey, task as Promise<Map<string, CachedMetaRow>>);
    try {
      return await task;
    } finally {
      if (this.#inflightMeta.get(groupKey) === task) {
        this.#inflightMeta.delete(groupKey);
      }
    }
  }

  /**
   * List sessions for one binding using the incremental SQLite cache when `probe()` is supported,
   * falling back directly to `reading.list(filter)` otherwise.
   */
  async listForBinding(
    binding: ReadingBinding,
    filter?: { readonly cwd?: string; readonly since?: number; readonly limit?: number },
    attributeHarness?: HarnessId,
  ): Promise<SessionInfo[]> {
    const reading = binding.reading;
    if (reading === undefined) return [];
    const targetHarness = attributeHarness ?? binding.instance.id;
    const cacheKey = cacheKeyOfBinding(binding);

    const cached = await this.syncGroupMetadata(cacheKey, binding);
    if (cached === undefined) {
      const items: SessionInfo[] = [];
      const sideFilter =
        filter?.cwd === undefined && filter?.since === undefined && filter?.limit === undefined
          ? undefined
          : ({
              ...(filter?.cwd === undefined ? {} : { cwd: filter.cwd }),
              ...(filter?.since === undefined ? {} : { since: filter.since as never }),
              ...(filter?.limit === undefined ? {} : { limit: filter.limit }),
            } as SessionFilter);
      for await (const info of reading.list(sideFilter)) {
        if (filter?.since !== undefined && (info.updatedAt === undefined || info.updatedAt < filter.since)) continue;
        items.push({
          ...info,
          id: sessionId(targetHarness, info.id.native),
        });
        if (filter?.limit !== undefined && items.length >= filter.limit) break;
      }
      return items;
    }

    const variants = cwdVariants(filter?.cwd);
    const items: SessionInfo[] = [];
    for (const row of cached.values()) {
      if (row.absent) continue;
      if (!matchesCwd(row.cwd, variants)) continue;
      if (filter?.since !== undefined && (row.updatedAt === undefined || row.updatedAt < filter.since)) continue;
      items.push({
        id: sessionId(targetHarness, NativeSessionIdSchema.parse(row.native)),
        ...(row.title === undefined ? {} : { title: row.title }),
        ...(row.cwd === undefined ? {} : { cwd: row.cwd }),
        ...(row.startedAt === undefined ? {} : { startedAt: timestamp(row.startedAt) }),
        ...(row.updatedAt === undefined ? {} : { updatedAt: timestamp(row.updatedAt) }),
        ...(row.parent === undefined ? {} : { parent: row.parent }),
        ...(row.isSubagent === undefined ? {} : { isSubagent: row.isSubagent }),
      });
    }
    if (filter?.limit !== undefined && items.length > filter.limit) {
      items.sort((a, b) => (b.updatedAt ?? -Infinity) - (a.updatedAt ?? -Infinity) || a.id.native.localeCompare(b.id.native));
      return items.slice(0, filter.limit);
    }
    return items;
  }

  /**
   * List sessions across all readable storage groups in parallel using the incremental SQLite cache.
   */
  async listStorageGroups(
    groups: readonly StorageBindingGroup[],
    filter?: { readonly cwd?: string; readonly since?: number; readonly limit?: number },
  ): Promise<{
    groups: Array<{ group: StorageBindingGroup; items: SessionInfo[] }>;
    unreadable: Array<{ harness: HarnessId; reason: string }>;
  }> {
    const scanned = await Promise.all(
      groups.map(async (group) => {
        try {
          const items = await this.listForBinding(group.reader, filter, group.canonical.instance.id);
          return { group, items, error: undefined };
        } catch (error) {
          return {
            group,
            items: [] as SessionInfo[],
            error: {
              harness: group.reader.instance.id,
              reason: error instanceof Error ? error.message : String(error),
            },
          };
        }
      }),
    );
    const unreadable: Array<{ harness: HarnessId; reason: string }> = [];
    for (const entry of scanned) {
      if (entry.error !== undefined) unreadable.push(entry.error);
    }
    return {
      groups: scanned.map(({ group, items }) => ({ group, items })),
      unreadable,
    };
  }

  /**
   * Read records from one session and prepare compact FTS5 drafts preserving exact locators,
   * group indices, fields, and full UTF-8 byte lengths.
   */
  async #extractSessionRecords(reading: SessionReading, id: SessionId): Promise<IndexedRecordDraft[]> {
    const drafts: IndexedRecordDraft[] = [];
    let recIndex = 0;
    let lastLocator: SessionRecord["locator"] | undefined;
    let groupIndex = 0;
    for await (const record of reading.read(id)) {
      if (lastLocator !== undefined && sameLocatorPosition(reading, lastLocator, record.locator)) {
        groupIndex += 1;
      } else {
        lastLocator = record.locator;
        groupIndex = 0;
      }
      const text = recordText(record);
      if (text !== undefined && text.trim().length > 0) {
        const totalBytes = Buffer.byteLength(text, "utf8");
        const maxChars = maxCharsForKind(record.kind);
        const body = text.length > maxChars ? text.slice(0, maxChars) : text;
        drafts.push({
          recIndex,
          groupIndex,
          kind: record.kind,
          locator: record.locator,
          field: searchReadField(record),
          ...(record.at === undefined ? {} : { at: record.at }),
          totalBytes,
          body,
        });
        if (drafts.length >= MAX_RECORDS_PER_SESSION) break;
      }
      recIndex += 1;
    }
    return drafts;
  }

  /** Persist a batch of indexed sessions into `fts_records` + `fts_session_state` atomically. */
  #commitIndexedBatch(
    batch: ReadonlyArray<{
      readonly storageKey: string;
      readonly native: string;
      readonly sourcePath: string;
      readonly mtimeMs: number;
      readonly size: number;
      readonly drafts: readonly IndexedRecordDraft[];
    }>,
  ): void {
    if (batch.length === 0 || this.#closed) return;
    const delRecs = this.#db.query("DELETE FROM fts_records WHERE storage_key = ? AND native = ?");
    const insRec = this.#db.query(
      `INSERT INTO fts_records
        (storage_key, native, rec_index, group_index, kind, locator, field, at, total_bytes, body)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const upsertState = this.#db.query(
      `INSERT INTO fts_session_state
        (storage_key, native, source_path, mtime_ms, size, indexed_at, record_count)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(storage_key, native) DO UPDATE SET
        source_path  = excluded.source_path,
        mtime_ms     = excluded.mtime_ms,
        size         = excluded.size,
        indexed_at   = excluded.indexed_at,
        record_count = excluded.record_count`,
    );
    const now = Date.now();
    this.#db.transaction(() => {
      for (const item of batch) {
        delRecs.run(item.storageKey, item.native);
        for (const draft of item.drafts) {
          insRec.run(
            item.storageKey,
            item.native,
            draft.recIndex,
            draft.groupIndex,
            draft.kind,
            draft.locator,
            draft.field,
            draft.at ?? null,
            draft.totalBytes,
            draft.body,
          );
        }
        upsertState.run(
          item.storageKey,
          item.native,
          item.sourcePath,
          item.mtimeMs,
          item.size,
          now,
          item.drafts.length,
        );
        const stateMap = this.#loadFtsStateMap(item.storageKey);
        stateMap.set(item.native, {
          sourcePath: item.sourcePath,
          mtimeMs: item.mtimeMs,
          size: item.size,
        });
      }
    })();
  }

  /**
   * Ensure the native SQLite FTS5 index is caught up for all target sessions not covered by an
   * active accelerator, ordered newest-first within `syncBudgetMs`.
   *
   * Returns the number of sessions still pending indexing if the budget elapsed.
   */
  async syncFts(
    groups: readonly StorageBindingGroup[],
    opts: {
      readonly cwd?: string;
      readonly since?: number;
      readonly covered?: ReadonlyMap<string, { readonly coversSource?: (sourcePath: string, mtimeMs?: number) => boolean }>;
      readonly syncBudgetMs?: number;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<{ readonly pending: number; readonly unreadable: Array<{ harness: HarnessId; reason: string }> }> {
    if (this.#closed) return { pending: 0, unreadable: [] };
    const budgetMs = opts.syncBudgetMs ?? DEFAULT_SYNC_BUDGET_MS;
    const deadline = Number.isFinite(budgetMs) ? performance.now() + budgetMs : Number.POSITIVE_INFINITY;
    const variants = cwdVariants(opts.cwd);
    const unreadable: Array<{ harness: HarnessId; reason: string }> = [];

    interface WorkItem {
      readonly storageKey: string;
      readonly reading: SessionReading;
      readonly readerHarness: HarnessId;
      readonly native: string;
      readonly sourcePath: string;
      readonly mtimeMs: number;
      readonly size: number;
      readonly updatedAt: number;
    }

    const work: WorkItem[] = [];

    await Promise.all(
      groups.map(async (group) => {
        const reading = group.reader.reading;
        if (reading === undefined) return;
        const cov = opts.covered?.get(group.key);
        // Fully covered group with no per-source exclusions needs zero native FTS5 work.
        if (cov !== undefined && cov.coversSource === undefined) return;
        const cacheKey = cacheKeyOfBinding(group.reader);

        try {
          const metaMap = await this.syncGroupMetadata(cacheKey, group.reader);
          if (metaMap !== undefined) {
            const ftsMap = this.#loadFtsStateMap(cacheKey);
            for (const row of metaMap.values()) {
              if (row.absent) continue;
              if (!matchesCwd(row.cwd, variants)) continue;
              if (opts.since !== undefined && (row.updatedAt === undefined || row.updatedAt < opts.since)) continue;
              if (cov?.coversSource?.(row.sourcePath, row.mtimeMs) === true) continue;
              const prev = ftsMap.get(row.native);
              if (
                prev !== undefined &&
                prev.sourcePath === row.sourcePath &&
                prev.mtimeMs === row.mtimeMs &&
                prev.size === row.size
              ) {
                continue;
              }
              work.push({
                storageKey: cacheKey,
                reading,
                readerHarness: group.reader.instance.id,
                native: row.native,
                sourcePath: row.sourcePath,
                mtimeMs: row.mtimeMs,
                size: row.size,
                updatedAt: row.updatedAt ?? row.mtimeMs,
              });
            }
          } else {
            // Custom/mock `SessionReading` without `probe()`: index directly from `list()`.
            const listed: SessionInfo[] = [];
            for await (const info of reading.list()) {
              if (!matchesCwd(info.cwd, variants)) continue;
              if (opts.since !== undefined && (info.updatedAt === undefined || info.updatedAt < opts.since)) continue;
              listed.push(info);
            }
            const upsertMeta = this.#db.query(
              `INSERT INTO session_meta_cache
                (storage_key, native, source_path, mtime_ms, size, aux_stamp, absent, title, cwd, started_at, updated_at, parent, is_subagent)
               VALUES (?, ?, ?, ?, ?, '', 0, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(storage_key, native) DO UPDATE SET
                title = excluded.title,
                cwd = excluded.cwd,
                started_at = excluded.started_at,
                updated_at = excluded.updated_at,
                parent = excluded.parent,
                is_subagent = excluded.is_subagent,
                absent = 0`,
            );
            this.#db.transaction(() => {
              for (const info of listed) {
                upsertMeta.run(
                  cacheKey,
                  info.id.native,
                  `mem:${cacheKey}:${info.id.native}`,
                  info.updatedAt ?? 0,
                  0,
                  info.title ?? null,
                  info.cwd ?? null,
                  info.startedAt ?? null,
                  info.updatedAt ?? null,
                  info.parent ?? null,
                  info.isSubagent === undefined ? null : info.isSubagent ? 1 : 0,
                );
              }
            })();
            for (const info of listed) {
              work.push({
                storageKey: cacheKey,
                reading,
                readerHarness: group.reader.instance.id,
                native: info.id.native,
                sourcePath: `mem:${cacheKey}:${info.id.native}`,
                mtimeMs: info.updatedAt ?? 0,
                size: 0,
                updatedAt: info.updatedAt ?? 0,
              });
            }
          }
        } catch (error) {
          unreadable.push({
            harness: group.reader.instance.id,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }),
    );

    if (work.length === 0) return { pending: 0, unreadable };

    // Index most recently updated sessions first so recent work is immediately searchable even if budgeted.
    work.sort((a, b) => b.updatedAt - a.updatedAt || a.native.localeCompare(b.native));

    let completed = 0;
    for (let offset = 0; offset < work.length; offset += FTS_COMMIT_BATCH) {
      if (this.#closed || opts.signal?.aborted) break;
      if (completed > 0 && performance.now() >= deadline) break;
      const slice = work.slice(offset, offset + FTS_COMMIT_BATCH);
      const extracted = await mapWithConcurrency(slice, 8, async (item) => {
        if (this.#closed || opts.signal?.aborted) return null;
        try {
          const drafts = await this.#extractSessionRecords(item.reading, sessionId(item.readerHarness, item.native));
          return {
            storageKey: item.storageKey,
            native: item.native,
            sourcePath: item.sourcePath,
            mtimeMs: item.mtimeMs,
            size: item.size,
            drafts,
          };
        } catch {
          return null;
        }
      });
      const ready = extracted.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
      this.#commitIndexedBatch(ready);
      completed += slice.length;
    }

    return { pending: Math.max(0, work.length - completed), unreadable };
  }

  /** Kick off low-priority background indexing for remaining sessions without blocking callers. */
  scheduleWarmup(groups: readonly StorageBindingGroup[], accelerators?: readonly HistoryAcceleratorOffer[]): void {
    if (this.#closed || this.#warmupTask !== undefined || groups.length === 0) return;
    const controller = new AbortController();
    this.#warmupController = controller;
    this.#warmupTask = (async () => {
      try {
        const covered = await this.#resolveAcceleratorCoverage(groups, accelerators, undefined);
        // Yield briefly before starting background work so startup stays snappy.
        await new Promise<void>((resolveTimer) => {
          const timer = setTimeout(resolveTimer, 50);
          controller.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolveTimer();
          }, { once: true });
        });
        if (controller.signal.aborted || this.#closed) return;
        await this.syncFts(groups, {
          covered: covered.byGroup,
          syncBudgetMs: Number.POSITIVE_INFINITY,
          signal: controller.signal,
        });
      } catch {
        // Background warmup never surfaces errors.
      } finally {
        if (this.#warmupController === controller) {
          this.#warmupController = undefined;
          this.#warmupTask = undefined;
        }
      }
    })();
  }

  async #resolveAcceleratorCoverage(
    groups: readonly StorageBindingGroup[],
    accelerators: readonly HistoryAcceleratorOffer[] | undefined,
    kind: SearchQuery["kind"],
  ): Promise<{
    readonly byGroup: Map<string, { readonly accelerator: HistoryAcceleratorOffer; readonly coversSource?: (sourcePath: string, mtimeMs?: number) => boolean }>;
    readonly byAccelerator: Map<HistoryAcceleratorOffer, HistoryStorageDescriptor[]>;
  }> {
    const byGroup = new Map<string, { readonly accelerator: HistoryAcceleratorOffer; readonly coversSource?: (sourcePath: string, mtimeMs?: number) => boolean }>();
    const byAccelerator = new Map<HistoryAcceleratorOffer, HistoryStorageDescriptor[]>();
    // External accelerators do not filter by Niwa's exact SessionRecordKind taxonomy.
    if (accelerators === undefined || accelerators.length === 0 || kind !== undefined) {
      return { byGroup, byAccelerator };
    }
    const descriptors = groups.map(descriptorOfGroup);
    const descriptorByKey = new Map(descriptors.map((desc) => [desc.key, desc] as const));

    const results = await Promise.all(
      accelerators.map(async (accelerator) => {
        try {
          const cov: HistoryAcceleratorCoverage = await accelerator.coverage(descriptors);
          return { accelerator, cov };
        } catch {
          return { accelerator, cov: { groups: new Map() } };
        }
      }),
    );

    for (const { accelerator, cov } of results) {
      for (const [key, spec] of cov.groups) {
        if (byGroup.has(key)) continue;
        const descriptor = descriptorByKey.get(key);
        if (descriptor === undefined) continue;
        byGroup.set(key, {
          accelerator,
          ...(spec.coversSource === undefined ? {} : { coversSource: spec.coversSource }),
        });
        const list = byAccelerator.get(accelerator);
        if (list === undefined) byAccelerator.set(accelerator, [descriptor]);
        else list.push(descriptor);
      }
    }

    return { byGroup, byAccelerator };
  }

  /** Execute a native SQLite FTS5 search over `targetStorageKeys`. */
  #queryNativeFts(
    query: string,
    targetStorageKeys: readonly string[],
    opts: {
      readonly kinds?: readonly string[];
      readonly cwd?: string;
      readonly since?: number;
      readonly excludeCovered?: ReadonlyMap<string, { readonly coversSource?: (sourcePath: string, mtimeMs?: number) => boolean }>;
      readonly maxMatches: number;
    },
  ): Array<{
    readonly storageKey: string;
    readonly native: string;
    readonly recIndex: number;
    readonly groupIndex: number;
    readonly kind: string;
    readonly locator: string;
    readonly field: "text" | "input" | "output" | "summary" | "raw";
    readonly at?: number;
    readonly totalBytes: number;
    readonly snippet: string;
    readonly truncated: boolean;
    readonly title?: string;
    readonly cwd?: string;
  }> {
    if (this.#closed || targetStorageKeys.length === 0 || opts.maxMatches <= 0) return [];
    const ftsExpr = buildFtsMatchQuery(query);
    const keyPlaceholders = targetStorageKeys.map(() => "?").join(", ");
    const where: string[] = [`r.storage_key IN (${keyPlaceholders})`, "(m.absent IS NULL OR m.absent = 0)"];
    const params: Array<string | number> = [];

    if (ftsExpr !== null) {
      where.unshift("fts_records_idx MATCH ?");
      params.push(ftsExpr);
    }
    params.push(...targetStorageKeys);

    if (opts.kinds !== undefined && opts.kinds.length > 0) {
      where.push(`r.kind IN (${opts.kinds.map(() => "?").join(", ")})`);
      params.push(...opts.kinds);
    }

    const variants = cwdVariants(opts.cwd);
    if (variants !== undefined) {
      const list = [...variants];
      where.push(`m.cwd IN (${list.map(() => "?").join(", ")})`);
      params.push(...list);
    }

    if (opts.since !== undefined) {
      where.push("COALESCE(m.updated_at, r.at, 0) >= ?");
      params.push(opts.since);
    }

    // Over-fetch slightly so exact post-filtering (punctuation / multi-word verification / covered exclusions) still fills the page.
    const sqlLimit = Math.min(Math.max(opts.maxMatches * 6, 120), 6_000);
    params.push(sqlLimit);

    let rows: FtsCandidateRow[];
    if (ftsExpr !== null) {
      rows = this.#db
        .query<FtsCandidateRow, Array<string | number>>(
          `SELECT
             r.storage_key, r.native, r.rec_index, r.group_index, r.kind, r.locator, r.field,
             r.at, r.total_bytes, r.body, m.source_path, m.mtime_ms, m.title, m.cwd, m.updated_at
           FROM fts_records_idx
           JOIN fts_records r ON r.rowid = fts_records_idx.rowid
           LEFT JOIN session_meta_cache m ON m.storage_key = r.storage_key AND m.native = r.native
           WHERE ${where.join(" AND ")}
           ORDER BY bm25(fts_records_idx) ASC, COALESCE(r.at, m.updated_at, 0) DESC, r.storage_key ASC, r.native ASC, r.rec_index ASC
           LIMIT ?`,
        )
        .all(...params);
    } else {
      // Punctuation-only query: fall back to case-insensitive substring check without touching FTS5 parser.
      const firstWord = query.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      where.push("INSTR(LOWER(r.body), ?) > 0");
      params.splice(params.length - 1, 0, firstWord);
      rows = this.#db
        .query<FtsCandidateRow, Array<string | number>>(
          `SELECT
             r.storage_key, r.native, r.rec_index, r.group_index, r.kind, r.locator, r.field,
             r.at, r.total_bytes, r.body, m.source_path, m.mtime_ms, m.title, m.cwd, m.updated_at
           FROM fts_records r
           LEFT JOIN session_meta_cache m ON m.storage_key = r.storage_key AND m.native = r.native
           WHERE ${where.join(" AND ")}
           ORDER BY COALESCE(r.at, m.updated_at, 0) DESC, r.storage_key ASC, r.native ASC, r.rec_index ASC
           LIMIT ?`,
        )
        .all(...params);
    }

    const out: Array<{
      readonly storageKey: string;
      readonly native: string;
      readonly recIndex: number;
      readonly groupIndex: number;
      readonly kind: string;
      readonly locator: string;
      readonly field: "text" | "input" | "output" | "summary" | "raw";
      readonly at?: number;
      readonly totalBytes: number;
      readonly snippet: string;
      readonly truncated: boolean;
      readonly title?: string;
      readonly cwd?: string;
    }> = [];

    for (const row of rows) {
      const cov = opts.excludeCovered?.get(row.storage_key);
      if (cov !== undefined) {
        if (cov.coversSource === undefined) continue;
        if (row.source_path !== null && cov.coversSource(row.source_path, row.mtime_ms ?? undefined)) continue;
      }
      const matched = matchTextDetailed(row.body, query);
      if (matched === undefined) continue;
      const bodyBytes = Buffer.byteLength(row.body, "utf8");
      const truncated = matched.truncated || bodyBytes < row.total_bytes;
      out.push({
        storageKey: row.storage_key,
        native: row.native,
        recIndex: row.rec_index,
        groupIndex: row.group_index,
        kind: row.kind,
        locator: row.locator,
        field: row.field,
        ...((row.at ?? row.updated_at) === null ? {} : { at: (row.at ?? row.updated_at)! }),
        totalBytes: row.total_bytes,
        snippet: matched.snippet,
        truncated,
        ...(row.title === null ? {} : { title: row.title }),
        ...(row.cwd === null ? {} : { cwd: row.cwd }),
      });
      if (out.length >= opts.maxMatches) break;
    }

    return out;
  }

  /**
   * Universal cross-session full-text search across `groups`, transparently merging healthy
   * accelerator results (e.g. `cass`) with native SQLite FTS5 results for all uncovered harnesses
   * and fresher/compressed sources.
   */
  async searchCrossSession(
    groups: readonly StorageBindingGroup[],
    input: CrossSessionSearchInput,
    options: CrossSessionSearchOptions = {},
  ): Promise<CrossSessionSearchResult> {
    if (input.offset !== undefined && input.cursor !== undefined) {
      throw new ValidationError("offset and cursor cannot be combined");
    }
    const actionName = options.actionName ?? "history.search";
    const limit = input.limit ?? DEFAULT_SEARCH_LIMIT;
    const kinds = normalizedKinds(input.kind);
    const filterHash = hashCursorFilter({
      query: input.query.trim(),
      kind: kinds ?? null,
      harness: input.harness ?? null,
      cwd: input.cwd ?? null,
      since: input.since ?? null,
    });
    const offset =
      input.cursor !== undefined
        ? decodeCursor(input.cursor, {
            action: actionName,
            filterHash,
            keySchema: CrossSearchCursorKeySchema,
          }).key.offset
        : (input.offset ?? 0);

    if (groups.length === 0) return { matches: [] };

    const groupByKey = new Map(groups.map((group) => [group.key, group] as const));
    const fetchTarget = Math.min(offset + limit + 1, MAX_MERGE_FETCH);

    const coverage = await this.#resolveAcceleratorCoverage(groups, options.accelerators, input.kind);

    // Run accelerators in parallel with native FTS5 sync for uncovered groups/sources.
    const acceleratorPromises = [...coverage.byAccelerator.entries()].map(async ([accelerator, accGroups]) => {
      try {
        const res = await accelerator.search({
          query: input.query,
          groups: accGroups,
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
          ...(input.since === undefined ? {} : { since: input.since }),
          ...(kinds === undefined ? {} : { kind: kinds }),
          limit: fetchTarget,
          offset: 0,
        });
        return { accelerator, groups: accGroups, hits: res.hits, hasMore: res.hasMore === true, failed: false };
      } catch {
        return { accelerator, groups: accGroups, hits: [] as readonly HistoryAcceleratorHit[], hasMore: false, failed: true };
      }
    });

    const initialCovered = new Map<string, { readonly coversSource?: (sourcePath: string, mtimeMs?: number) => boolean }>();
    for (const [key, entry] of coverage.byGroup) {
      initialCovered.set(key, entry.coversSource === undefined ? {} : { coversSource: entry.coversSource });
    }

    const [accOutcomes, initialSync] = await Promise.all([
      Promise.all(acceleratorPromises),
      this.syncFts(groups, {
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        ...(input.since === undefined ? {} : { since: input.since }),
        covered: initialCovered,
        ...(options.syncBudgetMs === undefined ? {} : { syncBudgetMs: options.syncBudgetMs }),
      }),
    ]);

    let pendingIndex = initialSync.pending;
    const unreadable = [...initialSync.unreadable];
    const effectiveCovered = new Map(initialCovered);

    // If any accelerator failed at query time, fall back cleanly to native FTS5 for its groups.
    const failedGroups: StorageBindingGroup[] = [];
    for (const outcome of accOutcomes) {
      if (!outcome.failed) continue;
      for (const desc of outcome.groups) {
        effectiveCovered.delete(desc.key);
        const group = groupByKey.get(desc.key);
        if (group !== undefined) failedGroups.push(group);
      }
    }
    if (failedGroups.length > 0) {
      const fallbackSync = await this.syncFts(failedGroups, {
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        ...(input.since === undefined ? {} : { since: input.since }),
        ...(options.syncBudgetMs === undefined ? {} : { syncBudgetMs: options.syncBudgetMs }),
      });
      pendingIndex += fallbackSync.pending;
      unreadable.push(...fallbackSync.unreadable);
    }

    // Determine which cache keys should be queried from native FTS5, mapping cacheKey <-> group.key.
    const cacheKeyToGroupKey = new Map<string, string>();
    const excludeCoveredByCacheKey = new Map<string, { readonly coversSource?: (sourcePath: string, mtimeMs?: number) => boolean }>();
    const nativeKeys: string[] = [];
    for (const group of groups) {
      const ck = cacheKeyOfBinding(group.reader);
      cacheKeyToGroupKey.set(ck, group.key);
      const cov = effectiveCovered.get(group.key);
      if (cov !== undefined) excludeCoveredByCacheKey.set(ck, cov);
      if (cov === undefined || cov.coversSource !== undefined) {
        nativeKeys.push(ck);
      }
    }

    const nativeHits = this.#queryNativeFts(input.query, nativeKeys, {
      ...(kinds === undefined ? {} : { kinds }),
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(input.since === undefined ? {} : { since: input.since }),
      excludeCovered: excludeCoveredByCacheKey,
      maxMatches: fetchTarget,
    });

    const attributeFor = (storageKey: string, native: string): CrossSessionAttribution => {
      const group = groupByKey.get(storageKey);
      const defaultHarness = group?.canonical.instance.id ?? (storageKey as HarnessId);
      if (options.attribute !== undefined) {
        return options.attribute(storageKey, defaultHarness, native);
      }
      const id = sessionId(defaultHarness, native);
      return { session: id, readHintSession: { harness: id.harness, native: id.native } };
    };

    interface RankedMatch {
      readonly match: CrossSessionMatch;
      readonly source: "native" | "accelerator";
      readonly sourceRank: number;
      readonly sessionKey: string;
      readonly dedupeKey: string;
    }

    const rankedNative: RankedMatch[] = [];
    const nativeSessionKeys = new Set<string>();
    for (const [rank, hit] of nativeHits.entries()) {
      const groupKey = cacheKeyToGroupKey.get(hit.storageKey) ?? hit.storageKey;
      const attr = attributeFor(groupKey, hit.native);
      const sessionKey = `${groupKey}\u0000${hit.native}`;
      nativeSessionKeys.add(sessionKey);
      const match: CrossSessionMatch = {
        session: attr.session,
        ...(attr.ref === undefined ? {} : { ref: attr.ref }),
        ...(attr.sessionId === undefined ? {} : { sessionId: attr.sessionId }),
        ...(hit.title === undefined ? {} : { title: hit.title }),
        ...(hit.cwd === undefined ? {} : { cwd: hit.cwd }),
        ...(hit.at === undefined ? {} : { at: hit.at }),
        index: hit.recIndex,
        kind: hit.kind,
        locator: hit.locator,
        snippet: hit.snippet,
        ...(hit.truncated
          ? {
              truncated: true as const,
              totalBytes: hit.totalBytes,
              readHint: searchReadHint(
                actionName,
                hit.locator,
                hit.groupIndex,
                hit.field,
                attr.readHintSession ?? { harness: attr.session.harness, native: attr.session.native },
              ),
            }
          : {}),
      };
      rankedNative.push({
        match,
        source: "native",
        sourceRank: rank,
        sessionKey,
        dedupeKey: `${sessionKey}\u0000${hit.locator}\u0000${String(hit.recIndex)}`,
      });
    }

    const rankedAcc: RankedMatch[] = [];
    let accHasMore = false;
    const seenAccKeys = new Set<string>();
    const variants = cwdVariants(input.cwd);
    for (const outcome of accOutcomes) {
      if (outcome.failed) continue;
      if (outcome.hasMore) accHasMore = true;
      for (const hit of outcome.hits) {
        if (!groupByKey.has(hit.storageKey)) continue;
        if (!matchesCwd(hit.cwd, variants)) continue;
        if (input.since !== undefined && hit.at !== undefined && hit.at < input.since) continue;
        const sessionKey = `${hit.storageKey}\u0000${hit.native}`;
        // Prefer fresher native FTS5 hits (with exact locators) when a session was indexed natively.
        if (nativeSessionKeys.has(sessionKey)) continue;

        const attr = attributeFor(hit.storageKey, hit.native);
        const rawText = hit.content ?? stripMarkdownBold(hit.snippet);
        const detailed = matchTextDetailed(rawText, input.query);
        const flatFallback = previewText(stripMarkdownBold(hit.snippet).replace(/\s+/g, " ").trim(), MAX_SEARCH_SNIPPET_CHARS);
        const snippet = detailed?.snippet ?? flatFallback.text;
        const truncated = hit.truncated === true || (detailed?.truncated ?? flatFallback.truncated);
        const totalBytes = Buffer.byteLength(rawText, "utf8");
        const index = hit.index ?? 0;
        const locator = hit.locator ?? `accel:line:${String(index)}`;
        const dedupeKey = `${sessionKey}\u0000${locator}\u0000${snippet}`;
        if (seenAccKeys.has(dedupeKey)) continue;
        seenAccKeys.add(dedupeKey);

        const match: CrossSessionMatch = {
          session: attr.session,
          ...(attr.ref === undefined ? {} : { ref: attr.ref }),
          ...(attr.sessionId === undefined ? {} : { sessionId: attr.sessionId }),
          ...(hit.title === undefined ? {} : { title: hit.title }),
          ...(hit.cwd === undefined ? {} : { cwd: hit.cwd }),
          ...(hit.at === undefined ? {} : { at: hit.at }),
          index,
          kind: hit.kind || "message",
          locator,
          snippet,
          ...(truncated
            ? {
                truncated: true as const,
                totalBytes,
                readHint: digestReadHint(
                  actionName,
                  attr.readHintSession ?? { harness: attr.session.harness, native: attr.session.native },
                ),
              }
            : {}),
        };
        rankedAcc.push({
          match,
          source: "accelerator",
          sourceRank: rankedAcc.length,
          sessionKey,
          dedupeKey,
        });
      }
    }

    let merged: CrossSessionMatch[];
    if (rankedNative.length === 0) {
      merged = rankedAcc.map((item) => item.match);
    } else if (rankedAcc.length === 0) {
      merged = rankedNative.map((item) => item.match);
    } else {
      const combined = [...rankedNative, ...rankedAcc];
      combined.sort((a, b) => {
        const scoreDiff = 1 / (RRF_K + b.sourceRank) - 1 / (RRF_K + a.sourceRank);
        if (scoreDiff !== 0) return scoreDiff;
        const timeDiff = (b.match.at ?? -Infinity) - (a.match.at ?? -Infinity);
        if (timeDiff !== 0) return timeDiff;
        const harnessDiff = a.match.session.harness.localeCompare(b.match.session.harness);
        if (harnessDiff !== 0) return harnessDiff;
        const nativeDiff = a.match.session.native.localeCompare(b.match.session.native);
        if (nativeDiff !== 0) return nativeDiff;
        return a.match.index - b.match.index;
      });
      merged = combined.map((item) => item.match);
    }

    const page = merged.slice(offset, offset + limit);
    const hasMore = merged.length > offset + limit || (accHasMore && offset + limit >= fetchTarget);
    const nextCursor = hasMore
      ? encodeCursor({ a: actionName, f: filterHash, k: { offset: offset + limit } })
      : undefined;

    if (pendingIndex > 0) {
      this.scheduleWarmup(groups, options.accelerators);
    }

    return {
      matches: page,
      ...(hasMore ? { hasMore: true as const } : {}),
      ...(nextCursor === undefined ? {} : { nextCursor }),
      ...(unreadable.length === 0 ? {} : { unreadable }),
      ...(pendingIndex > 0 ? { pendingIndex } : {}),
    };
  }
}

interface SharedEntry {
  readonly index: HistoryIndex;
  refs: number;
}

const SHARED_INDICES = new Map<string, SharedEntry>();

/**
 * Acquire a reference-counted `HistoryIndex` for `dbPath`. Multiple plugins in the same host
 * (such as `history` and `sessions`) share one connection and in-memory metadata mirror for the
 * same file path. `:memory:` paths always return an isolated instance.
 */
export function acquireHistoryIndex(dbPath: string = ":memory:"): {
  readonly index: HistoryIndex;
  readonly release: () => Promise<void>;
} {
  if (dbPath === ":memory:") {
    const index = new HistoryIndex(":memory:");
    let released = false;
    return {
      index,
      release: async () => {
        if (released) return;
        released = true;
        await index.close();
      },
    };
  }
  const canonical = resolve(dbPath);
  let entry = SHARED_INDICES.get(canonical);
  if (entry === undefined || !entry.index.open) {
    entry = { index: new HistoryIndex(canonical), refs: 0 };
    SHARED_INDICES.set(canonical, entry);
  }
  entry.refs += 1;
  let released = false;
  const captured = entry;
  return {
    index: captured.index,
    release: async () => {
      if (released) return;
      released = true;
      captured.refs -= 1;
      if (captured.refs <= 0) {
        if (SHARED_INDICES.get(canonical) === captured) {
          SHARED_INDICES.delete(canonical);
        }
        await captured.index.close();
      }
    },
  };
}
