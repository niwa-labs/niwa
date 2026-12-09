// Standalone @niwa-labs/kv plugin: shared versioned key-value storage backed by Drizzle ORM
// in the host's single SQLite database.

import { and, asc, count, eq, gte, lt, sql } from "drizzle-orm";
import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { action, ValidationError } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import type { DrizzleDb, Plugin, PluginDb, PluginMigration, SyncResult } from "@niwa-labs/plugin";

import {
  KV_SERVICE,
  KvConflictError,
  kvDelete,
  kvGet,
  kvList,
  kvSet,
} from "./records.ts";
import type { KvEntry, KvService, KvTransaction } from "./records.ts";

export * from "./records.ts";

/** Drizzle table definition for `kv_entries`. */
export const kvEntries = sqliteTable(
  "kv_entries",
  {
    namespace: text("namespace").notNull(),
    key: text("key").notNull(),
    valueJson: text("value_json").notNull(),
    version: integer("version").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.namespace, table.key] })],
);

/** Additive migrations owned by `@niwa-labs/kv`. */
export const KV_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_kv_entries",
    sql: `
CREATE TABLE IF NOT EXISTS kv_entries (
  namespace  TEXT    NOT NULL,
  key        TEXT    NOT NULL,
  value_json TEXT    NOT NULL,
  version    INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (namespace, key)
);
`,
  },
];

export interface KvOptions {
  /** Clock returning milliseconds since epoch for `updated_at`. Default: `Date.now`. */
  readonly clock?: () => number;
}

type KvRow = typeof kvEntries.$inferSelect;

function decodeRow(row: KvRow): KvEntry {
  return {
    namespace: row.namespace,
    key: row.key,
    value: JSON.parse(row.valueJson) as unknown,
    version: row.version,
    updatedAt: row.updatedAt,
  };
}

function encodeValue(namespace: string, key: string, value: unknown): string {
  if (value === undefined) {
    throw new ValidationError(`kv value for "${namespace}/${key}" must be JSON-serializable (got undefined)`);
  }
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) {
      throw new ValidationError(`kv value for "${namespace}/${key}" must be JSON-serializable`);
    }
    return encoded;
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    throw new ValidationError(
      `kv value for "${namespace}/${key}" is not JSON-serializable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function requireSegment(label: string, value: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError(`kv ${label} must be a non-empty string`);
  }
  return value;
}

/**
 * Exclusive UTF-8 upper bound for a non-empty prefix so range scans use the primary key index
 * without LIKE wildcards. Operates on Unicode scalar values (which share strict byte order with
 * SQLite's UTF-8 BINARY collation), skipping UTF-16 surrogates (U+D800..U+DFFF).
 */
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

function readOne(client: DrizzleDb, namespace: string, key: string): KvEntry | null {
  const row = client
    .select()
    .from(kvEntries)
    .where(and(eq(kvEntries.namespace, namespace), eq(kvEntries.key, key)))
    .get();
  return row === undefined ? null : decodeRow(row);
}

function writeOne(
  client: DrizzleDb,
  namespace: string,
  key: string,
  valueJson: string,
  now: number,
  expectedVersion?: number,
): KvEntry {
  const existing = client
    .select({ version: kvEntries.version })
    .from(kvEntries)
    .where(and(eq(kvEntries.namespace, namespace), eq(kvEntries.key, key)))
    .get();

  if (expectedVersion !== undefined) {
    if (expectedVersion === 0) {
      if (existing !== undefined) {
        throw new KvConflictError(namespace, key, 0, existing.version);
      }
    } else if (existing === undefined || existing.version !== expectedVersion) {
      throw new KvConflictError(namespace, key, expectedVersion, existing?.version ?? null);
    }
  }

  const nextVersion = existing === undefined ? 1 : existing.version + 1;
  if (existing === undefined) {
    client
      .insert(kvEntries)
      .values({ namespace, key, valueJson, version: nextVersion, updatedAt: now })
      .run();
  } else {
    client
      .update(kvEntries)
      .set({ valueJson, version: nextVersion, updatedAt: now })
      .where(and(eq(kvEntries.namespace, namespace), eq(kvEntries.key, key)))
      .run();
  }

  return {
    namespace,
    key,
    value: JSON.parse(valueJson) as unknown,
    version: nextVersion,
    updatedAt: now,
  };
}

function deleteOne(
  client: DrizzleDb,
  namespace: string,
  key: string,
  expectedVersion?: number,
): { readonly deleted: boolean; readonly previousVersion: number | null } {
  const existing = client
    .select({ version: kvEntries.version })
    .from(kvEntries)
    .where(and(eq(kvEntries.namespace, namespace), eq(kvEntries.key, key)))
    .get();

  if (expectedVersion !== undefined) {
    if (existing === undefined || existing.version !== expectedVersion) {
      throw new KvConflictError(namespace, key, expectedVersion, existing?.version ?? null);
    }
  }

  if (existing === undefined) {
    return { deleted: false, previousVersion: null };
  }

  client
    .delete(kvEntries)
    .where(and(eq(kvEntries.namespace, namespace), eq(kvEntries.key, key)))
    .run();
  return { deleted: true, previousVersion: existing.version };
}

function listMany(
  client: DrizzleDb,
  namespace: string,
  opts?: { readonly prefix?: string; readonly limit?: number },
): KvEntry[] {
  const prefix = opts?.prefix;
  let condition = eq(kvEntries.namespace, namespace);
  if (prefix !== undefined && prefix.length > 0) {
    const upper = prefixUpperBound(prefix);
    condition =
      upper !== undefined
        ? and(eq(kvEntries.namespace, namespace), gte(kvEntries.key, prefix), lt(kvEntries.key, upper))!
        : and(
            eq(kvEntries.namespace, namespace),
            gte(kvEntries.key, prefix),
            sql`substr(${kvEntries.key}, 1, ${Array.from(prefix).length}) = ${prefix}`,
          )!;
  }

  const base = client.select().from(kvEntries).where(condition).orderBy(asc(kvEntries.key));
  const rows = opts?.limit !== undefined ? base.limit(opts.limit).all() : base.all();
  return rows.map(decodeRow);
}

function createKvService(db: PluginDb, clock: () => number): KvService {
  const withTx = <T>(tx: KvTransaction | undefined, fn: (client: DrizzleDb) => T & SyncResult<T>): T =>
    tx !== undefined ? fn(tx.client) : db.transaction((inner) => fn(inner.client));

  return {
    get(namespace, key, tx) {
      requireSegment("namespace", namespace);
      requireSegment("key", key);
      return readOne(tx !== undefined ? tx.client : db.client, namespace, key);
    },
    set(namespace, key, value, opts) {
      requireSegment("namespace", namespace);
      requireSegment("key", key);
      const valueJson = encodeValue(namespace, key, value);
      const now = Math.trunc(clock());
      return withTx(opts?.tx, (client) => writeOne(client, namespace, key, valueJson, now, opts?.expectedVersion));
    },
    delete(namespace, key, opts) {
      requireSegment("namespace", namespace);
      requireSegment("key", key);
      return withTx(opts?.tx, (client) => deleteOne(client, namespace, key, opts?.expectedVersion));
    },
    list(namespace, opts) {
      requireSegment("namespace", namespace);
      return listMany(opts?.tx !== undefined ? opts.tx.client : db.client, namespace, opts);
    },
  };
}

/** Standalone versioned key-value plugin backed by `kv_entries` in the shared SQLite database. */
export function kv(options: KvOptions = {}): Plugin {
  const clock = options.clock ?? (() => Date.now());
  return plugin("kv", (api) => {
    api.db.migrate(KV_MIGRATIONS);
    const service = createKvService(api.db, clock);
    api.offer(KV_SERVICE, service);

    api.action(
      action(kvGet, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        idempotent: true,
        run: ({ namespace, key }) => ({ entry: service.get(namespace, key) }),
      }),
    );

    api.action(
      action(kvSet, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: ({ namespace, key, value, expectedVersion }) => ({
          entry: service.set(namespace, key, value, { expectedVersion }),
        }),
      }),
    );

    api.action(
      action(kvDelete, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        destructive: true,
        run: ({ namespace, key, expectedVersion }) => service.delete(namespace, key, { expectedVersion }),
      }),
    );

    api.action(
      action(kvList, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        idempotent: true,
        run: ({ namespace, prefix, limit }) => ({ entries: service.list(namespace, { prefix, limit }) }),
      }),
    );

    api.summarize(() => {
      if (!api.db.open) return { entries: 0 };
      const row = api.db.client.select({ total: count() }).from(kvEntries).get();
      return { entries: row?.total ?? 0 };
    });
  });
}
