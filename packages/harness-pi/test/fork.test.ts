import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Unavailable, Unsupported, promptFromText } from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import { PiControl } from "../src/control.ts";
import { piSides, PI_CAPABILITIES } from "../src/index.ts";

/**
 * Fake `pi --mode rpc` implementing pi 1.6.0's actual in-place session replacement semantics:
 * - `clone` branches at the current head into a new sessionId/sessionFile on disk.
 * - `fork` requires a user-message `entryId`, branches before it, and returns `{ text, cancelled }`.
 * - Both replace the active session inside the process that receives the command.
 */
const FAKE_PI = `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.FAKE_DIR;
const args = process.argv.slice(2);
const sessionArgIdx = args.indexOf("--session");
let sessionFile = sessionArgIdx !== -1 ? args[sessionArgIdx + 1] : (process.env.FAKE_NO_SAVE === "1" ? null : join(dir, "pi-parent.jsonl"));
let sessionId = "pi-parent";
let entries = [];

if (sessionFile && existsSync(sessionFile)) {
  const lines = readFileSync(sessionFile, "utf8").trim().split("\\n").filter(Boolean);
  const header = JSON.parse(lines[0]);
  sessionId = header.id;
  entries = lines.slice(1).map((line) => JSON.parse(line));
}

appendFileSync(
  join(dir, "spawns.log"),
  JSON.stringify({ pid: process.pid, args, token: process.env.TEST_TOKEN ?? null, initialSession: sessionId }) + "\\n",
);

const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const writeSessionFile = (file, id, parentSession, list) => {
  const header = { type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: process.cwd(), ...(parentSession ? { parentSession } : {}) };
  writeFileSync(file, [header, ...list].map((x) => JSON.stringify(x)).join("\\n") + "\\n");
};

let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let nl = buffer.indexOf("\\n"); nl !== -1; nl = buffer.indexOf("\\n")) {
    const frame = JSON.parse(buffer.slice(0, nl));
    buffer = buffer.slice(nl + 1);
    appendFileSync(join(dir, "requests.log"), JSON.stringify({ pid: process.pid, sessionId, frame }) + "\\n");

    if (frame.type === "get_state") {
      send({
        type: "response",
        id: frame.id,
        command: "get_state",
        success: true,
        data: {
          sessionId,
          ...(sessionFile ? { sessionFile } : {}),
          isStreaming: false,
          isCompacting: false,
          steeringMode: "one-at-a-time",
          followUpMode: "one-at-a-time",
          autoCompactionEnabled: true,
          messageCount: entries.length,
          pendingMessageCount: 0,
        },
      });
    } else if (frame.type === "prompt") {
      if (process.env.FAKE_HOLD === "1" || frame.message === "busy") {
        send({ type: "response", id: frame.id, command: "prompt", success: true, data: { disposition: "started" } });
        send({ type: "agent_start" });
      } else {
        const userEntry = { type: "message", id: "u-" + (entries.length + 1), parentId: entries.at(-1)?.id ?? null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: frame.message } };
        const asstEntry = { type: "message", id: "a-" + (entries.length + 2), parentId: userEntry.id, timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", content: "ok:" + sessionId } };
        entries.push(userEntry, asstEntry);
        if (!sessionFile) sessionFile = join(dir, sessionId + ".jsonl");
        if (process.env.FAKE_NO_SAVE !== "1") {
          writeSessionFile(sessionFile, sessionId, null, entries);
        }
        send({ type: "response", id: frame.id, command: "prompt", success: true, data: { disposition: "started" } });
        send({ type: "agent_start" });
        send({ type: "agent_end", messages: [asstEntry.message], willRetry: false });
        send({ type: "agent_settled", aborted: false });
      }
    } else if (frame.type === "clone") {
      if (process.env.FAKE_CANCEL === "1") {
        send({ type: "response", id: frame.id, command: "clone", success: true, data: { cancelled: true } });
        continue;
      }
      if (process.env.FAKE_SAME_ID === "1") {
        send({ type: "response", id: frame.id, command: "clone", success: true, data: { cancelled: false } });
        continue;
      }
      const parentFile = sessionFile;
      sessionId = sessionId + "-clone";
      sessionFile = join(dir, sessionId + ".jsonl");
      writeSessionFile(sessionFile, sessionId, parentFile, entries);
      send({ type: "response", id: frame.id, command: "clone", success: true, data: { cancelled: false } });
    } else if (frame.type === "fork") {
      if (process.env.FAKE_CANCEL === "1") {
        send({ type: "response", id: frame.id, command: "fork", success: true, data: { text: "", cancelled: true } });
        continue;
      }
      const idx = entries.findIndex((e) => e.id === frame.entryId);
      if (idx === -1 || entries[idx].message?.role !== "user") {
        send({ type: "response", id: frame.id, command: "fork", success: false, error: "Invalid entry ID for forking" });
        continue;
      }
      const parentFile = sessionFile;
      const selectedText = entries[idx].message.content;
      const kept = entries.slice(0, idx);
      sessionId = sessionId + "-fork-" + frame.entryId;
      sessionFile = join(dir, sessionId + ".jsonl");
      writeSessionFile(sessionFile, sessionId, parentFile, kept);
      entries = kept;
      send({ type: "response", id: frame.id, command: "fork", success: true, data: { text: selectedText, cancelled: false } });
    } else {
      send({ type: "response", id: frame.id, command: frame.type, success: false, error: "unsupported" });
    }
  }
});
`;

let dir: string;
let bin: string;

beforeEach(async () => {
  dir = await tempDir("pi-fork");
  bin = join(dir, "pi");
  await writeFile(bin, FAKE_PI);
  await chmod(bin, 0o755);
  process.env.FAKE_DIR = dir;
});

afterEach(async () => {
  delete process.env.FAKE_DIR;
  delete process.env.FAKE_HOLD;
  delete process.env.FAKE_CANCEL;
  delete process.env.FAKE_SAME_ID;
  delete process.env.FAKE_NO_SAVE;
  await rm(dir, { recursive: true, force: true });
});

const readJsonl = async (name: string) =>
  (await readFile(join(dir, name), "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

async function waitIdle(control: PiControl, id: Awaited<ReturnType<PiControl["start"]>>["session"]) {
  const deadline = Date.now() + 5_000;
  while ((await control.state(id)) === "running") {
    if (Date.now() > deadline) throw new Error("turn did not finish");
    await Bun.sleep(10);
  }
}

test("pi declares fork capability", () => {
  expect(piSides.control?.fork).toBe(true);
  expect(PI_CAPABILITIES.control.fork).toEqual({ supported: true, status: "admitted" });
});

test("fork at head spawns an independent child process using clone and preserves the parent", async () => {
  const control = new PiControl({ harness: "pi-fork", binary: bin, home: join(dir, "home"), cwd: dir, settleMs: 10 });
  try {
    const started = await control.start({
      prompt: promptFromText("hello parent"),
      cwd: dir,
      env: { TEST_TOKEN: "parent-tok" },
    });
    await waitIdle(control, started.session);

    const named: string[] = [];
    const forked = await control.fork(started.session, {
      cwd: dir,
      env: { TEST_TOKEN: "child-tok" },
      named: (child) => {
        named.push(child.native);
      },
    });

    expect(forked.session.native).toBe("pi-parent-clone");
    expect(forked.session.native).not.toBe(started.session.native);
    expect(named).toEqual(["pi-parent-clone"]);
    expect(forked.mode).toBe("full");

    const spawns = await readJsonl("spawns.log");
    expect(spawns).toHaveLength(2);
    expect(spawns[0]).toMatchObject({ token: "parent-tok", initialSession: "pi-parent" });
    expect(spawns[1]).toMatchObject({ token: "child-tok", initialSession: "pi-parent" });
    expect(spawns[1]?.["pid"]).not.toBe(spawns[0]?.["pid"]);

    const reqs = await readJsonl("requests.log");
    const parentPid = spawns[0]?.["pid"];
    const childPid = spawns[1]?.["pid"];
    expect(reqs.some((r) => r["pid"] === parentPid && (r["frame"] as { type: string }).type === "clone")).toBe(false);
    expect(reqs.some((r) => r["pid"] === childPid && (r["frame"] as { type: string }).type === "clone")).toBe(true);

    // Child file recorded parentSession.
    const childHeader = JSON.parse((await readFile(join(dir, "pi-parent-clone.jsonl"), "utf8")).split("\n")[0]!);
    expect(childHeader.parentSession).toBe(join(dir, "pi-parent.jsonl"));

    // Closing child leaves parent live and idle; parent can still accept turns.
    await control.close(forked.session);
    expect(await control.state(forked.session)).toBe("unknown");
    expect(await control.state(started.session)).toBe("idle");
    const receipt = await control.send(started.session, "still alive");
    expect(receipt.status).toBe("started");
    await waitIdle(control, started.session);
  } finally {
    await control.dispose();
  }
});

test("fork with explicit user-message entryId sends fork command and rejects invalid entryId", async () => {
  const control = new PiControl({ harness: "pi-fork", binary: bin, home: join(dir, "home"), cwd: dir, settleMs: 10 });
  try {
    const started = await control.start({ prompt: promptFromText("first"), cwd: dir });
    await waitIdle(control, started.session);
    await control.send(started.session, "second");
    await waitIdle(control, started.session);

    const forked = await control.fork(started.session, { at: "u-3" });
    expect(forked.session.native).toBe("pi-parent-fork-u-3");
    expect(forked.at).toBe("u-3");

    // Non-user entry fails cleanly without harming parent.
    await expect(control.fork(started.session, { at: "a-2" })).rejects.toBeInstanceOf(Unavailable);
    expect(await control.state(started.session)).toBe("idle");
  } finally {
    await control.dispose();
  }
});

test("fork rejects cancelled, same-id, unsaved, busy, and named-hook failures cleanly", async () => {
  const control = new PiControl({ harness: "pi-fork", binary: bin, home: join(dir, "home"), cwd: dir, settleMs: 10 });
  try {
    process.env.FAKE_NO_SAVE = "1";
    const unsaved = await control.start({ prompt: promptFromText("no file"), cwd: dir });
    await waitIdle(control, unsaved.session);
    await expect(control.fork(unsaved.session)).rejects.toThrow("no file to fork from");
    await control.close(unsaved.session);
    delete process.env.FAKE_NO_SAVE;

    const saved = await control.start({ prompt: promptFromText("saved"), cwd: dir });
    await waitIdle(control, saved.session);

    process.env.FAKE_CANCEL = "1";
    await expect(control.fork(saved.session)).rejects.toThrow("cancelled");
    delete process.env.FAKE_CANCEL;

    process.env.FAKE_SAME_ID = "1";
    await expect(control.fork(saved.session)).rejects.toThrow("distinct session id");
    delete process.env.FAKE_SAME_ID;

    await expect(
      control.fork(saved.session, {
        named: () => {
          throw new Error("persist failed");
        },
      }),
    ).rejects.toThrow("persist failed");
    expect(await control.state(saved.session)).toBe("idle");

    process.env.FAKE_HOLD = "1";
    await control.send(saved.session, "busy");
    await expect(control.fork(saved.session)).rejects.toThrow("running or queued");
    await control.close(saved.session);
  } finally {
    await control.dispose();
  }
});

test("fork refuses unsupported visible actions before spawning a child", async () => {
  const control = new PiControl({ harness: "pi-fork", binary: bin, home: join(dir, "home"), cwd: dir, settleMs: 10 });
  try {
    const started = await control.start({ prompt: promptFromText("ok"), cwd: dir });
    await waitIdle(control, started.session);
    const beforeSpawns = (await readJsonl("spawns.log")).length;
    await expect(
      control.fork(started.session, { visible: { actions: ["x.y"], disabledTools: [] } }),
    ).rejects.toBeInstanceOf(Unsupported);
    expect((await readJsonl("spawns.log")).length).toBe(beforeSpawns);
  } finally {
    await control.dispose();
  }
});
