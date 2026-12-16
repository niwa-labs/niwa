/** What Claude Code needs inside a box and of its environment. */

import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import type { Dirent } from "node:fs";
import { dirname, join, sep } from "node:path";

import { SecretRef } from "@niwa-labs/core";
import type { SecretStore } from "@niwa-labs/core";
import { homePath, realPlace } from "@niwa-labs/sandbox";
import type { BoxProfile } from "@niwa-labs/sandbox";

function covers(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Resolve top-level symlinks inside Claude Code's config directory (such as `~/.claude/projects`
 * pointing to `~/.claude-my/projects`) whose targets lie outside `home`, so capability sandboxes
 * like nono allow writes through them. Never throws if `home` is absent or unreadable, and never
 * grants `/` or an ancestor enclosing `home` or the user's home directory.
 */
function symlinkWriteTargets(home: string, userHome: string): string[] {
  const resolvedHome = realPlace(home, userHome);
  let entries: Dirent[];
  try {
    entries = readdirSync(resolvedHome, { withFileTypes: true });
  } catch {
    return [];
  }
  const realUserHome = realPlace(userHome, userHome);
  const targets: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const child = join(resolvedHome, entry.name);
    let isLink = entry.isSymbolicLink();
    if (!isLink) {
      try {
        isLink = lstatSync(child).isSymbolicLink();
      } catch {
        continue;
      }
    }
    if (!isLink) continue;
    let target: string;
    try {
      target = realpathSync(child);
    } catch {
      continue;
    }
    if (target === "/" || covers(resolvedHome, target) || covers(target, resolvedHome) || covers(target, realUserHome)) {
      continue;
    }
    if (seen.has(target)) continue;
    seen.add(target);
    targets.push(target);
  }
  return targets;
}

/** The directory Claude Code keeps its files in when nothing says otherwise. */
const DEFAULT_HOME = homePath(".claude");

/** The variable that tells Claude Code where its directory is. */
const CONFIG_DIR_ENV = "CLAUDE_CONFIG_DIR";

/** Default Anthropic API and Claude subscription / OAuth endpoints. */
export const CLAUDE_API_HOSTS = [
  "api.anthropic.com",
  "platform.claude.com",
] as const;

/**
 * What a Claude Code installation needs inside a box: the `claude` binary it runs, its directory
 * (sessions, settings, plugins) and, for the default directory, the configuration file beside it,
 * and the endpoints of its model and subscription auth.
 *
 * On macOS the local login also reads the installation's Keychain OAuth entry.
 */
export function claudeProfile(home: string, executable: string | undefined): BoxProfile {
  const localLogin = process.platform === "darwin";
  const suffix = home === DEFAULT_HOME ? "" : `-${createHash("sha256").update(home.normalize("NFC")).digest("hex").slice(0, 8)}`;
  return ({ home: userHome, bin }) => ({
    ...(localLogin ? { keychainRead: [`Claude Code-credentials${suffix}`] } : {}),
    read: [...bin(executable ?? "claude")],
    write: [
      ...new Set([
        home,
        ...(home === DEFAULT_HOME ? [join(dirname(home), ".claude.json")] : []),
        ...symlinkWriteTargets(home, userHome),
      ]),
    ],
    net: [...CLAUDE_API_HOSTS],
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
