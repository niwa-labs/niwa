// Standalone @niwa-labs/kv plugin: shared versioned key-value storage backed by Drizzle ORM
// in the host's single SQLite database.

import { and, asc, count, eq, gt } from "drizzle-orm";
import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import {
  DEFAULT_PAGE_LIMIT,
  SUMMARY_DEFAULT_MAX_BYTES,
  SUMMARY_HARD_MAX_BYTES,
  ValidationError,
  action,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  packPageWithinBytes,
  previewText,
  sliceFieldUtf8,
} from "@niwa-labs/core";
import { plugin, prefixCondition } from "@niwa-labs/plugin";
import type { DrizzleDb, Plugin, PluginDb, PluginMigration, SyncResult } from "@niwa-labs/plugin";

import {
  KV_SERVICE,
  KvChanged,
  KvConflictError,
  kvDelete,
  kvGet,
  kvList,
  kvSet,
} from "./records.ts";
import type { KvEntry, KvListEntry, KvService, KvTransaction } from "./records.ts";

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

function readRawOne(client: DrizzleDb, namespace: string, key: string): KvRow | undefined {
  return client
    .select()
    .from(kvEntries)
    .where(and(eq(kvEntries.namespace, namespace), eq(kvEntries.key, key)))
    .get();
}

function readOne(client: DrizzleDb, namespace: string, key: string): KvEntry | null {
  const row = readRawOne(client, namespace, key);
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
  const condition =
    prefix !== undefined && prefix.length > 0
      ? and(eq(kvEntries.namespace, namespace), prefixCondition(kvEntries.key, prefix))!
      : eq(kvEntries.namespace, namespace);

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

const KV_LIST_CURSOR_KEY = z.string().min(1);

/** Standalone versioned key-value plugin backed by `kv_entries` in the shared SQLite database. */
export function kv(options: KvOptions = {}): Plugin {
  const clock = options.clock ?? (() => Date.now());
  return plugin(
    "kv",
    (api) => {
      api.db.migrate(KV_MIGRATIONS);
      api.declare(KvChanged);
      const service = createKvService(api.db, clock);
      api.offer(KV_SERVICE, service);

      api.action(
        action(kvGet, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          idempotent: true,
          run: ({ namespace, key, detail, field, offsetBytes, maxBytes }) => {
            requireSegment("namespace", namespace);
            requireSegment("key", key);
            if (field === undefined && (offsetBytes !== undefined || maxBytes !== undefined)) {
              throw new ValidationError('offsetBytes and maxBytes require field: "value"');
            }
            const row = readRawOne(api.db.client, namespace, key);
            if (row === undefined) return { entry: null };
            if (field === "value") {
              const chunk = sliceFieldUtf8({
                field: "value",
                content: row.valueJson,
                offsetBytes,
                maxBytes,
              });
              return {
                entry: { version: row.version, updatedAt: row.updatedAt },
                chunk,
              };
            }
            const totalBytes = Buffer.byteLength(row.valueJson, "utf8");
            if (detail !== "full" && totalBytes > SUMMARY_HARD_MAX_BYTES) {
              return {
                entry: {
                  version: row.version,
                  updatedAt: row.updatedAt,
                  truncated: true as const,
                  totalBytes,
                  preview: previewText(row.valueJson).text,
                  readHint: `kv.get({ namespace: ${JSON.stringify(namespace)}, key: ${JSON.stringify(key)}, detail: "full" }) or chunked kv.get({ namespace: ${JSON.stringify(namespace)}, key: ${JSON.stringify(key)}, field: "value", offsetBytes: 0 })`,
                },
              };
            }
            return {
              entry: {
                value: JSON.parse(row.valueJson) as unknown,
                version: row.version,
                updatedAt: row.updatedAt,
              },
            };
          },
        }),
      );

      api.action(
        action(kvSet, {
          recovery: "repeat",
          effect: "record",
          world: "niwa",
          run: ({ namespace, key, value, expectedVersion, includeValue }, ctx) => {
            const entry = ctx.db.transaction((tx) => {
              const written = service.set(namespace, key, value, { expectedVersion, tx });
              tx.emit(KvChanged, {
                namespace: written.namespace,
                key: written.key,
                version: written.version,
              });
              return written;
            });
            return {
              key: entry.key,
              version: entry.version,
              updatedAt: entry.updatedAt,
              ...(includeValue === true ? { value: entry.value } : {}),
            };
          },
        }),
      );

      api.action(
        action(kvDelete, {
          recovery: "repeat",
          effect: "record",
          world: "niwa",
          destructive: true,
          run: ({ namespace, key, expectedVersion }, ctx) =>
            ctx.db.transaction((tx) => {
              const result = service.delete(namespace, key, { expectedVersion, tx });
              if (result.deleted && result.previousVersion !== null) {
                tx.emit(KvChanged, {
                  namespace,
                  key,
                  version: result.previousVersion,
                  deleted: true,
                });
              }
              return result;
            }),
        }),
      );

      api.action(
        action(kvList, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          idempotent: true,
          run: ({ namespace, prefix, includeValues, limit, cursor }) => {
            requireSegment("namespace", namespace);
            const pageLimit = limit ?? DEFAULT_PAGE_LIMIT;
            const withValues = includeValues === true;
            const filterHash = hashCursorFilter({
              namespace,
              prefix: prefix ?? null,
              includeValues: withValues,
            });
            const afterKey =
              cursor === undefined
                ? undefined
                : decodeCursor(cursor, {
                    action: "kv.list",
                    filterHash,
                    keySchema: KV_LIST_CURSOR_KEY,
                  }).key;

            const baseCondition =
              prefix !== undefined && prefix.length > 0
                ? and(eq(kvEntries.namespace, namespace), prefixCondition(kvEntries.key, prefix))!
                : eq(kvEntries.namespace, namespace);
            const pageCondition =
              afterKey === undefined ? baseCondition : and(baseCondition, gt(kvEntries.key, afterKey))!;

            const totalRow = api.db.client.select({ total: count() }).from(kvEntries).where(baseCondition).get();
            const total = totalRow?.total ?? 0;

            const fetched = api.db.client
              .select()
              .from(kvEntries)
              .where(pageCondition)
              .orderBy(asc(kvEntries.key))
              .limit(pageLimit + 1)
              .all();

            const hasMoreBeyondLimit = fetched.length > pageLimit;
            const candidates: KvListEntry[] = fetched.slice(0, pageLimit).map((row) => ({
              key: row.key,
              version: row.version,
              updatedAt: row.updatedAt,
              valueBytes: Buffer.byteLength(row.valueJson, "utf8"),
              ...(withValues ? { value: JSON.parse(row.valueJson) as unknown } : {}),
            }));

            let entries: KvListEntry[];
            let hasMore: boolean;
            if (withValues) {
              const packed = packPageWithinBytes(
                candidates,
                SUMMARY_DEFAULT_MAX_BYTES,
                (items, more) => ({
                  namespace,
                  entries: items,
                  total,
                  ...(more ? { nextCursor: "x".repeat(128), hasMore: true } : {}),
                }),
                hasMoreBeyondLimit,
              );
              entries = packed.items;
              hasMore = hasMoreBeyondLimit || packed.stoppedByBytes;
            } else {
              entries = candidates;
              hasMore = hasMoreBeyondLimit;
            }

            const lastKey = entries.at(-1)?.key;
            return {
              namespace,
              entries,
              total,
              ...(hasMore && lastKey !== undefined
                ? {
                    nextCursor: encodeCursor({ a: "kv.list", f: filterHash, k: lastKey }),
                    hasMore: true as const,
                  }
                : {}),
            };
          },
        }),
      );

      api.summarize(() => {
        if (!api.db.open) return { entries: 0 };
        const row = api.db.client.select({ total: count() }).from(kvEntries).get();
        return { entries: row?.total ?? 0 };
      });
    },
    { summary: "Versioned JSON key-value store by namespace" },
  );
}
