/**
 * What a Grok Build installation needs inside a box, and the places it keeps its own state.
 *
 * Grok Build (`grok`) is a native Rust binary that stores its configuration, credentials
 * (`auth.json`), sessions (`sessions/`), plugins, and caches under `$GROK_HOME` (default
 * `~/.grok`). Inside a box, it needs read/execute access to its binary, read/write access to its
 * own home directory (never the user's whole home), and network access to xAI/Grok endpoints.
 */

import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

import { realPlace } from "@niwa-labs/sandbox";
import type { BoxProfile } from "@niwa-labs/sandbox";

/** The directory Grok Build keeps its state in when nothing says otherwise: `~/.grok`. */
export const DEFAULT_GROK_HOME = join(homedir(), ".grok");

/** The variable that points at the Grok home. An empty value is none. */
export const GROK_HOME_ENV = "GROK_HOME";

/** The variable that points at the `grok` binary. */
export const GROK_BIN_ENV = "GROK_BIN";

/** The default network hosts Grok Build reaches for OAuth, model catalog, and sampling. */
export const GROK_API_HOSTS = [
  "cli-chat-proxy.grok.com",
  "api.x.ai",
  "auth.x.ai",
  "accounts.x.ai",
  "grok.com",
] as const;

/**
 * The home of an installation: the one it names, else `$GROK_HOME`, else `~/.grok` — matching
 * `xai-grok-shell`'s `grok_home::grok_home()` resolution order.
 */
export function grokHome(
  named?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const home = realPlace(named?.trim() || env[GROK_HOME_ENV]?.trim() || DEFAULT_GROK_HOME);
  const userHomeFromGrok = relative(home, realPlace(homedir()));
  if (
    !isAbsolute(userHomeFromGrok) &&
    userHomeFromGrok !== ".." &&
    !userHomeFromGrok.startsWith(`..${sep}`)
  ) {
    throw new TypeError("GROK_HOME must be a separate directory and cannot contain the user home");
  }
  return home;
}

/**
 * What a Grok Build installation needs inside a box: its binary, its state home, and the xAI
 * model and authentication endpoints.
 */
export function grokProfile(home: string, program: string): BoxProfile {
  return ({ bin }) => ({
    read: [...bin(program)],
    write: [home],
    net: [...GROK_API_HOSTS],
  });
}
