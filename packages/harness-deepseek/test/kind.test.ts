// The DeepSeek harness kind: how it is found, what it declares, and what it needs inside a box.
//
// Offline: the finding runs against fake programs and homes of the test's own, and the profile is
// resolved on a machine of the test's own. No DeepSeek Harness is run here, and no account is
// needed: the live proof of the ACP bridge is a separate matter from the declaration of the kind.
//
// What it proves:
//   1. `DSH_BIN` wins over the PATH, and the PATH is used when it names nothing
//   2. the home is `$DSH_HOME` when it is set, else `~/.dsh`
//   3. a kind whose binary is nowhere is named as missing
//   4. the endpoints of the model are replaced through the standard API of the finding
//   5. the profile of an installation holds the program, the runtime and its own home, and nothing
//      of the user's own home
//   6. only the abilities that are implemented are declared
//   7. `niwa-only`, an allow-list of tools, a foreign options block and the modes `auto` and
//      `full` are refused by name

import { expect, test } from "bun:test";
import { chmod, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { discover, Unsupported, harnessId, requireLaunch, requireOwnBlocks, requireTools, resolvePosture } from "@niwa-labs/harness";
import type { DiscoverEnv, KindOptions, OptionBlocks } from "@niwa-labs/harness";
import { nodeResolution, realPlace, resolveProfile, sandbox } from "@niwa-labs/sandbox";
import { tempDir } from "@niwa-labs/testing";

import {
  DEEPSEEK_API_HOSTS,
  DEEPSEEK_CAPABILITIES,
  DEEPSEEK_HOME_ENV,
  DEEPSEEK_LAUNCH,
  DEEPSEEK_OPTIONS,
  deepseek,
  deepseekKind,
  deepseekSides,
  dshHome,
} from "../src/index.ts";

/** A directory with a program in it that prints the version it was given. */
async function fakeBinary(dir: string, name: string, version: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, name);
  // The interpreter is named by its own path: the probe runs the binary with the PATH of the
  // finding, which holds the fake programs and nothing else.
  await writeFile(path, `#!/bin/sh\necho "${version}"\n`);
  await chmod(path, 0o755);
  return path;
}

/** The home of a user of the finding: a directory of the test's own. */
async function fakeHome(root: string): Promise<string> {
  const home = join(root, ".dsh");
  await mkdir(home, { recursive: true });
  return home;
}

test("the program of the harness is found on the PATH, with the version it said", async () => {
  const root = await tempDir("deepseek-discover");
  try {
    const bin = join(root, "bin");
    const path = await fakeBinary(bin, "dsh", "0.2.2-rc.1");
    const home = await fakeHome(root);

    const { proposals, missing } = await discover([deepseekKind], { PATH: bin, HOME: root });

    expect(missing).toEqual([]);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.kind).toBe(deepseekKind.kind);
    expect(proposals[0]?.binary?.path).toBe(path);
    expect(proposals[0]?.binary?.version).toBe("0.2.2-rc.1");
    expect(proposals[0]?.home).toBe(home);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("DSH_BIN wins over the PATH", async () => {
  const root = await tempDir("deepseek-override");
  try {
    const onPath = join(root, "bin");
    await fakeBinary(onPath, "dsh", "0.2.2-rc.1");
    const override = await fakeBinary(join(root, "override"), "dsh", "0.3.0-override");
    await fakeHome(root);

    const { proposals } = await discover([deepseekKind], {
      PATH: onPath,
      HOME: root,
      [DEEPSEEK_HOME_ENV]: "",
      DSH_BIN: override,
    });

    expect(proposals[0]?.binary?.path).toBe(override);
    expect(proposals[0]?.binary?.version).toBe("0.3.0-override");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the home of the installation is $DSH_HOME when it is set, else ~/.dsh", async () => {
  const root = await tempDir("deepseek-home");
  try {
    const bin = join(root, "bin");
    await fakeBinary(bin, "dsh", "0.2.2-rc.1");
    await fakeHome(root);

    // The environment names the home: it stands where the default is.
    const named = join(root, "elsewhere");
    await mkdir(named, { recursive: true });
    const { proposals } = await discover([deepseekKind], {
      PATH: bin,
      HOME: root,
      [DEEPSEEK_HOME_ENV]: named,
    });
    expect(proposals[0]?.home).toBe(named);

    // Without it, the home of the user is the one the harness itself looks in.
    const { proposals: plain } = await discover([deepseekKind], { PATH: bin, HOME: root });
    expect(plain[0]?.home).toBe(join(root, ".dsh"));

    // An empty value names no home: it is not the working directory either.
    expect(dshHome(undefined, { [DEEPSEEK_HOME_ENV]: "" })).toBe(join(homedir(), ".dsh"));
    expect(dshHome(undefined, { [DEEPSEEK_HOME_ENV]: "   " })).toBe(join(homedir(), ".dsh"));
    expect(dshHome(undefined, {})).toBe(join(homedir(), ".dsh"));
    expect(dshHome("/srv/dsh", { [DEEPSEEK_HOME_ENV]: "/other" })).toBe("/srv/dsh");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a kind whose binary is nowhere is named as missing, and the reason says so", async () => {
  const root = await tempDir("deepseek-missing");
  try {
    await fakeHome(root);

    const { proposals, missing } = await discover([deepseekKind], {
      PATH: join(root, "no-such-dir"),
      HOME: root,
    });

    expect(proposals).toEqual([]);
    expect(missing).toHaveLength(1);
    expect(missing[0]?.kind).toBe(deepseekKind.kind);
    expect(missing[0]?.reason).toContain("dsh");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the endpoints of the model are replaced through the standard API of the finding", async () => {
  const root = await tempDir("deepseek-net");
  try {
    // `net` adds to the endpoints of the kind: a deployment that reaches a host of its own
    // keeps the official one beside it.
    const binding = deepseek({ id: "deepseek-a", home: join(root, "home"), net: ["llm.example.com"] });
    const profile = resolveProfile(binding.profile ?? {}, "deepseek-a", { home: root, env: {} });
    expect(profile.net).toEqual([...DEEPSEEK_API_HOSTS, "llm.example.com"]);

    // `boxProfile.net` replaces them: that is the standard API of the finding.
    const replaced = deepseek({
      id: "deepseek-b",
      home: join(root, "home"),
      boxProfile: { net: ["llm.example.com"] },
    });
    const resolved = resolveProfile(replaced.profile ?? {}, "deepseek-b", { home: root, env: {} });
    expect(resolved.net).toEqual(["llm.example.com"]);

    // Without either, the official endpoint of the DeepSeek models is the one.
    const plain = deepseek({ id: "deepseek-c", home: join(root, "home") });
    const official = resolveProfile(plain.profile ?? {}, "deepseek-c", { home: root, env: {} });
    expect(official.net).toEqual([...DEEPSEEK_API_HOSTS]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the profile of an installation holds its program, the runtime and its own home, and no more", async () => {
  const root = await tempDir("deepseek-profile");
  try {
    const binDir = join(root, "bin");
    const dshBin = await fakeBinary(binDir, "dsh", "dsh 1.0.0");
    const realDsh = realPlace(dshBin);
    const home = join(root, ".dsh");
    const binding = deepseek({ id: "deepseek-a", home, control: { program: [dshBin] } });
    const profile = resolveProfile(binding.profile ?? {}, "deepseek-a", { home: root, env: { PATH: binDir } });

    // The program of the installation, and the runtime it runs on: the `node` profile, which it uses.
    expect(profile.read).toContain(realDsh);
    expect(profile.programs).toContain(realDsh);
    expect(profile.use).toEqual(["node"]);

    // Its own home is written, and the home of the user is not.
    expect(profile.write).toEqual([realPlace(home)]);
    expect(profile.write).not.toContain(root);
    expect(profile.write).not.toContain(homedir());
    expect(() => deepseek({ id: "deepseek-unsafe", home: homedir() })).toThrow("separate directory");

    // The endpoints of its model and account sign-in.
    expect(profile.net).toEqual([...DEEPSEEK_API_HOSTS]);

    // Nothing is proved live yet: the profile of the kind is admitted.
    expect(deepseekKind.profile.status).toBe("admitted");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("only the abilities that are implemented are declared", () => {
  // The reading side does not exist: DeepSeek keeps its own journal and serves no read of it.
  expect(deepseekSides.reading).toBeUndefined();
  expect(DEEPSEEK_CAPABILITIES.reading).toEqual({
    list: { supported: false },
    read: { supported: false },
    watch: { supported: false },
  });

  // The control side serves what the bridge of the harness serves.
  expect(deepseekSides.control?.start).toBe(true);
  expect(deepseekSides.control?.resume).toBe(true);
  expect(deepseekSides.control?.send).toBe(true);
  expect(deepseekSides.control?.interrupt).toBe(true);
  // `ask` is declared without `structuredOutput`: the session answers through `submit-answer`.
  expect(deepseekSides.control?.ask).toBe(true);

  // A native structured answer and a hold on the tool set are not served; reasoning effort is.
  expect(deepseekSides.control?.structuredOutput).toBe(false);
  expect(DEEPSEEK_CAPABILITIES.control.structuredOutput).toEqual({ supported: false });
  expect(DEEPSEEK_CAPABILITIES.control.launch.effort).toEqual(["off", "low", "high", "max"]);
  expect(DEEPSEEK_CAPABILITIES.control.tools).toEqual({
    niwaOnly: { supported: false },
    allow: { supported: false },
  });

  // Nothing is proved live: every ability the bridge serves is admitted.
  expect(DEEPSEEK_CAPABILITIES.control.start).toEqual({ supported: true, status: "admitted" });
  expect(DEEPSEEK_CAPABILITIES.control.resume).toEqual({ supported: true, status: "admitted" });
  expect(DEEPSEEK_CAPABILITIES.control.send).toEqual({ supported: true, status: "admitted" });
  expect(DEEPSEEK_CAPABILITIES.control.interrupt).toEqual({ supported: true, status: "admitted" });
  expect(DEEPSEEK_CAPABILITIES.control.ask).toEqual({ supported: true, status: "admitted" });
  expect(DEEPSEEK_CAPABILITIES.control.launch.model).toEqual({ supported: true, status: "admitted" });

  // The insert side does not exist either.
  expect(DEEPSEEK_CAPABILITIES.insert.nested).toEqual({ supported: false });
  expect(DEEPSEEK_CAPABILITIES.insert.end).toEqual({ supported: false });
});

test("the only mode of a session is ask: auto and full are refused by name", () => {
  expect(DEEPSEEK_LAUNCH.modes).toEqual(["ask"]);
  expect(deepseekSides.control?.launch.modes).toEqual(["ask"]);

  // The mode that is declared is accepted.
  expect(() => requireLaunch(harnessId("deepseek-a"), DEEPSEEK_LAUNCH, { mode: "ask" })).not.toThrow();

  for (const mode of ["auto", "full"] as const) {
    let refusal: unknown;
    try {
      requireLaunch(harnessId("deepseek-a"), DEEPSEEK_LAUNCH, { mode });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(Unsupported);
    expect((refusal as Unsupported).side).toBe("control");
    expect((refusal as Unsupported).ability).toBe("start");
    expect((refusal as Unsupported).message).toContain(mode);
  }
});

test("advertised reasoning effort levels are accepted and unknown levels are refused by name", () => {
  for (const effort of ["off", "low", "high", "max"] as const) {
    expect(() => requireLaunch(harnessId("deepseek-a"), DEEPSEEK_LAUNCH, { effort })).not.toThrow();
  }
  let refusal: unknown;
  try {
    requireLaunch(harnessId("deepseek-a"), DEEPSEEK_LAUNCH, { effort: "medium" });
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toBeInstanceOf(Unsupported);
  expect((refusal as Unsupported).message).toContain("effort");
});

test("niwa-only and an allow-list of tools are refused by name", () => {
  // `all` is never refused: every side can hold a session to it.
  expect(() => requireTools(harnessId("deepseek-a"), { niwaOnly: false, allow: false }, "all")).not.toThrow();
  expect(() => requireTools(harnessId("deepseek-a"), { niwaOnly: false, allow: false }, undefined)).not.toThrow();

  for (const mode of ["niwa-only", { allow: ["bash"] }] as const) {
    let refusal: unknown;
    try {
      requireTools(harnessId("deepseek-a"), { niwaOnly: false, allow: false }, mode);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(Unsupported);
    expect((refusal as Unsupported).side).toBe("control");
    expect((refusal as Unsupported).ability).toBe("start");
  }
});

test("a block of another kind is refused by name, and the own block is checked", () => {
  const own: KindOptions = DEEPSEEK_OPTIONS;
  expect(own.block).toBe("deepseek");

  // The block of the kind itself is what a session takes.
  expect(requireOwnBlocks(harnessId("deepseek-a"), own, { deepseek: {} })).toEqual({ deepseek: {} });

  // A block of another kind is refused: a kind takes its own block only.
  const foreign: OptionBlocks = { codex: { effort: "high" } };
  let refusal: unknown;
  try {
    requireOwnBlocks(harnessId("deepseek-a"), own, foreign);
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toBeInstanceOf(Unsupported);
  expect((refusal as Unsupported).message).toContain("codex");
});

test("the kind binds an installation with a control side and no reading side", () => {
  const binding = deepseek({ id: "deepseek-a", home: "/srv/dsh" });

  expect(binding.instance.kind).toBe(deepseekKind.kind);
  expect(binding.instance.id).toBe(harnessId("deepseek-a"));
  expect(binding.instance.home).toBe("/srv/dsh");
  expect(binding.control).toBeDefined();
  expect(binding.reading).toBeUndefined();
  expect(binding.insert).toBeUndefined();
  expect(binding.options?.block).toBe("deepseek");
  expect(binding.profile).toBeDefined();

  // The default installation is one `dsh` at the default home.
  const plain = deepseek();
  expect(plain.instance.id).toBe(harnessId("deepseek"));
});

test("the kind declares the home it resolves itself, in the order the harness does", async () => {
  const root = await tempDir("deepseek-default-home");
  try {
    // The home of the kind is the one the harness itself looks in: `$DSH_HOME`, else `~/.dsh`.
    const named = join(root, "named");
    expect(dshHome(undefined, { [DEEPSEEK_HOME_ENV]: named })).toBe(realPlace(named));
    expect(dshHome(undefined, {})).toBe(join(homedir(), ".dsh"));

    // An installation that names its own home keeps it.
    const binding = deepseekKind.bind({ id: "deepseek-a", home: named });
    expect(binding.instance.home).toBe(named);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the compatibility of an installation is settled by the handshake, not by a version", () => {
  // The finding asks the program for its version, but the version of the CLI is not the version
  // of the protocol: the two are different things, and only the handshake says which protocol a
  // build speaks. The kind therefore names no major version it requires.
  expect(deepseekKind.detect).toEqual({
    binary: "dsh",
    envVar: "DSH_BIN",
    home: "~/.dsh",
    homeFromEnv: { variable: "DSH_HOME", subdirectory: "." },
  });
  expect("majorVersion" in (deepseekKind.detect ?? {})).toBe(false);
});

test("the finding is run with the environment of the machine it looks in", async () => {
  // The environment the finding reads is the one it is given: a kind is found by the machine's
  // own PATH and its own home, and the override wins over both.
  const root = await tempDir("deepseek-env");
  try {
    const bin = join(root, "bin");
    await fakeBinary(bin, "dsh", "0.2.2-rc.1");
    await fakeHome(root);
    const env: DiscoverEnv = { PATH: bin, HOME: root };
    const { proposals } = await discover([deepseekKind], env);
    expect(proposals[0]?.binary?.path).toBe(join(bin, "dsh"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the profile declares a node-resolution probe from its home, and the planner grants the package.json files above it as files", async () => {
  const root = await tempDir("deepseek-manifests");
  try {
    const real = await realpath(root);
    const home = join(real, "user", ".dsh");
    await mkdir(join(home, "profiles", "acp"), { recursive: true });
    await writeFile(join(real, "user", "package.json"), "{}");
    await writeFile(join(home, "package.json"), "{}");
    const profile = deepseekKind.bind({ id: "ds", home }).profile ?? {};
    expect(resolveProfile(profile, "ds", { home: real, env: process.env }).probes).toEqual([nodeResolution(home)]);

    const host = sandbox();
    host.install("ds", profile);
    await mkdir(join(real, "work"));
    const plan = host.plan({ cwd: join(real, "work"), defaults: { allow: [] }, owner: "ds", network: true });
    const probed = plan.paths.filter((need) => need.from === "probe:harness:ds");
    expect(probed).toContainEqual({ path: join(real, "user", "package.json"), mode: "read", from: "probe:harness:ds" });
    // Inside the home, which the box writes whole, there is nothing more to grant.
    expect(plan.paths.some((need) => need.path === join(home, "package.json") && need.from.startsWith("probe:"))).toBe(false);
    expect(probed.every((need) => need.path.endsWith("/package.json"))).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the kind declares its sandbox, and a boxed session turns it off through an overlay under its home while it still asks", async () => {
  const root = await tempDir("deepseek-posture");
  try {
    const home = join(root, ".dsh");
    const { confinement } = deepseekKind.bind({ id: "ds", home });
    expect(confinement?.inner).toBe("os-always");
    const box = { boxed: true, adapter: "srt", mechanism: "seatbelt", nesting: "forbidden", readMode: "deny-list", write: [], net: "hosts", scratch: root } as const;
    // Whatever the mode, the harness pins its own approval.
    const boxed = confinement?.resolve({ mode: "auto", confinement: box, home });
    expect(boxed).toMatchObject({ inner: "off", approval: "ask", enforcedBy: { reach: "box", approval: "harness" } });
    if (boxed === undefined || "refuse" in boxed) throw new Error("refused");
    const patch = join(home, "niwa", "boxed.patch.yml");
    expect(boxed.launch.args).toEqual(["--patch", patch]);
    expect(boxed.launch.files?.[0]?.path).toBe(patch);
    expect(boxed.launch.files?.[0]?.content).toContain("sandbox: danger-full-access");
    expect(boxed.launch.files?.[0]?.content).toContain("approval: ask");
    // Unboxed it is the harness's own, untouched.
    expect(confinement?.resolve({ mode: "ask", confinement: { boxed: false }, home })).toEqual({
      inner: "on", approval: "ask", launch: {}, enforcedBy: { reach: "harness", approval: "harness" },
    });
    // `box: "harness"` keeps the harness's own OS sandbox enabled.
    expect(resolvePosture(confinement, { mode: "ask", confinement: { boxed: false, inner: "required" }, home })).toEqual({
      inner: "on", approval: "ask", launch: {}, enforcedBy: { reach: "harness", approval: "harness" },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
