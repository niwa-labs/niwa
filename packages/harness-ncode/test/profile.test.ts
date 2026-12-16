// The profile of an ncode installation, and the proof of it.
//
// Offline: the profile is the program, the runtime it runs on and the active profile directory
// (`<NCODE_HOME || ~/.ncode>/profiles/<profile || default>`), never the parent root or sibling
// profiles. Live (NIWA_LIVE=1, nono and an ncode on this machine): a session runs one turn in a
// nono box closed to reading, with nothing but that profile. NCODE_BIN overrides the launcher and
// NCODE_PROFILE selects the account (default astrum). MCODE_MODEL and MCODE_NET select the model
// and hosts.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";

import { profileConformance } from "@niwa-labs/harness";
import { BoxRefused, boxSpec, nono, resolveProfile, sandbox } from "@niwa-labs/sandbox";
import { live } from "@niwa-labs/testing";

import { NCODE_API_HOSTS, ncodeKind } from "../src/index.ts";

const covers = (root: string, path: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

function makeFakeNode(root: string, name = "runtime"): string {
  const dir = join(root, name);
  const node = join(dir, "bin", "node");
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "include", "node"), { recursive: true });
  writeFileSync(join(dir, "include", "node", "node_version.h"), "");
  writeFileSync(node, "#!/bin/sh\n", { mode: 0o755 });
  return node;
}

function makeSqliteDeps(modulesDir: string): string[] {
  return ["better-sqlite3", "bindings", "file-uri-to-path"].map((name) => {
    const pkg = join(modulesDir, name);
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name }));
    return pkg;
  });
}

test("ncodeKind declares a verified profile and standard MiniMax API and OAuth hosts", () => {
  expect(ncodeKind.profile.status).toBe("verified");
  const plain = ncodeKind.bind({ id: "ncode-default", home: "/srv/ncode" });
  expect(resolveProfile(plain.profile!, "ncode-default", { home: "/home/u", env: { PATH: "/absent" } }).net).toEqual([...NCODE_API_HOSTS]);

  const extended = ncodeKind.bind({ id: "ncode-ext", home: "/srv/ncode", net: ["agent.minimax.io", "llm.internal"] });
  expect(resolveProfile(extended.profile!, "ncode-ext", { home: "/home/u", env: { PATH: "/absent" } }).net).toEqual([
    ...NCODE_API_HOSTS,
    "llm.internal",
  ]);

  const replaced = ncodeKind.bind({ id: "ncode-proxy", home: "/srv/ncode", boxProfile: { net: ["llm.internal"] } });
  expect(resolveProfile(replaced.profile!, "ncode-proxy", { home: "/home/u", env: { PATH: "/absent" } }).net).toEqual(["llm.internal"]);
});

test("a versioned ncode launcher reads only its current package and pinned Node", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ncode-install-")));
  try {
    const prefix = join(root, "store");
    const alias = join(root, "active");
    const revision = "a".repeat(40);
    const relative = join("installs", "ncode", revision, "lib", "node_modules", "@niwa-labs", "ncode");
    const pkg = join(alias, relative);
    const node = makeFakeNode(root);
    const launcher = join(alias, "bin", "ncode");
    mkdirSync(join(prefix, "bin"), { recursive: true });
    symlinkSync(prefix, alias);
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@niwa-labs/ncode", bin: { ncode: "cli.js" } }));
    writeFileSync(join(pkg, "release.json"), JSON.stringify({ revision }));
    writeFileSync(join(pkg, "cli.js"), "");
    writeFileSync(launcher, `#!/bin/sh\nexport NCODE_BUILD_ID=${revision}\nexec ${node} ${pkg}/cli.js "$@"\n`, { mode: 0o755 });
    const instance = ncodeKind.bind({ id: "ncode-flash", profile: "astrum", control: { binary: launcher } });
    const resolved = () => resolveProfile(instance.profile!, "ncode-flash", { home: root, env: { PATH: "/absent" } });
    expect(new Set(resolved().read)).toEqual(new Set([launcher, realpathSync(launcher), pkg, realpathSync(pkg), node]));
    expect(resolved().use).toEqual([]);
    expect(resolved().write).toEqual([join(process.env["NCODE_HOME"]?.trim() || join(homedir(), ".ncode"), "profiles", "astrum")]);

    // Tampered package manifest must fail versioned verification and NEVER fall back to distributionPrograms.
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "unrelated", bin: { ncode: "cli.js" } }));
    expect(resolved().read).toEqual([launcher, realpathSync(launcher)]);
    expect(resolved().use).toEqual(["node"]);

    // Legacy MCODE_BUILD_ID 40-hex versioned launcher is not accepted as versioned nor fallen back to local wrapper.
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@niwa-labs/ncode", bin: { ncode: "cli.js" } }));
    writeFileSync(launcher, `#!/bin/sh\nMCODE_BUILD_ID=${revision}\nexec ${node} ${pkg}/cli.js "$@"\n`, { mode: 0o755 });
    expect(resolved().read).toEqual([launcher, realpathSync(launcher)]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a direct Ncode distribution grants its own runtime files without granting its checkout", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ncode-dist-")));
  try {
    const dist = join(root, "dist");
    const launcher = join(dist, "cli.js");
    mkdirSync(dist);
    writeFileSync(join(dist, "package.json"), JSON.stringify({ name: "@niwa-labs/ncode", bin: { ncode: "cli.js" } }));
    writeFileSync(launcher, "#!/bin/sh\n", { mode: 0o755 });
    const binding = ncodeKind.bind({ id: "ncode-dev", home: join(root, "account"), control: { binary: launcher } });
    const resolve = () => resolveProfile(binding.profile!, "ncode-dev", { home: root, env: { PATH: "/absent" } });
    expect(resolve().read).toEqual([launcher, dist]);
    expect(resolve().write).toEqual([join(root, "account")]);

    const wrapper = join(root, "ncode");
    writeFileSync(wrapper, `#!/bin/sh\nNCODE_BUILD_ID=local-build\nexec /opt/bin/node ${launcher} "$@"\n`, { mode: 0o755 });
    const dev = ncodeKind.bind({ id: "local", control: { binary: wrapper } });
    expect(resolveProfile(dev.profile!, "local", { home: root, env: { PATH: "/absent" } }).read).toEqual([wrapper, dist]);

    // Unrelated package manifest is rejected for both direct bin and wrapper.
    writeFileSync(join(dist, "package.json"), JSON.stringify({ name: "unrelated", bin: { ncode: "cli.js" } }));
    expect(resolve().read).toEqual([launcher]);
    expect(resolveProfile(dev.profile!, "local", { home: root, env: { PATH: "/absent" } }).read).toEqual([wrapper]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("local build wrappers and direct bins read only verified SQLite runtime packages and pinned Node", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ncode-workspace-")));
  try {
    const dist = join(root, "dist");
    const cli = join(dist, "cli.js");
    const wrapper = join(root, "ncode");
    const pinnedWrapper = join(root, "ncode-pinned");
    const unverifiedNodeWrapper = join(root, "ncode-unverified-node");
    const manifest = join(root, "package.json");
    const node = makeFakeNode(root, "node-22");
    const fakeNode = join(root, "fake-runtime", "bin", "node");
    mkdirSync(join(root, "fake-runtime", "bin"), { recursive: true });
    writeFileSync(fakeNode, "#!/bin/sh\n", { mode: 0o755 });
    mkdirSync(dist);
    writeFileSync(manifest, JSON.stringify({ name: "@niwa-labs/ncode" }));
    writeFileSync(join(dist, "package.json"), JSON.stringify({ name: "@niwa-labs/ncode", bin: { ncode: "cli.js" } }));
    writeFileSync(cli, "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(wrapper, `#!/bin/sh\nexec node ${cli} "$@"\n`, { mode: 0o755 });
    writeFileSync(pinnedWrapper, `#!/bin/sh\nNCODE_BUILD_ID=local-dev\nexec ${node} ${cli} "$@"\n`, { mode: 0o755 });
    writeFileSync(unverifiedNodeWrapper, `#!/bin/sh\nexec ${fakeNode} ${cli} "$@"\n`, { mode: 0o755 });
    const deps = makeSqliteDeps(join(root, "node_modules"));
    const resolveFor = (binary: string) => {
      const instance = ncodeKind.bind({ id: "local", control: { binary } });
      return resolveProfile(instance.profile!, "local", { home: root, env: { PATH: "/absent" } });
    };
    for (const bin of [cli, wrapper]) {
      const resolved = resolveFor(bin);
      expect(resolved.read).toEqual([bin, dist, manifest, ...deps]);
      expect(new Set(resolved.programs)).toEqual(new Set([bin, dist, manifest, ...deps]));
    }
    // Wrapper with a verified Node distribution grants the node binary alone (never its prefix).
    const pinned = resolveFor(pinnedWrapper);
    expect(pinned.read).toEqual([pinnedWrapper, dist, manifest, ...deps, node]);
    expect(pinned.read.some((entry) => entry === join(root, "node-22"))).toBe(false);
    expect(new Set(pinned.programs)).toEqual(new Set([pinnedWrapper, dist, manifest, ...deps, node]));

    // Wrapper with an unverified node binary (missing include/node/node_version.h) still grants dist + SQLite, not fakeNode.
    expect(resolveFor(unverifiedNodeWrapper).read).toEqual([unverifiedNodeWrapper, dist, manifest, ...deps]);

    // Symlinked dependency in node_modules fails closed (grants dist only, no node_modules).
    const redirect = join(root, "other");
    mkdirSync(redirect);
    writeFileSync(join(redirect, "package.json"), JSON.stringify({ name: "bindings" }));
    const bindings = join(root, "node_modules", "bindings");
    rmSync(bindings, { recursive: true });
    symlinkSync(redirect, bindings);
    expect(resolveFor(wrapper).read).toEqual([wrapper, dist]);
    // Verified pinned Node is still granted for a valid @niwa-labs/ncode dist even when runtimeFiles is empty.
    expect(resolveFor(pinnedWrapper).read).toEqual([pinnedWrapper, dist, node]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("global npm install resolves symlinked bin link to verified cli.js and grants hoisted SQLite deps", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ncode-npm-")));
  try {
    const modules = join(root, "npm-global", "lib", "node_modules");
    const pkg = join(modules, "@niwa-labs", "ncode");
    const cli = join(pkg, "cli.js");
    const foreignAccountBin = join(root, "other-account", "bin");
    const symlinkBin = join(foreignAccountBin, "ncode");
    mkdirSync(pkg, { recursive: true });
    mkdirSync(foreignAccountBin, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@niwa-labs/ncode", bin: { ncode: "cli.js" } }));
    writeFileSync(cli, "#!/usr/bin/env node\n", { mode: 0o755 });
    symlinkSync(cli, symlinkBin);
    const hoistedDeps = makeSqliteDeps(modules);

    const bound = ncodeKind.bind({ id: "ncode-npm", ncodeHome: join(root, "ncode-home"), control: { binary: symlinkBin } });
    const resolved = resolveProfile(bound.profile!, "ncode-npm", { home: root, env: { PATH: "/absent" } });
    // Symlink in foreign account is resolved to the verified cli.js so the foreign account is never opened.
    expect(resolved.read.some((entry) => covers(join(root, "other-account"), entry))).toBe(false);
    expect(new Set(resolved.read)).toEqual(new Set([cli, pkg, ...hoistedDeps]));
    expect(resolved.write).toEqual([join(root, "ncode-home", "profiles", "default")]);

    // When better-sqlite3 is nested inside @niwa-labs/ncode/node_modules, only remaining hoisted deps are added.
    const nestedSqlite = join(pkg, "node_modules", "better-sqlite3");
    mkdirSync(nestedSqlite, { recursive: true });
    writeFileSync(join(nestedSqlite, "package.json"), JSON.stringify({ name: "better-sqlite3" }));
    const partialHoisted = resolveProfile(bound.profile!, "ncode-npm", { home: root, env: { PATH: "/absent" } });
    expect(new Set(partialHoisted.read)).toEqual(new Set([cli, pkg, hoistedDeps[1]!, hoistedDeps[2]!]));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("nono sandbox strictly isolates sibling profiles and excludes NCODE_HOME root", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ncode-isolation-")));
  try {
    const ncodeHome = join(root, ".ncode");
    const profilesDir = join(ncodeHome, "profiles");
    const defaultProfileDir = join(profilesDir, "default");
    const astrumProfileDir = join(profilesDir, "astrum");
    const unregisteredSiblingDir = join(profilesDir, "secret-sibling");
    const projectDir = join(root, "work");
    const checkout = join(root, "ncode-src");
    const dist = join(checkout, "dist");
    const cli = join(dist, "cli.js");
    const wrapper = join(root, "bin", "ncode");
    const node = makeFakeNode(root, "node-22");

    for (const d of [defaultProfileDir, astrumProfileDir, unregisteredSiblingDir, projectDir, dist, join(root, "bin")]) {
      mkdirSync(d, { recursive: true });
    }
    writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "@niwa-labs/ncode" }));
    writeFileSync(join(dist, "package.json"), JSON.stringify({ name: "@niwa-labs/ncode", bin: { ncode: "cli.js" } }));
    writeFileSync(cli, "#!/bin/sh\n", { mode: 0o755 });
    makeSqliteDeps(join(checkout, "node_modules"));
    writeFileSync(wrapper, `#!/bin/sh\nNCODE_BUILD_ID=local-dev\nexec ${node} ${cli} "$@"\n`, { mode: 0o755 });

    const defaultBinding = ncodeKind.bind({ id: "ncode-default", ncodeHome, control: { binary: wrapper } });
    const astrumBinding = ncodeKind.bind({ id: "ncode-astrum", ncodeHome, profile: "astrum", control: { binary: wrapper } });
    expect(defaultBinding.instance.home).toBe(defaultProfileDir);
    expect(astrumBinding.instance.home).toBe(astrumProfileDir);

    const hostSandbox = sandbox();
    hostSandbox.install("ncode-default", defaultBinding.profile!);
    hostSandbox.install("ncode-astrum", astrumBinding.profile!);
    hostSandbox.install("other-harness", { write: [join(root, ".other")] });

    const defaultPlan = hostSandbox.plan({
      cwd: projectDir,
      defaults: { allow: ["project"] },
      owner: "ncode-default",
      network: false,
    });
    expect(defaultPlan.refusals).toEqual([]);
    expect(defaultPlan.closed.some((entry) => entry.path === astrumProfileDir && entry.from === "harness:ncode-astrum")).toBe(true);

    const defaultManifest = nono({ binary: "/usr/bin/true" }).manifest(boxSpec({
      cwd: projectDir,
      read: defaultPlan.paths.filter((need) => need.mode === "read").map((need) => need.path),
      write: defaultPlan.paths.filter((need) => need.mode === "write").map((need) => need.path),
      closed: defaultPlan.closed.map((entry) => entry.path),
    }));
    const defaultReads = "only" in defaultManifest.policy.read ? defaultManifest.policy.read.only : [];
    const defaultWrites = defaultManifest.policy.write;

    // Active profile directory is readable and writable.
    expect(defaultWrites.some((entry) => covers(entry, defaultProfileDir))).toBe(true);
    expect(defaultReads.some((entry) => covers(entry, defaultProfileDir))).toBe(true);
    // Parent NCODE_HOME, profiles dir, registered sibling, and unregistered sibling are strictly excluded.
    for (const forbidden of [ncodeHome, profilesDir, astrumProfileDir, unregisteredSiblingDir]) {
      expect(defaultWrites.some((entry) => covers(entry, forbidden))).toBe(false);
      expect(defaultReads.some((entry) => covers(entry, forbidden))).toBe(false);
    }

    // Symmetrically for astrum: grants astrum only, excludes default and NCODE_HOME root.
    const astrumPlan = hostSandbox.plan({
      cwd: projectDir,
      defaults: { allow: ["project"] },
      owner: "ncode-astrum",
      network: false,
    });
    expect(astrumPlan.refusals).toEqual([]);
    expect(astrumPlan.closed.some((entry) => entry.path === defaultProfileDir && entry.from === "harness:ncode-default")).toBe(true);
    const astrumManifest = nono({ binary: "/usr/bin/true" }).manifest(boxSpec({
      cwd: projectDir,
      read: astrumPlan.paths.filter((need) => need.mode === "read").map((need) => need.path),
      write: astrumPlan.paths.filter((need) => need.mode === "write").map((need) => need.path),
      closed: astrumPlan.closed.map((entry) => entry.path),
    }));
    const astrumReads = "only" in astrumManifest.policy.read ? astrumManifest.policy.read.only : [];
    const astrumWrites = astrumManifest.policy.write;
    expect(astrumWrites.some((entry) => covers(entry, astrumProfileDir))).toBe(true);
    for (const forbidden of [ncodeHome, profilesDir, defaultProfileDir, unregisteredSiblingDir]) {
      expect(astrumWrites.some((entry) => covers(entry, forbidden))).toBe(false);
      expect(astrumReads.some((entry) => covers(entry, forbidden))).toBe(false);
    }

    // Attempting to open sibling profile or parent NCODE_HOME explicitly from ncode-default is refused.
    const readSiblingPlan = hostSandbox.plan({
      cwd: projectDir,
      defaults: { allow: ["project"] },
      request: { allow: [{ read: astrumProfileDir }] },
      owner: "ncode-default",
      network: false,
    });
    expect(readSiblingPlan.refusals.some((r) => r.code === "closed")).toBe(true);

    const readParentPlan = hostSandbox.plan({
      cwd: projectDir,
      defaults: { allow: ["project"] },
      request: { allow: [{ read: ncodeHome }] },
      owner: "ncode-default",
      network: false,
    });
    expect(() => nono({ binary: "/usr/bin/true" }).manifest(boxSpec({
      cwd: projectDir,
      read: readParentPlan.paths.filter((need) => need.mode === "read").map((need) => need.path),
      write: readParentPlan.paths.filter((need) => need.mode === "write").map((need) => need.path),
      closed: readParentPlan.closed.map((entry) => entry.path),
    }))).toThrow(BoxRefused);

    // Another harness working in the Ncode source checkout is not blocked by Ncode's runtime programs,
    // while both Ncode profile directories remain closed to it.
    const otherPlan = hostSandbox.plan({
      cwd: checkout,
      defaults: { allow: ["project"] },
      owner: "other-harness",
      network: false,
    });
    expect(otherPlan.refusals).toEqual([]);
    expect(otherPlan.closed.some((entry) => entry.path === defaultProfileDir)).toBe(true);
    expect(otherPlan.closed.some((entry) => entry.path === astrumProfileDir)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const binary = process.env["NCODE_BIN"] ?? "ncode";
const present = live && Bun.which(binary) !== null && (await nono().available());

test.skipIf(!present)(
  "an ncode session runs a turn in a nono box with nothing but its installation's profile",
  async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ncode-profile-")));
    try {
      const id = "ncode-flash";
      const binding = ncodeKind.bind({
        id,
        profile: process.env["NCODE_PROFILE"] ?? "astrum",
        model: process.env["MCODE_MODEL"] ?? "minimax/MiniMax-M3.1-Flash",
        net: (process.env["MCODE_NET"] ?? "agent.minimax.io").split(","),
        control: { binary },
      });
      const result = await profileConformance(binding, { cwd });
      expect(result.ended).toBe(true);
      expect(result.answered).toBe(true);
      expect(result.box.paths.every((need) => need.from === `harness:${id}` || need.from === "temp")).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  240_000,
);
