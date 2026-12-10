/**
 * Stage a self-contained Niwa workspace, then switch the installed command to it.
 * Run from a checkout with Bun:
 *   bun scripts/install-client.ts stage [store]
 *   bun scripts/install-client.ts activate <release> [bin]
 *   bun scripts/install-client.ts install [store] [bin]
 */
import {
  chmodSync,
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const entry = "packages/niwa/bin/niwa.ts";
const bun = Bun.which("bun") ?? process.execPath;

/** Default number of staged releases to retain on activate (active + 1 rollback). */
export const DEFAULT_KEEP_RELEASES = 2;

const RELEASE_PREFIX = "release-";

function command(args: string[], options: { cwd: string; stdin?: Uint8Array; clean?: boolean; timeout?: number }): string {
  const child = Bun.spawnSync(args, {
    cwd: options.cwd,
    env: options.clean ? { PATH: process.env.PATH } : process.env,
    stdin: options.stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: options.timeout,
  });
  if (!child.success) throw new Error(args.slice(0, 2).join(" ") + " failed:\n" + child.stderr.toString() + child.stdout.toString());
  return child.stdout.toString();
}

function copySources(release: string): void {
  // Preserve workspace layout and runtime assets, including new files in the working checkout.
  const files = command(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard",
    "--", "package.json", "bun.lock", "bunfig.toml", "packages", "skills"], { cwd: root });
  for (const file of new Set(files.split("\0").filter(Boolean))) {
    const source = join(root, file);
    const state = lstatSync(source, { throwIfNoEntry: false });
    if (state === undefined) continue; // tracked deletion in the working checkout
    if (!state.isFile() || source !== realpathSync(source)) throw new Error("Expected a regular source file: " + file);
    const target = join(release, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    chmodSync(target, state.mode & 0o777);
  }
}

function stageCockpit(release: string): void {
  // Production releases install without devDependencies (including Vite), so build the Cockpit
  // bundle from the development checkout and place it under the release's exact source fingerprint.
  const built = command(
    [bun, "-e", 'import { buildCockpit } from "./packages/cockpit/src/index.ts"; console.log(await buildCockpit());'],
    { cwd: root, timeout: 120_000 },
  ).trim();
  if (!built) throw new Error("Cockpit build produced no output directory");
  const fp = command(
    [bun, "-e", 'import { fingerprint } from "./packages/cockpit/src/index.ts"; console.log(fingerprint());'],
    { cwd: release, clean: true, timeout: 15_000 },
  ).trim();
  if (!fp) throw new Error("Could not compute Cockpit fingerprint for staged release");
  const target = join(release, "packages", "cockpit", "dist", "builds", fp);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(built, target, { recursive: true });
}

function outsideCheckout(release: string): void {
  const location = relative(root, release);
  if (location !== ".." && !location.startsWith(".." + sep) && !isAbsolute(location)) {
    throw new Error("The release must be outside the development checkout");
  }
}

export function validate(release: string): void {
  outsideCheckout(release);
  function checkLinks(folder: string): void {
    for (const item of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, item.name);
      if (item.isDirectory()) checkLinks(path);
      if (!item.isSymbolicLink()) continue;
      const target = relative(release, realpathSync(path));
      if (isAbsolute(readlinkSync(path)) || target === ".." || target.startsWith(".." + sep) || isAbsolute(target)) {
        throw new Error("Dependency points outside the release: " + path);
      }
    }
  }
  checkLinks(release);

  const cli = join(release, entry);
  const skill = command([bun, cli, "skill"], { cwd: release, clean: true, timeout: 15_000 });
  if (!skill.startsWith("---\n") || !skill.includes("name: niwa")) throw new Error("Unexpected output from niwa skill");

  const probe = {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "niwa-install", version: "1" } },
  };
  const probeHome = join(release, ".install-probe");
  try {
    const output = command([bun, cli, "--home", probeHome, "mcp"], {
      cwd: release, clean: true, timeout: 15_000, stdin: new TextEncoder().encode(JSON.stringify(probe) + "\n"),
    });
    const response = JSON.parse(output.trim()) as { id?: number; result?: { serverInfo?: { name?: string } } };
    if (response.id !== 1 || response.result?.serverInfo?.name !== "niwa") throw new Error("Niwa MCP initialization failed");
  } finally {
    rmSync(probeHome, { recursive: true, force: true });
  }

  const cockpitProbe = command(
    [
      bun,
      "-e",
      'import { cockpitApp } from "./packages/cockpit/src/index.ts"; const app = await cockpitApp(); console.log(JSON.stringify({ root: app.root, imports: Object.keys(app.imports) }));',
    ],
    { cwd: release, clean: true, timeout: 15_000 },
  );
  const cockpit = JSON.parse(cockpitProbe.trim()) as { root?: string; imports?: string[] };
  if (
    !cockpit.root ||
    !cockpit.imports?.includes("@niwa-labs/ui-kit") ||
    !cockpit.imports.includes("@niwa-labs/cockpit-sdk")
  ) {
    throw new Error("Niwa Cockpit bundle validation failed");
  }
}

/** Read the retention count from NIWA_CLIENT_KEEP, falling back to DEFAULT_KEEP_RELEASES. */
export function keepCountFromEnv(env: Record<string, string | undefined> = process.env): number {
  const raw = env["NIWA_CLIENT_KEEP"]?.trim();
  if (raw === undefined || raw === "") return DEFAULT_KEEP_RELEASES;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) return DEFAULT_KEEP_RELEASES;
  return parsed;
}

/**
 * Remove old `release-*` directories inside `store`, keeping `activeName` and the newest
 * siblings up to `keep` total. Non-release entries are never touched.
 */
export function pruneReleases(store: string, activeName: string, keep = DEFAULT_KEEP_RELEASES): string[] {
  if (!activeName.startsWith(RELEASE_PREFIX) || keep < 1) return [];
  const entries = readdirSync(store, { withFileTypes: true })
    .filter((item) => item.isDirectory() && item.name.startsWith(RELEASE_PREFIX))
    .map((item) => {
      const path = join(store, item.name);
      const mtimeMs = statSync(path).mtimeMs;
      return { name: item.name, path, mtimeMs };
    });

  const others = entries
    .filter((item) => item.name !== activeName)
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

  const preserveOthers = Math.max(0, keep - 1);
  const removed: string[] = [];
  for (const obsolete of others.slice(preserveOthers)) {
    rmSync(obsolete.path, { recursive: true, force: true });
    removed.push(obsolete.name);
  }
  return removed;
}

export function stage(store: string): string {
  mkdirSync(store, { recursive: true, mode: 0o700 });
  const directory = realpathSync(store);
  outsideCheckout(directory);
  const release = mkdtempSync(join(directory, RELEASE_PREFIX));
  try {
    copySources(release);
    command([bun, "install", "--frozen-lockfile", "--production", "--backend=copyfile"], { cwd: release });
    stageCockpit(release);
    validate(release);
    return release;
  } catch (error) {
    rmSync(release, { recursive: true, force: true });
    throw error;
  }
}

const quote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";

export function activate(release: string, bin: string, options: { keep?: number } = {}): string {
  validate(release);
  mkdirSync(bin, { recursive: true });
  const name = join(bin, "niwa");
  // Stage the executable on the same filesystem. A failed update leaves the old command usable.
  const temporary = mkdtempSync(join(bin, ".niwa-update-"));
  const launcher = join(temporary, "niwa");
  try {
    writeFileSync(launcher, [
      "#!/bin/sh",
      "export NIWA_CLIENT_BIN=" + quote(name),
      "export NIWA_CLIENT_ROOT=" + quote(release),
      "exec " + quote(bun) + " " + quote(join(release, entry)) + ' "$@"',
      "",
    ].join("\n"), { mode: 0o755 });
    renameSync(launcher, name);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  const releaseName = basename(release);
  if (releaseName.startsWith(RELEASE_PREFIX)) {
    pruneReleases(dirname(release), releaseName, options.keep ?? keepCountFromEnv());
  }
  return name;
}

if (import.meta.main) {
  const [operation, ...args] = process.argv.slice(2);
  const defaultStore = join(homedir(), ".local", "share", "niwa-client");
  const defaultBin = join(homedir(), ".local", "bin");
  try {
    if (operation === "stage" && args.length <= 1) {
      console.log(stage(resolve(args[0] ?? defaultStore)));
    } else if (operation === "activate" && args[0] && args.length <= 2) {
      console.log(activate(realpathSync(args[0]), resolve(args[1] ?? defaultBin)));
    } else if (operation === "install" && args.length <= 2) {
      const staged = stage(resolve(args[0] ?? defaultStore));
      console.log(activate(staged, resolve(args[1] ?? defaultBin)));
    } else {
      throw new Error("Usage: install-client.ts stage [store] | activate <release> [bin] | install [store] [bin]");
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
