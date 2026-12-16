/**
 * Installation home and SQLite storage path helpers shared by the OpenCode reading and control
 * sides.
 *
 * OpenCode stores its data under `$XDG_DATA_HOME/opencode` (defaulting to `~/.local/share/opencode`)
 * and selects its SQLite file via `OPENCODE_DB` / `OPENCODE_DISABLE_CHANNEL_DB`. Both sides must
 * agree on the database location, and any custom `OPENCODE_DB` (including SQLite sidecars `-wal`,
 * `-shm`, `-journal`) must resolve inside the installation home.
 */

import { existsSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { realPlace } from "@niwa-labs/sandbox";

/** The environment variable that points at the `opencode` executable. */
export const OPENCODE_BIN_ENV = "OPENCODE_BIN";

/** The environment variables OpenCode uses to select its SQLite database. */
export const STORAGE_ENV_NAMES = ["OPENCODE_DB", "OPENCODE_DISABLE_CHANNEL_DB"] as const;

/** Validate and resolve an explicit installation home, which must end in `/opencode`. */
export function installationHome(home: string): string {
  const resolved = resolve(home.startsWith("~/") ? join(homedir(), home.slice(2)) : home);
  if (home === "" || basename(resolved) !== "opencode") {
    throw new Error(`opencode: installation home "${home}" must end in /opencode`);
  }
  return resolved;
}

/** Resolve the default OpenCode data home (`$XDG_DATA_HOME/opencode` or `~/.local/share/opencode`). */
export function defaultOpenCodeHome(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const data = env["XDG_DATA_HOME"] ?? process.env["XDG_DATA_HOME"];
  const userHome = env[process.platform === "win32" ? "USERPROFILE" : "HOME"] || homedir();
  return resolve(data || join(userHome, ".local", "share"), "opencode");
}

/**
 * OpenCode roots its data directory at `$XDG_DATA_HOME/opencode`: an installation home of
 * `<dir>/opencode` sets `XDG_DATA_HOME` to `<dir>`.
 */
export function installationEnvOf(home: string | undefined): Readonly<Record<string, string>> {
  if (home === undefined) return {};
  return { XDG_DATA_HOME: dirname(installationHome(home)) };
}

/** Capture the database selection variables from `env` (falling back to `process.env`). */
export function storageEnvOf(env?: Readonly<Record<string, string>>): Record<string, string> {
  const storage: Record<string, string> = {};
  for (const name of STORAGE_ENV_NAMES) {
    const value = env?.[name] ?? process.env[name];
    if (value !== undefined) storage[name] = value;
  }
  return storage;
}

/** Validate that a session's database configuration matches the installation and stays inside `home`. */
export function sessionStorageIssueOf(
  bound: Readonly<Record<string, string>>,
  requested?: Readonly<Record<string, string>>,
  home?: string,
): string | undefined {
  const db = bound["OPENCODE_DB"];
  const requestedDb = requested?.["OPENCODE_DB"];
  if (db === ":memory:" || requestedDb === ":memory:") {
    return "OPENCODE_DB=:memory: cannot persist sessions across OpenCode processes. Use a file-backed database";
  }
  if (requestedDb !== undefined && requestedDb !== db) {
    return "OPENCODE_DB selects the installation's database. Set it in the OpenCode installation's control.env";
  }
  const channelDb = bound["OPENCODE_DISABLE_CHANNEL_DB"];
  const requestedChannelDb = requested?.["OPENCODE_DISABLE_CHANNEL_DB"];
  if (requestedChannelDb !== undefined && disablesChannelDb(requestedChannelDb) !== disablesChannelDb(channelDb)) {
    return "OPENCODE_DISABLE_CHANNEL_DB selects the installation's database. Set it in the OpenCode installation's control.env";
  }
  if (home !== undefined && db !== undefined && !storageInside(home, db)) {
    return "OPENCODE_DB and its SQLite sidecar files must resolve inside the OpenCode installation home";
  }
  return undefined;
}

function disablesChannelDb(value: string | undefined): boolean {
  return value === "1" || value === "true";
}

/** Resolve existing ancestors as the sandbox does, refusing dangling symlinks that hide their target. */
function storageLocation(path: string): string | undefined {
  let existing = path;
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing || lstatSync(existing, { throwIfNoEntry: false })?.isSymbolicLink()) return undefined;
    existing = parent;
  }
  return resolve(realPlace(existing), relative(existing, path));
}

/** Both the configured path and SQLite's resolved name can have adjacent sidecar files. */
function storageInside(home: string, db: string): boolean {
  try {
    const root = installationHome(home);
    const homePath = storageLocation(root);
    const configured = resolve(root, db);
    const database = storageLocation(configured);
    if (homePath === undefined || database === undefined) return false;
    const staysWithinHome = (path: string): boolean => {
      const resolved = storageLocation(path);
      if (resolved === undefined) return false;
      const inner = relative(homePath, resolved);
      return inner !== "" && !isAbsolute(inner) && inner !== ".." && !inner.startsWith(`..${sep}`);
    };
    if (!staysWithinHome(database)) return false;
    for (const name of new Set([configured, database])) {
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        if (!staysWithinHome(`${name}${suffix}`)) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
