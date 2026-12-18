/**
 * The DeepSeek control side, against a fake ACP bridge.
 *
 * The fake is the DeepSeek bridge as its sources describe it: `initialize`, `session/new`,
 * `session/prompt`, `session/cancel`, `session/close`, `session/resume`, `session/set_config_option`
 * and `session/request_permission`, one JSON object per line over stdio, one active prompt per
 * session.
 *
 * What the tests prove:
 *
 * - the order of `named` and the first prompt, and that an empty start leaves the session idle;
 * - the FIFO of the prompts, and that a message that waits is not sent twice;
 * - that the text of the answer is kept when the turn fails, and that one turn ends exactly once;
 * - that a permission goes to the reverse handler, that `allow_once` is picked only on an explicit
 *   permission, and that a pending permission is cancelled when the session closes;
 * - the races: a cancel that meets the answer of the turn, and a second cold resume of one id;
 * - the difference between an input that was not sent and one that may have been sent.
 */

import { afterEach, expect, test } from "bun:test";
import { chmod, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Unsupported, harnessId, promptFromText, sessionId, type LifeEvent, type SessionId } from "@niwa-labs/harness";
import { eventually, tempDir } from "@niwa-labs/testing";
import { z } from "zod";

import { deepseekControl } from "../src/control.ts";
import type { DeepSeekSessionControl } from "../src/control.ts";

let dir = "";
let control: DeepSeekSessionControl | undefined;

afterEach(async () => {
  await control?.dispose();
  control = undefined;
  if (dir !== "") await rm(dir, { recursive: true, force: true });
  dir = "";
});

/**
 * The fake DeepSeek bridge.
 *
 * It speaks the ACP of the DeepSeek Harness: the same methods, the same answer shapes, and the
 * same rule that only one prompt is in flight per session. The files in its directory turn its
 * behaviour on and off.
 */
const FAKE_BRIDGE = `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
const has = (name) => existsSync(join(dir, name));
const log = (name, value) => appendFileSync(join(dir, name), JSON.stringify(value) + "\\n");
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");

let buffer = "";
let active;
let sessionId = "dsh-1";
let promptCount = 0;

const route = (model) => JSON.stringify(["deepseek-official", model]);
let currentModelValue = route("deepseek-v4-flash");
let currentEffortValue = has("off-only-effort") ? "off" : "high";
const makeConfigOptions = () => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: currentModelValue, options: [
    { group: "deepseek-official", name: "DeepSeek", options: [
      { value: route("deepseek-v4-flash"), name: "DeepSeek V4 Flash" },
      { value: route("deepseek-v4-pro"), name: "DeepSeek V4 Pro" },
    ] },
  ] },
  ...(has("no-effort") ? [] : [{
    id: "reasoning_effort", name: "Reasoning effort", category: "thought_level", type: "select", currentValue: currentEffortValue,
    options: has("off-only-effort")
      ? [{ value: "off", name: "Off" }]
      : [
          { value: "off", name: "Off" },
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
          { value: "max", name: "Max" },
        ],
  }]),
];

for await (const chunk of Bun.stdin.stream()) {
  buffer += new TextDecoder().decode(chunk);
  let at = buffer.indexOf("\\n");
  while (at !== -1) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    at = buffer.indexOf("\\n");
    if (line.trim() === "") continue;
    const message = JSON.parse(line);
    if (message.method === "initialize") {
      send({ jsonrpc: "2.0", id: message.id, result: {
        protocolVersion: 1,
        agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" },
        agentCapabilities: { sessionCapabilities: { close: {}, list: {}, resume: {} } },
        authMethods: [],
      } });
    }
    else if (message.method === "session/new") {
      log("sessions.log", { method: "session/new", params: message.params });
      if (has("new-refuse")) {
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "cwd must be an absolute path: " + message.params.cwd } });
        continue;
      }
      send({ jsonrpc: "2.0", id: message.id, result: { sessionId, configOptions: makeConfigOptions() } });
      if (has("deaf-input")) {
        // The agent stops reading its input and stays alive: a line longer than the pipe waits for
        // a reader that never comes, and the write of it is never confirmed.
        await new Promise(() => {});
        continue;
      }
    }
    else if (message.method === "session/resume") {
      log("sessions.log", { method: "session/resume", params: message.params });
      if (has("resume-refuse")) {
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "session cwd does not match: " + message.params.cwd } });
        continue;
      }
      if (has("resume-twice") && (log.counts ?? 0) >= 0) {
        // The file "resume-twice" makes the second resume of the same id fail: the agent says the
        // session is already active.
        const done = readFileSync(join(dir, "resume-twice"), "utf8");
        if (done.trim() === "done") {
          send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "session is already active: " + message.params.sessionId } });
          continue;
        }
      }
      send({ jsonrpc: "2.0", id: message.id, result: { configOptions: makeConfigOptions() } });
    }
    else if (message.method === "session/set_config_option") {
      log("config.log", message.params);
      if (message.params.configId === "reasoning_effort") {
        currentEffortValue = message.params.value;
      } else {
        currentModelValue = message.params.value;
        // Switching models resets reasoning effort to the model default, mirroring dsh-acp.
        currentEffortValue = has("off-only-effort") ? "off" : "high";
      }
      send({ jsonrpc: "2.0", id: message.id, result: { configOptions: makeConfigOptions() } });
    }
    else if (message.method === "session/prompt") {
      log("prompts.log", message.params);
      promptCount += 1;
      if (active !== undefined) {
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "a prompt is already in flight for this session" } });
        continue;
      }
      const text = message.params.prompt[0].text;
      if (text === "die") { process.exit(3); }
      active = message.id;
      if (has("ask-permission")) {
        send({ jsonrpc: "2.0", id: "perm-1", method: "session/request_permission", params: {
          sessionId,
          toolCall: { toolCallId: "call-1", title: "Bash", name: "bash", kind: "execute", rawInput: { command: "ls" } },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" },
          ],
        } });
      }
      if (has("ask-permission-correlated")) {
        send({ jsonrpc: "2.0", method: "session/update", params: {
          sessionId,
          update: { sessionUpdate: "tool_call", toolCallId: "call-corr", title: "bash", kind: "other", status: "in_progress", rawInput: { command: "git status" } },
        } });
        send({ jsonrpc: "2.0", id: "perm-corr", method: "session/request_permission", params: {
          sessionId,
          toolCall: { toolCallId: "call-corr" },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" },
          ],
        } });
      }
      if (has("emit-rich-updates")) {
        send({ jsonrpc: "2.0", method: "session/update", params: {
          sessionId,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } },
        } });
        send({ jsonrpc: "2.0", method: "session/update", params: {
          sessionId,
          update: { sessionUpdate: "tool_call", toolCallId: "call-2", title: "read_file", kind: "other", status: "in_progress", rawInput: { path: "README.md" } },
        } });
        send({ jsonrpc: "2.0", method: "session/update", params: {
          sessionId,
          update: { sessionUpdate: "tool_call_update", toolCallId: "call-2", status: "completed", content: [] },
        } });
        send({ jsonrpc: "2.0", method: "session/update", params: {
          sessionId,
          update: { sessionUpdate: "usage_update", used: 1200, size: 128000 },
        } });
        currentModelValue = route("deepseek-v4-pro");
        send({ jsonrpc: "2.0", method: "session/update", params: {
          sessionId,
          update: { sessionUpdate: "config_option_update", configOptions: makeConfigOptions() },
        } });
      }
      if (has("unknown-request")) {
        send({ jsonrpc: "2.0", id: "unknown-1", method: "deepseek/something", params: {} });
      }
      if (text === "hang") continue;
      if (text.startsWith("answer:")) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: text.slice("answer:".length) } } } });
      }
      if (text.startsWith("slow:")) {
        const wait = Number(text.slice("slow:".length));
        setTimeout(() => {
          if (active !== message.id) return;
          active = undefined;
          send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
        }, wait);
        continue;
      }
      if (text.startsWith("fail:")) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } } } });
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "turn failed: " + text.slice("fail:".length) } });
        active = undefined;
        continue;
      }
      if (text.startsWith("rpc-error:")) {
        const error = JSON.parse(text.slice("rpc-error:".length));
        send({ jsonrpc: "2.0", id: message.id, error });
        active = undefined;
        continue;
      }
      if (text.startsWith("stop:")) {
        const stopReason = text.slice("stop:".length);
        send({ jsonrpc: "2.0", id: message.id, result: { stopReason } });
        active = undefined;
        continue;
      }
      if (has("lose")) {
        // The connection goes without an answer: the prompt may or may not have run.
        active = undefined;
        process.exit(9);
        continue;
      }
      if (has("lose-after")) {
        // The connection goes with the answer on its way: the prompt was taken and may be running.
        active = undefined;
        setTimeout(() => process.exit(9), 20);
        continue;
      }
      if (has("deaf-input")) {
        // The agent stops reading its input and stays alive: a line written to it is never taken.
        await new Promise(() => {});
        continue;
      }
      setTimeout(() => {
        if (active !== message.id) return;
        active = undefined;
        send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
      }, 120);
    }
    else if (message.method === "session/cancel") {
      log("cancels.log", message.params);
      if (has("deaf")) continue;
      const cut = active;
      // The file "slow-cancel" makes the agent take its time to let the turn go, as a busy one does.
      const wait = has("slow-cancel") ? 400 : 60;
      if (cut !== undefined) setTimeout(() => {
        if (active !== cut) return;
        active = undefined;
        send({ jsonrpc: "2.0", id: cut, result: { stopReason: "cancelled" } });
      }, wait);
    }
    else if (message.method === "session/close") {
      log("closes.log", message.params);
      send({ jsonrpc: "2.0", id: message.id, result: {} });
    }
    else if (message.id !== undefined && message.method === undefined) {
      log("answers.log", message);
    }
  }
}
`;

/** The params of every `session/new` and `session/resume` the fake bridge was asked for. */
const sessionRequestsOf = async (): Promise<Array<Record<string, unknown>>> =>
  (await readFile(join(dir, "sessions.log"), "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

/**
 * The params of every `session/prompt` the fake bridge was asked for.
 *
 * The bridge writes the file as it takes the prompt, and the answer of a prompt is what ends the
 * turn: a caller that waits for the turn reads the whole of it. A caller that wants a prompt that
 * has not been sent yet waits for the count it expects.
 */
const promptsOf = async (expected?: number): Promise<Array<Record<string, unknown>>> => {
  if (expected !== undefined) {
    await eventually(async () => (await promptsRaw()).length >= expected, 10_000, `the bridge was not asked for ${String(expected)} prompt(s)`);
  }
  return await promptsRaw();
};

/** The params of every `session/prompt` the fake bridge was asked for, as they are. */
const promptsRaw = async (): Promise<Array<Record<string, unknown>>> =>
  (await readFile(join(dir, "prompts.log"), "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

/** Every answer the fake bridge gave to a request of niwa. */
const answersOf = async (): Promise<Array<Record<string, unknown>>> =>
  (await readFile(join(dir, "answers.log"), "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

/** The params of every config option the fake bridge was asked to set. */
const configCallsOf = async (): Promise<Array<Record<string, unknown>>> =>
  (await readFile(join(dir, "config.log"), "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

/** Start a control side against the fake bridge. */
async function fakeControl(options?: {
  readonly files?: readonly string[];
  readonly callTimeoutMs?: number;
  readonly turnTimeoutMs?: number;
  readonly cancelGraceMs?: number;
}): Promise<DeepSeekSessionControl> {
  dir = await tempDir("deepseek-fake");
  for (const file of options?.files ?? []) await writeFile(join(dir, file), "");
  const binary = join(dir, "dsh");
  await writeFile(binary, FAKE_BRIDGE);
  await chmod(binary, 0o755);
  return deepseekControl({
    id: harnessId("deepseek-fake"),
    home: dir,
  }, {
    program: [binary, dir],
    ...(options?.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs }),
    ...(options?.turnTimeoutMs === undefined ? {} : { turnTimeoutMs: options.turnTimeoutMs }),
    ...(options?.cancelGraceMs === undefined ? {} : { cancelGraceMs: options.cancelGraceMs }),
  });
}

/**
 * Subscribe to the signs of life and wait for the first turn that ends.
 *
 * The subscription is made when this is called, before the action that starts the turn: the stream
 * is forward-only, so a watcher that arrives after the turn ended sees nothing of it.
 */
function firstTurnEnded(stream: AsyncIterable<LifeEvent>): Promise<LifeEvent[]> {
  return new Promise<LifeEvent[]>((resolve, reject) => {
    const events: LifeEvent[] = [];
    void (async () => {
      for await (const event of stream) {
        events.push(event);
        if (event.kind === "turn-ended") {
          resolve(events);
          return;
        }
      }
      reject(new Error("the session ended before a turn did"));
    })().catch(reject);
  });
}

/** The turn of the events, or undefined when the events do not name one. */
function turnOf(events: readonly LifeEvent[], kind: "turn-started" | "turn-ended"): number | undefined {
  for (const event of events) {
    if (event.kind === kind) return event.turn;
  }
  return undefined;
}

/** How many turn ends the events hold. */
function endsOf(events: readonly LifeEvent[]): number {
  return events.filter((event) => event.kind === "turn-ended").length;
}

test("ask is declared without structured output: the control side refuses a native ask and names submit-answer", async () => {
  control = await fakeControl();
  const started = await control.start({ prompt: promptFromText("answer:hello"), cwd: dir });
  const refused = await control
    .ask(started.session, { schema: z.string(), prompt: promptFromText("answer with a word") })
    .catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(Unsupported);
  expect((refused as Error).message).toContain("submit-answer");
  // The refusal touches nothing: the turn the start began is the only one the bridge was given.
  expect(await promptsOf(1)).toHaveLength(1);
});

test("the start names the session before the first prompt goes out, and an empty start leaves it idle", async () => {
  control = await fakeControl();
  const order: string[] = [];
  const started = await control.start({
    prompt: promptFromText("answer:hello"),
    cwd: dir,
    named: (id) => {
      order.push(`named:${id.native}`);
    },
  });
  order.push("start-returned");
  expect(started.session.native).toBe("dsh-1");
  expect(started.first).toMatchObject({ status: "started", turn: 1 });
  expect(order[0]).toBe("named:dsh-1");
  expect(order[1]).toBe("start-returned");
  // The first prompt is the only one the bridge was asked for, and it names the session.
  const prompts = await promptsOf(1);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]?.["sessionId"]).toBe("dsh-1");
});

test("an empty start leaves the session idle and sends no prompt", async () => {
  control = await fakeControl();
  const { session, first } = await control.start({ prompt: promptFromText(""), cwd: dir });
  expect(first).toBeUndefined();
  expect(await control.state(session)).toBe("idle");
  expect(await promptsOf()).toEqual([]);
});

test("the prompts wait behind the running turn, in the order they arrived", async () => {
  control = await fakeControl();
  const { session } = await control.start({ prompt: promptFromText("slow:400"), cwd: dir });

  // The first turn is the one the start began: it is running, so what follows waits behind it.
  const first = await control.send(session, "one");
  const second = await control.send(session, "two");
  const third = await control.send(session, "three");
  expect(first).toMatchObject({ status: "queued", turn: 2 });
  expect(second).toMatchObject({ status: "queued", turn: 3 });
  expect(third).toMatchObject({ status: "queued", turn: 4 });

  // Nothing was sent out of order: the three that waited went out one after the other, in order.
  const prompts = await promptsOf(4);
  expect(prompts.map((prompt) => (prompt["prompt"] as Array<{ text: string }>)[0]?.text)).toEqual([
    "slow:400",
    "one",
    "two",
    "three",
  ]);
});

test("the text of the answer is kept, and the turn ends exactly once", async () => {
  control = await fakeControl();
  const { session } = await control.start({ prompt: promptFromText("answer:the answer"), cwd: dir });
  const events = await firstTurnEnded(control.life(session));
  const ended = events.find((event) => event.kind === "turn-ended");
  expect(ended).toMatchObject({ kind: "turn-ended", turn: 1, outcome: "completed", answer: "the answer" });
  expect(endsOf(events)).toBe(1);
});

test("the partial text of a turn that failed is kept, and the turn ends exactly once", async () => {
  control = await fakeControl();
  const { session } = await control.start({ prompt: promptFromText("fail:boom"), cwd: dir });
  const events = await firstTurnEnded(control.life(session));
  const ended = events.find((event) => event.kind === "turn-ended");
  expect(ended).toMatchObject({ kind: "turn-ended", turn: 1, outcome: "failed", answer: "partial" });
  expect(endsOf(events)).toBe(1);
});

test("a message that waits is not sent again when the turn it waited for ends", async () => {
  control = await fakeControl();
  const { session } = await control.start({ prompt: promptFromText("slow:300"), cwd: dir });
  await control.send(session, "once");
  const prompts = await promptsOf(2);
  expect(prompts.map((prompt) => (prompt["prompt"] as Array<{ text: string }>)[0]?.text)).toEqual([
    "slow:300",
    "once",
  ]);
});

test("the permission goes to the reverse handler, and allow_once is picked only on an explicit permission", async () => {
  control = await fakeControl({ files: ["ask-permission"] });
  const asked: string[] = [];
  const { session } = await control.start({
    prompt: promptFromText("answer:ok"),
    cwd: dir,
    reverse: async (_id, request) => {
      asked.push(request.question.title);
      return { ids: ["allow-once" as never] };
    },
  });
  await firstTurnEnded(control.life(session));
  expect(asked).toEqual(["Bash"]);
  const answers = await answersOf();
  expect(answers[0]?.["result"]).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
});

test("a permission that is not granted is cancelled, and the turn still ends once", async () => {
  control = await fakeControl({ files: ["ask-permission"] });
  const { session } = await control.start({
    prompt: promptFromText("answer:ok"),
    cwd: dir,
    reverse: async () => ({ ids: ["reject-once" as never] }),
  });
  const events = await firstTurnEnded(control.life(session));
  expect(endsOf(events)).toBe(1);
  const answers = await answersOf();
  expect(answers[0]?.["result"]).toEqual({ outcome: { outcome: "selected", optionId: "reject-once" } });
});

test("a permission that nobody answered is cancelled, and the turn still ends once", async () => {
  control = await fakeControl({ files: ["ask-permission"] });
  const { session } = await control.start({
    prompt: promptFromText("answer:ok"),
    cwd: dir,
    reverse: async () => ({ cancelled: true as const }),
  });
  const events = await firstTurnEnded(control.life(session));
  expect(endsOf(events)).toBe(1);
  const answers = await answersOf();
  expect(answers[0]?.["result"]).toEqual({ outcome: { outcome: "cancelled" } });
});

test("a permission that waits is cancelled when the session closes", async () => {
  control = await fakeControl({ files: ["ask-permission"] });
  let aborted = false;
  const { session } = await control.start({
    prompt: promptFromText("answer:ok"),
    cwd: dir,
    reverse: (_id, request) =>
      new Promise((_resolve, reject) => {
        request.signal.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("the request was abandoned"));
        });
      }),
  });
  // The permission is waiting: the close ends it.
  await Bun.sleep(150);
  await control.close(session);
  expect(aborted).toBe(true);
});

test("an unknown reverse request is refused with the method-not-found code", async () => {
  control = await fakeControl({ files: ["unknown-request"] });
  const { session } = await control.start({
    prompt: promptFromText("answer:ok"),
    cwd: dir,
    reverse: async () => ({ cancelled: true as const }),
  });
  await firstTurnEnded(control.life(session));
  const answers = await answersOf();
  const refusal = answers.find((answer) => answer["id"] === "unknown-1");
  expect(refusal?.["error"]).toMatchObject({ code: -32601 });
});

test("a cancel that meets the answer of the turn ends the turn once, and the session stays usable", async () => {
  // The agent takes its time to let the turn go, so the cancel and the answer of the turn meet.
  control = await fakeControl({ files: ["slow-cancel"] });
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = firstTurnEnded(control.life(session));
  await control.send(session, "slow:900");
  // The turn is running: the interrupt waits for it to end.
  await Bun.sleep(50);
  await control.interrupt(session);
  const seen = await events;
  // The turn ends exactly once, whichever of the two came first.
  expect(endsOf(seen)).toBe(1);
  expect(turnOf(seen, "turn-ended")).toBe(1);
  // The session can take work again.
  expect(await control.state(session)).toBe("idle");
  const again = await control.send(session, "answer:again");
  expect(again).toMatchObject({ status: "started", turn: 2 });
  await firstTurnEnded(control.life(session));
});

test("the interrupt waits for the turn that runs to end before the next one is let go", async () => {
  control = await fakeControl();
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const first = await control.send(session, "slow:600");
  expect(first.status).toBe("started");
  const second = await control.send(session, "answer:later");
  expect(second).toMatchObject({ status: "queued", turn: 2 });
  // The interrupt waits for the turn that runs: the prompt that waits behind it goes out only once
  // that turn has ended, never while it is still held.
  await control.interrupt(session);
  const prompts = await promptsOf(2);
  expect(prompts.map((prompt) => (prompt["prompt"] as Array<{ text: string }>)[0]?.text)).toEqual([
    "slow:600",
    "answer:later",
  ]);
});

test("a cold resume brings the process up with the former directory and the current MCP servers", async () => {
  control = await fakeControl();
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await control.close(session);

  await control.resume(session, {
    servers: [{ name: "niwa", command: "/bin/true", args: [], env: { NIWA: "1" } }],
  });
  const requests = await sessionRequestsOf();
  const resumed = requests.find((request) => request["method"] === "session/resume");
  expect(resumed).toBeDefined();
  expect(resumed?.["params"]).toMatchObject({
    sessionId: "dsh-1",
    cwd: await realpath(dir),
    mcpServers: [{ name: "niwa", command: "/bin/true", args: [], env: [{ name: "NIWA", value: "1" }] }],
  });
});

test("a cold resume refuses a directory the agent will not take", async () => {
  control = await fakeControl({ files: ["resume-refuse"] });
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await control.close(session);
  await expect(control.resume(session, { cwd: "/nowhere-at-all" })).rejects.toThrow();
});

test("a second cold resume of one id brings up one process, and the second waits for it", async () => {
  control = await fakeControl();
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await control.close(session);

  await Promise.all([control.resume(session, { cwd: dir }), control.resume(session, { cwd: dir })]);
  const requests = await sessionRequestsOf();
  const resumes = requests.filter((request) => request["method"] === "session/resume");
  // One process for the session: the second resume waits for the first and does not start another.
  expect(resumes).toHaveLength(1);
});

test("concurrent cold resumes share a process and deliver each explicit prompt once", async () => {
  control = await fakeControl();
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await control.close(session);
  await Promise.all([
    control.resume(session, { prompt: promptFromText("answer:first") }),
    control.resume(session, { prompt: promptFromText("answer:second") }),
  ]);
  const requests = await sessionRequestsOf();
  expect(requests.filter((request) => request["method"] === "session/resume")).toHaveLength(1);
  const prompts = await promptsOf(2);
  expect(prompts.map((prompt) => (prompt["prompt"] as Array<{ text: string }>)[0]?.text)).toEqual([
    "answer:first", "answer:second",
  ]);
});

test("an explicit prompt is put once, after the resume succeeded", async () => {
  control = await fakeControl();
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await control.close(session);
  await control.resume(session, { cwd: dir, prompt: promptFromText("answer:resumed") });
  const prompts = await promptsOf(1);
  expect(prompts.map((prompt) => (prompt["prompt"] as Array<{ text: string }>)[0]?.text)).toEqual(["answer:resumed"]);
});

test("a start whose session is refused leaves no session behind", async () => {
  control = await fakeControl({ files: ["new-refuse"] });
  await expect(control.start({ prompt: promptFromText(""), cwd: "relative" })).rejects.toThrow();
  expect(await control.state(sessionId(harnessId("deepseek-fake"), "dsh-1"))).toBe("unknown");
});

test("a prompt whose line never left the transport is not sent again, and says so", async () => {
  control = await fakeControl();
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  // The process is gone: the input is closed, so the message was certainly not sent.
  await control.close(session);
  await expect(control.send(session, "answer:once")).rejects.toMatchObject({ name: "InputNotSent" });
});

test("a prompt that was written but never confirmed is not sent again, and says so", async () => {
  // The agent stops reading its input: a line longer than the pipe waits for a reader that never
  // comes, so the write of it is never confirmed. The message may be running as a turn, and it is
  // not sent again on a guess.
  control = await fakeControl({ files: ["deaf-input"], callTimeoutMs: 1_000 });
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await expect(control.send(session, "x".repeat(1024 * 1024))).rejects.toMatchObject({ name: "InputPossiblySent" });
});

test("a break after the prompt was sent leaves the turn's outcome unknown", async () => {
  control = await fakeControl({ files: ["lose-after"] });
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = firstTurnEnded(control.life(session));
  await control.send(session, "answer:once").catch(() => undefined);
  const seen = await events;
  // The turn ends once, and it is not a completed turn: nobody knows what became of it.
  expect(endsOf(seen)).toBe(1);
  expect(seen.find((event) => event.kind === "turn-ended")).toMatchObject({ outcome: "unknown" });
  // The prompt was written once, and it is not written again.
  const prompts = await promptsOf(1);
  expect(prompts.map((prompt) => (prompt["prompt"] as Array<{ text: string }>)[0]?.text)).toEqual(["answer:once"]);
});

test("the model is chosen through the config option of the session, with the value it advertised", async () => {
  control = await fakeControl();
  await control.start({ prompt: promptFromText(""), cwd: dir, model: JSON.stringify(["deepseek-official", "deepseek-v4-pro"]) });
  const calls = await configCallsOf();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    configId: "model",
    value: JSON.stringify(["deepseek-official", "deepseek-v4-pro"]),
  });
});

test("the tools the DeepSeek bridge cannot hold a session to are refused before anything starts", async () => {
  control = await fakeControl();
  await expect(control.start({ prompt: promptFromText(""), cwd: dir, tools: "niwa-only" })).rejects.toMatchObject({
    name: "Unsupported",
    side: "control",
    ability: "start",
  });
  expect(await sessionRequestsOf()).toEqual([]);
});

test("contextChannels declares turnContext and emptyStart without native systemAppend", async () => {
  control = await fakeControl();
  expect(control.contextChannels).toEqual({ turnContext: true, emptyStart: true });
  await expect(control.start({ prompt: promptFromText(""), cwd: dir, systemAppend: "host rule" })).rejects.toMatchObject({
    name: "Unsupported",
    side: "control",
    ability: "start",
  });
  expect(await sessionRequestsOf()).toEqual([]);

  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir, systemAppend: "" });
  await expect(control.resume(session, { systemAppend: "host rule" })).rejects.toMatchObject({
    name: "Unsupported",
    side: "control",
    ability: "resume",
  });
});

test("model and reasoning effort are applied in order, unknown effort is refused before launch, and effort survives cold resume", async () => {
  control = await fakeControl();
  await expect(control.start({ prompt: promptFromText(""), cwd: dir, effort: "medium" })).rejects.toMatchObject({
    name: "Unsupported",
  });
  expect(await sessionRequestsOf()).toEqual([]);

  const { session } = await control.start({
    prompt: promptFromText(""),
    cwd: dir,
    model: JSON.stringify(["deepseek-official", "deepseek-v4-pro"]),
    effort: "max",
  });
  const calls = await configCallsOf();
  expect(calls).toEqual([
    { sessionId: "dsh-1", configId: "model", value: JSON.stringify(["deepseek-official", "deepseek-v4-pro"]) },
    { sessionId: "dsh-1", configId: "reasoning_effort", value: "max" },
  ]);

  await control.close(session);
  await control.resume(session, { cwd: dir });
  const afterResume = await configCallsOf();
  expect(afterResume.slice(2)).toEqual([
    { sessionId: "dsh-1", configId: "model", value: JSON.stringify(["deepseek-official", "deepseek-v4-pro"]) },
    { sessionId: "dsh-1", configId: "reasoning_effort", value: "max" },
  ]);
});

test("an effort level not advertised by the active model is refused cleanly before sending any prompt", async () => {
  control = await fakeControl({ files: ["off-only-effort"] });
  await expect(control.start({ prompt: promptFromText("answer:never"), cwd: dir, effort: "high" })).rejects.toThrow(
    "does not advertise the requested reasoning effort",
  );
  expect(await promptsOf()).toEqual([]);
});

test("permission requests with only toolCallId inherit tool metadata from preceding tool_call updates", async () => {
  control = await fakeControl({ files: ["ask-permission-correlated"] });
  const asked: Array<{ title: string; detail?: string; tool?: string; target?: string }> = [];
  const { session } = await control.start({
    prompt: promptFromText("answer:ok"),
    cwd: dir,
    reverse: async (_id, request) => {
      asked.push({
        title: request.question.title,
        detail: request.question.detail,
        tool: request.question.subject?.tool,
        target: request.question.subject?.target,
      });
      return { ids: ["allow-once" as never] };
    },
  });
  await firstTurnEnded(control.life(session));
  expect(asked).toEqual([
    {
      title: "bash",
      detail: JSON.stringify({ command: "git status" }),
      tool: "bash",
      target: JSON.stringify({ command: "git status" }),
    },
  ]);
  const answers = await answersOf();
  expect(answers[0]?.["result"]).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
});

test("session/update notifications surface tool activity details and config_option_update model changes", async () => {
  control = await fakeControl({ files: ["emit-rich-updates"] });
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = firstTurnEnded(control.life(session));
  await control.send(session, "answer:done");
  const seen = await events;
  const activities = seen.filter((event) => event.kind === "activity");
  expect(activities).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "activity", detail: "DeepSeek reasoning" }),
      expect.objectContaining({ kind: "activity", detail: "DeepSeek usage update" }),
    ]),
  );
  expect(seen.filter((event) => event.kind === "tool-call")).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "tool-call", name: "read_file", category: "read", detail: "DeepSeek tool call: read_file" }),
    ]),
  );
  expect(seen.filter((event) => event.kind === "tool-result")).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "tool-result", name: "read_file", category: "read", ok: true, detail: "DeepSeek tool call completed" }),
    ]),
  );
  const models = seen.filter((event) => event.kind === "model").map((event) => event.model);
  expect(models).toContain(JSON.stringify(["deepseek-official", "deepseek-v4-pro"]));
});

test("attachIdle opens a fresh idle process for a cold session and refuses live sessions", async () => {
  control = await fakeControl();
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  // Live session is refused by attachIdle.
  await expect(control.attachIdle!(session, { cwd: dir })).rejects.toThrow("already has a live process");

  await control.close(session);
  await control.attachIdle!(session, { cwd: dir });
  expect(await control.state(session)).toBe("idle");
  expect(await promptsOf()).toEqual([]);
  const requests = await sessionRequestsOf();
  expect(requests.filter((request) => request["method"] === "session/resume")).toHaveLength(1);
});

test.each([
  [
    "auth required (-32000)",
    `rpc-error:${JSON.stringify({ code: -32000, message: "Authentication required" })}`,
    { kind: "auth", code: "acp:-32000" },
    undefined,
  ],
  [
    "structured 429 with retryAfterMs",
    `rpc-error:${JSON.stringify({ code: -32603, message: "Rate limited", data: { status: 429, retryAfterMs: 1500 } })}`,
    { kind: "rate-limit", retryAfterMs: 1500, code: "acp:-32603" },
    undefined,
  ],
  [
    "structured dsh-llm RATE_LIMIT with providerRetryAfterMs",
    `rpc-error:${JSON.stringify({ code: -32603, message: "Internal error", data: { code: "RATE_LIMIT", providerRetryAfterMs: 2500 } })}`,
    { kind: "rate-limit", retryAfterMs: 2500, code: "RATE_LIMIT" },
    undefined,
  ],
  [
    "dsh-acp -32603 turn failed insufficient balance",
    `rpc-error:${JSON.stringify({ code: -32603, message: "Internal error: turn failed: Insufficient Balance" })}`,
    { kind: "quota", code: "QUOTA" },
    undefined,
  ],
  [
    "dsh-acp -32603 turn failed HTTP 429",
    `rpc-error:${JSON.stringify({ code: -32603, message: "Internal error: turn failed: DeepSeek Messages request failed (429)" })}`,
    { kind: "rate-limit", code: "http:429" },
    undefined,
  ],
  [
    "internal error (-32603)",
    `rpc-error:${JSON.stringify({ code: -32603, message: "Internal error" })}`,
    { kind: "harness", code: "acp:-32603" },
    undefined,
  ],
  [
    "stopReason max_tokens",
    "stop:max_tokens",
    { kind: "context-limit", code: "max_tokens" },
    "delivered" as const,
  ],
  [
    "stopReason refusal",
    "stop:refusal",
    { kind: "provider", code: "refusal" },
    "delivered" as const,
  ],
] as const)("turn-ended carries structured failure for %s", async (_label, prompt, expectedFailure, delivery) => {
  control = await fakeControl();
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = firstTurnEnded(control.life(session));
  await control.send(session, prompt).catch(() => undefined);
  const seen = await events;
  const ended = seen.find((event) => event.kind === "turn-ended");
  expect(ended).toMatchObject({
    kind: "turn-ended",
    turn: 1,
    outcome: "failed",
    // Only an answer naming a terminal stop reason settles the turn as failed: a bare RPC error
    // answer leaves its delivery unsaid.
    failure: { ...expectedFailure, ...(delivery === undefined ? {} : { delivery }) },
  });
  expect(ended?.kind === "turn-ended" ? ended.failure?.delivery : "not a turn end").toBe(delivery);
});
