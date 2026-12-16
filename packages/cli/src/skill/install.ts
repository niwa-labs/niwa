/**
 * The skills niwa ships for the agents that use it: discovery, text, stamping, and disk operations.
 *
 * The canonical skill files live in repo-root `skills/<name>/SKILL.md`. A file niwa installs ends
 * with a stamp line, `<!-- niwa skill <version> <sha> -->`, where the sha is that of the text
 * above it. The stamp says whether a file on disk is niwa's current text, an older text of niwa's,
 * or something a person edited: niwa overwrites the first two and leaves the third alone unless it
 * is forced.
 *
 * This module knows nothing of harnesses: it is given the directories of skills.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The version of the package these skills ship in: read from the `package.json` that sits two
 * directories above this file, by path, so the skill depends on no import of it.
 */
function versionOfPackage(): string {
  for (let dir = dirname(fileURLToPath(import.meta.url)); ; dir = dirname(dir)) {
    const candidate = join(dir, "package.json");
    if (existsSync(candidate)) {
      const manifest: unknown = JSON.parse(readFileSync(candidate, "utf8"));
      const version = manifest !== null && typeof manifest === "object" ? (manifest as { version?: unknown }).version : undefined;
      if (typeof version === "string" && version.length > 0) return version;
    }
    if (dirname(dir) === dir) break;
  }
  throw new Error("package.json has no version: the skill cannot be stamped");
}

const VERSION = versionOfPackage();
const SKILLS_DIR = fileURLToPath(new URL("../../../../skills/", import.meta.url));

/** The name of the base skill: its directory under a skills root. */
export const SKILL_NAME = "niwa";

/** Every shipped skill under repo-root `skills/`, sorted with `"niwa"` first. */
export function listShippedSkills(): readonly string[] {
  if (!existsSync(SKILLS_DIR)) return [];
  return readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(SKILLS_DIR, entry.name, "SKILL.md")))
    .map((entry) => entry.name)
    .sort((a, b) => {
      if (a === SKILL_NAME && b !== SKILL_NAME) return -1;
      if (b === SKILL_NAME && a !== SKILL_NAME) return 1;
      return a < b ? -1 : a > b ? 1 : 0;
    });
}

/** The text of a shipped skill, as it ships: one trailing newline. */
export function skillText(name: string = SKILL_NAME): string {
  const shipped = listShippedSkills();
  if (!shipped.includes(name)) {
    throw new Error(`unknown skill "${name}"; available skills: ${shipped.join(", ")}`);
  }
  const text = readFileSync(join(SKILLS_DIR, name, "SKILL.md"), "utf8");
  return `${text.trimEnd()}\n`;
}

/** The stamp of a text: the version of niwa and a short hash of the text. */
function stampOf(text: string): string {
  return `<!-- niwa skill ${VERSION} ${shaOf(text)} -->`;
}

function shaOf(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** The file niwa installs for a skill: the text, then its stamp as the last line. */
export function installedText(name: string = SKILL_NAME): string {
  const text = skillText(name);
  return `${text}${stampOf(text)}\n`;
}

/** The file of a skill under a skills root. */
export function skillFile(root: string, name: string = SKILL_NAME): string {
  return join(root, name, "SKILL.md");
}

/**
 * How a skill file stands.
 *
 * - `absent`: there is no file;
 * - `current`: niwa's own, of the text this niwa ships;
 * - `stale`: niwa's own, of another text (an older niwa);
 * - `modified`: not as niwa wrote it: edited by hand, or never niwa's (no stamp, or a stamp that
 *   does not match the text above it).
 */
export type SkillState = "absent" | "current" | "stale" | "modified";

const STAMP = /^<!-- niwa skill (\S+) ([0-9a-f]{16}) -->$/;

/** How the file at `path` stands compared to the shipped skill `name`. */
export function stateOf(path: string, name: string = SKILL_NAME): SkillState {
  if (!existsSync(path)) return "absent";
  const content = readFileSync(path, "utf8").trimEnd();
  const cut = content.lastIndexOf("\n");
  const match = STAMP.exec(content.slice(cut + 1));
  if (match === null || cut === -1) return "modified";
  const text = `${content.slice(0, cut).trimEnd()}\n`;
  if (shaOf(text) !== match[2]) return "modified";
  return content === installedText(name).trimEnd() ? "current" : "stale";
}

/** What putting the skill at a path did, or would do. */
export type InstallOutcome = "written" | "unchanged" | "skipped";

/**
 * Put the skill at `path`: an absent or niwa's own file is written (a current one is left as it
 * is), an edited one is written only when forced. With `dryRun` nothing is touched.
 */
export function installSkill(
  path: string,
  opts: { force: boolean; dryRun: boolean },
  name: string = SKILL_NAME,
): InstallOutcome {
  const state = stateOf(path, name);
  if (state === "current") return "unchanged";
  if (state === "modified" && !opts.force) return "skipped";
  if (!opts.dryRun) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, installedText(name));
  }
  return "written";
}

/** What taking the skill away at a path did, or would do. */
export type UninstallOutcome = "removed" | "absent" | "skipped";

/**
 * Take the skill away at `path`, and its directory when that is then empty. An edited file goes
 * only when forced.
 */
export function uninstallSkill(
  path: string,
  opts: { force: boolean; dryRun: boolean },
  name: string = SKILL_NAME,
): UninstallOutcome {
  const state = stateOf(path, name);
  if (state === "absent") return "absent";
  if (state === "modified" && !opts.force) return "skipped";
  if (!opts.dryRun) {
    rmSync(path);
    try {
      rmdirSync(dirname(path));
    } catch {
      // The directory holds something else: it is not niwa's to remove.
    }
  }
  return "removed";
}
