/**
 * client-update.ts — update the `niwa` CLI binary across global package managers and staged
 * versioned client installs (`NIWA_CLIENT_BIN` / `NIWA_CLIENT_ROOT`).
 */

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

import { acquireUpdateLock } from "./home-update.ts";
import {
  buildGlobalUpdateCommand,
  NIWA_PACKAGE_NAME,
  resolveNiwaPackageIdentity,
  stableBunExecutable,
  type CliInstallSource,
  type PackageManagerCommand,
} from "./install-source.ts";
import { DEFAULT_NPM_REGISTRY } from "./registry.ts";

const RELEASE_PREFIX = "release-";
const DEFAULT_KEEP_RELEASES = 2;

export interface ApplyClientUpdateOptions {
  readonly source: CliInstallSource;
  readonly targetVersion: string;
  readonly registry?: string;
  readonly bunExecutable?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly entryFile?: string;
  readonly onPhase?: (phase: "staging" | "installing" | "validating" | "activating") => void;
  readonly onOutput?: (chunk: string) => void;
  readonly runPackageManager?: (command: PackageManagerCommand, cwd?: string) => Promise<void>;
  readonly readInstalledVersion?: () => string | undefined;
  readonly validateStagedRelease?: (releaseDir: string, expectedVersion: string) => Promise<void>;
}

export interface ClientUpdateResult {
  readonly updated: boolean;
  readonly launcherCommand: readonly string[];
  readonly releaseDir?: string;
}

function quoteShell(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function keepCountFromEnv(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env["NIWA_CLIENT_KEEP"]?.trim();
  if (!raw) return DEFAULT_KEEP_RELEASES;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : DEFAULT_KEEP_RELEASES;
}

/** Remove older `release-*` siblings in `storeDir`, keeping `activeName` + newest up to `keep`. */
export function pruneStagedClientReleases(storeDir: string, activeName: string, keep = DEFAULT_KEEP_RELEASES): string[] {
  if (!activeName.startsWith(RELEASE_PREFIX) || keep < 1 || !existsSync(storeDir)) return [];
  const entries = readdirSync(storeDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(RELEASE_PREFIX))
    .map((entry) => {
      const full = join(storeDir, entry.name);
      return { name: entry.name, path: full, mtimeMs: statSync(full).mtimeMs };
    });

  const others = entries
    .filter((item) => item.name !== activeName)
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

  const removed: string[] = [];
  for (const obsolete of others.slice(Math.max(0, keep - 1))) {
    rmSync(obsolete.path, { recursive: true, force: true });
    removed.push(obsolete.name);
  }
  return removed;
}

async function runCommand(
  cmd: readonly string[],
  cwd: string | undefined,
  env: Record<string, string | undefined>,
  onOutput?: (chunk: string) => void,
): Promise<void> {
  const proc = Bun.spawn([...cmd], {
    ...(cwd === undefined ? {} : { cwd }),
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
          // Ignore progress renderer errors.
        }
      }
      const tail = decoder.decode();
      if (tail.length > 0) chunks.push(tail);
    } finally {
      reader.releaseLock();
    }
  };
  const [code] = await Promise.all([proc.exited, pump(proc.stdout), pump(proc.stderr)]);
  if (code !== 0) {
    const details = chunks.join("").trim().slice(-2000);
    throw new Error(`${cmd.slice(0, 2).join(" ")} failed (exit ${String(code)})${details ? `:\n${details}` : ""}`);
  }
}

/** Validate a staged npm client release before flipping the launcher. */
async function defaultValidateStagedClientRelease(
  releaseDir: string,
  expectedVersion: string,
  bunExe: string,
): Promise<void> {
  const pkgRoot = join(releaseDir, "node_modules", "@niwa-labs", "niwa");
  const manifestPath = join(pkgRoot, "package.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Staged client release is missing ${manifestPath}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: unknown; version?: unknown };
  if (manifest.name !== NIWA_PACKAGE_NAME || manifest.version !== expectedVersion) {
    throw new Error(
      `Staged client release contains ${String(manifest.name)}@${String(manifest.version)}; expected ${NIWA_PACKAGE_NAME}@${expectedVersion}`,
    );
  }

  const binPath = join(pkgRoot, "bin", "niwa.ts");
  if (!existsSync(binPath)) {
    throw new Error(`Staged client release is missing ${binPath}`);
  }

  const cleanEnv = { PATH: process.env["PATH"] };

  // 1. Verify CLI skill command works cleanly.
  const skill = Bun.spawnSync([bunExe, binPath, "skill"], {
    cwd: releaseDir,
    env: cleanEnv,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
  });
  const skillOut = skill.stdout.toString();
  if (!skill.success || !skillOut.startsWith("---\n") || !skillOut.includes("name: niwa")) {
    throw new Error(`Staged CLI validation failed on "niwa skill": ${skill.stderr.toString().trim() || skillOut.trim()}`);
  }

  // 2. Verify MCP stdio handshake responds cleanly.
  const probeHome = join(releaseDir, ".update-probe");
  try {
    const initRequest = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "niwa-update", version: "1" } },
    });
    const mcp = Bun.spawnSync([bunExe, binPath, "--home", probeHome, "mcp"], {
      cwd: releaseDir,
      env: cleanEnv,
      stdin: new TextEncoder().encode(`${initRequest}\n`),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    });
    if (!mcp.success) {
      throw new Error(`Staged MCP validation failed: ${mcp.stderr.toString().trim()}`);
    }
    const resp = JSON.parse(mcp.stdout.toString().trim()) as { id?: number; result?: { serverInfo?: { name?: string } } };
    if (resp.id !== 1 || resp.result?.serverInfo?.name !== "niwa") {
      throw new Error("Staged MCP initialize returned unexpected server info");
    }
  } finally {
    rmSync(probeHome, { recursive: true, force: true });
  }
}

/**
 * Update the `niwa` CLI binary in place (global package manager) or via an isolated versioned
 * staging directory with atomic launcher activation (`staged-client`).
 */
export async function applyClientUpdate(options: ApplyClientUpdateOptions): Promise<ClientUpdateResult> {
  const { source, targetVersion } = options;
  const bunExe = options.bunExecutable ?? stableBunExecutable();
  const registry = options.registry ?? DEFAULT_NPM_REGISTRY;
  const env: Record<string, string | undefined> = { ...(options.env ?? process.env) };
  const platform = options.platform ?? process.platform;

  if (source.kind === "home-local") {
    return {
      updated: false,
      launcherCommand: [bunExe, join(source.homeDir, "node_modules", "@niwa-labs", "niwa", "bin", "niwa.ts")],
    };
  }

  if (source.kind === "source-build" || source.kind === "manual") {
    throw new Error(`CLI installation source "${source.kind}" cannot be updated automatically`);
  }

  if (source.kind === "staged-client") {
    mkdirSync(source.storeDir, { recursive: true, mode: 0o700 });
    const releaseLock = acquireUpdateLock(source.storeDir);
    const stagingDir = join(source.storeDir, `.staging-${targetVersion}-${String(process.pid)}-${randomUUID()}`);

    try {
      options.onPhase?.("staging");
      mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(stagingDir, "package.json"),
        JSON.stringify(
          {
            name: "niwa-client-release",
            private: true,
            type: "module",
            dependencies: { [NIWA_PACKAGE_NAME]: targetVersion },
          },
          null,
          2,
        ) + "\n",
      );

      options.onPhase?.("installing");
      const installArgs =
        registry === DEFAULT_NPM_REGISTRY
          ? [bunExe, "install", "--production", "--backend=copyfile"]
          : [bunExe, "install", "--production", "--backend=copyfile", `--registry=${registry}`];
      if (options.runPackageManager) {
        await options.runPackageManager(
          { executable: installArgs[0]!, args: installArgs.slice(1), display: installArgs.join(" ") },
          stagingDir,
        );
      } else {
        await runCommand(installArgs, stagingDir, env, options.onOutput);
      }

      options.onPhase?.("validating");
      if (options.validateStagedRelease) {
        await options.validateStagedRelease(stagingDir, targetVersion);
      } else {
        await defaultValidateStagedClientRelease(stagingDir, targetVersion, bunExe);
      }

      options.onPhase?.("activating");
      let releaseName = `${RELEASE_PREFIX}${targetVersion}`;
      let releaseDir = join(source.storeDir, releaseName);
      if (existsSync(releaseDir)) {
        releaseName = `${RELEASE_PREFIX}${targetVersion}-${randomUUID().slice(0, 6)}`;
        releaseDir = join(source.storeDir, releaseName);
      }
      renameSync(stagingDir, releaseDir);

      // Atomically swap the launcher executable on the same filesystem.
      const binDir = dirname(source.clientBin);
      mkdirSync(binDir, { recursive: true });
      const binEntry = join(releaseDir, "node_modules", "@niwa-labs", "niwa", "bin", "niwa.ts");
      const tmpDir = mkdtempSync(join(binDir, ".niwa-update-"));
      const tmpLauncher = join(tmpDir, basename(source.clientBin));
      try {
        const launcherBody = [
          "#!/bin/sh",
          `export NIWA_CLIENT_BIN=${quoteShell(source.clientBin)}`,
          `export NIWA_CLIENT_ROOT=${quoteShell(releaseDir)}`,
          `exec ${quoteShell(bunExe)} ${quoteShell(binEntry)} "$@"`,
          "",
        ].join("\n");
        writeFileSync(tmpLauncher, launcherBody, { mode: 0o755 });
        chmodSync(tmpLauncher, 0o755);
        renameSync(tmpLauncher, source.clientBin);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }

      pruneStagedClientReleases(source.storeDir, releaseName, keepCountFromEnv(env));

      return {
        updated: true,
        launcherCommand: [source.clientBin],
        releaseDir,
      };
    } catch (error) {
      rmSync(stagingDir, { recursive: true, force: true });
      throw error;
    } finally {
      releaseLock();
    }
  }

  // Global package manager (`bun-global`, `npm-global`, `pnpm-global`, `yarn-global`).
  const command = buildGlobalUpdateCommand(source.kind, targetVersion, registry, platform);
  options.onPhase?.("installing");
  if (options.runPackageManager) {
    await options.runPackageManager(command);
  } else {
    await runCommand([command.executable, ...command.args], undefined, env, options.onOutput);
  }

  options.onPhase?.("validating");
  const installedVersion =
    options.readInstalledVersion !== undefined
      ? options.readInstalledVersion()
      : resolveNiwaPackageIdentity(options.entryFile)?.version;
  if (installedVersion !== undefined && installedVersion !== targetVersion) {
    throw new Error(
      `Global CLI update installed ${installedVersion}; expected ${targetVersion}`,
    );
  }

  return {
    updated: true,
    launcherCommand: [bunExe, join(source.packageRoot, "bin", "niwa.ts")],
  };
}
