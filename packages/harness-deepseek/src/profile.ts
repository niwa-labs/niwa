/**
 * What a DeepSeek Harness installation needs inside a box, and the places it keeps its own state.
 *
 * The harness is a Node program: `dsh` boots a profile under `$DSH_HOME`, and the profile is a
 * directory of plugins that the program runs. A session of it therefore needs the program, the
 * runtime it runs on, the installation it was installed in, and the one directory it writes in.
 *
 * What it writes is the harness home: its profiles, its sessions and their logs, its cache and the
 * credentials file beside them. The home is the only place it writes, so the box is given it whole
 * and nothing of the user's own home: a box that may write `~/.dsh` may not read `~/.ssh`, and
 * `~/.dsh` is never the user's home itself.
 *
 * The endpoint it reaches is the one of its model, `api.deepseek.com`, and nothing else. A
 * deployment that names another endpoint says so itself, through the installation's `net`.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

import { realPlace } from "@niwa-labs/sandbox";
import type { BoxProfile } from "@niwa-labs/sandbox";

/** The directory the harness keeps its state in when nothing says otherwise: `~/.dsh`. */
export const DEFAULT_DSH_HOME = join(homedir(), ".dsh");

/** The variable that points at the harness home. An empty value is none. */
export const DSH_HOME_ENV = "DSH_HOME";

/**
 * The variable that points at the program that runs the harness. It is niwa's own override: the
 * harness itself names no such variable, so the name of the kind in capitals with `_BIN` is the
 * rule the finding uses.
 */
export const DSH_BIN_ENV = "DSH_BIN";

/** The endpoint of the DeepSeek models and files API. */
export const DEEPSEEK_API_HOST = "api.deepseek.com";

/**
 * The home of an installation: the one it names, else `$DSH_HOME`, else `~/.dsh` — the order the
 * harness itself resolves its home in (`resolveDshHome`).
 */
export function dshHome(named?: string, env: Readonly<Record<string, string | undefined>> = process.env): string {
  const home = realPlace(named?.trim() || env[DSH_HOME_ENV]?.trim() || DEFAULT_DSH_HOME);
  const userHomeFromDsh = relative(home, realPlace(homedir()));
  if (!isAbsolute(userHomeFromDsh) && userHomeFromDsh !== ".." && !userHomeFromDsh.startsWith(`..${sep}`)) {
    throw new TypeError("DSH_HOME must be a separate directory and cannot contain the user home");
  }
  return home;
}

/**
 * What an installation of the harness needs inside a box.
 *
 * Its program (`dsh`), the runtime that program runs on, and the installation the program belongs
 * to: the harness is a published package, and its launcher is a link into it, so the package is
 * named through `bin` as well — the program and its package are never closed to another box.
 *
 * It writes its home and nothing else: the profiles it boots, the sessions it persists, its cache
 * and the credentials file beside them.
 */
export function deepseekProfile(home: string, program: string): BoxProfile {
  return ({ bin }) => {
    const programPaths = bin(program);
    const dependencyRoot = dedicatedDependencyRoot(programPaths);
    return {
      read: [...programPaths, ...bin("node"), ...(dependencyRoot ? [dependencyRoot] : []), ...enclosingManifests(home)],
      write: [home],
      net: [DEEPSEEK_API_HOST],
    };
  };
}

/**
 * The `package.json` files above the home, those that exist. Node looks for the package scope of a
 * profile's imports by walking up from the home: a manifest it finds but may not read fails the
 * import of every plugin of the profile, where a missing one is passed by. Only the files are opened,
 * never their directories.
 */
export function enclosingManifests(home: string): string[] {
  const found: string[] = [];
  for (let dir = dirname(home); ; dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest)) found.push(manifest);
    if (dirname(dir) === dir) return found;
  }
}

/** A dedicated npm prefix may hoist DSH's runtime dependencies beside the package. */
function dedicatedDependencyRoot(paths: readonly string[]): string | undefined {
  const cli = paths.find((path) => path.endsWith("/node_modules/@deepseek-ai/dsh"));
  if (cli === undefined) return undefined;
  const modules = dirname(dirname(cli));
  try {
    const manifest = JSON.parse(readFileSync(join(dirname(modules), "package.json"), "utf8"));
    if (Object.keys(manifest.dependencies ?? {}).join() === "@deepseek-ai/dsh" &&
        !manifest.workspaces && !Object.keys(manifest.devDependencies ?? {}).length &&
        !Object.keys(manifest.optionalDependencies ?? {}).length) return modules;
  } catch {
    // Globally installed or nested packages already have their own package paths.
  }
  return undefined;
}
