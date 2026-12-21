/**
 * The Ncode control side (`@niwa-labs/harness-ncode`).
 */

import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { z } from "zod";
import { actionName } from "@niwa-labs/core";

import {
  HarnessInstanceRegistry,
  HarnessKindRegistry,
  Unsupported,
  harnessId,
  promptFromText,
  sessionId,
  type LifeEvent,
  type SessionId,
} from "@niwa-labs/harness";
import {
  NCODE_BUILTIN_TASK_MODES,
  NCODE_OPTIONS,
  NcodePromptTier,
  NcodeReading,
  NcodeSessionOptions,
  NcodeTaskMode,
  homeNameOfProfile,
  homeOfProfile,
  ncode,
  ncodeControl,
  ncodeHomeOf,
  ncodeKind,
  ncodeModelOptionValue,
  ncodeOptionFlags,
  profileDirOf,
  profileNameOf,
  resolveNcodeLocation,
  servesSteer,
  type NcodeSessionControl,
} from "../src/index.ts";
import {
  createNiwa,
  eventually,
  live,
  openBoxes,
  sessions,
  tempDir,
  tempHome,
} from "@niwa-labs/testing";
import { onSpawn, resolveProfile } from "@niwa-labs/sandbox";

let dir = "";
let control: NcodeSessionControl | undefined;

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

test.skipIf(!(live && Bun.which("ncode")))(
  "the real ncode starts, names the session, ends a turn, sends, resumes, answers by schema and leaves no process",
  async () => {
    dir = await tempDir("ncode-control");
    const before = directChildren();
    control = ncodeControl({
      mode: "full",
      harness: harnessId("ncode-proof"),
      model: "minimax/MiniMax-M3.1-Flash",
      turnTimeoutMs: 120_000,
    });

    const { session: id, first } = await control.start({
      prompt: promptFromText("reply with ok"),
      cwd: dir,
    });
    expect(id.native.length).toBeGreaterThan(0);
    expect(id.harness).toBe(harnessId("ncode-proof"));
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

const FAKE_NCODE = `#!/usr/bin/env bun
const decoder = new TextDecoder();
const { appendFileSync, existsSync, readFileSync } = await import("node:fs");
if (process.argv.slice(2).join(" ") === "acp --help") {
  const help = new URL("tool-help", import.meta.url);
  if (existsSync(help)) {
    appendFileSync(new URL("probe.log", import.meta.url), JSON.stringify({
      cwd: process.cwd(), path: process.env.PATH, sessionEnv: process.env.NIWA_ID !== undefined,
      nodeOptions: process.env.NODE_OPTIONS !== undefined, sentinel: process.env.PROBE_SENTINEL !== undefined,
      ncodeTelemetry: process.env.NCODE_DISABLE_TELEMETRY, ncodeServerMode: process.env.NCODE_SERVER_MODE,
    }) + "\\n");
    process.stdout.write(readFileSync(help, "utf8"));
  }
  process.exit(0);
}
let buffer = "";
let active;
let model;
let structuredPrompt;
let detachedTurnId;
const structuredScenario = new URL("structured-scenario", import.meta.url);
appendFileSync(${JSON.stringify(join(dir, "argv.log"))}, JSON.stringify(process.argv.slice(2)) + "\\n");
appendFileSync(${JSON.stringify(join(dir, "env.log"))}, JSON.stringify({
  ncodeServerMode: process.env.NCODE_SERVER_MODE,
  ncodeDisableTelemetry: process.env.NCODE_DISABLE_TELEMETRY,
  ncodeHome: process.env.NCODE_HOME,
  mcodeServerMode: process.env.MCODE_SERVER_MODE,
  mcodeDisableTelemetry: process.env.MCODE_DISABLE_TELEMETRY,
  id: process.env.NIWA_ID,
}) + "\\n");
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk);
  let at = buffer.indexOf("\\n");
  while (at !== -1) {
    const message = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    at = buffer.indexOf("\\n");
    if (message.method === "initialize") {
      const upstreamOnly = existsSync(${JSON.stringify(join(dir, "upstream-only"))});
      const methods = upstreamOnly
        ? ["mcode/session/steer"]
        : [
            ...(existsSync(${JSON.stringify(join(dir, "steer"))}) ? ["mcode/session/steer"] : []),
            "mcode/session/turn_status",
            "session/history",
            ...(existsSync(${JSON.stringify(join(dir, "tools-method"))}) ? ["mcode/session/tools"] : []),
            ...(existsSync(${JSON.stringify(join(dir, "turn-result"))}) ? ["mcode/session/turn_result"] : []),
          ];
      const meta = { "minimax-code/extensions": { version: 1, methods, notifications: [] } };
      send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, _meta: meta } });
    }
    else if (message.method === "mcode/session/turn_status") {
      if (existsSync(${JSON.stringify(join(dir, "release"))})) active = undefined;
      if (existsSync(${JSON.stringify(join(dir, "status-error"))})) {
        appendFileSync(${JSON.stringify(join(dir, "status.log"))}, "error\\n");
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
        continue;
      }
      const busy = existsSync(${JSON.stringify(join(dir, "foreign-turn"))}) || active !== undefined;
      appendFileSync(${JSON.stringify(join(dir, "status.log"))}, (busy ? "busy" : "idle") + "\\n");
      send({ jsonrpc: "2.0", id: message.id, result: { activeTurn: busy ? { turnId: "t0", busyReason: "turn", locallyOwned: true } : null, latestActivity: null, queue: { pendingCount: 0, paused: false } } });
    }
    else if (message.method === "mcode/session/turn_result") {
      appendFileSync(${JSON.stringify(join(dir, "result.log"))}, JSON.stringify(message.params) + "\\n");
      const ready = existsSync(${JSON.stringify(join(dir, "release"))});
      const failurePath = ${JSON.stringify(join(dir, "failure-reason"))};
      const result = message.params.turnId !== detachedTurnId ? { status: "missing" }
        : !ready ? { status: "pending" }
        : existsSync(${JSON.stringify(join(dir, "abort-turn"))}) ? { status: "aborted" }
        : existsSync(${JSON.stringify(join(dir, "answerless"))}) ? { status: "completed", answer: null }
        : existsSync(failurePath) ? { status: "failed", reason: readFileSync(failurePath, "utf8") }
        : { status: "completed", answer: JSON.stringify({ word: "recovered" }) };
      send({ jsonrpc: "2.0", id: message.id, result });
    }
    else if (message.method === "mcode/session/steer") {
      if (existsSync("steer-refuse")) { send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "Steering was not delivered to the active ACP prompt Turn" } }); continue; }
      appendFileSync(${JSON.stringify(join(dir, "steers.log"))}, JSON.stringify(message.params) + "\\n");
      if (existsSync("steer-fail")) { send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "Internal error", data: "the receipt was not written" } }); continue; }
      if (existsSync("steer-hang")) continue;
      send({ jsonrpc: "2.0", id: message.id, result: { turnId: "t1", mode: "steered" } });
    }
    else if ((message.method === "session/new" || message.method === "session/load") && existsSync(${JSON.stringify(join(dir, "refuse-mode"))})) {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "runtime does not support per-session permissionMode; restart mcoded" } });
    }
    else if ((message.method === "session/new" || message.method === "session/load") && existsSync(${JSON.stringify(join(dir, "refuse-tool-policy"))})) {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "runtime does not support per-session tool policy; restart mcoded" } });
    }
    else if ((message.method === "session/new" || message.method === "session/load") && existsSync(${JSON.stringify(join(dir, "refuse-tools-unknown"))})) {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "unknown tool names in \\"minimax-code/toolPolicy\\": no_such_tool", data: { unknown: ["no_such_tool"] } } });
    }
    else if (message.method === "mcode/session/tools") {
      appendFileSync(${JSON.stringify(join(dir, "tools.log"))}, JSON.stringify(message.params) + "\\n");
      const logged = existsSync(${JSON.stringify(join(dir, "sessions.log"))})
        ? readFileSync(${JSON.stringify(join(dir, "sessions.log"))}, "utf8").trim().split("\\n").filter((line) => line !== "")
        : [];
      const last = logged.length > 0 ? JSON.parse(logged[logged.length - 1]) : {};
      const bound = existsSync(${JSON.stringify(join(dir, "ignore-policy"))}) ? undefined : last._meta?.["minimax-code/toolPolicy"];
      const servers = Array.isArray(last.mcpServers) ? last.mcpServers.map((s) => s.name) : [];
      const catalog = [{ name: "read", source: "builtin" }, { name: "bash", source: "builtin" }];
      const baseEffective = bound === undefined ? catalog.map((entry) => entry.name) : bound.allow.filter((name) => catalog.some((entry) => entry.name === name));
      const extraEffective = existsSync(${JSON.stringify(join(dir, "progressive-mcp"))}) ? ["tool_search"] : [];
      send({ jsonrpc: "2.0", id: message.id, result: {
        policy: bound === undefined ? { mode: "legacy" } : { mode: "allow", allow: bound.allow, servers },
        catalog,
        effective: [...baseEffective, ...extraEffective],
      } });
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
    else if (message.method === "session/history" && existsSync(structuredScenario)) {
      appendFileSync(new URL("history.log", import.meta.url), "read\\n");
      send({ jsonrpc: "2.0", id: message.id, result: { entries: [
        { role: "user", text: structuredPrompt },
        { role: "assistant", text: JSON.stringify({ answer: "from history" }) },
      ] } });
    }
    else if (message.method === "session/prompt") {
      appendFileSync(${JSON.stringify(join(dir, "prompts.log"))}, JSON.stringify(message.params) + "\\n");
      if (message.params.prompt[0].text.startsWith("fail-native")) {
        if (existsSync(${JSON.stringify(join(dir, "hold-native"))})) {
          while (!existsSync(${JSON.stringify(join(dir, "release"))})) await Bun.sleep(10);
        }
        const turnId = message.params._meta["minimax-code/turnId"];
        const reason = readFileSync(${JSON.stringify(join(dir, "failure-reason"))}, "utf8");
        if (message.params.prompt[0].text.includes("tools")) {
          const update = (sessionUpdate, toolCallId) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "fake-1", update: { sessionUpdate, toolCallId, ...(sessionUpdate === "tool_call" ? { title: "Read", kind: "read", status: "pending" } : { status: "completed" }) } } });
          update("tool_call", "c1");
          update("tool_call_update", "c1");
        }
        send({ jsonrpc: "2.0", id: message.id, error: {
          code: -32603, message: "Raw RPC details", data: { code: "turn_failed", turnId, reason },
        } });
        continue;
      }
      if (message.params.prompt[0].text.startsWith("detach")) {
        detachedTurnId = message.params._meta["minimax-code/turnId"];
        send({ jsonrpc: "2.0", id: message.id, error: {
          code: -32603, message: "Lost stream", data: { code: "turn_detached", turnId: detachedTurnId },
        } });
        continue;
      }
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
        structuredPrompt = message.params.prompt[0].text;
        const errorPayload =
          scenario.error && scenario.bindTurnId && scenario.error.data && typeof scenario.error.data === "object"
            ? { ...scenario.error, data: { ...scenario.error.data, turnId: message.params._meta?.["minimax-code/turnId"] } }
            : scenario.error;
        const result = errorPayload
          ? { jsonrpc: "2.0", id: message.id, error: errorPayload }
          : { jsonrpc: "2.0", id: message.id, result: { stopReason: scenario.stopReason ?? "end_turn" } };
        const frames = [...scenario.updates.map(args => update(...args)), result];
        const wire = frames.map(frame => JSON.stringify(frame) + "\\n").join("");
        process.stdout.write(wire.slice(0, 27));
        process.stdout.write(wire.slice(27));
        continue;
      }
      if (existsSync(${JSON.stringify(join(dir, "foreign-turn"))})) { send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "Internal error: MiniMax Code refused the prompt (local_session_busy): Session already has an active Turn.", data: { code: "local_session_busy", retryable: false } } }); continue; }
      if (active !== undefined) { send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "Invalid params: A prompt is already active for this session." } }); continue; }
      if (message.params.prompt[0].text === "die") process.exit(3);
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
        send({ jsonrpc: "2.0", id: "perm-1", method: "session/request_permission", params: { sessionId: "fake-1", toolCall: { toolCallId: "c9", title: "Bash" }, options: existsSync(${JSON.stringify(join(dir, "only-always"))}) ? options.slice(0, 2) : options } });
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
  model?: string;
  effort?: string;
  ncode?: NcodeSessionOptions;
}): Promise<NcodeSessionControl> {
  dir = await tempDir("ncode-fake");
  if (options?.steer === true) await writeFile(join(dir, "steer"), "");
  for (const file of options?.files ?? []) await writeFile(join(dir, file), "");
  const binary = join(dir, "ncode");
  await writeFile(binary, FAKE_NCODE);
  await chmod(binary, 0o755);
  return ncodeControl({
    mode: "full",
    harness: harnessId("ncode-fake"),
    binary,
    ...(options?.permissions === undefined ? {} : { permissions: options.permissions }),
    ...(options?.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs }),
    ...(options?.cancelGraceMs === undefined ? {} : { cancelGraceMs: options.cancelGraceMs }),
    ...(options?.turnTimeoutMs === undefined ? {} : { turnTimeoutMs: options.turnTimeoutMs }),
    ...(options?.model === undefined ? {} : { model: options.model }),
    ...(options?.effort === undefined ? {} : { effort: options.effort }),
    ...(options?.ncode === undefined ? {} : { ncode: options.ncode }),
  });
}

test("Ncode recovers the same detached turn before sending the queued prompt", async () => {
  control = await fakeControl({ files: ["turn-result"] });
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const ask = control.ask(session, { prompt: promptFromText("detach"), schema: z.object({ word: z.string() }) });
  const resultLog = join(dir, "result.log");
  for (let tries = 0; !existsSync(resultLog) && tries < 100; tries++) await Bun.sleep(20);
  const next = await control.send(session, { prompt: promptFromText("next") });
  expect(next.status).toBe("queued");
  const promptLog = join(dir, "prompts.log");
  const [first] = (await readFile(promptLog, "utf8")).trim().split("\n");
  const [lookup] = (await readFile(resultLog, "utf8")).trim().split("\n");
  expect(JSON.parse(lookup!).turnId).toBe(JSON.parse(first!)._meta["minimax-code/turnId"]);
  const turns = control.life(session);
  await writeFile(join(dir, "release"), "");
  expect((await ask).value).toEqual({ word: "recovered" });
  for await (const event of turns) {
    if (event.kind === "turn-ended" && event.turn === next.turn) break;
  }
  expect((await readFile(promptLog, "utf8")).trim().split("\n")).toHaveLength(2);
});

test.each(["fail-native", "detach"])("Ncode %s failure reaches the journal through ACP", async (prompt) => {
  control = await fakeControl({ files: ["turn-result"] });
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  const instance = ncode({ id: "ncode-fake" }).instance;
  host.use(sessions({ harnesses: [{ instance, control }], sandbox: openBoxes() }));
  const reason = "terminated: Response body length does not match content-length header";
  try {
    await writeFile(join(dir, "failure-reason"), reason);
    await host.serve();
    const { session, ref } = await host.call(actionName("session.start"), {
      harness: "ncode-fake", cwd: dir, prompt: "",
    }) as { session: string; ref: string };
    const { handle } = await host.call(actionName("session.turn-send"), { session, message: prompt }) as { handle: object };
    if (prompt === "detach") {
      await eventually(() => existsSync(join(dir, "result.log")));
      expect((await host.records.read()).some((row) => row.type === "session.turn-ended")).toBe(false);
      await writeFile(join(dir, "release"), "");
    }
    expect(await host.call(actionName("session.turn-wait"), { ...handle, timeoutMs: 5000 }))
      .toEqual({ status: "ended", how: "failed", diagnostic: reason, failure: { kind: "harness", code: "turn_failed", delivery: "delivered" } });
    await expect(host.call(actionName("session.ask"), {
      session, prompt, schema: { type: "string" },
    })).rejects.toThrow(reason);
    await eventually(async () => (await host.records.read()).filter((row) => row.type === "session.turn-ended").length === 2);
    const records = await host.records.read();
    expect(records.filter((row) => row.type === "session.turn-ended").map((row) => row.data))
      .toEqual([1, 2].map((turn) => ({
        session: ref,
        turn,
        how: "failed",
        diagnostic: reason,
        failure: { kind: "harness", code: "turn_failed", delivery: "delivered" },
        manifest: expect.any(String),
      })));
    expect(records.filter((row) => row.type === "session.turn-result").map((row) => row.data))
      .toEqual([{ session: ref, turn: 1, how: "failed", diagnostic: reason, failure: { kind: "harness", code: "turn_failed", delivery: "delivered" } }]);
  } finally {
    await host.close();
    await home.cleanup();
  }
});

test("structured Ncode ask keeps final message deltas together without consulting history", async () => {
  control = await fakeControl();
  await writeFile(join(dir, "structured-scenario"), JSON.stringify({
    updates: [
      ['```json\n{"answer":"intermediate"}\n```', "early"],
      ["", null, "tool_call"],
      ["thinking", "final", "agent_thought_chunk"],
      ['{"answer":"', "final"],
      ["straggler", "early"],
      ["wrong session", "alien", "agent_message_chunk", "other"],
      ["service text", "service", "agent_message_chunk", "fake-1", { informational: true }],
      ['ok"}', "final"],
    ],
  }));
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const ended = firstTurnEnded(control.life(session));
  const result = await control.ask(session, { prompt: promptFromText("ask"), schema: z.object({ answer: z.string() }) });
  expect(result.value).toEqual({ answer: "ok" });
  expect((await ended).find((event) => event.kind === "turn-ended")).not.toHaveProperty("answer");
  expect(existsSync(join(dir, "history.log"))).toBe(false);
});

test("structured Ncode ask rejects the ACP schema mismatch even with a valid persisted answer", async () => {
  control = await fakeControl();
  await writeFile(join(dir, "structured-scenario"), JSON.stringify({
    updates: [['{"answer":42,"privateKey":"sensitive synthetic value"}', "final"]],
  }));
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const schema = z.object({ answer: z.string() });
  const error: unknown = await control.ask(session, { prompt: promptFromText("ask"), schema })
    .catch((failure: unknown) => failure);
  expect(String(error)).toMatch(/invalid_type at depth 1; ACP json \(object\), \d+ chars, 1 text chunks, 1 named messages/);
  expect(String(error)).not.toMatch(/sensitive synthetic value|privateKey|history/);
  expect(existsSync(join(dir, "history.log"))).toBe(false);
});

for (const [boundary, update] of [
  ["a new thought", ["thinking", "final", "agent_thought_chunk"]],
  ["a tool call", ["", null, "tool_call"]],
] as const) {
  test("structured Ncode ask discards intermediate text after " + boundary, async () => {
    control = await fakeControl();
    await writeFile(join(dir, "structured-scenario"), JSON.stringify({
      updates: [['{"answer":"intermediate"}', "early"], update],
    }));
    const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
    await expect(control.ask(session, { prompt: promptFromText("ask"), schema: z.object({ answer: z.string() }) }))
      .rejects.toThrow(/invalid_type at root; ACP empty \(undefined\), 0 chars/);
    expect(existsSync(join(dir, "history.log"))).toBe(false);
  });
}

test("structured Ncode ask rejects a token limit even with schema-valid text", async () => {
  control = await fakeControl();
  await writeFile(join(dir, "structured-scenario"), JSON.stringify({
    updates: [['{"answer":"ok"}', "final"]],
    stopReason: "max_tokens",
  }));
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await expect(control.ask(session, { prompt: promptFromText("ask"), schema: z.object({ answer: z.string() }) }))
    .rejects.toThrow(/max_tokens/);
  expect(existsSync(join(dir, "history.log"))).toBe(false);
});

test.each([
  [{ stopReason: "max_tokens" }, "ACP stopped the turn: max_tokens", { kind: "context-limit", code: "max_tokens", delivery: "delivered" }],
  // An answer naming no recognized stop reason, and a bare JSON-RPC error answer, settle nothing
  // a caller can trust: their delivery is left unsaid.
  [{ stopReason: "invalid fixture" }, "ACP returned no recognized stop reason", { kind: "harness", code: "unknown" }],
  [{ error: { code: -32603, message: "private fixture payload" } }, "ACP rejected the prompt (RPC code -32603)", { kind: "harness", code: "acp:-32603" }],
])("a failed Ncode turn exposes only a safe diagnostic (%p)", async (response, diagnostic, failure) => {
  control = await fakeControl();
  await writeFile(join(dir, "structured-scenario"), JSON.stringify({
    ...response, updates: [["partial answer", "partial"]],
  }));
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const ended = firstTurnEnded(control.life(session));
  await control.send(session, "run a turn");
  expect((await ended).at(-1)).toEqual({
    kind: "turn-ended", turn: 1, at: expect.any(Number), outcome: "failed", diagnostic, failure,
  });
});

test("a tool-bearing turn Ncode settled as terminal_empty is delivered and the queued turn runs next", async () => {
  control = await fakeControl({ files: ["turn-result"] });
  await writeFile(join(dir, "failure-reason"), "terminal_empty");
  // Turn 1 stays open until the test lets Ncode answer it, so turn 2 arrives while it runs.
  await writeFile(join(dir, "hold-native"), "");
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const turns = control.life(session);

  // Turn 1 called a tool and Ncode then settled the turn itself: `turn_failed` / `terminal_empty`.
  const one = await control.send(session, "fail-native tools");
  expect(one.status).toBe("started");
  expect(one.turn).toBe(1);

  // Turn 2 goes in on the same session while turn 1 is still running: Ncode queues it behind the
  // running turn, and nothing has to drain that queue by hand.
  const two = await control.send(session, "run a turn");
  expect(two.status).toBe("queued");
  expect(two.turn).toBe(2);

  // Let turn 1's own answer through; both turns then end in order on the one stream.
  await writeFile(join(dir, "release"), "");
  const seen: LifeEvent[] = [];
  for await (const event of turns) {
    seen.push(event);
    if (event.kind === "turn-ended" && event.turn === 2) break;
  }
  const ends = seen.flatMap((event, at) => (event.kind === "turn-ended" ? [{ event, at }] : []));
  expect(ends.map(({ event }) => event.turn)).toEqual([1, 2]);
  const firstEnd = ends[0]!;
  expect(seen.slice(0, firstEnd.at + 1).some((event) => event.kind === "tool-call")).toBe(true);
  expect(firstEnd.event).toEqual({
    kind: "turn-ended",
    turn: 1,
    at: expect.any(Number),
    outcome: "failed",
    diagnostic: "terminal_empty",
    // Settled by Ncode's own protocol answer: delivered, so nothing is left to reconcile.
    failure: { kind: "harness", code: "turn_failed", delivery: "delivered" },
  });
  // Turn 2 began only after turn 1 had ended, and ended of itself.
  expect(seen.slice(firstEnd.at + 1).some((event) => event.kind === "turn-started" && event.turn === 2)).toBe(true);
  expect(seen.at(-1)).toMatchObject({ kind: "turn-ended", turn: 2, outcome: "completed" });
  // One session throughout, and both prompts reached Ncode.
  expect((await readFile(join(dir, "sessions.log"), "utf8")).trim().split("\n")).toHaveLength(1);
  expect((await readFile(join(dir, "prompts.log"), "utf8")).trim().split("\n")).toHaveLength(2);
});

test("a turn Ncode ran out of time on is never stamped delivered", async () => {
  control = await fakeControl({ turnTimeoutMs: 150, callTimeoutMs: 150, cancelGraceMs: 150 });
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const ended = firstTurnEnded(control.life(session));
  await control.send(session, "hang");
  const end = (await ended).at(-1);
  expect(end).toMatchObject({
    kind: "turn-ended",
    turn: 1,
    outcome: "failed",
    failure: { kind: "harness", code: "timeout" },
  });
  // Nobody can say what became of a turn that was cut off, so its delivery is left unsaid.
  expect(end?.kind === "turn-ended" ? end.failure?.delivery : "no-turn").toBeUndefined();
});

/** The turn-ended event of turn 1 on a fresh stream. */
async function collectFirstTurnEnd(session: SessionId): Promise<Extract<LifeEvent, { kind: "turn-ended" }>> {
  for await (const event of control!.life(session)) {
    if (event.kind === "turn-ended") return event;
  }
  throw new Error("the stream ended before the turn did");
}

test.each([
  ["failed", "failure-reason", "terminal_empty", "terminal_empty", "turn_failed"],
  ["aborted", "abort-turn", undefined, "Ncode recorded the turn as aborted", "aborted"],
  ["missing_answer", "answerless", undefined, "Ncode recorded no final answer", "missing_answer"],
] as const)("Ncode recovery %s settles the turn as delivered", async (_kase, marker, reason, diagnostic, code) => {
  control = await fakeControl({ files: ["turn-result"] });
  if (reason !== undefined) await writeFile(join(dir, "failure-reason"), reason);
  if (marker !== "failure-reason") await writeFile(join(dir, marker), "");
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const ended = collectFirstTurnEnd(session);
  await control.send(session, "detach");
  await writeFile(join(dir, "release"), "");
  expect(await ended).toMatchObject({
    kind: "turn-ended",
    turn: 1,
    outcome: "failed",
    diagnostic,
    // Ncode's own record of this turn settled it: the turn ran and it is over.
    failure: { kind: "harness", code, delivery: "delivered" },
  });
});

test.each([
  ["failed", "failure-reason", "terminal_empty"],
  ["aborted", "abort-turn", undefined],
] as const)("a turn Ncode records as %s after this side timed out is a timeout, never delivered", async (_kase, marker, reason) => {
  control = await fakeControl({ files: ["turn-result"], turnTimeoutMs: 100, cancelGraceMs: 5000 });
  if (reason !== undefined) await writeFile(join(dir, "failure-reason"), reason);
  if (marker !== "failure-reason") await writeFile(join(dir, marker), "");
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const ended = collectFirstTurnEnd(session);
  await control.send(session, "detach");
  // The turn runs past its time here; the record is only asked for after this side gave up on it.
  await Bun.sleep(300);
  await writeFile(join(dir, "release"), "");
  const end = await ended;
  expect(end).toMatchObject({
    kind: "turn-ended",
    turn: 1,
    outcome: "failed",
    diagnostic: "The turn timed out",
    failure: { kind: "harness", code: "timeout" },
  });
  expect(end.failure?.delivery).toBeUndefined();
});

test("a turn Ncode reports failed after this side timed out is a timeout, never delivered", async () => {
  control = await fakeControl({ files: ["turn-result"], turnTimeoutMs: 100, cancelGraceMs: 5000 });
  await writeFile(join(dir, "failure-reason"), "terminal_empty");
  await writeFile(join(dir, "hold-native"), "");
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const ended = collectFirstTurnEnd(session);
  await control.send(session, "fail-native tools");
  // The prompt goes unanswered until this side gave up on the turn.
  await Bun.sleep(300);
  await writeFile(join(dir, "release"), "");
  const end = await ended;
  expect(end).toMatchObject({
    kind: "turn-ended",
    turn: 1,
    outcome: "failed",
    diagnostic: "The turn timed out",
    failure: { kind: "harness", code: "timeout" },
  });
  expect(end.failure?.delivery).toBeUndefined();
});

test.each([
  [{ error: { code: -32603, message: "Internal error" } }, "ACP rejected the prompt (RPC code -32603)", undefined],
  [{ stopReason: "cancelled" }, "ACP stopped the turn: cancelled", "delivered" as const],
])("Ncode subscription exhausted informational chunk marks failed turn (%p) as quota", async (response, diagnostic, delivery) => {
  control = await fakeControl();
  await writeFile(join(dir, "structured-scenario"), JSON.stringify({
    ...response,
    updates: [
      ["Subscription exhausted", "svc-1", "agent_message_chunk", "fake-1", { informational: true, subscriptionStatus: "exhausted" }],
    ],
  }));
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const ended = firstTurnEnded(control.life(session));
  await control.send(session, "run a turn");
  expect((await ended).at(-1)).toEqual({
    kind: "turn-ended",
    turn: 1,
    at: expect.any(Number),
    outcome: "failed",
    diagnostic,
    // Only the answer naming the terminal stop reason was settled by the agent itself.
    failure: {
      kind: "quota",
      code: "subscription_exhausted",
      limit: {
        class: "quota",
        scope: "account",
        observedAtMs: expect.any(Number),
        confidence: "verified",
        source: "provider:subscription",
      },
      ...(delivery === undefined ? {} : { delivery }),
    },
  });
});

test("Ncode subscription recovered clears the exhausted flag for subsequent failed turns", async () => {
  control = await fakeControl();
  await writeFile(join(dir, "structured-scenario"), JSON.stringify({
    updates: [
      ["Subscription exhausted", "svc-1", "agent_message_chunk", "fake-1", { informational: true, subscriptionStatus: "exhausted" }],
      ["Subscription recovered", "svc-2", "agent_message_chunk", "fake-1", { informational: true, subscriptionStatus: "recovered" }],
    ],
    error: { code: -32603, message: "Internal error" },
  }));
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const firstEnded = firstTurnEnded(control.life(session));
  await control.send(session, "first");
  expect((await firstEnded).at(-1)).toEqual({
    kind: "turn-ended",
    turn: 1,
    at: expect.any(Number),
    outcome: "failed",
    diagnostic: "ACP rejected the prompt (RPC code -32603)",
    failure: { kind: "harness", code: "acp:-32603" },
  });

  await writeFile(join(dir, "structured-scenario"), JSON.stringify({
    updates: [
      ["Subscription exhausted", "svc-3", "agent_message_chunk", "fake-1", { informational: true, subscriptionStatus: "exhausted" }],
    ],
    stopReason: "cancelled",
  }));
  const secondEnded = firstTurnEnded(control.life(session));
  await control.send(session, "second");
  expect((await secondEnded).at(-1)).toMatchObject({
    kind: "turn-ended",
    turn: 2,
    outcome: "failed",
    failure: {
      kind: "quota",
      code: "subscription_exhausted",
      delivery: "delivered",
      limit: {
        class: "quota",
        scope: "account",
        observedAtMs: expect.any(Number),
        confidence: "verified",
        source: "provider:subscription",
      },
    },
  });

  await writeFile(join(dir, "structured-scenario"), JSON.stringify({
    updates: [],
    error: { code: -32603, message: "Internal error" },
  }));
  const thirdEnded = firstTurnEnded(control.life(session));
  await control.send(session, "third");
  expect((await thirdEnded).at(-1)).toMatchObject({
    kind: "turn-ended",
    turn: 3,
    outcome: "failed",
    failure: { kind: "harness", code: "acp:-32603" },
  });
});

test("Ncode ACP -32000 (ACP_AUTH_REQUIRED) emits auth failure even if subscription was exhausted", async () => {
  control = await fakeControl();
  await writeFile(join(dir, "structured-scenario"), JSON.stringify({
    updates: [
      ["Subscription exhausted", "svc-1", "agent_message_chunk", "fake-1", { informational: true, subscriptionStatus: "exhausted" }],
    ],
    error: { code: -32000, message: "Authentication required" },
  }));
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const ended = firstTurnEnded(control.life(session));
  await control.send(session, "run a turn");
  expect((await ended).at(-1)).toEqual({
    kind: "turn-ended",
    turn: 1,
    at: expect.any(Number),
    outcome: "failed",
    diagnostic: "ACP rejected the prompt (RPC code -32000)",
    failure: { kind: "auth", code: "acp:-32000" },
  });
});

test("subscription exhausted nextRetryAtMs propagates retryAfterMs and verified resetAtMs and structured auth errors are never masked", async () => {
  control = await fakeControl();
  const futureAt = Date.now() + 30_000;
  await writeFile(
    join(dir, "structured-scenario"),
    JSON.stringify({
      updates: [
        [
          "Subscription exhausted",
          "svc-1",
          "agent_message_chunk",
          "fake-1",
          { informational: true, subscriptionStatus: "exhausted", nextRetryAtMs: futureAt },
        ],
      ],
      error: { code: -32603, message: "Internal error" },
    }),
  );
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const ended = async () => {
    for await (const event of control!.life(session)) {
      if (event.kind === "turn-ended") return event;
    }
    throw new Error("no turn-ended");
  };
  const firstWait = ended();
  await control.send(session, "one");
  const first = await firstWait;
  expect(first.failure?.kind).toBe("quota");
  expect(first.failure?.code).toBe("subscription_exhausted");
  expect(first.failure?.retryAfterMs).toBeGreaterThan(0);
  expect(first.failure?.retryAfterMs).toBeLessThanOrEqual(30_000);
  expect(first.failure?.limit).toMatchObject({
    class: "quota",
    scope: "account",
    resetAtMs: futureAt,
    confidence: "verified",
    source: "provider:subscription",
  });

  await writeFile(
    join(dir, "structured-scenario"),
    JSON.stringify({
      updates: [
        [
          "Subscription exhausted",
          "svc-2",
          "agent_message_chunk",
          "fake-1",
          { informational: true, subscriptionStatus: "exhausted" },
        ],
      ],
      error: { code: -32603, message: "Auth expired", data: { code: "INTERACTIVE_AUTH_REQUIRED", retryable: false } },
    }),
  );
  const secondWait = ended();
  await control.send(session, "two");
  const second = await secondWait;
  expect(second.failure).toEqual({ kind: "auth", code: "INTERACTIVE_AUTH_REQUIRED" });

  await writeFile(
    join(dir, "structured-scenario"),
    JSON.stringify({
      updates: [],
      error: { code: -32603, message: "Busy", data: { code: "SESSION_BUSY", retryable: true } },
    }),
  );
  const thirdWait = ended();
  await control.send(session, "three");
  const third = await thirdWait;
  expect(third.failure).toEqual({ kind: "overloaded", code: "SESSION_BUSY" });
});

test("Ncode structured usage_limit and subscription_exhausted RPC errors classify as account quota without informational chunks", async () => {
  control = await fakeControl();
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const ended = async () => {
    for await (const event of control!.life(session)) {
      if (event.kind === "turn-ended") return event;
    }
    throw new Error("no turn-ended");
  };

  const resetAtMs = Date.now() + 120_000;
  await writeFile(
    join(dir, "structured-scenario"),
    JSON.stringify({
      updates: [],
      error: { code: -32603, message: "Usage limit reached", data: { code: "usage_limit", resetAtMs } },
    }),
  );
  const w1 = ended();
  await control.send(session, "one");
  const r1 = await w1;
  expect(r1.failure).toMatchObject({
    kind: "quota",
    code: "usage_limit",
    limit: {
      class: "quota",
      scope: "account",
      resetAtMs,
      confidence: "verified",
      source: "provider:subscription",
    },
  });
  expect(r1.failure?.retryAfterMs).toBeGreaterThan(0);
  expect(r1.failure?.retryAfterMs).toBeLessThanOrEqual(120_000);

  // An earlier untimed exhausted chunk must not erase resetAtMs carried by the structured RPC error.
  const nextRetryAtMs = Date.now() + 90_000;
  await writeFile(
    join(dir, "structured-scenario"),
    JSON.stringify({
      updates: [
        ["Subscription exhausted", "svc-1", "agent_message_chunk", "fake-1", { informational: true, subscriptionStatus: "exhausted" }],
      ],
      error: { code: -32603, message: "Subscription exhausted", data: { code: "subscription_exhausted", nextRetryAtMs } },
    }),
  );
  const w2 = ended();
  await control.send(session, "two");
  const r2 = await w2;
  expect(r2.failure).toMatchObject({
    kind: "quota",
    code: "subscription_exhausted",
    limit: {
      class: "quota",
      scope: "account",
      resetAtMs: nextRetryAtMs,
      confidence: "verified",
      source: "provider:subscription",
    },
  });

  // retryAfterMs alone on a structured quota payload establishes a timed quota reset.
  await writeFile(
    join(dir, "structured-scenario"),
    JSON.stringify({
      updates: [],
      error: { code: -32603, message: "Usage limit", data: { code: "usage_limit", retryAfterMs: 45_000 } },
    }),
  );
  const w3 = ended();
  await control.send(session, "three");
  const r3 = await w3;
  expect(r3.failure).toMatchObject({
    kind: "quota",
    code: "usage_limit",
    retryAfterMs: 45_000,
    limit: {
      class: "quota",
      scope: "account",
      confidence: "verified",
      source: "provider:subscription",
    },
  });
  expect(r3.failure?.limit?.resetAtMs).toBe((r3.failure?.limit?.observedAtMs ?? 0) + 45_000);

  // Untimed structured usage_limit emits verified account quota without a guessed reset.
  await writeFile(
    join(dir, "structured-scenario"),
    JSON.stringify({
      updates: [],
      error: { code: -32603, message: "Usage limit", data: { code: "usage_limit" } },
    }),
  );
  const w4 = ended();
  await control.send(session, "four");
  const r4 = await w4;
  expect(r4.failure).toEqual({
    kind: "quota",
    code: "usage_limit",
    limit: {
      class: "quota",
      scope: "account",
      observedAtMs: expect.any(Number),
      confidence: "verified",
      source: "provider:subscription",
    },
  });

  // ACP_AUTH_REQUIRED (-32000) still overrides even a structured usage_limit payload.
  await writeFile(
    join(dir, "structured-scenario"),
    JSON.stringify({
      updates: [],
      error: { code: -32000, message: "Authentication required", data: { code: "usage_limit", resetAtMs } },
    }),
  );
  const w5 = ended();
  await control.send(session, "five");
  const r5 = await w5;
  expect(r5.failure).toEqual({ kind: "auth", code: "acp:-32000" });
});

test("Ncode active-turn usage_limit carrying native turnId settles as delivered account quota", async () => {
  control = await fakeControl({ files: ["turn-result"] });
  const { session } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const ended = async () => {
    for await (const event of control!.life(session)) {
      if (event.kind === "turn-ended") return event;
    }
    throw new Error("no turn-ended");
  };

  const activeResetAtMs = Date.now() + 75_000;
  await writeFile(
    join(dir, "structured-scenario"),
    JSON.stringify({
      bindTurnId: true,
      updates: [],
      error: {
        code: -32603,
        message: "Usage limit reached",
        data: {
          code: "usage_limit",
          reason: "usage_limit",
          retryable: false,
          resetAtMs: activeResetAtMs,
          retryAfterMs: 75_000,
        },
      },
    }),
  );
  const wait = ended();
  await control.send(session, "active-usage-limit");
  const res = await wait;
  expect(res.failure).toMatchObject({
    kind: "quota",
    code: "usage_limit",
    delivery: "delivered",
    retryAfterMs: 75_000,
    limit: {
      class: "quota",
      scope: "account",
      resetAtMs: activeResetAtMs,
      confidence: "verified",
      source: "provider:subscription",
    },
  });
});

const ISOLATED_ARGV = ["acp", "--no-builtin-tools", "--session-mcp-only", "--profile", "default"];
const TOOL_HELP = "Options:\n  --no-builtin-tools    Disable native tools\n  --session-mcp-only    Use the client's MCP servers\n";

test("the registry advertises isolation only for an ncode executable with both ACP flags", async () => {
  control = await fakeControl();
  const binary = join(dir, "ncode");
  const kinds = new HarnessKindRegistry();
  kinds.register(ncodeKind);
  expect(ncodeKind.capabilities.control.tools.niwaOnly).toMatchObject({ supported: true, status: "admitted" });
  expect(ncodeKind.capabilities.control.tools.allow).toMatchObject({ supported: true, status: "admitted" });

  const installations = new HarnessInstanceRegistry(kinds);
  for (const [harness, help, supported] of [
    ["old-fork", "", false],
    ["one-flag", "  --no-builtin-tools\n  mention --session-mcp-only in a description\n", false],
    ["new-fork", TOOL_HELP, true],
  ] as const) {
    await writeFile(join(dir, "tool-help"), help);
    const bound = ncodeKind.bind({ id: harness, control: { binary } });
    installations.register(bound);
    expect(installations.resolve(harness).sides.control?.tools).toEqual({ niwaOnly: supported, allow: true });
    if (!supported) {
      await expect(bound.control!.start({ prompt: promptFromText(""), cwd: dir, tools: "niwa-only" }))
        .rejects.toMatchObject({ code: "Unsupported" });
      await expect(bound.control!.resume(sessionId(harnessId(harness), "fake-1"), { cwd: dir, tools: "niwa-only" }))
        .rejects.toMatchObject({ code: "Unsupported" });
    }
  }
  expect(existsSync(join(dir, "argv.log"))).toBe(false);
});

test("Ncode cold attachment requires a successful idle check and never submits a prompt", async () => {
  control = await fakeControl({ files: ["foreign-turn"] });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await expect(control.attachIdle!(id, { cwd: dir })).rejects.toThrow("already has a process");
  await control.stop(id);
  await rm(join(dir, "cancel.log"), { force: true });
  await rm(join(dir, "config.log"), { force: true });
  await expect(control.attachIdle!(id, { cwd: dir })).rejects.toThrow("confirmed idle");
  expect(await control.state(id)).toBe("unknown");
  expect(existsSync(join(dir, "cancel.log"))).toBe(false);
  expect(existsSync(join(dir, "config.log"))).toBe(false);

  await rm(join(dir, "foreign-turn"));
  await writeFile(join(dir, "status-error"), "");
  await expect(control.attachIdle!(id, { cwd: dir })).rejects.toThrow("Method not found");
  expect(await control.state(id)).toBe("unknown");

  await rm(join(dir, "status-error"));
  await control.attachIdle!(id, { cwd: dir });
  expect(await control.state(id)).toBe("idle");
  expect((await sessionRequestsOf()).slice(1).map((params) => params.sessionId)).toEqual([id.native, id.native, id.native]);
});

test("an isolated ncode starts and cold-resumes with both gates and the supplied MCP servers", async () => {
  control = await fakeControl();
  await writeFile(join(dir, "tool-help"), TOOL_HELP);
  const servers = [{ name: "niwa", command: "bun", args: ["mcp"], env: {} }];
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir, tools: "niwa-only", servers });
  await control.resume(id);
  await expect(control.resume(id, { tools: "all" })).rejects.toMatchObject({ code: "Unsupported" });
  await control.stop(id);
  await control.resume(id, { cwd: dir, tools: "niwa-only", servers });
  expect(await argvOf()).toEqual([ISOLATED_ARGV, ISOLATED_ARGV]);
  const sess = await sessionRequestsOf();
  expect(sess[0]?.mcpServers).toMatchObject(servers.map(({ name, command, args }) => ({ name, command, args })));
  expect(sess[1]?.mcpServers).toMatchObject(servers.map(({ name, command, args }) => ({ name, command, args })));
  await control.stop(id);
  await writeFile(join(dir, "tool-help"), "");
  await expect(control.resume(id, { cwd: dir, tools: "niwa-only" })).rejects.toMatchObject({ code: "Unsupported" });
  expect(await argvOf()).toHaveLength(2);
});

test("an ncode start with a tool allowance sends the policy in the session _meta", async () => {
  control = await fakeControl({ files: ["tools-method"] });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir, tools: { allow: ["read", "bash"] } });
  const meta = (await sessionRequestsOf())[0]?._meta as Record<string, unknown>;
  expect(meta).toMatchObject({
    "minimax-code/permissionMode": "bypassPermissions",
    "minimax-code/toolPolicy": { allow: ["read", "bash"] },
  });
  const second = await control.start({ prompt: promptFromText(""), cwd: dir, tools: { allow: [] } });
  expect(((await sessionRequestsOf())[1]?._meta as Record<string, unknown>)["minimax-code/toolPolicy"]).toEqual({ allow: [] });
  await control.stop(second.session);
  await control.stop(id);
});

test("progressive MCP disclosure (tool_search) is permitted when session MCP servers are supplied, and refused without them", async () => {
  control = await fakeControl({ files: ["tools-method", "progressive-mcp"] });
  const servers = [{ name: "niwa", command: "bun", args: ["mcp"], env: {} }];
  const { session: id } = await control.start({
    prompt: promptFromText(""),
    cwd: dir,
    tools: { allow: ["read"] },
    servers,
  });
  expect((await control.toolsOf(id)).effective).toEqual(["read", "tool_search"]);
  await control.stop(id);

  // Without session MCP servers, unexpected tool_search in effective still fails closed.
  await expect(
    control.start({ prompt: promptFromText(""), cwd: dir, tools: { allow: ["read"] } }),
  ).rejects.toMatchObject({
    code: "Unavailable",
    message: expect.stringContaining("did not hold the session to its tool policy"),
  });
});

test("a cold resume that names no mode re-sends the session's own tool policy", async () => {
  control = await fakeControl({ files: ["tools-method"] });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir, tools: { allow: ["read", "bash"] } });
  await control.stop(id);
  await control.resume(id, { cwd: dir });
  const sess = await sessionRequestsOf();
  expect(sess[1]?.["sessionId"]).toBe("fake-1");
  expect((sess[1]?._meta as Record<string, unknown>)["minimax-code/toolPolicy"]).toEqual({ allow: ["read", "bash"] });
});

test("a cold resume re-binds an explicitly named tool policy on session/load", async () => {
  control = await fakeControl({ files: ["tools-method"] });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir, tools: { allow: ["read"] } });
  await control.stop(id);
  await control.resume(id, { cwd: dir, tools: { allow: ["read"] } });
  const sess = await sessionRequestsOf();
  expect(sess[1]?.["sessionId"]).toBe("fake-1");
  expect((sess[1]?._meta as Record<string, unknown>)["minimax-code/toolPolicy"]).toEqual({ allow: ["read"] });
});

test("a warm resume cannot change the tool mode of a running ncode process", async () => {
  control = await fakeControl({ files: ["tools-method"] });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir, tools: { allow: ["read", "bash"] } });
  await control.resume(id, { tools: { allow: ["bash", "read"] } });
  await expect(control.resume(id, { tools: { allow: ["read"] } })).rejects.toMatchObject({ code: "Unsupported" });
  await expect(control.resume(id, { tools: { allow: ["read", "bash", "grep"] } })).rejects.toMatchObject({ code: "Unsupported" });
  await expect(control.resume(id, { tools: "all" })).rejects.toMatchObject({ code: "Unsupported" });
  await expect(control.resume(id, { tools: "niwa-only" })).rejects.toMatchObject({ code: "Unsupported" });
  await control.stop(id);
});

test("ncode's own tool listing answers through mcode/session/tools", async () => {
  control = await fakeControl({ files: ["tools-method"] });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir, tools: { allow: ["read"] } });
  const tools = await control.toolsOf(id);
  expect(tools.policy).toEqual({ mode: "allow", allow: ["read"], servers: [] });
  expect(tools.catalog).toEqual([
    { name: "read", source: "builtin" },
    { name: "bash", source: "builtin" },
  ]);
  expect(tools.effective).toEqual(["read"]);
  expect(await readFile(join(dir, "tools.log"), "utf8")).toContain("fake-1");
  await control.stop(id);
});

test("a start fails when the agent does not hold the session to its tool policy", async () => {
  control = await fakeControl({ files: ["tools-method", "ignore-policy"] });
  await expect(
    control.start({ prompt: promptFromText(""), cwd: dir, tools: { allow: ["read"] } }),
  ).rejects.toMatchObject({
    code: "Unavailable",
    message: expect.stringContaining("did not hold the session to its tool policy"),
  });
});

test("a cold resume cannot change the exact tool mode a session was started with", async () => {
  control = await fakeControl({ files: ["tools-method"] });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir, tools: { allow: ["read", "bash"] } });
  await control.stop(id);
  await expect(control.resume(id, { cwd: dir, tools: "all" })).rejects.toMatchObject({ code: "Unsupported" });
  await expect(control.resume(id, { cwd: dir, tools: { allow: ["read"] } })).rejects.toMatchObject({ code: "Unsupported" });
  await expect(control.resume(id, { cwd: dir, tools: "niwa-only" })).rejects.toMatchObject({ code: "Unsupported" });
});

test("a session asked to run plain keeps its exact tool set, and no box is asked for", async () => {
  control = await fakeControl({ files: ["tools-method"] });
  const launches: Array<string | undefined> = [];
  const unlisten = onSpawn((event) => {
    if (event.harness === harnessId("ncode-fake")) launches.push(event.sandbox);
  });
  try {
    const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir, tools: { allow: ["read"] } });
    await control.stop(id);
    await control.resume(id, { cwd: dir });
    await expect(control.resume(id, { tools: "all" })).rejects.toMatchObject({ code: "Unsupported" });
    expect(launches).toEqual([undefined, undefined]);
    const policies = (await sessionRequestsOf()).map(
      (request) => (request._meta as Record<string, unknown>)["minimax-code/toolPolicy"],
    );
    expect(policies).toEqual([{ allow: ["read"] }, { allow: ["read"] }]);
    expect((await control.toolsOf(id)).policy).toEqual({ mode: "allow", allow: ["read"], servers: [] });
    await control.stop(id);
  } finally {
    unlisten();
  }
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

test("an ncode stop looks for the MCP processes only when the session was given a server", async () => {
  control = await fakeControl();
  const { log, restore } = await psOnPath();
  try {
    const bare = await control.start({ prompt: promptFromText(""), cwd: dir });
    await control.stop(bare.session);
    expect(existsSync(log)).toBe(false);
    const served = await control.start({
      prompt: promptFromText(""), cwd: dir,
      servers: [{ name: "niwa", command: "bun", args: ["mcp"], env: {} }],
    });
    await control.stop(served.session);
    expect(await readFile(log, "utf8")).toContain("eww -ax -o pid=,command=");
  } finally {
    restore();
  }
});

test("ncode's refusal of an unknown tool name fails the start", async () => {
  control = await fakeControl({ files: ["tools-method", "refuse-tools-unknown"] });
  await expect(
    control.start({ prompt: promptFromText(""), cwd: dir, tools: { allow: ["no_such_tool"] } }),
  ).rejects.toMatchObject({
    code: "Unavailable",
    message: expect.stringContaining("unknown tool names"),
  });
});

test("the isolation probe uses the host launcher and never the session cwd or environment", async () => {
  control = await fakeControl();
  const binary = join(dir, "ncode");
  await writeFile(binary, FAKE_NCODE.replace("#!/usr/bin/env bun", `#!${process.execPath}`));
  await writeFile(join(dir, "tool-help"), TOOL_HELP);
  const workspace = join(dir, "workspace");
  await mkdir(workspace);
  const guestPath = join(workspace, "bin");
  const started = await control.start({
    prompt: promptFromText(""), cwd: workspace, tools: "niwa-only",
    env: { PATH: guestPath, NIWA_ID: "session-marker", PROBE_SENTINEL: "session-owned", NODE_OPTIONS: "--no-warnings" },
  });
  const probes = (await readFile(join(dir, "probe.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const selected = (await readFile(join(workspace, "argv.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  expect(probes).toEqual([{
    cwd: await realpath(dir),
    path: expect.not.stringContaining(guestPath), sessionEnv: false, nodeOptions: false, sentinel: false,
    ncodeTelemetry: "1", ncodeServerMode: "off",
  }]);
  expect(selected).toEqual([ISOLATED_ARGV]);
  expect(await control.state(started.session)).toBe("idle");
});

test("an all-tools ncode receives no isolation flags and cannot be warm-restricted", async () => {
  control = await fakeControl();
  await writeFile(join(dir, "tool-help"), TOOL_HELP);
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir, tools: "all" });
  await expect(control.resume(id, { tools: "niwa-only" })).rejects.toMatchObject({ code: "Unsupported" });
  await expect(control.resume(id, { tools: { allow: [] } })).rejects.toMatchObject({ code: "Unsupported" });
  await expect(control.start({ cwd: dir, prompt: promptFromText(""), tools: "niwa-only", visible: { actions: [], disabledTools: ["shell"] } }))
    .rejects.toMatchObject({ code: "Unsupported" });
  await control.stop(id);
  await control.resume(id, { cwd: dir, tools: "all" });
  expect(await argvOf()).toEqual([["acp", "--profile", "default"], ["acp", "--profile", "default"]]);
});

for (const first of ["all", "niwa-only"] as const) {
  test(`parallel cold resumes with different policies cannot share the ${first} process`, async () => {
    control = await fakeControl();
    await writeFile(join(dir, "tool-help"), TOOL_HELP);
    const id = sessionId(harnessId("ncode-fake"), "fake-1");
    const other = first === "all" ? "niwa-only" : "all";
    const results = await Promise.allSettled([
      control.resume(id, { cwd: dir, tools: first }),
      control.resume(id, { cwd: dir, tools: other }),
    ]);
    expect(results).toMatchObject([{ status: "fulfilled" }, { status: "rejected", reason: { code: "Unsupported" } }]);
    expect(await argvOf()).toEqual([first === "all" ? ["acp", "--profile", "default"] : ISOLATED_ARGV]);
  });
}

test("NCODE_OPTIONS: ptc emits --ptc / --no-ptc / neither, remembers on cold resume, and refuses live change", async () => {
  expect(ncodeKind.options).toBe(NCODE_OPTIONS);
  expect(NCODE_OPTIONS.block).toBe("ncode");
  expect(NCODE_OPTIONS.schema.safeParse({ ptc: true }).success).toBe(true);
  expect(NCODE_OPTIONS.schema.safeParse({ ptc: false }).success).toBe(true);
  expect(NCODE_OPTIONS.schema.safeParse({}).success).toBe(true);
  expect(NCODE_OPTIONS.schema.safeParse({ unknownFlag: true }).success).toBe(false);

  control = await fakeControl();
  // Omitted ptc leaves Ncode's preset/smart-PTC default alone (neither --ptc nor --no-ptc).
  const bare = await control.start({ prompt: promptFromText(""), cwd: dir });
  await expect(control.resume(bare.session, { blocks: { ncode: { ptc: false } } })).rejects.toBeInstanceOf(Unsupported);
  await expect(control.resume(bare.session, { blocks: { ncode: { ptc: true } } })).rejects.toBeInstanceOf(Unsupported);
  await control.stop(bare.session);

  const { session } = await control.start({
    prompt: promptFromText(""),
    cwd: dir,
    blocks: { ncode: { ptc: true } },
  });

  // Warm resume with same ptc is allowed; changing ptc live is refused with Unsupported.
  await control.resume(session, { blocks: { ncode: { ptc: true } } });
  await expect(control.resume(session, { blocks: { ncode: { ptc: false } } })).rejects.toBeInstanceOf(Unsupported);

  // Cold resume with omitted blocks remembers ptc: true.
  await control.stop(session);
  await control.resume(session, { cwd: dir });

  // Cold resume with explicit ptc: false emits --no-ptc to explicitly disable default-on PTC.
  await control.stop(session);
  await control.resume(session, { cwd: dir, blocks: { ncode: { ptc: false } } });

  // Warm resume matching ptc: false is allowed; trying to enable ptc live is refused.
  await control.resume(session, { blocks: { ncode: { ptc: false } } });
  await expect(control.resume(session, { blocks: { ncode: { ptc: true } } })).rejects.toBeInstanceOf(Unsupported);

  // Subsequent cold resume with omitted blocks remembers ptc: false.
  await control.stop(session);
  await control.resume(session, { cwd: dir });

  expect(await argvOf()).toEqual([
    ["acp", "--profile", "default"],
    ["acp", "--ptc", "--profile", "default"],
    ["acp", "--ptc", "--profile", "default"],
    ["acp", "--no-ptc", "--profile", "default"],
    ["acp", "--no-ptc", "--profile", "default"],
  ]);
});

test("NCODE_OPTIONS validates and emits all prompt, mode, advisor, context, stages, guard, and compaction flags", async () => {
  expect(NCODE_BUILTIN_TASK_MODES).toEqual(["default", "build", "deep", "explore", "fast"]);
  expect(NcodeTaskMode.parse("build")).toBe("build");
  expect(NcodeTaskMode.parse("team-review")).toBe("team-review");
  expect(NcodeTaskMode.safeParse("").success).toBe(false);
  expect(NcodeTaskMode.safeParse("   ").success).toBe(false);
  expect(NcodeTaskMode.safeParse("--bad").success).toBe(false);
  expect(NcodePromptTier.parse("core")).toBe("core");

  const full: NcodeSessionOptions = {
    mode: "build",
    prompt: "core",
    ptc: false,
    advisor: "openai/o3",
    advisorMode: "guarded",
    advisorEffort: "high",
    advisorSource: "evidence",
    contextPreset: "guarded",
    contextMode: "graph",
    stages: "track",
    toolOutputMode: "filter",
    structuralGuards: true,
    compaction: "structured_graph",
  };
  expect(NcodeSessionOptions.parse(full)).toEqual(full);
  expect(NcodeSessionOptions.parse({ mode: "custom-coder" })).toEqual({ mode: "custom-coder" });
  expect(NcodeSessionOptions.safeParse({ prompt: "custom" }).success).toBe(false);
  expect(NcodeSessionOptions.safeParse({ preset: "fast" }).success).toBe(false);
  expect(NcodeSessionOptions.safeParse({ mode: "" }).success).toBe(false);
  expect(NcodeSessionOptions.safeParse({ mode: "--bad" }).success).toBe(false);
  expect(NcodeSessionOptions.safeParse({ advisor: "" }).success).toBe(false);
  expect(NcodeSessionOptions.safeParse({ advisorMode: "always" }).success).toBe(false);
  expect(NcodeSessionOptions.safeParse({ advisorEffort: "extreme" }).success).toBe(false);
  expect(NcodeSessionOptions.safeParse({ advisorSource: "all" }).success).toBe(false);
  expect(NcodeSessionOptions.safeParse({ contextPreset: "minimal" }).success).toBe(false);
  expect(NcodeSessionOptions.safeParse({ contextMode: "tree" }).success).toBe(false);
  expect(NcodeSessionOptions.safeParse({ stages: "auto" }).success).toBe(false);
  expect(NcodeSessionOptions.safeParse({ toolOutputMode: "compact" }).success).toBe(false);
  expect(NcodeSessionOptions.safeParse({ compaction: "summary" }).success).toBe(false);

  expect(ncodeOptionFlags(full)).toEqual([
    "--mode", "build",
    "--prompt", "core",
    "--no-ptc",
    "--advisor", "openai/o3",
    "--advisor-mode", "guarded",
    "--advisor-effort", "high",
    "--advisor-source", "evidence",
    "--context-preset", "guarded",
    "--context-mode", "graph",
    "--stages", "track",
    "--tool-output-mode", "filter",
    "--structural-guards",
    "--compaction", "structured_graph",
  ]);
  expect(ncodeOptionFlags({ structuralGuards: false, advisor: "off", advisorMode: "off", compaction: "off" })).toEqual([
    "--advisor", "off",
    "--advisor-mode", "off",
    "--no-structural-guards",
    "--compaction", "off",
  ]);

  control = await fakeControl();
  const { session } = await control.start({
    prompt: promptFromText(""),
    cwd: dir,
    blocks: { ncode: full },
  });

  // Live resume with identical fields or empty block succeeds.
  await control.resume(session, { blocks: { ncode: {} } });
  await control.resume(session, { blocks: { ncode: { mode: "build", advisorMode: "guarded", structuralGuards: true } } });

  // Live resume attempting to change ANY resolved NcodeSessionOptions field is refused (KV-cache guard).
  const mutations: NcodeSessionOptions[] = [
    { mode: "fast" },
    { prompt: "mini" },
    { ptc: true },
    { advisor: "off" },
    { advisorMode: "off" },
    { advisorEffort: "low" },
    { advisorSource: "worker" },
    { contextPreset: "distilled" },
    { contextMode: "tail" },
    { stages: "steer" },
    { toolOutputMode: "stub" },
    { structuralGuards: false },
    { compaction: "off" },
  ];
  for (const mutation of mutations) {
    await expect(control.resume(session, { blocks: { ncode: mutation } })).rejects.toBeInstanceOf(Unsupported);
  }

  // Cold resume with omitted blocks preserves all remembered fields.
  await control.stop(session);
  await control.resume(session, { cwd: dir });

  // Cold resume with partial override merges over remembered fields.
  await control.stop(session);
  await control.resume(session, { cwd: dir, blocks: { ncode: { mode: "deep", structuralGuards: false } } });

  expect(await argvOf()).toEqual([
    ["acp", ...ncodeOptionFlags(full), "--profile", "default"],
    ["acp", ...ncodeOptionFlags(full), "--profile", "default"],
    ["acp", ...ncodeOptionFlags({ ...full, mode: "deep", structuralGuards: false }), "--profile", "default"],
  ]);
});

test("ncode --mode defers instance default model and effort while honoring explicit overrides", async () => {
  control = await fakeControl({
    model: "minimax/DeepSeek-Flash",
    effort: "low",
  });

  // 1. With `--mode deep` and omitted model/effort, instance defaults must NOT overwrite the mode's model or effort.
  const modeOnly = await control.start({
    prompt: promptFromText(""),
    cwd: dir,
    blocks: { ncode: { mode: "deep" } },
  });
  // Cold resume with remembered `--mode deep` must also keep deferring instance defaults.
  await control.stop(modeOnly.session);
  await control.resume(modeOnly.session, { cwd: dir });

  const callsAfterModeOnly = (await readFile(join(dir, "config.log"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(callsAfterModeOnly.some((entry) => entry["method"] === "session/set_model")).toBe(false);
  expect(callsAfterModeOnly.some((entry) => entry["configId"] === "thinkingEffort")).toBe(false);

  // 2. Explicit model and effort on top of `--mode deep` still override the mode's defaults.
  await control.start({
    prompt: promptFromText(""),
    cwd: dir,
    model: "minimax/MiniMax-M4",
    effort: "high",
    blocks: { ncode: { mode: "deep" } },
  });
  const callsAfterOverride = (await readFile(join(dir, "config.log"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(callsAfterOverride.some((entry) => entry["method"] === "session/set_model" && entry["modelId"] === "minimax/MiniMax-M4")).toBe(true);
  expect(callsAfterOverride.some((entry) => entry["configId"] === "thinkingEffort" && entry["value"] === "high")).toBe(true);

  // 3. Without `--mode`, instance defaults still apply normally.
  const withoutModeBefore = callsAfterOverride.length;
  await control.start({
    prompt: promptFromText(""),
    cwd: dir,
  });
  const callsAfterPlain = (await readFile(join(dir, "config.log"), "utf8"))
    .trim()
    .split("\n")
    .slice(withoutModeBefore)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(callsAfterPlain.some((entry) => entry["method"] === "session/set_model" && entry["modelId"] === "minimax/DeepSeek-Flash")).toBe(true);
  expect(callsAfterPlain.some((entry) => entry["configId"] === "thinkingEffort" && entry["value"] === "low")).toBe(true);
});

test("instance-level ncode defaults apply and merge with per-session overrides", async () => {
  dir = await tempDir("ncode-ptc-default");
  const binary = join(dir, "ncode");
  await writeFile(binary, FAKE_NCODE);
  await chmod(binary, 0o755);
  const bound = ncode({
    home: join(dir, "home"),
    ncode: { mode: "build", ptc: true, advisorMode: "guarded" },
    control: { mode: "full", binary },
  });
  control = bound.control as NcodeSessionControl;
  await control.start({ prompt: promptFromText(""), cwd: dir });
  await control.start({ prompt: promptFromText(""), cwd: dir, blocks: { ncode: { ptc: false, compaction: "structured_tail" } } });
  expect(await argvOf()).toEqual([
    ["acp", "--mode", "build", "--ptc", "--advisor-mode", "guarded", "--profile", "default"],
    ["acp", "--mode", "build", "--no-ptc", "--advisor-mode", "guarded", "--compaction", "structured_tail", "--profile", "default"],
  ]);
});

test("a resumed session whose turn outlived its process is busy: a question waits behind that turn, and no prompt goes in while it runs", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await control.send(id, "die");
  for (let i = 0; i < 100 && (await control.state(id)) !== "unknown"; i += 1) await Bun.sleep(50);
  await writeFile(join(dir, "foreign-turn"), "");
  const here = process.cwd();
  process.chdir(dir);
  try {
    await control.resume(id);
  } finally {
    process.chdir(here);
  }
  expect(await control.state(id)).toBe("running");
  const events: LifeEvent[] = [];
  const watching = (async () => {
    for await (const event of control.life(id)) {
      if (event.kind === "activity") continue;
      events.push(event);
      if (events.length === 4) return;
    }
  })();
  const asked = control.ask(id, { schema: z.object({ word: z.string() }), prompt: promptFromText("give the word") });
  expect(await control.send(id, "after")).toMatchObject({ status: "queued", turn: 3 });
  await Bun.sleep(1_200);
  expect(await control.state(id)).toBe("running");
  await rm(join(dir, "foreign-turn"));
  const answer = await asked;
  expect(answer.value.word).toBe("ok");
  await watching;
  expect(events.map((event) => [event.kind, "turn" in event ? event.turn : undefined])).toEqual([
    ["turn-started", 1],
    ["turn-ended", 1],
    ["turn-started", 2],
    ["turn-ended", 2],
  ]);
  const statuses = (await readFile(join(dir, "status.log"), "utf8")).trim().split("\n");
  expect(statuses[0]).toBe("busy");
  expect(statuses.at(-1)).toBe("idle");
});

test("a cancelled turn the agent does not let go of stays running: what waits goes out only once the agent says no turn is active", async () => {
  control = await fakeControl({ files: ["deaf"], turnTimeoutMs: 600, cancelGraceMs: 500 });
  const { session: id } = await control.start({ prompt: promptFromText("hang"), cwd: dir });
  const details: string[] = [];
  void (async () => {
    for await (const event of control.life(id)) if (event.kind === "activity") details.push(event.detail ?? "");
  })();
  const asked = control.ask(id, { schema: z.object({ word: z.string() }), prompt: promptFromText("give the word") });
  await eventually(() => details.includes("the cancelled turn was not let go: it is followed"), 10_000);
  expect(await control.state(id)).toBe("running");
  await writeFile(join(dir, "release"), "");
  const answer = await asked;
  expect(answer.value.word).toBe("ok");
  expect(details.some((detail) => detail.includes("the turn failed: the turn did not end in time"))).toBe(true);
});

test("a session whose turn the agent holds past its cancel takes no new work until the turn is over", async () => {
  control = await fakeControl({ files: ["deaf"], turnTimeoutMs: 300, cancelGraceMs: 600 });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await control.send(id, "die");
  for (let i = 0; i < 100 && (await control.state(id)) !== "unknown"; i += 1) await Bun.sleep(50);
  await writeFile(join(dir, "foreign-turn"), "");
  const here = process.cwd();
  process.chdir(dir);
  try {
    await control.resume(id);
  } finally {
    process.chdir(here);
  }
  const schema = z.object({ word: z.string() });
  await expect(control.ask(id, { schema, prompt: promptFromText("give the word") })).rejects.toThrow(/holds turn "t0"/);

  const late = Promise.race([
    control.ask(id, { schema, prompt: promptFromText("give the word") }).then(() => "answered", (error: unknown) => error),
    Bun.sleep(3_000).then(() => "waiting"),
  ]);
  expect(await late).toMatchObject({ code: "Unavailable" });
  await expect(control.send(id, "more")).rejects.toMatchObject({ code: "InputNotSent" });
  await expect(control.resume(id, { prompt: promptFromText("more") })).rejects.toMatchObject({ code: "Unavailable" });
  expect(await control.state(id)).toBe("running");

  await rm(join(dir, "foreign-turn"));
  for (let i = 0; i < 100 && (await control.state(id)) !== "idle"; i += 1) await Bun.sleep(50);
  expect(await control.state(id)).toBe("idle");
  expect((await control.send(id, "again")).status).toBe("started");
});

test("a turn cut off for its time says it failed", async () => {
  control = await fakeControl({ files: ["deaf"], turnTimeoutMs: 600, cancelGraceMs: 500 });
  const { session: id } = await control.start({ prompt: promptFromText("hang"), cwd: dir });
  const outcomes: Array<string | undefined> = [];
  void (async () => {
    for await (const event of control.life(id)) if (event.kind === "turn-ended") outcomes.push(event.outcome);
  })();
  await Bun.sleep(1_500);
  await writeFile(join(dir, "release"), "");
  await eventually(() => outcomes.length === 1, 10_000);
  expect(outcomes).toEqual(["failed"]);
});

async function resumeDead(side: NcodeSessionControl, options: { prompt?: string; foreignTurn?: boolean } = {}): Promise<SessionId> {
  const { session: id } = await side.start({ prompt: promptFromText(""), cwd: dir });
  await side.send(id, "die");
  for (let i = 0; i < 100 && (await side.state(id)) !== "unknown"; i += 1) await Bun.sleep(50);
  if (options.foreignTurn === true) await writeFile(join(dir, "foreign-turn"), "");
  const here = process.cwd();
  process.chdir(dir);
  try {
    await side.resume(id, options.prompt === undefined ? undefined : { prompt: promptFromText(options.prompt) });
  } finally {
    process.chdir(here);
  }
  return id;
}

test("an agent that advertises the turn status and fails it is resumed as if it had none: no throw, no turn assumed", async () => {
  control = await fakeControl({ files: ["status-error"] });
  const id = await resumeDead(control, { prompt: "two" });
  await eventually(async () => (await control!.state(id)) === "idle", 10_000);
  expect(await control.state(id)).toBe("idle");
  expect((await readFile(join(dir, "status.log"), "utf8")).trim().split("\n")).toEqual(["error"]);
});

test("a turn that is followed is no longer asked about once the control side is disposed", async () => {
  control = await fakeControl();
  const id = await resumeDead(control, { foreignTurn: true });
  expect(await control.state(id)).toBe("running");
  await Bun.sleep(1_200);
  await control.dispose();
  await Bun.sleep(700);
  const asked = (await readFile(join(dir, "status.log"), "utf8")).trim().split("\n").length;
  expect(asked).toBeGreaterThan(1);
  await Bun.sleep(1_500);
  expect((await readFile(join(dir, "status.log"), "utf8")).trim().split("\n")).toHaveLength(asked);
  expect(await control.state(id)).toBe("unknown");
}, 15_000);

async function fakeKind(options: { profile?: string; home?: string; ncodeHome?: string; control?: { profile?: string; ncodeHome?: string } }) {
  dir = await tempDir("ncode-profile");
  const binary = join(dir, "ncode");
  await writeFile(binary, FAKE_NCODE);
  await chmod(binary, 0o755);
  const kind = ncode({ ...(options.home === undefined && options.ncodeHome === undefined ? { home: join(dir, "home") } : {}), ...options, control: { mode: "full", ...options.control, binary } });
  control = kind.control as NcodeSessionControl;
  await control.start({ prompt: promptFromText(""), cwd: dir });
  return argvOf();
}

const envLogOf = async (): Promise<Array<Record<string, unknown>>> =>
  (await readFile(join(dir, "env.log"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

test("without a profile, ncode is always started with --profile default and NCODE_* env", async () => {
  dir = await tempDir("ncode-fork");
  const forkHome = join(dir, "home");
  const binary = join(dir, "ncode");
  await writeFile(binary, FAKE_NCODE);
  await chmod(binary, 0o755);
  const kind = ncode({ home: forkHome, control: { mode: "full", binary } });
  control = kind.control as NcodeSessionControl;
  await control.start({ prompt: promptFromText(""), cwd: dir });
  expect(await argvOf()).toEqual([["acp", "--profile", "default"]]);
  expect(await envLogOf()).toEqual([
    {
      ncodeServerMode: "off",
      ncodeDisableTelemetry: "1",
      ncodeHome: process.env["NCODE_HOME"],
      mcodeServerMode: process.env["MCODE_SERVER_MODE"],
      mcodeDisableTelemetry: process.env["MCODE_DISABLE_TELEMETRY"],
      id: undefined,
    },
  ]);
});

test("the profile of the kind is the profile the agent is started with", async () => {
  expect(await fakeKind({ profile: "work" })).toEqual([["acp", "--profile", "work"]]);
});

test("a profile named in the control options is the profile of the kind", async () => {
  expect(await fakeKind({ control: { profile: "work" } })).toEqual([["acp", "--profile", "work"]]);
});

test("an explicit home and a profile are both kept", async () => {
  const argv = await fakeKind({ home: "/somewhere/else", profile: "work" });
  expect(argv).toEqual([["acp", "--profile", "work"]]);
});

test("explicit ncodeHome, ambient NCODE_HOME, and standard <ncodeHome>/profiles/<name> homes forward NCODE_HOME and --profile", async () => {
  const customRoot = join(await tempDir("ncode-custom-root"), "root");
  const prev = process.env["NCODE_HOME"];
  try {
    expect(await fakeKind({ ncodeHome: customRoot, profile: "astrum" })).toEqual([["acp", "--profile", "astrum"]]);
    expect((await envLogOf())[0]).toMatchObject({
      ncodeServerMode: "off",
      ncodeDisableTelemetry: "1",
      ncodeHome: customRoot,
    });
    await control?.dispose();
    control = undefined;
    await rm(dir, { recursive: true, force: true });
    dir = "";

    expect(await fakeKind({ home: join(customRoot, "profiles", "astrum") })).toEqual([["acp", "--profile", "astrum"]]);
    expect((await envLogOf())[0]).toMatchObject({
      ncodeServerMode: "off",
      ncodeDisableTelemetry: "1",
      ncodeHome: customRoot,
    });
    await control?.dispose();
    control = undefined;
    await rm(dir, { recursive: true, force: true });
    dir = "";

    process.env["NCODE_HOME"] = customRoot;
    dir = await tempDir("ncode-ambient-home");
    const binary = join(dir, "ncode");
    await writeFile(binary, FAKE_NCODE);
    await chmod(binary, 0o755);
    const ambientBound = ncode({ control: { mode: "full", binary } });
    expect(ambientBound.instance.home).toBe(join(customRoot, "profiles", "default"));
    control = ambientBound.control as NcodeSessionControl;
    await control.start({ prompt: promptFromText(""), cwd: dir });
    expect(await argvOf()).toEqual([["acp", "--profile", "default"]]);
    expect((await envLogOf())[0]).toMatchObject({
      ncodeServerMode: "off",
      ncodeDisableTelemetry: "1",
      ncodeHome: customRoot,
    });
  } finally {
    if (prev === undefined) delete process.env["NCODE_HOME"];
    else process.env["NCODE_HOME"] = prev;
    await rm(join(customRoot, ".."), { recursive: true, force: true });
  }
});

test("all profiles live at <NCODE_HOME || ~/.ncode>/profiles/<profile || default>", () => {
  expect(profileNameOf(undefined)).toBe("default");
  expect(profileNameOf("")).toBe("default");
  expect(profileNameOf("  ")).toBe("default");
  expect(profileNameOf("DEFAULT")).toBe("default");
  expect(profileNameOf("astrum")).toBe("astrum");
  expect(() => profileNameOf("../other")).toThrow(RangeError);
  expect(() => profileNameOf("a/b")).toThrow(RangeError);
  expect(() => profileNameOf("..")).toThrow(RangeError);

  expect(homeNameOfProfile(undefined)).toBe(join(".ncode", "profiles", "default"));
  expect(homeNameOfProfile("default")).toBe(join(".ncode", "profiles", "default"));
  expect(homeNameOfProfile("work")).toBe(join(".ncode", "profiles", "work"));
  expect(homeOfProfile("work", "/h")).toBe("/h/.ncode/profiles/work");
  expect(homeOfProfile(undefined, "/h")).toBe("/h/.ncode/profiles/default");
  expect(homeOfProfile("astrum", "/h", { NCODE_HOME: "/custom/ncode" })).toBe("/custom/ncode/profiles/astrum");
  expect(homeOfProfile(undefined, "/h", { NCODE_HOME: "/custom/ncode" })).toBe("/custom/ncode/profiles/default");
  expect(profileDirOf("astrum", "/custom/ncode")).toBe("/custom/ncode/profiles/astrum");
  expect(profileDirOf(undefined, "/custom/ncode")).toBe("/custom/ncode/profiles/default");
  expect(ncodeHomeOf({ base: "/h" })).toBe("/h/.ncode");
  expect(ncodeHomeOf({ base: "/h", env: { NCODE_HOME: "/srv/ncode" } })).toBe("/srv/ncode");
  expect(ncodeHomeOf({ ncodeHome: "~/my-ncode", base: "/h" })).toBe("/h/my-ncode");

  expect(resolveNcodeLocation({ base: "/h", env: {} })).toEqual({
    home: "/h/.ncode/profiles/default",
    profile: "default",
    ncodeHome: undefined,
  });
  expect(resolveNcodeLocation({ base: "/h", env: {}, profile: "astrum" })).toEqual({
    home: "/h/.ncode/profiles/astrum",
    profile: "astrum",
    ncodeHome: undefined,
  });
  expect(resolveNcodeLocation({ base: "/h", env: { NCODE_HOME: "/srv/ncode" }, profile: "astrum" })).toEqual({
    home: "/srv/ncode/profiles/astrum",
    profile: "astrum",
    ncodeHome: "/srv/ncode",
  });
  expect(resolveNcodeLocation({ base: "/h", env: {}, home: "/srv/ncode/profiles/astrum" })).toEqual({
    home: "/srv/ncode/profiles/astrum",
    profile: "astrum",
    ncodeHome: "/srv/ncode",
  });
});

test("the profile of an ncode installation writes only its active profile directory", () => {
  const prev = process.env["NCODE_HOME"];
  try {
    delete process.env["NCODE_HOME"];
    const defaultBound = ncodeKind.bind({ id: "ncode-default" });
    const defaultProfile = resolveProfile(defaultBound.profile ?? {}, "ncode-default", { home: homedir(), env: {} });
    expect(defaultProfile.write).toEqual([join(homedir(), ".ncode", "profiles", "default")]);

    const workBound = ncodeKind.bind({ id: "ncode-work", profile: "work" });
    const workProfile = resolveProfile(workBound.profile ?? {}, "ncode-work", { home: homedir(), env: {} });
    expect(workProfile.write).toEqual([join(homedir(), ".ncode", "profiles", "work")]);

    process.env["NCODE_HOME"] = "/srv/custom-ncode";
    const envBound = ncodeKind.bind({ id: "ncode-astrum", profile: "astrum" });
    const envProfile = resolveProfile(envBound.profile ?? {}, "ncode-astrum", { home: homedir(), env: {} });
    expect(envBound.instance.home).toBe("/srv/custom-ncode/profiles/astrum");
    expect(envProfile.write).toEqual(["/srv/custom-ncode/profiles/astrum"]);
  } finally {
    if (prev === undefined) delete process.env["NCODE_HOME"];
    else process.env["NCODE_HOME"] = prev;
  }
});

test("ncode takes the working mode in session/new and session/load _meta as well as config options", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir, mode: "auto" });
  await control.start({ prompt: promptFromText(""), cwd: dir, mode: "full" });
  const requests = await sessionRequestsOf();
  expect(requests.map((request) => request["_meta"])).toEqual([
    { "minimax-code/permissionMode": "auto" },
    { "minimax-code/permissionMode": "bypassPermissions" },
  ]);
  expect((await configCallsOf()).map((call) => call["value"])).toEqual(["auto", "bypassPermissions"]);

  await control.send(id, "die");
  for (let i = 0; i < 100 && (await control.state(id)) !== "unknown"; i += 1) await Bun.sleep(50);
  const here = process.cwd();
  process.chdir(dir);
  try {
    await control.resume(id, { mode: "auto" });
    await control.send(id, "die");
    for (let i = 0; i < 100 && (await control.state(id)) !== "unknown"; i += 1) await Bun.sleep(50);
    await control.resume(id);
  } finally {
    process.chdir(here);
  }
  const loaded = (await sessionRequestsOf()).slice(2);
  expect(loaded.map((request) => request["sessionId"])).toEqual(["fake-1", "fake-1"]);
  expect(loaded[0]?.["_meta"]).toEqual({ "minimax-code/permissionMode": "auto" });
  expect(loaded[1]?.["_meta"]).toEqual({ "minimax-code/permissionMode": "bypassPermissions" });
});

test("a daemon that cannot take the mode of a session fails the start and the resume with a clear error", async () => {
  control = await fakeControl({ files: ["refuse-mode"] });
  const started = await control.start({ prompt: promptFromText(""), cwd: dir }).catch((error: unknown) => error);
  expect(started).toBeInstanceOf(Error);
  expect((started as Error).message).toContain("restart mcoded");
  expect((started as Error).message).toContain("cannot take a permission mode per session");
  const here = process.cwd();
  process.chdir(dir);
  const resumed = await control
    .resume(sessionId(harnessId("ncode-fake"), "fake-1"))
    .catch((error: unknown) => error)
    .finally(() => process.chdir(here));
  expect(resumed).toBeInstanceOf(Error);
  expect((resumed as Error).message).toContain("restart mcoded");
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

test("ncode answers permission requests with once-only options and cancels lasting-only ones", async () => {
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

async function activityOfTurn() {
  control = await fakeControl({ files: ["tool-calls"] });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const seen = firstTurnEnded(control.life(id));
  await control.send(id, "go");
  return (await seen).flatMap((event) =>
    event.kind === "activity" || event.kind === "tool-call" || event.kind === "tool-result" ? [event] : [],
  );
}

test("ncode's permission mark on a tool call is a sign of life with the decision, without its free-text reason", async () => {
  const marked = (await activityOfTurn()).filter((event) => event.permission !== undefined);
  expect(marked.map((event) => [event.detail, event.permission])).toEqual([
    ["tool_call", { decision: "allow", decidedBy: "classifier", ruleKind: null, mode: "auto" }],
    ["tool_call", { decision: "deny", decidedBy: "rule", ruleKind: "builtin", mode: "default" }],
    ["tool_call", { decision: "allow", decidedBy: "mode", ruleKind: null, mode: "bypassPermissions" }],
  ]);
});

test("a tool call of ncode with a mark that is not of the shape, or with none, is plain activity", async () => {
  const toolCalls = (await activityOfTurn()).filter((event) => event.detail?.startsWith("tool_call"));
  expect(toolCalls.map((event) => event.permission?.decidedBy)).toEqual(["classifier", undefined, undefined, "rule", "mode"]);
});

test("tool_call and tool_call_update activity events carry the tool name across updates", async () => {
  control = await fakeControl();
  await writeFile(join(dir, "tool-calls"), "");
  const { session } = await control.start({ prompt: promptFromText("go"), cwd: dir });
  const events: LifeEvent[] = [];
  for await (const event of control.life(session)) {
    events.push(event);
    if (event.kind === "turn-ended") break;
  }
  const toolEvents = events.filter(
    (event): event is Extract<LifeEvent, { kind: "tool-call" | "tool-result" | "activity" }> =>
      (event.kind === "tool-call" || event.kind === "tool-result" || event.kind === "activity") &&
      (event.detail === "tool_call" || event.detail === "tool_call_update"),
  );
  expect(toolEvents.map((e) => [e.kind, e.detail, e.kind === "activity" ? e.tool : e.name, e.category])).toEqual([
    ["tool-call", "tool_call", "Read", "read"],
    ["tool-result", "tool_call_update", "Read", "read"],
    ["tool-call", "tool_call", "Read", "read"],
    ["tool-call", "tool_call", "Read", "read"],
    ["tool-call", "tool_call", "Read", "read"],
  ]);
});

test("a binary that cannot run names itself in the failure", async () => {
  dir = await tempDir("ncode-fake");
  const binary = join(dir, "ncode-broken");
  await writeFile(binary, "#!/bin/sh\necho 'could not load its native SQLite dependency' >&2\nexit 1\n");
  await chmod(binary, 0o755);
  control = ncodeControl({ harness: harnessId("ncode-fake"), binary });
  await expect(control.start({ prompt: promptFromText(""), cwd: dir })).rejects.toThrow(
    new RegExp(`${binary} exited with code 1: could not load its native SQLite dependency`),
  );
});

test("a published mcode binary is refused in the ncode handshake before a session is opened", async () => {
  control = await fakeControl({ files: ["upstream-only"] });
  await expect(control.start({ prompt: promptFromText(""), cwd: dir })).rejects.toMatchObject({ code: "Unavailable" });
  await expect(control.start({ prompt: promptFromText(""), cwd: dir })).rejects.toThrow(/published build/);
  expect(existsSync(join(dir, "sessions.log"))).toBe(false);
});

test("servesSteer and ncodeModelOptionValue work as expected", () => {
  expect(servesSteer({ _meta: { "minimax-code/extensions": { version: 1, methods: ["mcode/session/steer"], notifications: [] } } })).toBe(true);
  expect(servesSteer({})).toBe(false);
  expect(ncodeModelOptionValue("minimax/MiniMax-M3.1-Flash")).toBe("minimax/MiniMax-M3.1-Flash");
  expect(ncodeModelOptionValue("m:minimax:MiniMax-M3.1-Flash:u")).toBe("minimax/MiniMax-M3.1-Flash");
});

test("ncode cold resume resolves persisted workspace_dir from runtime-state.sqlite instead of process.cwd()", async () => {
  dir = await tempDir("ncode-cold-resume-cwd");
  const home = join(dir, "home");
  await mkdir(join(dir, "persisted-workspace"), { recursive: true });
  const workspace = await realpath(join(dir, "persisted-workspace"));
  await mkdir(join(dir, "project-workspace"), { recursive: true });
  const projWorkspace = await realpath(join(dir, "project-workspace"));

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
    "mvs_ncode_ext",
    "{}",
    workspace,
    projWorkspace,
    "External ncode session",
  ]);
  db.run("insert into local_runtime_sessions values (?, ?, ?, ?, ?)", [
    "mvs_ncode_proj",
    "{}",
    null,
    projWorkspace,
    "External ncode project fallback",
  ]);
  db.close();

  const loadLog = join(dir, "loads.log");
  const binary = join(dir, "fake-ncode-cwd");
  await writeFile(
    binary,
    `#!/usr/bin/env bun
const { appendFileSync } = await import("node:fs");
if (process.argv.slice(2).join(" ") === "acp --help") process.exit(0);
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
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          _meta: { "minimax-code/extensions": { version: 1, methods: ["mcode/session/turn_status", "session/history"], notifications: [] } },
        },
      });
    } else if (msg.method === "mcode/session/turn_status") {
      send({ jsonrpc: "2.0", id: msg.id, result: { activeTurn: null, latestActivity: null, queue: { pendingCount: 0, paused: false } } });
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

  // Verify ncodeKind.bind wires `home` into control and cold resume uses persisted workspace_dir.
  const bound = ncodeKind.bind({ id: "ncode-ext", home, control: { binary, mode: "full" } });
  control = bound.control as NcodeSessionControl;

  await control.resume(sessionId(harnessId("ncode-ext"), "mvs_ncode_ext"));
  await control.resume(sessionId(harnessId("ncode-ext"), "mvs_ncode_proj"));

  const loads = (await readFile(loadLog, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { spawnCwd: string; loadCwd: string; sessionId: string });
  expect(loads).toEqual([
    { spawnCwd: workspace, loadCwd: workspace, sessionId: "mvs_ncode_ext" },
    { spawnCwd: projWorkspace, loadCwd: projWorkspace, sessionId: "mvs_ncode_proj" },
  ]);
});

test("launch, warm/cold resume, reading, and sandbox profile all target the exact same <NCODE_HOME>/profiles/<name>", async () => {
  dir = await tempDir("ncode-profile-alignment");
  const ncodeHome = join(dir, "ncode-root");
  const defaultDir = join(ncodeHome, "profiles", "default");
  const astrumDir = join(ncodeHome, "profiles", "astrum");
  const defaultWorkspace = join(dir, "ws-default");
  const astrumWorkspace = join(dir, "ws-astrum");
  await mkdir(defaultWorkspace, { recursive: true });
  await mkdir(astrumWorkspace, { recursive: true });
  const realDefaultWs = await realpath(defaultWorkspace);
  const realAstrumWs = await realpath(astrumWorkspace);

  // Seed separate sessions and runtime-state.sqlite inside each sibling profile directory.
  const seedProfile = async (profileDir: string, native: string, workspaceDir: string, title: string, text: string) => {
    const encoded = Buffer.from(native).toString("base64url");
    const sessDir = join(profileDir, "v2", "sessions", "2026", "12", "16", `12-00-00-000-session_${encoded}`);
    await mkdir(sessDir, { recursive: true });
    await writeFile(join(sessDir, "manifest.json"), JSON.stringify({ sessionId: native, createdAtMs: 1000, updatedAtMs: 2000 }));
    await writeFile(
      join(sessDir, "messages.jsonl"),
      JSON.stringify({ message_id: `msg-${native}`, turn_id: "t1", message: { role: "user", content: [{ type: "text", text }], timestamp: 1000 } }) + "\n",
    );
    await mkdir(join(profileDir, "v2", "sqlite"), { recursive: true });
    const db = new Database(join(profileDir, "v2", "sqlite", "runtime-state.sqlite"));
    db.run(`
      create table local_runtime_sessions (
        session_id text primary key,
        record_json text not null,
        workspace_dir text,
        project_workspace_dir text,
        title text
      )
    `);
    db.run("insert into local_runtime_sessions values (?, ?, ?, ?, ?)", [native, "{}", workspaceDir, null, title]);
    db.close();
  };

  await seedProfile(defaultDir, "mvs_default_1", realDefaultWs, "Default Session", "hello default");
  await seedProfile(astrumDir, "mvs_astrum_1", realAstrumWs, "Astrum Session", "hello astrum");

  const launchLog = join(dir, "aligned-launch.log");
  const binary = join(dir, "fake-ncode-aligned");
  await writeFile(
    binary,
    `#!/usr/bin/env bun
const { appendFileSync } = await import("node:fs");
if (process.argv.slice(2).join(" ") === "acp --help") process.exit(0);
appendFileSync(${JSON.stringify(launchLog)}, JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  ncodeHome: process.env.NCODE_HOME,
  ncodeServerMode: process.env.NCODE_SERVER_MODE,
  ncodeDisableTelemetry: process.env.NCODE_DISABLE_TELEMETRY,
}) + "\\n");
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
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          _meta: { "minimax-code/extensions": { version: 1, methods: ["mcode/session/turn_status", "session/history"], notifications: [] } },
        },
      });
    } else if (msg.method === "mcode/session/turn_status") {
      send({ jsonrpc: "2.0", id: msg.id, result: { activeTurn: null, latestActivity: null, queue: { pendingCount: 0, paused: false } } });
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "mvs_astrum_1" } });
    } else if (msg.method === "session/load") {
      send({ jsonrpc: "2.0", id: msg.id, result: { modes: {}, configOptions: [] } });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
}
`,
  );
  await chmod(binary, 0o755);

  const astrumBinding = ncode({ id: "ncode-astrum", ncodeHome, profile: "astrum", control: { binary, mode: "full" } });
  const defaultBinding = ncode({ id: "ncode-default", ncodeHome, control: { binary, mode: "full" } });

  // 1. Instance homes and sandbox write targets match exact sibling profile directories.
  expect(astrumBinding.instance.home).toBe(astrumDir);
  expect(defaultBinding.instance.home).toBe(defaultDir);
  expect(resolveProfile(astrumBinding.profile!, "ncode-astrum", { home: dir, env: {} }).write).toEqual([astrumDir]);
  expect(resolveProfile(defaultBinding.profile!, "ncode-default", { home: dir, env: {} }).write).toEqual([defaultDir]);

  // 2. Reading sides (both bound and direct NcodeReading with profile + ncodeHome) see ONLY their own profile.
  const astrumSessions = await Array.fromAsync(astrumBinding.reading!.list());
  const defaultSessions = await Array.fromAsync(defaultBinding.reading!.list());
  const directAstrumReader = new NcodeReading({ harness: harnessId("ncode-astrum"), ncodeHome, profile: "astrum" });
  const directAstrumSessions = await Array.fromAsync(directAstrumReader.list());
  expect(astrumSessions.map((s) => ({ native: String(s.id.native), cwd: s.cwd, title: s.title }))).toEqual([
    { native: "mvs_astrum_1", cwd: realAstrumWs, title: "Astrum Session" },
  ]);
  expect(directAstrumSessions.map((s) => String(s.id.native))).toEqual(["mvs_astrum_1"]);
  expect(defaultSessions.map((s) => ({ native: String(s.id.native), cwd: s.cwd, title: s.title }))).toEqual([
    { native: "mvs_default_1", cwd: realDefaultWs, title: "Default Session" },
  ]);
  expect(astrumBinding.reading!.storageGroup?.().root).not.toBe(defaultBinding.reading!.storageGroup?.().root);

  // 3. Control launch, warm resume, and cold resume all use the exact profile, NCODE_HOME, and persisted workspace_dir.
  control = astrumBinding.control as NcodeSessionControl;
  const astrumSessionId = sessionId(harnessId("ncode-astrum"), "mvs_astrum_1");
  // Cold resume without explicit cwd resolves workspace_dir from <ncodeHome>/profiles/astrum/v2/sqlite/runtime-state.sqlite.
  await control.resume(astrumSessionId);
  // Warm resume reuses the live process without spawning a second one.
  await control.resume(astrumSessionId);
  await control.stop(astrumSessionId);
  // Fresh start + stop.
  const started = await control.start({ prompt: promptFromText(""), cwd: realAstrumWs });
  await control.stop(started.session);

  const launches = (await readFile(launchLog, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(launches).toEqual([
    {
      argv: ["acp", "--profile", "astrum"],
      cwd: realAstrumWs,
      ncodeHome,
      ncodeServerMode: "off",
      ncodeDisableTelemetry: "1",
    },
    {
      argv: ["acp", "--profile", "astrum"],
      cwd: realAstrumWs,
      ncodeHome,
      ncodeServerMode: "off",
      ncodeDisableTelemetry: "1",
    },
  ]);
});
