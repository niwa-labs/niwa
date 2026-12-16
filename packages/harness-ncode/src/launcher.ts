import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import type { ProfileContext } from "@niwa-labs/sandbox";

const VERSIONED_BUILD_ID = /^(?:export[ \t]+)?NCODE_BUILD_ID=([0-9a-f]{40})$/m;
const ANY_VERSIONED_BUILD_ID = /^(?:export[ \t]+)?(?:NCODE|MCODE)_BUILD_ID=[0-9a-f]{40}$/m;

// A literal Node path in a launcher is not enough to grant access. Check the
// distribution, then give the box the executable alone, never its prefix.
function pinnedNode(path: string, context: ProfileContext): readonly string[] | undefined {
  if (!isAbsolute(path)) return undefined;
  try {
    const runtime = realpathSync(path);
    if (basename(runtime) !== "node" || basename(dirname(runtime)) !== "bin" || Bun.which(runtime) === null) return undefined;
    if (!existsSync(join(dirname(dirname(runtime)), "include", "node", "node_version.h"))) return undefined;
    return context.bin(path);
  } catch {
    return undefined;
  }
}

function manifest(dir: string) {
  const file = join(dir, "package.json");
  if (realpathSync(file) !== file) return;
  const stat = statSync(file);
  if (!stat.isFile() || stat.size > 256 * 1024 || stat.nlink !== 1) return;
  return JSON.parse(readFileSync(file, "utf8"));
}

function isNcodeBin(file: string): boolean {
  if (basename(file) !== "cli.js") return false;
  try {
    const metadata = manifest(dirname(file));
    return metadata?.name === "@niwa-labs/ncode" && metadata.bin?.ncode === "cli.js";
  } catch {
    return false;
  }
}

/** The active package of a versioned ncode launcher and the Node installation it pins. */
export function versionedPrograms(launcher: string, context: ProfileContext): readonly string[] | undefined {
  if (basename(launcher) !== "ncode" || basename(dirname(launcher)) !== "bin") return undefined;
  try {
    const file = statSync(launcher);
    if (!file.isFile() || file.size > 4096) return undefined;
    const script = readFileSync(launcher, "utf8");
    const revision = VERSIONED_BUILD_ID.exec(script)?.[1];
    const command = /^exec[ \t]+"?(\/[^\s'"`$]+\/node)"?[ \t]+"?(\/[^\s'"`$]+\/cli\.js)"?[ \t]+"\$@"[ \t]*$/m.exec(script);
    if (!revision || !command?.[1] || !command[2]) return undefined;
    const prefix = dirname(dirname(launcher));
    const release = join("installs", "ncode", revision, "lib", "node_modules", "@niwa-labs", "ncode");
    const pkg = dirname(command[2]);
    const installed = join(realpathSync(prefix), release);
    if (realpathSync(pkg) !== installed || realpathSync(command[2]) !== join(installed, "cli.js")) return undefined;
    const metadata = manifest(installed);
    const build = JSON.parse(readFileSync(join(installed, "release.json"), "utf8"));
    if (metadata?.name !== "@niwa-labs/ncode" || build.revision !== revision) return undefined;

    const node = pinnedNode(command[1], context);
    return node && [...context.bin(pkg), ...node];
  } catch {
    return undefined;
  }
}

export const NCODE_EXTERNAL_TOOL_FLAGS = ["--no-builtin-tools", "--session-mcp-only"] as const;

interface NcodeLauncher {
  readonly path: string;
  readonly searchPath: string;
}

/** Resolve only against the host's installation configuration, before any session is given. */
export function ncodeLauncher(program: string): NcodeLauncher | undefined {
  const searchPath = (process.env["PATH"] ?? "/usr/bin:/bin").split(delimiter).filter(isAbsolute).join(delimiter);
  const found = Bun.which(program, { PATH: searchPath });
  if (found === null) return undefined;
  const path = resolve(found);
  // npm's bin link can live inside a different account. Pin the verified
  // entry for both ACP and the box so neither ever opens that account.
  try {
    const real = realpathSync(path);
    return { path: path !== real && isNcodeBin(real) ? real : path, searchPath };
  } catch {
    return { path, searchPath };
  }
}

/** Probe the host-selected program, without passing a session's directory, token or environment. */
export function externalToolsProgram(launcher: NcodeLauncher): string | undefined {
  try {
    const executable = realpathSync(launcher.path);
    const answer = spawnSync(executable, ["acp", "--help"], {
      cwd: dirname(executable),
      env: { HOME: homedir(), PATH: launcher.searchPath, LC_ALL: "C", NCODE_DISABLE_TELEMETRY: "1", NCODE_SERVER_MODE: "off" },
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
    });
    if (answer.error !== undefined || answer.status !== 0) return undefined;
    const options = new Set(answer.stdout.split(/\r?\n/).flatMap((line) => {
      const option = /^\s+--([a-z][a-z-]*)(?:\s|$)/.exec(line)?.[1];
      return option === undefined ? [] : [`--${option}`];
    }));
    return NCODE_EXTERNAL_TOOL_FLAGS.every((flag) => options.has(flag)) ? executable : undefined;
  } catch {
    return undefined;
  }
}

// A checkout loads SQLite from its root. npm can hoist the same dependencies
// next to @niwa-labs/ncode. Limit lookup to these two known layouts.
function runtimeFiles(dist: string): string[] {
  try {
    const parent = dirname(dist);
    const source = basename(dist) === "dist" && manifest(parent)?.name === "@niwa-labs/ncode";
    const npm = basename(dist) === "ncode" && basename(parent) === "@niwa-labs" &&
      basename(dirname(parent)) === "node_modules";
    if (!source && !npm) return [];
    const modules = source ? join(parent, "node_modules") : dirname(parent);
    const paths = source ? [join(parent, "package.json")] : [];
    for (const name of ["better-sqlite3", "bindings", "file-uri-to-path"]) {
      if (npm && existsSync(join(dist, "node_modules", name))) continue;
      const pkg = join(modules, name);
      if (realpathSync(pkg) !== pkg || manifest(pkg)?.name !== name) return [];
      paths.push(pkg);
    }
    return paths;
  } catch {
    return [];
  }
}

/** An Ncode distribution can be selected directly through its published bin entry or a local wrapper. */
export function distributionPrograms(launcher: string, context: ProfileContext): readonly string[] {
  try {
    const executable = realpathSync(launcher);
    // Recognize a literal local build wrapper only. Never evaluate shell expansions
    // or fall back from a failed versioned release verification.
    const file = statSync(executable);
    if (file.isFile() && file.size <= 4096) {
      const script = readFileSync(executable, "utf8");
      const command = /^exec[ \t]+"?((?:\/[^\s'"`$]+\/)?node)"?[ \t]+"?(\/[^\s'"`$]+\/cli\.js)"?[ \t]+"\$@"[ \t]*$/m.exec(script);
      if (command?.[1] && command[2] && !ANY_VERSIONED_BUILD_ID.test(script)) {
        const entry = realpathSync(command[2]);
        if (isNcodeBin(entry) && statSync(entry).isFile()) {
          const dist = dirname(entry);
          const runtime = runtimeFiles(dist).flatMap((p) => context.bin(p));
          const node = pinnedNode(command[1], context);
          return [...context.bin(dist), ...runtime, ...(node ?? [])];
        }
      }
    }
    if (isNcodeBin(executable)) {
      const pkg = dirname(executable);
      const runtime = runtimeFiles(pkg).flatMap((p) => context.bin(p));
      return [...context.bin(pkg), ...runtime];
    }
  } catch {
    // An arbitrary wrapper gets only its own launcher and ordinary runtime paths.
  }
  return [];
}
