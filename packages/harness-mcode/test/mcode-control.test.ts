/**
 * The upstream MiniMax Code control side (`@niwa-labs/harness-mcode`).
 */

import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { z } from "zod";

import {
  HarnessInstanceRegistry,
  HarnessKindRegistry,
  Unsupported,
  harnessId,
  modelName,
  promptFromText,
  sessionId,
  type LifeEvent,
  type ModelName,
  type SessionId,
} from "@niwa-labs/harness";
import {
  mcodeControl,
  mcodeModelOptionValue,
  servesSteer,
  type McodeSessionControl,
} from "../src/mcode/control.ts";
import { mcode, mcodeKind } from "../src/mcode/index.ts";
import { eventually, live, tempDir } from "@niwa-labs/testing";
import { resolveProfile } from "@niwa-labs/sandbox";

let dir = "";
let control: McodeSessionControl | undefined;

afterEach(async () => {
  await control?.dispose();
  control = undefined;
  if (dir !== "") await rm(dir, { recursive: true, force: true });
  dir = "";
});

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

function turnOf(events: readonly LifeEvent[], kind: "turn-started" | "turn-ended"): number | undefined {
  for (const event of events) {
    if (event.kind === kind) return event.turn;
  }
  return undefined;
}

function directChildren(): Array<{ pid: number; pgid: number; command: string }> {
  const listed = Bun.spawnSync(["ps", "-e", "-o", "pid=,ppid=,pgid=,command="]).stdout.toString();
  const found: Array<{ pid: number; pgid: number; command: string }> = [];
  for (const line of listed.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    const command = match[4] ?? "";
    if (command.startsWith("ps ")) continue;
    if (Number(match[2]) !== process.pid) continue;
    found.push({ pid: Number(match[1]), pgid: Number(match[3]), command });
  }
  return found;
}

function groupMembers(pgid: number): number[] {
  const listed = Bun.spawnSync(["ps", "-e", "-o", "pid=,pgid="]).stdout.toString();
  const found: number[] = [];
  for (const line of listed.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (match === null) continue;
    if (Number(match[2]) === pgid) found.push(Number(match[1]));
  }
  return found;
}

test.skipIf(!(live && Bun.which("mcode")))(
  "the real mcode starts, names the session, ends a turn, sends, resumes, answers by schema and leaves no process",
  async () => {
    dir = await tempDir("mcode-control");
    const before = directChildren();
    control = mcodeControl({
      mode: "full",
      harness: harnessId("mcode-proof"),
      model: "minimax/MiniMax-M3.1-Flash",
      turnTimeoutMs: 120_000,
    });

    const { session: id, first } = await control.start({
      prompt: promptFromText("reply with ok"),
      cwd: dir,
    });
    expect(id.native.length).toBeGreaterThan(0);
    expect(id.harness).toBe(harnessId("mcode-proof"));
    expect(first).toMatchObject({ status: "started", turn: 1 });
    expect(turnOf(await firstTurnEnded(control.life(id)), "turn-ended")).toBe(1);
    expect(await control.state(id)).toBe("idle");

    const agent = directChildren().find((child) => !before.some((old) => old.pid === child.pid));
    expect(agent).toBeDefined();
    const pgid = agent?.pgid ?? 0;

    const sent = firstTurnEnded(control.life(id));
    const receipt = await control.send(id, "reply with ok again");
    expect(receipt.status).toBe("started");
    const sentEvents = await sent;
    expect(turnOf(sentEvents, "turn-ended")).toBe(receipt.turn);
    expect(turnOf(sentEvents, "turn-started")).toBe(receipt.turn);
    expect(await control.state(id)).toBe("idle");

    const resumed = firstTurnEnded(control.life(id));
    await control.resume(id, { prompt: promptFromText("reply with ok once more") });
    const resumedEvents = await resumed;
    expect(turnOf(resumedEvents, "turn-ended")).toBe(turnOf(resumedEvents, "turn-started"));
    expect(await control.state(id)).toBe("idle");

    const asked = firstTurnEnded(control.life(id));
    const answer = await control.ask(id, {
      schema: z.object({ word: z.string() }),
      prompt: promptFromText("Give the word ok."),
    });
    expect(turnOf(await asked, "turn-ended")).toBeDefined();
    expect(answer.session).toEqual(id);
    expect(answer.value.word.toLowerCase()).toContain("ok");

    const cut = firstTurnEnded(control.life(id));
    const long = await control.send(id, "count from 1 to 500, one number per line");
    expect(long.status).toBe("started");
    await control.interrupt(id);
    expect(turnOf(await cut, "turn-ended")).toBe(long.turn);
    expect(await control.state(id)).toBe("idle");

    await control.dispose();
    control = undefined;
    const deadline = Date.now() + 10_000;
    while (groupMembers(pgid).length > 0 && Date.now() < deadline) {
      await Bun.sleep(100);
    }
    expect(groupMembers(pgid)).toEqual([]);
    expect(directChildren().some((child) => !before.some((old) => old.pid === child.pid))).toBe(false);
  },
  300_000,
);

test("the control side refuses a session it does not have", async () => {
  dir = await tempDir("mcode-control");
  control = mcodeControl({ mode: "full", harness: harnessId("mcode-proof") });
  let refused: unknown;
  try {
    await control.send(sessionId(harnessId("mcode-proof"), "no-such-session"), "hello");
  } catch (error) {
    refused = error;
  }
  expect(refused).toBeInstanceOf(Error);
  expect((refused as Error).message).toContain("no-such-session");
});

test("the model option resolves canonical 0.4.2/0.8.3 IDs and stays compatible with legacy m: values", () => {
  const canonicalAdvertised = [
    { value: "minimax/MiniMax-M3.1-Flash#none-thinking", name: "M3.1-Flash" },
    { value: "minimax/MiniMax-M3.1-Flash#thinking", name: "M3.1-Flash · thinking" },
  ];
  // Bare IDs against a canonical multi-variant catalog stay bare so the server picks its default variant
  expect(mcodeModelOptionValue("minimax/MiniMax-M3.1-Flash", canonicalAdvertised)).toBe(
    "minimax/MiniMax-M3.1-Flash",
  );
  expect(mcodeModelOptionValue("minimax/MiniMax-M3.1-Flash#thinking", canonicalAdvertised)).toBe(
    "minimax/MiniMax-M3.1-Flash#thinking",
  );
  expect(mcodeModelOptionValue("minimax/MiniMax-M3.1-Flash#none-thinking", canonicalAdvertised)).toBe(
    "minimax/MiniMax-M3.1-Flash#none-thinking",
  );
  expect(mcodeModelOptionValue("MiniMax-M3.1-Flash", canonicalAdvertised)).toBe(
    "MiniMax-M3.1-Flash",
  );
  expect(mcodeModelOptionValue("minimax/MiniMax-M3.1-Flash")).toBe(
    "minimax/MiniMax-M3.1-Flash",
  );
  // Legacy m:... inputs normalize to canonical IDs when unadvertised or match canonical catalogs
  expect(mcodeModelOptionValue("m:minimax:MiniMax-M3.1-Flash:v:", canonicalAdvertised)).toBe(
    "minimax/MiniMax-M3.1-Flash#none-thinking",
  );
  expect(mcodeModelOptionValue("m:minimax:MiniMax-M3.1-Flash:v:thinking", canonicalAdvertised)).toBe(
    "minimax/MiniMax-M3.1-Flash#thinking",
  );
  expect(mcodeModelOptionValue("m:minimax:MiniMax-M3.1-Flash:v:thinking")).toBe(
    "minimax/MiniMax-M3.1-Flash#thinking",
  );
  expect(mcodeModelOptionValue("m:minimax:MiniMax-M3.1-Flash:u")).toBe(
    "minimax/MiniMax-M3.1-Flash",
  );
  // Older pre-0.8.3 servers advertising m:... still match cleanly
  const legacyAdvertised = [
    { value: "m:minimax:MiniMax-M3.1-Flash:v:", name: "M3.1-Flash" },
    { value: "m:minimax:MiniMax-M3.1-Flash:v:thinking", name: "M3.1-Flash · thinking" },
  ];
  expect(mcodeModelOptionValue("minimax/MiniMax-M3.1-Flash", legacyAdvertised)).toBe(
    "m:minimax:MiniMax-M3.1-Flash:v:thinking",
  );
  expect(mcodeModelOptionValue("m:minimax:MiniMax-M3.1-Flash:v:", legacyAdvertised)).toBe(
    "m:minimax:MiniMax-M3.1-Flash:v:",
  );
});

const FAKE_AGENT = `#!/usr/bin/env bun
const decoder = new TextDecoder();
const { appendFileSync, existsSync, readFileSync } = await import("node:fs");
let buffer = "";
let active;
let model;
const structuredScenario = new URL("structured-scenario", import.meta.url);
appendFileSync(${JSON.stringify(join(dir, "argv.log"))}, JSON.stringify(process.argv.slice(2)) + "\\n");
appendFileSync(${JSON.stringify(join(dir, "env.log"))}, JSON.stringify({ mode: process.env.MCODE_SERVER_MODE, id: process.env.NIWA_ID }) + "\\n");
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk);
  let at = buffer.indexOf("\\n");
  while (at !== -1) {
    const message = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    at = buffer.indexOf("\\n");
    if (message.method === "initialize") {
      const forked = existsSync(${JSON.stringify(join(dir, "fork"))});
      const methods = [
        ...(existsSync(${JSON.stringify(join(dir, "steer"))}) ? ["mcode/session/steer"] : []),
        ...(existsSync(${JSON.stringify(join(dir, "delegation"))}) ? [
          "mcode/session/delegation/get",
          "mcode/session/delegation/stop",
          "mcode/session/delegation/message",
          "mcode/session/delegation/transcript",
        ] : []),
        ...(forked ? ["mcode/session/turn_status", "session/history"] : []),
      ];
      const meta = methods.length > 0 ? { "minimax-code/extensions": { version: 1, methods, notifications: [] } } : undefined;
      send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, _meta: meta } });
    }
    else if (message.method === "mcode/session/steer") {
      if (existsSync("steer-refuse")) { send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "Steering was not delivered to the active ACP prompt Turn" } }); continue; }
      appendFileSync(${JSON.stringify(join(dir, "steers.log"))}, JSON.stringify(message.params) + "\\n");
      if (existsSync("steer-fail")) { send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "Internal error", data: "the receipt was not written" } }); continue; }
      if (existsSync("steer-hang")) continue;
      send({ jsonrpc: "2.0", id: message.id, result: { turnId: "t1", mode: "steered" } });
    }
    else if (message.method === "mcode/session/delegation/get") {
      send({ jsonrpc: "2.0", id: message.id, result: { snapshot: { schemaVersion: 1, rootSessionId: message.params.sessionId, members: [] } } });
    }
    else if (message.method === "mcode/session/delegation/stop") {
      send({ jsonrpc: "2.0", id: message.id, result: { receipt: { schemaVersion: 1, rootSessionId: message.params.sessionId, stoppedSessionIds: [], failedSessionIds: [] } } });
    }
    else if (message.method === "mcode/session/delegation/message") {
      send({ jsonrpc: "2.0", id: message.id, result: { targetSessionId: message.params.targetSessionId, turnId: "dt-1", mode: "steered" } });
    }
    else if (message.method === "mcode/session/delegation/transcript") {
      send({ jsonrpc: "2.0", id: message.id, result: { targetSessionId: message.params.targetSessionId, updates: [], hasMore: false } });
    }
    else if (message.method === "session/new") {
      appendFileSync(${JSON.stringify(join(dir, "sessions.log"))}, JSON.stringify(message.params) + "\\n");
      send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "fake-1" } });
    }
    else if (message.method === "session/load") {
      appendFileSync(${JSON.stringify(join(dir, "sessions.log"))}, JSON.stringify(message.params) + "\\n");
      const named = existsSync(${JSON.stringify(join(dir, "load-id"))})
        ? { sessionId: readFileSync(${JSON.stringify(join(dir, "load-id"))}, "utf8") }
        : {};
      send({ jsonrpc: "2.0", id: message.id, result: { modes: {}, configOptions: [], ...named } });
    }
    else if (message.method === "session/prompt") {
      appendFileSync(${JSON.stringify(join(dir, "prompts.log"))}, JSON.stringify(message.params) + "\\n");
      if (existsSync(structuredScenario)) {
        const scenario = JSON.parse(readFileSync(structuredScenario, "utf8"));
        const update = (text, messageId, sessionUpdate = "agent_message_chunk", sessionId = "fake-1", _meta) =>
          ({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: {
            sessionUpdate, messageId, _meta,
            ...(sessionUpdate === "tool_call"
              ? { toolCallId: "synthetic-tool", title: "Synthetic tool" }
              : sessionUpdate === "config_option_update"
                ? { configOptions: text }
                : { content: { type: "text", text } }),
          } } });
        const result = scenario.error
          ? { jsonrpc: "2.0", id: message.id, error: scenario.error }
          : { jsonrpc: "2.0", id: message.id, result: { stopReason: scenario.stopReason ?? "end_turn" } };
        const frames = [...scenario.updates.map(args => update(...args)), result];
        const wire = frames.map(frame => JSON.stringify(frame) + "\\n").join("");
        process.stdout.write(wire.slice(0, 27));
        process.stdout.write(wire.slice(27));
        continue;
      }
      if (active !== undefined) { send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "Invalid params: A prompt is already active for this session." } }); continue; }
      if (message.params.prompt[0].text === "die") process.exit(3);
      if (message.params.prompt[0].text === "stall") {
        send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000);
        continue;
      }
      if (message.params.prompt[0].text === "orphan") {
        send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
        Bun.spawn(["sleep", "300"], { stdout: "inherit", stderr: "inherit", stdin: "ignore" });
        setTimeout(() => process.exit(0), 50);
        continue;
      }
      active = message.id;
      if (message.params.prompt[0].text === "hang") continue;
      if (message.params.prompt[0].text.startsWith("give the word")) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "fake-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ word: "ok" }) } } } });
      }
      if (existsSync(${JSON.stringify(join(dir, "ask-permission"))})) {
        const options = [
          { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
          { optionId: "deny-always", name: "Always deny", kind: "reject_always" },
          { optionId: "allow-once", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ];
        const questionnaire = [
          { optionId: "questionnaire:c9:red", name: "red", kind: "allow_once" },
          { optionId: "questionnaire:c9:blue", name: "blue", kind: "allow_once" },
          { optionId: "questionnaire:c9:cancel", name: "Cancel", kind: "reject_once" },
        ];
        send({ jsonrpc: "2.0", id: "perm-1", method: "session/request_permission", params: { sessionId: "fake-1", toolCall: { toolCallId: "c9", title: existsSync(${JSON.stringify(join(dir, "questionnaire"))}) ? "Which colour?" : "Bash" }, options: existsSync(${JSON.stringify(join(dir, "questionnaire"))}) ? questionnaire : existsSync(${JSON.stringify(join(dir, "only-always"))}) ? options.slice(0, 2) : options } });
      }
      if (existsSync(${JSON.stringify(join(dir, "tool-calls"))})) {
        const update = (sessionUpdate, toolCallId, _meta) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "fake-1", update: { sessionUpdate, toolCallId, ...(sessionUpdate === "tool_call" ? { title: "Read", kind: "read", status: "pending" } : { status: "completed" }), ...(_meta === undefined ? {} : { _meta }) } } });
        update("tool_call", "c1", { "minimax-code/permission": { decision: "allow", decidedBy: "classifier", ruleKind: null, mode: "auto", reason: "read only" } });
        update("tool_call_update", "c1");
        update("tool_call", "c2", { "minimax-code/permission": { decision: "maybe" } });
        update("tool_call", "c3", { "minimax-code/permission": { decision: "deny", decidedBy: "rule", ruleKind: "builtin", mode: "default", reason: "denied by a rule" } });
        update("tool_call", "c4", { "minimax-code/permission": { decision: "allow", decidedBy: "mode", mode: "bypassPermissions", reason: "bypassPermissions mode" } });
      }
      setTimeout(() => { if (active === message.id) { active = undefined; send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } }); } }, 200);
    } else if (message.method === undefined && message.id === "perm-1") {
      appendFileSync(${JSON.stringify(join(dir, "permission.log"))}, JSON.stringify(message.result) + "\\n");
    } else if (message.method === "session/cancel") {
      appendFileSync(${JSON.stringify(join(dir, "cancel.log"))}, "cancel\\n");
      if (existsSync(${JSON.stringify(join(dir, "deaf"))})) continue;
      const cut = active;
      if (cut !== undefined) setTimeout(() => { if (active === cut) { active = undefined; send({ jsonrpc: "2.0", id: cut, result: { stopReason: "cancelled" } }); } }, 300);
    } else if (message.method === "session/set_model") {
      appendFileSync(${JSON.stringify(join(dir, "config.log"))}, JSON.stringify({ method: "session/set_model", ...message.params }) + "\\n");
      if (existsSync(${JSON.stringify(join(dir, "legacy-no-set-model"))})) {
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
        continue;
      }
      model = message.params.modelId;
      const reportedModel = model ?? "minimax/MiniMax-M3.1-Flash";
      const options = existsSync(${JSON.stringify(join(dir, "reports-model"))})
        ? {
            models: { currentModelId: reportedModel, availableModels: [{ modelId: reportedModel, name: reportedModel }] },
            configOptions: [{ id: "model", currentValue: reportedModel }],
          }
        : {};
      send({ jsonrpc: "2.0", id: message.id, result: options });
    } else if (message.method === "session/set_config_option") {
      appendFileSync(${JSON.stringify(join(dir, "config.log"))}, JSON.stringify(message.params) + "\\n");
      if (message.params.configId === "thinkingEffort" && existsSync(${JSON.stringify(join(dir, "refuse-effort"))})) {
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "Invalid params: Thinking effort is not advertised for the selected model: " + message.params.value } });
        continue;
      }
      if (message.params.configId === "model") model = message.params.value;
      const options = existsSync(${JSON.stringify(join(dir, "reports-model"))}) ? { configOptions: [{ id: "model", currentValue: model ?? "minimax/MiniMax-M3.1-Flash" }] } : {};
      send({ jsonrpc: "2.0", id: message.id, result: options });
    } else if (message.id !== undefined) send({ jsonrpc: "2.0", id: message.id, result: {} });
  }
}
`;

const sessionRequestsOf = async (): Promise<Array<Record<string, unknown>>> =>
  (await readFile(join(dir, "sessions.log"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

const configCallsOf = async (): Promise<Array<Record<string, unknown>>> =>
  (await readFile(join(dir, "config.log"), "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

const argvOf = async (): Promise<string[][]> =>
  (await readFile(join(dir, "argv.log"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);

async function fakeControl(options?: {
  permissions?: "allow" | "deny";
  steer?: boolean;
  files?: readonly string[];
  callTimeoutMs?: number;
  cancelGraceMs?: number;
  turnTimeoutMs?: number;
}): Promise<McodeSessionControl> {
  dir = await tempDir("mcode-fake");
  if (options?.steer === true) await writeFile(join(dir, "steer"), "");
  for (const file of options?.files ?? []) await writeFile(join(dir, file), "");
  const binary = join(dir, "mcode");
  await writeFile(binary, FAKE_AGENT);
  await chmod(binary, 0o755);
  return mcodeControl({
    mode: "full",
    harness: harnessId("mcode-fake"),
    binary,
    ...(options?.permissions === undefined ? {} : { permissions: options.permissions }),
    ...(options?.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs }),
    ...(options?.cancelGraceMs === undefined ? {} : { cancelGraceMs: options.cancelGraceMs }),
    ...(options?.turnTimeoutMs === undefined ? {} : { turnTimeoutMs: options.turnTimeoutMs }),
  });
}

test("a message behind a running turn is queued with the turn it will run as, and runs after it", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const ended: number[] = [];
  const watching = (async () => {
    for await (const event of control.life(id)) {
      if (event.kind === "turn-ended") {
        ended.push(event.turn);
        if (ended.length === 2) return;
      }
    }
  })();
  const first = await control.send(id, "one");
  const second = await control.send(id, "two");
  expect(first).toMatchObject({ status: "started", turn: 1 });
  expect(second).toMatchObject({ status: "queued", turn: 2 });
  expect(typeof second.at).toBe("number");
  await watching;
  expect(ended).toEqual([1, 2]);
});

test("a message into the running turn of an mcode that serves steer is delivered into it", async () => {
  control = await fakeControl({ steer: true });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const idle = await control.send(id, "one", { into: "turn" });
  expect(idle.status).toBe("started");
  const receipt = await control.send(id, "two", { into: "turn" });
  expect(receipt).toMatchObject({ status: "delivered", turn: 1 });
  const steers = (await readFile(join(dir, "steers.log"), "utf8")).trim().split("\n");
  expect(steers.map((line) => JSON.parse(line))).toEqual([{ sessionId: "fake-1", text: "two" }]);
  await Bun.sleep(400);
  expect(await control.send(id, "three")).toMatchObject({ status: "started", turn: 2 });
});

test("a message into the running turn of an mcode without steer is queued, never refused", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  expect((await control.send(id, "one", { into: "turn" })).status).toBe("started");
  expect(await control.send(id, "two", { into: "turn" })).toMatchObject({ status: "queued", turn: 2 });
  expect(await Bun.file(join(dir, "steers.log")).exists()).toBe(false);
});

test("a steer that mcode refuses falls through to the queue, once", async () => {
  control = await fakeControl({ steer: true, files: ["steer-refuse"] });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await control.send(id, "one", { into: "turn" });
  expect(await control.send(id, "two", { into: "turn" })).toMatchObject({ status: "queued", turn: 2 });
  expect(await Bun.file(join(dir, "steers.log")).exists()).toBe(false);
});

test("a steer that fails after mcode may have taken it is not sent again and is reported as unknown", async () => {
  control = await fakeControl({ steer: true, files: ["steer-fail"] });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await control.send(id, "one", { into: "turn" });
  await expect(control.send(id, "two", { into: "turn" })).rejects.toMatchObject({ code: "InputPossiblySent" });
  const steers = (await readFile(join(dir, "steers.log"), "utf8")).trim().split("\n");
  expect(steers).toHaveLength(1);
  await Bun.sleep(400);
  expect(await control.send(id, "three")).toMatchObject({ status: "started", turn: 2 });
});

test("a steer that gets no reply is not sent again and is reported as unknown", async () => {
  control = await fakeControl({ steer: true, files: ["steer-hang"], callTimeoutMs: 1_000 });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await control.send(id, "one", { into: "turn" });
  await expect(control.send(id, "two", { into: "turn" })).rejects.toMatchObject({ code: "InputPossiblySent" });
  await Bun.sleep(1_100);
  expect(await control.send(id, "three")).toMatchObject({ status: "started", turn: 2 });
});

test("malformed extension meta in the initialize reply means no steer, and no throw", () => {
  expect(servesSteer({ _meta: "x" })).toBe(false);
  expect(servesSteer({ _meta: { "minimax-code/extensions": { methods: "mcode/session/steer" } } })).toBe(false);
  expect(servesSteer({ _meta: { "minimax-code/extensions": null } })).toBe(false);
  expect(servesSteer({})).toBe(false);
  expect(servesSteer({ _meta: { "minimax-code/extensions": { version: 1, methods: ["mcode/session/queue/list"], notifications: [] } } })).toBe(false);
  expect(servesSteer({ _meta: { "minimax-code/extensions": { version: 1, methods: ["mcode/session/steer"], notifications: [] } } })).toBe(true);
});

test("upstream delegation methods work when advertised and throw Unsupported when absent", async () => {
  control = await fakeControl();
  const { session: bare } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await expect(control.delegationGet(bare)).rejects.toBeInstanceOf(Unsupported);
  await expect(control.delegationStop(bare)).rejects.toBeInstanceOf(Unsupported);
  await expect(control.delegationMessage(bare, { targetSessionId: "sub-1", text: "hi" })).rejects.toBeInstanceOf(Unsupported);
  await expect(control.delegationTranscript(bare, { targetSessionId: "sub-1" })).rejects.toBeInstanceOf(Unsupported);
  await control.dispose();

  control = await fakeControl({ files: ["delegation"] });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  expect((await control.delegationGet(id)).snapshot.rootSessionId).toBe("fake-1");
  expect((await control.delegationStop(id)).receipt.rootSessionId).toBe("fake-1");
  expect(await control.delegationMessage(id, { targetSessionId: "sub-1", text: "hi" })).toEqual({
    targetSessionId: "sub-1",
    turnId: "dt-1",
    mode: "steered",
  });
  expect(await control.delegationTranscript(id, { targetSessionId: "sub-1", limit: 10 })).toEqual({
    targetSessionId: "sub-1",
    updates: [],
    hasMore: false,
  });
});

test("an interrupt of a session with no running turn is refused", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await expect(control.interrupt(id)).rejects.toThrow("no turn is running");
});

test("a child that dies in the first turn: the start has returned, and the stream of life ends", async () => {
  control = await fakeControl();
  const { session: id, first } = await control.start({ prompt: promptFromText("die"), cwd: dir });
  expect(first).toMatchObject({ status: "started", turn: 1 });
  const events: LifeEvent[] = [];
  for await (const event of control.life(id)) events.push(event);
  expect(events[0]).toMatchObject({ kind: "turn-started", turn: 1 });
  expect(await control.state(id)).toBe("unknown");
});

test("the start returns before the first turn ends: a first turn that never ends does not block it", async () => {
  control = await fakeControl();
  const { session: id, first } = await control.start({ prompt: promptFromText("hang"), cwd: dir });
  expect(id.native).toBe("fake-1" as typeof id.native);
  expect(first).toMatchObject({ status: "started", turn: 1 });
  expect(await control.state(id)).toBe("running");
  const iterator = control.life(id)[Symbol.asyncIterator]();
  expect((await iterator.next()).value).toMatchObject({ kind: "turn-started", turn: 1 });
  void iterator.return?.();
  expect(await control.send(id, "two")).toMatchObject({ status: "queued", turn: 2 });
});

test("a question on a busy session waits behind the running turn and is answered after it", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText("one"), cwd: dir });
  const ended: number[] = [];
  const watching = (async () => {
    for await (const event of control.life(id)) {
      if (event.kind !== "turn-ended") continue;
      ended.push(event.turn);
      if (ended.length === 3) return;
    }
  })();
  expect(await control.send(id, "two")).toMatchObject({ status: "queued", turn: 2 });
  const answer = await control.ask(id, {
    schema: z.object({ word: z.string() }),
    prompt: promptFromText("give the word"),
  });
  expect(answer.value.word).toBe("ok");
  await watching;
  expect(ended).toEqual([1, 2, 3]);
});

test("a start or a resume that switches tools off or names a tool allowance is refused by name", async () => {
  control = await fakeControl();
  const binary = join(dir, "mcode");
  const kinds = new HarnessKindRegistry();
  kinds.register(mcodeKind);
  expect(mcodeKind.capabilities.control.tools.niwaOnly.supported).toBe(false);
  expect(mcodeKind.capabilities.control.tools.allow.supported).toBe(false);

  const installations = new HarnessInstanceRegistry(kinds);
  const upstream = mcodeKind.bind({ id: "upstream", control: { binary } });
  installations.register(upstream);
  expect(installations.resolve("upstream").sides.control?.tools).toEqual({ niwaOnly: false, allow: false });

  await expect(
    control.start({ prompt: promptFromText(""), cwd: dir, visible: { actions: [], disabledTools: ["shell"] } }),
  ).rejects.toMatchObject({ code: "Unsupported" });
  await expect(
    control.resume(sessionId(harnessId("mcode"), "nope"), { visible: { actions: [], disabledTools: ["shell"] } }),
  ).rejects.toMatchObject({ code: "Unsupported" });
  await expect(
    control.start({ prompt: promptFromText(""), cwd: dir, tools: { allow: ["Read"] } }),
  ).rejects.toMatchObject({ code: "Unsupported" });
  await expect(
    control.resume(sessionId(harnessId("mcode"), "nope"), { tools: { allow: [] } }),
  ).rejects.toMatchObject({ code: "Unsupported" });
  await expect(upstream.control!.start({ prompt: promptFromText(""), cwd: dir, tools: "niwa-only" }))
    .rejects.toMatchObject({ code: "Unsupported" });
  await expect(upstream.control!.resume(sessionId(harnessId("upstream"), "fake-1"), { cwd: dir, tools: "niwa-only" }))
    .rejects.toMatchObject({ code: "Unsupported" });
  expect(existsSync(join(dir, "sessions.log"))).toBe(false);
  expect(existsSync(join(dir, "argv.log"))).toBe(false);
});

async function psOnPath(): Promise<{ readonly log: string; readonly restore: () => void }> {
  const own = await tempDir("ps-stand-in");
  const log = join(own, "ps.log");
  await writeFile(join(own, "ps"), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\n`);
  await chmod(join(own, "ps"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${own}${delimiter}${path}`;
  return { log, restore: () => void (process.env.PATH = path) };
}

test("an upstream stop looks for the MCP processes of a session, servers given or none", async () => {
  control = await fakeControl();
  const { log, restore } = await psOnPath();
  try {
    const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
    await control.stop(id);
    expect(await readFile(log, "utf8")).toContain("eww -ax -o pid=,command=");
  } finally {
    restore();
  }
});

test("every mcode session is a process of its own, in process mode, with the environment of its session", async () => {
  control = await fakeControl();
  await control.start({ prompt: promptFromText(""), cwd: dir, env: { NIWA_ID: "one" } });
  await control.start({ prompt: promptFromText(""), cwd: dir, env: { NIWA_ID: "two" } });
  const lines = (await readFile(join(dir, "env.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  expect(lines).toEqual([
    { mode: "off", id: "one" },
    { mode: "off", id: "two" },
  ]);
});

test("the MCP servers of a start are the mcpServers of the session, with the environment as pairs", async () => {
  control = await fakeControl();
  await control.start({
    prompt: promptFromText(""),
    cwd: dir,
    servers: [
      {
        name: "niwa",
        command: "bun",
        args: ["bin/niwa.ts", "mcp"],
        env: { NIWA_VISIBLE: "session.send" },
      },
    ],
  });

  const requests = await sessionRequestsOf();
  expect(requests).toHaveLength(1);
  const servers = requests[0]?.["mcpServers"] as Array<{ env: Array<{ name: string; value: string }> }>;
  expect(servers).toHaveLength(1);
  expect(servers[0]).toMatchObject({ name: "niwa", command: "bun", args: ["bin/niwa.ts", "mcp"] });
  expect(servers[0]?.env.find((entry) => entry.name === "NIWA_VISIBLE")?.value).toBe("session.send");
  expect(servers[0]?.env.find((entry) => entry.name === "NIWA_MCP_OWNER")?.value).toMatch(/^[0-9a-f-]{36}$/);
});

test("a session with no MCP servers is asked for with no servers", async () => {
  control = await fakeControl();
  await control.start({ prompt: promptFromText(""), cwd: dir });
  const requests = await sessionRequestsOf();
  expect(requests[0]?.["mcpServers"]).toEqual([]);
});

test("close stops the process of the session, as the contract's release", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  expect(await control.state(id)).not.toBe("unknown");
  await control.close!(id);
  expect(await control.state(id)).toBe("unknown");
});

test("a stop also stops the MCP servers the session was given, wherever the agent started them", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({
    prompt: promptFromText(""),
    cwd: dir,
    servers: [{ name: "niwa", command: "bun", args: ["bin/niwa.ts", "mcp"], env: {} }],
  });
  const requests = await sessionRequestsOf();
  const servers = requests[0]?.["mcpServers"] as Array<{ env: Array<{ name: string; value: string }> }>;
  const mark = servers[0]?.env.find((entry) => entry.name === "NIWA_MCP_OWNER")?.value ?? "";
  expect(mark).not.toBe("");

  const server = Bun.spawn(["sleep", "300"], {
    env: { ...process.env, NIWA_MCP_OWNER: mark },
    stdio: ["ignore", "ignore", "ignore"],
  });
  const other = Bun.spawn(["sleep", "300"], {
    env: { ...process.env, NIWA_MCP_OWNER: "00000000-0000-0000-0000-000000000000" },
    stdio: ["ignore", "ignore", "ignore"],
  });
  try {
    await control.stop(id);
    await Promise.race([server.exited, Bun.sleep(5_000)]);
    expect(server.killed || server.exitCode !== null || server.signalCode !== null).toBe(true);
    expect(other.exitCode).toBeNull();
    expect(other.signalCode).toBeNull();
  } finally {
    other.kill();
    server.kill();
  }
});

test("a session is resumed by a new process: session/load names no session, and the id stays the same", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await control.send(id, "die");
  for (let i = 0; i < 100 && (await control.state(id)) !== "unknown"; i += 1) await Bun.sleep(50);
  expect(await control.state(id)).toBe("unknown");
  const here = process.cwd();
  process.chdir(dir);
  try {
    await control.resume(id);
  } finally {
    process.chdir(here);
  }
  const requests = await sessionRequestsOf();
  expect(requests[1]?.["sessionId"]).toBe(id.native);
  expect(await control.state(id)).toBe("idle");
});

test("a cold resume with a prompt returns before its turn ends: a turn that never ends does not block it", async () => {
  control = await fakeControl();
  const id = sessionId(harnessId("mcode-fake"), "fake-1");
  // The prompt becomes the turn of the resumed session, and that turn never ends.
  await control.resume(id, { cwd: dir, prompt: promptFromText("hang") });
  expect(await control.state(id)).toBe("running");
  // The prompt reached the agent, and its turn runs on.
  await eventually(
    async () => (await readFile(join(dir, "prompts.log"), "utf8").catch(() => "")).includes("hang"),
    5_000,
    "the prompt reached the agent",
  );
  // The session takes messages at once: they wait behind the turn that runs.
  expect(await control.send(id, "two")).toMatchObject({ status: "queued", turn: 2 });
});

test("a resume of a held session with a prompt returns before its turn ends", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await control.resume(id, { prompt: promptFromText("hang") });
  expect(await control.state(id)).toBe("running");
  // The session takes messages at once: they wait behind the turn that runs.
  expect(await control.send(id, "two")).toMatchObject({ status: "queued", turn: 2 });
});

for (const [named, accepted] of [
  ["fake-1", true],
  ["another", false],
] as const) {
  test(`a session/load that names ${named === "fake-1" ? "the same" : "another"} session is ${accepted ? "taken" : "refused"}`, async () => {
    control = await fakeControl();
    const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
    await control.send(id, "die");
    for (let i = 0; i < 100 && (await control.state(id)) !== "unknown"; i += 1) await Bun.sleep(50);
    await writeFile(join(dir, "load-id"), named);
    const here = process.cwd();
    process.chdir(dir);
    let failure: unknown;
    try {
      await control.resume(id);
    } catch (error) {
      failure = error;
    } finally {
      process.chdir(here);
    }
    if (accepted) {
      expect(failure).toBeUndefined();
      expect(await control.state(id)).toBe("idle");
    } else {
      expect(String(failure)).toMatch(/another session/);
      expect(await control.state(id)).toBe("unknown");
    }
  });
}

test("upstream is never given an implicit --profile, even when its home holds a durable history", async () => {
  dir = await tempDir("mcode-upstream-durable");
  const home = join(dir, "home");
  await mkdir(join(home, "durable-history"), { recursive: true });
  await writeFile(join(home, "durable-history", "sessions.g1.db"), "");
  const binary = join(dir, "mcode");
  await writeFile(binary, FAKE_AGENT);
  await chmod(binary, 0o755);
  const kind = mcode({ home, control: { mode: "full", binary } });
  control = kind.control as McodeSessionControl;
  await control.start({ prompt: promptFromText(""), cwd: dir });
  expect(await argvOf()).toEqual([["acp"]]);
});

test("a turn over its time is cancelled, and what waited behind it goes out only after the agent let the turn go", async () => {
  control = await fakeControl({ turnTimeoutMs: 300 });
  const { session: id } = await control.start({ prompt: promptFromText("hang"), cwd: dir });
  const events: LifeEvent[] = [];
  const watching = (async () => {
    for await (const event of control.life(id)) {
      events.push(event);
      if (event.kind === "turn-ended" && event.turn === 2) return;
    }
  })();
  expect(await control.send(id, "two")).toMatchObject({ status: "queued", turn: 2 });
  await watching;
  const details = events.flatMap((event) => (event.kind === "activity" && event.detail !== undefined ? [event.detail] : []));
  expect(details).toContain("the turn did not end in time: it was cancelled");
  expect(details).toContain("the turn failed: the turn did not end in time");
  expect(details.some((detail) => detail.includes("already active"))).toBe(false);
  expect(await control.state(id)).toBe("idle");
});

test("a turn over its time stays a timeout when the agent answers the cancel afterwards", async () => {
  // The grace outlasts the fake's own answer to the cancel, so the agent's stop reason reaches this
  // side after the timeout already fired.
  control = await fakeControl({ turnTimeoutMs: 100, cancelGraceMs: 2000 });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const ended = (async () => {
    for await (const event of control!.life(id)) {
      if (event.kind === "turn-ended") return event;
    }
    throw new Error("the stream ended before the turn did");
  })();
  await control.send(id, "hang");
  const end = await ended;
  expect(end).toMatchObject({
    kind: "turn-ended",
    turn: 1,
    outcome: "failed",
    diagnostic: "The turn timed out",
    failure: { kind: "harness", code: "timeout" },
  });
  // A turn this side gave up on is never delivered, whatever the agent says after the cancel.
  expect(end.failure?.delivery).toBeUndefined();
});

test("an effort is the thinkingEffort option of that session, set after the model; the model is not an argument of the process", async () => {
  control = await fakeControl();
  await control.start({ prompt: promptFromText(""), cwd: dir, model: "minimax/MiniMax-M3.1-Flash", effort: "xhigh" });

  expect(await configCallsOf()).toEqual([
    { sessionId: "fake-1", configId: "permissionMode", value: "bypassPermissions" },
    { method: "session/set_model", sessionId: "fake-1", modelId: "minimax/MiniMax-M3.1-Flash" },
    { sessionId: "fake-1", configId: "thinkingEffort", value: "xhigh" },
  ]);
  expect((await readFile(join(dir, "argv.log"), "utf8")).trim()).toBe(JSON.stringify(["acp"]));
});

async function firstModel(side: McodeSessionControl, id: SessionId): Promise<ModelName | undefined> {
  for await (const event of side.life(id)) {
    if (event.kind === "model") return event.model;
  }
  return undefined;
}

test("the model the agent lists as current after the options are applied is a sign of life, and a resume asks for exactly that value", async () => {
  control = await fakeControl({ files: ["reports-model"] });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir, model: "minimax/MiniMax-M3.1-Flash#thinking" });
  const named = await firstModel(control, id);
  expect(named).toBe(modelName("minimax/MiniMax-M3.1-Flash#thinking"));

  await control.send(id, "die");
  for (let i = 0; i < 100 && (await control.state(id)) !== "unknown"; i += 1) await Bun.sleep(50);
  const here = process.cwd();
  process.chdir(dir);
  try {
    await control.resume(id, { model: named });
  } finally {
    process.chdir(here);
  }
  expect((await configCallsOf()).filter((call) => call["method"] === "session/set_model").map((call) => call["modelId"])).toEqual([
    "minimax/MiniMax-M3.1-Flash#thinking",
    "minimax/MiniMax-M3.1-Flash#thinking",
  ]);
  expect(await firstModel(control, id)).toBe(named);
});

test("an agent that does not list its options names no model, and nothing is taken for one", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText("one"), cwd: dir, model: "minimax/MiniMax-M3.1-Flash" });
  const seen: LifeEvent[] = [];
  for await (const event of control.life(id)) {
    seen.push(event);
    if (event.kind === "turn-ended") break;
  }
  expect(seen.filter((event) => event.kind === "model")).toEqual([]);
});

test("working modes map to permissionMode config option, default mode is auto, and no _meta is sent on session/new or session/load", async () => {
  control = await fakeControl();
  for (const mode of ["ask", "auto", "full"] as const) {
    expect((await control.start({ prompt: promptFromText(""), cwd: dir, mode })).mode).toBe(mode);
  }
  expect((await configCallsOf()).map((call) => [call["configId"], call["value"]])).toEqual([
    ["permissionMode", "default"],
    ["permissionMode", "auto"],
    ["permissionMode", "bypassPermissions"],
  ]);
  for (const req of await sessionRequestsOf()) expect(req).not.toHaveProperty("_meta");
  await control.dispose();

  dir = await tempDir("mcode-fake");
  const binary = join(dir, "mcode");
  await writeFile(binary, FAKE_AGENT);
  await chmod(binary, 0o755);
  control = mcodeControl({ harness: harnessId("mcode-fake"), binary });
  const { session: id, mode } = await control.start({ prompt: promptFromText(""), cwd: dir });
  expect(mode).toBe("auto");
  await control.send(id, "die");
  for (let i = 0; i < 100 && (await control.state(id)) !== "unknown"; i += 1) await Bun.sleep(50);
  const here = process.cwd();
  process.chdir(dir);
  try {
    await control.resume(id, { mode: "auto" });
  } finally {
    process.chdir(here);
  }
  expect((await sessionRequestsOf()).at(-1)).not.toHaveProperty("_meta");
});

async function permissionAnswers(permissions: "allow" | "deny", files: readonly string[] = []): Promise<unknown[]> {
  control = await fakeControl({ permissions, files: ["ask-permission", ...files] });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const seen = firstTurnEnded(control.life(id));
  await control.send(id, "go");
  await seen;
  for (let i = 0; i < 100 && !existsSync(join(dir, "permission.log")); i += 1) await Bun.sleep(20);
  return (await readFile(join(dir, "permission.log"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
}

test("upstream answers permission requests with once-only options and cancels lasting-only ones", async () => {
  expect((await permissionAnswers("allow")).at(-1)).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
  await control?.dispose();
  control = undefined;
  await rm(dir, { recursive: true, force: true });
  expect((await permissionAnswers("deny")).at(-1)).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
  await control?.dispose();
  control = undefined;
  await rm(dir, { recursive: true, force: true });
  expect((await permissionAnswers("allow", ["only-always"])).at(-1)).toEqual({ outcome: { outcome: "cancelled" } });
});

test("upstream carries tool names across tool_call and tool_call_update and does not read fork permission marks", async () => {
  control = await fakeControl({ files: ["tool-calls"] });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const seen = firstTurnEnded(control.life(id));
  await control.send(id, "go");
  const toolCalls = (await seen).filter(
    (event): event is Extract<LifeEvent, { kind: "tool-call" | "tool-result" | "activity" }> =>
      (event.kind === "tool-call" || event.kind === "tool-result" || event.kind === "activity") &&
      (event.detail === "tool_call" || event.detail === "tool_call_update"),
  );
  expect(toolCalls).toHaveLength(5);
  expect(toolCalls.every((event) => event.permission === undefined)).toBe(true);
  expect(toolCalls.map((e) => [e.kind, e.detail, e.kind === "activity" ? e.tool : e.name, e.category])).toEqual([
    ["tool-call", "tool_call", "Read", "read"],
    ["tool-result", "tool_call_update", "Read", "read"],
    ["tool-call", "tool_call", "Read", "read"],
    ["tool-call", "tool_call", "Read", "read"],
    ["tool-call", "tool_call", "Read", "read"],
  ]);
});

test("an effort the agent does not advertise fails the start, and an effort the kind has not got is refused before a process is started", async () => {
  control = await fakeControl({ files: ["refuse-effort"] });
  await expect(control.start({ prompt: promptFromText(""), cwd: dir, effort: "low" })).rejects.toThrow(
    /Thinking effort is not advertised for the selected model: low/,
  );

  const failure = await control.start({ prompt: promptFromText(""), cwd: dir, effort: "extreme" }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Unsupported);
  expect(String(failure)).toContain('effort "extreme" is not one of default, off, minimal, low, medium, high, xhigh, max, ultra');
  expect((await readFile(join(dir, "argv.log"), "utf8")).trim().split("\n")).toHaveLength(1);
});

test.skipIf(!(live && Bun.which("mcode")))(
  "the real agent accepts an effort on a MiniMax Flash session and ends a tiny turn",
  async () => {
    dir = await tempDir("mcode-effort");
    control = mcodeControl({ mode: "full", harness: harnessId("mcode-proof"), turnTimeoutMs: 120_000 });
    const { session: id } = await control.start({
      prompt: promptFromText("reply with ok"),
      cwd: dir,
      model: "minimax/MiniMax-M3.1-Flash",
      effort: "low",
    });
    expect(turnOf(await firstTurnEnded(control.life(id)), "turn-ended")).toBe(1);
  },
  180_000,
);

test.skipIf(!(live && Bun.which("mcode")))(
  "the real upstream agent takes the mode auto and ends a tiny turn on MiniMax Flash",
  async () => {
    dir = await tempDir("mcode-auto");
    const binary = process.env["MCODE_BIN"];
    control = mcodeControl({
      harness: harnessId("mcode-proof"),
      turnTimeoutMs: 120_000,
      stopGraceMs: 500,
      ...(binary === undefined ? {} : { binary }),
    });
    const { session: id, mode } = await control.start({
      prompt: promptFromText("reply with ok"),
      cwd: dir,
      model: "minimax/MiniMax-M3.1-Flash",
      mode: "auto",
    });
    expect(mode).toBe("auto");
    expect(turnOf(await firstTurnEnded(control.life(id)), "turn-ended")).toBe(1);
  },
  180_000,
);

test("a session that lost its process is resumed in the directory it is resumed with", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await control.send(id, "die");
  for (let i = 0; i < 100 && (await control.state(id)) !== "unknown"; i += 1) await Bun.sleep(50);
  const workspace = join(dir, "workspace");
  await mkdir(workspace);
  await control.resume(id, { cwd: workspace });
  const loads = (await readFile(join(workspace, "sessions.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(loads[0]?.["cwd"]).toBe(workspace);
  expect(loads[0]?.["sessionId"]).toBe(id.native);
  expect(await control.state(id)).toBe("idle");
});

test("an agent that dies on its own takes the MCP servers it was given with it", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({
    prompt: promptFromText(""),
    cwd: dir,
    servers: [{ name: "niwa", command: "bun", args: ["bin/niwa.ts", "mcp"], env: {} }],
  });
  const servers = (await sessionRequestsOf())[0]?.["mcpServers"] as Array<{ env: Array<{ name: string; value: string }> }>;
  const mark = servers[0]?.env.find((entry) => entry.name === "NIWA_MCP_OWNER")?.value ?? "";
  const server = Bun.spawn(["sleep", "300"], {
    env: { ...process.env, NIWA_MCP_OWNER: mark },
    stdio: ["ignore", "ignore", "ignore"],
  });
  try {
    await control.send(id, "die");
    await Promise.race([server.exited, Bun.sleep(5_000)]);
    expect(server.exitCode !== null || server.signalCode !== null).toBe(true);
  } finally {
    server.kill();
  }
});

test("a model that is not advertised is never replaced by another provider's or another variant, and ambiguous short IDs throw", () => {
  const advertised = [
    { value: "providerA/model#fast" },
    { value: "providerA/model#deep" },
    { value: "providerB/model#fast" },
  ];
  expect(mcodeModelOptionValue("providerB/model#deep", advertised)).toBe("providerB/model#deep");
  expect(mcodeModelOptionValue("providerA/model#slow", advertised)).toBe("providerA/model#slow");
  expect(mcodeModelOptionValue("providerC/model", [{ value: "providerA/model#fast" }])).toBe("providerC/model");
  expect(mcodeModelOptionValue("providerB/model", advertised)).toBe("providerB/model#fast");
  expect(() => mcodeModelOptionValue("model", advertised)).toThrow(
    "Ambiguous model selection 'model'; specify a provider (providerA/model, providerB/model).",
  );
  expect(mcodeModelOptionValue("model", [{ value: "providerA/model#fast" }])).toBe("providerA/model#fast");
});

test("a question for the person that arrives as a permission request is never answered by a policy", async () => {
  for (const permissions of ["allow", "deny"] as const) {
    const answers = await permissionAnswers(permissions, ["questionnaire"]);
    expect(answers.at(-1)).toEqual({ outcome: { outcome: "cancelled" } });
    await control?.dispose();
    control = undefined;
    await rm(dir, { recursive: true, force: true });
  }
});

test("a question for the person is not handed to a policy function as a tool", async () => {
  const asked: string[] = [];
  dir = await tempDir("mcode-fake");
  for (const file of ["ask-permission", "questionnaire"]) await writeFile(join(dir, file), "");
  const binary = join(dir, "mcode");
  await writeFile(binary, FAKE_AGENT);
  await chmod(binary, 0o755);
  control = mcodeControl({
    mode: "full",
    harness: harnessId("mcode-fake"),
    binary,
    permissions: async (request) => {
      asked.push(request.tool);
      return { behavior: "allow" };
    },
  });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const seen = firstTurnEnded(control.life(id));
  await control.send(id, "go");
  await seen;
  for (let i = 0; i < 100 && !existsSync(join(dir, "permission.log")); i += 1) await Bun.sleep(20);
  expect(asked).toEqual([]);
  expect((await readFile(join(dir, "permission.log"), "utf8")).trim()).toBe(JSON.stringify({ outcome: { outcome: "cancelled" } }));
});

for (const [label, bound, expected] of [
  ["its home", (home: string) => mcodeKind.bind({ id: "mcode-fake", home }), (home: string) => home],
  ["the default home", () => mcodeKind.bind({ id: "mcode-fake" }), () => join(homedir(), ".minimax")],
] as const) {
  test(`the profile of an installation writes the directory it keeps its sessions in: ${label}`, () => {
    const home = "/srv/install-home";
    const profile = resolveProfile(bound(home).profile ?? {}, "mcode-fake", { home: homedir(), env: {} });
    expect(profile.write).toEqual([expected(home)]);
  });
}

test("a start that is still launching its process when the control side is disposed does not complete", async () => {
  control = await fakeControl();
  const before = directChildren();
  const started = control.start({ prompt: promptFromText(""), cwd: dir });
  const outcome = started.then(
    () => "started",
    (error: unknown) => error,
  );
  await control.dispose();
  const result = await outcome;
  expect(result).not.toBe("started");
  expect(result).toMatchObject({ code: "Unavailable" });
  const deadline = Date.now() + 5_000;
  const leftover = () => directChildren().filter((child) => !before.some((old) => old.pid === child.pid));
  while (leftover().length > 0 && Date.now() < deadline) await Bun.sleep(50);
  expect(leftover()).toEqual([]);
});

test("two resumes of a session that lost its process share one new process", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await control.send(id, "die");
  for (let i = 0; i < 100 && (await control.state(id)) !== "unknown"; i += 1) await Bun.sleep(50);
  const here = process.cwd();
  process.chdir(dir);
  try {
    await Promise.all([control.resume(id), control.resume(id, { prompt: promptFromText("reply with ok") })]);
  } finally {
    process.chdir(here);
  }
  expect(await argvOf()).toHaveLength(2);
  expect(await sessionRequestsOf()).toHaveLength(2);
  expect(await control.state(id)).not.toBe("unknown");
  await control.stop(id);
  expect(await control.state(id)).toBe("unknown");
});

test("a fork binary is refused in the upstream handshake before a session is opened", async () => {
  control = await fakeControl({ files: ["fork"] });
  await expect(control.start({ prompt: promptFromText(""), cwd: dir })).rejects.toThrow(/the fork/);
  await expect(control.resume(sessionId(harnessId("mcode-fake"), "mvs_x"), { cwd: dir })).rejects.toMatchObject({ code: "Unavailable" });
  expect(existsSync(join(dir, "sessions.log"))).toBe(false);
});

test("a message to an agent that has exited but whose output has not closed yet is not sent", async () => {
  control = await fakeControl();
  const before = directChildren();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const agent = directChildren().find((child) => !before.some((old) => old.pid === child.pid));
  expect(agent).toBeDefined();
  expect((await control.send(id, "orphan")).status).toBe("started");
  for (let i = 0; i < 100 && directChildren().some((child) => child.pid === agent?.pid); i += 1) await Bun.sleep(50);
  expect(directChildren().some((child) => child.pid === agent?.pid)).toBe(false);
  expect(await control.state(id)).not.toBe("unknown");
  await expect(control.send(id, "again")).rejects.toMatchObject({ code: "InputNotSent" });
  await control.dispose();
  control = undefined;
});

test("a large message to an agent that does not read its input is not waited for without end", async () => {
  control = await fakeControl({ callTimeoutMs: 500 });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await control.send(id, "stall");
  for (let i = 0; i < 100 && (await control.state(id)) !== "idle"; i += 1) await Bun.sleep(20);
  const asked = Date.now();
  await expect(control.send(id, "x".repeat(4_000_000))).rejects.toMatchObject({ code: "InputPossiblySent" });
  expect(Date.now() - asked).toBeLessThan(3_000);
});

test("a turn the agent answered says it completed, and one an interrupt cut says it failed", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const ends: Array<[number, string | undefined]> = [];
  const watching = (async () => {
    for await (const event of control.life(id)) {
      if (event.kind === "turn-ended") {
        ends.push([event.turn, event.outcome]);
        if (ends.length === 2) return;
      }
    }
  })();
  await control.send(id, "one");
  await eventually(() => ends.length === 1, 10_000);
  await control.send(id, "hang");
  await eventually(async () => (await control.state(id)) === "running", 10_000);
  await control.interrupt(id);
  await watching;
  expect(ends).toEqual([
    [1, "completed"],
    [2, "failed"],
  ]);
});

test("a start tells the caller the session before its first prompt goes out", async () => {
  control = await fakeControl();
  const named: string[] = [];
  let prompted: number | undefined;
  const { session } = await control.start({
    prompt: promptFromText("one"),
    cwd: dir,
    named: async (id) => {
      named.push(id.native);
      prompted = (await readFile(join(dir, "prompts.log"), "utf8").catch(() => "")).split("\n").filter((line) => line !== "").length;
    },
  });
  expect(named).toEqual([session.native]);
  expect(prompted).toBe(0);
});

test("a start whose session could not be written down gives it no work and stops the process", async () => {
  control = await fakeControl();
  const before = directChildren().map((child) => child.pid);
  await expect(
    control.start({
      prompt: promptFromText("one"),
      cwd: dir,
      named: async () => {
        throw new Error("the journal is full");
      },
    }),
  ).rejects.toThrow("the journal is full");
  expect(await readFile(join(dir, "prompts.log"), "utf8").catch(() => "")).toBe("");
  await eventually(() => directChildren().every((child) => before.includes(child.pid)), 10_000);
});

test("systemAppend is passed via --append-system-prompt on start and cold resume, refused live, and cleared when undefined", async () => {
  control = await fakeControl();
  expect(control.contextChannels).toEqual({
    turnContext: true,
    emptyStart: true,
    systemAppend: { start: true, coldResume: true },
  });

  const { session } = await control.start({
    prompt: promptFromText(""),
    cwd: dir,
    systemAppend: "Trusted host context",
  });

  await expect(control.resume(session, { systemAppend: "Changed live" })).rejects.toBeInstanceOf(Unsupported);

  await control.stop(session);
  await control.resume(session, { cwd: dir });

  await control.stop(session);
  await control.resume(session, { cwd: dir, systemAppend: undefined });

  const launches = (await readFile(join(dir, "argv.log"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  expect(launches).toEqual([
    ["acp", "--append-system-prompt", "Trusted host context"],
    ["acp", "--append-system-prompt", "Trusted host context"],
    ["acp"],
  ]);
});

test("upstream filters informational chunks from turn answers and accepts 0.8.0 effort levels", async () => {
  control = await fakeControl();
  await writeFile(
    join(dir, "structured-scenario"),
    JSON.stringify({
      updates: [
        ["Compaction started.", "svc-1", "agent_message_chunk", "fake-1", { informational: true, compactionStage: "preparing" }],
        ["Real upstream answer", "ans-1", "agent_message_chunk", "fake-1"],
      ],
    }),
  );

  const { session } = await control.start({
    prompt: promptFromText(""),
    cwd: dir,
    effort: "minimal",
  });

  const events: LifeEvent[] = [];
  const done = new Promise<void>((resolve) => {
    void (async () => {
      for await (const event of control!.life(session)) {
        events.push(event);
        if (event.kind === "turn-ended") {
          resolve();
          return;
        }
      }
    })();
  });

  await control.send(session, "hi");
  await done;

  expect(events.some((event) => event.kind === "activity" && event.detail === "informational")).toBe(true);
  expect(events.at(-1)).toMatchObject({ kind: "turn-ended", outcome: "completed", answer: "Real upstream answer" });
});

test("config_option_update emits a deduped model event when the session model changes mid-session", async () => {
  control = await fakeControl();
  await writeFile(join(dir, "reports-model"), "");
  const modelOption = (currentValue: string) => [
    {
      id: "model",
      name: "Model",
      type: "select",
      currentValue,
      options: [
        { value: "minimax/MiniMax-M3.1-Flash", name: "MiniMax-M3.1-Flash" },
        { value: "minimax/MiniMax-M2.5", name: "MiniMax-M2.5" },
      ],
    },
  ];
  await writeFile(
    join(dir, "structured-scenario"),
    JSON.stringify({
      updates: [
        [modelOption("minimax/MiniMax-M3.1-Flash"), null, "config_option_update", "fake-1"],
        [modelOption("minimax/MiniMax-M2.5"), null, "config_option_update", "fake-1"],
        [modelOption("minimax/MiniMax-M2.5"), null, "config_option_update", "fake-1"],
        ["Switched", "m1", "agent_message_chunk", "fake-1"],
      ],
    }),
  );
  const { session } = await control.start({
    prompt: promptFromText("switch"),
    cwd: dir,
    model: "minimax/MiniMax-M3.1-Flash",
  });
  const models: string[] = [];
  for await (const event of control.life(session)) {
    if (event.kind === "model") models.push(event.model);
    if (event.kind === "turn-ended") break;
  }
  expect(models).toEqual(["minimax/MiniMax-M3.1-Flash", "minimax/MiniMax-M2.5"]);
});

test("cold resume remembers the per-session effort from start", async () => {
  control = await fakeControl();
  const { session } = await control.start({
    prompt: promptFromText(""),
    cwd: dir,
    effort: "ultra",
  });
  await control.stop(session);
  await control.resume(session, { cwd: dir });
  const configs = (await readFile(join(dir, "config.log"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { configId: string; value: unknown })
    .filter((entry) => entry.configId === "thinkingEffort");
  expect(configs.map((entry) => entry.value)).toEqual(["ultra", "ultra"]);
});

test("falls back to session/set_config_option(model) when an older mcode returns -32601 for session/set_model", async () => {
  control = await fakeControl({ files: ["legacy-no-set-model", "reports-model"] });
  const { session } = await control.start({
    prompt: promptFromText(""),
    cwd: dir,
    model: "minimax/MiniMax-M3.1-Flash",
  });
  expect(await firstModel(control, session)).toBe(modelName("minimax/MiniMax-M3.1-Flash"));
  expect(await configCallsOf()).toEqual([
    { sessionId: "fake-1", configId: "permissionMode", value: "bypassPermissions" },
    { method: "session/set_model", sessionId: "fake-1", modelId: "minimax/MiniMax-M3.1-Flash" },
    { sessionId: "fake-1", configId: "model", value: "minimax/MiniMax-M3.1-Flash" },
  ]);
});

test("preserves sanitized ACP JSON-RPC error message and data in turn-ended diagnostic and ask refusal", async () => {
  control = await fakeControl();
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });

  // Case 1: message + structured data preserved cleanly.
  await writeFile(
    join(dir, "structured-scenario"),
    JSON.stringify({
      updates: [],
      error: {
        code: -32603,
        message: "Internal error",
        data: { code: "quota_exceeded", message: "Monthly token cap reached" },
      },
    }),
  );
  const firstEnd = new Promise<Extract<LifeEvent, { kind: "turn-ended" }>>((resolve) => {
    void (async () => {
      for await (const event of control!.life(session)) {
        if (event.kind === "turn-ended") {
          resolve(event);
          return;
        }
      }
    })();
  });
  await control.send(session, "trigger-rpc-error");
  const ended = await firstEnd;
  expect(ended.outcome).toBe("failed");
  expect(ended.diagnostic).toBe(
    "ACP rejected the prompt (RPC code -32603): Internal error (quota_exceeded: Monthly token cap reached)",
  );

  // Case 2: secrets are redacted and long multi-line details are bounded on both diagnostic and ask refusal.
  await writeFile(
    join(dir, "structured-scenario"),
    JSON.stringify({
      updates: [],
      error: {
        code: -32603,
        message: "Auth failed with Bearer supersecrettoken12345 and sk-live_secret_987654321",
        data: { detail: `line1\nline2 api_key=topsecretvalue ${"z".repeat(700)}` },
      },
    }),
  );
  const secondEnd = new Promise<Extract<LifeEvent, { kind: "turn-ended" }>>((resolve) => {
    void (async () => {
      for await (const event of control!.life(session)) {
        if (event.kind === "turn-ended") {
          resolve(event);
          return;
        }
      }
    })();
  });
  let askErr: Error | undefined;
  try {
    await control.ask(session, { prompt: promptFromText("ask"), schema: z.object({ ok: z.boolean() }) });
  } catch (err) {
    askErr = err as Error;
  }
  const ended2 = await secondEnd;
  expect(ended2.diagnostic).toContain("RPC code -32603");
  expect(ended2.diagnostic).toContain("Bearer [redacted]");
  expect(ended2.diagnostic).toContain("[redacted]");
  expect(ended2.diagnostic).not.toContain("supersecrettoken12345");
  expect(ended2.diagnostic).not.toContain("sk-live_secret_987654321");
  expect(ended2.diagnostic).not.toContain("topsecretvalue");
  expect(ended2.diagnostic).not.toContain("\n");
  expect(ended2.diagnostic!.length).toBeLessThan(1200);
  expect(askErr?.message).toContain("Bearer [redacted]");
  expect(askErr?.message).not.toContain("supersecrettoken12345");
  expect(askErr?.message).not.toContain("topsecretvalue");
});

test("cold resume resolves persisted workspace_dir from runtime-state.sqlite instead of process.cwd()", async () => {
  dir = await tempDir("mcode-cold-resume-cwd");
  const home = join(dir, "home");
  const workspace = await realpath(await mkdir(join(dir, "persisted-workspace"), { recursive: true }).then(() => join(dir, "persisted-workspace")));
  const projWorkspace = await realpath(await mkdir(join(dir, "project-workspace"), { recursive: true }).then(() => join(dir, "project-workspace")));
  const journalWorkspace = await realpath(await mkdir(join(dir, "journal-workspace"), { recursive: true }).then(() => join(dir, "journal-workspace")));
  const overrideWorkspace = await realpath(await mkdir(join(dir, "override-workspace"), { recursive: true }).then(() => join(dir, "override-workspace")));

  // Create runtime-state.sqlite with workspace_dir and project_workspace_dir fallback.
  await mkdir(join(home, "v2", "sqlite"), { recursive: true });
  const db = new Database(join(home, "v2", "sqlite", "runtime-state.sqlite"));
  db.run(`
    create table local_runtime_sessions (
      session_id text primary key,
      record_json text not null,
      workspace_dir text,
      project_workspace_dir text,
      title text
    )
  `);
  db.run("insert into local_runtime_sessions values (?, ?, ?, ?, ?)", [
    "mvs_external_ws",
    "{}",
    workspace,
    projWorkspace,
    "External session",
  ]);
  db.run("insert into local_runtime_sessions values (?, ?, ?, ?, ?)", [
    "mvs_external_proj",
    "{}",
    "",
    projWorkspace,
    "Project fallback session",
  ]);
  db.close();

  // Also create a legacy v2 session with cwd only in messages.jsonl preamble (absent from runtime-state.sqlite).
  const legacyNative = "mvs_external_journal";
  const legacyDir = join(
    home,
    "v2",
    "sessions",
    "2026",
    "10",
    "07",
    `12-00-00-000-session_${Buffer.from(legacyNative).toString("base64url")}`,
  );
  await mkdir(legacyDir, { recursive: true });
  await writeFile(join(legacyDir, "manifest.json"), JSON.stringify({ sessionId: legacyNative, createdAtMs: 1000, updatedAtMs: 2000 }));
  await writeFile(
    join(legacyDir, "messages.jsonl"),
    `${JSON.stringify({
      message_id: "m1",
      message: {
        role: "user",
        timestamp: 1000,
        content: `<agent-context>\n  YOUR WORKSPACE DIRECTORY: ${journalWorkspace}\n</agent-context>\n\nhello`,
      },
    })}\n`,
  );

  // Fake ACP agent that records BOTH process.cwd() and session/load params.cwd to an absolute log path.
  const loadLog = join(dir, "loads.log");
  const binary = join(dir, "fake-mcode-cwd");
  await writeFile(
    binary,
    `#!/usr/bin/env bun
const { appendFileSync } = await import("node:fs");
const decoder = new TextDecoder();
let buffer = "";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk);
  let at = buffer.indexOf("\\n");
  while (at !== -1) {
    const msg = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    at = buffer.indexOf("\\n");
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    } else if (msg.method === "session/load") {
      appendFileSync(${JSON.stringify(loadLog)}, JSON.stringify({ spawnCwd: process.cwd(), loadCwd: msg.params.cwd, sessionId: msg.params.sessionId }) + "\\n");
      send({ jsonrpc: "2.0", id: msg.id, result: { modes: {}, configOptions: [] } });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
}
`,
  );
  await chmod(binary, 0o755);

  // Use mcodeKind.bind to prove `home` is wired through into control.
  const bound = mcodeKind.bind({ id: "mcode-ext", home, control: { binary, mode: "full" } });
  control = bound.control as McodeSessionControl;

  // 1. Persisted workspace_dir from runtime-state.sqlite (no explicit cwd passed).
  await control.resume(sessionId(harnessId("mcode-ext"), "mvs_external_ws"));
  // 2. Persisted project_workspace_dir fallback when workspace_dir is empty.
  await control.resume(sessionId(harnessId("mcode-ext"), "mvs_external_proj"));
  // 3. Secondary fallback to v2/sessions/.../messages.jsonl when not in runtime-state.sqlite.
  await control.resume(sessionId(harnessId("mcode-ext"), legacyNative));
  // 4. Explicit resumeOptions.cwd still overrides persisted workspace_dir.
  await control.stop(sessionId(harnessId("mcode-ext"), "mvs_external_ws"));
  await control.resume(sessionId(harnessId("mcode-ext"), "mvs_external_ws"), { cwd: overrideWorkspace });

  const loads = (await readFile(loadLog, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { spawnCwd: string; loadCwd: string; sessionId: string });
  expect(loads).toEqual([
    { spawnCwd: workspace, loadCwd: workspace, sessionId: "mvs_external_ws" },
    { spawnCwd: projWorkspace, loadCwd: projWorkspace, sessionId: "mvs_external_proj" },
    { spawnCwd: journalWorkspace, loadCwd: journalWorkspace, sessionId: legacyNative },
    { spawnCwd: overrideWorkspace, loadCwd: overrideWorkspace, sessionId: "mvs_external_ws" },
  ]);
});

test("an explicit terminal stop reason is delivered and a bare error answer or unknown stop reason is not", async () => {
  control = await fakeControl();
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const endOf = (turn: number) =>
    new Promise<Extract<LifeEvent, { kind: "turn-ended" }>>((resolve) => {
      void (async () => {
        for await (const event of control!.life(session)) {
          if (event.kind === "turn-ended" && event.turn === turn) {
            resolve(event);
            return;
          }
        }
      })();
    });

  // 1. The agent answered the prompt naming a terminal stop reason: the turn is settled, delivered.
  await writeFile(join(dir, "structured-scenario"), JSON.stringify({ updates: [], stopReason: "refusal" }));
  const first = endOf(1);
  await control.send(session, "one");
  expect((await first).failure).toEqual({ kind: "provider", code: "refusal", delivery: "delivered" });

  // 2. A stop reason no one recognizes settled nothing a caller can trust.
  await writeFile(join(dir, "structured-scenario"), JSON.stringify({ updates: [], stopReason: "invalid fixture" }));
  const second = endOf(2);
  await control.send(session, "two");
  const secondEnd = await second;
  expect(secondEnd).toMatchObject({ kind: "turn-ended", outcome: "failed", failure: { kind: "harness", code: "unknown" } });
  expect(secondEnd.failure?.delivery).toBeUndefined();

  // 3. A bare JSON-RPC error answer says the prompt was refused or the call failed, not that a turn
  //    was run and is over: an ambiguous error after tool calls stays for an owner to judge.
  await writeFile(
    join(dir, "structured-scenario"),
    JSON.stringify({ updates: [], error: { code: -32603, message: "Internal error" } }),
  );
  const third = endOf(3);
  await control.send(session, "three");
  const thirdEnd = await third;
  expect(thirdEnd).toMatchObject({ kind: "turn-ended", outcome: "failed", failure: { kind: "harness", code: "acp:-32603" } });
  expect(thirdEnd.failure?.delivery).toBeUndefined();
});
