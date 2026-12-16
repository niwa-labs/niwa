/**
 * install-source.ts — detect how the running `niwa` CLI was installed and construct update commands.
 */

import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { DEFAULT_NPM_REGISTRY } from "./registry.ts";
import { isDistTag, parseVersion } from "./version.ts";

export const NIWA_PACKAGE_NAME = "@niwa-labs/niwa";
export const NIWA_PLUGIN_PREFIX = "@niwa-labs/niwa-";

export type GlobalPackageManagerSource = "bun-global" | "npm-global" | "pnpm-global" | "yarn-global";

export type CliInstallSource =
  | {
      readonly kind: "home-local";
      readonly packageRoot: string;
      readonly currentVersion: string;
      readonly homeDir: string;
    }
  | {
      readonly kind: "staged-client";
      readonly packageRoot: string;
      readonly currentVersion: string;
      readonly clientBin: string;
      readonly clientRoot: string;
      readonly storeDir: string;
    }
  | {
      readonly kind: GlobalPackageManagerSource;
      readonly packageRoot: string;
      readonly currentVersion: string;
    }
  | {
      readonly kind: "source-build";
      readonly packageRoot: string;
      readonly currentVersion: string;
    }
  | {
      readonly kind: "manual";
      readonly packageRoot?: string;
      readonly currentVersion: string;
    };

export interface PackageManagerCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly display: string;
}

export interface DetectCliInstallSourceOptions {
  readonly entryFile?: string;
  readonly home: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly npmGlobalPrefix?: () => Promise<string | undefined>;
}

/** True for `@niwa-labs/niwa` and official `@niwa-labs/niwa-*` plugin/composition packages. */
export function isManagedNiwaPackage(name: string): boolean {
  return name === NIWA_PACKAGE_NAME || name.startsWith(NIWA_PLUGIN_PREFIX);
}

/** Normalize a Homebrew Cellar Bun path to its stable symlink (`/opt/homebrew/bin/bun`) when present. */
export function stableBunExecutable(execPath: string = process.execPath): string {
  const cellar = /^(\/opt\/homebrew|\/usr\/local)\/Cellar\/bun\/[^/]+\/bin\/bun$/u.exec(execPath);
  if (cellar !== null) {
    const stable = `${cellar[1]}/bin/bun`;
    if (isExecutableFile(stable)) return stable;
  }
  return execPath;
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

/** Walk upward from `entryFile` to locate the enclosing `@niwa-labs/niwa` manifest and version. */
export function resolveNiwaPackageIdentity(
  entryFile: string | undefined = process.argv[1],
): { readonly packageRoot: string; readonly version: string; readonly isWorkspaceSource: boolean } | undefined {
  if (!entryFile) return undefined;
  let current: string;
  try {
    const resolved = realpathSync(entryFile);
    current = statSync(resolved).isDirectory() ? resolved : dirname(resolved);
  } catch {
    return undefined;
  }

  for (;;) {
    const manifestPath = join(current, "package.json");
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
          name?: unknown;
          version?: unknown;
        };
        if (manifest.name === NIWA_PACKAGE_NAME && typeof manifest.version === "string") {
          const isWorkspaceSource = isInsideWorkspaceCheckout(current);
          return { packageRoot: current, version: manifest.version, isWorkspaceSource };
        }
        if (typeof manifest.name === "string" && manifest.name.length > 0) {
          return undefined;
        }
      } catch {
        return undefined;
      }
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function isInsideWorkspaceCheckout(packageRoot: string): boolean {
  // Published `@niwa-labs/niwa` packages live under `node_modules/@niwa-labs/niwa` and bundle
  // internal packages under `./internal/`. A workspace checkout sits at `<repo>/packages/niwa`
  // with a root `package.json` declaring `"workspaces"`.
  const parent = dirname(packageRoot);
  if (parent.endsWith("/packages") || parent.endsWith("\\packages")) {
    const repoRoot = dirname(parent);
    const rootManifestPath = join(repoRoot, "package.json");
    if (existsSync(rootManifestPath)) {
      try {
        const rootManifest = JSON.parse(readFileSync(rootManifestPath, "utf8")) as {
          workspaces?: unknown;
        };
        if (Array.isArray(rootManifest.workspaces) && existsSync(join(repoRoot, ".git"))) {
          return true;
        }
      } catch {
        // Ignore unreadable parent manifest.
      }
    }
  }
  return false;
}

/** Classify a package root path against standard global package-manager installation layouts. */
export function classifyGlobalInstallPath(packageRoot: string): GlobalPackageManagerSource | undefined {
  const normalized = packageRoot.replaceAll("\\", "/").toLowerCase();
  if (/\/\.bun\/install\/global\/node_modules\/@niwa-labs\/niwa$/u.test(normalized)) {
    return "bun-global";
  }
  if (
    /\/pnpm\/global\/(?:v\d+\/[^/]+|[^/]+)(?:\/\.pnpm\/[^/]+)?\/node_modules\/@niwa-labs\/niwa$/u.test(normalized)
  ) {
    return "pnpm-global";
  }
  if (/\/(?:\.config\/yarn|\.yarn)\/global\/node_modules\/@niwa-labs\/niwa$/u.test(normalized)) {
    return "yarn-global";
  }
  if (
    /\/lib(?:64)?\/node_modules\/@niwa-labs\/niwa$/u.test(normalized) ||
    /\/npm\/node_modules\/@niwa-labs\/niwa$/u.test(normalized)
  ) {
    return "npm-global";
  }
  return undefined;
}

async function defaultNpmGlobalPrefix(platform: NodeJS.Platform): Promise<string | undefined> {
  try {
    const proc = Bun.spawnSync([platform === "win32" ? "npm.cmd" : "npm", "prefix", "--global"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 5_000,
    });
    if (!proc.success) return undefined;
    const text = proc.stdout.toString().trim();
    return text.length > 0 ? text : undefined;
  } catch {
    return undefined;
  }
}

function matchesNpmGlobalPrefix(packageRoot: string, globalPrefix: string, platform: NodeJS.Platform): boolean {
  const actual = safeRealpath(packageRoot);
  const candidates =
    platform === "win32"
      ? [join(globalPrefix, "node_modules", "@niwa-labs", "niwa")]
      : [
          join(globalPrefix, "lib", "node_modules", "@niwa-labs", "niwa"),
          join(globalPrefix, "lib64", "node_modules", "@niwa-labs", "niwa"),
          join(globalPrefix, "node_modules", "@niwa-labs", "niwa"),
        ];
  return candidates.some((candidate) => safeRealpath(candidate) === actual);
}

/** Detect how the currently running `niwa` binary was installed. */
export async function detectCliInstallSource(options: DetectCliInstallSourceOptions): Promise<CliInstallSource> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const identity = resolveNiwaPackageIdentity(options.entryFile);
  const currentVersion = identity?.version ?? "0.0.0";

  // 1. Staged client wrapper (`NIWA_CLIENT_BIN` + `NIWA_CLIENT_ROOT`), e.g. `~/.local/bin/niwa`.
  const clientBin = env["NIWA_CLIENT_BIN"]?.trim();
  const clientRoot = env["NIWA_CLIENT_ROOT"]?.trim();
  if (clientBin && clientRoot && identity !== undefined) {
    const resolvedClientRoot = safeRealpath(clientRoot);
    const resolvedPkgRoot = safeRealpath(identity.packageRoot);
    if (resolvedPkgRoot === resolvedClientRoot || resolvedPkgRoot.startsWith(`${resolvedClientRoot}/`) || resolvedPkgRoot.startsWith(`${resolvedClientRoot}\\`)) {
      return {
        kind: "staged-client",
        packageRoot: resolvedPkgRoot,
        currentVersion,
        clientBin: resolve(clientBin),
        clientRoot: resolvedClientRoot,
        storeDir: dirname(resolvedClientRoot),
      };
    }
  }

  if (identity === undefined) {
    return { kind: "manual", currentVersion };
  }

  // 2. Running directly from `<home>/node_modules/@niwa-labs/niwa`.
  const homeLocalRoot = join(safeRealpath(options.home), "node_modules", "@niwa-labs", "niwa");
  if (safeRealpath(identity.packageRoot) === safeRealpath(homeLocalRoot)) {
    return {
      kind: "home-local",
      packageRoot: identity.packageRoot,
      currentVersion,
      homeDir: safeRealpath(options.home),
    };
  }

  // 3. Monorepo git source checkout.
  if (identity.isWorkspaceSource) {
    return {
      kind: "source-build",
      packageRoot: identity.packageRoot,
      currentVersion,
    };
  }

  // 4. Standard global package-manager installation paths.
  const heuristic = classifyGlobalInstallPath(identity.packageRoot);
  if (heuristic !== undefined) {
    return {
      kind: heuristic,
      packageRoot: identity.packageRoot,
      currentVersion,
    };
  }

  // 5. Fallback: ask `npm prefix --global`.
  const prefix = await (options.npmGlobalPrefix ?? (() => defaultNpmGlobalPrefix(platform)))();
  if (prefix !== undefined && matchesNpmGlobalPrefix(identity.packageRoot, prefix, platform)) {
    return {
      kind: "npm-global",
      packageRoot: identity.packageRoot,
      currentVersion,
    };
  }

  return {
    kind: "manual",
    packageRoot: identity.packageRoot,
    currentVersion,
  };
}

/** Build the package-manager command that upgrades a global `@niwa-labs/niwa` CLI install. */
export function buildGlobalUpdateCommand(
  source: GlobalPackageManagerSource,
  versionOrTag: string,
  registry: string = DEFAULT_NPM_REGISTRY,
  platform: NodeJS.Platform = process.platform,
): PackageManagerCommand {
  const resolvedTarget = isDistTag(versionOrTag) ? versionOrTag : parseVersion(versionOrTag);
  const spec = `${NIWA_PACKAGE_NAME}@${resolvedTarget}`;
  const isDefaultRegistry = registry === DEFAULT_NPM_REGISTRY;

  switch (source) {
    case "bun-global": {
      const exe = platform === "win32" ? "bun.exe" : "bun";
      const args = isDefaultRegistry ? ["add", "--global", spec] : ["add", "--global", spec, `--registry=${registry}`];
      return { executable: exe, args, display: `bun ${args.join(" ")}` };
    }
    case "npm-global": {
      const exe = platform === "win32" ? "npm.cmd" : "npm";
      const args = isDefaultRegistry ? ["install", "--global", spec] : ["install", "--global", spec, "--registry", registry];
      return { executable: exe, args, display: `npm ${args.join(" ")}` };
    }
    case "pnpm-global": {
      const exe = platform === "win32" ? "pnpm.cmd" : "pnpm";
      const args = isDefaultRegistry ? ["add", "--global", spec] : ["add", "--global", spec, "--registry", registry];
      return { executable: exe, args, display: `pnpm ${args.join(" ")}` };
    }
    case "yarn-global": {
      const exe = platform === "win32" ? "yarn.cmd" : "yarn";
      const args = isDefaultRegistry ? ["global", "add", spec] : ["global", "add", spec, "--registry", registry];
      return { executable: exe, args, display: `yarn ${args.join(" ")}` };
    }
  }
}
