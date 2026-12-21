import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Unavailable, Unsupported, promptFromText } from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import { zcodeControl } from "../src/control.ts";
import type { ZcodeSessionControl } from "../src/control.ts";
import { ZCODE_CAPABILITIES, zcodeSides } from "../src/index.ts";

/**
 * Stand-in for `zcode app-server --stdio` implementing the verified `session/fork` RPC semantics:
 * - `session/fork` runs on the parent process, copies messages into a new session id, and initializes it.
 * - `session/close` releases the child runtime from the parent process without deleting persistence.
 * - `session/resume` opens the persisted child session in its own independent process.
 */
const FAKE_ZCODE = `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.FAKE_DIR;
const dbFile = join(dir, "sessions.json");
const faultFile = join(dir, "fault.json");
const readFault = () => existsSync(faultFile) ? JSON.parse(readFileSync(faultFile, "utf8")) : {};
const loadDb = () => existsSync(dbFile) ? JSON.parse(readFileSync(dbFile, "utf8")) : { seq: 0, sessions: {} };
const saveDb = (db) => writeFileSync(dbFile, JSON.stringify(db, null, 2));

appendFileSync(
  join(dir, "spawns.log"),
  JSON.stringify({ pid: process.pid, token: process.env.TEST_TOKEN ?? null, argv: process.argv.slice(2) }) + "\\n",
);

const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let nl = buffer.indexOf("\\n"); nl !== -1; nl = buffer.indexOf("\\n")) {
    const req = JSON.parse(buffer.slice(0, nl));
    buffer = buffer.slice(nl + 1);
    appendFileSync(join(dir, "requests.log"), JSON.stringify({ pid: process.pid, method: req.method, params: req.params }) + "\\n");
    const db = loadDb();
    if (req.method === "runtime/capabilities") {
      send({ id: req.id, result: { protocolVersion: 1, capabilities: {} } });
    } else if (req.method === "session/create") {
      const id = "sess_fake_" + String(++db.seq);
      db.sessions[id] = { mode: req.params.mode ?? "edit", messages: [], active: true };
      saveDb(db);
      send({ id: req.id, result: { session: { sessionId: id, status: "idle", mode: req.params.mode ?? "edit", model: { providerId: "fake", modelId: "m1" } } } });
    } else if (req.method === "session/subscribe") {
      send({ id: req.id, result: { ok: true, seq: 0 } });
    } else if (req.method === "session/send") {
      const s = db.sessions[req.params.sessionId];
      if (!s) { send({ id: req.id, error: { code: -1, message: "not found" } }); continue; }
      const uId = "msg_u_" + String(s.messages.length + 1);
      const aId = "msg_a_" + String(s.messages.length + 2);
      const turnId = "turn_" + String(s.messages.length + 1);
      s.messages.push(
        {
          info: { messageId: uId, sessionId: req.params.sessionId, role: "user", time: { created: 1 }, agent: "build" },
          parts: [{ partId: "p1", sessionId: req.params.sessionId, messageId: uId, type: "text", text: req.params.content }],
        },
        {
          info: {
            messageId: aId,
            sessionId: req.params.sessionId,
            role: "assistant",
            parentMessageId: uId,
            time: { created: 2 },
            agent: "build",
            path: { cwd: dir, root: dir },
            cost: 0,
            tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          },
          parts: [{ partId: "p2", sessionId: req.params.sessionId, messageId: aId, type: "text", text: "reply" }],
        },
      );
      saveDb(db);
      send({ id: req.id, result: { accepted: true, sessionId: req.params.sessionId, inputId: req.params.inputId, messageId: uId } });
      send({ method: "session/event", params: { eventId: "e1", sessionId: req.params.sessionId, turnId, seq: 1, timestamp: 1, type: "turn.started", payload: {} } });
      send({ method: "session/event", params: { eventId: "e2", sessionId: req.params.sessionId, turnId, seq: 2, timestamp: 2, type: "turn.completed", payload: { response: "reply", tokenCount: 0, toolCallCount: 0, duration: 0, resultType: "success", inputId: req.params.inputId } } });
    } else if (req.method === "session/messages") {
      const s = db.sessions[req.params.sessionId];
      send({ id: req.id, result: { sessionId: req.params.sessionId, messages: s ? s.messages : [] } });
    } else if (req.method === "session/fork") {
      const fault = readFault();
      if (fault.error) {
        send({ id: req.id, error: { code: -32000, message: fault.error } });
        continue;
      }
      const parent = db.sessions[req.params.sessionId];
      if (!parent) { send({ id: req.id, error: { code: -32000, message: "missing parent" } }); continue; }
      const childId = fault.sameId ? req.params.sessionId : req.params.sessionId + "_fork_" + String(++db.seq);
      const targetMsg = req.params.target?.messageId;
      const idx = targetMsg ? parent.messages.findIndex((m) => m.info.messageId === targetMsg) : parent.messages.length - 1;
      const copied = (idx >= 0 ? parent.messages.slice(0, idx + 1) : parent.messages).map((m) => ({
        ...m,
        info: { ...m.info, sessionId: childId },
      }));
      db.sessions[childId] = { mode: parent.mode, messages: copied, active: true };
      saveDb(db);
      send({
        id: req.id,
        result: {
          forkedSessionId: childId,
          parentSessionId: req.params.sessionId,
          targetMessageId: targetMsg,
          response: "forked",
          snapshot: { sessionId: childId, status: "idle", mode: parent.mode, model: { providerId: "fake", modelId: "m1" } },
        },
      });
    } else if (req.method === "session/close") {
      // Detach runtime only; preserve persisted session in db.sessions.
      const s = db.sessions[req.params.sessionId];
      if (s) s.active = false;
      saveDb(db);
      send({ id: req.id, result: { closed: Boolean(s) } });
    } else if (req.method === "session/resume") {
      const s = db.sessions[req.params.sessionId];
      if (!s) { send({ id: req.id, error: { code: -32000, message: "persisted child missing" } }); continue; }
      s.active = true;
      saveDb(db);
      send({ id: req.id, result: { session: { sessionId: req.params.sessionId, status: "idle", mode: s.mode, model: { providerId: "fake", modelId: "m1" } } } });
    } else {
      send({ id: req.id, result: {} });
    }
  }
});
`;

let dir = "";
let bin = "";
const controls: ZcodeSessionControl[] = [];

beforeEach(async () => {
  dir = await tempDir("zcode-fork");
  bin = join(dir, "zcode");
  await writeFile(bin, FAKE_ZCODE);
  await chmod(bin, 0o755);
  process.env.FAKE_DIR = dir;
});

afterEach(async () => {
  delete process.env.FAKE_DIR;
  delete process.env.FAKE_FORK_ERR;
  delete process.env.FAKE_SAME_ID;
  for (const c of controls.splice(0)) await c.dispose();
  await rm(dir, { recursive: true, force: true });
});

const readJsonl = async (name: string) =>
  (await readFile(join(dir, name), "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

async function waitIdle(control: ZcodeSessionControl, id: Awaited<ReturnType<ZcodeSessionControl["start"]>>["session"]) {
  const deadline = Date.now() + 5_000;
  while ((await control.state(id)) === "running") {
    if (Date.now() > deadline) throw new Error("turn did not finish");
    await Bun.sleep(10);
  }
}

test("zcode declares fork capability", () => {
  expect(zcodeSides.control?.fork).toBe(true);
  expect(ZCODE_CAPABILITIES.control.fork).toEqual({ supported: true, status: "admitted" });
});

test("zcode fork calls session/fork, detaches child from parent process, and resumes child in its own OS process", async () => {
  const c = zcodeControl({ harness: "zcode-fork", binary: bin, stopGraceMs: 200 });
  controls.push(c);

  const started = await c.start({ prompt: promptFromText("hi"), cwd: dir, env: { TEST_TOKEN: "parent-tok" } });
  await waitIdle(c, started.session);

  const named: string[] = [];
  const forked = await c.fork!(started.session, {
    cwd: dir,
    env: { TEST_TOKEN: "child-tok" },
    named: (child) => {
      named.push(child.native);
    },
  });

  expect(forked.session.native).not.toBe(started.session.native);
  expect(forked.at).toBe("msg_a_2");
  expect(named).toEqual([forked.session.native]);

  const spawns = await readJsonl("spawns.log");
  expect(spawns).toHaveLength(2);
  expect(spawns[0]).toMatchObject({ token: "parent-tok" });
  expect(spawns[1]).toMatchObject({ token: "child-tok" });
  expect(spawns[1]?.["pid"]).not.toBe(spawns[0]?.["pid"]);

  const reqs = await readJsonl("requests.log");
  const parentPid = spawns[0]?.["pid"];
  const childPid = spawns[1]?.["pid"];
  expect(
    reqs.some(
      (r) =>
        r["pid"] === parentPid &&
        r["method"] === "session/fork" &&
        (r["params"] as { sessionId: string; target: { kind: string; messageId: string } }).target.kind === "message" &&
        (r["params"] as { target: { messageId: string } }).target.messageId === "msg_a_2",
    ),
  ).toBe(true);
  expect(
    reqs.some(
      (r) =>
        r["pid"] === parentPid &&
        r["method"] === "session/close" &&
        (r["params"] as { sessionId: string }).sessionId === forked.session.native,
    ),
  ).toBe(true);
  expect(
    reqs.some(
      (r) =>
        r["pid"] === childPid &&
        r["method"] === "session/resume" &&
        (r["params"] as { sessionId: string }).sessionId === forked.session.native,
    ),
  ).toBe(true);

  // Closing child leaves parent warm and idle; closing parent leaves child independent.
  await c.close!(forked.session);
  expect(await c.state(forked.session)).toBe("unknown");
  expect(await c.state(started.session)).toBe("idle");
});

test("zcode fork refuses empty session, systemAppend, server errors, and same-id responses", async () => {
  const c = zcodeControl({ harness: "zcode-fork", binary: bin, stopGraceMs: 200 });
  controls.push(c);

  const empty = await c.start({ prompt: promptFromText(""), cwd: dir });
  await expect(c.fork!(empty.session)).rejects.toThrow("no messages");

  await expect(c.fork!(empty.session, { systemAppend: "nope" })).rejects.toBeInstanceOf(Unsupported);

  await c.send(empty.session, "seed");
  await waitIdle(c, empty.session);

  await writeFile(join(dir, "fault.json"), JSON.stringify({ error: "No workspace checkpoint is available yet." }));
  await expect(c.fork!(empty.session)).rejects.toBeInstanceOf(Unavailable);

  await writeFile(join(dir, "fault.json"), JSON.stringify({ sameId: true }));
  await expect(c.fork!(empty.session)).rejects.toThrow("distinct session id");

  await rm(join(dir, "fault.json"), { force: true });
  expect(await c.state(empty.session)).toBe("idle");
});
