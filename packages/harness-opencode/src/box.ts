/**
 * Box confinement and XDG path validation for OpenCode ACP sessions.
 *
 * OpenCode CLI does not ship an OS command sandbox of its own (`inner: "none"`), so niwa's outer
 * box is the sole confinement layer when boxed. Inside a box, OpenCode needs read/execute access
 * to its `opencode` executable and writable XDG directories (`data`, `config`, `state`, `cache`)
 * plus its temp directory.
 */

import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { approvalOf } from "@niwa-labs/harness";
import type { HarnessConfinement, Posture, SessionMode } from "@niwa-labs/harness";
import { realPlace } from "@niwa-labs/sandbox";
import type { BoxRequest } from "@niwa-labs/sandbox";

export function xdgRootsOf(env: Readonly<Record<string, string | undefined>>, home: string, cwd: string) {
  const user = env[process.platform === "win32" ? "USERPROFILE" : "HOME"] || home;
  return {
    XDG_DATA_HOME: resolve(cwd, env["XDG_DATA_HOME"] || join(user, ".local", "share")),
    XDG_CONFIG_HOME: resolve(cwd, env["XDG_CONFIG_HOME"] || join(user, ".config")),
    XDG_STATE_HOME: resolve(cwd, env["XDG_STATE_HOME"] || join(user, ".local", "state")),
    XDG_CACHE_HOME: resolve(cwd, env["XDG_CACHE_HOME"] || join(user, ".cache")),
  };
}

/** Pin OpenCode's XDG and temp paths in a boxed environment and verify every one is writable. */
export function boxedEnvironment(box: BoxRequest, launchEnv: Readonly<Record<string, string>>, cwd: string) {
  const requested = { ...box.spec.env, ...launchEnv };
  const roots = xdgRootsOf({ ...process.env, ...requested }, homedir(), cwd);
  const temp = resolve(cwd, requested["TMPDIR"] || requested["TMP"] || requested["TEMP"] || tmpdir());
  const config = requested["OPENCODE_CONFIG_DIR"];
  const directories = Object.values(roots).map((root) => join(root, "opencode"));
  const dirs = [...directories, join(temp, "opencode"), ...(config ? [resolve(cwd, config)] : [])];
  const writes = (box.spec.write ?? []).map((path) => realPlace(path.startsWith("~/") ? path : resolve(cwd, path)));
  const missing = [...new Set(dirs)].filter((dir) => {
    const place = realPlace(dir);
    return !writes.some((path) => covers(path, place));
  });
  return {
    env: { ...roots, TMPDIR: temp },
    home: join(roots.XDG_DATA_HOME, "opencode"),
    directories,
    missing,
  };
}

function covers(root: string, path: string): boolean {
  const rest = relative(root, path);
  return !isAbsolute(rest) && rest !== ".." && !rest.startsWith(`..${sep}`);
}

/** The posture of an OpenCode session running inside niwa's outer box. */
export function boxedPosture(mode: SessionMode = "auto"): Posture {
  return {
    inner: "off",
    approval: approvalOf(mode),
    launch: {},
    enforcedBy: { reach: "box", approval: "harness" },
  };
}

/** OpenCode has no OS sandbox of its own; niwa's outer box confines it when boxed. */
export const opencodeConfinement: HarnessConfinement = {
  inner: "none",
  note: "OpenCode has no built-in OS sandbox; use niwa's outer box for filesystem and network isolation.",
  resolve: ({ mode, confinement }) => ({
    inner: "none",
    approval: approvalOf(mode),
    launch: {},
    enforcedBy: { reach: confinement.boxed ? "box" : "nobody", approval: "harness" },
  }),
};
