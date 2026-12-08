/**
 * Claude worker context isolation: default isolated launches, explicit `"project"` / `"owner"`
 * opt-outs, unconditional `strictMcpConfig` outside `"owner"`, auto-memory suppression, lifecycle
 * propagation (`ask` / cold `resume` / warm `resume`), and OAuth/home preservation.
 */

import { expect, test } from "bun:test";
import { chmod, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { DEFAULT_CONTEXT_MODE, Unsupported, harnessId, promptFromText } from "@niwa-labs/harness";
import { onSpawn, resolveProfile } from "@niwa-labs/sandbox";
import { fakeSdkQuery, tempDir } from "@niwa-labs/testing";

import { claudeCodeControl, claudeCodeKind } from "../../src/code/index.ts";
import { claudeHomeEnv } from "../../src/code/needs.ts";
import { ClaudeSdkControl, claudeSdkKind } from "../../src/sdk/index.ts";

const HARNESS = harnessId("claude-context-isolation");

test("default context is isolated: empty settingSources, strictMcpConfig even with tools: all, auto-memory off, no --bare", async () => {
  const fake = fakeSdkQuery();
  const sdk = new ClaudeSdkControl({ harness: HARNESS, query: fake.query });
  const code = claudeCodeControl({ harness: HARNESS, query: fake.query });
  try {
    expect(DEFAULT_CONTEXT_MODE).toBe("isolated");

    await sdk.start({ prompt: promptFromText("one") });
    expect(fake.asked().at(-1)).toMatchObject({
      settingSources: [],
      strictMcpConfig: true,
      settings: { autoMemoryEnabled: false },
    });
    expect(fake.asked().at(-1)?.extraArgs).toBeUndefined();
    expect(fake.asked().at(-1)?.env?.CLAUDE_CONFIG_DIR).toBeUndefined();

    await sdk.start({ prompt: promptFromText("two"), tools: "all" });
    expect(fake.asked().at(-1)).toMatchObject({
      settingSources: [],
      strictMcpConfig: true,
      settings: { autoMemoryEnabled: false },
    });

    await code.start({ prompt: promptFromText("three"), tools: "all" });
    expect(fake.asked().at(-1)).toMatchObject({
      settingSources: [],
      strictMcpConfig: true,
      settings: { autoMemoryEnabled: false },
    });
  } finally {
    await sdk.dispose();
    await code.dispose();
  }
});

test("project and owner context modes map settingSources, strictMcpConfig, and autoMemoryEnabled", async () => {
  const fake = fakeSdkQuery();
  const control = new ClaudeSdkControl({ harness: HARNESS, query: fake.query });
  try {
    await control.start({ prompt: promptFromText("project"), context: "project", tools: "all" });
    expect(fake.asked().at(-1)).toMatchObject({
      settingSources: ["project"],
      strictMcpConfig: true,
      settings: { autoMemoryEnabled: false },
    });

    await control.start({ prompt: promptFromText("owner-all"), context: "owner", tools: "all" });
    const ownerAll = fake.asked().at(-1);
    expect(ownerAll?.settingSources).toEqual(["user", "project", "local"]);
    expect(ownerAll?.strictMcpConfig).toBeUndefined();
    expect(ownerAll?.settings).toBeUndefined();

    await control.start({ prompt: promptFromText("owner-restricted"), context: "owner", tools: { allow: ["Read"] } });
    const ownerRestricted = fake.asked().at(-1);
    expect(ownerRestricted?.settingSources).toEqual(["user", "project", "local"]);
    expect(ownerRestricted?.strictMcpConfig).toBe(true);
    expect(ownerRestricted?.settings).toBeUndefined();
  } finally {
    await control.dispose();
  }
});

test("instance default context, ask inheritance, cold resume preservation, and warm resume refusal", async () => {
  const fake = fakeSdkQuery();
  const projectSide = new ClaudeSdkControl({ harness: HARNESS, context: "project", query: fake.query });
  const fresh = new ClaudeSdkControl({ harness: HARNESS, query: fake.query });
  try {
    // Instance default applies when StartOptions.context is omitted, and StartOptions.context overrides it.
    const { session: projId } = await projectSide.start({ prompt: promptFromText("one") });
    expect(fake.asked().at(-1)?.settingSources).toEqual(["project"]);

    // ask() inherits the session's context mode.
    await projectSide.ask(projId, { schema: z.string(), prompt: promptFromText("word?") });
    expect(fake.asked().at(-1)).toMatchObject({
      resume: projId.native,
      settingSources: ["project"],
      strictMcpConfig: true,
      settings: { autoMemoryEnabled: false },
    });

    // Warm resume allows same or omitted context, and refuses changing context on a live process.
    await projectSide.resume(projId, { context: "project" });
    await expect(projectSide.resume(projId, { context: "owner" })).rejects.toBeInstanceOf(Unsupported);

    // Cold resume on the same control side keeps remembered context unless overridden.
    await projectSide.close(projId);
    await projectSide.resume(projId, { prompt: promptFromText("two") });
    expect(fake.asked().at(-1)?.settingSources).toEqual(["project"]);

    await projectSide.close(projId);
    await projectSide.resume(projId, { context: "owner", prompt: promptFromText("three") });
    expect(fake.asked().at(-1)?.settingSources).toEqual(["user", "project", "local"]);
    expect(fake.asked().at(-1)?.strictMcpConfig).toBeUndefined();

    // Fresh control side without instance override defaults cold resume to isolated when omitted.
    await fresh.resume(projId, { prompt: promptFromText("four") });
    expect(fake.asked().at(-1)).toMatchObject({
      settingSources: [],
      strictMcpConfig: true,
      settings: { autoMemoryEnabled: false },
    });

    // Kind bindings forward context defaults as well.
    const sdkBound = claudeSdkKind.bind({ id: "sdk-owner", context: "owner" });
    const codeBound = claudeCodeKind.bind({ id: "code-project", control: { context: "project" } });
    expect(sdkBound.control).toBeDefined();
    expect(codeBound.control).toBeDefined();
    await expect(projectSide.start({ prompt: promptFromText("bad"), context: "bogus" as never })).rejects.toThrow();
  } finally {
    await projectSide.dispose();
    await fresh.dispose();
  }
});

test("isolated mode preserves default ~/.claude home, macOS Keychain profile, and omits --bare in real SDK spawn", async () => {
  const dir = await tempDir("claude-iso-spawn");
  const bin = join(dir, "fake-claude");
  await writeFile(bin, "#!/bin/sh\nexit 1\n");
  await chmod(bin, 0o755);

  const spawned: Array<{ readonly argv: readonly string[]; readonly env: Readonly<Record<string, string>> }> = [];
  const stop = onSpawn((event) => spawned.push({ argv: [...event.argv], env: event.env }));
  const defaultControl = claudeCodeControl({ harness: HARNESS, executable: bin, startTimeoutMs: 2_000 });
  const customHome = join(dir, "custom-claude-home");
  const customControl = claudeCodeControl({ harness: HARNESS, executable: bin, home: customHome, startTimeoutMs: 2_000 });

  try {
    await expect(defaultControl.start({ prompt: promptFromText("one"), tools: "all" })).rejects.toThrow();
    await expect(customControl.start({ prompt: promptFromText("two"), tools: "all" })).rejects.toThrow();
  } finally {
    stop();
    await defaultControl.dispose();
    await customControl.dispose();
    await rm(dir, { recursive: true, force: true });
  }

  expect(spawned).toHaveLength(2);
  const [defSpawn, customSpawn] = spawned;
  expect(defSpawn?.argv).not.toContain("--bare");
  expect(defSpawn?.argv).toContain("--strict-mcp-config");
  expect(defSpawn?.argv).toContain("--setting-sources=");
  const settingsIdx = defSpawn?.argv.indexOf("--settings") ?? -1;
  expect(settingsIdx).toBeGreaterThan(-1);
  expect(JSON.parse(defSpawn?.argv[settingsIdx + 1] ?? "{}")).toEqual({ autoMemoryEnabled: false });

  // OAuth home and macOS Keychain credentials remain intact.
  expect(defSpawn?.env.CLAUDE_CONFIG_DIR).toBeUndefined();
  expect(customSpawn?.env.CLAUDE_CONFIG_DIR).toBe(customHome);
  expect(claudeHomeEnv(join(homedir(), ".claude"))).toEqual({});

  const defaultBinding = claudeCodeKind.bind({ id: "claude-default" });
  const profile = resolveProfile(defaultBinding.profile, "claude-default", { home: homedir(), env: process.env });
  if (process.platform === "darwin") {
    expect(profile.keychainRead).toEqual(["Claude Code-credentials"]);
  }
});
