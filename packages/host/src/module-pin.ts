/**
 * Single-copy module resolution for the running host's workspace packages and shared dependencies.
 *
 * When a composition file or dynamically installed plugin lives beside a separate `node_modules/`
 * tree (for example `~/.niwa/node_modules/` while `niwa serve` runs from a staged release), Bun
 * would otherwise load a second physical copy of `@niwa-labs/core` and other host packages,
 * breaking native `instanceof` checks and splitting module singletons.
 *
 * `pinHostModules()` registers one idempotent `Bun.plugin` using `build.module` for every JS/TS
 * export actually present in the running host's `packages/` directory, plus `"niwa"` and `"zod"`.
 * External packages outside `packages/` are never registered and continue resolving normally from
 * their own `node_modules/`.
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

type ExportTarget =
  | string
  | { readonly [condition: string]: ExportTarget | null | undefined }
  | null
  | undefined;

interface PackageManifest {
  readonly name?: unknown;
  readonly main?: unknown;
  readonly exports?: ExportTarget;
}

const JS_MODULE_EXT = /\.(?:[cm]?[jt]sx?)$/;
const DECLARATION_EXT = /\.d\.[cm]?ts$/;
const hostRequire = createRequire(import.meta.url);

let pinned = false;

function isJsModuleTarget(relativePath: string): boolean {
  return JS_MODULE_EXT.test(relativePath) && !DECLARATION_EXT.test(relativePath);
}

function existingRealpath(filePath: string): string | undefined {
  if (!existsSync(filePath)) return undefined;
  return realpathSync(filePath);
}

function resolveExportTarget(target: ExportTarget): string | undefined {
  if (typeof target === "string") return target;
  if (target === null || typeof target !== "object") return undefined;
  for (const key of ["bun", "import", "default"]) {
    const candidate = resolveExportTarget(target[key]);
    if (candidate !== undefined) return candidate;
  }
  return undefined;
}

function exportEntriesOf(manifest: PackageManifest): Array<[string, ExportTarget]> {
  const { exports: field, main } = manifest;
  if (typeof field === "string") return [[".", field]];
  if (field !== null && typeof field === "object") {
    const entries = Object.entries(field);
    if (entries.length === 0) return [];
    const hasSubpathKeys = entries.some(([key]) => key === "." || key.startsWith("./"));
    return hasSubpathKeys ? entries : [[".", field]];
  }
  if (field === undefined && typeof main === "string") return [[".", main]];
  return [];
}

function resolveSharedDependency(specifier: string, workspaceRoot?: string): string | undefined {
  const hostSrcDir = dirname(import.meta.path);
  const candidates =
    workspaceRoot === undefined
      ? [hostSrcDir]
      : [join(resolve(workspaceRoot), "packages", "host", "src"), resolve(workspaceRoot), hostSrcDir];
  for (const from of candidates) {
    if (!existsSync(from)) continue;
    try {
      return realpathSync(Bun.resolveSync(specifier, from));
    } catch {
      // Try the next resolution root.
    }
  }
  return undefined;
}

/**
 * Discover the exact specifier-to-file map for every JS/TS export in the running host's
 * `packages/` directory, plus the `"niwa"` alias and `"zod"`.
 */
export function discoverHostModules(workspaceRoot?: string): Map<string, string> {
  const packagesDir =
    workspaceRoot === undefined
      ? resolve(dirname(import.meta.path), "..", "..")
      : join(resolve(workspaceRoot), "packages");

  const targets = new Map<string, string>();
  if (existsSync(packagesDir)) {
    for (const entry of readdirSync(packagesDir).sort()) {
      const pkgDir = join(packagesDir, entry);
      const manifestPath = join(pkgDir, "package.json");
      if (!existsSync(manifestPath)) continue;

      let manifest: PackageManifest;
      try {
        manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PackageManifest;
      } catch {
        continue;
      }
      if (typeof manifest.name !== "string" || manifest.name === "") continue;

      for (const [subpath, target] of exportEntriesOf(manifest)) {
        if (subpath.includes("*")) continue;
        if (subpath !== "." && !subpath.startsWith("./")) continue;
        const relativeTarget = resolveExportTarget(target);
        if (relativeTarget === undefined || !isJsModuleTarget(relativeTarget)) continue;
        const resolved = existingRealpath(resolve(pkgDir, relativeTarget));
        if (resolved === undefined) continue;
        const specifier = subpath === "." ? manifest.name : `${manifest.name}/${subpath.slice(2)}`;
        targets.set(specifier, resolved);
      }
    }

    const niwaEntry = targets.get("@niwa-labs/niwa") ?? existingRealpath(join(packagesDir, "niwa", "src", "index.ts"));
    if (niwaEntry !== undefined) targets.set("niwa", niwaEntry);
  }

  const zodPath = resolveSharedDependency("zod", workspaceRoot);
  if (zodPath !== undefined) targets.set("zod", zodPath);

  return targets;
}

function isAsyncRequireError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ERR_REQUIRE_ASYNC_MODULE") {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("require() async module");
}

function exportsObjectOf(loaded: unknown): Record<string, unknown> {
  if (Object.prototype.toString.call(loaded) === "[object Module]") {
    return { ...(loaded as Record<string, unknown>) };
  }
  if (typeof loaded === "object" && loaded !== null) {
    const record = loaded as Record<string, unknown>;
    return "default" in record ? { ...record } : { ...record, default: loaded };
  }
  return { default: loaded };
}

/**
 * Pin the running host's workspace packages, `"niwa"`, and `"zod"` in Bun's runtime module loader.
 *
 * Safe to call multiple times: only the first call registers the `Bun.plugin`.
 */
export function pinHostModules(workspaceRoot?: string): void {
  if (pinned) return;

  const targets = discoverHostModules(workspaceRoot);
  if (targets.size === 0) return;
  pinned = true;

  const syncCache = new Map<string, Record<string, unknown>>();
  const asyncCache = new Map<string, Promise<Record<string, unknown>>>();

  const loadAsync = (targetPath: string): Promise<Record<string, unknown>> => {
    let pending = asyncCache.get(targetPath);
    if (pending === undefined) {
      pending = import(targetPath).then(
        (mod: Record<string, unknown>) => {
          const exports = { ...mod };
          syncCache.set(targetPath, exports);
          return exports;
        },
        (error: unknown) => {
          asyncCache.delete(targetPath);
          throw error;
        },
      );
      asyncCache.set(targetPath, pending);
    }
    return pending;
  };

  const loadModule = (
    targetPath: string,
  ): { exports: Record<string, unknown>; loader: "object" } | Promise<{ exports: Record<string, unknown>; loader: "object" }> => {
    const cached = syncCache.get(targetPath);
    if (cached !== undefined) return { exports: cached, loader: "object" };

    try {
      const mod: unknown = hostRequire(targetPath);
      const exports = exportsObjectOf(mod);
      syncCache.set(targetPath, exports);
      return { exports, loader: "object" };
    } catch (error: unknown) {
      if (!isAsyncRequireError(error)) throw error;
    }

    return loadAsync(targetPath).then((exports) => ({ exports, loader: "object" }));
  };

  Bun.plugin({
    name: "niwa-host-modules",
    setup(build) {
      for (const [specifier, targetPath] of targets) {
        build.module(specifier, () => loadModule(targetPath));
      }
    },
  });
}
