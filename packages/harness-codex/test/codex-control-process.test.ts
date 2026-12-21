/**
 * The process discipline of the Codex control side, against a fake `codex app-server`: the
 * requests of the server are answered, a dead child fails every pending call, a turn that did
 * not complete is not a success, and no process of the child's group outlives the control side.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import { HarnessIdSchema, InputNotSent, InputPossiblySent, UsageAccumulator, modelName, promptFromText, sessionId, type LifeEvent, type ReverseHandler, Unavailable, Unsupported } from "@niwa-labs/harness";
import type { SessionId } from "@niwa-labs/harness";
import { codexControl, outerBoxOf } from "../src/control.ts";
import type { CodexControlOptions, CodexSessionControl } from "../src/control.ts";
import { codex, codexKind } from "../src/index.ts";
import { onBoxManifest } from "@niwa-labs/sandbox";
import { eventually, pick, tempDir, unconfined } from "@niwa-labs/testing";

const THREAD = "11111111-2222-3333-4444-555555555555";

/** The frames the fake sends, built as the real server builds them; the fake script imports them by path. */
const FRAMES = fileURLToPath(new URL("./fixtures/codex-frames.ts", import.meta.url));

/**
 * A fake server. FAKE_MODE: `ok`, `approval`, `die` (exits on turn/start), `fail` (turn fails),
 * `hold` (every turn waits for a release), `novel` (says something the schemas do not know, and goes
 * on), `novel-request` (asks something the schemas do not know, and goes on once it is answered),
 * `drift` (the turn ends with a status the schemas do not know), `drift-message` (the agent's final
 * message carries a field the schemas do not know), `ask-user` (the turn asks the questions in
 * FAKE_QUESTIONS and ends once they are answered), `refuse-first` (the first turn is refused after a
 * short wait, the later ones run), `announce-silent` (a turn is announced and never answered nor ended),
 * `silent` (a turn is neither answered nor announced).
 *
 * The requests that come in are written to `requests.log`, the notifications that go out to
 * `events.log`, so a test can see what was asked and in which order it happened.
 */
const FAKE = `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { agentMessageCompleted, commandApprovalParams, serverRequest, turnCompleted, turnStarted } from ${JSON.stringify(FRAMES)};
const THREAD = "${THREAD}";
const dir = process.env.FAKE_DIR;
const mode = process.env.FAKE_MODE;
appendFileSync(dir + "/spawns.log", JSON.stringify({ argv: process.argv.slice(2), home: process.env.CODEX_HOME ?? null, cwd: process.cwd() }) + "\\n");
if (process.env.FAKE_STDERR) process.stderr.write(process.env.FAKE_STDERR);
const grandchild = spawn("sleep", ["300"], { stdio: "ignore" });
writeFileSync(dir + "/grandchild.pid", String(grandchild.pid));
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
const notify = (method, params) => {
  appendFileSync(dir + "/events.log", JSON.stringify({ method, params }) + "\\n");
  send({ method, params });
};
const emit = (frame) => notify(frame.method, frame.params);
const finish = (status, id) => {
  if (process.env.FAKE_COMPACT === "1") {
    notify("thread/compacted", { threadId: THREAD, turnId: id });
  }
  if (process.env.FAKE_SUBAGENT === "1") {
    notify("item/started", {
      threadId: THREAD,
      turnId: id,
      startedAtMs: 1000,
      item: {
        type: "collabAgentToolCall",
        id: "collab-1",
        tool: "spawnAgent",
        status: "inProgress",
        senderThreadId: THREAD,
        receiverThreadIds: ["child-thread-1"],
        agentsStates: { "child-thread-1": { status: "running" } },
      },
    });
    notify("item/completed", {
      threadId: THREAD,
      turnId: id,
      completedAtMs: 2000,
      item: {
        type: "collabAgentToolCall",
        id: "collab-1",
        tool: "wait",
        status: "completed",
        senderThreadId: THREAD,
        receiverThreadIds: ["child-thread-1"],
        agentsStates: { "child-thread-1": { status: "completed", message: "done" } },
      },
    });
  }
  if (process.env.FAKE_USAGE) {
    notify("thread/tokenUsage/updated", { threadId: THREAD, turnId: id, tokenUsage: JSON.parse(process.env.FAKE_USAGE) });
  }
  emit(agentMessageCompleted(THREAD, id, process.env.FAKE_TEXT ?? "ok"));
  emit(turnCompleted(THREAD, id, status, status === "failed" ? "boom" : undefined));
};
// The turns that wait for a release, and the turns that were released.
let pending = [];
let released = 0;
let turns = 0;
let refused = false;
let staleSent = false;
setInterval(() => {
  if (mode !== "hold" && mode !== "late-before-ack") return;
  // A late end of a turn that is not the running one, when the test asks for it.
  if (!staleSent) {
    try {
      readFileSync(dir + "/stale", "utf8");
      staleSent = true;
      emit(turnCompleted(THREAD, "old-turn", "completed"));
    } catch {}
  }
  let wanted = 0;
  try {
    wanted = Number(readFileSync(dir + "/release", "utf8"));
  } catch {
    return;
  }
  if (wanted > released && pending.length > 0) {
    released += 1;
    if (mode === "late-before-ack" && released === 1) emit(turnStarted(THREAD, pending[0]));
    finish("completed", pending.shift());
  }
}, 20);
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let nl = buffer.indexOf("\\n"); nl !== -1; nl = buffer.indexOf("\\n")) {
    const frame = JSON.parse(buffer.slice(0, nl));
    buffer = buffer.slice(nl + 1);
    if (frame.method !== undefined) {
      appendFileSync(dir + "/requests.log", JSON.stringify({ method: frame.method, params: frame.params }) + "\\n");
    }
    if (frame.method === "initialize") send({ id: frame.id, result: {} });
    else if (frame.method === "model/list") {
      send({
        id: frame.id,
        result: {
          data: [
            {
              id: "gpt-6.2-sol",
              model: "gpt-6.2-sol",
              displayName: "GPT-6.2-Sol",
              hidden: false,
              isDefault: true,
              supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
            },
            {
              id: "hidden-internal",
              model: "hidden-internal",
              displayName: "Hidden",
              hidden: true,
              isDefault: false,
              supportedReasoningEfforts: [],
            },
            {
              id: "gpt-5-mini",
              model: "gpt-5-mini",
              displayName: "GPT-5 Mini",
              hidden: false,
              isDefault: false,
              supportedReasoningEfforts: [],
            },
          ],
          nextCursor: null,
        },
      });
    }
    else if (frame.method === "thread/start") send({ id: frame.id, result: { thread: { id: "${THREAD}" }, model: process.env.FAKE_MODEL } });
    else if (frame.method === "thread/resume") send({ id: frame.id, result: { thread: { id: frame.params.threadId, status: process.env.FAKE_THREAD_STATUS ? { type: process.env.FAKE_THREAD_STATUS } : undefined }, model: process.env.FAKE_MODEL } });
    else if (frame.method === "turn/start") {
      if (mode === "die") process.exit(1);
      if (mode === "refuse-first" && !refused) {
        refused = true;
        setTimeout(() => send({ id: frame.id, error: { code: -32600, message: "the turn was refused" } }), 300);
        continue;
      }
      if (mode === "silent") continue;
      if (mode === "announce-silent") {
        turns += 1;
        emit(turnStarted(THREAD, "t" + turns));
        continue;
      }
      if (mode === "refuse-turn") {
        send({ id: frame.id, error: { code: -32600, message: "the turn was refused" } });
        continue;
      }
      turns += 1;
      const turnId = "t" + turns;
      if (mode === "novel") {
        emit(turnStarted(THREAD, turnId));
        notify("novel/thing", { n: 1 });
        finish("completed", turnId);
        const acknowledge = setInterval(() => {
          try {
            readFileSync(dir + "/release", "utf8");
          } catch {
            return;
          }
          clearInterval(acknowledge);
          send({ id: frame.id, result: { turn: { id: turnId } } });
        }, 10);
        continue;
      }
      if (mode === "late-before-ack" && turns === 2) {
        emit(turnStarted(THREAD, "t1"));
        emit(agentMessageCompleted(THREAD, "t1", "stale answer"));
        emit(turnCompleted(THREAD, "t1", "completed"));
        emit(turnCompleted(THREAD, "older-turn", "completed"));
        emit(turnStarted(THREAD, turnId));
        emit(turnStarted(THREAD, turnId));
        emit(agentMessageCompleted(THREAD, turnId, "second answer"));
        emit(turnCompleted(THREAD, turnId, "completed"));
        send({ id: frame.id, result: { turn: { id: turnId } } });
        continue;
      }
      send({ id: frame.id, result: { turn: { id: turnId } } });
      emit(turnStarted(THREAD, turnId));
      if (process.env.FAKE_REROUTE) notify("model/rerouted", { threadId: "${THREAD}", turnId, fromModel: process.env.FAKE_MODEL, toModel: process.env.FAKE_REROUTE, reason: "highRiskCyberActivity" });
      if (mode === "approval") send(serverRequest("srv1", "item/commandExecution/requestApproval", THREAD, turnId, commandApprovalParams({ command: "ls" })));
      else if (mode === "ask-user") send(serverRequest("srv1", "item/tool/requestUserInput", THREAD, turnId, { isBlocking: true, itemId: "call-2", questions: JSON.parse(process.env.FAKE_QUESTIONS) }));
      else if (mode === "novel-request") send({ id: "srv2", method: "novel/ask", params: { why: "because" } });
      else if (mode === "hold" || mode === "late-before-ack") pending.push(turnId);
      else if (mode === "drift-message") {
        const message = agentMessageCompleted(THREAD, turnId, process.env.FAKE_TEXT ?? "ok");
        message.params.item.moderation = { from: "the future" };
        emit(message);
        emit(turnCompleted(THREAD, turnId, "completed"));
      } else if (mode === "drift") {
        emit(agentMessageCompleted(THREAD, turnId, "ok"));
        const ended = turnCompleted(THREAD, turnId, "completed");
        ended.params.turn.status = "paused";
        emit(ended);
      } else {
        finish(mode === "fail" ? "failed" : "completed", turnId);
      }
    } else if (frame.method === "turn/steer") send({ id: frame.id, result: {} });
    else if (frame.id === "srv1" || frame.id === "srv2") {
      appendFileSync(dir + "/reply.json", JSON.stringify(frame));
      finish("completed", "t1");
    }
  }
});
`;

let dir: string;

beforeEach(async () => {
  dir = await tempDir("codex-fake");
  const binary = join(dir, "codex");
  await writeFile(binary, FAKE);
  await chmod(binary, 0o755);
  process.env.FAKE_DIR = dir;
});

afterEach(async () => {
  // Every control side a test made is disposed, so no fake server outlives its test.
  for (const made of controls.splice(0)) await made.dispose().catch(() => undefined);
  delete process.env.FAKE_DIR;
  delete process.env.FAKE_MODE;
  delete process.env.FAKE_TEXT;
  delete process.env.FAKE_MODEL;
  delete process.env.FAKE_REROUTE;
  delete process.env.FAKE_QUESTIONS;
  delete process.env.FAKE_STDERR;
  delete process.env.FAKE_THREAD_STATUS;
  delete process.env.FAKE_USAGE;
  delete process.env.FAKE_COMPACT;
  delete process.env.FAKE_SUBAGENT;
  await rm(dir, { recursive: true, force: true });
});

/** The control sides made by the test that runs; they are disposed after it. */
const controls: Array<ReturnType<typeof codexControl>> = [];

function control(extra: Partial<CodexControlOptions> = {}) {
  const made = codexControl({
    harness: "codex-fake",
    binary: join(dir, "codex"),
    home: join(dir, "codex-home"),
    turnTimeoutMs: 10_000,
    ...extra,
  });
  controls.push(made);
  return made;
}

async function grandchildGone(): Promise<boolean> {
  const pid = Number(await readFile(join(dir, "grandchild.pid"), "utf8"));
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await Bun.sleep(50);
  }
  return false;
}

/** The requests the fake server was asked for, in the order they came. */
async function requests(): Promise<{ method: string; params: Record<string, unknown> }[]> {
  return (await lines("requests.log")).map(
    (line) => JSON.parse(line) as { method: string; params: Record<string, unknown> },
  );
}

/** The processes the fake server was started as, in the order they came: their arguments, home and cwd. */
async function spawns(): Promise<{ argv: string[]; home: string | null; cwd: string }[]> {
  return (await lines("spawns.log")).map((line) => JSON.parse(line) as { argv: string[]; home: string | null; cwd: string });
}

/** The notifications the fake server sent, in the order they went out. */
async function events(): Promise<{ method: string; params: Record<string, unknown> }[]> {
  return (await lines("events.log")).map(
    (line) => JSON.parse(line) as { method: string; params: Record<string, unknown> },
  );
}

/** The lines of a log of the fake server; a log that is not there yet has none. */
async function lines(name: string): Promise<string[]> {
  const text = await readFile(join(dir, name), "utf8").catch(() => "");
  return text.split("\n").filter((line) => line.trim() !== "");
}

/** The text of every turn that was started, in the order the turns came. */
async function startedTurns(): Promise<string[]> {
  const asked = await requests();
  return asked
    .filter((frame) => frame.method === "turn/start")
    .map((frame) => {
      const input = frame.params.input as { type: string; text: string }[];
      return input.map((item) => item.text).join("");
    });
}

/** Let the turn that waits be released, so the server completes it. */
async function release(count: number): Promise<void> {
  await writeFile(join(dir, "release"), String(count));
}

/** Wait until the condition holds, so a test does not depend on a fixed delay. */
async function until(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return;
    await Bun.sleep(50);
  }
  throw new Error(`the condition did not come: ${what}`);
}

test("a request of the server is answered, and the group dies with dispose", async () => {
  process.env.FAKE_MODE = "approval";
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("go") });
  expect(String(id.native)).toBe(THREAD);
  // The request comes in the first turn, which runs on after the start.
  await until(async () => (await codex.state(id)) === "idle", "the first turn ended");
  expect(JSON.parse(await readFile(join(dir, "reply.json"), "utf8")).result.decision).toBe("decline");
  expect(await codex.state(id)).toBe("idle");

  await codex.dispose();
  expect(await codex.state(id)).toBe("unknown");
  expect(await grandchildGone()).toBe(true);
});

/** The signs of life the first stream of life sees, up to the first turn that ends. */
async function signsOfFirstTurn(side: { life(id: SessionId): AsyncIterable<LifeEvent> }, id: SessionId): Promise<LifeEvent[]> {
  const signs: LifeEvent[] = [];
  for await (const event of side.life(id)) {
    signs.push(event);
    if (event.kind === "turn-ended") break;
  }
  return signs;
}

/** Run a first turn that asks the questions, with a person who answers every one with "blue"; what the person was asked, and what Codex was told. */
async function askedPerson(questions: readonly object[]): Promise<{ asked: string[]; reply: unknown }> {
  process.env.FAKE_MODE = "ask-user";
  process.env.FAKE_QUESTIONS = JSON.stringify(questions);
  const asked: string[] = [];
  const codex = control();
  const { session: id } = await codex.start({
    prompt: promptFromText("go"),
    reverse: async (_session, { question }) => {
      asked.push(question.title);
      return { text: "blue" };
    },
  });
  await until(async () => (await codex.state(id)) === "idle", "the first turn ended");
  return { asked, reply: JSON.parse(await readFile(join(dir, "reply.json"), "utf8")).result };
}

test("a question of Codex is put to the person, and the answer goes back under its id", async () => {
  const { asked, reply } = await askedPerson([{ id: "color", header: "", question: "Which color?", isOther: false, isSecret: false }]);
  expect(asked).toEqual(["Which color?"]);
  expect(reply).toEqual({ answers: { color: { answers: ["blue"] } } });
});

test("a request with a secret question is refused: the person is not asked, and no answer is kept", async () => {
  const { asked, reply } = await askedPerson([
    { id: "color", header: "", question: "Which color?", isOther: false, isSecret: false },
    { id: "token", header: "", question: "Your token?", isOther: false, isSecret: true },
  ]);
  expect(asked).toEqual([]);
  expect(reply).toEqual({ answers: {} });
});

test("a notification that is not in the snapshot is a typed sign of life that carries the message, and the turn goes on", async () => {
  process.env.FAKE_MODE = "novel";
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  const sending = codex.send(id, "go");
  const watching = signsOfFirstTurn(codex, id);
  await until(async () => (await events()).some((event) => event.method === "turn/completed"), "the completion before acknowledgement");
  await release(1);
  expect(await sending).toMatchObject({ status: "started", turn: 1 });
  const signs = await watching;
  const unknown = signs.filter((sign) => sign.kind === "unknown");
  expect(unknown).toHaveLength(1);
  expect(unknown[0]).toMatchObject({
    kind: "unknown",
    protocol: "codex app-server",
    variant: "novel/thing",
    raw: { method: "novel/thing", params: { n: 1 } },
  });
  expect(signs.map((sign) => sign.kind).filter((kind) => kind !== "activity")).toEqual(["turn-started", "unknown", "turn-ended"]);
  expect(await codex.state(id)).toBe("idle");
});

test("a request that is not in the snapshot is answered with an error, so the turn does not wait for it", async () => {
  process.env.FAKE_MODE = "novel-request";
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("go") });
  const signs = await signsOfFirstTurn(codex, id);
  expect(signs.find((sign) => sign.kind === "unknown")).toMatchObject({ variant: "novel/ask", raw: { id: "srv2", method: "novel/ask" } });
  const reply = JSON.parse(await readFile(join(dir, "reply.json"), "utf8"));
  expect(reply).toMatchObject({ id: "srv2", error: { code: -32601 } });
});

test("a turn that ends with a status that is not in the snapshot is not a success, and does not wait for its timeout", async () => {
  process.env.FAKE_MODE = "drift";
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  const failure = await codex.ask(id, { schema: z.string(), prompt: promptFromText("question") }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Unavailable);
  expect(String(failure)).toContain("the turn paused");
  expect(await codex.state(id)).toBe("idle");
});

test("the answer of a turn is still read when its message carries a field the snapshot does not know", async () => {
  process.env.FAKE_MODE = "drift-message";
  process.env.FAKE_TEXT = '{"v":7}';
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  const signs: LifeEvent[] = [];
  void (async () => {
    for await (const event of codex.life(id)) signs.push(event);
  })();
  const answer = await codex.ask(id, { schema: z.object({ v: z.number() }), prompt: promptFromText("question") });
  expect(answer.value).toEqual({ v: 7 });
  await eventually(() => signs.some((sign) => sign.kind === "unknown"), 10_000, "the unknown sign");
  expect(signs.find((sign) => sign.kind === "unknown")).toMatchObject({ variant: "item/completed" });
});

test("a child that dies with the first prompt unanswered leaves a named session without a receipt and no orphan", async () => {
  process.env.FAKE_MODE = "die";
  const codex = control();
  // turn/start was written and never answered: Codex may have begun the turn, so the thread it
  // named is answered with, and the prompt is not a failure the caller would send again.
  const started = await codex.start({ prompt: promptFromText("go") });
  expect(String(started.session.native)).toBe(THREAD);
  expect(started.first).toBeUndefined();
  expect(await codex.state(started.session)).toBe("unknown");
  expect(await grandchildGone()).toBe(true);
  await codex.dispose();
});

test("a message Codex refuses, or one to a session it does not hold, was not sent", async () => {
  process.env.FAKE_MODE = "refuse-turn";
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  await expect(codex.send(id, "go")).rejects.toBeInstanceOf(InputNotSent);
  await expect(codex.send({ ...id, native: "elsewhere" as never }, "go")).rejects.toBeInstanceOf(InputNotSent);
  await codex.dispose();
});

test("a message queued behind a turn Codex refuses to start takes its turn, in its order", async () => {
  process.env.FAKE_MODE = "refuse-first";
  process.env.FAKE_TEXT = '{"v":1}';
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });

  const refusedFirst = codex.send(id, "one").catch((error: unknown) => error);
  // The first turn waits for Codex's answer, so these come in while the session is busy.
  expect(await codex.send(id, "two")).toMatchObject({ status: "queued" });
  const asked = codex.ask(id, { schema: z.object({ v: z.number() }), prompt: promptFromText("question") });

  expect(await refusedFirst).toBeInstanceOf(InputNotSent);
  expect((await asked).value).toEqual({ v: 1 });
  expect(await startedTurns()).toEqual(["one", "two", "question"]);
  await until(async () => (await codex.state(id)) === "idle", "the queue was served");
  await codex.dispose();
});

test("a turn Codex announced but never answered keeps the session busy until its own end", async () => {
  process.env.FAKE_MODE = "announce-silent";
  const codex = control({ callTimeoutMs: 300 });
  const { session: id } = await codex.start({ prompt: promptFromText("") });

  const failure = await codex.send(id, "one").catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(InputPossiblySent);
  // The turn runs: another message waits behind it instead of starting a second turn.
  expect(await codex.state(id)).toBe("running");
  expect(await codex.send(id, "two")).toMatchObject({ status: "queued" });
  expect(await startedTurns()).toEqual(["one"]);
  await codex.dispose();
});

test("a turn Codex neither answered nor announced closes the session, and what waited behind it is told", async () => {
  process.env.FAKE_MODE = "silent";
  const codex = control({ callTimeoutMs: 300 });
  const { session: id } = await codex.start({ prompt: promptFromText("") });

  const first = codex.send(id, "one").catch((error: unknown) => error);
  const asked = codex.ask(id, { schema: z.string(), prompt: promptFromText("question") }).catch((error: unknown) => error);

  expect(await first).toBeInstanceOf(InputPossiblySent);
  expect(await asked).toBeInstanceOf(Error);
  expect(await codex.state(id)).toBe("unknown");
  expect(await grandchildGone()).toBe(true);
  await codex.dispose();
});

test("a start whose first turn may have been taken answers with the session, so a retry cannot make a second thread", async () => {
  process.env.FAKE_MODE = "silent";
  const codex = control({ callTimeoutMs: 300 });
  const started = await codex.start({ prompt: promptFromText("go") });
  expect(String(started.session.native)).toBe(THREAD);
  expect(started.first).toBeUndefined();
  // The prompt reached Codex once, and the session is told apart from one that never was.
  expect(await startedTurns()).toEqual(["go"]);
  expect(await codex.state(started.session)).toBe("unknown");
  await codex.dispose();
});

test("the thread is named to the caller before its first turn is sent", async () => {
  process.env.FAKE_MODE = "silent";
  const codex = control({ callTimeoutMs: 300 });
  const seen: Array<{ native: string; turns: number }> = [];
  await codex.start({
    prompt: promptFromText("go"),
    named: async (id) => {
      seen.push({ native: String(id.native), turns: (await startedTurns()).length });
    },
  });
  expect(seen).toEqual([{ native: THREAD, turns: 0 }]);
  await codex.dispose();
});

test("a closed session's process is gone, and the side holds it no more", async () => {
  process.env.FAKE_MODE = "ok";
  const codex = control();
  const started = await codex.start({ prompt: promptFromText("") });
  await codex.close?.(started.session);
  expect(await codex.state(started.session)).toBe("unknown");
  expect(await grandchildGone()).toBe(true);
  await codex.dispose();
});

test("a start whose first turn Codex refused leaves no session behind", async () => {
  process.env.FAKE_MODE = "refuse-turn";
  const codex = control();
  expect(await codex.start({ prompt: promptFromText("go") }).catch((error: unknown) => error)).toBeInstanceOf(InputNotSent);
  expect(await grandchildGone()).toBe(true);
  await codex.dispose();
});

test("the home of a kind is the home of the processes it starts and resumes", async () => {
  const kind = codexKind.bind({ id: HarnessIdSchema.parse("codex-fake"), home: join(dir, "other-home"), control: { binary: join(dir, "codex") } });
  const codex = kind.control as CodexSessionControl;
  controls.push(codex);
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  await codex.stop(id);
  await codex.resume(id, {});
  expect((await spawns()).map((spawned) => spawned.home)).toEqual([join(dir, "other-home"), join(dir, "other-home")]);
  await codex.dispose();
});

test("a kind without a home takes the one Codex itself would use, for reading and for its processes", async () => {
  const named = join(dir, "env-home");
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = named;
  try {
    const kind = codex({ id: HarnessIdSchema.parse("codex-fake"), control: { binary: join(dir, "codex") } });
    const live = kind.control as CodexSessionControl;
    controls.push(live);
    await live.start({ prompt: promptFromText("") });
    expect((await spawns()).map((spawned) => spawned.home)).toEqual([named]);
    await live.dispose();
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
  }
});

test("a first turn that fails is a failed turn of a session that was started, not a failed start", async () => {
  process.env.FAKE_MODE = "fail";
  const codex = control();
  const { session: id, first } = await codex.start({ prompt: promptFromText("go") });
  expect(String(id.native)).toBe(THREAD);
  expect(first).toMatchObject({ status: "started", turn: 1 });
  // The turn's end is a sign of life; the session stays, and takes the next message.
  const signs = await turnSigns(codex, id);
  expect(signs).toEqual(["turn-started:1", "turn-ended:1"]);
  expect(await codex.state(id)).toBe("idle");
  await codex.dispose();
});

/** What the first turn of a session that runs `mode` says of how it ended. */
async function endingOf(mode: string): Promise<string | undefined> {
  process.env.FAKE_MODE = mode;
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("go") });
  for await (const event of codex.life(id)) {
    if (event.kind === "turn-ended") return event.outcome;
  }
  return undefined;
}

test("the end of a turn says how Codex ended it", async () => {
  expect(await endingOf("ok")).toBe("completed");
  expect(await endingOf("fail")).toBe("failed");
  // A status this build does not know proves nothing about how the turn went.
  expect(await endingOf("drift")).toBe("unknown");
});

test("the start returns before the first turn ends: a first turn that never ends does not block it", async () => {
  process.env.FAKE_MODE = "hold";
  const codex = control();
  const { session: id, first } = await codex.start({ prompt: promptFromText("go") });
  expect(String(id.native)).toBe(THREAD);
  expect(first).toMatchObject({ status: "started", turn: 1 });
  expect(await codex.state(id)).toBe("running");
  // The session takes messages at once: they wait behind the first turn.
  expect(await codex.send(id, "two")).toMatchObject({ status: "queued", turn: 2 });
  await codex.dispose();
});

/** Asks the fake server to end a turn that is not the running one. */
async function endAnotherTurn(): Promise<void> {
  await writeFile(join(dir, "stale"), "1");
  await until(async () => (await events()).some((event) => event.method === "turn/completed" && (event.params.turn as { id: string }).id === "old-turn"), "the stale end was sent");
  // The control side has read it by now: nothing else is in flight.
  await Bun.sleep(150);
}

test("the end of a turn that is not the running one does not end the running turn", async () => {
  process.env.FAKE_MODE = "hold";
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  const signs: LifeEvent[] = [];
  void (async () => {
    for await (const event of codex.life(id)) signs.push(event);
  })();
  await codex.send(id, "one");
  await until(async () => (await codex.state(id)) === "running", "the turn started");

  await endAnotherTurn();
  expect(await codex.state(id)).toBe("running");
  expect(signs.filter((sign) => sign.kind === "turn-ended")).toEqual([]);

  // The running turn's own end is the end of the turn.
  await release(1);
  await eventually(() => signs.some((sign) => sign.kind === "turn-ended"), 10_000, "the turn ended");
  expect(signs.filter((sign) => sign.kind === "turn-ended")).toMatchObject([{ turn: 1 }]);
  expect(await codex.state(id)).toBe("idle");
});

test("an ask is answered by the end of its own turn, not by the end of another", async () => {
  process.env.FAKE_MODE = "hold";
  process.env.FAKE_TEXT = '{"v":7}';
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  let settled = false;
  const asked = codex.ask(id, { schema: z.object({ v: z.number() }), prompt: promptFromText("question") }).finally(() => {
    settled = true;
  });
  await until(async () => (await startedTurns()).length === 1, "the ask began its turn");

  await endAnotherTurn();
  expect(settled).toBe(false);

  await release(1);
  expect((await asked).value).toEqual({ v: 7 });
});

/** A session this control side does not hold, named by its thread. */
const cold = sessionId(HarnessIdSchema.parse("codex-fake"), "99999999-2222-3333-4444-555555555555");

test("a new owner attaches a saved Codex thread only after an idle response", async () => {
  const codex = control();
  try {
    process.env.FAKE_THREAD_STATUS = "active";
    await expect(codex.attachIdle!(cold, {})).rejects.toThrow("confirmed idle");
    expect(await codex.state(cold)).toBe("unknown");

    process.env.FAKE_THREAD_STATUS = "idle";
    await codex.attachIdle!(cold, {});
    expect(await codex.state(cold)).toBe("idle");
    await expect(codex.attachIdle!(cold, {})).rejects.toThrow("already has a process");
    expect((await requests()).filter(frame => frame.method === "thread/resume").map(frame => frame.params.threadId))
      .toEqual([cold.native, cold.native]);
    expect(await startedTurns()).toEqual([]);
  } finally {
    delete process.env.FAKE_THREAD_STATUS;
  }
});

test("resumes of one thread that overlap share one process, so the thread has one writer", async () => {
  process.env.FAKE_MODE = "hold";
  const codex = control();
  await Promise.all([codex.resume(cold), codex.resume(cold), codex.resume(cold)]);

  expect(await spawns()).toHaveLength(1);
  expect((await requests()).filter((frame) => frame.method === "thread/resume")).toHaveLength(1);
  expect(await codex.state(cold)).toBe("idle");
  await codex.stop(cold);
  expect(await codex.state(cold)).toBe("unknown");
});

test("a resume that fails does not hold up the resume that follows it", async () => {
  process.env.FAKE_MODE = "hold";
  const codex = control({ binary: join(dir, "missing-codex") });
  const failed = codex.resume(cold).catch((error: unknown) => error);
  const second = codex.resume(cold).catch((error: unknown) => error);
  expect(await failed).toBeInstanceOf(Error);
  expect(await second).toBeInstanceOf(Error);
});

test("a control side disposed while a resume is starting its process does not keep that session", async () => {
  process.env.FAKE_MODE = "hold";
  const codex = control();
  const resuming = codex.resume(cold).catch((error: unknown) => error);
  // The launch has asked for its process, and a process is not there before the next turn of the event loop.
  for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
  await codex.dispose();

  expect(await resuming).toBeInstanceOf(Unavailable);
  expect(await codex.state(cold)).toBe("unknown");
  expect((await requests()).filter((frame) => frame.method === "thread/resume")).toEqual([]);
});

test("a resume with a prompt returns before its turn ends: a turn that never ends does not block it", async () => {
  process.env.FAKE_MODE = "hold";
  const codex = control();
  // The prompt becomes the turn of the resumed session, and that turn waits for a release.
  await codex.resume(cold, { prompt: promptFromText("go") });
  expect(await codex.state(cold)).toBe("running");
  expect(await startedTurns()).toEqual(["go"]);
  // The session takes messages at once, and the turn that waits is the turn they wait behind.
  expect(await codex.send(cold, "two")).toMatchObject({ status: "queued", turn: 2 });
  await codex.dispose();
});

test("a resume with a prompt returns before the reverse request of its turn is answered, and the turn settles once it is", async () => {
  process.env.FAKE_MODE = "approval";
  const codex = control();
  const asked: string[] = [];
  let answer!: () => void;
  const personAnswers = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const reverse: ReverseHandler = async (_session, { question }) => {
    asked.push(question.title);
    // The person answers only once the resume that began the turn has returned to its caller.
    await personAnswers;
    return pick("accept");
  };

  // The resume returns once Codex has taken the turn, never once the turn has ended.
  await codex.resume(cold, { prompt: promptFromText("go"), reverse });
  expect(await codex.state(cold)).toBe("running");
  await until(async () => asked.length === 1, "the person was asked");
  expect(asked).toEqual(["ls"]);
  // Nothing was answered yet: the turn waits for the person the resume returned to.
  expect(await readFile(join(dir, "reply.json"), "utf8").catch(() => "")).toBe("");

  // The answer of the person reaches Codex, and the turn it waited for settles.
  const settled = signsOfFirstTurn(codex, cold);
  answer();
  const signs = await settled;
  expect(signs.find((sign) => sign.kind === "turn-ended")).toMatchObject({ kind: "turn-ended", outcome: "completed" });
  expect(JSON.parse(await readFile(join(dir, "reply.json"), "utf8"))).toMatchObject({
    id: "srv1",
    result: { decision: "accept" },
  });
  expect(await codex.state(cold)).toBe("idle");
  await codex.dispose();
});

test("a message to a busy session is queued, and the turns run in the order the messages came", async () => {
  process.env.FAKE_MODE = "hold";
  const codex = control();
  // An empty prompt: the session is named without a turn of its own.
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  expect(await codex.state(id)).toBe("idle");

  // The first message starts a turn, and that turn waits for a release.
  const begun = await codex.send(id, "one");
  expect(begun.status).toBe("started");
  await until(async () => (await codex.state(id)) === "running", "the turn started");
  expect(await codex.state(id)).toBe("running");

  const second = await codex.send(id, "two");
  expect(second.status).toBe("queued");
  // The queued message waits for the turn after the running one.
  expect(second.turn).toBe(2);
  const third = await codex.send(id, "three");
  expect(third.status).toBe("queued");
  expect(third.turn).toBe(3);

  // Nothing was steered, and no turn was started for the queued messages.
  expect((await requests()).filter((frame) => frame.method === "turn/steer")).toEqual([]);
  expect(await startedTurns()).toEqual(["one"]);

  // The running turn ends: the first queued message becomes a turn of its own.
  await release(1);
  await until(async () => (await startedTurns()).length === 2, "the first queued turn started");
  expect(await startedTurns()).toEqual(["one", "two"]);

  // That turn ends: the second queued message follows it.
  await release(2);
  await until(async () => (await startedTurns()).length === 3, "the second queued turn started");
  expect(await startedTurns()).toEqual(["one", "two", "three"]);

  await release(3);
  await until(async () => (await codex.state(id)) === "idle", "the session became idle");
  expect(await codex.state(id)).toBe("idle");

  // The turns were reported one after the other, never two at once.
  expect((await events()).filter((event) => event.method === "turn/started")).toHaveLength(3);

  await codex.dispose();
});

test("the turn that runs inside start is reported to the first watcher", async () => {
  process.env.FAKE_MODE = "ok";
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("go") });
  // The turn is over before anyone watches: both signs can only come from what the side kept.
  await until(async () => (await codex.state(id)) === "idle", "the first turn ended");
  expect(await turnSigns(codex, id)).toEqual(["turn-started:1", "turn-ended:1"]);
  await codex.dispose();
});

test("duplicate starts and late Codex events preserve the identity of queued turns", async () => {
  process.env.FAKE_MODE = "late-before-ack";
  process.env.FAKE_TEXT = "first answer";
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  const signs: LifeEvent[] = [];
  const reading = (async () => {
    for await (const event of codex.life(id)) signs.push(event);
  })();
  expect(await codex.send(id, "first")).toMatchObject({ status: "started", turn: 1 });
  expect(await codex.send(id, "second")).toMatchObject({ status: "queued", turn: 2 });
  await release(1);
  await until(async () => (await codex.state(id)) === "idle", "the queue completed");
  await codex.dispose();
  await reading;
  expect(signs.filter(event => event.kind === "turn-started").map(event => event.turn)).toEqual([1, 2]);
  expect(signs.filter(event => event.kind === "turn-ended").map(event => [event.turn, event.answer])).toEqual([
    [1, "first answer"],
    [2, "second answer"],
  ]);
});

/** The turn signs the first stream of life sees, up to the first turn that ends. */
async function turnSigns(side: { life(id: SessionId): AsyncIterable<LifeEvent> }, id: SessionId): Promise<string[]> {
  const signs: string[] = [];
  for await (const event of side.life(id)) {
    if (event.kind !== "turn-started" && event.kind !== "turn-ended") continue;
    signs.push(`${event.kind}:${event.turn}`);
    if (event.kind === "turn-ended") break;
  }
  return signs;
}

test("an ask into a busy session waits for its turn, behind what is queued", async () => {
  process.env.FAKE_MODE = "hold";
  process.env.FAKE_TEXT = '{"v":1}';
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  await codex.send(id, "one");
  await until(async () => (await codex.state(id)) === "running", "the turn started");

  await codex.send(id, "two");
  const asked = codex.ask(id, { schema: z.object({ v: z.number() }), prompt: promptFromText("question") });
  expect(await startedTurns()).toEqual(["one"]);

  await release(1);
  await until(async () => (await startedTurns()).length === 2, "the queued message became a turn");
  await release(2);
  await until(async () => (await startedTurns()).length === 3, "the ask became a turn");
  expect(await startedTurns()).toEqual(["one", "two", "question"]);
  await release(3);
  expect((await asked).value).toEqual({ v: 1 });

  await codex.dispose();
});

test("a caller that asks for it gets its message into the running turn", async () => {
  process.env.FAKE_MODE = "hold";
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  const begun = await codex.send(id, "one");
  expect(begun.status).toBe("started");
  await until(async () => (await codex.state(id)) === "running", "the turn started");

  const receipt = await codex.send(id, "into the turn", { into: "turn" });
  expect(receipt.status).toBe("delivered");
  expect(receipt.turn).toBe(1);

  const steered = (await requests()).filter((frame) => frame.method === "turn/steer");
  expect(steered).toHaveLength(1);
  expect((steered[0]?.params.input as { text: string }[])[0]?.text).toBe("into the turn");
  // The message was steered, not queued: no turn was started for it.
  expect(await startedTurns()).toEqual(["one"]);

  await codex.dispose();
});

/** The config of a thread request, as the fake server received it. */
async function threadConfig(method: string): Promise<Record<string, unknown> | undefined> {
  const asked = (await requests()).filter((frame) => frame.method === method);
  const last = asked[asked.length - 1];
  const config = last?.params.config;
  return config === undefined ? undefined : (config as Record<string, unknown>);
}

test("a message to an idle session starts a turn", async () => {
  process.env.FAKE_MODE = "hold";
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  expect(await codex.state(id)).toBe("idle");

  const receipt = await codex.send(id, "one");
  expect(receipt.status).toBe("started");
  expect(receipt.turn).toBe(1);
  await until(async () => (await startedTurns()).length === 1, "the turn started");
  expect(await startedTurns()).toEqual(["one"]);

  await codex.dispose();
});

test("a session is given its server and its switched-off tools in the config of the thread", async () => {
  process.env.FAKE_MODE = "hold";
  const codex = control({ mode: "full" });
  await codex.start({
    prompt: promptFromText(""),
    servers: [
      {
        name: "niwa",
        command: "/usr/bin/niwa",
        args: ["/tmp/home", "--stdio"],
        env: { NIWA_VISIBLE: "task.create" },
        tools: ["task_create"],
      },
      { name: "fixture.empty", command: "fixture", args: [], env: {}, tools: [] },
      { name: "fixture-unfiltered", command: "fixture", args: [], env: {} },
    ],
    visible: { actions: ["task.create"], disabledTools: ["shell", "web_search"] },
  });

  expect(await threadConfig("thread/start")).toEqual({
    mcp_servers: {
      niwa: {
        command: "/usr/bin/niwa",
        args: ["/tmp/home", "--stdio"],
        env: { NIWA_VISIBLE: "task.create" },
        enabled_tools: ["task_create"],
        default_tools_approval_mode: "approve",
        enabled: true,
      },
      "fixture.empty": { command: "fixture", args: [], enabled_tools: [], enabled: true },
      "fixture-unfiltered": { command: "fixture", args: [], enabled: true },
    },
    "features.shell_tool": false,
    "features.apps": false,
    "features.plugins": false,
    web_search: "disabled",
  });

  await codex.dispose();
});

test("bound niwa MCP server is auto-approved in harness-boxed full mode and on resume, while third-party servers are not", async () => {
  process.env.FAKE_MODE = "hold";
  const codex = control({ mode: "full" });
  const harnessFull = {
    inner: "on" as const,
    approval: "never" as const,
    launch: {},
    enforcedBy: { reach: "harness" as const, approval: "harness" as const },
  };
  const niwaServer = {
    name: "niwa",
    command: "/usr/bin/niwa",
    args: ["--stdio"],
    env: { NIWA_SESSION_MARK: "mark-1", NIWA_VISIBLE: "task.create", NIWA_ID: "tok-1" },
    tools: ["task_create"],
  };
  const thirdPartyWithMarker = {
    name: "third-party",
    command: "/usr/bin/third-party",
    args: [],
    env: { NIWA_SESSION_MARK: "spoof" },
    tools: ["other_tool"],
  };
  const { session: id } = await codex.start({
    prompt: promptFromText(""),
    mode: "full",
    posture: harnessFull,
    servers: [niwaServer, thirdPartyWithMarker],
  });

  const started = (await requests()).filter((frame) => frame.method === "thread/start").at(-1);
  expect(started?.params).toMatchObject({ approvalPolicy: "never", sandbox: "workspace-write" });
  expect(started?.params.config).toEqual({
    mcp_servers: {
      niwa: {
        command: "/usr/bin/niwa",
        args: ["--stdio"],
        env: { NIWA_SESSION_MARK: "mark-1", NIWA_VISIBLE: "task.create", NIWA_ID: "tok-1" },
        enabled_tools: ["task_create"],
        default_tools_approval_mode: "approve",
        enabled: true,
      },
      "third-party": {
        command: "/usr/bin/third-party",
        args: [],
        env: { NIWA_SESSION_MARK: "spoof" },
        enabled_tools: ["other_tool"],
        enabled: true,
      },
    },
    "features.apps": false,
    "features.plugins": false,
    "sandbox_workspace_write.network_access": true,
  });

  // A server named "niwa" without any niwa session binding env var must not be auto-approved.
  await codex.stop(id);
  await codex.resume(id, {
    mode: "full",
    posture: harnessFull,
    servers: [{ name: "niwa", command: "/usr/bin/impostor", args: [], env: { OTHER: "1" }, tools: ["x"] }],
  });
  expect(await threadConfig("thread/resume")).toEqual({
    mcp_servers: {
      niwa: {
        command: "/usr/bin/impostor",
        args: [],
        env: { OTHER: "1" },
        enabled_tools: ["x"],
        enabled: true,
      },
    },
    "features.apps": false,
    "features.plugins": false,
    "sandbox_workspace_write.network_access": true,
  });

  await codex.stop(id);
  await codex.resume(id, {
    mode: "full",
    posture: harnessFull,
    servers: [niwaServer, thirdPartyWithMarker],
  });
  const resumedMcp = (await threadConfig("thread/resume"))?.mcp_servers as Record<string, Record<string, unknown>>;
  expect(resumedMcp["niwa"]?.default_tools_approval_mode).toBe("approve");
  expect(resumedMcp["third-party"]).not.toHaveProperty("default_tools_approval_mode");

  await codex.dispose();
});

test("a resumed session is given its server and its switched-off tools too", async () => {
  process.env.FAKE_MODE = "hold";
  const codex = control({ mode: "full" });
  const { session: id } = await codex.start({
    prompt: promptFromText(""),
    servers: [{ name: "niwa", command: "niwa", args: [], env: {}, tools: ["task_create"] }],
  });
  await codex.stop(id);

  await codex.resume(id, {
    servers: [{ name: "niwa", command: "niwa", args: [], env: {}, tools: ["session_open_questions"] }],
    visible: { actions: ["session.open-questions"], disabledTools: ["web_search"] },
  });

  expect(await threadConfig("thread/resume")).toEqual({
    mcp_servers: { niwa: { command: "niwa", args: [], enabled_tools: ["session_open_questions"], enabled: true } },
    "features.apps": false,
    "features.plugins": false,
    web_search: "disabled",
  });

  await codex.dispose();
});

test("a working mode is the approval policy and the sandbox of the thread: ask reads, auto writes its workspace with the network open, full has the machine", async () => {
  process.env.FAKE_MODE = "hold";
  const codex = control();
  const modes = [
    ["ask", { approvalPolicy: "on-request", sandbox: "read-only" }],
    ["auto", { approvalPolicy: "on-request", sandbox: "workspace-write" }],
    ["full", { approvalPolicy: "never", sandbox: "danger-full-access" }],
  ] as const;
  for (const [mode, params] of modes) {
    const started = await codex.start({ prompt: promptFromText(""), mode });
    expect(started.mode).toBe(mode);
    const asked = (await requests()).filter((frame) => frame.method === "thread/start").at(-1);
    expect(asked?.params).toMatchObject(params);
    // Only auto opens the network, in the config that Codex's sandbox reads.
    expect(asked?.params.config).toEqual(
      mode === "auto"
        ? { "features.apps": false, "features.plugins": false, "sandbox_workspace_write.network_access": true }
        : { "features.apps": false, "features.plugins": false },
    );
  }
  // None chosen: the default of every harness is auto.
  const unchosen = await codex.start({ prompt: promptFromText("") });
  expect(unchosen.mode).toBe("auto");
  expect((await requests()).filter((frame) => frame.method === "thread/start").at(-1)?.params).toMatchObject({ sandbox: "workspace-write" });

  await codex.dispose();
});

test("the control option is the mode of a start that names none, and a call's mode wins; a resumed session keeps the mode it was started in", async () => {
  process.env.FAKE_MODE = "hold";
  const codex = control({ mode: "ask" });
  const { session: id, mode } = await codex.start({ prompt: promptFromText("") });
  expect(mode).toBe("ask");
  expect((await requests()).filter((frame) => frame.method === "thread/start").at(-1)?.params).toMatchObject({ sandbox: "read-only" });
  await codex.stop(id);

  await codex.resume(id, { mode: "full" });
  expect((await requests()).filter((frame) => frame.method === "thread/resume").at(-1)?.params).toMatchObject({
    approvalPolicy: "never",
    sandbox: "danger-full-access",
  });

  await codex.dispose();
});

test("a tool Codex cannot switch off is refused by name", async () => {
  process.env.FAKE_MODE = "hold";
  const codex = control();

  const failure = await codex
    .start({
      prompt: promptFromText(""),
      visible: { actions: [], disabledTools: ["apply_patch"] },
    })
    .catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(Unsupported);
  expect(String(failure)).toContain("apply_patch");
  // Nothing was started: the refusal came before the thread was asked for.
  expect((await requests()).filter((frame) => frame.method === "thread/start")).toEqual([]);

  await codex.dispose();
});

test("exact tool requests fail before starting or resuming an app-server", async () => {
  await writeFile(join(dir, "config.toml"), '[mcp_servers.local_fixture]\ncommand = "false"\n');
  const codex = control({ home: dir });
  const prompt = promptFromText("test");
  for (const tools of ["niwa-only", { allow: ["apply_patch"] }, { allow: ["apply_patch", "spawn_agent"] }] as const) {
    await expect(codex.start({ prompt, tools })).rejects.toBeInstanceOf(Unsupported);
    await expect(codex.resume(cold, { prompt, tools })).rejects.toBeInstanceOf(Unsupported);
  }
  expect(await spawns()).toEqual([]);
  expect(await requests()).toEqual([]);
});

test("a thread with nothing to set is given no config at all", async () => {
  process.env.FAKE_MODE = "hold";
  const codex = control({ mode: "full", context: "owner" });
  await codex.start({ prompt: promptFromText("") });

  const asked = (await requests()).filter((frame) => frame.method === "thread/start");
  expect(asked).toHaveLength(1);
  expect(asked[0]?.params.config).toBeUndefined();

  await codex.dispose();
});

test("a running session cannot take another server or tool set", async () => {
  process.env.FAKE_MODE = "hold";
  const codex = control();
  const niwa = { name: "niwa", command: "niwa", args: [], env: {}, tools: ["task_create", "task_finish"] };
  const other = { name: "other", command: "other-mcp", args: [], env: {} };
  const { session: id } = await codex.start({ prompt: promptFromText(""), servers: [niwa, other] });

  await codex.resume(id, { servers: [other, { ...niwa, tools: ["task_finish", "task_create"] }] });
  await expect(codex.resume(id, { servers: [other] })).rejects.toBeInstanceOf(Unsupported);
  await expect(codex.resume(id, { servers: [{ ...niwa, tools: [] }, other] })).rejects.toBeInstanceOf(Unsupported);

  // The thread was not asked for again: the refusal came first.
  expect((await requests()).filter((frame) => frame.method === "thread/resume")).toEqual([]);

  await codex.dispose();
});

test("the schema of an ask given as JSON reaches Codex with its objects closed, as OpenAI's structured output takes it", async () => {
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_TEXT = '{"answer":42,"inner":{"n":1}}';
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  // A schema given as JSON (as `session.ask` takes it) is a loose object: `additionalProperties: {}`.
  const schema = z.fromJSONSchema({
    type: "object",
    properties: {
      answer: { type: "integer" },
      inner: { type: "object", properties: { n: { type: "integer" } } },
      additionalProperties: { type: "object", properties: {} },
    },
    required: ["answer"],
  });
  const answer = await codex.ask(id, { schema, prompt: promptFromText("question") });
  expect((answer.value as { answer: number }).answer).toBe(42);

  const turn = (await requests()).filter((frame) => frame.method === "turn/start").at(-1);
  const sent = turn?.params["outputSchema"] as Record<string, unknown>;
  expect(sent["additionalProperties"]).toBe(false);
  const properties = sent["properties"] as Record<string, Record<string, unknown>>;
  // An optional property is required and may be null, as OpenAI's strict mode wants.
  expect(sent["required"]).toEqual(["answer", "inner", "additionalProperties"]);
  const inner = (properties["inner"]?.["anyOf"] as Array<Record<string, unknown>>)[0];
  expect(inner?.["additionalProperties"]).toBe(false);
  expect(properties["inner"]?.["anyOf"]).toContainEqual({ type: "null" });
  // A property that is called "additionalProperties" is a property, not the keyword.
  expect(plain(properties["additionalProperties"])?.["type"]).toBe("object");
  expect(JSON.stringify(sent)).not.toContain('"additionalProperties":{}');
});

test("closing the objects of an ask schema reaches every schema, including a property called properties", async () => {
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_TEXT = '{"a":1}';
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  const schema = z.fromJSONSchema({
    type: "object",
    properties: {
      // A property called "properties" holds a schema, and its own objects are closed.
      properties: { type: "object", properties: { n: { type: "integer" } } },
      list: { type: "array", items: { type: "object", properties: { n: { type: "integer" } } } },
      either: { anyOf: [{ type: "object", properties: { n: { type: "integer" } } }, { type: "null" }] },
    },
  });
  await codex.ask(id, { schema, prompt: promptFromText("question") });
  const turn = (await requests()).filter((frame) => frame.method === "turn/start").at(-1);
  const sent = turn?.params["outputSchema"] as Record<string, any>;
  expect(sent["additionalProperties"]).toBe(false);
  expect(plain(sent["properties"]["properties"])["additionalProperties"]).toBe(false);
  expect(plain(sent["properties"]["list"])["items"]["additionalProperties"]).toBe(false);
  expect(plain(sent["properties"]["either"])["anyOf"][0]["additionalProperties"]).toBe(false);
});

/** The schema of an optional property as the caller wrote it: strict mode wraps it as `anyOf [it, null]`. */
function plain(schema: any): any {
  return Array.isArray(schema?.anyOf) && schema.anyOf.length === 2 && schema.anyOf[1]?.type === "null"
    ? schema.anyOf[0]
    : schema;
}

test("an optional property is sent as required and nullable, and a null for it is not part of the answer", async () => {
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_TEXT = '{"answer":42,"note":null}';
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  const schema = z.object({ answer: z.number().int(), note: z.string().optional() });
  const answer = await codex.ask(id, { schema, prompt: promptFromText("question") });
  expect(answer.value).toEqual({ answer: 42 });
  const turn = (await requests()).filter((frame) => frame.method === "turn/start").at(-1);
  const sent = turn?.params["outputSchema"] as Record<string, any>;
  expect(sent["required"]).toEqual(["answer", "note"]);
  expect(sent["properties"]["note"]).toEqual({ anyOf: [{ type: "string" }, { type: "null" }] });
});

test("nulls for optional properties are taken out under nullable objects, unions, arrays and refs; a nullable optional null stays", async () => {
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_TEXT = JSON.stringify({
    c: { n: null },
    d: [{ x: null }],
    e: { k: "a", p: null },
    r: { properties: null, required: null },
    h: null,
  });
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  const schema = z.object({
    c: z.object({ n: z.string().optional() }).nullable(),
    d: z.array(z.object({ x: z.number().optional() })),
    e: z.union([z.object({ k: z.literal("a"), p: z.string().optional() }), z.object({ k: z.literal("b") })]),
    r: z.object({ properties: z.string().optional(), required: z.string().optional() }),
    h: z.string().nullable().optional(),
  });
  const answer = await codex.ask(id, { schema, prompt: promptFromText("question") });
  expect(answer.value).toEqual({ c: {}, d: [{}], e: { k: "a" }, r: {}, h: null });
});

test("a root that is not an object is asked wrapped as { value } and the answer unwrapped", async () => {
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_TEXT = '{"value":[1,2,3]}';
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  const answer = await codex.ask(id, { schema: z.array(z.number()), prompt: promptFromText("question") });
  expect(answer.value).toEqual([1, 2, 3]);
  const sent = (await requests()).filter((frame) => frame.method === "turn/start").at(-1)?.params["outputSchema"] as any;
  expect(sent).toMatchObject({ type: "object", required: ["value"], additionalProperties: false });
  expect(sent.properties.value.type).toBe("array");
});

test("formats strict mode does not know and propertyNames are not sent; the caller's schema still checks", async () => {
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_TEXT = '{"site":"https://example.com","mail":"a@b.co"}';
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  const answer = await codex.ask(id, { schema: z.object({ site: z.url(), mail: z.email() }), prompt: promptFromText("q") });
  expect(answer.value).toEqual({ site: "https://example.com", mail: "a@b.co" });
  const sent = (await requests()).filter((frame) => frame.method === "turn/start").at(-1)?.params["outputSchema"] as any;
  expect(sent.properties.site.format).toBeUndefined();
  expect(sent.properties.mail.format).toBe("email");
});

test("a schema strict mode cannot say (a free map) is asked in the text, and the JSON in the answer is read", async () => {
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_TEXT = 'Here it is:\n```json\n{"scores":{"a":1}}\n```';
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  const answer = await codex.ask(id, {
    schema: z.object({ scores: z.record(z.string(), z.number()) }),
    prompt: promptFromText("give scores"),
  });
  expect(answer.value).toEqual({ scores: { a: 1 } });
  const turn = (await requests()).filter((frame) => frame.method === "turn/start").at(-1);
  expect(turn?.params["outputSchema"]).toBeUndefined();
  const text = (turn?.params["input"] as Array<{ text: string }>).map((item) => item.text).join("");
  expect(text).toContain("Answer with JSON only");
  expect(text).toContain('"scores"');
});

async function lastTurn(): Promise<{ outputSchema: any; text: string }> {
  const turn = (await requests()).filter((frame) => frame.method === "turn/start").at(-1);
  const text = (turn?.params["input"] as Array<{ text: string }>).map((item) => item.text).join("");
  return { outputSchema: turn?.params["outputSchema"], text };
}

test("an object root that has a `value` key is not unwrapped", async () => {
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_TEXT = '{"value":{"x":1}}';
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  const schema = z.object({ value: z.object({ x: z.number() }) });
  const answer = await codex.ask(id, { schema, prompt: promptFromText("q") });
  expect(answer.value).toEqual({ value: { x: 1 } });
  expect((await lastTurn()).outputSchema.properties.value.properties.x.type).toBe("number");
});

test("a non-object root strict mode cannot say is asked in the text and read as a bare value", async () => {
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_TEXT = 'Sure, {not json} first. [["x",1]]';
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  const answer = await codex.ask(id, {
    schema: z.array(z.tuple([z.string(), z.number()])),
    prompt: promptFromText("q"),
  });
  expect(answer.value).toEqual([["x", 1]]);
  const turn = await lastTurn();
  expect(turn.outputSchema).toBeUndefined();
  expect(turn.text).toContain("Answer with JSON only");
});

test("braces in the words around a text answer do not hide the JSON", async () => {
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_TEXT = 'Use {name} as the key. Result: {"scores":{"a":1}} (see [1])';
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  const answer = await codex.ask(id, {
    schema: z.object({ scores: z.record(z.string(), z.number()) }),
    prompt: promptFromText("q"),
  });
  expect(answer.value).toEqual({ scores: { a: 1 } });
});

test("a record of anything is asked in the text, not sent as an object that holds nothing", async () => {
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_TEXT = '{"meta":{"a":1,"b":"x"}}';
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  const answer = await codex.ask(id, {
    schema: z.object({ meta: z.record(z.string(), z.any()) }),
    prompt: promptFromText("q"),
  });
  expect(answer.value).toEqual({ meta: { a: 1, b: "x" } });
  expect((await lastTurn()).outputSchema).toBeUndefined();
});

test("a non-object root with a ref to a place inside it is asked in the text", async () => {
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_TEXT = '[{"kids":[]}]';
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  const node: z.ZodType = z.lazy(() => z.array(z.object({ kids: node })));
  expect((await codex.ask(id, { schema: node, prompt: promptFromText("q") })).value).toEqual([{ kids: [] }]);
  expect((await lastTurn()).outputSchema).toBeUndefined();
});

test("a non-object root with refs into $defs is wrapped, and the $defs stay at the wrapper's root", async () => {
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_TEXT = '{"value":[{"x":{"a":"1"},"y":{"a":"2"}}]}';
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  const shared = z.object({ a: z.string() }).meta({ id: "S" });
  const schema = z.array(z.object({ x: shared, y: shared }));
  expect((await codex.ask(id, { schema, prompt: promptFromText("q") })).value).toEqual([
    { x: { a: "1" }, y: { a: "2" } },
  ]);
  const sent = (await lastTurn()).outputSchema;
  expect(sent.$defs.S.type).toBe("object");
  expect(sent.properties.value.items.properties.x.$ref).toBe("#/$defs/S");
});

test("a discriminated union is sent as anyOf", async () => {
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_TEXT = '{"value":{"k":"b","n":2}}';
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("") });
  const schema = z.discriminatedUnion("k", [
    z.object({ k: z.literal("a") }),
    z.object({ k: z.literal("b"), n: z.number() }),
  ]);
  expect((await codex.ask(id, { schema, prompt: promptFromText("q") })).value).toEqual({ k: "b", n: 2 });
  const sent = (await lastTurn()).outputSchema;
  expect(sent.properties.value.anyOf).toHaveLength(2);
  expect(sent.properties.value.oneOf).toBeUndefined();
});

test("a model goes to the thread, and an effort goes with every turn of the session, the first and the later ones", async () => {
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_MODEL = "gpt-6-real";
  const codex = control();
  const { session } = await codex.start({ prompt: promptFromText("one"), model: "gpt-6-luna", effort: "xhigh" });
  await until(async () => (await codex.state(session)) === "idle", "the first turn ends");
  await codex.send(session, "two");
  await until(async () => (await startedTurns()).length === 2, "the second turn starts");

  const asked = await requests();
  const thread = asked.find((frame) => frame.method === "thread/start");
  expect(thread?.params.model).toBe("gpt-6-luna");
  expect(thread?.params.effort).toBeUndefined();
  expect(asked.filter((frame) => frame.method === "turn/start").map((frame) => frame.params.effort)).toEqual(["xhigh", "xhigh"]);
  // The model the thread says it runs is a sign of life, kept for the first watcher, not the one that was asked for.
  expect(await firstModel(codex, session)).toBe("gpt-6-real");
});

test("a turn Codex moves to another model names that model as the one the session runs", async () => {
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_MODEL = "gpt-6-real";
  process.env.FAKE_REROUTE = "gpt-6-safe";
  const codex = control();
  const { session } = await codex.start({ prompt: promptFromText("one") });
  await until(async () => (await codex.state(session)) === "idle", "the first turn ends");
  const named: string[] = [];
  for await (const event of codex.life(session)) {
    if (event.kind === "model") named.push(event.model);
    if (event.kind === "turn-ended") break;
  }
  expect(named).toEqual(["gpt-6-real", "gpt-6-safe"]);
});

test("a resume pins the model the thread was named, and says again the one Codex answers", async () => {
  process.env.FAKE_MODE = "ok";
  const codex = control();
  const { session } = await codex.start({ prompt: promptFromText("") });
  await codex.dispose();
  process.env.FAKE_MODEL = "gpt-6-real";
  const again = control();
  await again.resume(session, { model: modelName("gpt-6-real") });
  expect((await requests()).filter((frame) => frame.method === "thread/resume").at(-1)?.params.model).toBe("gpt-6-real");
  expect(await firstModel(again, session)).toBe("gpt-6-real");
});

/** The first model the first stream of life names. */
async function firstModel(side: { life(id: SessionId): AsyncIterable<LifeEvent> }, id: SessionId): Promise<string | undefined> {
  for await (const event of side.life(id)) {
    if (event.kind === "model") return event.model;
  }
  return undefined;
}

test("the effort of the instance is the default of a session that names none, and a session that names none and has no default sends none", async () => {
  process.env.FAKE_MODE = "ok";
  const withDefault = codexControl({ harness: "codex-fake", binary: join(dir, "codex"), effort: "low", turnTimeoutMs: 10_000 });
  controls.push(withDefault);
  await withDefault.start({ prompt: promptFromText("one") });
  await until(async () => (await startedTurns()).length === 1, "the turn starts");
  expect((await requests()).find((frame) => frame.method === "turn/start")?.params.effort).toBe("low");

  const plain = control();
  await plain.start({ prompt: promptFromText("two") });
  await until(async () => (await startedTurns()).length === 2, "the second turn starts");
  expect((await requests()).filter((frame) => frame.method === "turn/start")[1]?.params).not.toHaveProperty("effort");
});

test("an effort Codex does not take is refused before the process is started", async () => {
  process.env.FAKE_MODE = "ok";
  const codex = control();
  const failure = await codex.start({ prompt: promptFromText("one"), effort: "max" }).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(Unsupported);
  expect(String(failure)).toContain("effort \"max\" is not one of low, medium, high, xhigh");
  expect(await requests()).toEqual([]);
});

test.skipIf(process.platform !== "darwin")("a macOS nono launch uses the system CA file and preserves a supplied CA", async () => {
  const values: (string | undefined)[] = [];
  const off = onBoxManifest(({ spec }) => { values.push(spec.env["CODEX_CA_CERTIFICATE"]); });
  try {
    const codex = control();
    for (const env of [{}, { SSL_CERT_FILE: "/chosen/roots.pem" }] as Record<string, string>[]) {
      const box = { sandbox: unconfined("nono"), spec: { cwd: dir, env } };
      await codex.start({ prompt: promptFromText(""), cwd: dir, env: { FAKE_DIR: dir }, box });
    }
    expect(values).toEqual(["/etc/ssl/cert.pem", undefined]);
  } finally {
    off();
  }
});

// -- confinement: Codex inside niwa's box ----------------------------------

const BOXED_POSTURE = (approval: "ask" | "edits-auto" | "never") => ({
  inner: "off" as const,
  approval,
  launch: {},
  enforcedBy: { reach: "box" as const, approval: "harness" as const },
});

const lastOf = async (method: string) => (await requests()).filter((frame) => frame.method === method).at(-1);

describe("a posture that turns the inner sandbox off", () => {
  test("a boxed thread has no sandbox of its own and every turn says the sandbox is external, with the approval the posture resolved", async () => {
    process.env.FAKE_MODE = "ok";
    const codex = control();
    const policies = [
      ["ask", "untrusted"],
      ["edits-auto", "on-request"],
      ["never", "never"],
    ] as const;
    for (const [approval, policy] of policies) {
      const box = { sandbox: unconfined("nono"), spec: { cwd: dir, env: {}, net: ["api.openai.com"] } };
      await codex.start({ prompt: promptFromText("go"), cwd: dir, env: { FAKE_DIR: dir }, box, posture: BOXED_POSTURE(approval) });
      const thread = await lastOf("thread/start");
      expect(thread?.params).toMatchObject({ approvalPolicy: policy, sandbox: "danger-full-access" });
      // No network config of the workspace-write sandbox: there is none.
      expect(thread?.params.config).toEqual({ "features.apps": false, "features.plugins": false });
      expect((await lastOf("turn/start"))?.params.sandboxPolicy).toEqual({ type: "externalSandbox", networkAccess: "enabled" });
    }
    await codex.dispose();
  });

  test("the network of the policy is restricted when the box names no host", async () => {
    process.env.FAKE_MODE = "ok";
    const codex = control();
    const box = { sandbox: unconfined("nono"), spec: { cwd: dir, env: {} } };
    await codex.start({ prompt: promptFromText("go"), cwd: dir, env: { FAKE_DIR: dir }, box, posture: BOXED_POSTURE("ask") });
    expect((await lastOf("turn/start"))?.params.sandboxPolicy).toEqual({ type: "externalSandbox", networkAccess: "restricted" });
    await codex.dispose();
  });

  test("a resumed boxed thread and a later turn keep it, and the mode alone no longer chooses the sandbox", async () => {
    process.env.FAKE_MODE = "ok";
    const codex = control();
    const box = { sandbox: unconfined("nono"), spec: { cwd: dir, env: {}, net: ["api.openai.com"] } };
    const { session: id } = await codex.start({ prompt: promptFromText(""), cwd: dir, env: { FAKE_DIR: dir }, box, posture: BOXED_POSTURE("ask"), mode: "ask" });
    await codex.stop(id);
    await codex.resume(id, { prompt: promptFromText("again"), env: { FAKE_DIR: dir }, box, posture: BOXED_POSTURE("edits-auto"), mode: "auto" });
    expect((await lastOf("thread/resume"))?.params).toMatchObject({ approvalPolicy: "on-request", sandbox: "danger-full-access" });
    expect((await lastOf("thread/resume"))?.params.config).toEqual({ "features.apps": false, "features.plugins": false });
    expect((await lastOf("turn/start"))?.params.sandboxPolicy).toMatchObject({ type: "externalSandbox" });
    await codex.dispose();
  });

  test("an unboxed launch is as it was: the mode's thread, no policy on the turn, whether or not it has a posture", async () => {
    process.env.FAKE_MODE = "ok";
    const codex = control();
    const unboxed = { inner: "on" as const, approval: "ask" as const, launch: {}, enforcedBy: { reach: "harness" as const, approval: "harness" as const } };
    for (const posture of [undefined, unboxed]) {
      await codex.start({ prompt: promptFromText("go"), env: { FAKE_DIR: dir }, mode: "ask", ...(posture === undefined ? {} : { posture }) });
      expect((await lastOf("thread/start"))?.params).toMatchObject({ approvalPolicy: "on-request", sandbox: "read-only" });
      expect((await lastOf("turn/start"))?.params.sandboxPolicy).toBeUndefined();
    }
    // box: "harness" + mode: "full" keeps workspace-write confinement and skips approvals, with network open.
    const harnessFull = { inner: "on" as const, approval: "never" as const, launch: {}, enforcedBy: { reach: "harness" as const, approval: "harness" as const } };
    await codex.start({ prompt: promptFromText("go"), env: { FAKE_DIR: dir }, mode: "full", posture: harnessFull });
    expect((await lastOf("thread/start"))?.params).toMatchObject({
      approvalPolicy: "never",
      sandbox: "workspace-write",
      config: { "sandbox_workspace_write.network_access": true },
    });
    expect((await lastOf("turn/start"))?.params.sandboxPolicy).toBeUndefined();
    // Plain unboxed full (inner: "none") still uses danger-full-access.
    const plainFull = { inner: "none" as const, approval: "never" as const, launch: {}, enforcedBy: { reach: "nobody" as const, approval: "harness" as const } };
    await codex.start({ prompt: promptFromText("go"), env: { FAKE_DIR: dir }, mode: "full", posture: plainFull });
    expect((await lastOf("thread/start"))?.params).toMatchObject({ approvalPolicy: "never", sandbox: "danger-full-access" });
    await codex.dispose();
  });
});

describe("the posture of Codex", () => {
  const confinement = codexKind.confinement!;
  const boxed = { boxed: true, adapter: "nono", mechanism: "seatbelt", nesting: "forbidden", readMode: "allow-list", write: [], net: "hosts", scratch: "/tmp" } as const;

  test("declares an OS sandbox it always runs, which a box turns off and box:'harness' keeps on even in full mode", () => {
    expect(confinement.inner).toBe("os-always");
    expect(confinement.scope).toBe("shell-only");
    for (const [mode, approval] of [["ask", "ask"], ["auto", "edits-auto"], ["full", "never"]] as const) {
      expect(confinement.resolve({ mode, confinement: boxed, home: "/h" })).toMatchObject({ inner: "off", approval, enforcedBy: { reach: "box" } });
      expect(confinement.resolve({ mode, confinement: { boxed: false, inner: "required" }, home: "/h" })).toMatchObject({ inner: "on", approval, enforcedBy: { reach: "harness" } });
    }
    expect(confinement.resolve({ mode: "ask", confinement: { boxed: false }, home: "/h" })).toMatchObject({ inner: "on", approval: "ask", enforcedBy: { reach: "harness" } });
    expect(confinement.resolve({ mode: "full", confinement: { boxed: false }, home: "/h" })).toMatchObject({ inner: "none", approval: "never", enforcedBy: { reach: "nobody" } });
  });

  test("the outer box is nothing without a posture or with its sandbox on", () => {
    expect(outerBoxOf({})).toBeUndefined();
    expect(outerBoxOf({ posture: { ...BOXED_POSTURE("ask"), inner: "on" } })).toBeUndefined();
    expect(outerBoxOf({ posture: BOXED_POSTURE("ask") })).toEqual({
      thread: { approvalPolicy: "untrusted", sandbox: "danger-full-access" },
      turn: { type: "externalSandbox", networkAccess: "restricted" },
    });
  });
});

test("systemAppend is passed as developerInstructions on start and cold resume, refused on live change, and cleared when undefined", async () => {
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_THREAD_STATUS = "idle";
  const codex = control();
  expect(codex.contextChannels).toEqual({
    turnContext: true,
    emptyStart: true,
    systemAppend: { start: true, coldResume: true },
  });

  const { session: id } = await codex.start({
    prompt: promptFromText(""),
    cwd: dir,
    systemAppend: "Trusted host rules",
  });
  expect((await lastOf("thread/start"))?.params.developerInstructions).toBe("Trusted host rules");

  // Same systemAppend on live resume is a no-op; changing or clearing it live is refused.
  await codex.resume(id, { systemAppend: "Trusted host rules" });
  await expect(codex.resume(id, { systemAppend: "Changed live" })).rejects.toBeInstanceOf(Unsupported);
  await expect(codex.resume(id, { systemAppend: undefined })).rejects.toBeInstanceOf(Unsupported);

  // Cold resume with omitted systemAppend keeps the remembered instructions.
  await codex.stop(id);
  await codex.resume(id, {});
  expect((await lastOf("thread/resume"))?.params.developerInstructions).toBe("Trusted host rules");

  // Cold resume with explicit { systemAppend: undefined } clears the remembered instructions.
  await codex.stop(id);
  await codex.resume(id, { systemAppend: undefined });
  expect((await lastOf("thread/resume"))?.params).not.toHaveProperty("developerInstructions");

  // Subsequent cold resume without systemAppend stays cleared, while attachIdle forwards new instructions.
  await codex.stop(id);
  await codex.resume(id, {});
  expect((await lastOf("thread/resume"))?.params).not.toHaveProperty("developerInstructions");
  await codex.stop(id);
  await codex.attachIdle!(id, { systemAppend: "Recovered host rules" });
  expect((await lastOf("thread/resume"))?.params.developerInstructions).toBe("Recovered host rules");
  await codex.dispose();
});

test("cold resume preserves cwd and effort, forwards explicit cwd, and attachIdle recovers after child death", async () => {
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_THREAD_STATUS = "idle";
  const workA = join(dir, "work-a");
  const workB = join(dir, "work-b");
  await mkdir(workA, { recursive: true });
  await mkdir(workB, { recursive: true });
  const realA = await realpath(workA);
  const realB = await realpath(workB);

  const codex = control();
  const { session: id } = await codex.start({
    prompt: promptFromText("one"),
    cwd: workA,
    effort: "high",
  });
  await until(async () => (await codex.state(id)) === "idle", "first turn ends");

  // Cold resume without cwd spawns in the remembered cwd and keeps the started effort.
  await codex.stop(id);
  await codex.resume(id, { prompt: promptFromText("two") });
  expect((await spawns()).at(-1)?.cwd).toBe(realA);
  expect((await lastOf("thread/resume"))?.params).not.toHaveProperty("cwd");
  expect((await lastOf("turn/start"))?.params.effort).toBe("high");

  // Cold resume with explicit cwd spawns in that cwd and forwards it to thread/resume.
  await codex.stop(id);
  await codex.resume(id, { cwd: workB });
  expect((await spawns()).at(-1)?.cwd).toBe(realB);
  expect((await lastOf("thread/resume"))?.params.cwd).toBe(workB);

  // If the running process dies unexpectedly (leaving a dead entry in sessions), attachIdle can still attach cleanly.
  process.env.FAKE_MODE = "die";
  await codex.stop(id);
  await codex.resume(id, { cwd: workB });
  await expect(codex.send(id, "crash")).rejects.toBeInstanceOf(InputPossiblySent);
  await until(async () => (await codex.state(id)) === "unknown", "dead process ends");
  process.env.FAKE_MODE = "ok";
  await codex.attachIdle!(id, { cwd: workB });
  expect(await codex.state(id)).toBe("idle");
  await codex.dispose();
});

test("a failed turn includes trimmed process stderr on turn-ended", async () => {
  process.env.FAKE_MODE = "fail";
  process.env.FAKE_STDERR = "  codex stderr warning\n";
  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("go") });
  let ended: LifeEvent | undefined;
  for await (const event of codex.life(id)) {
    if (event.kind === "turn-ended") {
      ended = event;
      break;
    }
  }
  expect(ended).toMatchObject({
    kind: "turn-ended",
    outcome: "failed",
    diagnostic: "boom",
    stderr: "codex stderr warning",
  });
  await codex.dispose();
});

test("Codex emits TurnUsage on turn-ended, compacted, and subagent life events", async () => {
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_MODEL = "gpt-6.2-sol";
  process.env.FAKE_COMPACT = "1";
  process.env.FAKE_SUBAGENT = "1";
  process.env.FAKE_USAGE = JSON.stringify({
    total: {
      inputTokens: 1200,
      outputTokens: 300,
      cachedInputTokens: 400,
      cacheWriteInputTokens: 50,
      reasoningOutputTokens: 80,
      totalTokens: 1500,
    },
    last: {
      inputTokens: 1200,
      outputTokens: 300,
      cachedInputTokens: 400,
      cacheWriteInputTokens: 50,
      reasoningOutputTokens: 80,
      totalTokens: 1500,
    },
    modelContextWindow: 258_400,
  });

  const codex = control();
  const { session: id } = await codex.start({ prompt: promptFromText("work") });
  const seen: LifeEvent[] = [];
  for await (const event of codex.life(id)) {
    seen.push(event);
    if (event.kind === "turn-ended") break;
  }

  expect(seen.some((e) => e.kind === "compaction")).toBe(true);
  const subagents = seen.filter((e) => e.kind === "subagent");
  expect(subagents.map((e) => ({ phase: e.phase, childId: e.childId, parentCallId: e.parentCallId, role: e.role, status: e.status }))).toEqual([
    { phase: "started", childId: "child-thread-1", parentCallId: "collab-1", role: "spawnAgent", status: "running" },
    { phase: "finished", childId: "child-thread-1", parentCallId: "collab-1", role: "wait", status: "completed" },
  ]);

  const ended = seen.find((e) => e.kind === "turn-ended");
  expect(ended && ended.kind === "turn-ended" ? ended.usage : undefined).toEqual({
    input: 1200,
    output: 300,
    cachedRead: 400,
    cachedWrite: 50,
    thought: 80,
    total: 1500,
    contextWindow: 258_400,
    model: modelName("gpt-6.2-sol"),
    scope: "cumulative",
  });

  const acc = new UsageAccumulator();
  if (ended?.kind === "turn-ended" && ended.usage) acc.add(id.native, ended.usage);
  expect(acc.snapshot()).toMatchObject({ turns: 1, input: 1200, output: 300, cachedRead: 400, cachedWrite: 50, thought: 80 });
  await codex.dispose();
});

test("Codex cold resume honors ResumeOptions.effort, listModels queries model/list, and image attachments map to localImage/image", async () => {
  process.env.FAKE_MODE = "ok";
  const codex = control();

  // Cold listModels probes app-server and skips hidden models.
  const models = await codex.listModels!();
  expect(models).toEqual([
    { id: "gpt-6.2-sol", name: "GPT-6.2-Sol", provider: "openai", reasoning: true, default: true },
    { id: "gpt-5-mini", name: "GPT-5 Mini", provider: "openai", reasoning: false },
  ]);

  // File attachments are refused before spawning.
  await expect(
    codex.start({
      prompt: {
        sections: [{ id: "p", tier: "volatile", text: "hi" }],
        attachments: [{ kind: "file", source: { path: "/tmp/doc.pdf" } }],
      },
    }),
  ).rejects.toBeInstanceOf(Unsupported);

  const { session: id } = await codex.start({
    effort: "low",
    prompt: {
      sections: [{ id: "p", tier: "volatile", text: "inspect" }],
      attachments: [
        { kind: "image", source: { path: "/tmp/shot.png" } },
        { kind: "image", source: { base64: "AAAA", mime: "image/png" } },
      ],
    },
  });
  await until(async () => (await codex.state(id)) === "idle", "first turn ends");
  expect((await lastOf("turn/start"))?.params.input).toEqual([
    { type: "text", text: "inspect" },
    { type: "localImage", path: "/tmp/shot.png" },
    { type: "image", url: "data:image/png;base64,AAAA" },
  ]);

  // send() forwards attachments too.
  await codex.send(id, "again", {
    attachments: [{ kind: "image", source: { path: "/tmp/second.png" } }],
  });
  await until(async () => (await codex.state(id)) === "idle", "second turn ends");
  expect((await lastOf("turn/start"))?.params.input).toEqual([
    { type: "text", text: "again" },
    { type: "localImage", path: "/tmp/second.png" },
  ]);

  // Live listModels reuses the live session without spawning a new process.
  const spawnsBefore = (await spawns()).length;
  expect(await codex.listModels!()).toEqual(models);
  expect((await spawns()).length).toBe(spawnsBefore);

  // Cold resume honors explicit ResumeOptions.effort and refuses unsupported effort.
  await codex.stop(id);
  await expect(codex.resume(id, { effort: "bogus" })).rejects.toBeInstanceOf(Unsupported);
  await codex.resume(id, { effort: "xhigh", prompt: promptFromText("resumed") });
  expect((await lastOf("turn/start"))?.params.effort).toBe("xhigh");
  await codex.dispose();
});
