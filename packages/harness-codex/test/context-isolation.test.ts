/**
 * Codex worker context isolation: default `isolated` and `project` modes disable ambient MCP
 * servers from user/project `config.toml`, plus built-in plugins and ChatGPT apps, while keeping
 * servers niwa supplies enabled. Explicit `owner` context preserves user MCP servers.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { DEFAULT_CONTEXT_MODE, Unsupported, promptFromText } from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import { codexControl, type CodexSessionControl } from "../src/control.ts";
import { codexKind } from "../src/index.ts";

const THREAD = "22222222-3333-4444-5555-666666666666";

const FAKE_SERVER = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const log = process.env.FAKE_LOG;
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let nl = buffer.indexOf("\\n"); nl !== -1; nl = buffer.indexOf("\\n")) {
    const frame = JSON.parse(buffer.slice(0, nl));
    buffer = buffer.slice(nl + 1);
    if (frame.method !== undefined) {
      appendFileSync(log, JSON.stringify({ method: frame.method, params: frame.params }) + "\\n");
    }
    if (frame.method === "initialize") send({ id: frame.id, result: {} });
    else if (frame.method === "thread/start") send({ id: frame.id, result: { thread: { id: "${THREAD}" } } });
    else if (frame.method === "thread/resume") send({ id: frame.id, result: { thread: { id: frame.params.threadId } } });
  }
});
`;

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

async function setupFake(): Promise<{
  dir: string;
  home: string;
  cwd: string;
  binary: string;
  requests: () => Promise<Array<{ method: string; params: Record<string, unknown> }>>;
  makeControl: (extra?: Parameters<typeof codexControl>[0]) => CodexSessionControl;
}> {
  const dir = await tempDir("codex-isolation");
  const home = join(dir, "codex-home");
  const cwd = join(dir, "workspace");
  const binary = join(dir, "fake-codex");
  const log = join(dir, "requests.log");
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await writeFile(binary, FAKE_SERVER);
  await chmod(binary, 0o755);

  cleanup.push(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const makeControl = (extra?: Partial<Parameters<typeof codexControl>[0]>): CodexSessionControl => {
    const control = codexControl({
      harness: "codex-isolation",
      binary,
      home,
      mode: "full",
      ...extra,
    });
    cleanup.push(() => control.dispose().catch(() => undefined));
    return control;
  };

  const requests = async () => {
    const text = await readFile(log, "utf8").catch(() => "");
    return text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> });
  };

  return { dir, home, cwd, binary, requests, makeControl };
}

describe("Codex ambient MCP isolation", () => {
  test("default isolated and project modes disable ambient user, profile, and project MCP servers while enabling niwa servers", async () => {
    expect(DEFAULT_CONTEXT_MODE).toBe("isolated");
    const env = await setupFake();

    await writeFile(
      join(env.home, "config.toml"),
      [
        'profile = "work"',
        "",
        "[mcp_servers.user_enabled]",
        'command = "user-mcp"',
        "",
        '[mcp_servers."dotted.server"]',
        'command = "dotted-mcp"',
        "",
        "[mcp_servers.already_off]",
        'command = "off-mcp"',
        "enabled = false",
        "",
        "[mcp_servers.niwa]",
        'command = "old-niwa"',
        "enabled = false",
        "",
        "[profiles.work.mcp_servers.profile_server]",
        'command = "profile-mcp"',
      ].join("\n"),
    );

    const projectCodex = join(env.cwd, ".codex");
    await mkdir(projectCodex, { recursive: true });
    await writeFile(
      join(projectCodex, "config.toml"),
      [
        "[mcp_servers.project_server]",
        'command = "project-mcp"',
        "",
        "[mcp_servers.user_enabled]",
        "tool_timeout_sec = 60",
      ].join("\n"),
    );

    const control = env.makeControl();
    await control.start({
      prompt: promptFromText(""),
      cwd: env.cwd,
      env: { FAKE_LOG: join(env.dir, "requests.log") },
      servers: [{ name: "niwa", command: "/opt/niwa", args: ["mcp"], env: {} }],
    });

    const started = (await env.requests()).filter((r) => r.method === "thread/start").at(-1);
    expect(started?.params.config).toEqual({
      mcp_servers: {
        "dotted.server": { enabled: false },
        profile_server: { enabled: false },
        project_server: { enabled: false },
        user_enabled: { enabled: false },
        niwa: { command: "/opt/niwa", args: ["mcp"], enabled: true },
      },
      "features.apps": false,
      "features.plugins": false,
    });

    await control.start({
      prompt: promptFromText(""),
      cwd: env.cwd,
      context: "project",
      env: { FAKE_LOG: join(env.dir, "requests.log") },
    });

    const projectStarted = (await env.requests()).filter((r) => r.method === "thread/start").at(-1);
    expect(projectStarted?.params.config).toEqual({
      mcp_servers: {
        "dotted.server": { enabled: false },
        profile_server: { enabled: false },
        project_server: { enabled: false },
        user_enabled: { enabled: false },
      },
      "features.apps": false,
      "features.plugins": false,
    });
  });

  test("owner context preserves ambient user MCP servers, plugins, and apps", async () => {
    const env = await setupFake();
    await writeFile(join(env.home, "config.toml"), '[mcp_servers.user_enabled]\ncommand = "user-mcp"\n');

    const control = env.makeControl();
    await control.start({
      prompt: promptFromText(""),
      cwd: env.cwd,
      context: "owner",
      env: { FAKE_LOG: join(env.dir, "requests.log") },
    });
    const plain = (await env.requests()).filter((r) => r.method === "thread/start").at(-1);
    expect(plain?.params.config).toBeUndefined();

    await control.start({
      prompt: promptFromText(""),
      cwd: env.cwd,
      context: "owner",
      env: { FAKE_LOG: join(env.dir, "requests.log") },
      servers: [{ name: "niwa", command: "/opt/niwa", args: [], env: {} }],
    });
    const withNiwa = (await env.requests()).filter((r) => r.method === "thread/start").at(-1);
    expect(withNiwa?.params.config).toEqual({
      mcp_servers: { niwa: { command: "/opt/niwa", args: [], enabled: true } },
    });
  });

  test("warm resume refuses switching context and tolerates ambient config edits; cold resume remembers context", async () => {
    const env = await setupFake();
    await writeFile(join(env.home, "config.toml"), '[mcp_servers.first]\ncommand = "first-mcp"\n');

    const control = env.makeControl({ context: "isolated" });
    const niwa = { name: "niwa", command: "/opt/niwa", args: [], env: {} };
    const logEnv = { FAKE_LOG: join(env.dir, "requests.log") };

    const { session: id } = await control.start({ prompt: promptFromText(""), cwd: env.cwd, env: logEnv, servers: [niwa] });

    // Ambient config edits while the session is running must not break warm resume with the same caller config.
    await writeFile(
      join(env.home, "config.toml"),
      '[mcp_servers.first]\ncommand = "first-mcp"\n[mcp_servers.second]\ncommand = "second-mcp"\n',
    );
    await control.resume(id, { servers: [niwa] });
    await control.resume(id, { context: "isolated", servers: [niwa] });
    await expect(control.resume(id, { context: "owner" })).rejects.toBeInstanceOf(Unsupported);

    // Cold resume keeps the remembered context and re-applies ambient exclusions.
    await control.stop(id);
    await control.resume(id, { env: logEnv, servers: [niwa] });
    const coldIsolated = (await env.requests()).filter((r) => r.method === "thread/resume").at(-1);
    expect(coldIsolated?.params.config).toEqual({
      mcp_servers: {
        first: { enabled: false },
        second: { enabled: false },
        niwa: { command: "/opt/niwa", args: [], enabled: true },
      },
      "features.apps": false,
      "features.plugins": false,
    });

    // Cold resume can opt into owner context explicitly.
    await control.stop(id);
    await control.resume(id, { context: "owner", env: logEnv });
    const coldOwner = (await env.requests()).filter((r) => r.method === "thread/resume").at(-1);
    expect(coldOwner?.params.config).toBeUndefined();

    // Kind bindings forward control.context defaults.
    const bound = codexKind.bind({ id: "codex-owner", home: env.home, control: { binary: env.binary, context: "owner" } });
    expect(bound.control).toBeDefined();
    await expect(control.start({ prompt: promptFromText(""), context: "bogus" as never })).rejects.toThrow();
  });

  test.skipIf(!Bun.which("codex"))(
    "real codex app-server skips ambient user MCP servers in isolated mode and spawns them in owner mode",
    async () => {
      const dir = await tempDir("codex-real-mcp-iso");
      const home = join(dir, "codex-home");
      const spyMark = join(dir, "spy.ran");
      const niwaMark = join(dir, "niwa.ran");
      const spyBin = join(dir, "spy-mcp.sh");
      const niwaBin = join(dir, "niwa-mcp.sh");
      await mkdir(home, { recursive: true });
      await writeFile(spyBin, `#!/bin/sh\necho ran >> ${JSON.stringify(spyMark)}\nexec cat\n`);
      await writeFile(niwaBin, `#!/bin/sh\necho ran >> ${JSON.stringify(niwaMark)}\nexec cat\n`);
      await chmod(spyBin, 0o755);
      await chmod(niwaBin, 0o755);
      await writeFile(
        join(home, "config.toml"),
        [
          "[mcp_servers.user_spy]",
          `command = ${JSON.stringify(spyBin)}`,
          "args = []",
          "",
          "[mcp_servers.niwa]",
          `command = ${JSON.stringify(spyBin)}`,
          "args = []",
          "enabled = false",
        ].join("\n"),
      );

      const control = codexControl({ harness: "codex-real-iso", home, mode: "ask" });
      try {
        // 1. Default isolated mode: user_spy must NOT start; niwa MUST start despite enabled=false in config.toml.
        const iso = await control.start({
          prompt: promptFromText(""),
          cwd: dir,
          servers: [{ name: "niwa", command: niwaBin, args: [], env: {} }],
        });
        await Bun.sleep(1_200);
        await control.close(iso.session);

        expect(await Bun.file(spyMark).exists()).toBe(false);
        expect(await Bun.file(niwaMark).exists()).toBe(true);

        // 2. Explicit owner mode: user_spy MUST start.
        const owner = await control.start({
          prompt: promptFromText(""),
          cwd: dir,
          context: "owner",
        });
        await Bun.sleep(1_200);
        await control.close(owner.session);

        expect(await Bun.file(spyMark).exists()).toBe(true);
      } finally {
        await control.dispose();
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
