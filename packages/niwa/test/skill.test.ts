// `niwa skill`: modular shipped skills, stamping, plugin-aware discovery, and harness roots.
// Every path is under a temp HOME; real user skills directories are never touched.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { installedText, listShippedSkills, runSkill, skillText } from "@niwa-labs/cli";
import type { RunSkillOptions } from "@niwa-labs/cli";
import { action } from "@niwa-labs/core";
import { createNiwa } from "@niwa-labs/host";
import { createMcpServer } from "@niwa-labs/mcp";
import { plugin } from "@niwa-labs/plugin";
import { tempHome } from "@niwa-labs/testing";
import { workflow } from "@niwa-labs/workflow";

import { KINDS_WITH_SKILLS } from "../src/skills.ts";

let home = "";
let cwd = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "niwa-skill-home-"));
  cwd = mkdtempSync(join(tmpdir(), "niwa-skill-cwd-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

const run = (...args: string[]) => runSkill(args, { home, cwd }, KINDS_WITH_SKILLS);
const runWith = (runtime: RunSkillOptions, ...args: string[]) =>
  runSkill(args, { home, cwd }, KINDS_WITH_SKILLS, runtime);
const claudeFile = (name = "niwa") => join(home, ".claude", "skills", name, "SKILL.md");
const sharedFile = (name = "niwa") => join(home, ".agents", "skills", name, "SKILL.md");

test("`niwa skill` prints the base skill and `niwa skill <name>` prints every shipped skill", () => {
  const shipped = listShippedSkills();
  expect(shipped).toEqual(["niwa", "niwa-apps", "niwa-forge", "niwa-memory", "niwa-rin", "niwa-workflows"]);

  const base = run();
  expect(base.code).toBe(0);
  expect(base.output).toBe(skillText("niwa").trimEnd());
  expect(base.output).toStartWith("---\nname: niwa\n");

  for (const name of shipped) {
    const out = run(name);
    expect(out.code).toBe(0);
    expect(out.output).toBe(skillText(name).trimEnd());
    expect(out.output).toStartWith(`---\nname: ${name}\n`);
  }
});

test("`niwa skill list` marks enabled vs available when host is reachable and base vs available offline", () => {
  const online = runWith(
    { hostReachable: true, enabledSkills: ["niwa-workflows", "niwa-forge", "unknown-external"] },
    "list",
  );
  expect(online.code).toBe(0);
  expect(online.output.split("\n")).toEqual([
    "niwa (enabled)",
    "niwa-apps (available)",
    "niwa-forge (enabled)",
    "niwa-memory (available)",
    "niwa-rin (available)",
    "niwa-workflows (enabled)",
  ]);

  const offline = runWith({ hostReachable: false }, "list");
  expect(offline.code).toBe(0);
  expect(offline.output).toContain("niwa (base)");
  expect(offline.output).toContain("niwa-workflows (available)");
  expect(offline.output).toContain("note: host not running");
});

test("install writes the stamped file, one line per path, and the stamp is the last line", () => {
  const out = run("install", "--harness", "claude-code");
  expect(out).toEqual({ output: claudeFile(), code: 0 });
  const written = readFileSync(claudeFile(), "utf8");
  expect(written).toBe(installedText("niwa"));
  expect(written.trimEnd().split("\n").at(-1)).toMatch(/^<!-- niwa skill \S+ [0-9a-f]{16} -->$/);
});

test("install selects plugin-enabled skills when host is up, base + note offline, and supports --skill", () => {
  const online = runWith(
    { hostReachable: true, enabledSkills: ["niwa-workflows", "niwa-memory", "niwa-memory", "not-shipped"] },
    "install",
    "--harness",
    "claude-code",
  );
  expect(online.code).toBe(0);
  expect(online.output.split("\n")).toEqual([
    claudeFile("niwa"),
    claudeFile("niwa-memory"),
    claudeFile("niwa-workflows"),
  ]);
  expect(readFileSync(claudeFile("niwa-workflows"), "utf8")).toBe(installedText("niwa-workflows"));
  expect(existsSync(claudeFile("niwa-apps"))).toBe(false);
  expect(existsSync(claudeFile("niwa-forge"))).toBe(false);
  expect(existsSync(claudeFile("niwa-rin"))).toBe(false);

  const offline = runWith({ hostReachable: false }, "install", "--harness", "pi");
  expect(offline.code).toBe(0);
  const offlineLines = offline.output.split("\n");
  expect(offlineLines[0]).toBe(sharedFile("niwa"));
  expect(offlineLines[1]).toContain("note: host not running");
  expect(existsSync(sharedFile("niwa"))).toBe(true);
  expect(existsSync(sharedFile("niwa-workflows"))).toBe(false);

  const explicitAll = runWith({ hostReachable: false }, "install", "--harness", "pi", "--skill", "all");
  expect(explicitAll.code).toBe(0);
  expect(explicitAll.output).not.toContain("note: host not running");
  for (const name of listShippedSkills()) {
    expect(readFileSync(sharedFile(name), "utf8")).toBe(installedText(name));
  }

  const badSkill = run("install", "--harness", "pi", "--skill", "nonexistent");
  expect(badSkill.code).toBe(1);
  expect(badSkill.output).toContain('unknown skill "nonexistent"');
  expect(badSkill.output).toContain("niwa-workflows");
});

test("kinds that read the shared root give one file", () => {
  const out = run("install", "--harness", "agy,codex,pi,zcode,mcode,ncode");
  expect(out).toEqual({ output: sharedFile(), code: 0 });
  expect(existsSync(claudeFile())).toBe(false);
});

test("`all` writes the two roots once each", () => {
  const out = run("install", "--harness", "all");
  expect(out.output.split("\n").sort()).toEqual([claudeFile(), sharedFile()].sort());
});

test("--project writes under the directory (cwd by default), not under the home", () => {
  const here = run("install", "--harness", "claude-code,pi", "--project");
  expect(here.output.split("\n").sort()).toEqual(
    [join(cwd, ".claude", "skills", "niwa", "SKILL.md"), join(cwd, ".agents", "skills", "niwa", "SKILL.md")].sort(),
  );
  const elsewhere = join(cwd, "other");
  const there = run("install", "--harness", "codex", "--project", elsewhere, "--skill", "niwa-workflows");
  expect(there.output).toBe(join(elsewhere, ".agents", "skills", "niwa-workflows", "SKILL.md"));
  expect(existsSync(sharedFile("niwa-workflows"))).toBe(false);
});

test("--dry-run writes nothing", () => {
  const out = run("install", "--harness", "claude-code", "--dry-run", "--skill", "niwa,niwa-forge");
  expect(out.output.split("\n")).toEqual([
    `would write ${claudeFile("niwa")}`,
    `would write ${claudeFile("niwa-forge")}`,
  ]);
  expect(existsSync(claudeFile("niwa"))).toBe(false);
  expect(existsSync(claudeFile("niwa-forge"))).toBe(false);
});

test("an unchanged install is left alone, and an old stamped one is overwritten per skill", () => {
  run("install", "--harness", "pi", "--skill", "niwa-workflows");
  expect(run("install", "--harness", "pi", "--skill", "niwa-workflows").output).toBe(
    `unchanged ${sharedFile("niwa-workflows")}`,
  );

  // An older niwa's own text: stamped with the sha of what is above it, but not the shipped text.
  const old = "---\nname: niwa-workflows\n---\nold text\n";
  const sha = new Bun.CryptoHasher("sha256").update(old).digest("hex").slice(0, 16);
  writeFileSync(sharedFile("niwa-workflows"), `${old}<!-- niwa skill 0.0.1 ${sha} -->\n`);
  expect(run("status", "--harness", "pi", "--skill", "niwa-workflows").output).toBe(
    `stale ${sharedFile("niwa-workflows")} (pi)`,
  );
  expect(run("install", "--harness", "pi", "--skill", "niwa-workflows")).toEqual({
    output: sharedFile("niwa-workflows"),
    code: 0,
  });
  expect(readFileSync(sharedFile("niwa-workflows"), "utf8")).toBe(installedText("niwa-workflows"));
});

test("a file edited by hand is kept without --force and overwritten with it", () => {
  run("install", "--harness", "claude-code");
  writeFileSync(claudeFile(), `${readFileSync(claudeFile(), "utf8").replace("name: niwa", "name: my-niwa")}`);
  expect(run("status", "--harness", "claude-code", "--skill", "niwa").output).toBe(
    `modified ${claudeFile()} (claude-code)`,
  );

  const refused = run("install", "--harness", "claude-code");
  expect(refused.code).toBe(1);
  expect(refused.output).toContain(`skipped ${claudeFile()}`);
  expect(readFileSync(claudeFile(), "utf8")).toContain("name: my-niwa");

  expect(run("install", "--harness", "claude-code", "--force")).toEqual({ output: claudeFile(), code: 0 });
  expect(readFileSync(claudeFile(), "utf8")).toBe(installedText());
});

test("a file with no stamp is not niwa's: it is modified", () => {
  mkdirSync(join(home, ".claude", "skills", "niwa"), { recursive: true });
  writeFileSync(claudeFile(), "mine\n");
  expect(run("status", "--harness", "claude-code", "--skill", "niwa").output).toStartWith("modified ");
  expect(run("install", "--harness", "claude-code").code).toBe(1);
  expect(readFileSync(claudeFile(), "utf8")).toBe("mine\n");
});

test("status checks all shipped skills by default and filters with --skill", () => {
  const initial = run("status");
  expect(initial.code).toBe(0);
  expect(initial.output.split("\n")).toHaveLength(listShippedSkills().length * 2);
  expect(initial.output).toContain(`absent ${claudeFile("niwa")} (claude-code)`);
  expect(initial.output).toContain(
    `absent ${sharedFile("niwa-workflows")} (agy, codex, mcode, ncode, opencode, pi, zcode)`,
  );

  run("install", "--harness", "all", "--skill", "niwa,niwa-workflows");
  const after = run("status");
  expect(after.output).toContain(`current ${claudeFile("niwa")} (claude-code)`);
  expect(after.output).toContain(`current ${claudeFile("niwa-workflows")} (claude-code)`);
  expect(after.output).toContain(`absent ${claudeFile("niwa-forge")} (claude-code)`);

  const scoped = run("status", "--harness", "claude-code", "--skill", "niwa");
  expect(scoped.output).toBe(`current ${claudeFile("niwa")} (claude-code)`);
});

test("uninstall removes installed shipped skills by default, supports --skill, and protects edited files", () => {
  run("install", "--harness", "claude-code", "--skill", "niwa,niwa-workflows,niwa-forge");

  // Explicit --skill removes only the requested skill.
  expect(run("uninstall", "--harness", "claude-code", "--skill", "niwa-forge")).toEqual({
    output: `removed ${claudeFile("niwa-forge")}`,
    code: 0,
  });
  expect(existsSync(claudeFile("niwa-forge"))).toBe(false);
  expect(existsSync(claudeFile("niwa"))).toBe(true);
  expect(existsSync(claudeFile("niwa-workflows"))).toBe(true);

  // Without --skill, uninstall removes every shipped skill present on disk (including plugin skills).
  const dry = run("uninstall", "--harness", "claude-code", "--dry-run");
  expect(dry.output.split("\n")).toEqual([
    `would remove ${claudeFile("niwa")}`,
    `would remove ${claudeFile("niwa-workflows")}`,
  ]);
  expect(existsSync(claudeFile("niwa"))).toBe(true);

  const removed = run("uninstall", "--harness", "claude-code");
  expect(removed).toEqual({
    output: [`removed ${claudeFile("niwa")}`, `removed ${claudeFile("niwa-workflows")}`].join("\n"),
    code: 0,
  });
  expect(existsSync(join(home, ".claude", "skills", "niwa"))).toBe(false);
  expect(existsSync(join(home, ".claude", "skills", "niwa-workflows"))).toBe(false);

  // When nothing is installed, uninstall reports absent for the base skill.
  expect(run("uninstall", "--harness", "claude-code").output).toBe(`absent ${claudeFile("niwa")}`);

  // Hand-edited file is skipped without --force.
  run("install", "--harness", "pi", "--skill", "niwa");
  writeFileSync(sharedFile("niwa"), "edited\n");
  const refused = run("uninstall", "--harness", "pi");
  expect(refused.code).toBe(1);
  expect(existsSync(sharedFile("niwa"))).toBe(true);
  expect(run("uninstall", "--harness", "pi", "--force").output).toBe(`removed ${sharedFile("niwa")}`);
});

test("a kind with no skill root, or no kind at all, is refused by name", () => {
  const unknown = run("install", "--harness", "claude-sdk");
  expect(unknown.code).toBe(1);
  expect(unknown.output).toContain('"claude-sdk"');
  expect(unknown.output).toContain("claude-code");
  expect(run("install").output).toContain("--harness");
  expect(run("bogus").code).toBe(1);
  expect(run("install", "--harness", "pi", "--wat").code).toBe(1);
  expect(existsSync(sharedFile())).toBe(false);
});

test("the CLI binary works offline and resolves enabled plugin skills from a running host", async () => {
  const entry = join(import.meta.dir, "..", "bin", "niwa.ts");
  const runBin = async (args: string[], env: Record<string, string | undefined>) => {
    const proc = Bun.spawn(["bun", entry, ...args], { env, cwd, stdout: "pipe", stderr: "pipe" });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  };
  const offlineEnv = { ...process.env, HOME: home, NIWA_HOME: join(home, "no-host") };

  const printed = await runBin(["skill"], offlineEnv);
  expect(printed.exitCode).toBe(0);
  expect(printed.stdout.trimEnd()).toBe(skillText("niwa").trimEnd());

  const printedWorkflows = await runBin(["skill", "niwa-workflows"], offlineEnv);
  expect(printedWorkflows.exitCode).toBe(0);
  expect(printedWorkflows.stdout.trimEnd()).toBe(skillText("niwa-workflows").trimEnd());

  const offlineInstall = await runBin(["skill", "install", "--harness", "claude-code"], offlineEnv);
  expect(offlineInstall.exitCode).toBe(0);
  const offlineOut = offlineInstall.stdout.trim().split("\n");
  expect(offlineOut[0]).toBe(claudeFile("niwa"));
  expect(offlineOut[1]).toContain("note: host not running");
  expect(existsSync(claudeFile("niwa-workflows"))).toBe(false);

  // Start a real host with workflow (niwa-workflows) and a forge-skilled plugin (niwa-forge).
  const hostHome = await tempHome();
  const host = createNiwa({ home: hostHome.path });
  host.use(
    workflow(),
    plugin(
      "fake-forge",
      (api) => {
        api.action(
          action("fake.forge.ping", {
            description: "Ping fake forge.",
            input: z.object({}),
            output: z.object({ ok: z.boolean() }),
            recovery: "repeat",
            effect: "read",
            run: () => ({ ok: true }),
          }),
        );
      },
      { summary: "Fake forge for skill test", skill: "niwa-forge" },
    ),
  );
  await host.serve();
  try {
    const onlineEnv = { ...process.env, HOME: home, NIWA_HOME: hostHome.path };
    const listed = await runBin(["skill", "list"], onlineEnv);
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout.trim().split("\n")).toEqual([
      "niwa (enabled)",
      "niwa-apps (available)",
      "niwa-forge (enabled)",
      "niwa-memory (available)",
      "niwa-rin (available)",
      "niwa-workflows (enabled)",
    ]);

    const installed = await runBin(["skill", "install", "--harness", "pi"], onlineEnv);
    expect(installed.exitCode).toBe(0);
    expect(installed.stdout.trim().split("\n")).toEqual([
      sharedFile("niwa"),
      sharedFile("niwa-forge"),
      sharedFile("niwa-workflows"),
    ]);
    expect(existsSync(sharedFile("niwa-apps"))).toBe(false);
    expect(existsSync(sharedFile("niwa-memory"))).toBe(false);
    expect(existsSync(sharedFile("niwa-rin"))).toBe(false);
  } finally {
    await host.close();
    await hostHome.cleanup();
  }
});

test("the MCP server tells an agent where the skills are", async () => {
  const mcp = createMcpServer({ home });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await mcp.connect(serverSide);
  await client.connect(clientSide);
  const instructions = client.getInstructions() ?? "";
  expect(instructions).toContain("niwa skill`");
  expect(instructions).toContain("niwa skill list`");
  expect(instructions).toContain("niwa skill install --harness <your harness kind>");
  await client.close();
  await mcp.close();
});
