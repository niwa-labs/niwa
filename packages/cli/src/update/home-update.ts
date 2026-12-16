/**
 * home-update.ts — discover and atomically update `@niwa-labs/niwa` and `@niwa-labs/niwa-*`
 * plugins installed in a Niwa home directory (e.g. `~/.niwa/package.json`), with rollback safety.
 */

import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { DEFAULT_NPM_REGISTRY } from "./registry.ts";
import { isManagedNiwaPackage, NIWA_PACKAGE_NAME, stableBunExecutable } from "./install-source.ts";
import { classifyDependencySpec, formatUpdatedSpec, isSemverVersion } from "./version.ts";

export type HomeDependencySection = "dependencies" | "optionalDependencies";

export interface HomePackageEntry {
  readonly name: string;
  readonly section: HomeDependencySection;
  readonly role: "core" | "plugin";
  readonly spec: string;
  readonly installedVersion?: string;
  readonly localOverrideReason?: string;
}

export interface HomeWorkspaceSnapshot {
  readonly home: string;
  readonly present: boolean;
  readonly manifestPath: string;
  readonly compositionFile?: string;
  readonly hasLockfile: boolean;
  readonly packages: readonly HomePackageEntry[];
}

export interface HomePackageTarget {
  readonly name: string;
  readonly section: HomeDependencySection;
  readonly targetVersion: string;
}

export interface ApplyHomeUpdateOptions {
  readonly home: string;
  readonly targets: readonly HomePackageTarget[];
  readonly registry?: string;
  readonly bunExecutable?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly onPhase?: (phase: "staging" | "installing" | "validating") => void;
  readonly onOutput?: (chunk: string) => void;
  readonly runCommand?: (cmd: readonly string[], cwd: string, env: Record<string, string | undefined>) => Promise<void>;
  readonly validatePackages?: (home: string, targets: readonly HomePackageTarget[]) => Promise<void>;
}

const UPDATE_LOCK_FILE = ".niwa-update.lock";

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Acquire an exclusive PID lock file inside `dir`, automatically reclaiming stale locks from dead PIDs. */
export function acquireUpdateLock(dir: string): () => void {
  mkdirSync(dir, { recursive: true });
  const lockPath = join(dir, UPDATE_LOCK_FILE);
  const payload = JSON.stringify({ pid: process.pid, startedAt: Date.now() }) + "\n";

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      writeFileSync(lockPath, payload, { flag: "wx", mode: 0o600 });
      let released = false;
      return () => {
        if (released) return;
        released = true;
        rmSync(lockPath, { force: true });
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    try {
      const existing = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown };
      if (typeof existing.pid === "number" && Number.isInteger(existing.pid) && existing.pid > 0 && isProcessAlive(existing.pid)) {
        throw new Error(`Another niwa update is already running in ${dir} (pid ${String(existing.pid)})`);
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Another niwa update")) throw error;
    }
    rmSync(lockPath, { force: true });
  }
  throw new Error(`Could not acquire update lock at ${lockPath}`);
}

/** Read the currently installed version of `packageName` inside `<home>/node_modules`. */
export function readInstalledHomePackageVersion(home: string, packageName: string): string | undefined {
  const pkgJson = join(home, "node_modules", ...packageName.split("/"), "package.json");
  if (!existsSync(pkgJson)) return undefined;
  try {
    const manifest = JSON.parse(readFileSync(pkgJson, "utf8")) as { version?: unknown };
    return typeof manifest.version === "string" && isSemverVersion(manifest.version) ? manifest.version : undefined;
  } catch {
    return undefined;
  }
}

/** Inspect `<home>/package.json` for installed `@niwa-labs/niwa` core and `@niwa-labs/niwa-*` plugins. */
export function inspectHomeWorkspace(
  homeDir: string,
  extraPackages: readonly string[] = [],
): HomeWorkspaceSnapshot {
  const home = resolve(homeDir);
  const manifestPath = join(home, "package.json");
  const defaultComposition = join(home, "host.ts");
  const compositionFile = existsSync(defaultComposition) ? defaultComposition : undefined;
  const hasLockfile = existsSync(join(home, "bun.lock")) || existsSync(join(home, "bun.lockb"));

  if (!existsSync(manifestPath)) {
    return {
      home,
      present: false,
      manifestPath,
      compositionFile,
      hasLockfile,
      packages: [],
    };
  }

  let manifest: {
    dependencies?: Record<string, unknown>;
    optionalDependencies?: Record<string, unknown>;
    niwa?: { update?: { packages?: unknown } };
  };
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as typeof manifest;
  } catch (error) {
    throw new Error(`Failed to parse ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const configuredExtras = new Set<string>(extraPackages);
  const manifestExtras = manifest.niwa?.update?.packages;
  if (Array.isArray(manifestExtras)) {
    for (const item of manifestExtras) {
      if (typeof item === "string" && item.trim().length > 0) {
        configuredExtras.add(item.trim());
      }
    }
  }

  const seen = new Set<string>();
  const packages: HomePackageEntry[] = [];

  for (const section of ["dependencies", "optionalDependencies"] as const) {
    const table = manifest[section];
    if (table === undefined || table === null || typeof table !== "object") continue;
    for (const [name, rawSpec] of Object.entries(table)) {
      if (typeof rawSpec !== "string") continue;
      if (!isManagedNiwaPackage(name) && !configuredExtras.has(name)) continue;
      if (seen.has(name)) continue;
      seen.add(name);

      const classified = classifyDependencySpec(rawSpec);
      const installedVersion =
        readInstalledHomePackageVersion(home, name) ??
        (classified.kind === "registry" ? classified.version : undefined);

      packages.push({
        name,
        section,
        role: name === NIWA_PACKAGE_NAME ? "core" : "plugin",
        spec: rawSpec,
        ...(installedVersion === undefined ? {} : { installedVersion }),
        ...(classified.kind === "local" ? { localOverrideReason: classified.reason } : {}),
      });
    }
  }

  packages.sort((a, b) => {
    if (a.role !== b.role) return a.role === "core" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return {
    home,
    present: true,
    manifestPath,
    compositionFile,
    hasLockfile,
    packages,
  };
}

function writeAtomicFile(target: string, content: string): void {
  const tmp = `${target}.tmp-${String(process.pid)}-${randomUUID()}`;
  try {
    writeFileSync(tmp, content);
    renameSync(tmp, target);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

async function runStreamingCommand(
  cmd: readonly string[],
  cwd: string,
  env: Record<string, string | undefined>,
  onOutput?: (chunk: string) => void,
): Promise<void> {
  const proc = Bun.spawn([...cmd], {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const chunks: string[] = [];
  const pump = async (stream: ReadableStream<Uint8Array> | null): Promise<void> => {
    if (!stream) return;
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        chunks.push(text);
        try {
          onOutput?.(text);
        } catch {
          // Never fail installation on progress renderer errors.
        }
      }
      const tail = decoder.decode();
      if (tail.length > 0) chunks.push(tail);
    } finally {
      reader.releaseLock();
    }
  };
  const [exitCode] = await Promise.all([proc.exited, pump(proc.stdout), pump(proc.stderr)]);
  if (exitCode !== 0) {
    const details = chunks.join("").trim().slice(-2000);
    throw new Error(`${cmd.slice(0, 2).join(" ")} failed (exit ${String(exitCode)})${details ? `:\n${details}` : ""}`);
  }
}

/** Validate that every updated package is installed at the exact target version and resolves cleanly in Bun. */
async function defaultValidateHomePackages(
  home: string,
  targets: readonly HomePackageTarget[],
  bunExe: string,
  env: Record<string, string | undefined>,
): Promise<void> {
  for (const target of targets) {
    const actual = readInstalledHomePackageVersion(home, target.name);
    if (actual !== target.targetVersion) {
      throw new Error(
        `Package ${target.name} installed version ${actual ?? "<missing>"}; expected ${target.targetVersion}`,
      );
    }
  }
  const namesJson = JSON.stringify(targets.map((t) => t.name));
  const probeScript = [
    `const names = ${namesJson};`,
    `for (const name of names) {`,
    `  const resolved = import.meta.resolve(name);`,
    `  if (!resolved) throw new Error("Failed to resolve " + name);`,
    `}`,
  ].join("\n");
  const proc = Bun.spawnSync([bunExe, "-e", probeScript], {
    cwd: home,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  if (!proc.success) {
    const details = (proc.stderr.toString() || proc.stdout.toString()).trim();
    throw new Error(`Post-install resolution check failed${details ? `: ${details}` : ""}`);
  }
}

/**
 * Update target packages inside `<home>/package.json`, run `bun install`, validate every installed
 * version and resolution, and automatically roll back `package.json` + `bun.lock` on any failure.
 */
export async function applyHomeUpdate(options: ApplyHomeUpdateOptions): Promise<void> {
  if (options.targets.length === 0) return;

  const home = resolve(options.home);
  const manifestPath = join(home, "package.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`No package.json found in ${home}`);
  }

  const releaseLock = acquireUpdateLock(home);
  const backupDir = join(home, `.niwa-update-backup-${String(process.pid)}-${randomUUID()}`);
  const bunExe = options.bunExecutable ?? stableBunExecutable();
  const registry = options.registry ?? DEFAULT_NPM_REGISTRY;
  const env: Record<string, string | undefined> = { ...(options.env ?? process.env) };

  const runCmd =
    options.runCommand ?? ((cmd, cwd, runEnv) => runStreamingCommand(cmd, cwd, runEnv, options.onOutput));

  const lockFiles = ["bun.lock", "bun.lockb"];
  const backedUpLocks: string[] = [];

  try {
    options.onPhase?.("staging");
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    copyFileSync(manifestPath, join(backupDir, "package.json"));
    for (const lockName of lockFiles) {
      const lockPath = join(home, lockName);
      if (existsSync(lockPath)) {
        copyFileSync(lockPath, join(backupDir, lockName));
        backedUpLocks.push(lockName);
      }
    }

    const originalRaw = readFileSync(manifestPath, "utf8");
    const manifest = JSON.parse(originalRaw) as Record<string, Record<string, string> | undefined>;

    for (const target of options.targets) {
      const table = manifest[target.section];
      if (!table || typeof table[target.name] !== "string") {
        throw new Error(`Package ${target.name} is no longer listed in ${manifestPath}`);
      }
      table[target.name] = formatUpdatedSpec(table[target.name]!, target.targetVersion);
    }

    const indent = originalRaw.includes("\n  ") ? 2 : 2;
    const trailing = originalRaw.endsWith("\n") ? "\n" : "";
    writeAtomicFile(manifestPath, JSON.stringify(manifest, null, indent) + trailing);

    options.onPhase?.("installing");
    const installArgs =
      registry === DEFAULT_NPM_REGISTRY
        ? [bunExe, "install"]
        : [bunExe, "install", `--registry=${registry}`];
    await runCmd(installArgs, home, env);

    options.onPhase?.("validating");
    if (options.validatePackages) {
      await options.validatePackages(home, options.targets);
    } else {
      await defaultValidateHomePackages(home, options.targets, bunExe, env);
    }

    rmSync(backupDir, { recursive: true, force: true });
  } catch (error) {
    // Roll back manifest and lockfile and restore node_modules cleanly.
    let rollbackError: string | undefined;
    try {
      const backupManifest = join(backupDir, "package.json");
      if (existsSync(backupManifest)) {
        copyFileSync(backupManifest, manifestPath);
      }
      for (const lockName of lockFiles) {
        const backupLock = join(backupDir, lockName);
        const liveLock = join(home, lockName);
        if (backedUpLocks.includes(lockName) && existsSync(backupLock)) {
          copyFileSync(backupLock, liveLock);
        } else if (!backedUpLocks.includes(lockName)) {
          rmSync(liveLock, { force: true });
        }
      }
      const restoreArgs =
        backedUpLocks.length > 0
          ? [bunExe, "install", "--frozen-lockfile"]
          : [bunExe, "install"];
      await runCmd(restoreArgs, home, env);
      rmSync(backupDir, { recursive: true, force: true });
    } catch (rbErr) {
      rollbackError = rbErr instanceof Error ? rbErr.message : String(rbErr);
    }

    const reason = error instanceof Error ? error.message : String(error);
    if (rollbackError !== undefined) {
      throw new Error(
        `Home update failed (${reason}) and rollback encountered an error (${rollbackError}); backup kept at ${backupDir}`,
      );
    }
    throw new Error(`Home update failed and was rolled back cleanly: ${reason}`);
  } finally {
    releaseLock();
  }
}
