/**
 * New-format Ncode storage paths.
 *
 * Root: `NCODE_HOME` (default `~/.ncode`).
 * Profiles: every profile lives on the same sibling level at `<NCODE_HOME>/profiles/<name>`,
 * with the default profile at `<NCODE_HOME>/profiles/default`.
 */

import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/** Environment variable selecting the Ncode root directory (default: `~/.ncode`). */
export const NCODE_HOME_ENV = "NCODE_HOME";
/** Default Ncode root directory name under the user's home directory. */
export const NCODE_DIR_NAME = ".ncode";
/** Subdirectory under `<NCODE_HOME>` holding sibling profile directories. */
export const NCODE_PROFILES_DIR = "profiles";
/** The default Ncode profile name (`<NCODE_HOME>/profiles/default`). */
export const DEFAULT_PROFILE = "default";

type Env = Readonly<Record<string, string | undefined>>;

function expandHome(path: string, base: string): string {
  if (path === "~") return base;
  if (path.startsWith("~/")) return join(base, path.slice(2));
  return path;
}

/** Normalize an Ncode profile name: empty or `default` selects `"default"`; rejects path separators. */
export function profileNameOf(profile: string | undefined): string {
  const trimmed = profile?.trim();
  if (!trimmed || trimmed.toLowerCase() === DEFAULT_PROFILE) return DEFAULT_PROFILE;
  if (trimmed === "." || trimmed === ".." || /[/\\\0]/.test(trimmed)) {
    throw new RangeError(`ncode: invalid profile name ${JSON.stringify(profile)}`);
  }
  return trimmed;
}

/**
 * Resolve the Ncode root directory (`<NCODE_HOME>` or `<base>/.ncode`).
 *
 * Precedence:
 * 1. Explicit `options.ncodeHome` when non-empty.
 * 2. Explicit `options.env.NCODE_HOME` when `options.env` is supplied and non-empty.
 * 3. Explicit `options.base` -> `<base>/.ncode` (shields callers passing a custom `base` from ambient `process.env.NCODE_HOME`).
 * 4. Ambient `process.env.NCODE_HOME` when neither `options.env` nor `options.base` was supplied.
 * 5. `<os.homedir()>/.ncode`.
 */
export function ncodeHomeOf(options?: {
  readonly ncodeHome?: string;
  readonly base?: string;
  readonly env?: Env;
}): string {
  const userHome = options?.base === undefined ? homedir() : resolve(options.base);
  const explicit = options?.ncodeHome?.trim();
  if (explicit) return resolve(expandHome(explicit, userHome));
  const fromEnv = options?.env?.[NCODE_HOME_ENV]?.trim();
  if (fromEnv) return resolve(expandHome(fromEnv, userHome));
  if (options?.base !== undefined) return join(userHome, NCODE_DIR_NAME);
  if (options?.env === undefined) {
    const ambient = process.env[NCODE_HOME_ENV]?.trim();
    if (ambient) return resolve(expandHome(ambient, userHome));
  }
  return join(userHome, NCODE_DIR_NAME);
}

/** Relative path under the user's home directory for a profile: `.ncode/profiles/<profile|default>`. */
export function homeNameOfProfile(profile: string | undefined): string {
  return join(NCODE_DIR_NAME, NCODE_PROFILES_DIR, profileNameOf(profile));
}

/** Resolve a profile's directory under an explicit or default Ncode root: `<NCODE_HOME || ~/.ncode>/profiles/<profile|default>`. */
export function profileDirOf(profile: string | undefined, ncodeHome?: string): string {
  const root = ncodeHomeOf(ncodeHome === undefined ? undefined : { ncodeHome });
  return join(root, NCODE_PROFILES_DIR, profileNameOf(profile));
}

/**
 * The profile directory of an Ncode profile.
 * When `base` is provided, resolves `<base>/.ncode/profiles/<profile|default>` (unless `env.NCODE_HOME` is set).
 * When `base` is omitted, resolves `<NCODE_HOME || ~/.ncode>/profiles/<profile|default>`.
 */
export function homeOfProfile(profile: string | undefined, base?: string, env?: Env): string {
  const root = ncodeHomeOf({
    ...(base === undefined ? {} : { base }),
    ...(env === undefined ? {} : { env }),
  });
  return join(root, NCODE_PROFILES_DIR, profileNameOf(profile));
}

/** If `home` has the standard `<ncodeHome>/profiles/<profile>` shape, extract `{ ncodeHome, profile }`. */
export function parseProfileDir(home: string, base: string = homedir()): { readonly ncodeHome: string; readonly profile: string } | undefined {
  const resolved = resolve(expandHome(home, resolve(base)));
  const profilesDir = dirname(resolved);
  if (basename(profilesDir) !== NCODE_PROFILES_DIR) return undefined;
  const ncodeHome = dirname(profilesDir);
  if (ncodeHome === profilesDir) return undefined;
  const segment = basename(resolved);
  if (!segment || segment === "." || segment === "..") return undefined;
  try {
    return { ncodeHome, profile: profileNameOf(segment) };
  } catch {
    return undefined;
  }
}

/** Resolved Ncode location shared identically across launch, resume, reading, and sandbox confinement. */
export interface NcodeLocation {
  /** Active profile directory (`<NCODE_HOME || ~/.ncode>/profiles/<profile || default>` or explicit `home`). */
  readonly home: string;
  /** Explicit profile name passed via `--profile <name|default>`. */
  readonly profile: string;
  /** Explicit `NCODE_HOME` to pass in the child environment when configured or overriding ambient env. */
  readonly ncodeHome: string | undefined;
}

/** Resolve `(home, profile, ncodeHome)` consistently for an Ncode installation or control side. */
export function resolveNcodeLocation(options: {
  readonly home?: string;
  readonly ncodeHome?: string;
  readonly profile?: string;
  readonly base?: string;
  readonly env?: Env;
}): NcodeLocation {
  const userHome = options.base === undefined ? homedir() : resolve(options.base);
  const defaultRoot = join(userHome, NCODE_DIR_NAME);
  const explicitRaw = options.ncodeHome?.trim();
  const explicitRoot = explicitRaw ? resolve(expandHome(explicitRaw, userHome)) : undefined;
  const envSource = options.env ?? (options.base === undefined ? process.env : undefined);
  const envRaw = envSource?.[NCODE_HOME_ENV]?.trim();
  const envRoot = envRaw ? resolve(expandHome(envRaw, userHome)) : undefined;

  if (options.home !== undefined) {
    const resolvedHome = resolve(expandHome(options.home, userHome));
    const parsed = parseProfileDir(resolvedHome, userHome);
    const profile = options.profile !== undefined ? profileNameOf(options.profile) : (parsed?.profile ?? DEFAULT_PROFILE);
    const ncodeHome =
      explicitRoot ??
      (parsed !== undefined && parsed.profile === profile && (parsed.ncodeHome !== defaultRoot || envRoot !== undefined)
        ? parsed.ncodeHome
        : undefined);
    return { home: resolvedHome, profile, ncodeHome };
  }

  const profile = profileNameOf(options.profile);
  const root = explicitRoot ?? envRoot ?? defaultRoot;
  return {
    home: join(root, NCODE_PROFILES_DIR, profile),
    profile,
    ncodeHome: explicitRoot ?? envRoot,
  };
}
