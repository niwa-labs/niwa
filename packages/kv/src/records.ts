// Public contracts of @niwa-labs/kv: record types, action references, schemas, conflict error,
// and the synchronous in-process transactional KvService offer.

import { z } from "zod";
import { FieldChunkSchema, SUMMARY_HARD_MAX_BYTES, actionRef, record } from "@niwa-labs/core";
import type { DrizzleDb } from "@niwa-labs/core";
import { offerKey } from "@niwa-labs/plugin";
import type { PluginApi } from "@niwa-labs/plugin";

/** Any synchronous transaction handle exposing a Drizzle `client` (`PluginDbTransaction` or `ActionDbTransaction`). */
export interface KvTransaction {
  readonly client: DrizzleDb;
}

/** One versioned entry stored in `kv_entries`. */
export const KvEntrySchema = z.object({
  namespace: z.string().min(1),
  key: z.string().min(1),
  value: z.unknown(),
  version: z.number().int().min(1),
  updatedAt: z.number().int(),
});
export type KvEntry = z.infer<typeof KvEntrySchema>;

/** Compact entry returned by `kv.get` (omitting redundant `namespace` and `key`). */
export const KvGetEntrySchema = z.object({
  value: z.unknown().optional(),
  version: z.number().int().min(1),
  updatedAt: z.number().int(),
  truncated: z.literal(true).optional(),
  totalBytes: z.number().int().nonnegative().optional(),
  preview: z.string().optional(),
  readHint: z.string().optional(),
});
export type KvGetEntry = z.infer<typeof KvGetEntrySchema>;

/** One entry returned by `kv.list` (`namespace` is lifted to the root). */
export const KvListEntrySchema = z.object({
  key: z.string().min(1),
  version: z.number().int().min(1),
  updatedAt: z.number().int(),
  valueBytes: z.number().int().nonnegative(),
  value: z.unknown().optional(),
});
export type KvListEntry = z.infer<typeof KvListEntrySchema>;

/** Payload of a `kv.changed` record (metadata only — never includes the entry value). */
export const KvChangedSchema = z.object({
  namespace: z.string().min(1),
  key: z.string().min(1),
  version: z.number().int().min(1),
  deleted: z.literal(true).optional(),
});
export type KvChangedData = z.infer<typeof KvChangedSchema>;

/** Emitted when an entry is written or deleted via `kv.set` or `kv.delete` (never by internal `KvService`). */
export const KvChanged = record("kv.changed", KvChangedSchema, { providerOnly: "kv" });

/** All record types declared by `@niwa-labs/kv`. */
export const KV_TYPES = [KvChanged] as const;

/** Raised when an optimistic `expectedVersion` check fails on `kv.set` or `kv.delete`. */
export class KvConflictError extends Error {
  readonly code = "KV_CONFLICT";
  readonly namespace: string;
  readonly key: string;
  readonly expectedVersion: number;
  readonly actualVersion: number | null;

  constructor(namespace: string, key: string, expectedVersion: number, actualVersion: number | null) {
    super(
      `kv conflict for "${namespace}/${key}": expected version ${String(expectedVersion)}, actual ${
        actualVersion === null ? "missing" : String(actualVersion)
      }`,
    );
    this.name = "KvConflictError";
    this.namespace = namespace;
    this.key = key;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

export const KvGetInput = z.object({
  namespace: z.string().min(1).describe("Logical namespace bucket"),
  key: z.string().min(1).describe("Entry key within namespace"),
  detail: z.enum(["summary", "full"]).optional().describe("Detail mode (\"summary\" or \"full\")"),
  field: z.literal("value").optional().describe("Pass \"value\" to read oversized JSON in chunks"),
  offsetBytes: z.number().int().nonnegative().optional().describe("UTF-8 byte offset for chunked value read"),
  maxBytes: z
    .number()
    .int()
    .min(1024)
    .max(SUMMARY_HARD_MAX_BYTES)
    .optional()
    .describe("Max UTF-8 bytes per chunk (1024-65536)"),
});
export const KvGetOutput = z.object({
  entry: KvGetEntrySchema.nullable(),
  chunk: FieldChunkSchema.optional(),
});

export const KvSetInput = z.object({
  namespace: z.string().min(1).describe("Logical namespace bucket"),
  key: z.string().min(1).describe("Entry key within namespace"),
  value: z.unknown().describe("Arbitrary JSON-serializable value"),
  /**
   * Optional optimistic concurrency guard:
   * - `undefined`: unconditional upsert (inserts version 1 or increments current version)
   * - `0`: create-only (fails with `KvConflictError` if the key already exists)
   * - `>= 1`: update-only when the stored version matches `expectedVersion`
   */
  expectedVersion: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Require current version (0 requires absent key)"),
  includeValue: z.boolean().optional().describe("Echo stored value in response"),
});
export const KvSetOutput = z.object({
  key: z.string().min(1),
  version: z.number().int().min(1),
  updatedAt: z.number().int(),
  value: z.unknown().optional(),
});

export const KvDeleteInput = z.object({
  namespace: z.string().min(1).describe("Logical namespace bucket"),
  key: z.string().min(1).describe("Entry key within namespace"),
  /** Optional optimistic concurrency guard: deletes only when the stored version matches. */
  expectedVersion: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Require current positive version before deleting"),
});
export const KvDeleteOutput = z.object({
  deleted: z.boolean(),
  previousVersion: z.number().int().min(1).nullable(),
});

export const KvListInput = z.object({
  namespace: z.string().min(1).describe("Logical namespace bucket"),
  prefix: z.string().optional().describe("Key prefix filter"),
  includeValues: z.boolean().optional().describe("Include full JSON value on each entry"),
  limit: z.number().int().min(1).max(1000).optional().describe("Max entries per page (default 20, max 1000)"),
  cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
});
export const KvListOutput = z.object({
  namespace: z.string().min(1),
  entries: z.array(KvListEntrySchema),
  total: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).optional(),
  hasMore: z.literal(true).optional(),
});

export const kvGet = actionRef("kv.get", {
  description: "Read a versioned JSON entry by namespace and key, returning null when absent.",
  input: KvGetInput,
  output: KvGetOutput,
});

export const kvSet = actionRef("kv.set", {
  description:
    "Write a JSON value under a namespace and key with optional optimistic version check. Returns version metadata; pass includeValue to echo value.",
  input: KvSetInput,
  output: KvSetOutput,
});

export const kvDelete = actionRef("kv.delete", {
  description: "Delete a key-value entry by namespace and key with optional optimistic version check.",
  input: KvDeleteInput,
  output: KvDeleteOutput,
});

export const kvList = actionRef("kv.list", {
  description:
    "List keys and versions in a namespace, optionally filtered by key prefix. Defaults to 20 keys without values; pass includeValues or use kv.get.",
  input: KvListInput,
  output: KvListOutput,
});

/** Synchronous in-process KV helper offered by `@niwa-labs/kv` for use inside `ctx.db.transaction()` or `api.db.transaction()`. */
export interface KvService {
  get(namespace: string, key: string, tx?: KvTransaction): KvEntry | null;
  set(
    namespace: string,
    key: string,
    value: unknown,
    opts?: { readonly expectedVersion?: number; readonly tx?: KvTransaction },
  ): KvEntry;
  delete(
    namespace: string,
    key: string,
    opts?: { readonly expectedVersion?: number; readonly tx?: KvTransaction },
  ): { readonly deleted: boolean; readonly previousVersion: number | null };
  list(
    namespace: string,
    opts?: { readonly prefix?: string; readonly limit?: number; readonly tx?: KvTransaction },
  ): KvEntry[];
}

/** Offer point where `@niwa-labs/kv` publishes its synchronous transactional `KvService`. */
export const KV_SERVICE = offerKey<KvService>("kv.service", "kv");

/** Return the installed `KvService` if `@niwa-labs/kv` is installed, or `undefined`. */
export function tryKvService(api: Pick<PluginApi, "offers">): KvService | undefined {
  return api.offers(KV_SERVICE)[0]?.value;
}

/** Return the installed `KvService`, throwing if `@niwa-labs/kv` is not installed on this host. */
export function kvService(api: Pick<PluginApi, "offers">): KvService {
  const service = tryKvService(api);
  if (service === undefined) {
    throw new Error('the "@niwa-labs/kv" plugin is not installed on this host');
  }
  return service;
}
