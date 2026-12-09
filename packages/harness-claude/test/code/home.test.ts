/** An instance bound to a Claude Code installation: its processes write where its reading side looks. */

import { expect, test } from "bun:test";
import { chmod, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { harnessId, promptFromText } from "@niwa-labs/harness";
import { admit, nono, onSpawn, resolveProfile, sandbox } from "@niwa-labs/sandbox";
import { fakeSdkQuery, live, tempDir } from "@niwa-labs/testing";

import { claudeCodeControl } from "../../src/code/control.ts";
import { claudeCodeKind } from "../../src/code/index.ts";
import { claudeHomeEnv, claudeTempEnv } from "../../src/code/needs.ts";
import { claudeSdkKind } from "../../src/sdk/index.ts";
import { ClaudeSdkControl } from "../../src/sdk/control.ts";

const OTHER = "/tmp/niwa-other-claude-home";
const DEFAULT = join(homedir(), ".claude");

test("a process is told its installation only when it is not the default one", () => {
  expect(claudeHomeEnv(undefined)).toEqual({});
  expect(claudeHomeEnv(DEFAULT)).toEqual({});
  expect(claudeHomeEnv(OTHER)).toEqual({ CLAUDE_CONFIG_DIR: OTHER });
});

test("an installation's profile grants only the claude binary on read, its home on write, and no bun/adapter packages", async () => {
  const dir = await tempDir("claude-profile-bin");
  const bin = join(dir, "fake-claude");
  await writeFile(bin, "#!/bin/sh\nexit 0\n");
  await chmod(bin, 0o755);
  try {
    const resolved = (kind: typeof claudeCodeKind | typeof claudeSdkKind, home?: string) => {
      const binding =
        kind === claudeCodeKind
          ? claudeCodeKind.bind({ id: "claude-a", control: { executable: bin }, ...(home === undefined ? {} : { home }) })
          : claudeSdkKind.bind({ id: "claude-a", executable: bin, ...(home === undefined ? {} : { home }) });
      return resolveProfile(binding.profile ?? {}, "claude-a", { home: homedir(), env: { PATH: "/nowhere" } });
    };
    for (const kind of [claudeCodeKind, claudeSdkKind]) {
      const custom = resolved(kind, OTHER);
      const def = resolved(kind);
      expect(custom.write).toEqual([OTHER]);
      expect(def.write.slice(0, 2)).toEqual([DEFAULT, join(homedir(), ".claude.json")]);
      // Only the claude binary itself is needed inside the box: no Bun runtime or node_modules tree.
      expect(def.read).toContain(bin);
      expect(def.read).not.toContain(process.execPath);
      expect(def.read.some((entry) => entry.includes("node_modules"))).toBe(false);
      expect(kind.profile.status).toBe("admitted");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("claudeCodeKind forwards discovered binary.path into its profile and control executable", async () => {
  const dir = await tempDir("claude-binary-forward");
  const bin = join(dir, "custom-claude");
  await writeFile(bin, "#!/bin/sh\nexit 1\n");
  await chmod(bin, 0o755);
  const spawned: string[][] = [];
  const stop = onSpawn((event) => spawned.push([...event.argv]));
  const binding = claudeCodeKind.bind({
    id: "claude-discovered",
    binary: { path: bin, version: "2.1.321" },
    control: { startTimeoutMs: 2_000 },
  });
  try {
    const profile = resolveProfile(binding.profile ?? {}, "claude-discovered", { home: homedir(), env: { PATH: "/nowhere" } });
    expect(profile.read).toContain(bin);
    await expect(binding.control?.start({ prompt: promptFromText("hi") })).rejects.toThrow();
    expect(spawned[0]?.[0]).toBe(bin);
  } finally {
    stop();
    await binding.control?.dispose?.();
    await rm(dir, { recursive: true, force: true });
  }
});

test("claudeCodeControl spawns claude bound to the installation of its instance", async () => {
  const dir = await tempDir("claude-home-spawn");
  const bin = join(dir, "fake-claude");
  await writeFile(bin, "#!/bin/sh\nexit 1\n");
  await chmod(bin, 0o755);
  const spawned: Array<Readonly<Record<string, string>>> = [];
  const stop = onSpawn((event) => spawned.push(event.env));
  try {
    for (const home of [OTHER, DEFAULT]) {
      const control = claudeCodeControl({ harness: "home-proof", executable: bin, home, startTimeoutMs: 2_000 });
      await expect(control.start({ prompt: promptFromText("one") })).rejects.toThrow();
      await control.dispose();
    }
  } finally {
    stop();
    await rm(dir, { recursive: true, force: true });
  }
  expect(spawned[0]?.CLAUDE_CONFIG_DIR).toBe(OTHER);
  expect(spawned[1]?.CLAUDE_CONFIG_DIR).toBeUndefined();
});

test("a query of the SDK is bound to the installation of its instance", async () => {
  const fake = fakeSdkQuery();
  const bound = new ClaudeSdkControl({ harness: harnessId("home-proof"), query: fake.query, home: OTHER });
  const plain = new ClaudeSdkControl({ harness: harnessId("home-proof"), query: fake.query });
  try {
    await bound.start({ prompt: promptFromText("one") });
    expect(fake.asked()[0]?.env?.CLAUDE_CONFIG_DIR).toBe(OTHER);
    await plain.start({ prompt: promptFromText("one") });
    expect(fake.asked()[1]?.env?.CLAUDE_CONFIG_DIR).not.toBe(OTHER);
  } finally {
    await bound.dispose();
    await plain.dispose();
  }
});

test("only boxed Claude launches use the assigned session temporary directory", () => {
  const env = { TMPDIR: "/session/temp", CLAUDE_CODE_TMPDIR: "/other" };
  expect(claudeTempEnv(true, env)).toEqual({ CLAUDE_CODE_TMPDIR: "/session/temp" });
  expect(claudeTempEnv(false, env)).toEqual({});
  expect(claudeTempEnv(true, {})).toEqual({});
});

test("claudeProfile resolves top-level symlinks outside home to write targets while ignoring internal, broken, and ancestor links", async () => {
  const root = await realpath(await tempDir("claude-profile-symlinks"));
  const userHome = join(root, "user");
  const claudeHome = join(userHome, ".claude");
  const shared = join(userHome, ".claude-my");
  const projectsTarget = join(shared, "projects");
  const settingsTarget = join(shared, "settings.json");
  const internalTarget = join(claudeHome, "nested");
  const bin = join(root, "fake-claude");

  await mkdir(claudeHome, { recursive: true });
  await mkdir(projectsTarget, { recursive: true });
  await mkdir(internalTarget, { recursive: true });
  await writeFile(settingsTarget, "{}");
  await writeFile(bin, "#!/bin/sh\nexit 0\n");
  await chmod(bin, 0o755);

  await symlink(projectsTarget, join(claudeHome, "projects"));
  await symlink(settingsTarget, join(claudeHome, "settings.json"));
  // Duplicate target through a second link should be deduplicated.
  await symlink(projectsTarget, join(claudeHome, "projects-alias"));
  // Internal symlink stays covered by `claudeHome`.
  await symlink(internalTarget, join(claudeHome, "internal-link"));
  // Broken symlink must not crash resolution.
  await symlink(join(shared, "missing-target"), join(claudeHome, "broken-link"));
  // Dangerous ancestor/root symlinks must never widen write access.
  await symlink(userHome, join(claudeHome, "home-link"));
  await symlink(claudeHome, join(claudeHome, "self-link"));
  await symlink("/", join(claudeHome, "root-link"));

  try {
    for (const kind of [claudeCodeKind, claudeSdkKind]) {
      const binding =
        kind === claudeCodeKind
          ? claudeCodeKind.bind({ id: "claude-links", home: claudeHome, control: { executable: bin } })
          : claudeSdkKind.bind({ id: "claude-links", home: claudeHome, executable: bin });
      const resolved = resolveProfile(binding.profile ?? {}, "claude-links", { home: userHome, env: { PATH: "/nowhere" } });
      expect(resolved.write).toEqual([claudeHome, projectsTarget, settingsTarget]);
      expect(resolved.write).not.toContain(userHome);
      expect(resolved.write).not.toContain("/");
      expect(resolved.write).not.toContain(internalTarget);
    }

    // Verify nono manifest grants write access to both the symlinked projects directory and settings file.
    const binding = claudeSdkKind.bind({ id: "claude-links", home: claudeHome, executable: bin });
    const adapter = nono();
    const host = sandbox({ adapter });
    host.install("claude-links", binding.profile!);
    const plan = host.plan({ owner: "claude-links", cwd: root, defaults: { allow: ["project"] }, network: false });
    const { manifest } = admit(plan, adapter, () => undefined);
    expect(manifest.policy?.write).toEqual(expect.arrayContaining([claudeHome, projectsTarget, settingsTarget]));
    expect(manifest.flags).toEqual(
      expect.arrayContaining(["--allow", claudeHome, "--allow", projectsTarget, "--allow-file", settingsTarget]),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const liveNono = live && process.platform === "darwin" && (await nono().available());

test.skipIf(!liveNono)("live nono allows writes through a symlinked ~/.claude/projects directory", async () => {
  const root = await realpath(await tempDir("claude-nono-symlink-write"));
  const claudeHome = join(root, ".claude");
  const projectsTarget = join(root, ".claude-my", "projects");
  const work = join(root, "work");
  const bin = join(root, "fake-claude");
  await mkdir(claudeHome);
  await mkdir(projectsTarget, { recursive: true });
  await mkdir(work);
  await symlink(projectsTarget, join(claudeHome, "projects"));
  await writeFile(bin, "#!/bin/sh\nexit 0\n");
  await chmod(bin, 0o755);

  try {
    const binding = claudeSdkKind.bind({ id: "claude-live-links", home: claudeHome, executable: bin });
    const adapter = nono();
    const host = sandbox({ adapter });
    host.install("claude-live-links", binding.profile!);
    const plan = host.plan({ owner: "claude-live-links", cwd: work, defaults: { allow: ["project"] }, network: false });
    const { spec } = admit(plan, adapter, () => undefined, { env: { PATH: "/usr/bin:/bin" } });
    const box = await adapter.launch(spec, [
      "/bin/sh",
      "-c",
      `mkdir -p '${join(claudeHome, "projects", "proj-a")}' && echo persisted > '${join(claudeHome, "projects", "proj-a", "session.jsonl")}'`,
    ]);
    const [stderr, code] = await Promise.all([new Response(box.stderr).text(), box.exited]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(await Bun.file(join(projectsTarget, "proj-a", "session.jsonl")).text()).toBe("persisted\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
