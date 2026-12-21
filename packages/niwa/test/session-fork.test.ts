/**
 * Cross-package offline integration tests for `session.fork` through real `createNiwa`,
 * real `sessions`, and the real `pi`, `zcode`, and `codex` harness implementations.
 *
 * Only the external CLI wire is stood in for by fixture subprocesses; no host, sessions,
 * grant, pool, or harness control code is mocked or stubbed.
 */

import { describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { TOKEN_ENV } from "@niwa-labs/core";
import { createNiwa } from "@niwa-labs/host";
import { codexKind } from "@niwa-labs/harness-codex";
import { piKind } from "@niwa-labs/harness-pi";
import { zcodeKind } from "@niwa-labs/harness-zcode";
import { sessions } from "@niwa-labs/sessions";
import {
  SessionEnded,
  SessionForked,
  SessionStarted,
  SessionTurnEnded,
  sessionEnd,
  sessionFork,
  sessionOf,
  sessionOverview,
  sessionSend,
  sessionStart,
} from "@niwa-labs/sessions/records";
import { eventually, openBoxes, tempDir, tempHome } from "@niwa-labs/testing";

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const waitExited = async (pid: number): Promise<void> => {
  await eventually(async () => !isAlive(pid), {
    timeoutMs: 3_000,
    what: `process ${String(pid)} to exit`,
  });
};

const readJsonl = async (dir: string, name: string): Promise<Array<Record<string, unknown>>> =>
  (await readFile(join(dir, name), "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

const waitForTurnEnded = async (
  host: ReturnType<typeof createNiwa>,
  ref: string,
  minCount: number,
): Promise<void> => {
  await eventually(
    async () => {
      const rows = await host.records.read({ types: [SessionTurnEnded] });
      const matching = rows.filter((row) => SessionTurnEnded.schema.parse(row.data).session === ref);
      return matching.length >= minCount;
    },
    { timeoutMs: 5_000, what: `turn-ended count >= ${String(minCount)} for ${ref}` },
  );
};

/**
 * External CLI wire stand-in for `pi --mode rpc` (matching pi 1.6.0's in-place
 * `clone` and user-entry `fork` replacement semantics).
 */
const FAKE_PI_CLI = `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.FAKE_DIR;
const faultFile = join(dir, "fault.json");
const readFault = () => (existsSync(faultFile) ? JSON.parse(readFileSync(faultFile, "utf8")) : {});
const args = process.argv.slice(2);
const sessionArgIdx = args.indexOf("--session");
let sessionFile = sessionArgIdx !== -1 ? args[sessionArgIdx + 1] : join(dir, "pi-parent.jsonl");
let sessionId = "pi-parent";
let entries = [];

if (sessionArgIdx !== -1 && existsSync(sessionFile)) {
  const lines = readFileSync(sessionFile, "utf8").trim().split("\\n").filter(Boolean);
  const header = JSON.parse(lines[0]);
  sessionId = header.id;
  entries = lines.slice(1).map((line) => JSON.parse(line));
}

appendFileSync(
  join(dir, "spawns.log"),
  JSON.stringify({ pid: process.pid, token: process.env["${TOKEN_ENV}"] ?? null, initialSession: sessionId, args }) + "\\n",
);

const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const writeSessionFile = (file, id, parentSession, list) => {
  const header = {
    type: "session",
    version: 3,
    id,
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: process.cwd(),
    ...(parentSession ? { parentSession } : {}),
  };
  writeFileSync(file, [header, ...list].map((x) => JSON.stringify(x)).join("\\n") + "\\n");
};

let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let nl = buffer.indexOf("\\n"); nl !== -1; nl = buffer.indexOf("\\n")) {
    const frame = JSON.parse(buffer.slice(0, nl));
    buffer = buffer.slice(nl + 1);
    appendFileSync(
      join(dir, "requests.log"),
      JSON.stringify({ pid: process.pid, sessionId, type: frame.type, entryId: frame.entryId ?? null, message: frame.message ?? null }) + "\\n",
    );

    if (frame.type === "get_state") {
      send({
        type: "response",
        id: frame.id,
        command: "get_state",
        success: true,
        data: {
          sessionId,
          sessionFile,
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
      const userEntry = {
        type: "message",
        id: "u-" + String(entries.length + 1),
        parentId: entries.at(-1)?.id ?? null,
        timestamp: "2026-01-01T00:00:01.000Z",
        message: { role: "user", content: frame.message },
      };
      const asstEntry = {
        type: "message",
        id: "a-" + String(entries.length + 2),
        parentId: userEntry.id,
        timestamp: "2026-01-01T00:00:02.000Z",
        message: { role: "assistant", content: "ok:" + sessionId },
      };
      entries.push(userEntry, asstEntry);
      writeSessionFile(sessionFile, sessionId, null, entries);
      send({ type: "response", id: frame.id, command: "prompt", success: true, data: { disposition: "started" } });
      send({ type: "agent_start" });
      send({ type: "agent_end", messages: [asstEntry.message], willRetry: false });
      send({ type: "agent_settled", aborted: false });
    } else if (frame.type === "clone") {
      const fault = readFault();
      if (fault.cancel) {
        send({ type: "response", id: frame.id, command: "clone", success: true, data: { cancelled: true } });
        continue;
      }
      const parentFile = sessionFile;
      sessionId = sessionId + "-clone";
      sessionFile = join(dir, sessionId + ".jsonl");
      writeSessionFile(sessionFile, sessionId, parentFile, entries);
      send({ type: "response", id: frame.id, command: "clone", success: true, data: { cancelled: false } });
    } else if (frame.type === "fork") {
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

/**
 * External CLI wire stand-in for `zcode app-server --stdio` (matching zcode 0.18.4's
 * `session/fork`, `session/close` detach without deletion, `session/resume`, and SQLite mode persistence).
 */
const FAKE_ZCODE_CLI = `#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const dir = process.env.FAKE_DIR;
const zcodeHome = process.env.ZCODE_HOME;
const dbPath = join(zcodeHome, "cli", "db", "db.sqlite");
mkdirSync(dirname(dbPath), { recursive: true });
const sqlite = new Database(dbPath, { create: true });
sqlite.exec(\`
  create table if not exists session (
    id text primary key,
    project_id text not null,
    directory text not null,
    title text not null,
    title_source text,
    parent_id text,
    time_created integer not null,
    time_updated integer not null
  );
  create table if not exists message (
    id text primary key,
    session_id text not null,
    time_created integer not null,
    time_updated integer not null,
    data text not null,
    sequence integer not null
  );
  create table if not exists part (
    id text primary key,
    message_id text not null,
    session_id text not null,
    time_created integer not null,
    time_updated integer not null,
    data text not null,
    sequence integer not null
  );
  create table if not exists local_setting (
    scope text not null,
    scope_id text not null,
    namespace text not null,
    key text not null,
    value text not null
  );
\`);

const stateFile = join(dir, "sessions.json");
const faultFile = join(dir, "fault.json");
const readFault = () => (existsSync(faultFile) ? JSON.parse(readFileSync(faultFile, "utf8")) : {});
const loadState = () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { seq: 0, sessions: {} });
const saveState = (s) => writeFileSync(stateFile, JSON.stringify(s, null, 2));

const persistTurn = (sessionId, mode, uId, aId, text, seqBase) => {
  const now = Date.now();
  sqlite
    .query("insert or ignore into session (id, project_id, directory, title, title_source, parent_id, time_created, time_updated) values (?, 'p1', ?, 'title', 'generated', null, ?, ?)")
    .run(sessionId, dir, now, now);
  sqlite
    .query("insert into message (id, session_id, time_created, time_updated, data, sequence) values (?, ?, ?, ?, ?, ?)")
    .run(uId, sessionId, now, now, JSON.stringify({ role: "user", mode }), seqBase);
  sqlite
    .query("insert into message (id, session_id, time_created, time_updated, data, sequence) values (?, ?, ?, ?, ?, ?)")
    .run(aId, sessionId, now + 1, now + 1, JSON.stringify({ role: "assistant", mode }), seqBase + 1);
  sqlite
    .query("insert into part (id, message_id, session_id, time_created, time_updated, data, sequence) values (?, ?, ?, ?, ?, ?, ?)")
    .run(uId + "_p", uId, sessionId, now, now, JSON.stringify({ type: "text", text }), 1);
};

appendFileSync(
  join(dir, "spawns.log"),
  JSON.stringify({ pid: process.pid, token: process.env["${TOKEN_ENV}"] ?? null, argv: process.argv.slice(2) }) + "\\n",
);

const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let nl = buffer.indexOf("\\n"); nl !== -1; nl = buffer.indexOf("\\n")) {
    const req = JSON.parse(buffer.slice(0, nl));
    buffer = buffer.slice(nl + 1);
    appendFileSync(join(dir, "requests.log"), JSON.stringify({ pid: process.pid, method: req.method, params: req.params }) + "\\n");
    const state = loadState();
    const fault = readFault();

    if (req.method === "runtime/capabilities") {
      send({ id: req.id, result: { protocolVersion: 1, capabilities: {} } });
    } else if (req.method === "session/create") {
      const id = "sess_int_" + String(++state.seq);
      const mode = req.params.mode ?? "edit";
      state.sessions[id] = { mode, messages: [], active: true };
      saveState(state);
      const now = Date.now();
      sqlite
        .query("insert into session (id, project_id, directory, title, title_source, parent_id, time_created, time_updated) values (?, 'p1', ?, 'title', 'generated', null, ?, ?)")
        .run(id, dir, now, now);
      send({
        id: req.id,
        result: { session: { sessionId: id, status: "idle", mode, model: { providerId: "fake", modelId: "m1" } } },
      });
    } else if (req.method === "session/subscribe") {
      send({ id: req.id, result: { ok: true, seq: 0 } });
    } else if (req.method === "session/send") {
      const s = state.sessions[req.params.sessionId];
      if (!s) {
        send({ id: req.id, error: { code: -32000, message: "missing session" } });
        continue;
      }
      const seqBase = s.messages.length + 1;
      const uId = "msg_u_" + req.params.sessionId + "_" + String(seqBase);
      const aId = "msg_a_" + req.params.sessionId + "_" + String(seqBase + 1);
      const turnId = "turn_" + req.params.sessionId + "_" + String(seqBase);
      s.messages.push(
        {
          info: { messageId: uId, sessionId: req.params.sessionId, role: "user", time: { created: 1 }, agent: s.mode },
          parts: [{ partId: "p1_" + uId, sessionId: req.params.sessionId, messageId: uId, type: "text", text: req.params.content }],
        },
        {
          info: {
            messageId: aId,
            sessionId: req.params.sessionId,
            role: "assistant",
            parentMessageId: uId,
            time: { created: 2 },
            agent: s.mode,
            path: { cwd: dir, root: dir },
            cost: 0,
            tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          },
          parts: [{ partId: "p2_" + aId, sessionId: req.params.sessionId, messageId: aId, type: "text", text: "reply" }],
        },
      );
      saveState(state);
      persistTurn(req.params.sessionId, s.mode, uId, aId, req.params.content, seqBase);
      send({ id: req.id, result: { accepted: true, sessionId: req.params.sessionId, inputId: req.params.inputId, messageId: uId } });
      send({ method: "session/event", params: { eventId: "e1_" + turnId, sessionId: req.params.sessionId, turnId, seq: 1, timestamp: 1, type: "turn.started", payload: {} } });
      send({
        method: "session/event",
        params: {
          eventId: "e2_" + turnId,
          sessionId: req.params.sessionId,
          turnId,
          seq: 2,
          timestamp: 2,
          type: "turn.completed",
          payload: { response: "reply", tokenCount: 0, toolCallCount: 0, duration: 0, resultType: "success", inputId: req.params.inputId },
        },
      });
    } else if (req.method === "session/messages") {
      const s = state.sessions[req.params.sessionId];
      send({ id: req.id, result: { sessionId: req.params.sessionId, messages: s ? s.messages : [] } });
    } else if (req.method === "session/fork") {
      if (fault.forkError) {
        send({ id: req.id, error: { code: -32000, message: fault.forkError } });
        continue;
      }
      const parent = state.sessions[req.params.sessionId];
      if (!parent) {
        send({ id: req.id, error: { code: -32000, message: "missing parent" } });
        continue;
      }
      const childId = req.params.sessionId + "_fork_" + String(++state.seq);
      const targetMsg = req.params.target?.messageId;
      if (!targetMsg) {
        send({ id: req.id, error: { code: -32000, message: "missing fork target messageId" } });
        continue;
      }
      const idx = parent.messages.findIndex((m) => m.info.messageId === targetMsg);
      if (idx < 0) {
        send({ id: req.id, error: { code: -32000, message: "Fork target message not found in session store: " + targetMsg } });
        continue;
      }
      const copied = parent.messages.slice(0, idx + 1).map((m) => ({
        ...m,
        info: { ...m.info, sessionId: childId },
      }));
      state.sessions[childId] = { mode: parent.mode, messages: copied, active: true };
      saveState(state);
      const now = Date.now();
      sqlite
        .query("insert into session (id, project_id, directory, title, title_source, parent_id, time_created, time_updated) values (?, 'p1', ?, 'forked', 'generated', ?, ?, ?)")
        .run(childId, dir, req.params.sessionId, now, now);
      sqlite
        .query("insert into message (id, session_id, time_created, time_updated, data, sequence) values (?, ?, ?, ?, ?, ?)")
        .run("msg_fork_" + childId, childId, now, now, JSON.stringify({ role: "assistant", mode: parent.mode }), 1);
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
      if (fault.closeFalse) {
        send({ id: req.id, result: { closed: false } });
        continue;
      }
      const s = state.sessions[req.params.sessionId];
      if (s) s.active = false;
      saveState(state);
      send({ id: req.id, result: { closed: Boolean(s) } });
    } else if (req.method === "session/resume") {
      if (fault.resumeError && req.params.sessionId.includes("_fork_")) {
        send({ id: req.id, error: { code: -32000, message: fault.resumeError } });
        continue;
      }
      const s = state.sessions[req.params.sessionId];
      if (!s) {
        send({ id: req.id, error: { code: -32000, message: "missing persisted child" } });
        continue;
      }
      s.active = true;
      saveState(state);
      send({
        id: req.id,
        result: { session: { sessionId: req.params.sessionId, status: "idle", mode: s.mode, model: { providerId: "fake", modelId: "m1" } } },
      });
    } else {
      send({ id: req.id, result: {} });
    }
  }
});
`;

/**
 * External CLI wire stand-in for `codex app-server --stdio` (matching codex-cli 0.179's `thread/fork`).
 */
const makeFakeCodexCli = (dir: string): string => `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = ${JSON.stringify(dir)};
const faultFile = join(dir, "fault.json");
const readFault = () => (existsSync(faultFile) ? JSON.parse(readFileSync(faultFile, "utf8")) : {});
const parentThread = "11111111-2222-3333-4444-555555555555";
const childThread = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const childThread2 = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
let forkCount = 0;
let turnSeq = 0;

appendFileSync(
  join(dir, "spawns.log"),
  JSON.stringify({ pid: process.pid, token: process.env["${TOKEN_ENV}"] ?? null, argv: process.argv.slice(2) }) + "\\n",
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
    const fault = readFault();

    if (req.method === "initialize") {
      send({ id: req.id, result: { userAgent: "fake-codex" } });
    } else if (req.method === "thread/start") {
      send({ id: req.id, result: { thread: { id: parentThread, status: { type: "idle" } }, model: "fake-model" } });
    } else if (req.method === "thread/fork") {
      if (fault.forkError) {
        send({ id: req.id, error: { code: -32000, message: fault.forkError } });
        continue;
      }
      const id = forkCount++ === 0 ? childThread : childThread2;
      send({
        id: req.id,
        result: {
          thread: { id, forkedFromId: req.params.threadId, status: { type: "idle" } },
          model: "fake-model",
        },
      });
    } else if (req.method === "turn/start") {
      const turnId = "turn-" + String(++turnSeq) + "-" + req.params.threadId;
      send({ id: req.id, result: { turn: { id: turnId, status: "inProgress" } } });
      send({ method: "turn/started", params: { threadId: req.params.threadId, turn: { id: turnId, status: "inProgress" } } });
      send({ method: "turn/completed", params: { threadId: req.params.threadId, turn: { id: turnId, status: "completed" } } });
    } else {
      send({ id: req.id, result: {} });
    }
  }
});
`;

describe("session.fork cross-package integration (real sessions + real harness adapters)", () => {
  test("pi: forks warm session into independent OS process, routes separate sends, and cleans up failures", async () => {
    const dir = await tempDir("niwa-fork-pi");
    const home = await tempHome();
    const bin = join(dir, "pi");
    await writeFile(bin, FAKE_PI_CLI);
    await chmod(bin, 0o755);

    const binding = piKind.bind({
      id: "pi-int",
      home: join(dir, "pi-home"),
      control: { binary: bin, cwd: dir, settleMs: 10, env: { FAKE_DIR: dir } },
    });
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [binding] }));
    await host.serve();
    try {
      const overview = await host.call(sessionOverview, {});
      expect(overview.harnesses.find((h) => h.name === "pi-int")?.control?.fork).toBe(true);

      const started = await host.call(sessionStart, {
        harness: "pi-int",
        prompt: "seed parent",
        cwd: dir,
      });
      await waitForTurnEnded(host, started.ref, 1);

      const forked = await host.call(sessionFork, { session: started.session });
      expect(forked.session).not.toBe(started.session);
      expect(forked.parent).toBe(started.session);
      expect(forked.parentRef).toBe(started.ref);
      expect(forked.mode).toBe("full");

      const allSpawns = await readJsonl(dir, "spawns.log");
      const spawns = allSpawns.filter((s) => !(s["args"] as string[]).includes("--no-session"));
      expect(spawns).toHaveLength(2);
      const parentPid = spawns[0]?.["pid"];
      const childPid = spawns[1]?.["pid"];
      expect(childPid).not.toBe(parentPid);
      expect(spawns[0]?.["token"]).toBeTruthy();
      expect(spawns[1]?.["token"]).toBeTruthy();
      expect(spawns[1]?.["token"]).not.toBe(spawns[0]?.["token"]);

      // Independent sends reach separate processes and session ids.
      await host.call(sessionSend, { session: started.session, message: "parent-next" });
      await host.call(sessionSend, { session: forked.session, message: "child-next" });
      await waitForTurnEnded(host, started.ref, 2);
      await waitForTurnEnded(host, forked.ref, 1);

      const reqs = await readJsonl(dir, "requests.log");
      expect(reqs.some((r) => r["pid"] === parentPid && r["type"] === "clone")).toBe(false);
      expect(reqs.some((r) => r["pid"] === childPid && r["type"] === "clone")).toBe(true);
      expect(reqs.some((r) => r["pid"] === parentPid && r["message"] === "parent-next")).toBe(true);
      expect(reqs.some((r) => r["pid"] === childPid && r["message"] === "child-next")).toBe(true);

      // Journal lineage matches parent and child.
      const forkedRows = await host.records.read({ types: [SessionForked] });
      expect(forkedRows.some((r) => SessionForked.schema.parse(r.data).session === forked.ref)).toBe(true);
      const startedRows = await host.records.read({ types: [SessionStarted] });
      expect(
        startedRows.some(
          (r) => {
            const parsed = SessionStarted.schema.parse(r.data);
            return parsed.session === forked.ref && parsed.parentSession === started.ref;
          },
        ),
      ).toBe(true);

      // Failure cleanup: cancelled clone does not register a child, exits failed child process, and keeps parent live.
      const beforeCancelSpawns = (await readJsonl(dir, "spawns.log")).length;
      await writeFile(join(dir, "fault.json"), JSON.stringify({ cancel: true }));
      await expect(host.call(sessionFork, { session: started.session })).rejects.toThrow("cancelled");
      await rm(join(dir, "fault.json"), { force: true });
      const afterCancelSpawns = await readJsonl(dir, "spawns.log");
      expect(afterCancelSpawns.length).toBe(beforeCancelSpawns + 1);
      await waitExited(afterCancelSpawns.at(-1)?.["pid"] as number);
      const afterFailedFork = await host.records.read({ types: [SessionForked] });
      expect(afterFailedFork).toHaveLength(1);

      // Explicit boundary `at` uses pi's `fork` command on a fresh child process.
      const forkedAt = await host.call(sessionFork, { session: started.session, at: "u-3" });
      expect(forkedAt.at).toBe("u-3");
      const reqs2 = await readJsonl(dir, "requests.log");
      expect(reqs2.some((r) => r["type"] === "fork" && r["entryId"] === "u-3")).toBe(true);

      // Ending child leaves parent live and able to take turns.
      await host.call(sessionEnd, { session: forked.session, reason: "done" });
      await host.call(sessionSend, { session: started.session, message: "parent-after-child-end" });
      await waitForTurnEnded(host, started.ref, 3);
    } finally {
      await host.close();
      await rm(dir, { recursive: true, force: true });
      await rm(home.path, { recursive: true, force: true });
    }
  });

  test("zcode: forks via session/fork into independent OS process, routes separate sends, and cleans up post-named resume failure", async () => {
    const dir = await tempDir("niwa-fork-zcode");
    const home = await tempHome();
    const zcodeHome = join(dir, "zcode-home");
    await mkdir(zcodeHome, { recursive: true });
    const bin = join(dir, "zcode");
    await writeFile(bin, FAKE_ZCODE_CLI);
    await chmod(bin, 0o755);

    const binding = zcodeKind.bind({
      id: "zcode-int",
      home: zcodeHome,
      control: { binary: bin, stopGraceMs: 200, env: { FAKE_DIR: dir, ZCODE_HOME: zcodeHome } },
    });
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [binding] }));
    await host.serve();
    try {
      const overview = await host.call(sessionOverview, {});
      expect(overview.harnesses.find((h) => h.name === "zcode-int")?.control?.fork).toBe(true);

      const started = await host.call(sessionStart, {
        harness: "zcode-int",
        prompt: "seed parent",
        cwd: dir,
      });
      await waitForTurnEnded(host, started.ref, 1);

      const forked = await host.call(sessionFork, { session: started.session });
      expect(forked.session).not.toBe(started.session);
      expect(forked.parent).toBe(started.session);
      expect(forked.parentRef).toBe(started.ref);
      expect(forked.mode).toBe("auto");

      const spawns = await readJsonl(dir, "spawns.log");
      expect(spawns).toHaveLength(3);
      const parentPid = spawns[0]?.["pid"] as number;
      const forkerPid = spawns[1]?.["pid"] as number;
      const childPid = spawns[2]?.["pid"] as number;
      expect(new Set([parentPid, forkerPid, childPid]).size).toBe(3);
      expect(spawns[0]?.["token"]).toBeTruthy();
      expect(spawns[1]?.["token"]).toBeTruthy();
      expect(spawns[2]?.["token"]).toBeTruthy();
      expect(spawns[1]?.["token"]).not.toBe(spawns[0]?.["token"]);
      expect(spawns[2]?.["token"]).not.toBe(spawns[0]?.["token"]);
      await waitExited(forkerPid);

      // Independent parent and child sends go to their own OS processes.
      await host.call(sessionSend, { session: started.session, message: "parent-next" });
      await host.call(sessionSend, { session: forked.session, message: "child-next" });
      await waitForTurnEnded(host, started.ref, 2);
      await waitForTurnEnded(host, forked.ref, 1);

      const reqs = await readJsonl(dir, "requests.log");
      expect(reqs.some((r) => r["pid"] === parentPid && r["method"] === "session/fork")).toBe(false);
      expect(reqs.some((r) => r["pid"] === parentPid && r["method"] === "session/close")).toBe(false);
      expect(reqs.some((r) => r["pid"] === forkerPid && r["method"] === "session/fork")).toBe(true);
      expect(
        reqs.some(
          (r) =>
            r["pid"] === forkerPid &&
            r["method"] === "session/close" &&
            (r["params"] as { sessionId?: string }).sessionId === sessionOf(forked.ref).native,
        ),
      ).toBe(true);
      expect(
        reqs.some(
          (r) =>
            r["pid"] === childPid &&
            r["method"] === "session/resume" &&
            (r["params"] as { sessionId?: string }).sessionId === sessionOf(forked.ref).native,
        ),
      ).toBe(true);
      expect(
        reqs.some(
          (r) =>
            r["pid"] === parentPid &&
            r["method"] === "session/send" &&
            (r["params"] as { content?: string }).content === "parent-next",
        ),
      ).toBe(true);
      expect(
        reqs.some(
          (r) =>
            r["pid"] === childPid &&
            r["method"] === "session/send" &&
            (r["params"] as { content?: string }).content === "child-next",
        ),
      ).toBe(true);

      // Post-named failure: session/fork succeeds, then child session/resume fails -> child is ended in journal, processes exited, and parent stays live.
      const beforeResumeFail = (await readJsonl(dir, "spawns.log")).length;
      await writeFile(join(dir, "fault.json"), JSON.stringify({ resumeError: "resume denied" }));
      await expect(host.call(sessionFork, { session: started.session })).rejects.toThrow("resume denied");
      await rm(join(dir, "fault.json"), { force: true });
      const afterResumeFail = await readJsonl(dir, "spawns.log");
      expect(afterResumeFail.length).toBe(beforeResumeFail + 2);
      await waitExited(afterResumeFail.at(-2)?.["pid"] as number);
      await waitExited(afterResumeFail.at(-1)?.["pid"] as number);

      const forkedRows = await host.records.read({ types: [SessionForked] });
      expect(forkedRows).toHaveLength(2);
      const failedRef = SessionForked.schema.parse(
        forkedRows.find((r) => SessionForked.schema.parse(r.data).session !== forked.ref)!.data,
      ).session;
      const endedRows = await host.records.read({ types: [SessionEnded] });
      expect(endedRows.some((r) => SessionEnded.schema.parse(r.data).session === failedRef)).toBe(true);

      // Unknown fork target messageId rejected cleanly and forker exits.
      const beforeUnknown = (await readJsonl(dir, "spawns.log")).length;
      await expect(host.call(sessionFork, { session: started.session, at: "msg_unknown_999" })).rejects.toThrow("not found");
      const afterUnknown = await readJsonl(dir, "spawns.log");
      expect(afterUnknown.length).toBe(beforeUnknown + 1);
      await waitExited(afterUnknown.at(-1)?.["pid"] as number);

      // Unconfirmed session/close refuses attachment and exits forker.
      const beforeCloseFalse = (await readJsonl(dir, "spawns.log")).length;
      await writeFile(join(dir, "fault.json"), JSON.stringify({ closeFalse: true }));
      await expect(host.call(sessionFork, { session: started.session })).rejects.toThrow("did not confirm releasing");
      await rm(join(dir, "fault.json"), { force: true });
      const afterCloseFalse = await readJsonl(dir, "spawns.log");
      expect(afterCloseFalse.length).toBe(beforeCloseFalse + 1);
      await waitExited(afterCloseFalse.at(-1)?.["pid"] as number);

      // Pre-named failure: session/fork fails -> no new SessionForked, forker exits, parent stays live.
      const beforeForkErr = (await readJsonl(dir, "spawns.log")).length;
      await writeFile(join(dir, "fault.json"), JSON.stringify({ forkError: "cannot fork" }));
      await expect(host.call(sessionFork, { session: started.session })).rejects.toThrow("cannot fork");
      await rm(join(dir, "fault.json"), { force: true });
      const afterForkErr = await readJsonl(dir, "spawns.log");
      expect(afterForkErr.length).toBe(beforeForkErr + 1);
      await waitExited(afterForkErr.at(-1)?.["pid"] as number);
      expect((await host.records.read({ types: [SessionForked] })).length).toBe(2);

      // Ending child leaves parent warm and able to accept sends.
      await host.call(sessionEnd, { session: forked.session, reason: "done" });
      await host.call(sessionSend, { session: started.session, message: "parent-after-child-end" });
      await waitForTurnEnded(host, started.ref, 3);
    } finally {
      await host.close();
      await rm(dir, { recursive: true, force: true });
      await rm(home.path, { recursive: true, force: true });
    }
  });

  test("codex: forks via thread/fork into independent OS process, routes separate sends, and cleans up failures", async () => {
    const dir = await tempDir("niwa-fork-codex");
    const home = await tempHome();
    const bin = join(dir, "codex");
    await writeFile(bin, makeFakeCodexCli(dir));
    await chmod(bin, 0o755);

    const binding = codexKind.bind({
      id: "codex-int",
      home: join(dir, "codex-home"),
      control: { binary: bin },
    });
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [binding] }));
    await host.serve();
    try {
      const overview = await host.call(sessionOverview, {});
      expect(overview.harnesses.find((h) => h.name === "codex-int")?.control?.fork).toBe(true);

      const started = await host.call(sessionStart, {
        harness: "codex-int",
        prompt: "seed parent",
        cwd: dir,
      });
      await waitForTurnEnded(host, started.ref, 1);

      const forked = await host.call(sessionFork, {
        session: started.session,
        at: "turn-1-11111111-2222-3333-4444-555555555555",
      });
      expect(forked.session).not.toBe(started.session);
      expect(forked.parent).toBe(started.session);
      expect(forked.parentRef).toBe(started.ref);
      expect(forked.at).toBe("turn-1-11111111-2222-3333-4444-555555555555");

      const allSpawns = await readJsonl(dir, "spawns.log");
      const allReqs = await readJsonl(dir, "requests.log");
      const startReq = allReqs.find((r) => r["method"] === "thread/start");
      const forkReq0 = allReqs.find((r) => r["method"] === "thread/fork");
      const parentPid = startReq?.["pid"];
      const childPid = forkReq0?.["pid"];
      expect(parentPid).toBeDefined();
      expect(childPid).toBeDefined();
      expect(childPid).not.toBe(parentPid);
      const parentSpawn = allSpawns.find((s) => s["pid"] === parentPid);
      const childSpawn = allSpawns.find((s) => s["pid"] === childPid);
      expect(parentSpawn?.["token"]).toBeTruthy();
      expect(childSpawn?.["token"]).toBeTruthy();
      expect(childSpawn?.["token"]).not.toBe(parentSpawn?.["token"]);

      // Independent parent and child sends reach their own OS processes and thread ids.
      await host.call(sessionSend, { session: started.session, message: "parent-next" });
      await host.call(sessionSend, { session: forked.session, message: "child-next" });
      await waitForTurnEnded(host, started.ref, 2);
      await waitForTurnEnded(host, forked.ref, 1);

      const reqs = await readJsonl(dir, "requests.log");
      const forkReq = reqs.find((r) => r["method"] === "thread/fork");
      expect(forkReq).toBeDefined();
      expect(forkReq?.["pid"]).toBe(childPid);
      expect(forkReq?.["params"]).toMatchObject({
        threadId: sessionOf(started.ref).native,
        excludeTurns: true,
        lastTurnId: "turn-1-11111111-2222-3333-4444-555555555555",
      });
      expect(
        reqs.some(
          (r) =>
            r["pid"] === parentPid &&
            r["method"] === "turn/start" &&
            (r["params"] as { threadId?: string }).threadId === sessionOf(started.ref).native,
        ),
      ).toBe(true);
      expect(
        reqs.some(
          (r) =>
            r["pid"] === childPid &&
            r["method"] === "turn/start" &&
            (r["params"] as { threadId?: string }).threadId === sessionOf(forked.ref).native,
        ),
      ).toBe(true);

      // Failure cleanup: thread/fork error leaves parent live, exits failed child process, with no orphan child session.
      const beforeForkErr = (await readJsonl(dir, "spawns.log")).length;
      await writeFile(join(dir, "fault.json"), JSON.stringify({ forkError: "thread unavailable" }));
      await expect(host.call(sessionFork, { session: started.session })).rejects.toThrow("thread unavailable");
      await rm(join(dir, "fault.json"), { force: true });
      const afterForkErr = await readJsonl(dir, "spawns.log");
      expect(afterForkErr.length).toBe(beforeForkErr + 1);
      await waitExited(afterForkErr.at(-1)?.["pid"] as number);
      expect((await host.records.read({ types: [SessionForked] })).length).toBe(1);

      // Ending child leaves parent live and able to take turns.
      await host.call(sessionEnd, { session: forked.session, reason: "done" });
      await host.call(sessionSend, { session: started.session, message: "parent-after-child-end" });
      await waitForTurnEnded(host, started.ref, 3);
    } finally {
      await host.close();
      await rm(dir, { recursive: true, force: true });
      await rm(home.path, { recursive: true, force: true });
    }
  });
});
