// Public contracts of @niwa-labs/kv: action references, schemas, conflict error,
// and the synchronous in-process transactional KvService offer.

import { z } from "zod";
import { actionRef } from "@niwa-labs/core";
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
  namespace: z.string().min(1),
  key: z.string().min(1),
});
export const KvGetOutput = z.object({
  entry: KvEntrySchema.nullable(),
});

export const KvSetInput = z.object({
  namespace: z.string().min(1),
  key: z.string().min(1),
  value: z.unknown(),
  /**
   * Optional optimistic concurrency guard:
   * - `undefined`: unconditional upsert (inserts version 1 or increments current version)
   * - `0`: create-only (fails with `KvConflictError` if the key already exists)
   * - `>= 1`: update-only when the stored version matches `expectedVersion`
   */
  expectedVersion: z.number().int().min(0).optional(),
});
export const KvSetOutput = z.object({
  entry: KvEntrySchema,
});

export const KvDeleteInput = z.object({
  namespace: z.string().min(1),
  key: z.string().min(1),
  /** Optional optimistic concurrency guard: deletes only when the stored version matches. */
  expectedVersion: z.number().int().min(1).optional(),
});
export const KvDeleteOutput = z.object({
  deleted: z.boolean(),
  previousVersion: z.number().int().min(1).nullable(),
});

export const KvListInput = z.object({
  namespace: z.string().min(1),
  prefix: z.string().optional(),
  limit: z.number().int().min(1).max(1000).optional(),
});
export const KvListOutput = z.object({
  entries: z.array(KvEntrySchema),
});

export const kvGet = actionRef("kv.get", {
  description: "Read a versioned key-value entry by namespace and key.",
  input: KvGetInput,
  output: KvGetOutput,
});

export const kvSet = actionRef("kv.set", {
  description: "Write a JSON value under a namespace and key, with optional optimistic version check.",
  input: KvSetInput,
  output: KvSetOutput,
});

export const kvDelete = actionRef("kv.delete", {
  description: "Delete a key-value entry by namespace and key, with optional optimistic version check.",
  input: KvDeleteInput,
  output: KvDeleteOutput,
});

export const kvList = actionRef("kv.list", {
  description: "List key-value entries in a namespace, optionally filtered by key prefix.",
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
