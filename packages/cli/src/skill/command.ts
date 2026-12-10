/**
 * command.ts — `niwa skill`: print, list, and install the skills niwa ships for agents.
 *
 * The skills are files of niwa's own, so printing and explicit `--skill` installs work with no
 * host up. When a host is reachable, `niwa skill list` marks active plugin skills as enabled and
 * `niwa skill install` without `--skill` installs the base `niwa` skill plus every shipped skill
 * declared by active plugins.
 *
 *     niwa skill                                  print the base "niwa" skill
 *     niwa skill <name>                           print a named shipped skill
 *     niwa skill list                             list shipped skills (and enabled status if host is up)
 *     niwa skill install --harness <kind>[,...]|all [--project [<dir>]] [--skill <name>[,...]|all] [--dry-run] [--force]
 *     niwa skill status [--harness ...] [--project [<dir>]] [--skill <name>[,...]|all]
 *     niwa skill uninstall --harness ... [--project [<dir>]] [--skill <name>[,...]|all] [--dry-run] [--force]
 *
 * Kinds that read the same directory give one file per skill: the paths are deduplicated.
 */

import { resolve } from "node:path";

import {
  SKILL_NAME,
  installSkill,
  listShippedSkills,
  skillFile,
  skillText,
  stateOf,
  uninstallSkill,
} from "./install.ts";
import type { CliResult } from "../index.ts";

export const SKILL_USAGE =
  "niwa skill [<name>|list|install|status|uninstall] --harness <kind>[,<kind>...]|all [--project [<dir>]] [--skill <name>[,...]|all] [--dry-run] [--force]";

/** The directories of skills a kind reads: the user's (given the home of the user), and the project's (relative to the project). */
export interface SkillRoots {
  readonly user: (home: string) => string;
  readonly project: string;
}

/** A kind of harness that reads skills, and where. */
export interface SkillKind {
  readonly kind: string;
  readonly roots: SkillRoots;
}

/** Where a run of the command is: the home of the user and the working directory. */
export interface SkillContext {
  readonly home: string;
  readonly cwd: string;
}

/** Optional host plugin discovery passed by the CLI entry point for plugin-aware skill selection. */
export interface RunSkillOptions {
  /** Skill names declared by active plugins on the running host. */
  readonly enabledSkills?: readonly string[];
  /** Whether the host was reachable when resolving active plugin skills. */
  readonly hostReachable?: boolean;
}

interface Options {
  readonly kinds: readonly string[] | undefined;
  readonly skills: readonly string[] | undefined;
  readonly project: string | undefined;
  readonly dryRun: boolean;
  readonly force: boolean;
}

/** One skill file under one deduplicated skills root, with the kinds that read it. */
interface Target {
  readonly skill: string;
  readonly file: string;
  readonly kinds: string[];
}

/** Run `niwa skill ...`: `args` is what follows the word `skill`, `kinds` the kinds that read skills. */
export function runSkill(
  args: readonly string[],
  context: SkillContext,
  kinds: readonly SkillKind[],
  runtime?: RunSkillOptions,
): CliResult {
  const [sub, ...rest] = args;
  const shipped = listShippedSkills();
  if (sub === undefined) return { output: skillText(SKILL_NAME).trimEnd(), code: 0 };
  if (sub === "list") {
    if (rest.length > 0) {
      return fail(`unexpected argument "${String(rest[0])}"; usage: ${SKILL_USAGE}`);
    }
    return listSkills(shipped, runtime);
  }
  if (sub !== "install" && sub !== "status" && sub !== "uninstall") {
    if (shipped.includes(sub)) {
      if (rest.length > 0) {
        return fail(`unexpected argument "${String(rest[0])}"; usage: ${SKILL_USAGE}`);
      }
      return { output: skillText(sub).trimEnd(), code: 0 };
    }
    return fail(`there is no "niwa skill ${sub}"; usage: ${SKILL_USAGE}`);
  }
  try {
    const options = optionsOf(rest, context, kinds, shipped);
    if (options.kinds === undefined && sub !== "status") {
      return fail(`niwa skill ${sub} needs --harness <kind>[,<kind>...]|all; kinds: ${knownKinds(kinds)}`);
    }
    if (sub === "status") {
      const selected = options.skills ?? shipped;
      return status(targetsOf(selected, options, context, kinds));
    }
    if (sub === "install") {
      const { selected, offlineNote } = installSelection(options.skills, shipped, runtime);
      return install(targetsOf(selected, options, context, kinds), options, offlineNote);
    }
    if (options.skills !== undefined) {
      return uninstall(targetsOf(options.skills, options, context, kinds), options);
    }
    const allTargets = targetsOf(shipped, options, context, kinds);
    const present = allTargets.filter((target) => stateOf(target.file, target.skill) !== "absent");
    if (present.length > 0) return uninstall(present, options);
    return uninstall(targetsOf([SKILL_NAME], options, context, kinds), options);
  } catch (error) {
    if (error instanceof SkillUsageError) return fail(error.message);
    throw error;
  }
}

class SkillUsageError extends Error {
  override name = "SkillUsageError";
}

function fail(message: string): CliResult {
  return { output: message, code: 1 };
}

function knownKinds(kinds: readonly SkillKind[]): string {
  return kinds.map((entry) => entry.kind).join(", ");
}

function listSkills(shipped: readonly string[], runtime?: RunSkillOptions): CliResult {
  if (runtime?.hostReachable === true) {
    const enabled = new Set<string>([
      SKILL_NAME,
      ...(runtime.enabledSkills ?? []).filter((name) => shipped.includes(name)),
    ]);
    const lines = shipped.map((name) => `${name} (${enabled.has(name) ? "enabled" : "available"})`);
    return { output: lines.join("\n"), code: 0 };
  }
  const lines = shipped.map((name) => `${name} (${name === SKILL_NAME ? "base" : "available"})`);
  if (runtime?.hostReachable === false) {
    lines.push("note: host not running; start host to detect plugin-enabled skills");
  }
  return { output: lines.join("\n"), code: 0 };
}

function installSelection(
  explicit: readonly string[] | undefined,
  shipped: readonly string[],
  runtime?: RunSkillOptions,
): { readonly selected: readonly string[]; readonly offlineNote: boolean } {
  if (explicit !== undefined) return { selected: explicit, offlineNote: false };
  if (runtime?.hostReachable === true) {
    const enabled = new Set<string>([
      SKILL_NAME,
      ...(runtime.enabledSkills ?? []).filter((name) => shipped.includes(name)),
    ]);
    return {
      selected: shipped.filter((name) => enabled.has(name)),
      offlineNote: false,
    };
  }
  return {
    selected: shipped.includes(SKILL_NAME) ? [SKILL_NAME] : [],
    offlineNote: runtime?.hostReachable === false && shipped.length > 1,
  };
}

function optionsOf(
  args: readonly string[],
  context: SkillContext,
  known: readonly SkillKind[],
  shipped: readonly string[],
): Options {
  let kinds: string[] | undefined;
  let skills: string[] | undefined;
  let project: string | undefined;
  let dryRun = false;
  let force = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--harness") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) throw new SkillUsageError("--harness needs a kind, a list of kinds, or all");
      index += 1;
      kinds = kindsOf(value, known);
    } else if (argument === "--skill") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new SkillUsageError("--skill needs a skill name, a list of names, or all");
      }
      index += 1;
      skills = skillsOf(value, shipped);
    } else if (argument?.startsWith("--skill=")) {
      skills = skillsOf(argument.slice("--skill=".length), shipped);
    } else if (argument === "--project") {
      const value = args[index + 1];
      if (value !== undefined && !value.startsWith("--")) {
        index += 1;
        project = resolve(context.cwd, value);
      } else {
        project = context.cwd;
      }
    } else if (argument === "--dry-run") {
      dryRun = true;
    } else if (argument === "--force") {
      force = true;
    } else {
      throw new SkillUsageError(`unexpected argument "${String(argument)}"; usage: ${SKILL_USAGE}`);
    }
  }
  return { kinds, skills, project, dryRun, force };
}

/** The kinds a `--harness` value names: `all`, or a list; one that reads no skills is refused. */
function kindsOf(value: string, known: readonly SkillKind[]): string[] {
  const named = value.split(",").map((kind) => kind.trim()).filter((kind) => kind !== "");
  if (named.length === 0) throw new SkillUsageError("--harness needs a kind, a list of kinds, or all");
  if (named.includes("all")) return known.map((entry) => entry.kind);
  for (const kind of named) {
    if (!known.some((entry) => entry.kind === kind)) {
      throw new SkillUsageError(
        `no skill root is declared for the harness kind "${kind}"; kinds with one: ${knownKinds(known)}. ` +
          `Paste the output of "niwa skill" into its instructions instead.`,
      );
    }
  }
  return named;
}

/** The skills a `--skill` value names: `all`, or a deduplicated list of shipped skill names. */
function skillsOf(value: string, shipped: readonly string[]): string[] {
  const named = value.split(",").map((name) => name.trim()).filter((name) => name !== "");
  if (named.length === 0) throw new SkillUsageError("--skill needs a skill name, a list of names, or all");
  if (named.includes("all")) return [...shipped];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const name of named) {
    if (!shipped.includes(name)) {
      throw new SkillUsageError(`unknown skill "${name}"; available skills: ${shipped.join(", ")}`);
    }
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

/** The files the options name, one per (skill, deduplicated directory), with the kinds that read it. */
function targetsOf(
  skills: readonly string[],
  options: Options,
  context: SkillContext,
  known: readonly SkillKind[],
): Target[] {
  const wanted = options.kinds ?? known.map((entry) => entry.kind);
  const byRoot = new Map<string, string[]>();
  for (const entry of known) {
    if (!wanted.includes(entry.kind)) continue;
    const root = options.project === undefined ? entry.roots.user(context.home) : resolve(options.project, entry.roots.project);
    const existing = byRoot.get(root);
    if (existing === undefined) byRoot.set(root, [entry.kind]);
    else existing.push(entry.kind);
  }
  const targets: Target[] = [];
  for (const skill of skills) {
    for (const [root, rootKinds] of byRoot) {
      targets.push({ skill, file: skillFile(root, skill), kinds: rootKinds });
    }
  }
  return targets;
}

function status(targets: readonly Target[]): CliResult {
  const lines = targets.map((target) => `${stateOf(target.file, target.skill)} ${target.file} (${target.kinds.join(", ")})`);
  return { output: lines.join("\n"), code: 0 };
}

function install(targets: readonly Target[], options: Options, offlineNote: boolean): CliResult {
  let code = 0;
  const lines = targets.map((target) => {
    const outcome = installSkill(target.file, options, target.skill);
    if (outcome === "skipped") {
      code = 1;
      return `skipped ${target.file}: edited by hand; --force overwrites it`;
    }
    if (outcome === "unchanged") return `unchanged ${target.file}`;
    return options.dryRun ? `would write ${target.file}` : target.file;
  });
  if (offlineNote) {
    lines.push(
      `note: host not running; installed base "${SKILL_NAME}" skill only (pass --skill all or start host for plugin skills)`,
    );
  }
  return { output: lines.join("\n"), code };
}

function uninstall(targets: readonly Target[], options: Options): CliResult {
  let code = 0;
  const lines = targets.map((target) => {
    const outcome = uninstallSkill(target.file, options, target.skill);
    if (outcome === "skipped") {
      code = 1;
      return `skipped ${target.file}: edited by hand; --force removes it`;
    }
    if (outcome === "absent") return `absent ${target.file}`;
    return `${options.dryRun ? "would remove" : "removed"} ${target.file}`;
  });
  return { output: lines.join("\n"), code };
}
