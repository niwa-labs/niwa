/** What Claude Code needs inside a box and of its environment. */

import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

import { SecretRef } from "@niwa-labs/core";
import type { SecretStore } from "@niwa-labs/core";
import { homePath } from "@niwa-labs/sandbox";
import type { BoxProfile } from "@niwa-labs/sandbox";

/** The directory Claude Code keeps its files in when nothing says otherwise. */
const DEFAULT_HOME = homePath(".claude");

/** The variable that tells Claude Code where its directory is. */
const CONFIG_DIR_ENV = "CLAUDE_CONFIG_DIR";

/**
 * What a Claude Code installation needs inside a box: the `claude` binary it runs, its directory
 * (sessions, settings, plugins) and, for the default directory, the configuration file beside it,
 * and the endpoint of its model.
 *
 * On macOS the local login uses the installation's OAuth credentials.
 */
export function claudeProfile(home: string, executable: string | undefined): BoxProfile {
  const localLogin = process.platform === "darwin";
  const suffix = home === DEFAULT_HOME ? "" : `-${createHash("sha256").update(home.normalize("NFC")).digest("hex").slice(0, 8)}`;
  return ({ bin }) => ({
    ...(localLogin ? { keychainRead: [`Claude Code-credentials${suffix}`] } : {}),
    read: [...bin(executable ?? "claude")],
    write: [home, ...(home === DEFAULT_HOME ? [join(dirname(home), ".claude.json")] : [])],
    net: localLogin ? ["api.anthropic.com", "platform.claude.com"] : ["api.anthropic.com"],
  });
}

/**
 * The environment that binds a Claude Code process to the installation the instance reads: the
 * process writes its sessions where the reading side looks for them. The default directory is the
 * one the program uses when nothing is said, so nothing is said for it, and the owner's own
 * environment stands.
 */
export function claudeHomeEnv(home: string | undefined): Record<string, string> {
  return home === undefined || home === DEFAULT_HOME ? {} : { [CONFIG_DIR_ENV]: home };
}

/** Claude Code chooses its own temp root unless it is explicitly bound to the box's TMPDIR. */
export function claudeTempEnv(boxed: boolean, env?: Readonly<Record<string, string>>): Record<string, string> {
  return boxed && env?.TMPDIR ? { CLAUDE_CODE_TMPDIR: env.TMPDIR } : {};
}

/** Owner configuration for one boxed Claude installation. */
export interface ClaudeBoxedApiKey {
  readonly ref: SecretRef;
  readonly store: Pick<SecretStore, "resolve">;
}

export function claudePrivateEnv(auth: ClaudeBoxedApiKey | undefined): (() => Record<string, string>) | undefined {
  if (auth === undefined) return undefined;
  const { secret } = SecretRef.parse(auth.ref);
  return () => {
    let key: string;
    try {
      key = auth.store.resolve(secret);
    } catch {
      throw new Error("Claude host API key unavailable");
    }
    if (key.length === 0 || /[\r\n\0]/.test(key)) throw new Error("Claude host API key unavailable");
    return { ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: "https://api.anthropic.com" };
  };
}
