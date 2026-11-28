// Ancestor probes: files a program looks for up the tree, granted when they exist.
//
// What it proves:
//   1. each existing file a probe names, from `from` up to the root (or `until`), is read as a file
//   2. a directory of that name, and a name that is not there, are skipped: only files are opened
//   3. a file a path of the box already covers is not granted twice
//   4. a file in a closed place is left out and said so; the origin of a grant names the probe

import { afterAll, beforeAll, expect, test } from "bun:test";

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeResolution, sandbox } from "@niwa-labs/sandbox";

let root = "";
const at = (...parts: string[]) => join(root, ...parts);

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "niwa-probes-")));
  // root/package.json, root/a/package.json, root/a/b/package.json (a directory), root/a/b/home/package.json
  mkdirSync(at("a", "b", "home"), { recursive: true });
  mkdirSync(at("a", "b", "package.json"));
  mkdirSync(at("work"));
  writeFileSync(at("package.json"), "{}");
  writeFileSync(at("a", "package.json"), "{}");
  writeFileSync(at("a", "b", "home", "package.json"), "{}");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

function planOf(profile: Parameters<ReturnType<typeof sandbox>["install"]>[1], options: Parameters<typeof sandbox>[0] = {}) {
  const host = sandbox(options);
  host.install("tool", profile);
  return host.plan({ cwd: at("work"), defaults: { allow: [] }, owner: "tool", network: false });
}

const probed = (plan: { paths: readonly { path: string; from: string }[] }) =>
  plan.paths.filter((need) => need.from === "probe:harness:tool").map((need) => need.path);

test("each existing file up the tree is read as a file; directories and missing names are skipped", () => {
  const plan = planOf({ read: [at("a", "b", "home")], probes: [{ from: at("a", "b", "home"), names: ["package.json", "node_modules"] }] });
  // home/package.json lies in a path the box has; a/b/package.json is a directory.
  expect(probed(plan).slice(0, 2)).toEqual([at("a", "package.json"), at("package.json")]);
  expect(probed(plan)).not.toContain(at("a", "b", "package.json"));
  expect(probed(plan)).not.toContain(at("a", "b", "home", "package.json"));
  expect(plan.paths.every((need) => need.from !== "probe:harness:tool" || need.mode === "read")).toBe(true);
});

test("`until` is the last directory looked in", () => {
  const plan = planOf({ probes: [{ from: at("a", "b", "home"), names: ["package.json"], until: at("a") }] });
  expect(probed(plan)).toEqual([at("a", "b", "home", "package.json"), at("a", "package.json")]);
});

test("a file in a closed place is left out, with the reason", () => {
  const plan = planOf({ probes: [nodeResolution(at("a", "b", "home"))] }, { closed: [at("a")] });
  expect(probed(plan)).toContain(at("package.json"));
  expect(probed(plan)).not.toContain(at("a", "b", "home", "package.json"));
  expect(plan.skipped).toContainEqual({ place: at("a", "package.json"), from: "probe:harness:tool", why: `it lies in ${at("a")}, which is closed` });
  expect(probed(plan)).not.toContain(at("a", "package.json"));
});
