/** An instance bound to a Claude Code installation: its processes write where its reading side looks. */

import { expect, test } from "bun:test";
import { chmod, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { harnessId, promptFromText } from "@niwa-labs/harness";
import { onSpawn, resolveProfile } from "@niwa-labs/sandbox";
import { fakeSdkQuery, tempDir } from "@niwa-labs/testing";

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
      expect(def.write).toEqual([DEFAULT, join(homedir(), ".claude.json")]);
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
