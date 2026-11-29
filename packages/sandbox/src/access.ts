/**
 * How a box gets its access: profiles taken by name, paths asked for, and the plan they resolve to.
 *
 * A caller lists what its box should have: `"project"` (the working directory, writable),
 * `"toolchains"` (the PATH, Homebrew and the catalog's programs, readable), a profile by its name,
 * or a path (`{ read }`, `{ write }`) or a host (`{ net }`). `allow` adds to the host's default and
 * `only` replaces it. The host's sandbox (`sandbox({ profiles })`) knows every profile: the catalog,
 * the host's own, and the profile of each harness installation.
 *
 * Profiles compose. A profile may `use` others (and `"project"`, `"toolchains"`): taking it takes
 * its closure, and every path of the closure is recorded with the chain it came by (`profile:coder
 * › npm`). A role is such a profile. A cycle or an unknown name in `use` is refused. A
 * grant rule is asked once, for the name the box asked for (`box.use@coder`), not for each profile
 * of its closure; what each profile of the closure keeps closed to other boxes still holds.
 *
 * The plan holds three things. The paths the box may use, each with where it came from, are
 * guaranteed to be reachable. The closed paths are guaranteed not to be: every path a profile names
 * is closed to every box that did not take that profile, and so is the closed list (the user's keys
 * and niwa's own secrets) unless a path in it is asked for by name. The rest is the sandbox's own:
 * srt reads everything else, nono nothing else. A sandbox that cannot hold the plan refuses it.
 *
 * Widening a box beyond the host's default takes a rule of the caller's grant: `box.use@<profile>`,
 * `box.read@<path>`, `box.write@<path>`, `box.net@<host>`. The plan names the rules it needs; the
 * caller holds them against the grant, since the sandbox knows nothing of grants.
 */

import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { z } from "zod";

import type { AncestorProbe } from "./confinement.ts";
import { covers, homeExpanded, linkPlace, programPaths, realPlace, resolveProfile } from "./profile.ts";
import type { BoxProfile, HostProfile, ProfilePaths, ResolvedProfile } from "./profile.ts";
import { catalog } from "./profiles.ts";
import { BoxRefused, keychainReadRefusal, listenRefusal, socketBindRefusals } from "./sandbox.ts";
import type { BoxPolicy, BoxRefusal, Sandbox, SandboxManifest } from "./sandbox.ts";
import { EnvNameSchema, KeychainReadSchema, ListenNeedSchema, LoopbackListenSchema, UnixSocketBindDirSchema, boxSpec, listenerName, sameListener } from "./spec.ts";
import type { BoxSpec, ListenNeed } from "./spec.ts";
import type { BoxSandboxName } from "./launch.ts";

/**
 * The names of the profiles a box may take. The catalog's are here; a host or a plugin that adds a
 * profile adds its name by declaration merging, so a request is checked as it is written:
 *
 * ```ts
 * declare module "@niwa-labs/sandbox" { interface BoxProfiles { pnpm: true } }
 * ```
 */
export interface BoxProfiles {
  "git": true;
  "node": true;
  "npm": true;
  "pnpm": true;
  "yarn": true;
  "bun": true;
  "deno": true;
  "cargo": true;
  "python": true;
  "uv": true;
  "go": true;
  "git-auth": true;
  "npm-auth": true;
  "cargo-auth": true;
  "pypi-auth": true;
  "gh": true;
  "docker": true;
  "net-npm": true;
  "net-jsr": true;
  "net-pypi": true;
  "net-crates": true;
  "net-go": true;
  "net-node": true;
  "net-github": true;
  "js": true;
  "rust": true;
  "py": true;
  "golang": true;
  "build": true;
  "net-registries": true;
  "install": true;
}

/** The name of a profile a box may take. */
export type ProfileName = keyof BoxProfiles & string;

/** One thing a box asks for. */
export type AccessItem =
  | "project"
  | "toolchains"
  | ProfileName
  | { readonly read: string }
  | { readonly write: string }
  | { readonly net: string };

/** What a box asks for: `allow` adds to the host's default, `only` replaces it. */
export type BoxAccess =
  | { readonly allow?: readonly AccessItem[]; readonly only?: undefined }
  | { readonly only: readonly AccessItem[]; readonly allow?: undefined };

/** An item as it travels: a name is any text until the host's profiles have checked it. */
export const AccessItemSchema = z.union([
  z.string().min(1),
  z.strictObject({ read: z.string().min(1) }),
  z.strictObject({ write: z.string().min(1) }),
  z.strictObject({ net: z.string().regex(/^\S+$/, "a host must be non-empty and contain no whitespace") }),
]);
export type AccessItemInput = z.output<typeof AccessItemSchema>;

/** A request as it travels: `allow` or `only`, not both. */
export const BoxAccessSchema = z
  .strictObject({ allow: z.array(AccessItemSchema).optional(), only: z.array(AccessItemSchema).optional() })
  .refine((access) => access.allow === undefined || access.only === undefined, "a box takes allow or only, not both");
export type BoxAccessInput = z.output<typeof BoxAccessSchema>;

/** The default box policy for sessions: outer box access rules, or `"harness"` to use the harness's own OS sandbox. */
export const SessionBoxDefaultSchema = z.union([BoxAccessSchema, z.literal("harness")]);
export type SessionBoxDefault = BoxAccess | "harness";
export type SessionBoxDefaultInput = z.output<typeof SessionBoxDefaultSchema>;

/** The isolation requested for a session launch. Leaving it out takes the host/harness box default. */
export const SessionBoxSchema = z.union([BoxAccessSchema, z.literal("harness"), z.literal(false)]);
export type SessionBoxInput = z.output<typeof SessionBoxSchema>;

/** The grant rule a plain workflow needs to request a plain session. */
export const PLAIN_CHILD_RULE = "box.plain";

/** The grant rule needed to run a session in its harness's own OS sandbox instead of niwa's outer box. */
export const HARNESS_BOX_RULE = "box.harness";

/** Where a path, a host or an item of a box came from. */
export type Origin = string;

export interface PathNeed {
  readonly path: string;
  readonly mode: "read" | "write";
  readonly from: Origin;
}

export interface Skipped {
  readonly place: string;
  readonly from: Origin;
  readonly why: string;
}

/** A box resolved: what it may use, what it may not, what was left out and the rules it needs. */
export interface BoxPlan {
  readonly cwd: string;
  /** The request after the host's default: every item and whether the host or the call gave it. */
  readonly request: { readonly mode: "allow" | "only"; readonly items: readonly { readonly item: AccessItemInput; readonly from: "host" | "call" }[] };
  /** Guaranteed reachable. */
  readonly paths: readonly PathNeed[];
  readonly net: readonly { readonly host: string; readonly from: Origin }[];
  /** A required host-reachable TCP listener and the profile that supplied it. */
  readonly listen?: ListenNeed;
  /** Private to the installation that owns the plan. */
  readonly keychainRead?: readonly string[];
  readonly unixSocketBind?: readonly { readonly dir: string; readonly from: Origin }[];
  /** Guaranteed closed. */
  readonly closed: readonly { readonly path: string; readonly from: Origin }[];
  /** What each profile asked for resolved to: the profiles of its closure (itself first), and the built-in items it used. */
  readonly closure?: readonly { readonly name: string; readonly profiles: readonly string[] }[];
  /** The rules of sensitive profiles: only the exact rule covers them, never a wildcard. */
  readonly exact?: readonly string[];
  /** Environment for what the box does not take: steers a tool off a closed file (see `closedEnv`). */
  readonly closedEnv?: readonly { readonly name: string; readonly value: string; readonly from: Origin }[];
  readonly skipped: readonly Skipped[];
  /** The rules of a grant the call's widening needs, one per item beyond the host's default. */
  readonly rules: readonly string[];
  /** What keeps the plan from being a box, whatever the sandbox. */
  readonly refusals: readonly BoxRefusal[];
}

/** What a host's sandbox is made with. */
export interface SandboxOptions {
  /** The sandbox boxes run in. Default: each module's own (sessions srt, proc nono). */
  readonly adapter?: BoxSandboxName | Sandbox;
  /**
   * Profiles besides the catalog's, by name. A name of the catalog given again overrides it: a
   * function gets the built-in's result as `base`, and the override cannot clear `sensitive`. A
   * name a host may not use (`project`, `toolchains`, `harness-*`, `mcp-*`), or a profile that names
   * a place a sensitive profile names, is left out and said so in every plan's `skipped`.
   */
  readonly profiles?: { readonly [Name in ProfileName]?: HostProfile } & Readonly<Record<string, HostProfile>>;
  /** Places closed to every box besides the built-in list, unless a box asks for one by name. */
  readonly closed?: readonly string[];
}

/** What one box is resolved from. */
export interface PlanInput {
  /** The working directory of the box, absolute. */
  readonly cwd: string;
  /** Active registration from the host Git registry, never from the box request. */
  readonly worktree?: { readonly id: string; readonly path: string; readonly repo: string };
  /** The host's default for this kind of box. */
  readonly defaults: BoxAccess | BoxAccessInput;
  /** What the call asked for. */
  readonly request?: BoxAccess | BoxAccessInput | undefined;
  /** Checks a caller's rule before the planner inspects external Git metadata. Admission still checks every rule. */
  readonly holdsRule?: (rule: string) => boolean;
  /** The installation whose profile the box takes as its own, whatever the request says. */
  readonly owner?: string;
  /** Places the box writes whatever the request says, with where each came from. */
  readonly writes?: readonly { readonly path: string; readonly from: Origin }[];
  /**
   * The profiles the launch itself brings along, by who declared them (`mcp:niwa`): a server it
   * starts, an overlay it writes. A profile is given inline or by name. The declarer is trusted by
   * the host that gives it, so no rule of the grant is needed; each path is a place of the box,
   * recorded with its origin, and no other profile may close it.
   */
  readonly profiles?: readonly { readonly origin: Origin; readonly profile: BoxProfile | string }[];
  /** The private directory allocated for this launch and passed as its TMPDIR. */
  readonly sessionTemp?: string;
  /** Places closed to the box besides the profiles' and the built-in list (niwa's own). */
  readonly closed?: readonly { readonly path: string; readonly from: Origin }[];
  /** Whether this box may use networking at all, including outbound hosts and inbound listeners. */
  readonly network: boolean;
  /**
   * Why `"project"` gives nothing, when it does not: a box whose working directory nobody chose
   * (the host's own) is not given it to write. The item is kept as skipped, with this reason.
   */
  readonly noProject?: string;
}

/** Read-only summary of one named profile available on a host's sandbox. */
export interface BoxProfileInfo {
  readonly name: string;
  readonly source: ProfileSource;
  readonly sensitive: boolean;
  readonly use: readonly string[];
}

/** A host's sandbox: its profiles, the closed list, and the plans of its boxes. */
export interface SandboxHost {
  readonly adapter: BoxSandboxName | Sandbox | undefined;
  /** The names of the profiles a box may ask for. */
  names(): readonly string[];
  /** Where each profile comes from: the catalog, the host, or a host's override of a built-in. */
  sources(): ReadonlyMap<string, ProfileSource>;
  /** Read-only summaries of every profile available on this host, sorted by name. */
  describe(): readonly BoxProfileInfo[];
  /** What the host gave that the sandbox left out, and why. */
  warnings(): readonly string[];
  /**
   * Gives the profile of a harness installation. It is no name a box may ask for: the sessions of
   * the installation take it, and every other box finds its paths closed.
   */
  install(owner: string, profile: BoxProfile): void;
  /** Resolves one box on this machine. */
  plan(input: PlanInput): BoxPlan;
}

/** Places that hold the user's keys and secrets: closed to every box unless it asks for one by name. */
export const ALWAYS_CLOSED: readonly string[] = [
  "~/.ssh", "~/.aws", "~/.gnupg", "~/Library/Keychains",
  "~/.netrc", "~/.kube", "~/.config/gcloud", "~/.azure",
  // Shell histories hold what was typed, tokens included.
  "~/.zsh_history", "~/.bash_history", "~/.local/share/fish/fish_history", "~/.psql_history", "~/.python_history", "~/.node_repl_history",
  // Browser profiles: cookies and saved passwords.
  "~/Library/Application Support/Google/Chrome", "~/Library/Application Support/Firefox", "~/Library/Application Support/BraveSoftware",
  "~/Library/Application Support/Arc", "~/Library/Application Support/Microsoft Edge", "~/Library/Application Support/YandexBrowser",
  "~/Library/Safari", "~/Library/Cookies",
  // Other tools' secrets.
  "~/.pgpass", "~/.vault-token", "~/.config/hub", "~/.config/rclone",
  // Password managers.
  "~/Library/Application Support/1Password", "~/Library/Group Containers/2BUA8C4S2C.com.1password", "~/.config/op",
  "~/Library/Application Support/Bitwarden",
];

const PROFILE_NAME = /^[a-z0-9][a-z0-9-]*$/;

/** A place as a rule's target names it: `%` and the hex code for what a target cannot hold. */
export function placeTarget(path: string): string {
  const escaped = (char: string): string =>
    [...new TextEncoder().encode(char)].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join("");
  return path.replace(/[\s*@:{}%]/g, escaped);
}

/** The text of an item, as an error or a CLI writes it. */
export function itemText(item: AccessItemInput): string {
  if (typeof item === "string") return item;
  if ("read" in item) return `read:${item.read}`;
  if ("write" in item) return `write:${item.write}`;
  return `net:${item.net}`;
}

/** An item from the text a command line gives: `read:<path>`, `write:<path>`, `net:<host>`, or a name. */
export function itemOf(text: string): AccessItemInput {
  for (const mode of ["read", "write", "net"] as const) {
    if (text.startsWith(`${mode}:`)) return { [mode]: text.slice(mode.length + 1) } as AccessItemInput;
  }
  return text;
}

/** The directory Homebrew is installed in, where there is one. */
function homebrewPrefix(env: Readonly<Record<string, string | undefined>>): string[] {
  const given = env["HOMEBREW_PREFIX"];
  if (given !== undefined && isAbsolute(given)) return [given];
  return ["/opt/homebrew"].filter((place) => existsSync(join(place, "bin", "brew")));
}

/** The place a path of a request names: from the working directory when relative, `~` expanded, links resolved. */
function placeOf(path: string, cwd: string, home: string): string {
  const expanded = homeExpanded(path, home);
  return realPlace(isAbsolute(expanded) ? expanded : resolve(cwd, expanded), home);
}

/** Makes a host's sandbox: the catalog, the host's profiles, and the closed list. */
export function sandbox(options: SandboxOptions = {}): SandboxHost {
  const profiles = new Map<string, BoxProfile>(Object.entries(catalog));
  const sources = new Map<string, ProfileSource>([...profiles.keys()].map((name) => [name, "built-in"]));
  const warnings: string[] = [];
  const own: [string, HostProfile][] = [];
  for (const [name, profile] of Object.entries(options.profiles ?? {})) {
    if (!PROFILE_NAME.test(name)) throw new TypeError(`a profile name is lower-case letters, digits and "-": ${JSON.stringify(name)}`);
    if (profile === undefined) continue;
    const reserved = reservedName(name);
    if (reserved !== undefined) warnings.push(`the host profile ${name} is left out: ${reserved}`);
    else own.push([name, profile]);
  }
  const machine = { home: homedir(), env: process.env };
  for (const [name, host] of own) {
    const builtin = catalog[name as keyof typeof catalog] as BoxProfile | undefined;
    const entry = overridden(host, builtin);
    const problem = overlapOf(name, entry, new Map([...profiles, [name, entry]]), machine);
    if (problem !== undefined) {
      warnings.push(`the host profile ${name} is left out: ${problem}`);
      continue;
    }
    profiles.set(name, entry);
    sources.set(name, builtin === undefined ? "host" : "host-override");
  }
  const installations = new Map<string, BoxProfile>();
  const extraClosed = options.closed ?? [];

  const described: readonly BoxProfileInfo[] = [...profiles.entries()]
    .map(([name, profile]): BoxProfileInfo => {
      const resolved = resolveProfile(profile, name, machine);
      return {
        name,
        source: sources.get(name) ?? "built-in",
        sensitive: resolved.sensitive,
        use: [...resolved.use],
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  return {
    adapter: options.adapter,
    names: () => [...profiles.keys()],
    sources: () => new Map(sources),
    describe: () => described.map((entry) => ({ ...entry, use: [...entry.use] })),
    warnings: () => [...warnings],
    install(owner, profile) {
      installations.set(owner, profile);
    },
    plan(input) {
      const plan = planBox(input, { profiles, builtins: catalog, catalog: new Set(Object.keys(catalog)), installations, closed: extraClosed });
      return warnings.length === 0 ? plan : { ...plan, skipped: [...warnings.map((why) => ({ place: "profiles", from: "host", why })), ...plan.skipped] };
    },
  };
}

/** Where a profile of a host's sandbox comes from. */
export type ProfileSource = "built-in" | "host" | "host-override";

/** Why a host may not name a profile so, or undefined. */
function reservedName(name: string): string | undefined {
  if (name === "project" || name === "toolchains") return `${JSON.stringify(name)} is built in and cannot name a profile`;
  for (const prefix of ["harness-", "mcp-"]) {
    if (name.startsWith(prefix)) return `the prefix ${prefix} is reserved for the origins of harnesses and MCP servers`;
  }
  return undefined;
}

/**
 * A host's profile as the sandbox holds it: what a built-in of its name resolves to is its `base`
 * (nothing for a new name), and the built-in's `sensitive` stays.
 */
function overridden(host: HostProfile, builtin: BoxProfile | undefined): BoxProfile {
  if (typeof host !== "function" && builtin === undefined) return host;
  return (context) => {
    const base: ProfilePaths = builtin === undefined ? {} : typeof builtin === "function" ? builtin(context) : builtin;
    const made = typeof host === "function" ? host(context, base) : host;
    return base.sensitive === true && made.sensitive !== true ? { ...made, sensitive: true } : made;
  };
}

/**
 * Whether a non-sensitive profile names a place a sensitive one names: it would open what the
 * sensitive profile keeps closed. The first such place, as text, or undefined.
 */
export function overlapOf(
  name: string,
  profile: BoxProfile,
  all: ReadonlyMap<string, BoxProfile>,
  machine: { home: string; env: Readonly<Record<string, string | undefined>> },
): string | undefined {
  const placesOf = (given: BoxProfile, of: string, sensitiveSide = false) => {
    const resolved = resolveProfile(given, of, machine);
    // What a sensitive profile's program is (a binary anyone may run) is no secret; every place of
    // any other profile counts, a program found through `bin` included: `bin("/home/u/.npmrc")` names it.
    const own = [...resolved.read, ...resolved.config, ...resolved.write];
    const places = (sensitiveSide ? own.filter((path) => !resolved.programs.includes(path)) : own).map((path) => realPlace(path, machine.home));
    return { sensitive: resolved.sensitive, places };
  };
  try {
    const mine = placesOf(profile, name);
    if (mine.sensitive) return undefined;
    for (const [other, given] of all) {
      if (other === name) continue;
      const theirs = placesOf(given, other, true);
      if (!theirs.sensitive) continue;
      for (const place of mine.places) {
        const hit = theirs.places.find((one) => covers(one, place) || covers(place, one));
        if (hit !== undefined) return `it names ${place}, which the sensitive profile ${other} names (${hit}); put it in a sensitive profile`;
      }
    }
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return undefined;
}

/** The overlaps among the profiles of a host: every non-sensitive profile that names what a sensitive one does. */
export function lintProfiles(
  all: ReadonlyMap<string, BoxProfile>,
  machine: { home: string; env: Readonly<Record<string, string | undefined>> } = { home: homedir(), env: process.env },
): string[] {
  return [...all].flatMap(([name, profile]) => {
    const problem = overlapOf(name, profile, all, machine);
    return problem === undefined ? [] : [`${name}: ${problem}`];
  });
}

interface Registry {
  readonly profiles: ReadonlyMap<string, BoxProfile>;
  /** The built-in of each catalog name, as the host's override found it: the toolchains read only what this names. */
  readonly builtins: Readonly<Record<string, BoxProfile>>;
  /** The names of the catalog's profiles, whose read side the toolchains take. */
  readonly catalog: ReadonlySet<string>;
  readonly installations: ReadonlyMap<string, BoxProfile>;
  readonly closed: readonly string[];
}

/** The items of a request with where each came from, after the host's default. */
function merged(defaults: BoxAccess | BoxAccessInput, request: BoxAccess | BoxAccessInput | undefined): BoxPlan["request"] {
  const host = (defaults.allow ?? defaults.only ?? []).map((item) => ({ item: item as AccessItemInput, from: "host" as const }));
  if (request?.only !== undefined) return { mode: "only", items: request.only.map((item) => ({ item: item as AccessItemInput, from: "call" as const })) };
  return { mode: "allow", items: [...host, ...(request?.allow ?? []).map((item) => ({ item: item as AccessItemInput, from: "call" as const }))] };
}

function planBox(input: PlanInput, registry: Registry): BoxPlan {
  const home = homedir();
  const env = process.env;
  // The places of the box are decided on real paths; the box itself runs where it was asked to.
  const cwd = realPlace(input.cwd, home);
  const given = resolve(homeExpanded(input.cwd, home));
  const request = merged(input.defaults, input.request);
  const refusals: BoxRefusal[] = [];
  const skipped: Skipped[] = [];
  const paths: PathNeed[] = [];
  const net: { host: string; from: Origin }[] = [];
  let listen: ListenNeed | undefined;
  const unixSocketBind = new Map<string, { dir: string; from: Origin }>();
  const probes: { probe: AncestorProbe; from: Origin }[] = [];

  const resolved = new Map<string, ResolvedProfile>();
  const profileOf = (name: string, profile: BoxProfile, strict = false): ResolvedProfile => {
    let found = resolved.get(name);
    if (found === undefined) {
      const given = resolveProfile(profile, name, { home, env }, { strict });
      // A program keeps the name it is found by: a link stays a link beside its target.
      const place = (path: string) => (given.programs.includes(path) ? linkPlace(path, home) : realPlace(path, home));
      found = {
        ...given,
        read: [...new Set(given.read.map(place))],
        config: [...new Set(given.config.map(place))],
        write: [...new Set(given.write.map(place))],
        programs: [...new Set(given.programs.flatMap((path) => [place(path), path]))],
      };
      resolved.set(name, found);
    }
    return found;
  };

  // Every profile, resolved once: the ones taken (and the ones they use) give their paths, the others close theirs.
  const known = registry.profiles;
  const unknown = (name: string) => `${name} is no profile; the known ones are ${[...known.keys()].sort().join(", ")}, "project" and "toolchains"`;
  const taken = new Set<string>();
  const ownerOrigin = input.owner === undefined ? undefined : `harness:${input.owner}`;
  let keychainRead: readonly string[] | undefined;
  const takenPaths: string[] = [];

  /** A profile and what it uses, expanded: each profile with the chain it was reached by. */
  interface Closure {
    readonly leaves: { readonly name: string | undefined; readonly origin: Origin; readonly resolved: ResolvedProfile }[];
    readonly builtins: { readonly name: "project" | "toolchains"; readonly origin: Origin }[];
  }
  const reported = new Set<string>();
  /** Records a refusal once; `quiet` closures (a host default nobody asked for) record none. */
  const refuseOnce = (quiet: boolean, code: BoxRefusal["code"], message: string) => {
    if (quiet || reported.has(message)) return;
    reported.add(message);
    refusals.push({ code, message });
  };
  const isSensitive = (name: string): boolean => {
    const profile = known.get(name);
    return profile !== undefined && profileOf(`profile:${name}`, profile).sensitive;
  };
  /**
   * Expands a profile into its closure. `restricted` is a harness's or an MCP server's profile: it
   * may use neither a built-in item nor a sensitive profile, and an MCP profile (`strict`) holds
   * only the keys of a profile. Nobody asks for a sensitive profile through another: the whole ask
   * is refused naming the chain, and the profile has to be asked for by its own name.
   */
  const expand = (origin: Origin, name: string | undefined, profile: BoxProfile, how: { restricted?: boolean; strict?: boolean; quiet?: boolean } = {}): Closure => {
    const quiet = how.quiet === true;
    const leaves: Closure["leaves"][number][] = [];
    const builtins: Closure["builtins"][number][] = [];
    const visited = new Set<string>(name === undefined ? [] : [name]);
    const check = (at: Origin, leafName: string, leaf: ResolvedProfile) => {
      if (leafName.endsWith("-auth") && !leaf.sensitive) {
        refuseOnce(quiet, "sensitive", `${at}: a profile named ${leafName} must be sensitive (the suffix -auth is reserved for credentials)`);
      }
      if (leafName.startsWith("net-") && (leaf.read.length > 0 || leaf.write.length > 0)) {
        refuseOnce(quiet, "unknown-profile", `${at}: a profile named ${leafName} names hosts only, and no path (the prefix net- is reserved for them)`);
      }
    };
    const walk = (at: Origin, stack: readonly string[], resolvedProfile: ResolvedProfile) => {
      for (const used of resolvedProfile.use) {
        const chain = [...stack, used];
        if (used === "project" || used === "toolchains") {
          if (how.restricted === true) refuseOnce(quiet, "not-granted", `${at} uses ${used}, which only a request or a host's default may name: a harness or MCP profile cannot`);
          else builtins.push({ name: used, origin: `${at} › ${used}` });
        } else if (stack.includes(used)) {
          refuseOnce(quiet, "profile-cycle", `profile cycle: ${chain.join(" › ")}`);
        } else if (!known.has(used)) {
          refuseOnce(quiet, "unknown-profile", `${at} uses ${used}, which is no profile; the known ones are ${[...known.keys()].sort().join(", ")}, "project" and "toolchains"`);
        } else if (isSensitive(used)) {
          const why = how.restricted === true
            ? "a harness or MCP profile cannot use it"
            : `it is never taken through another profile: ask for it by its own name (box.use@${used})`;
          refuseOnce(quiet, "sensitive", `${at} › ${used} is sensitive: ${why}`);
        } else if (!visited.has(used)) {
          visited.add(used);
          const child = `${at} › ${used}`;
          const resolvedChild = profileOf(`profile:${used}`, known.get(used) as BoxProfile);
          check(child, used, resolvedChild);
          leaves.push({ name: used, origin: child, resolved: resolvedChild });
          walk(child, chain, resolvedChild);
        }
      }
    };
    const top = profileOf(name === undefined ? origin : `profile:${name}`, profile, how.strict === true);
    if (name !== undefined) check(origin, name, top);
    if (how.restricted === true) {
      // A harness or MCP profile is no sensitive profile: it may not name a place one names, nor an
      // ancestor of it, whatever the way it names it (a path, or a program given by its path).
      for (const [other, given] of known) {
        if (!isSensitive(other)) continue;
        const theirs = profileOf(`profile:${other}`, given);
        const theirPlaces = [...theirs.read, ...theirs.config, ...theirs.write].filter((path) => !theirs.programs.includes(path));
        for (const path of [...top.read, ...top.config, ...top.write]) {
          const hit = theirPlaces.find((one) => covers(one, path) || covers(path, one));
          if (hit !== undefined) refuseOnce(quiet, "sensitive", `${origin} names ${path}, which the sensitive profile ${other} names (${hit}): a harness or MCP profile cannot`);
        }
      }
    }
    leaves.push({ name, origin, resolved: top });
    walk(origin, name === undefined ? [] : [name], top);
    return { leaves, builtins };
  };
  const named = new Map<string, Closure>();
  const quietNamed = new Map<string, Closure>();
  const closureOfName = (name: string, quiet = false): Closure => {
    const cache = quiet ? quietNamed : named;
    let found = cache.get(name);
    if (found === undefined) {
      found = expand(`profile:${name}`, name, known.get(name) as BoxProfile, { quiet });
      cache.set(name, found);
    }
    return found;
  };

  const closures: { readonly origin: Origin; readonly closure: Closure }[] = [];
  const pendingBuiltins: Closure["builtins"][number][] = [];
  for (const { item } of request.items) {
    if (typeof item !== "string" || item === "project" || item === "toolchains") continue;
    if (known.has(item)) closures.push({ origin: `profile:${item}`, closure: closureOfName(item) });
    else refusals.push({ code: "unknown-profile", message: unknown(item) });
  }
  const addProfile = (from: Origin, profile: ResolvedProfile) => {
    for (const path of profile.read) paths.push({ path, mode: "read", from });
    for (const path of profile.config) paths.push({ path, mode: "read", from });
    for (const path of profile.write) paths.push({ path, mode: "write", from });
    for (const path of profile.programs) if (!profile.read.includes(path)) paths.push({ path, mode: "read", from });
    for (const host of profile.net) {
      if (input.network) net.push({ host, from });
      else skipped.push({ place: host, from, why: "this box reaches no network" });
    }
    if (profile.listen !== undefined) {
      const endpoint = listenerName(profile.listen);
      if (!input.network) refusals.push({ code: "no-network", message: `${from} requires a listener on ${endpoint}, but this box reaches no network` });
      else if (listen === undefined) listen = { ...profile.listen, from };
      else if (!sameListener(profile.listen, listen)) refusals.push({
        code: "adapter",
        message: `${from} requires a listener on ${endpoint}; ${listen.from} already requires a different listener on ${listenerName(listen)}`,
      });
    }
    for (const entry of profile.unixSocketBind ?? []) {
      const dir = entry === "sessionTemp" ? input.sessionTemp : entry.dir;
      if (dir === undefined) {
        refusals.push({ code: "adapter", message: `${from} requires Unix socket bind in sessionTemp, but no private session temp directory was allocated` });
        continue;
      }
      const place = realPlace(UnixSocketBindDirSchema.parse(dir), home);
      if (!unixSocketBind.has(place)) unixSocketBind.set(place, { dir: place, from });
    }
    for (const probe of profile.probes ?? []) probes.push({ probe, from });
    takenPaths.push(...profile.read, ...profile.config, ...profile.write);
  };
  const takeClosure = (closure: Closure) => {
    for (const leaf of closure.leaves) {
      if (leaf.name !== undefined) taken.add(leaf.name);
      addProfile(leaf.origin, leaf.resolved);
    }
    pendingBuiltins.push(...closure.builtins);
  };
  if (input.owner !== undefined && ownerOrigin !== undefined) {
    const own = registry.installations.get(input.owner);
    if (own !== undefined) {
      const closure = expand(ownerOrigin, undefined, own, { restricted: true });
      // The services of the whole closure: a profile an installation uses may name one too.
      const services = [...new Set(closure.leaves.flatMap((leaf) => leaf.resolved.keychainRead ?? []))];
      keychainRead = closure.leaves[0]?.resolved.keychainRead === undefined && services.length === 0 ? undefined : services;
      takeClosure(closure);
    }
  }
  // What the launch brings along: taken like a profile, whose paths no other profile may close.
  for (const { origin, profile } of input.profiles ?? []) {
    takeClosure(expand(origin, undefined, typeof profile === "string" ? { use: [profile] } : profile, { restricted: true, strict: true }));
  }
  for (const { closure } of closures) takeClosure(closure);

  // Closed: what every other profile names (but its programs), unless a profile taken names it too.
  const closed: { path: string; from: Origin }[] = [];
  const others: [string, BoxProfile][] = [
    ...[...known].filter(([name]) => !taken.has(name)).map(([name, profile]): [string, BoxProfile] => [`profile:${name}`, profile]),
    ...[...registry.installations].filter(([owner]) => owner !== input.owner).map(([owner, profile]): [string, BoxProfile] => [`harness:${owner}`, profile]),
  ];
  // The toolchains take what each profile of the catalog reads (its program, its configuration), never
  // what it writes: a tool runs, its caches and its credentials stay its own. A host's own profiles
  // are not theirs to open: what one reads may be a token.
  // A sensitive profile's places are not opened by a taken path above them: the longest path wins, so
  // the file it names stays closed to a box that took a profile naming its directory. A program of any
  // profile is never closed: it is read to run, and nothing grants it for writing.
  const withToolchains = request.items.some(({ item }) => item === "toolchains") || pendingBuiltins.some(({ name }) => name === "toolchains");
  const resolvedOthers = others.map(([from, profile]) => [from, profileOf(from, profile)] as const);
  const programsOfAll = new Set(resolvedOthers.flatMap(([, of]) => of.programs));
  const closedEnv: { name: string; value: string; from: Origin }[] = [];
  // What the toolchains open of a catalog profile is what the built-in itself reads, never a host
  // override's own reads, nor its configuration (it may hold a token).
  const builtinReads = (from: string): ReadonlySet<string> => {
    const name = from.slice("profile:".length);
    const builtin = from.startsWith("profile:") && withToolchains ? registry.builtins[name] : undefined;
    const base = builtin === undefined ? undefined : profileOf(`builtin:${name}`, builtin);
    return new Set(base === undefined || base.sensitive ? [] : base.read);
  };
  for (const [from, of] of resolvedOthers) {
    const opened = builtinReads(from);
    let shut = false;
    for (const path of [...of.read, ...of.config, ...of.write]) {
      if (opened.has(path)) continue;
      if (programsOfAll.has(path)) continue;
      if (takenPaths.some((mine) => covers(mine, path) && (mine === path || !of.sensitive))) continue;
      closed.push({ path, from });
      shut = true;
    }
    // Only a box the file is closed to is pointed away from it.
    if (shut) for (const [name, value] of Object.entries(of.closedEnv)) if (!closedEnv.some((one) => one.name === name)) closedEnv.push({ name, value, from });
  }
  // The closed list: open only where the box names a place in it, from the host's default or a call.
  const explicitWrites = request.items.flatMap(({ item }) => typeof item === "object" && "write" in item ? [placeOf(item.write, cwd, home)] : []);
  const explicit = request.items.flatMap(({ item }) =>
    typeof item === "object" && !("net" in item) ? [placeOf("read" in item ? item.read : item.write, cwd, home)] : [],
  );
  // Tools that follow XDG_CONFIG_HOME or their own variable keep their secrets there too.
  const moved = [
    ...(env["XDG_CONFIG_HOME"] ? ["gcloud", "hub", "rclone", "op"].map((name) => `${env["XDG_CONFIG_HOME"]}/${name}`) : []),
    ...(env["CLOUDSDK_CONFIG"] ? [env["CLOUDSDK_CONFIG"]] : []),
  ];
  const always = [
    ...[...ALWAYS_CLOSED, ...registry.closed, ...moved].map((path) => ({ path: realPlace(path, home), from: "closed" })),
    ...(input.closed ?? []).map((one) => ({ path: realPlace(one.path, home), from: one.from })),
  ];
  for (const one of always) {
    if (explicit.includes(one.path)) continue;
    closed.push(one);
  }
  const closedAt = (place: string) => closed.find((one) => covers(one.path, place));

  // The items: what each gives, and whether the host's default already gave it.
  const defaults = request.mode === "allow" ? request.items.filter((one) => one.from === "host") : merged(input.defaults, undefined).items;
  const closureOfDefault = (item: AccessItemInput): Closure | undefined =>
    typeof item === "string" && item !== "project" && item !== "toolchains" && known.has(item) ? closureOfName(item, true) : undefined;
  const defaultPlaces = (mode: "read" | "write"): string[] =>
    defaults.flatMap(({ item }) => {
      if (item === "project") return [cwd];
      if (typeof item === "string") {
        const closure = closureOfDefault(item);
        if (closure === undefined) return [];
        return [
          ...closure.leaves.flatMap(({ resolved: of }) => (mode === "read" ? [...of.read, ...of.write, ...of.programs] : [...of.write])),
          ...(closure.builtins.some(({ name }) => name === "project") ? [cwd] : []),
        ];
      }
      if ("net" in item) return [];
      if ("write" in item) return [placeOf(item.write, cwd, home)];
      return mode === "read" ? [placeOf(item.read, cwd, home)] : [];
    });
  const defaultNames = new Set(defaults.flatMap(({ item }) => {
    if (typeof item !== "string") return [];
    const closure = closureOfDefault(item);
    return [item, ...(closure?.leaves.flatMap(({ name }) => (name === undefined ? [] : [name])) ?? []), ...(closure?.builtins.map(({ name }) => name) ?? [])];
  }));
  const defaultHosts = new Set(defaults.flatMap(({ item }) => (typeof item === "object" && "net" in item ? [item.net] : [])));
  const rules: string[] = [];
  const exact: string[] = [];
  const needs = (free: boolean, rule: string) => {
    if (!free && !rules.includes(rule)) rules.push(rule);
  };

  const grantProject = (from: Origin) => {
    if (input.noProject !== undefined) skipped.push({ place: cwd, from, why: input.noProject });
    else paths.push({ path: cwd, mode: "write", from });
  };
  const grantToolchains = (from: Origin) => {
    for (const [name, profile] of known) {
      if (!registry.catalog.has(name)) continue;
      const of = profileOf(`profile:${name}`, profile);
      // A sensitive profile's places are never the toolchains', nor is any configuration, nor what a host's override
      // reads beyond the built-in. A program is read like any other, the override's included.
      const builtin = profileOf(`builtin:${name}`, registry.builtins[name] ?? profile);
      if (!builtin.sensitive) for (const path of builtin.read) if (!builtin.write.some((written) => covers(written, path))) paths.push({ path, mode: "read", from });
      for (const path of of.programs) paths.push({ path, mode: "read", from });
    }
    for (const place of toolchains(env, home, [...known.keys()])) {
      const inside = closedAt(place.path);
      const holds = closed.find((one) => covers(place.path, one.path));
      if (place.path === "/" || covers(place.path, home)) skipped.push({ place: place.path, from, why: "it holds the home directory" });
      else if (inside !== undefined) skipped.push({ place: place.path, from, why: `it lies in ${inside.path}, which is closed` });
      else if (holds !== undefined && !place.program) skipped.push({ place: place.path, from, why: `it holds ${holds.path}, which is closed` });
      else paths.push({ path: place.path, mode: "read", from });
    }
  };

  const metadataAccess: PathNeed[] = [];
  for (const { item, from } of request.items) {
    const fromCall = from === "call";
    if (item === "project") {
      grantProject("project");
      if (fromCall) needs(defaultNames.has("project"), "box.use@project");
    } else if (item === "toolchains") {
      grantToolchains("toolchains");
      if (fromCall) needs(defaultNames.has("toolchains"), "box.use@toolchains");
    } else if (typeof item === "string") {
      if (known.has(item)) {
        // A sensitive profile is covered by its own rule only: no wildcard of a grant reaches it.
        if (isSensitive(item) && !exact.includes(`box.use@${item}`)) exact.push(`box.use@${item}`);
        if (fromCall) needs(defaultNames.has(item), `box.use@${item}`);
      }
    } else if ("net" in item) {
      if (!input.network) {
        refusals.push({ code: "no-network", message: `${item.net} cannot be reached: this box reaches no network` });
        continue;
      }
      net.push({ host: item.net, from });
      if (fromCall) needs(defaultHosts.has(item.net), `box.net@${item.net}`);
    } else {
      const mode = "write" in item ? "write" : "read";
      const place = placeOf("write" in item ? item.write : item.read, cwd, home);
      const inside = closedAt(place);
      if (inside !== undefined && (inside.from.startsWith("profile:") || inside.from.startsWith("harness:"))) {
        const owner = inside.from.slice(inside.from.indexOf(":") + 1);
        const how = inside.from.startsWith("profile:") ? `take the profile ${owner}` : `only the sessions of ${owner} see it`;
        refusals.push({ code: "closed", message: `${place} is a place of ${inside.from}: ${how}` });
        continue;
      }
      paths.push({ path: place, mode, from });
      // A place in the closed list is never the default's to give unless the default names it too.
      const entry = always.find((one) => covers(one.path, place));
      const given = defaultPlaces(mode).filter((one) => entry === undefined || covers(entry.path, one));
      const free = given.some((one) => covers(one, place));
      const rule = `box.${mode}@${placeTarget(place)}`;
      if (fromCall) needs(free, rule);
      if (!fromCall || free || input.holdsRule?.(rule) !== false) metadataAccess.push({ path: place, mode, from });
    }
  }
  for (const { name, origin } of pendingBuiltins) {
    if (name === "project") grantProject(origin);
    else grantToolchains(origin);
  }
  for (const write of input.writes ?? []) paths.push({ path: realPlace(write.path, home), mode: "write", from: write.from });
  const writesProject = paths.some((need) => need.mode === "write" && covers(need.path, cwd));
  const readsProject = metadataAccess.some((need) => covers(need.path, cwd));
  if (closedAt(cwd) === undefined && (writesProject || (input.worktree === undefined && readsProject))) {
    try {
      for (const need of repositoryOf(cwd, input.worktree, metadataAccess, (path) => closedAt(path) !== undefined)) {
        if (!paths.some((one) => one.mode === "write" && covers(one.path, need.path))) paths.push(need);
      }
    } catch (error) {
      if (!(error instanceof BoxRefused)) throw error;
      refusals.push(...error.reasons);
    }
  }

  // The probes, once every other path is known: each existing file they find is read, unless a path
  // of the box already covers it, and a closed one is left out and said so.
  for (const { probe, from } of probes) {
    for (const file of ancestorFiles(probe, home)) {
      if (paths.some((one) => covers(one.path, file))) continue;
      const inside = closedAt(file);
      if (inside !== undefined) skipped.push({ place: file, from: `probe:${from}`, why: `it lies in ${inside.path}, which is closed` });
      else paths.push({ path: file, mode: "read", from: `probe:${from}` });
    }
  }

  for (const place of new Set([cwd, ...paths.map((one) => realPlace(one.path))])) {
    const inside = closedAt(place);
    if (inside) {
      const how = place !== cwd ? "" : inside.from.startsWith("harness:")
        ? `. Choose a cwd outside that home, or start the owning harness ${inside.from.slice("harness:".length)}`
        : ". Choose a cwd outside the closed path";
      refusals.push({ code: "closed", message: `${place} lies in ${inside.path}, closed by ${inside.from}${how}` });
    }
  }

  // Opening a closed place for reading cannot also make an overlapping write reachable.
  for (const one of always) {
    if (!explicit.includes(one.path) || explicitWrites.includes(one.path)) continue;
    for (const need of paths) {
      if (need.mode !== "write") continue;
      const place = realPlace(need.path);
      if ((covers(place, one.path) || covers(one.path, place)) && !explicitWrites.some((root) => covers(one.path, root) && covers(root, place))) {
        refusals.push({ code: "closed", message: `${one.path} was opened for reading only; ${place} requires write access` });
      }
    }
  }

  return {
    cwd: given,
    request,
    paths: distinctNeeds(paths),
    net: distinctHosts(net),
    ...(listen === undefined ? {} : { listen }),
    ...(keychainRead === undefined ? {} : { keychainRead }),
    ...(unixSocketBind.size === 0 ? {} : { unixSocketBind: [...unixSocketBind.values()] }),
    closed,
    ...(closures.length === 0 ? {} : {
      closure: closures.map(({ closure }) => ({
        name: closure.leaves[0]?.name ?? "",
        profiles: [...closure.leaves.flatMap((leaf) => (leaf.name === undefined ? [] : [leaf.name])), ...closure.builtins.map((one) => one.name)],
      })),
    }),
    ...(exact.length === 0 ? {} : { exact }),
    ...(closedEnv.length === 0 ? {} : { closedEnv }),
    skipped,
    rules,
    refusals,
  };
}

/**
 * The files a probe names that exist, nearest first, as real paths. Only files: a directory of
 * that name is skipped, and a link counts by what it points at.
 */
function ancestorFiles(probe: AncestorProbe, home: string): string[] {
  const found: string[] = [];
  const start = realPlace(probe.from, home);
  const until = probe.until === undefined ? undefined : realPlace(probe.until, home);
  // A limit that does not hold the start is no limit to stop at: the walk then stays at the start.
  const stop = until === undefined ? undefined : start === until || start.startsWith(until.endsWith("/") ? until : `${until}/`) ? until : start;
  for (let dir = start; ; dir = dirname(dir)) {
    for (const name of probe.names) {
      const file = join(dir, name);
      try {
        if (statSync(file, { throwIfNoEntry: false })?.isFile()) found.push(realPlace(file, home));
      } catch {
        // A place that cannot be inspected is none the box can be promised.
      }
    }
    if (dir === stop || dirname(dir) === dir) return found;
  }
}

/** The needs with each path once, writable when any need writes it, from the first that named it. */
function distinctNeeds(needs: readonly PathNeed[]): PathNeed[] {
  const out = new Map<string, PathNeed>();
  for (const need of needs) {
    const before = out.get(need.path);
    if (before === undefined) out.set(need.path, need);
    else if (before.mode === "read" && need.mode === "write") out.set(need.path, need);
  }
  return [...out.values()];
}

function distinctHosts(hosts: readonly { host: string; from: Origin }[]): { host: string; from: Origin }[] {
  const seen = new Set<string>();
  return hosts.filter((one) => (seen.has(one.host) ? false : (seen.add(one.host), true)));
}

/** Read a small regular pointer without following links or waiting on special files. */
function gitPointer(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > 8192) throw new Error("invalid Git pointer");
    const buffer = Buffer.alloc(stat.size + 1);
    if (readSync(fd, buffer, 0, buffer.length, 0) !== stat.size) throw new Error("Git pointer changed");
    return buffer.toString("utf8", 0, stat.size);
  } finally {
    closeSync(fd);
  }
}

/** External metadata of a linked checkout. Only a host registration can add a path to the box. */
export function repositoryOf(
  dir: string,
  registered?: PlanInput["worktree"],
  authorized: readonly PathNeed[] = [],
  isClosed: (path: string) => boolean = () => false,
): PathNeed[] {
  const refuse = (why: string): never => {
    throw new BoxRefused([{ code: "not-granted", message: `Git metadata for ${dir}: ${why}` }]);
  };
  const requireOpen = (path: string, label: string) => {
    if (isClosed(path)) {
      throw new BoxRefused([{ code: "closed", message: `Git metadata for ${dir}: ${label} ${path} is closed. Choose a checkout whose Git metadata the box may read` }]);
    }
  };
  const checkDirectory = (path: string, label: string) => {
    requireOpen(path, label);
    const grant = authorized.find((need) => covers(need.path, path));
    if (grant === undefined) {
      return refuse(`${label} ${path} needs explicit read access. After verifying it, add ${JSON.stringify({ read: path })} to box.allow or box.only and authorize box.read@${placeTarget(path)} if required`);
    }
    // Check from the granted root down. A symlink cannot redirect inspection outside the grant.
    const directories = [path];
    for (let dir = path; dir !== grant.path;) {
      dir = dirname(dir);
      directories.push(dir);
    }
    return directories.reverse().every((dir) => lstatSync(dir).isDirectory());
  };
  for (let at = dir; ; at = dirname(at)) {
    const dot = join(at, ".git");
    let entry;
    try {
      entry = lstatSync(dot, { throwIfNoEntry: false });
    } catch {
      return refuse(`cannot inspect ${dot}`);
    }
    const expected = registered?.path === at ? registered : undefined;
    if (expected || entry) {
      if (entry?.isDirectory() && !expected) return [];
      const invalid = () => refuse(`cannot verify ${expected ? "registered checkout" : "checkout pointer"} at ${dot}. From the checkout, run git rev-parse --path-format=absolute --git-dir --git-common-dir`);
      if (!entry?.isFile() || entry.size > 8192) return invalid();
      try {
        if (!expected) requireOpen(dot, "checkout pointer");
        const name = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(gitPointer(dot))?.[1];
        if (!name || name.includes("\0")) return invalid();
        const pointed = resolve(at, name);
        if (!expected) {
          if (!checkDirectory(pointed, "checkout Git directory")) return invalid();
          const commonFile = join(pointed, "commondir");
          requireOpen(commonFile, "Git common directory pointer");
          if (lstatSync(commonFile, { throwIfNoEntry: false }) === undefined) return [];
          const name = /^([^\r\n\0]+)\r?\n?$/.exec(gitPointer(commonFile))?.[1];
          if (!name) return invalid();
          const common = resolve(pointed, name);
          if (!checkDirectory(common, "common Git directory")) return invalid();
          return [];
        }
        const { id, repo } = expected;
        if (!isAbsolute(repo) || basename(id) !== id || !id || id === "." || id === "..") return invalid();
        const common = join(repo, ".git");
        const admin = join(common, "worktrees", id);
        if (pointed !== admin || realPlace(admin) !== admin || !statSync(admin).isDirectory()) return invalid();
        const pointer = (file: string) => {
          return resolve(admin, gitPointer(join(admin, file)).trimEnd());
        };
        if (pointer("gitdir") !== dot || pointer("commondir") !== common) return invalid();
        const paths: PathNeed[] = [{ path: admin, mode: "write", from: "repository" }, { path: common, mode: "read", from: "repository" }];
        for (const part of ["objects", "refs", "logs"]) {
          const path = join(common, part);
          const stat = lstatSync(path, { throwIfNoEntry: false });
          if (stat && !stat.isDirectory()) return invalid();
          paths.push({ path, mode: "write", from: "repository" });
        }
        return paths;
      } catch (error) {
        if (error instanceof BoxRefused) throw error;
        return invalid();
      }
    }
    if (dirname(at) === at) return [];
  }
}

/** The places `toolchains` reads: the PATH, Homebrew, and the programs of every profile a box may ask for. */
function toolchains(env: Readonly<Record<string, string | undefined>>, home: string, names: readonly string[]): { path: string; program: boolean }[] {
  const dirs = [...(env["PATH"] ?? "").split(":"), ...homebrewPrefix(env)].filter((dir) => isAbsolute(dir));
  const out: { path: string; program: boolean }[] = [];
  const seen = new Set<string>();
  const add = (path: string, program: boolean) => {
    const real = program ? linkPlace(path, home) : realPlace(path, home);
    if (seen.has(real)) return;
    seen.add(real);
    out.push({ path: real, program });
  };
  for (const dir of dirs) if (exists(dir)) add(dir, false);
  for (const name of names) for (const path of programPaths(name, env)) add(path, true);
  return out;
}

function exists(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The spec a plan makes, with what the box is started with besides. */
export function planSpec(plan: BoxPlan, extra: { readonly env?: Readonly<Record<string, string>>; readonly sockets?: readonly string[] } = {}): BoxSpec {
  return boxSpec({
    cwd: plan.cwd,
    read: plan.paths.filter((need) => need.mode === "read").map((need) => need.path),
    write: plan.paths.filter((need) => need.mode === "write").map((need) => need.path),
    closed: [...new Set(plan.closed.map((one) => one.path))],
    net: plan.net.map((one) => one.host),
    ...(plan.listen === undefined ? {} : { listen: plan.listen }),
    ...(plan.keychainRead === undefined ? {} : { keychainRead: [...plan.keychainRead] }),
    // What steers a tool off a closed place yields to the launch's own value.
    env: { ...Object.fromEntries((plan.closedEnv ?? []).map((one) => [one.name, one.value])), ...extra.env },
    sockets: [...(extra.sockets ?? [])],
    unixSocketBind: (plan.unixSocketBind ?? []).map((grant) => grant.dir),
  });
}

/** The policy as a record holds it. */
export const BoxPolicySchema = z.object({
  write: z.array(z.string()),
  devices: z.array(z.string()),
  read: z.union([z.object({ only: z.array(z.string()) }), z.object({ except: z.array(z.string()) })]),
  net: z.array(z.string()),
  listen: LoopbackListenSchema.optional(),
  keychainRead: KeychainReadSchema,
  unixSocketBind: z.array(UnixSocketBindDirSchema).optional(),
});

/**
 * The manifest of a box, as it is recorded: the request with where each item came from, the paths
 * it resolved to and where each came from, what was closed and left out, the rules of the grant it
 * took, and the policy the sandbox reports it applies. The environment is its names, never a value.
 */
export const BoxManifestSchema = z.object({
  sandbox: z.string().min(1),
  /** The working directory of the box. */
  cwd: z.string().min(1),
  request: z.object({
    mode: z.enum(["allow", "only"]),
    items: z.array(z.object({ item: AccessItemSchema, from: z.enum(["host", "call"]) })),
  }),
  paths: z.array(z.object({ path: z.string(), mode: z.enum(["read", "write"]), from: z.string() })),
  net: z.array(z.object({ host: z.string(), from: z.string() })),
  listen: ListenNeedSchema.optional(),
  keychainRead: KeychainReadSchema,
  unixSocketBind: z.array(z.object({ dir: UnixSocketBindDirSchema, from: z.string() })).optional(),
  closed: z.array(z.object({ path: z.string(), from: z.string() })),
  /** What each profile asked for resolved to when the box was planned: the audit of what a grant by name gave. */
  closure: z.array(z.object({ name: z.string(), profiles: z.array(z.string()) })).optional(),
  skipped: z.array(z.object({ place: z.string(), from: z.string(), why: z.string() })),
  rules: z.array(z.string()),
  policy: BoxPolicySchema,
  env: z.array(EnvNameSchema),
});
export type BoxManifest = z.output<typeof BoxManifestSchema>;

/** The manifest of a box from its plan, the grant's rules it took, and what the sandbox reports. */
export function boxManifest(plan: BoxPlan, rules: readonly string[], made: SandboxManifest): BoxManifest {
  const policy: BoxPolicy = made.policy ?? { write: [], devices: [], read: { except: [] }, net: [] };
  return {
    sandbox: made.sandbox,
    cwd: plan.cwd,
    request: { mode: plan.request.mode, items: plan.request.items.map((one) => ({ item: one.item, from: one.from })) },
    ...(plan.keychainRead === undefined ? {} : { keychainRead: [...plan.keychainRead] }),
    paths: [...plan.paths],
    net: [...plan.net],
    ...(plan.listen === undefined ? {} : { listen: { ...plan.listen } }),
    ...(plan.unixSocketBind === undefined ? {} : { unixSocketBind: [...plan.unixSocketBind] }),
    closed: [...plan.closed],
    ...(plan.closure === undefined ? {} : { closure: plan.closure.map((one) => ({ name: one.name, profiles: [...one.profiles] })) }),
    skipped: [...plan.skipped],
    rules: [...rules],
    policy: {
      ...(policy.keychainRead === undefined ? {} : { keychainRead: [...policy.keychainRead] }),
      write: [...policy.write],
      devices: [...policy.devices],
      read: "only" in policy.read ? { only: [...policy.read.only] } : { except: [...policy.read.except] },
      net: [...policy.net],
      ...(policy.listen === undefined ? {} : { listen: { ...policy.listen } }),
      ...(policy.unixSocketBind === undefined ? {} : { unixSocketBind: [...policy.unixSocketBind] }),
    },
    env: Object.keys(made.env).map((name) => EnvNameSchema.parse(name)),
  };
}

/**
 * Admits a plan into a sandbox, or refuses it with every reason at once: what kept the plan from
 * being a box, each rule the grant lacks, and whatever the sandbox cannot hold. `held` answers, for
 * a rule the plan needs, the rule of the grant that covers it, or undefined.
 */
export function admit(
  plan: BoxPlan,
  sandbox: Sandbox,
  held: (rule: string) => string | undefined,
  extra: { readonly env?: Readonly<Record<string, string>>; readonly sockets?: readonly string[] } = {},
): { readonly spec: BoxSpec; readonly manifest: SandboxManifest; readonly rules: readonly string[] } {
  const reasons: BoxRefusal[] = [...plan.refusals];
  const used: string[] = [];
  for (const rule of plan.rules) {
    const by = held(rule);
    if (by === undefined) reasons.push({ code: "not-granted", message: `it is wider than the host's default and the grant has no ${rule}`, rule });
    else if (plan.exact?.includes(rule) === true && by !== rule) {
      reasons.push({ code: "not-granted", message: `${rule} is a sensitive profile: only that exact rule grants it, not ${by}`, rule });
    } else if (!used.includes(by)) used.push(by);
  }
  const spec = planSpec(plan, extra);
  for (const socket of spec.sockets) {
    const place = placeOf(socket, plan.cwd, homedir());
    if (plan.closed.some((one) => covers(one.path, place))) reasons.push({ code: "closed", message: `socket ${socket} lies in a closed directory` });
  }
  let manifest: SandboxManifest | undefined;
  try {
    manifest = sandbox.manifest(spec);
    const listener = listenRefusal(spec, manifest);
    if (listener !== undefined) reasons.push(listener);
    const keychain = keychainReadRefusal(spec, manifest);
    if (keychain !== undefined) reasons.push(keychain);
    reasons.push(...socketBindRefusals(spec, manifest));
  } catch (error) {
    if (!(error instanceof BoxRefused)) throw error;
    reasons.push(...error.reasons);
  }
  if (reasons.length > 0 || manifest === undefined) throw new BoxRefused(reasons, sandbox.name);
  return { spec, manifest, rules: used };
}
