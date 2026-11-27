/**
 * Profiles: the paths a tool or a harness needs, and nothing about why.
 *
 * A profile is the places a program reads, writes and reaches. It is a plain object, or a
 * function of the machine it is resolved on (`home`, the environment, and `bin` to find a
 * program). It says nothing of what its paths hold: a profile is taken whole or not at all.
 *
 * Profiles compose: `use` names other profiles (and the built-in `"project"` and `"toolchains"`),
 * and taking a profile takes everything it uses. A role is a profile that only uses others.
 */

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

import { z } from "zod";

import type { AncestorProbe } from "./confinement.ts";
import { EnvNameSchema, KeychainReadSchema, LoopbackListenSchema, UnixSocketBindSchema } from "./spec.ts";
import type { LoopbackListen, UnixSocketBind } from "./spec.ts";

const EnvRecordSchema = z.record(EnvNameSchema, z.string());

/** What a profile names: the places read and written and the network access needed. */
export interface ProfilePaths {
  /**
   * Profiles this one takes along, by name: the catalog's, the host's, `"project"` and
   * `"toolchains"`. The planner expands them recursively; a cycle or an unknown name is refused.
   */
  readonly use?: readonly string[];
  readonly read?: readonly string[];
  /**
   * Configuration the profile reads that may hold a token (a package manager's rc, `config.toml`,
   * `pip.conf`): read by the boxes that take the profile, and not opened by the toolchains.
   */
  readonly config?: readonly string[];
  readonly write?: readonly string[];
  /** Outbound hosts. */
  readonly net?: readonly string[];
  /** The inbound TCP loopback listener this program needs. */
  readonly listen?: LoopbackListen;
  /** Generic-password services readable by this installation's sessions on macOS. */
  readonly keychainRead?: readonly string[];
  /** Directories for Unix socket bind. The session temp directory is resolved at launch planning. */
  readonly unixSocketBind?: readonly UnixSocketBind[];
  /** Files looked for up the tree, granted when they exist (`nodeResolution(home)`). */
  readonly probes?: readonly AncestorProbe[];
  /**
   * Holds secrets or reaches out of the box (credentials, a container socket). A sensitive profile
   * is never taken through another's `use`, no harness or MCP profile may use it, a grant of its
   * name must be exact (no wildcard covers it), and a host's override cannot clear the flag.
   */
  readonly sensitive?: boolean;
  /**
   * Environment set in the boxes that do NOT take this profile, to steer the tool off the paths
   * the profile keeps closed (a closed file fails with EPERM, which many tools take as fatal).
   * A name the launch already sets is left as it is.
   */
  readonly closedEnv?: Readonly<Record<string, string>>;
}

/** The keys a profile may carry. */
export const PROFILE_KEYS: ReadonlySet<string> = new Set([
  "use", "read", "config", "write", "net", "listen", "keychainRead", "unixSocketBind", "probes", "sensitive", "closedEnv",
]);

/** What a profile is resolved against: the machine it runs on. */
export interface ProfileContext {
  /** The real home directory of the user. */
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /**
   * A program found through the PATH of `env`, or given by its absolute path (a runtime, an
   * installed package): the path, its real path, and the root of the package it belongs to when it
   * lies in a `node_modules`. Empty when it is not there. What it gives is never closed to another
   * box: a profile names programs through it, and its own data without it.
   */
  bin(name: string): readonly string[];
}

/** A profile: its paths, or how to find them on a machine. Paths are absolute or start with `~`. */
export type BoxProfile = ProfilePaths | ((context: ProfileContext) => ProfilePaths);

/**
 * A profile as a host gives it. One named like a built-in overrides it, and a function gets what
 * the built-in resolves to as `base`: spreading it extends the built-in, ignoring it replaces it.
 * There is no implicit merge. For a name that is no built-in, `base` is empty.
 */
export type HostProfile = ProfilePaths | ((context: ProfileContext, base: ProfilePaths) => ProfilePaths);

/** A profile resolved on a machine: every path absolute, and the paths that are programs told apart. */
export interface ResolvedProfile {
  /** What a version manager's shim writes to run the programs the profile found (proto's temp and cache). */
  readonly runtimeWrites: readonly string[];
  /** The token-bearing configuration: read by whoever takes the profile, never by the toolchains alone. */
  readonly config: readonly string[];
  /** The names of the profiles this one uses, not yet expanded. */
  readonly use: readonly string[];
  readonly read: readonly string[];
  readonly write: readonly string[];
  readonly net: readonly string[];
  readonly listen?: LoopbackListen;
  readonly keychainRead?: readonly string[];
  readonly unixSocketBind?: readonly UnixSocketBind[];
  /** The paths `bin` gave: programs and their packages, which are never closed to other boxes. */
  readonly programs: readonly string[];
  readonly probes?: readonly AncestorProbe[];
  readonly sensitive: boolean;
  readonly closedEnv: Readonly<Record<string, string>>;
}

/** A path with `~` made the home directory. */
export function homeExpanded(path: string, home: string = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}

/**
 * A path as a sandbox sees it: absolute, `~` expanded, and the links of its longest existing part
 * resolved, so a link cannot name a place under a name that hides it.
 */
export function realPlace(path: string, home: string = homedir()): string {
  return resolvedLinks(resolve(homeExpanded(path, home)));
}

function resolvedLinks(absolute: string): string {
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(resolvedLinks(parent), basename(absolute));
  }
}

/**
 * A path with the links of the directories above it resolved but not its own: a program found
 * through a link is run by the link's name, so the name has to stay reachable beside its target.
 */
export function linkPlace(path: string, home: string = homedir()): string {
  const absolute = resolve(homeExpanded(path, home));
  const parent = dirname(absolute);
  return parent === absolute ? absolute : join(resolvedLinks(parent), basename(absolute));
}

/** Is `path` the place `root` names, or under it? */
export function covers(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** The root of the package a real path lies in, when it lies in a `node_modules`. */
function packageRoot(real: string): string | undefined {
  const parts = real.split(sep);
  const at = parts.lastIndexOf("node_modules");
  if (at < 0 || at + 1 >= parts.length) return undefined;
  const scoped = parts[at + 1]?.startsWith("@") === true;
  const end = at + (scoped ? 3 : 2);
  return end > parts.length ? undefined : parts.slice(0, end).join(sep);
}

/** Names a shim has besides its own, where one tool is installed under another's name (npm comes with node). */
const TOOL_OF: Readonly<Record<string, string>> = {
  npm: "node", npx: "node", corepack: "node", bunx: "bun", uvx: "uv",
  pip: "python", pip3: "python", python3: "python", gofmt: "go", pnpx: "pnpm",
};

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The version managers `bin` knows: where each keeps its shims, the installed versions the shims
 * run, and what else a shim reads at run time (plugins, configuration). A shim is a launcher that
 * reads the manager's data, so the installed tool has to be readable beside it. Nothing here
 * grants a write: installing a version replaces programs every box runs, and happens on the host.
 */
const MANAGERS: readonly {
  readonly root: readonly [string, string];
  readonly shims: readonly string[];
  /** The directory of the installed versions, and whether each tool has a directory of its own in it. */
  readonly store: string;
  readonly perTool: boolean;
  /** What the shim reads besides the versions, for the tool it runs. */
  readonly extra: (root: string, tools: readonly string[], env: Env, home: string) => string[];
}[] = [
  {
    root: ["PROTO_HOME", ".proto"], shims: ["shims", "bin"], store: "tools", perTool: true,
    // Its shims, its plugins that say how to run a tool, its own program, and the pins of the user.
    extra: (root, _tools, _env, home) => [join(root, "shims"), join(root, "bin"), join(root, "plugins"), join(home, ".prototools")],
  },
  {
    root: ["ASDF_DATA_DIR", ".asdf"], shims: ["shims"], store: "installs", perTool: true,
    extra: (root, tools, _env, home) => [...tools.map((tool) => join(root, "plugins", tool)), join(home, ".tool-versions")],
  },
  {
    root: ["MISE_DATA_DIR", ".local/share/mise"], shims: ["shims"], store: "installs", perTool: true,
    extra: (_root, _tools, env, home) => [join(env["XDG_CONFIG_HOME"] || join(home, ".config"), "mise")],
  },
  { root: ["VOLTA_HOME", ".volta"], shims: ["bin"], store: "tools", perTool: false, extra: () => [] },
  {
    root: ["PYENV_ROOT", ".pyenv"], shims: ["shims"], store: "versions", perTool: false,
    extra: (root) => [join(root, "libexec"), join(root, "plugins"), join(root, "version")],
  },
];

function managerPaths(name: string, found: string, real: string, env: Env, home: string): string[] {
  const out: string[] = [];
  const own = basename(name);
  // A tool is looked for under its own name and the one it comes with: proto stores npm and pnpm apart from node.
  const tools = [...new Set([own, TOOL_OF[own] ?? own])];
  for (const manager of MANAGERS) {
    const root = env[manager.root[0]] || join(home, manager.root[1]);
    if (manager.shims.some((dir) => [found, real].some((path) => path.startsWith(join(root, dir) + sep)))) {
      out.push(...(manager.perTool ? tools.map((tool) => join(root, manager.store, tool)) : [join(root, manager.store)]));
      out.push(...manager.extra(root, tools, env, home));
    }
  }
  // cargo and rustc are proxies of rustup: the toolchains they pick live in its home.
  if (basename(real) === "rustup") out.push(env["RUSTUP_HOME"] || join(home, ".rustup"));
  return out;
}

/**
 * What a manager's shim writes when it runs: proto creates its `temp` and fills its `cache` on every
 * run, and fails without them; its plugins are WebAssembly that wasmtime compiles into a cache of its own.
 * Scratch and caches: the compiled cache is code a later run loads, so this is a poisoning risk the
 * toolchains accept for proto only.
 */
export function managerWrites(name: string, env: Env, home: string): string[] {
  const found = isAbsolute(name) ? name : Bun.which(name, { PATH: env["PATH"] ?? "" });
  if (found === null) return [];
  const root = env["PROTO_HOME"] || join(home, ".proto");
  let real = found;
  try {
    real = realpathSync(found);
  } catch {
    return [];
  }
  return [found, real].some((path) => [join(root, "shims"), join(root, "bin")].some((dir) => path.startsWith(dir + sep)))
    ? [join(root, "temp"), join(root, "cache"), join(home, "Library", "Caches", "BytecodeAlliance.wasmtime"), join(env["XDG_CACHE_HOME"] || join(home, ".cache"), "wasmtime")]
    : [];
}

/**
 * A program on the PATH of `env`, or a program, runtime or installed package given by its absolute
 * path: where it is, its real path, its package, and the store of the version manager that shims
 * it (proto, asdf, mise, volta, pyenv; rustup for cargo and rustc). Nothing when it is not there.
 */
export function programPaths(name: string, env: Env, home: string = env["HOME"] || homedir()): string[] {
  const found = isAbsolute(name) ? name : Bun.which(name, { PATH: env["PATH"] ?? "" });
  if (found === null) return [];
  let real: string;
  try {
    real = realpathSync(found);
  } catch {
    return [];
  }
  const root = packageRoot(real);
  return [...new Set([found, real, ...(root === undefined ? [] : [root]), ...managerPaths(name, found, real, env, home)])];
}

/** The paths of a profile, checked: absolute or under `~`, never relative to wherever the host happens to be. */
function checked(paths: readonly string[] | undefined, home: string, of: string): string[] {
  return (paths ?? []).map((path) => {
    const expanded = homeExpanded(path, home);
    if (!isAbsolute(expanded)) throw new TypeError(`profile ${of}: ${JSON.stringify(path)} is neither absolute nor under ~`);
    return resolve(expanded);
  });
}

/** Resolves a profile on this machine. `of` names it in errors. */
export function resolveProfile(
  profile: BoxProfile,
  of: string,
  machine: { home: string; env: Readonly<Record<string, string | undefined>> },
  options: { readonly strict?: boolean } = {},
): ResolvedProfile {
  const programs: string[] = [];
  const runtimeWrites: string[] = [];
  const context: ProfileContext = {
    home: machine.home,
    env: machine.env,
    bin(name) {
      const paths = programPaths(name, machine.env, machine.home);
      programs.push(...paths);
      runtimeWrites.push(...managerWrites(name, machine.env, machine.home));
      return paths;
    },
  };
  const paths = typeof profile === "function" ? profile(context) : profile;
  if (options.strict) {
    const unknown = Object.keys(paths).filter((key) => !PROFILE_KEYS.has(key));
    if (unknown.length > 0) {
      throw new TypeError(`profile ${of}: unknown ${unknown.length === 1 ? "key" : "keys"} ${unknown.map((key) => JSON.stringify(key)).join(", ")}; a profile has ${[...PROFILE_KEYS].join(", ")} (programs are found with bin(name))`);
    }
  }
  const closedEnv = EnvRecordSchema.safeParse(paths.closedEnv ?? {});
  if (!closedEnv.success) throw new TypeError(`profile ${of}: invalid closedEnv`, { cause: closedEnv.error });
  const use = paths.use ?? [];
  if (!Array.isArray(use) || use.some((name) => typeof name !== "string" || name === "")) {
    throw new TypeError(`profile ${of}: use names profiles as non-empty strings`);
  }
  const listen = LoopbackListenSchema.optional().safeParse(paths.listen);
  if (!listen.success) throw new TypeError(`profile ${of}: invalid TCP loopback listener`, { cause: listen.error });
  const bind = UnixSocketBindSchema.array().optional().safeParse(paths.unixSocketBind);
  if (!bind.success) throw new TypeError(`profile ${of}: invalid unixSocketBind: ${bind.error.message}`, { cause: bind.error });
  const keychain = KeychainReadSchema.safeParse(paths.keychainRead);
  if (!keychain.success) throw new TypeError(`profile ${of}: invalid keychainRead`, { cause: keychain.error });
  return {
    use: [...use],
    sensitive: paths.sensitive === true,
    closedEnv: closedEnv.data,
    read: checked(paths.read, machine.home, of),
    config: checked(paths.config, machine.home, of),
    write: checked(paths.write, machine.home, of),
    runtimeWrites: [...new Set(runtimeWrites)],
    net: [...(paths.net ?? [])],
    ...(listen.data === undefined ? {} : { listen: listen.data }),
    ...(bind.data === undefined ? {} : {
      unixSocketBind: bind.data.map((entry) => entry === "sessionTemp" ? entry : { dir: realPlace(entry.dir, machine.home) }),
    }),
    ...(keychain.data?.length ? { keychainRead: keychain.data } : {}),
    ...(paths.probes?.length ? { probes: paths.probes.map((probe) => ({
      ...probe,
      from: checked([probe.from], machine.home, of)[0] as string,
      ...(probe.until === undefined ? {} : { until: checked([probe.until], machine.home, of)[0] as string }),
    })) } : {}),
    programs: [...new Set(programs)],
  };
}
