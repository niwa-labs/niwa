import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

import { realPlace } from "@niwa-labs/sandbox";
import type { BoxProfile } from "@niwa-labs/sandbox";

export const DEFAULT_AGY_HOME = join(homedir(), ".gemini", "antigravity-cli");
export const AGY_HOME_ENV = "AGY_HOME";
export const AGY_BIN_ENV = "AGY_BIN";
export const AGY_KEYCHAIN_SERVICE = "gemini";
export const AGY_API_HOSTS = [
  "daily-cloudcode-pa.googleapis.com",
  "cloudcode-pa.googleapis.com",
  "aicode.googleapis.com",
  "oauth2.googleapis.com",
  "www.googleapis.com",
  "generativelanguage.googleapis.com",
  "accounts.google.com",
] as const;

function isolatedDirectory(path: string, label: string): string {
  if (!isAbsolute(path)) throw new TypeError(`${label} must be absolute`);
  const home = realPlace(path);
  const userHome = relative(home, realPlace(homedir()));
  if (!basename(home) || (!isAbsolute(userHome) && userHome !== ".." && !userHome.startsWith(`..${sep}`))) {
    throw new TypeError(`${label} must be a separate directory and cannot contain the user home`);
  }
  return home;
}

export function agyHome(
  named?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const home = isolatedDirectory(named?.trim() || env[AGY_HOME_ENV]?.trim() || DEFAULT_AGY_HOME, "AGY_HOME");
  isolatedDirectory(dirname(home), "Antigravity Gemini directory");
  return home;
}

export function agyHomeFlags(path: string): string[] {
  const home = agyHome(path);
  return home === realPlace(DEFAULT_AGY_HOME)
    ? []
    : ["--gemini-dir", dirname(home), "--app-data-dir", basename(home)];
}

export function agyProfile(home: string, program: string): BoxProfile {
  const state = agyHome(home);
  const gemini = dirname(state === realPlace(DEFAULT_AGY_HOME) ? DEFAULT_AGY_HOME : state);
  const config = isolatedDirectory(join(gemini, "config"), "Antigravity config");
  return ({ bin }) => ({
    ...(process.platform === "darwin" ? { keychainRead: [AGY_KEYCHAIN_SERVICE] } : {}),
    read: [...bin(program)],
    write: [...new Set([state, config])],
    net: [...AGY_API_HOSTS],
    listen: { host: "127.0.0.1", port: 0 },
  });
}
