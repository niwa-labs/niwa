/**
 * registry.ts — fast, concurrent npm registry dist-tag resolution over HTTP.
 *
 * Queries `/-/package/<pkg>/dist-tags` first (~40 bytes per package), falling back to abbreviated
 * packument metadata (`Accept: application/vnd.npm.install-v1+json`) for registries that omit the
 * dist-tags shortcut endpoint.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { isDistTag, parseVersion } from "./version.ts";

export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org/";
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_CONCURRENCY = 6;

export interface ResolveRegistryOptions {
  readonly registry?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly home?: string;
  readonly userHome?: string;
}

export interface FetchVersionOptions {
  readonly registry?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export type PackageVersionResolution =
  | { readonly ok: true; readonly version: string }
  | { readonly ok: false; readonly error: string };

/** Normalize and validate an HTTP/HTTPS npm registry URL with trailing slash. */
export function normalizeRegistryUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid npm registry URL: ${JSON.stringify(raw)}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Unsupported npm registry protocol: ${url.protocol}`);
  }
  if (!url.pathname.endsWith("/")) {
    url.pathname = `${url.pathname}/`;
  }
  return url.href;
}

/** Read a registry override for `@niwa-labs` (or default `registry`) from an `.npmrc` file, if present. */
function readNpmrcRegistry(filePath: string): string | undefined {
  if (!existsSync(filePath)) return undefined;
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
  let scoped: string | undefined;
  let fallback: string | undefined;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim().replace(/^["']|["']$/gu, "");
    if (value.length === 0) continue;
    if (key === "@niwa-labs:registry") scoped = value;
    else if (key === "registry") fallback = value;
  }
  return scoped ?? fallback;
}

/**
 * Determine which npm registry URL `niwa update` should use:
 * explicit `--registry` -> `NIWA_NPM_REGISTRY` -> `NPM_CONFIG_REGISTRY` -> `BUN_CONFIG_REGISTRY`
 * -> `<home>/.npmrc` -> `~/.npmrc` -> `https://registry.npmjs.org/`.
 */
export function resolveRegistryUrl(options: ResolveRegistryOptions = {}): string {
  const env = options.env ?? process.env;
  const userHome = options.userHome ?? homedir();
  const candidates = [
    options.registry,
    env["NIWA_NPM_REGISTRY"],
    env["NPM_CONFIG_REGISTRY"],
    env["npm_config_registry"],
    env["BUN_CONFIG_REGISTRY"],
    options.home ? readNpmrcRegistry(join(options.home, ".npmrc")) : undefined,
    readNpmrcRegistry(join(userHome, ".npmrc")),
    DEFAULT_NPM_REGISTRY,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return normalizeRegistryUrl(candidate);
    }
  }
  return DEFAULT_NPM_REGISTRY;
}

async function fetchJsonWithTimeout(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<{ readonly ok: boolean; readonly status: number; readonly body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ok: false, status: res.status, body: undefined };
    }
    const body = await res.json();
    return { ok: true, status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

function extractDistTagVersion(payload: unknown, tag: string, packageName: string): string {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error(`Registry returned invalid metadata for ${packageName}`);
  }
  const obj = payload as Record<string, unknown>;
  const tags =
    obj["dist-tags"] !== null && typeof obj["dist-tags"] === "object" && !Array.isArray(obj["dist-tags"])
      ? (obj["dist-tags"] as Record<string, unknown>)
      : obj;
  const raw = tags[tag];
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error(`Package ${packageName} has no version published under dist-tag "@${tag}"`);
  }
  const parsed = parseVersion(raw);
  if (tag === "latest" && parsed.includes("-")) {
    throw new Error(`Package ${packageName}@latest resolved to prerelease ${parsed}`);
  }
  return parsed;
}

/** Resolve the latest published version of `packageName` under npm dist-tag `tag`. */
export async function resolveLatestRegistryVersion(
  packageName: string,
  tag: string,
  options: FetchVersionOptions = {},
): Promise<string> {
  if (!isDistTag(tag)) {
    throw new Error(`Invalid npm dist-tag: ${JSON.stringify(tag)}`);
  }
  const registry = normalizeRegistryUrl(options.registry ?? DEFAULT_NPM_REGISTRY);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const encoded = encodeURIComponent(packageName);

  // Fast path: npm dist-tags shortcut (~40 bytes).
  const distTagsUrl = `${registry}-/package/${encoded}/dist-tags`;
  try {
    const fast = await fetchJsonWithTimeout(
      distTagsUrl,
      { accept: "application/json", "user-agent": "niwa-update" },
      timeoutMs,
      fetchImpl,
    );
    if (fast.ok) {
      return extractDistTagVersion(fast.body, tag, packageName);
    }
    if (fast.status !== 404 && fast.status !== 405 && fast.status !== 501) {
      throw new Error(`Registry responded HTTP ${String(fast.status)} for ${packageName}`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Package ")) throw error;
    if (error instanceof Error && error.message.startsWith("Registry responded HTTP")) throw error;
    // Fall through to standard packument endpoint when dist-tags shortcut fails on custom registries.
  }

  // Fallback: abbreviated packument metadata.
  const packumentUrl = `${registry}${encoded}`;
  const full = await fetchJsonWithTimeout(
    packumentUrl,
    { accept: "application/vnd.npm.install-v1+json, application/json", "user-agent": "niwa-update" },
    timeoutMs,
    fetchImpl,
  );
  if (!full.ok) {
    if (full.status === 404) {
      throw new Error(`Package ${packageName} was not found in ${registry}`);
    }
    throw new Error(`Registry responded HTTP ${String(full.status)} for ${packageName}`);
  }
  return extractDistTagVersion(full.body, tag, packageName);
}

/** Resolve latest versions for a list of packages concurrently with bounded parallelism. */
export async function resolveRegistryVersions(
  packageNames: readonly string[],
  tag: string,
  options: FetchVersionOptions & { readonly concurrency?: number } = {},
): Promise<Map<string, PackageVersionResolution>> {
  const unique = [...new Set(packageNames)];
  const results = new Map<string, PackageVersionResolution>();
  if (unique.length === 0) return results;

  const concurrency = Math.max(1, Math.min(options.concurrency ?? DEFAULT_CONCURRENCY, unique.length));
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (cursor < unique.length) {
      const idx = cursor;
      cursor += 1;
      const pkg = unique[idx]!;
      try {
        const version = await resolveLatestRegistryVersion(pkg, tag, options);
        results.set(pkg, { ok: true, version });
      } catch (error) {
        results.set(pkg, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}
