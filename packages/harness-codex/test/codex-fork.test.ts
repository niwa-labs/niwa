import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Unavailable, promptFromText } from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import { codexControl } from "../src/control.ts";
import type { CodexSessionControl } from "../src/control.ts";
import { CODEX_CAPABILITIES, codexSides } from "../src/index.ts";

/**
 * Stand-in for `codex app-server --stdio` implementing `thread/start`, `thread/fork`, and `turn/start`.
 */
const FAKE_CODEX = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.FAKE_DIR;
const parentThread = "11111111-2222-3333-4444-555555555555";
const childThread = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

appendFileSync(
  join(dir, "spawns.log"),
  JSON.stringify({ pid: process.pid, token: process.env.TEST_TOKEN ?? null, argv: process.argv.slice(2) }) + "\\n",
);

const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let nl = buffer.indexOf("\\n"); nl !== -1; nl = buffer.indexOf("\\n")) {
    const req = JSON.parse(buffer.slice(0, nl));
    buffer = buffer.slice(nl + 1);
    if (req.id === undefined) continue;
    appendFileSync(join(dir, "requests.log"), JSON.stringify({ pid: process.pid, method: req.method, params: req.params }) + "\\n");

    if (req.method === "initialize") {
      send({ id: req.id, result: { userAgent: "fake-codex" } });
    } else if (req.method === "thread/start") {
      send({ id: req.id, result: { thread: { id: parentThread, status: { type: "idle" } }, model: "fake-model" } });
    } else if (req.method === "thread/fork") {
      if (process.env.FAKE_FORK_ERR) {
        send({ id: req.id, error: { code: -32000, message: process.env.FAKE_FORK_ERR } });
        continue;
      }
      const nextId = process.env.FAKE_SAME_ID === "1" ? req.params.threadId : childThread;
      send({
        id: req.id,
        result: {
          thread: { id: nextId, forkedFromId: req.params.threadId, status: { type: "idle" } },
          model: "fake-model",
        },
      });
    } else if (req.method === "turn/start") {
      send({ id: req.id, result: { turn: { id: "turn-1", status: "inProgress" } } });
      send({ method: "turn/started", params: { threadId: req.params.threadId, turn: { id: "turn-1", status: "inProgress" } } });
      const hold = process.env.FAKE_HOLD === "1" || req.params.input?.[0]?.text === "busy";
      if (!hold) {
        send({ method: "turn/completed", params: { threadId: req.params.threadId, turn: { id: "turn-1", status: "completed" } } });
      }
    } else {
      send({ id: req.id, result: {} });
    }
  }
});
`;

let dir = "";
let bin = "";
const controls: CodexSessionControl[] = [];

beforeEach(async () => {
  dir = await tempDir("codex-fork");
  bin = join(dir, "codex");
  await writeFile(bin, FAKE_CODEX);
  await chmod(bin, 0o755);
  process.env.FAKE_DIR = dir;
});

afterEach(async () => {
  delete process.env.FAKE_DIR;
  delete process.env.FAKE_FORK_ERR;
  delete process.env.FAKE_SAME_ID;
  delete process.env.FAKE_HOLD;
  for (const c of controls.splice(0)) await c.dispose();
  await rm(dir, { recursive: true, force: true });
});

const readJsonl = async (name: string) =>
  (await readFile(join(dir, name), "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

test("codex declares fork capability", () => {
  expect(codexSides.control?.fork).toBe(true);
  expect(CODEX_CAPABILITIES.control.fork).toEqual({ supported: true, status: "admitted" });
});

test("codex fork runs thread/fork in a fresh process, preserves parent, and honors lastTurnId", async () => {
  const c = codexControl({ harness: "codex-fork", binary: bin, home: dir });
  controls.push(c);

  const started = await c.start({
    prompt: promptFromText("hello"),
    cwd: dir,
    env: { TEST_TOKEN: "parent-tok" },
  });
  const deadline = Date.now() + 5_000;
  while ((await c.state(started.session)) === "running") {
    if (Date.now() > deadline) throw new Error("turn did not finish");
    await Bun.sleep(10);
  }

  const named: string[] = [];
  const forked = await c.fork!(started.session, {
    cwd: dir,
    at: "turn-1",
    env: { TEST_TOKEN: "child-tok" },
    systemAppend: "child-append",
    servers: [
      {
        name: "niwa",
        command: "/usr/bin/niwa",
        args: ["--stdio"],
        env: { NIWA_SESSION_MARK: "child-mark", NIWA_VISIBLE: "task.create", NIWA_ID: "child-tok" },
        tools: ["task_create"],
      },
      {
        name: "external",
        command: "/usr/bin/external",
        args: [],
        env: {},
        tools: ["read"],
      },
    ],
    named: (child) => {
      named.push(child.native);
    },
  });

  expect(forked.session.native).toBe("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
  expect(forked.session.native).not.toBe(started.session.native);
  expect(forked.at).toBe("turn-1");
  expect(named).toEqual([forked.session.native]);

  const spawns = await readJsonl("spawns.log");
  expect(spawns).toHaveLength(2);
  expect(spawns[0]).toMatchObject({ token: "parent-tok" });
  expect(spawns[1]).toMatchObject({ token: "child-tok" });
  expect(spawns[1]?.["pid"]).not.toBe(spawns[0]?.["pid"]);

  const reqs = await readJsonl("requests.log");
  const forkReq = reqs.find((r) => r["method"] === "thread/fork");
  expect(forkReq).toBeDefined();
  expect(forkReq?.["pid"]).toBe(spawns[1]?.["pid"]);
  expect(forkReq?.["params"]).toMatchObject({
    threadId: started.session.native,
    excludeTurns: true,
    lastTurnId: "turn-1",
    cwd: dir,
    developerInstructions: "child-append",
    config: {
      mcp_servers: {
        niwa: {
          command: "/usr/bin/niwa",
          args: ["--stdio"],
          env: { NIWA_SESSION_MARK: "child-mark", NIWA_VISIBLE: "task.create", NIWA_ID: "child-tok" },
          enabled_tools: ["task_create"],
          default_tools_approval_mode: "approve",
          enabled: true,
        },
        external: {
          command: "/usr/bin/external",
          args: [],
          enabled_tools: ["read"],
          enabled: true,
        },
      },
      "features.apps": false,
      "features.plugins": false,
    },
  });
  const forkMcp = ((forkReq?.["params"] as Record<string, unknown>)?.["config"] as Record<string, unknown>)?.["mcp_servers"] as Record<string, Record<string, unknown>>;
  expect(forkMcp["external"]).not.toHaveProperty("default_tools_approval_mode");

  // Closing child leaves parent warm and idle.
  await c.close!(forked.session);
  expect(await c.state(forked.session)).toBe("unknown");
  expect(await c.state(started.session)).toBe("idle");
});

test("codex fork rejects errors, same-id responses, named failures, and busy parents cleanly", async () => {
  const c = codexControl({ harness: "codex-fork", binary: bin, home: dir });
  controls.push(c);

  const started = await c.start({ prompt: promptFromText(""), cwd: dir });

  process.env.FAKE_FORK_ERR = "thread not found";
  await expect(c.fork!(started.session)).rejects.toBeInstanceOf(Unavailable);
  delete process.env.FAKE_FORK_ERR;

  process.env.FAKE_SAME_ID = "1";
  await expect(c.fork!(started.session)).rejects.toThrow("distinct thread id");
  delete process.env.FAKE_SAME_ID;

  await expect(
    c.fork!(started.session, {
      named: () => {
        throw new Error("db failed");
      },
    }),
  ).rejects.toThrow("db failed");
  expect(await c.state(started.session)).toBe("idle");

  process.env.FAKE_HOLD = "1";
  await c.send(started.session, "busy");
  await expect(c.fork!(started.session)).rejects.toThrow("running");
});
