// Profiles that use profiles: the closure a box takes, and where each path of it came from.
//
// What it proves:
//   1. `use` expands recursively, each path with its chain of origin (`profile:coder › npm`)
//   2. a cycle is refused naming it, an unknown name is refused naming who used it
//   3. what a leaf writes stays closed to a box that takes none of the profiles that use it; a box that
//      takes the role finds the leaves open
//   4. the grant asks for the profile requested, once, and not for its closure; a default naming
//      the role makes its leaves free to ask for
//   5. `project` and `toolchains` may be used: same semantics, with the chain as origin
//   6. an installation's profile uses the catalog's, and its origin is the installation's chain
//   7. a role over the project, the toolchains and catalog tools takes each leaf

import { afterAll, beforeAll, expect, test } from "bun:test";

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveProfile, sandbox } from "@niwa-labs/sandbox";
import { catalog } from "@niwa-labs/sandbox/profiles";

let root = "";
let savedPath: string | undefined;
const at = (...parts: string[]) => join(root, ...parts);

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "niwa-use-")));
  savedPath = process.env["PATH"];
  mkdirSync(at("bin"));
  mkdirSync(at("work"));
  process.env["PATH"] = at("bin");
});

afterAll(() => {
  process.env["PATH"] = savedPath;
  rmSync(root, { recursive: true, force: true });
});

const base = () => ({ cwd: at("work"), defaults: { allow: [] }, network: false }) as const;

/** A host with a role over two tools that share a runtime. */
function host() {
  return sandbox({
    profiles: {
      runtime: { read: [at("runtime")] },
      build: { use: ["runtime"], write: [at("build-cache")] },
      lint: { use: ["runtime"], write: [at("lint-cache")] },
      dev: { use: ["build", "lint"], read: [at("dev.conf")] },
      ring1: { use: ["ring2"] },
      ring2: { use: ["ring3"] },
      ring3: { use: ["ring1"] },
      lost: { use: ["nowhere"] },
      self: { use: ["self"] },
    },
  });
}

test("use expands recursively and each path records the chain it came by", () => {
  const plan = host().plan({ ...base(), request: { allow: ["dev"] } });
  expect(plan.refusals).toEqual([]);
  expect(plan.paths).toContainEqual({ path: at("dev.conf"), mode: "read", from: "profile:dev" });
  expect(plan.paths).toContainEqual({ path: at("build-cache"), mode: "write", from: "profile:dev › build" });
  expect(plan.paths).toContainEqual({ path: at("lint-cache"), mode: "write", from: "profile:dev › lint" });
  // The runtime is reached twice; the first chain names it.
  expect(plan.paths).toContainEqual({ path: at("runtime"), mode: "read", from: "profile:dev › build › runtime" });
  expect(plan.paths.filter((need) => need.path === at("runtime"))).toHaveLength(1);
});

test("a cycle is refused naming it, and an unknown name names who used it", () => {
  const cycle = host().plan({ ...base(), request: { allow: ["ring1"] } });
  expect(cycle.refusals.map((one) => one.code)).toEqual(["profile-cycle"]);
  expect(cycle.refusals[0]?.message).toBe("profile cycle: ring1 › ring2 › ring3 › ring1");
  expect(host().plan({ ...base(), request: { allow: ["self"] } }).refusals[0]?.message).toBe("profile cycle: self › self");
  const lost = host().plan({ ...base(), request: { allow: ["lost"] } });
  expect(lost.refusals.map((one) => one.code)).toEqual(["unknown-profile"]);
  expect(lost.refusals[0]?.message).toContain("profile:lost uses nowhere, which is no profile");
});

test("what a leaf writes stays closed to a box that takes none of its profiles, and open to the one that takes the role", () => {
  const made = host();
  const without = made.plan({ ...base() });
  expect(without.closed).toContainEqual({ path: at("build-cache"), from: "profile:build" });
  expect(without.closed).toContainEqual({ path: at("lint-cache"), from: "profile:lint" });
  const leaf = made.plan({ ...base(), request: { allow: ["build"] } });
  expect(leaf.closed.some((one) => one.path === at("build-cache"))).toBe(false);
  expect(leaf.closed).toContainEqual({ path: at("lint-cache"), from: "profile:lint" });
  const role = made.plan({ ...base(), request: { allow: ["dev"] } });
  expect(role.closed.some((one) => [at("build-cache"), at("lint-cache"), at("dev.conf")].includes(one.path))).toBe(false);
  // Asking for a leaf's place by path is refused as before when the box takes no profile of it.
  const path = made.plan({ ...base(), request: { allow: [{ read: at("lint-cache") }] } });
  expect(path.refusals.map((one) => one.code)).toEqual(["closed"]);
});

test("the grant asks for the profile requested and not for its closure", () => {
  const made = host();
  expect(made.plan({ ...base(), request: { allow: ["dev"] } }).rules).toEqual(["box.use@dev"]);
  // A default that names the role makes everything it uses free to ask for, and the role itself.
  const given = { ...base(), defaults: { allow: ["dev"] } } as const;
  expect(made.plan({ ...given, request: { allow: ["build", "runtime"] } }).rules).toEqual([]);
  expect(made.plan({ ...given, request: { allow: ["dev"] } }).rules).toEqual([]);
  expect(made.plan({ ...given, request: { allow: ["ring1"] } }).rules).toEqual(["box.use@ring1"]);
  // A default of a leaf does not give the role.
  expect(made.plan({ ...base(), defaults: { allow: ["build"] }, request: { allow: ["dev"] } }).rules).toEqual(["box.use@dev"]);
});

test("project and toolchains may be used, with the chain as origin", () => {
  mkdirSync(at("lib"), { recursive: true });
  const made = sandbox({ profiles: { role: { use: ["project", "toolchains"] } } });
  const plan = made.plan({ ...base(), request: { allow: ["role"] } });
  expect(plan.paths).toContainEqual({ path: at("work"), mode: "write", from: "profile:role › project" });
  expect(plan.paths).toContainEqual({ path: at("bin"), mode: "read", from: "profile:role › toolchains" });
  expect(plan.rules).toEqual(["box.use@role"]);
  const none = made.plan({ ...base(), noProject: "nobody chose it", request: { allow: ["role"] } });
  expect(none.skipped).toContainEqual({ place: at("work"), from: "profile:role › project", why: "nobody chose it" });
  // The toolchains used by a role open the reads of the catalog like the item does.
  expect(made.plan({ ...base(), request: { allow: ["role"] } }).closed.some((one) => one.from === "profile:git" && one.path.endsWith(".gitconfig"))).toBe(false);
  const direct = made.plan({ ...base(), request: { allow: ["toolchains"] } });
  expect(direct.paths).toContainEqual({ path: at("bin"), mode: "read", from: "toolchains" });
});

test("an installation's profile uses the catalog's and records its chain", () => {
  const made = sandbox({ profiles: { runtime: { read: [at("runtime")], write: [at("runtime-cache")] } } });
  made.install("agent", { use: ["runtime"], write: [at("agent-home")] });
  const plan = made.plan({ ...base(), owner: "agent" });
  expect(plan.paths).toContainEqual({ path: at("agent-home"), mode: "write", from: "harness:agent" });
  expect(plan.paths).toContainEqual({ path: at("runtime-cache"), mode: "write", from: "harness:agent › runtime" });
  const other = made.plan({ ...base() });
  expect(other.closed).toContainEqual({ path: at("agent-home"), from: "harness:agent" });
  expect(other.closed).toContainEqual({ path: at("runtime-cache"), from: "profile:runtime" });
  made.install("lost", { use: ["nowhere"] });
  expect(made.plan({ ...base(), owner: "lost" }).refusals[0]?.message).toContain("harness:lost uses nowhere");
});

test("a role composed of the project, the toolchains and catalog tools takes each leaf and leaves the others closed", () => {
  const made = sandbox({ profiles: { role: { use: ["project", "toolchains", "git", "npm", "bun"] } } });
  const plan = made.plan({ ...base(), request: { allow: ["role"] } });
  expect(plan.refusals).toEqual([]);
  expect(plan.paths).toContainEqual({ path: at("work"), mode: "write", from: "profile:role › project" });
  const writers = plan.paths.filter((need) => need.mode === "write" && need.from.startsWith("profile:role › ")).map((need) => need.from.split(" › ")[1]);
  expect(new Set(writers)).toEqual(new Set(["project", "npm", "bun"]));
  // npm runs on node: it uses the profile instead of naming the runtime's paths.
  expect(resolveProfile(catalog.npm, "npm", { home: "/home/u", env: {} }).use).toEqual(["node"]);
  expect(plan.closed.some((one) => one.from === "profile:cargo")).toBe(true);
  expect(plan.closed.some((one) => one.from === "profile:uv")).toBe(true);
  expect(plan.closed.some((one) => one.from === "profile:npm" || one.from === "profile:git")).toBe(false);
  expect(plan.rules).toEqual(["box.use@role"]);
});

test("a host cannot name a profile after a built-in item", () => {
  for (const name of ["project", "toolchains", "harness-x", "mcp-x"]) {
    const made = sandbox({ profiles: { [name]: { write: [at("x")] } } });
    expect(made.names()).not.toContain(name);
    expect(made.warnings()[0]).toContain(`the host profile ${name} is left out`);
    // The host still starts, and every plan says what was left out.
    expect(made.plan({ ...base() }).skipped[0]).toMatchObject({ from: "host", place: "profiles" });
  }
});
