/**
 * version.ts — strict SemVer parsing, comparison, dist-tag checks, and dependency range preservation.
 */

const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/u;
const DIST_TAG_PATTERN = /^[a-z0-9][a-z0-9._-]*$/iu;

export type RegistryRangePrefix = "^" | "~" | ">=" | "";

export type DependencySpecClassification =
  | {
      readonly kind: "registry";
      readonly prefix: RegistryRangePrefix;
      readonly version?: string;
    }
  | {
      readonly kind: "local";
      readonly reason: "workspace" | "link" | "file" | "git" | "url" | "unsupported";
    };

interface ParsedSemver {
  readonly core: readonly [number, number, number];
  readonly prerelease: readonly (number | string)[];
}

/** Validate and return a strict SemVer string (`X.Y.Z` or `X.Y.Z-prerelease`). */
export function parseVersion(raw: string): string {
  const trimmed = raw.trim();
  if (!SEMVER_PATTERN.test(trimmed)) {
    throw new Error(`Invalid semantic version: ${JSON.stringify(raw)}`);
  }
  return trimmed;
}

/** True when `raw` is a strict SemVer string (`X.Y.Z` with optional `-prerelease`). */
export function isSemverVersion(raw: string): boolean {
  return SEMVER_PATTERN.test(raw.trim());
}

/** True when `raw` is a valid npm dist-tag name (and not a raw SemVer string). */
export function isDistTag(raw: string): boolean {
  const trimmed = raw.trim();
  return DIST_TAG_PATTERN.test(trimmed) && !SEMVER_PATTERN.test(trimmed);
}

function parseParts(raw: string): ParsedSemver {
  const valid = parseVersion(raw);
  const dash = valid.indexOf("-");
  const coreText = dash === -1 ? valid : valid.slice(0, dash);
  const preText = dash === -1 ? "" : valid.slice(dash + 1);
  const [major = 0, minor = 0, patch = 0] = coreText.split(".").map((n) => Number.parseInt(n, 10));
  const prerelease =
    preText.length === 0
      ? []
      : preText.split(".").map((part) => (/^\d+$/u.test(part) ? Number.parseInt(part, 10) : part));
  return { core: [major, minor, patch], prerelease };
}

/** Compare two SemVer strings: `< 0` if left < right, `0` if equal, `> 0` if left > right. */
export function compareVersions(left: string, right: string): number {
  const a = parseParts(left);
  const b = parseParts(right);
  for (let i = 0; i < 3; i += 1) {
    const diff = a.core[i]! - b.core[i]!;
    if (diff !== 0) return diff;
  }
  if (a.prerelease.length === 0 && b.prerelease.length > 0) return 1;
  if (a.prerelease.length > 0 && b.prerelease.length === 0) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ap = a.prerelease[i];
    const bp = b.prerelease[i];
    if (ap === undefined) return -1;
    if (bp === undefined) return 1;
    if (ap === bp) continue;
    if (typeof ap === "number" && typeof bp === "number") return ap - bp;
    if (typeof ap === "number") return -1;
    if (typeof bp === "number") return 1;
    return ap < bp ? -1 : 1;
  }
  return 0;
}

/**
 * Classify a package.json dependency specifier as a registry version/range or a local/non-registry
 * override that `niwa update` must leave untouched.
 */
export function classifyDependencySpec(rawSpec: string): DependencySpecClassification {
  const spec = rawSpec.trim();
  if (spec.startsWith("workspace:")) return { kind: "local", reason: "workspace" };
  if (spec.startsWith("link:")) return { kind: "local", reason: "link" };
  if (spec.startsWith("file:") || spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/")) {
    return { kind: "local", reason: "file" };
  }
  if (
    spec.startsWith("git+") ||
    spec.startsWith("git:") ||
    spec.startsWith("github:") ||
    spec.startsWith("gitlab:") ||
    spec.startsWith("bitbucket:")
  ) {
    return { kind: "local", reason: "git" };
  }
  if (spec.startsWith("http://") || spec.startsWith("https://") || spec.startsWith("npm:")) {
    return { kind: "local", reason: "url" };
  }
  if (spec === "*" || spec === "latest" || isDistTag(spec)) {
    return { kind: "registry", prefix: "^" };
  }
  const rangeMatch = /^(\^|~|>=)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?)$/u.exec(spec);
  if (rangeMatch !== null) {
    const prefix = (rangeMatch[1] ?? "") as RegistryRangePrefix;
    const version = rangeMatch[2]!;
    return { kind: "registry", prefix, version };
  }
  return { kind: "local", reason: "unsupported" };
}

/** Produce the updated package.json specifier preserving the user's range style (`^`, `~`, `>=`, exact). */
export function formatUpdatedSpec(originalSpec: string, nextVersion: string): string {
  const validVersion = parseVersion(nextVersion);
  const classified = classifyDependencySpec(originalSpec);
  if (classified.kind !== "registry") {
    throw new Error(`Cannot rewrite non-registry dependency spec: ${JSON.stringify(originalSpec)}`);
  }
  return `${classified.prefix}${validVersion}`;
}
