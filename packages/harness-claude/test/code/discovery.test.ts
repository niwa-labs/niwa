// Claude Code discovery looks for the `claude` binary on PATH (or CLAUDE_CODE_BIN) and `~/.claude`.
// `findBundled` is also checked on a synthetic package to keep the discovery helper covered.

import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { discover, findBundled } from "@niwa-labs/harness";
import type { BundledProgram } from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import { claudeCodeKind } from "../../src/code/index.ts";

const SYNTHETIC_PKG = { package: "@example/synthetic-adapter", entry: "dist/index.js" } as const;

async function packageWith(root: string, name: string, version?: string): Promise<string> {
  const dir = join(root, name);
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "package.json"), JSON.stringify({ name, type: "module" }));
  if (version !== undefined) {
    const installed = join(dir, "node_modules", SYNTHETIC_PKG.package);
    await mkdir(join(installed, "dist"), { recursive: true });
    await writeFile(join(installed, "package.json"), JSON.stringify({ name: SYNTHETIC_PKG.package, version }));
    await writeFile(join(installed, SYNTHETIC_PKG.entry), "");
  }
  return dir;
}

const fileIn = (dir: string): string => pathToFileURL(join(dir, "src", "index.ts")).href;

async function fakeClaudeBinary(dir: string, name: string, version: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const bin = join(dir, name);
  await writeFile(bin, `#!/bin/sh\necho "${version} (Claude Code)"\n`);
  await chmod(bin, 0o755);
  return bin;
}

test("harness-claude does not depend on @zed-industries/claude-code-acp or @niwa-labs/acp", async () => {
  const manifest = (await Bun.file(join(import.meta.dir, "..", "..", "package.json")).json()) as {
    dependencies?: Record<string, string>;
  };
  const deps = Object.keys(manifest.dependencies ?? {});
  expect(deps).not.toContain("@zed-industries/claude-code-acp");
  expect(deps).not.toContain("@niwa-labs/acp");
  expect(deps).toContain("@anthropic-ai/claude-agent-sdk");
});

test("claudeCodeKind discovers `claude` on PATH and honors CLAUDE_CODE_BIN override", async () => {
  const root = realpathSync(await tempDir("claude-discovery"));
  const home = join(root, ".claude");
  await mkdir(home, { recursive: true });
  const pathBin = await fakeClaudeBinary(join(root, "bin"), "claude", "2.1.321");
  const overrideBin = await fakeClaudeBinary(join(root, "custom"), "my-claude", "2.1.999");

  const found = await discover([claudeCodeKind], { HOME: root, PATH: join(root, "bin") });
  expect(found.proposals).toHaveLength(1);
  expect(found.proposals[0]?.binary?.path).toBe(pathBin);
  expect(found.proposals[0]?.home).toBe(home);

  const overridden = await discover([claudeCodeKind], {
    HOME: root,
    PATH: "",
    CLAUDE_CODE_BIN: overrideBin,
  });
  expect(overridden.proposals).toHaveLength(1);
  expect(overridden.proposals[0]?.binary?.path).toBe(overrideBin);

  const missing = await discover([claudeCodeKind], { HOME: root, PATH: "" });
  expect(missing.proposals).toEqual([]);
  expect(missing.missing[0]?.reason).toContain("claude");
});

test("findBundled resolves a synthetic dependency from the package that declares it and misses when absent", async () => {
  const root = realpathSync(await tempDir("synthetic-bundled"));
  const holder = await packageWith(root, "holder", "9.8.7");
  const bystander = await packageWith(root, "bystander");

  const found = findBundled(fileIn(holder), SYNTHETIC_PKG);
  expect(found.path).toBe(join(holder, "node_modules", SYNTHETIC_PKG.package, SYNTHETIC_PKG.entry));
  expect(found.version).toBe("9.8.7");
  expect(findBundled(fileIn(bystander), SYNTHETIC_PKG)).toEqual({ package: SYNTHETIC_PKG.package });

  const home = join(root, "claude-home");
  await mkdir(home, { recursive: true });
  const withBundled = (bundled: BundledProgram) => ({ ...claudeCodeKind, detect: { bundled, home } });

  const proposed = await discover([withBundled(found)], { HOME: root, PATH: "" });
  expect(proposed.proposals[0]?.binary).toEqual({
    path: join(holder, "node_modules", SYNTHETIC_PKG.package, SYNTHETIC_PKG.entry),
    version: "9.8.7",
  });

  const absent = await discover([withBundled(findBundled(fileIn(bystander), SYNTHETIC_PKG))], { HOME: root, PATH: "" });
  expect(absent.proposals).toEqual([]);
  expect(absent.missing[0]?.reason).toContain(SYNTHETIC_PKG.package);
});
