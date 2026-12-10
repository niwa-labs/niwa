/**
 * Dynamic plugin release generations and lifecycle state transitions.
 *
 * Every dynamically installed plugin moves through:
 *   candidate -> trial -> active (-> superseded | rolled-back | failed | uninstalled)
 *
 * Each active release keeps a link (`previous_id`) to the last known-good release so live
 * trial failures, boot failures, and manual `plugin.rollback` calls can restore the prior
 * content-addressed snapshot without depending on the mutable source file.
 */

import type { Database } from "bun:sqlite";
import { dirname } from "node:path";

import { and, eq, inArray, ne } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import { newId } from "@niwa-labs/core";
import type { DrizzleDb, JournalReader } from "@niwa-labs/core";

import { copyPathOf, currentInstallations } from "./plugin-install.ts";

/** Valid lifecycle states of a dynamic plugin release. */
export const PLUGIN_RELEASE_STATUSES = [
  "candidate",
  "trial",
  "active",
  "superseded",
  "failed",
  "rolled-back",
  "uninstalled",
] as const;

export type PluginReleaseStatus = (typeof PLUGIN_RELEASE_STATUSES)[number];

export const PluginReleaseStatusSchema = z.enum(PLUGIN_RELEASE_STATUSES);

/** Public schema of one full release row as returned by `plugin.releases` with `detail: "full"` or `id`. */
export const PluginReleaseSchema = z.object({
  id: z.string(),
  plugin: z.string(),
  version: z.string(),
  module: z.string(),
  snapshotPath: z.string(),
  hash: z.string(),
  status: PluginReleaseStatusSchema,
  previousId: z.string().nullable(),
  error: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});

export type PluginRelease = z.infer<typeof PluginReleaseSchema>;

/** Summary or full release row returned by `plugin.releases`. */
export const PluginReleaseItemSchema = z.object({
  id: z.string(),
  plugin: z.string(),
  version: z.string(),
  status: PluginReleaseStatusSchema,
  createdAt: z.number().int(),
  hasError: z.literal(true).optional(),
  errorPreview: z.string().optional(),
  errorTruncated: z.literal(true).optional(),
  errorTotalBytes: z.number().int().nonnegative().optional(),
  readHint: z.string().optional(),
  module: z.string().optional(),
  snapshotPath: z.string().optional(),
  hash: z.string().optional(),
  previousId: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  updatedAt: z.number().int().optional(),
});

export type PluginReleaseItem = z.infer<typeof PluginReleaseItemSchema>;

/** Drizzle schema for `plugin_releases` in `<home>/journal.db`. */
export const pluginReleases = sqliteTable(
  "plugin_releases",
  {
    id: text("id").primaryKey(),
    plugin: text("plugin").notNull(),
    version: text("version").notNull(),
    module: text("module").notNull(),
    snapshotPath: text("snapshot_path").notNull(),
    hash: text("hash").notNull(),
    status: text("status").notNull(),
    previousId: text("previous_id"),
    error: text("error"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("plugin_releases_plugin_created_idx").on(table.plugin, table.createdAt),
    index("plugin_releases_plugin_status_idx").on(table.plugin, table.status),
  ],
);

const ENSURE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS plugin_releases (
  id            TEXT    PRIMARY KEY,
  plugin        TEXT    NOT NULL,
  version       TEXT    NOT NULL,
  module        TEXT    NOT NULL,
  snapshot_path TEXT    NOT NULL,
  hash          TEXT    NOT NULL,
  status        TEXT    NOT NULL,
  previous_id   TEXT    NULL,
  error         TEXT    NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS plugin_releases_plugin_created_idx ON plugin_releases (plugin, created_at);
CREATE INDEX IF NOT EXISTS plugin_releases_plugin_status_idx  ON plugin_releases (plugin, status);
`;

/** Ensure the `plugin_releases` table and its indexes exist in SQLite. */
export function ensurePluginReleasesTable(sqlite: Database): void {
  sqlite.exec(ENSURE_TABLE_SQL);
}

interface RawReleaseRow {
  rowid?: number;
  id: string;
  plugin: string;
  version: string;
  module: string;
  snapshot_path: string;
  hash: string;
  status: string;
  previous_id: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

function fromDrizzleRow(row: typeof pluginReleases.$inferSelect): PluginRelease {
  return {
    id: row.id,
    plugin: row.plugin,
    version: row.version,
    module: row.module,
    snapshotPath: row.snapshotPath,
    hash: row.hash,
    status: PluginReleaseStatusSchema.parse(row.status),
    previousId: row.previousId,
    error: row.error,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function fromRawRow(row: RawReleaseRow): PluginRelease {
  return {
    id: row.id,
    plugin: row.plugin,
    version: row.version,
    module: row.module,
    snapshotPath: row.snapshot_path,
    hash: row.hash,
    status: PluginReleaseStatusSchema.parse(row.status),
    previousId: row.previous_id,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Input for creating a new candidate release. */
export interface CreateReleaseInput {
  readonly id?: string;
  readonly plugin: string;
  readonly version: string;
  readonly module: string;
  readonly snapshotPath: string;
  readonly hash: string;
  readonly status?: PluginReleaseStatus;
  readonly previousId: string | null;
  readonly now: number;
}

/** Persistence layer over `plugin_releases`. */
export class PluginReleaseStore {
  constructor(
    private readonly drizzle: DrizzleDb,
    private readonly sqlite: Database,
  ) {
    ensurePluginReleasesTable(sqlite);
  }

  /**
   * Seed `plugin_releases` from existing `niwa.plugin.installed` journal records for any plugin
   * that does not yet have release history in SQLite.
   */
  syncFromJournal(journal: JournalReader, now: number): void {
    const existingPlugins = new Set(
      this.sqlite
        .query<{ plugin: string }, []>("SELECT DISTINCT plugin FROM plugin_releases")
        .all()
        .map((row) => row.plugin),
    );
    for (const installation of currentInstallations(journal).values()) {
      if (existingPlugins.has(installation.plugin)) continue;
      this.create({
        plugin: installation.plugin,
        version: installation.version,
        module: installation.module,
        snapshotPath: copyPathOf(installation.module, installation.hash),
        hash: installation.hash,
        status: "active",
        previousId: null,
        now,
      });
    }
  }

  /** Insert a new release row (defaults to `candidate`). */
  create(input: CreateReleaseInput): PluginRelease {
    const id = input.id ?? newId("rel");
    const status = input.status ?? "candidate";
    const row = {
      id,
      plugin: input.plugin,
      version: input.version,
      module: input.module,
      snapshotPath: input.snapshotPath,
      hash: input.hash,
      status,
      previousId: input.previousId,
      error: null,
      createdAt: input.now,
      updatedAt: input.now,
    };
    this.drizzle.insert(pluginReleases).values(row).run();
    return row;
  }

  /** Read one release by id. */
  get(id: string): PluginRelease | undefined {
    const row = this.drizzle.select().from(pluginReleases).where(eq(pluginReleases.id, id)).get();
    return row === undefined ? undefined : fromDrizzleRow(row);
  }

  /** The currently active release of one dynamic plugin, if any. */
  currentActive(plugin: string): PluginRelease | undefined {
    const row = this.sqlite
      .query<RawReleaseRow, [string]>(
        "SELECT id, plugin, version, module, snapshot_path, hash, status, previous_id, error, created_at, updated_at " +
          "FROM plugin_releases WHERE plugin = ? AND status = 'active' ORDER BY updated_at DESC, rowid DESC LIMIT 1",
      )
      .get(plugin);
    return row === null ? undefined : fromRawRow(row);
  }

  /** All releases newest-first (`created_at DESC, id DESC`), optionally narrowed to one plugin. */
  list(plugin?: string): PluginRelease[] {
    const rows =
      plugin === undefined
        ? this.sqlite
            .query<RawReleaseRow, []>(
              "SELECT id, plugin, version, module, snapshot_path, hash, status, previous_id, error, created_at, updated_at " +
                "FROM plugin_releases ORDER BY created_at DESC, id DESC",
            )
            .all()
        : this.sqlite
            .query<RawReleaseRow, [string]>(
              "SELECT id, plugin, version, module, snapshot_path, hash, status, previous_id, error, created_at, updated_at " +
                "FROM plugin_releases WHERE plugin = ? ORDER BY created_at DESC, id DESC",
            )
            .all(plugin);
    return rows.map(fromRawRow);
  }

  /**
   * The releases that should be restored on host boot, in their original plugin registration order.
   *
   * An interrupted `trial` takes precedence over `active` for the same plugin so boot can verify
   * and either promote it or roll it back to `previous_id`.
   */
  bootCandidates(): PluginRelease[] {
    const rows = this.sqlite
      .query<RawReleaseRow & { rowid: number }, []>(
        "SELECT rowid, id, plugin, version, module, snapshot_path, hash, status, previous_id, error, created_at, updated_at " +
          "FROM plugin_releases ORDER BY rowid ASC",
      )
      .all();
    const firstOrder = new Map<string, number>();
    const activeByPlugin = new Map<string, PluginRelease>();
    const trialByPlugin = new Map<string, PluginRelease>();

    for (const raw of rows) {
      const release = fromRawRow(raw);
      if (release.status === "uninstalled") {
        firstOrder.delete(release.plugin);
        activeByPlugin.delete(release.plugin);
        trialByPlugin.delete(release.plugin);
        continue;
      }
      if (release.status === "active" || release.status === "trial" || release.status === "superseded") {
        if (!firstOrder.has(release.plugin)) firstOrder.set(release.plugin, raw.rowid);
      }
      if (release.status === "active") activeByPlugin.set(release.plugin, release);
      else if (release.status === "trial") trialByPlugin.set(release.plugin, release);
    }

    const chosen: Array<{ order: number; release: PluginRelease }> = [];
    for (const plugin of new Set([...activeByPlugin.keys(), ...trialByPlugin.keys()])) {
      const release = trialByPlugin.get(plugin) ?? activeByPlugin.get(plugin);
      if (release !== undefined) {
        chosen.push({ order: firstOrder.get(plugin) ?? 0, release });
      }
    }
    chosen.sort((a, b) => a.order - b.order);
    return chosen.map((entry) => entry.release);
  }

  /**
   * Snapshot files that must stay on disk: every `active` or `trial` release plus each one's
   * immediate `previous_id` fallback snapshot.
   */
  keptSnapshotPaths(): Set<string> {
    const kept = new Set<string>();
    const live = this.drizzle
      .select()
      .from(pluginReleases)
      .where(inArray(pluginReleases.status, ["active", "trial"]))
      .all();
    for (const row of live) {
      kept.add(row.snapshotPath);
      if (row.previousId !== null) {
        const previous = this.get(row.previousId);
        if (previous !== undefined) kept.add(previous.snapshotPath);
      }
    }
    return kept;
  }

  /** Distinct directories that hold module copies referenced by release history. */
  watchedDirectories(plugin?: string): Set<string> {
    const rows =
      plugin === undefined
        ? this.drizzle
            .select({ module: pluginReleases.module, snapshotPath: pluginReleases.snapshotPath })
            .from(pluginReleases)
            .all()
        : this.drizzle
            .select({ module: pluginReleases.module, snapshotPath: pluginReleases.snapshotPath })
            .from(pluginReleases)
            .where(eq(pluginReleases.plugin, plugin))
            .all();
    const dirs = new Set<string>();
    for (const row of rows) {
      dirs.add(dirname(row.module));
      dirs.add(dirname(row.snapshotPath));
    }
    return dirs;
  }

  /** Transition a candidate release into `trial`. */
  markTrial(id: string, version: string, now: number): void {
    this.drizzle
      .update(pluginReleases)
      .set({ status: "trial", version, updatedAt: now })
      .where(eq(pluginReleases.id, id))
      .run();
  }

  /** Promote a release to `active`, marking any prior active release of the same plugin `superseded`. */
  promoteActive(id: string, plugin: string, version: string, now: number): void {
    this.drizzle
      .update(pluginReleases)
      .set({ status: "superseded", updatedAt: now })
      .where(and(eq(pluginReleases.plugin, plugin), eq(pluginReleases.status, "active"), ne(pluginReleases.id, id)))
      .run();
    this.drizzle
      .update(pluginReleases)
      .set({ status: "active", version, error: null, updatedAt: now })
      .where(eq(pluginReleases.id, id))
      .run();
  }

  /** Restore a previous release back to `active`. */
  markActive(id: string, plugin: string, now: number): void {
    this.drizzle
      .update(pluginReleases)
      .set({ status: "superseded", updatedAt: now })
      .where(and(eq(pluginReleases.plugin, plugin), eq(pluginReleases.status, "active"), ne(pluginReleases.id, id)))
      .run();
    this.drizzle
      .update(pluginReleases)
      .set({ status: "active", error: null, updatedAt: now })
      .where(eq(pluginReleases.id, id))
      .run();
  }

  /** Record that a release failed without a restored fallback (or failed before activation). */
  markFailed(id: string, error: string, now: number, version?: string): void {
    this.drizzle
      .update(pluginReleases)
      .set({
        status: "failed",
        error,
        updatedAt: now,
        ...(version === undefined ? {} : { version }),
      })
      .where(eq(pluginReleases.id, id))
      .run();
  }

  /** Record that a release failed or was reverted and rolled back to a previous release. */
  markRolledBack(id: string, error: string, now: number, version?: string): void {
    this.drizzle
      .update(pluginReleases)
      .set({
        status: "rolled-back",
        error,
        updatedAt: now,
        ...(version === undefined ? {} : { version }),
      })
      .where(eq(pluginReleases.id, id))
      .run();
  }

  /** Record that the active release of a plugin was uninstalled. */
  markUninstalled(id: string, now: number): void {
    this.drizzle
      .update(pluginReleases)
      .set({ status: "uninstalled", updatedAt: now })
      .where(eq(pluginReleases.id, id))
      .run();
  }
}
