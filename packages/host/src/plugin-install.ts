/**
 * Dynamic plugin lifecycle actions: `plugin.install@<name>`, `plugin.uninstall@<name>`,
 * `plugin.rollback@<name>`, and `plugin.releases`.
 *
 * Every module file is hashed once and imported through a content-addressed copy beside the file
 * (`.<sha256><ext>`). Upgrading preserves the previous active release's snapshot so live trial
 * failures, boot failures, and manual rollbacks never depend on the mutable source path.
 */

import { createHash } from "node:crypto";
import { readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";

import { z } from "zod";

import {
  action,
  CORE_TYPES,
  decodeCursor,
  DeniedError,
  encodeCursor,
  hashCursorFilter,
  NotSent,
  previewText,
  recordId,
  seq,
} from "@niwa-labs/core";
import { PLUGIN_INSTALL, PLUGIN_RELEASES, PLUGIN_ROLLBACK, PLUGIN_UNINSTALL, pluginName } from "@niwa-labs/plugin";
import type { Action, Caller, JournalReader } from "@niwa-labs/core";
import type { Plugin } from "@niwa-labs/plugin";

import { pinHostModules } from "./module-pin.ts";
import { PluginReleaseItemSchema, PluginReleaseStatusSchema } from "./plugin-releases.ts";
import type { PluginRelease, PluginReleaseItem } from "./plugin-releases.ts";

/** What was written down when a plugin was installed from a file. */
export const PluginInstalledData = z.object({
  plugin: z.string().min(1),
  version: z.string().min(1),
  /** The file the plugin came from, as an absolute path. */
  module: z.string().min(1),
  /** The hash of that file: a restart can install exactly this code. */
  hash: z.string().min(1),
});

/** One installation of a plugin from a file, as the journal holds it. */
export type PluginInstallation = z.infer<typeof PluginInstalledData>;

/** Diagnostic record emitted when a dynamic plugin fails staging, trial, or boot restoration. */
export const PluginTrialFailedData = z.object({
  plugin: z.string().min(1),
  releaseId: z.string().min(1),
  version: z.string().min(1),
  hash: z.string().min(1),
  phase: z.enum(["install", "boot"]),
  stage: z.enum(["load", "stage", "providers", "trial", "service"]),
  error: z.string().min(1),
  disabled: z.boolean(),
  fallbackError: z.string().min(1).optional(),
  missingKey: z.string().min(1).optional(),
  disabledPlugin: z.string().min(1).optional(),
});

export type PluginTrialFailed = z.infer<typeof PluginTrialFailedData>;

/** Lifecycle record emitted whenever a dynamic plugin rolls back to a previous release. */
export const PluginRolledBackData = z.object({
  plugin: z.string().min(1),
  failedReleaseId: z.string().min(1),
  restoredReleaseId: z.string().min(1),
  failedVersion: z.string().min(1),
  restoredVersion: z.string().min(1),
  failedHash: z.string().min(1),
  restoredHash: z.string().min(1),
  phase: z.enum(["install", "boot", "manual"]),
  reason: z.string().min(1),
});

export type PluginRolledBack = z.infer<typeof PluginRolledBackData>;

/** A plugin, as a module exports it. */
const PluginValue = z.custom<Plugin>(
  (value) => typeof value === "object" && value !== null && "kind" in value && value.kind === "plugin",
  { message: "a module that exports a plugin" },
);

/** The plugin a module exports, the hash of the file it came from, and its content-addressed copy path. */
export interface LoadedPlugin {
  readonly plugin: Plugin;
  readonly hash: string;
  readonly snapshotPath: string;
}

/** The copy a module file is imported through: beside the file, named by its hash. */
export function copyPathOf(module: string, hash: string): string {
  return join(dirname(module), `.${hash}${extname(module)}`);
}

/** The name of a copy, whatever its extension: a dot, the sha256 in hex, and the extension of the file. */
const COPY_NAME = /^\.[0-9a-f]{64}(\.[^.]*)?$/;

/** The installations the journal holds, oldest first; a record that is not one is not read. */
function installationsIn(journal: JournalReader): PluginInstallation[] {
  return journal.find({ type: CORE_TYPES.pluginInstalled }).flatMap((row) => {
    const read = PluginInstalledData.safeParse(row.data);
    return read.success ? [read.data] : [];
  });
}

/** Remove a copy; a copy that cannot be removed stays, and nothing else fails for it. */
async function removeCopy(path: string): Promise<void> {
  await rm(path, { force: true }).catch(() => undefined);
}

/** The currently installed modules, in their original registration order. */
export function currentInstallations(journal: JournalReader): Map<string, PluginInstallation> {
  const current = new Map<string, PluginInstallation>();
  for (const row of journal.since(seq(0), [CORE_TYPES.pluginInstalled, CORE_TYPES.pluginUninstalled])) {
    if (row.type === CORE_TYPES.pluginInstalled) {
      const data = PluginInstalledData.safeParse(row.data);
      if (data.success) current.set(data.data.plugin, data.data);
    } else {
      const data = UninstallInput.safeParse(row.data);
      if (data.success) current.delete(data.data.plugin);
    }
  }
  return current;
}

/** Remove a snapshot copy if it is not referenced by any kept release. */
export async function removeCopyIfUnkept(path: string, kept: ReadonlySet<string>): Promise<void> {
  if (!kept.has(path)) await removeCopy(path);
}

/** Remove every content-addressed copy in `directories` that is not in `kept`. */
export async function pruneStaleCopies(directories: Iterable<string>, kept: ReadonlySet<string>): Promise<void> {
  for (const dir of new Set(directories)) {
    const names = await readdir(dir).catch(() => []);
    for (const name of names) {
      const path = join(dir, name);
      if (COPY_NAME.test(name) && !kept.has(path)) await removeCopy(path);
    }
  }
}

/**
 * Remove the copies no kept release is made from any more.
 *
 * A host start looks beside every file a plugin was ever installed from, and takes away the copies
 * (`.<hash><ext>`) that are not in `kept`. A copy that is wanted again is made again by the next
 * load.
 */
export async function removeStaleCopies(
  journal: JournalReader,
  kept: ReadonlySet<string>,
  extraDirectories?: Iterable<string>,
): Promise<void> {
  const installations = installationsIn(journal);
  const dirs = new Set(installations.map((one) => dirname(one.module)));
  if (extraDirectories !== undefined) {
    for (const dir of extraDirectories) dirs.add(dir);
  }
  await pruneStaleCopies(dirs, kept);
}

/**
 * The plugin a module exports, with the hash of its file.
 *
 * The file is read once: the bytes that are hashed are the bytes that are imported, so a file that
 * changes between the two cannot be installed under the hash of another. The import is of a copy
 * addressed by that hash, beside the file so that its relative imports still resolve; Bun keeps a
 * module under its whole specifier, so the same path would also give the code it loaded the first
 * time. A relative path is taken from the working directory of the host.
 *
 * When a hash is expected, the bytes are checked against it first: a file that is not the approved
 * one is refused before a copy of it is written and before any of its code runs.
 */
export async function loadPluginModule(module: string, expected?: string): Promise<LoadedPlugin> {
  const path = isAbsolute(module) ? module : resolve(process.cwd(), module);
  const bytes = await readFile(path);
  const hash = createHash("sha256").update(bytes).digest("hex");
  if (expected !== undefined && hash !== expected) {
    throw new NotSent(`${module} is not the file that was approved: it is ${hash}, the call has ${expected}`);
  }
  const copy = copyPathOf(path, hash);
  const existing = await readCopy(copy, hash);
  let created = false;
  if (existing === undefined) {
    // Written aside and renamed in: a load at the same time never imports half a file.
    const aside = `${copy}.${crypto.randomUUID()}`;
    try {
      await writeFile(aside, bytes);
      await rename(aside, copy);
      created = true;
    } finally {
      await rm(aside, { force: true });
    }
  }
  try {
    return { plugin: await importPlugin(copy), hash, snapshotPath: copy };
  } catch (error) {
    if (created) await removeCopy(copy);
    throw error;
  }
}

async function importPlugin(file: string): Promise<Plugin> {
  pinHostModules();
  const loaded: { default?: unknown } = await import(file);
  return PluginValue.parse(loaded.default);
}

/** Restore a plugin release from its preserved content-addressed snapshot (never trusting mutable source). */
export async function restorePluginRelease(
  release: Pick<PluginRelease, "plugin" | "module" | "snapshotPath" | "hash">,
): Promise<Plugin> {
  const { plugin, module, snapshotPath, hash } = release;
  const bytes = await readCopy(snapshotPath, hash);
  const restored = bytes === undefined ? (await loadPluginModule(module, hash)).plugin : await importPlugin(snapshotPath);
  if (restored.name !== plugin) throw new Error(`the installed file for "${plugin}" exports a different plugin`);
  return restored;
}

async function readCopy(copy: string, hash: string): Promise<Buffer | undefined> {
  const bytes = await readFile(copy).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (bytes !== undefined && createHash("sha256").update(bytes).digest("hex") !== hash) {
    throw new Error(`plugin copy "${copy}" does not match its expected hash`);
  }
  return bytes;
}

/** What `plugin.install` needs from the host. */
export interface PluginInstallDeps {
  install(
    caller: Caller,
    plugin: Plugin,
    data: Omit<PluginInstallation, "version"> & { readonly snapshotPath: string },
    id: ReturnType<typeof recordId>,
  ): Promise<{ plugin: string; version: string; hash: string }>;
  recorded(id: ReturnType<typeof recordId>): PluginInstallation | undefined;
  check(plugin: string): void;
  cleanupSnapshot(snapshotPath: string): Promise<void>;
}

const Input = z.object({
  plugin: z.string().min(1).describe("Expected exported plugin name"),
  module: z.string().min(1).describe("Absolute path to plugin entry module"),
  hash: z.string().min(1).optional().describe("Expected SHA-256 file hash guard"),
});

const Output = z.object({ plugin: z.string(), version: z.string(), hash: z.string() });

/** The action `plugin.install`. */
export function pluginInstallAction(deps: PluginInstallDeps): Action<z.infer<typeof Input>, z.infer<typeof Output>> {
  return action(PLUGIN_INSTALL, {
    description:
      "Install or hot-upgrade a dynamic plugin module with trial verification and automatic rollback on failure.",
    input: Input,
    output: Output,
    recovery: "repeat",
    effect: "write",
    world: "local",
    target: (input) => input.plugin,
    async run(input, ctx) {
      const id = recordId(`${ctx.operationId}/installed`);
      const done = deps.recorded(id);
      if (done !== undefined) return done;
      const named = pluginName(input.plugin);
      deps.check(named);
      const loaded = await loadPluginModule(input.module, input.hash);
      if (loaded.plugin.name !== named) {
        await deps.cleanupSnapshot(loaded.snapshotPath);
        throw new Error(`${input.module} exports the plugin "${loaded.plugin.name}", not "${named}"`);
      }
      const module = isAbsolute(input.module) ? input.module : resolve(process.cwd(), input.module);
      return await deps.install(
        ctx.caller,
        loaded.plugin,
        { plugin: named, module, snapshotPath: loaded.snapshotPath, hash: loaded.hash },
        id,
      );
    },
  });
}

const UninstallInput = z.object({
  plugin: z.string().min(1).describe("Installed dynamic plugin name"),
  hash: z.string().regex(/^[a-f0-9]{64}$/).describe("Active 64-hex SHA-256 snapshot hash"),
});

export interface PluginUninstallDeps {
  journal(): JournalReader;
  current(plugin: string): PluginInstallation | undefined;
  remove(caller: Caller, installation: PluginInstallation, id: ReturnType<typeof recordId>): Promise<void>;
}

export function pluginUninstallAction(deps: PluginUninstallDeps) {
  return action(PLUGIN_UNINSTALL, {
    description: "Uninstall a dynamically loaded plugin matching its active content hash (owner only).",
    input: UninstallInput,
    output: UninstallInput,
    recovery: "repeat",
    effect: "write",
    world: "local",
    target: (input) => input.plugin,
    async run(input, ctx) {
      if (ctx.caller.kind !== "client" || ctx.caller.principal?.kind !== "owner") {
        throw new Error("only the owner can uninstall a plugin");
      }
      const name = pluginName(input.plugin);
      const id = recordId(`${ctx.operationId}/uninstalled`);
      const log = deps.journal();
      if (log.get(id) !== undefined) return input;
      const installation = deps.current(name);
      if (installation === undefined) throw new Error(`"${name}" is not installed from a module`);
      if (installation.hash !== input.hash) throw new Error(`"${name}" no longer has the selected hash`);
      await deps.remove(ctx.caller, installation, id);
      return input;
    },
  });
}

const RollbackInput = z.object({
  plugin: z.string().min(1).describe("Installed dynamic plugin name"),
  reason: z.string().min(1).optional().describe("Audit reason for rollback"),
});

const RollbackOutput = z.object({
  plugin: z.string(),
  fromReleaseId: z.string(),
  toReleaseId: z.string(),
  fromVersion: z.string(),
  toVersion: z.string(),
  fromHash: z.string(),
  toHash: z.string(),
});

export type PluginRollbackResult = z.infer<typeof RollbackOutput>;

export interface PluginRollbackDeps {
  recorded(id: ReturnType<typeof recordId>): PluginRollbackResult | undefined;
  rollback(
    caller: Caller,
    plugin: string,
    reason: string | undefined,
    id: ReturnType<typeof recordId>,
  ): Promise<PluginRollbackResult>;
}

/** The action `plugin.rollback`: restores a dynamic plugin to its previous working snapshot. */
export function pluginRollbackAction(
  deps: PluginRollbackDeps,
): Action<z.infer<typeof RollbackInput>, PluginRollbackResult> {
  return action(PLUGIN_ROLLBACK, {
    description:
      "Roll back a dynamic plugin to its previous working release snapshot (owner only).",
    input: RollbackInput,
    output: RollbackOutput,
    recovery: "repeat",
    effect: "write",
    world: "local",
    target: (input) => input.plugin,
    async run(input, ctx) {
      if (ctx.caller.kind !== "host" && !(ctx.caller.kind === "client" && ctx.caller.principal?.kind === "owner")) {
        throw new DeniedError("only the owner can roll back a plugin");
      }
      const id = recordId(`${ctx.operationId}/rolled-back`);
      const done = deps.recorded(id);
      if (done !== undefined) return done;
      const name = pluginName(input.plugin);
      return await deps.rollback(ctx.caller, name, input.reason, id);
    },
  });
}

const RELEASES_DEFAULT_LIMIT = 10;
const RELEASES_MAX_LIMIT = 100;
const ReleaseCursorKey = z.tuple([z.number().int(), z.string().min(1)]);

const ReleasesInput = z.object({
  plugin: z.string().min(1).optional().describe("Filter by plugin name"),
  status: PluginReleaseStatusSchema.optional().describe("Filter by release lifecycle status"),
  id: z.string().min(1).optional().describe("Read one release generation by id"),
  detail: z
    .enum(["summary", "full"])
    .optional()
    .describe("Include module path, snapshotPath, full hash, and error"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(RELEASES_MAX_LIMIT)
    .optional()
    .describe("Max releases per page (default 10, max 100)"),
  cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
});

const ReleasesOutput = z.object({
  releases: z.array(PluginReleaseItemSchema),
  nextCursor: z.string().min(1).optional(),
  hasMore: z.literal(true).optional(),
});

export interface PluginReleasesDeps {
  list(plugin?: string): PluginRelease[];
  get?(id: string): PluginRelease | undefined;
}

function summarizeRelease(release: PluginRelease): PluginReleaseItem {
  const err = release.error;
  const preview = err !== null && err.length > 0 ? previewText(err) : undefined;
  return {
    id: release.id,
    plugin: release.plugin,
    version: release.version,
    status: release.status,
    createdAt: release.createdAt,
    ...(preview !== undefined
      ? {
          hasError: true as const,
          errorPreview: preview.text,
          ...(preview.truncated
            ? {
                errorTruncated: true as const,
                errorTotalBytes: Buffer.byteLength(err!, "utf8"),
                readHint: `plugin.releases({ id: ${JSON.stringify(release.id)} })`,
              }
            : {}),
        }
      : {}),
  };
}

/** The action `plugin.releases`: inspects dynamic plugin release generations and lifecycle states. */
export function pluginReleasesAction(
  deps: PluginReleasesDeps,
): Action<z.infer<typeof ReleasesInput>, z.infer<typeof ReleasesOutput>> {
  return action(PLUGIN_RELEASES, {
    description:
      "List dynamic plugin release generations and lifecycle statuses. Defaults to latest 10 summaries; pass id or detail for paths and hashes.",
    input: ReleasesInput,
    output: ReleasesOutput,
    recovery: "repeat",
    effect: "read",
    world: "niwa",
    run(input, ctx) {
      if (ctx.caller.kind !== "host" && !(ctx.caller.kind === "client" && ctx.caller.principal?.kind === "owner")) {
        throw new DeniedError("only the owner sees plugin releases");
      }
      const pluginFilter = input.plugin === undefined ? undefined : pluginName(input.plugin);
      if (input.id !== undefined) {
        const found = deps.get !== undefined
          ? deps.get(input.id)
          : deps.list(pluginFilter).find((entry) => entry.id === input.id);
        if (
          found === undefined ||
          (pluginFilter !== undefined && found.plugin !== pluginFilter) ||
          (input.status !== undefined && found.status !== input.status)
        ) {
          return { releases: [] };
        }
        return { releases: [found] };
      }

      const limit = input.limit ?? RELEASES_DEFAULT_LIMIT;
      const full = input.detail === "full";
      const filterHash = hashCursorFilter({
        plugin: pluginFilter ?? null,
        status: input.status ?? null,
        detail: full ? "full" : "summary",
      });
      const after =
        input.cursor === undefined
          ? undefined
          : decodeCursor(input.cursor, {
              action: PLUGIN_RELEASES,
              filterHash,
              keySchema: ReleaseCursorKey,
            }).key;

      let rows = deps.list(pluginFilter);
      if (input.status !== undefined) {
        rows = rows.filter((entry) => entry.status === input.status);
      }
      // Enforce deterministic `createdAt DESC, id DESC` ordering.
      rows.sort((a, b) => b.createdAt - a.createdAt || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0));
      if (after !== undefined) {
        const [afterAt, afterId] = after;
        rows = rows.filter((entry) => entry.createdAt < afterAt || (entry.createdAt === afterAt && entry.id < afterId));
      }

      const slice = rows.slice(0, limit + 1);
      const hasMore = slice.length > limit;
      const page = hasMore ? slice.slice(0, limit) : slice;
      const releases = full ? page : page.map(summarizeRelease);
      const last = page[page.length - 1];
      return {
        releases,
        ...(hasMore && last !== undefined
          ? {
              hasMore: true as const,
              nextCursor: encodeCursor({ a: PLUGIN_RELEASES, f: filterHash, k: [last.createdAt, last.id] }),
            }
          : {}),
      };
    },
  });
}
