// The profile of an ncode installation, and the proof of it.
//
// Offline: the profile is the program, the runtime it runs on and the home of its profile. Live
// (NIWA_LIVE=1, nono and an ncode on this machine): a session runs one turn in a nono box closed to
// reading, with nothing but that profile. NCODE_BIN overrides the launcher and NCODE_PROFILE selects
// the account (default astrum). MCODE_MODEL and MCODE_NET select the model and hosts.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { profileConformance } from "@niwa-labs/harness";
import { nono, resolveProfile } from "@niwa-labs/sandbox";
import { live } from "@niwa-labs/testing";

import { ncodeKind } from "../src/index.ts";

test("ncodeKind declares a verified profile", () => {
  expect(ncodeKind.profile.status).toBe("verified");
});

test("a versioned ncode launcher reads only its current package and pinned Node", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ncode-install-")));
  try {
    const prefix = join(root, "store");
    const alias = join(root, "active");
    const revision = "a".repeat(40);
    const relative = join("installs", "ncode", revision, "lib", "node_modules", "@niwa-labs", "ncode");
    const pkg = join(alias, relative);
    const node = join(root, "runtime", "bin", "node");
    const launcher = join(alias, "bin", "ncode");
    mkdirSync(join(prefix, "bin"), { recursive: true });
    symlinkSync(prefix, alias);
    mkdirSync(pkg, { recursive: true });
    mkdirSync(join(root, "runtime", "bin"), { recursive: true });
    mkdirSync(join(root, "runtime", "include", "node"), { recursive: true });
    writeFileSync(join(root, "runtime", "include", "node", "node_version.h"), "");
    writeFileSync(node, "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@niwa-labs/ncode" }));
    writeFileSync(join(pkg, "release.json"), JSON.stringify({ revision }));
    writeFileSync(join(pkg, "cli.js"), "");
    writeFileSync(launcher, `#!/bin/sh\nMCODE_BUILD_ID=${revision}\nexec ${node} ${pkg}/cli.js "$@"\n`, { mode: 0o755 });
    const instance = ncodeKind.bind({ id: "ncode-flash", profile: "astrum", control: { binary: launcher } });
    const resolved = () => resolveProfile(instance.profile!, "ncode-flash", { home: root, env: { PATH: "/absent" } });
    expect(new Set(resolved().read)).toEqual(new Set([launcher, realpathSync(launcher), pkg, realpathSync(pkg), node]));
    expect(resolved().write).toEqual([join(homedir(), ".minimax-astrum")]);
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "unrelated" }));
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
    writeFileSync(join(dist, "package.json"), JSON.stringify({ name: "unrelated", bin: { ncode: "cli.js" } }));
    expect(resolve().read).toEqual([launcher]);
    const wrapper = join(root, "ncode");
    writeFileSync(wrapper, `#!/bin/sh\nMCODE_BUILD_ID=local-build\nexec /opt/bin/node ${launcher} "$@"\n`, { mode: 0o755 });
    const dev = ncodeKind.bind({ id: "local", control: { binary: wrapper } });
    expect(resolveProfile(dev.profile!, "local", { home: root, env: { PATH: "/absent" } }).read).toEqual([wrapper, dist]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("local build wrappers and direct bins read only verified SQLite runtime packages", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ncode-workspace-")));
  try {
    const dist = join(root, "dist");
    const cli = join(dist, "cli.js");
    const wrapper = join(root, "ncode");
    const manifest = join(root, "package.json");
    mkdirSync(dist);
    writeFileSync(manifest, JSON.stringify({ name: "@niwa-labs/ncode" }));
    writeFileSync(join(dist, "package.json"), JSON.stringify({ name: "@niwa-labs/ncode", bin: { ncode: "cli.js" } }));
    writeFileSync(cli, "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(wrapper, `#!/bin/sh\nexec node ${cli} "$@"\n`, { mode: 0o755 });
    const deps = ["better-sqlite3", "bindings", "file-uri-to-path"].map((name) => {
      const pkg = join(root, "node_modules", name);
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ name }));
      return pkg;
    });
    const read = (binary: string) => {
      const instance = ncodeKind.bind({ id: "local", control: { binary } });
      return resolveProfile(instance.profile!, "local", { home: root, env: { PATH: "/absent" } }).read;
    };
    for (const bin of [cli, wrapper]) expect(read(bin)).toEqual([bin, dist, manifest, ...deps]);
    const redirect = join(root, "other");
    mkdirSync(redirect);
    writeFileSync(join(redirect, "package.json"), JSON.stringify({ name: "bindings" }));
    const bindings = join(root, "node_modules", "bindings");
    rmSync(bindings, { recursive: true });
    symlinkSync(redirect, bindings);
    expect(read(wrapper)).toEqual([wrapper, dist]);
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
