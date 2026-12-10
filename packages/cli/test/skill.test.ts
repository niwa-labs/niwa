// Unit tests for multi-skill CLI discovery and plugin-aware selection in `@niwa-labs/cli`.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SKILL_NAME, installedText, listShippedSkills, runSkill, skillFile, skillText } from "../src/index.ts";
import type { SkillKind } from "../src/index.ts";

const TEST_KINDS: readonly SkillKind[] = [
  { kind: "alpha", roots: { user: (home) => join(home, ".alpha", "skills"), project: ".alpha/skills" } },
  { kind: "beta", roots: { user: (home) => join(home, ".shared", "skills"), project: ".shared/skills" } },
  { kind: "gamma", roots: { user: (home) => join(home, ".shared", "skills"), project: ".shared/skills" } },
];

let home = "";
let cwd = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "niwa-cli-skill-home-"));
  cwd = mkdtempSync(join(tmpdir(), "niwa-cli-skill-cwd-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

test("listShippedSkills places base niwa first and skillText rejects unknown names", () => {
  const shipped = listShippedSkills();
  expect(shipped[0]).toBe(SKILL_NAME);
  expect(shipped).toContain("niwa-workflows");
  expect(() => skillText("does-not-exist")).toThrow('unknown skill "does-not-exist"');
});

test("runSkill handles --skill=<list>, deduplicates roots and names, and uninstalls cleanly", () => {
  const res = runSkill(
    ["install", "--harness", "beta,gamma", "--skill=niwa-workflows,niwa,niwa-workflows"],
    { home, cwd },
    TEST_KINDS,
  );
  expect(res.code).toBe(0);
  const root = join(home, ".shared", "skills");
  expect(res.output.split("\n")).toEqual([skillFile(root, "niwa-workflows"), skillFile(root, "niwa")]);
  expect(readFileSync(skillFile(root, "niwa-workflows"), "utf8")).toBe(installedText("niwa-workflows"));

  const removed = runSkill(["uninstall", "--harness", "beta"], { home, cwd }, TEST_KINDS);
  expect(removed.code).toBe(0);
  expect(removed.output.split("\n")).toEqual([
    `removed ${skillFile(root, "niwa")}`,
    `removed ${skillFile(root, "niwa-workflows")}`,
  ]);
  expect(existsSync(skillFile(root, "niwa"))).toBe(false);
  expect(existsSync(skillFile(root, "niwa-workflows"))).toBe(false);
});
