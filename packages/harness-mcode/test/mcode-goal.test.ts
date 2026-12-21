/**
 * Offline mock-ACP matrix for Session Goals on the shared MiniMax Code control side.
 *
 * The fake agent speaks the extended ACP contract (or a legacy initialize) and is driven through
 * files beside the binary: scenario capabilities, prompts, cancels and arbitrary goal_update
 * frames (outbox.jsonl). No live model or network is involved.
 */

import { afterEach, expect, test } from "bun:test";
import { appendFileSync, existsSync } from "node:fs";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Unsupported, harnessId, promptFromText } from "@niwa-labs/harness";
import type { LifeEvent, SessionId } from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import { goalCapabilitiesOf, mcodeKind, mcodeSides } from "../src/index.ts";
import type { McodeSessionControl } from "../src/index.ts";
import { UPSTREAM_DIALECT, createMinimaxAcpControl } from "../src/mcode/control.ts";

let dir = "";
let control: McodeSessionControl | undefined;

afterEach(async () => {
  await control?.dispose();
  control = undefined;
  if (dir !== "") await rm(dir, { recursive: true, force: true });
  dir = "";
});

const FAKE_GOAL_AGENT = `#!/usr/bin/env bun
const decoder = new TextDecoder();
const { appendFileSync, existsSync, readFileSync, writeFileSync } = await import("node:fs");
const { join } = await import("node:path");
const cwd = process.cwd();
const path = (name) => join(cwd, name);
const readJson = (name, fallback) => {
  try { return JSON.parse(readFileSync(path(name), "utf8")); } catch { return fallback; }
};
const log = (name, value) => appendFileSync(path(name), JSON.stringify(value) + "\\n");
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const defaultCaps = {
  version: 1,
  perGoalLimits: ["tokenBudget", "turnBudget", "timeBudgetSeconds"],
  verifyCommand: true,
  verificationModes: ["none", "evaluator", "subagent"],
  promptMetaKeys: ["minimax-code/goal", "ncode/goal"],
  deferKickoff: true,
  pauseOnRestart: true,
  cancelPausesGoal: true,
};
const caps = () => (existsSync(path("legacy")) || existsSync(path("no-capabilities"))) ? undefined : (existsSync(path("caps.json")) ? readJson("caps.json", undefined) : defaultCaps);
const goalMethods = ["mcode/session/goal/get", "mcode/session/goal/create", "mcode/session/goal/patch", "mcode/session/goal/clear"];
let goal = readJson("goal-state.json", null);
let goalSeq = 10;
const nextUpdated = () => Math.max(Date.now(), ((goal && goal.updatedAt) || 0) + 1);
const saveGoal = (next) => {
  goal = next;
  if (next === null) writeFileSync(path("goal-state.json"), "null");
  else writeFileSync(path("goal-state.json"), JSON.stringify(next));
};
const baseGoal = (p) => ({
  goalId: p.goalId || ("goal-" + String(++goalSeq)),
  sessionId: "fake-1",
  objective: p.objective || "objective",
  status: "active",
  statusReason: null,
  createdAt: Date.now(),
  updatedAt: nextUpdated(),
  tokensUsed: 0,
  turnsUsed: 0,
  timeUsedSeconds: 0,
  tokenBudget: p.tokenBudget === undefined ? null : p.tokenBudget,
  turnBudget: p.turnBudget === undefined ? null : p.turnBudget,
  timeBudgetSeconds: p.timeBudgetSeconds === undefined ? null : p.timeBudgetSeconds,
  verifyCommand: p.verifyCommand === undefined ? null : p.verifyCommand,
  verifyTimeoutSeconds: p.verifyTimeoutSeconds === undefined ? 120 : p.verifyTimeoutSeconds,
  verificationMode: p.verificationMode === undefined ? null : p.verificationMode,
  hasKickoffAttachments: false,
  executionWait: null,
});
let active = null;
let buffer = "";
setInterval(() => {
  const outbox = path("outbox.jsonl");
  if (existsSync(outbox)) {
    const raw = readFileSync(outbox, "utf8");
    if (raw.trim() !== "") {
      writeFileSync(outbox, "");
      for (const line of raw.split("\\n").filter((line) => line !== "")) {
        try { send(JSON.parse(line)); } catch {}
      }
    }
  }
  if (active !== null && existsSync(path("release-prompt"))) {
    const cut = active;
    active = null;
    send({ jsonrpc: "2.0", id: cut.id, result: { stopReason: "end_turn" } });
  }
}, 10);
log("argv.log", process.argv.slice(2));
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk);
  let at = buffer.indexOf("\\n");
  while (at !== -1) {
    const message = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    at = buffer.indexOf("\\n");
    if (message.method === "initialize") {
      log("initialize.log", message.params);
      const advertised = caps();
      const omitted = existsSync(path("no-method-clear"))
        ? "mcode/session/goal/clear"
        : existsSync(path("no-method-get"))
          ? "mcode/session/goal/get"
          : null;
      const meta = {
        "minimax-code/extensions": {
          version: 1,
          methods: existsSync(path("legacy")) ? [] : goalMethods.filter((method) => method !== omitted),
          notifications: ["mcode/session/goal_update"],
        },
        ...(advertised === undefined ? {} : { "minimax-code/goalCapabilities": advertised }),
      };
      send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, ...(existsSync(path("legacy")) ? {} : { _meta: meta }) } });
    } else if (message.method === "session/new") {
      log("sessions.log", message.params);
      send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "fake-1" } });
    } else if (message.method === "session/load") {
      log("sessions.log", message.params);
      const advertised = caps();
      if (goal !== null && goal.status === "active" && advertised && advertised.pauseOnRestart) {
        goal = { ...goal, status: "paused", statusReason: { status: "paused", reason: "restarted" }, updatedAt: nextUpdated() };
        saveGoal(goal);
      }
      send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "fake-1", configOptions: [] } });
    } else if (message.method === "session/set_config_option") {
      send({ jsonrpc: "2.0", id: message.id, result: {} });
    } else if (message.method === "session/prompt") {
      log("prompts.log", message.params);
      const meta = message.params._meta;
      const goalMeta = meta && (meta["minimax-code/goal"] !== undefined ? meta["minimax-code/goal"] : meta["ncode/goal"]);
      if (message.params.prompt[0] && message.params.prompt[0].text === "stall") {
        send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
        continue;
      }
      if (goalMeta !== undefined && !existsSync(path("ignore-goal-meta"))) {
        const created = baseGoal({ ...goalMeta, goalId: "goal-prompt" });
        saveGoal(created);
        send({ jsonrpc: "2.0", method: "mcode/session/goal_update", params: { sessionId: "fake-1", goal: created } });
      }
      if (existsSync(path("die-on-prompt"))) process.exit(2);
      active = { id: message.id, text: message.params.prompt[0] ? message.params.prompt[0].text : "" };
      if (existsSync(path("hold-prompt")) || active.text === "hang") continue;
      const cut = active;
      setTimeout(() => {
        if (active === cut) {
          active = null;
          send({ jsonrpc: "2.0", id: cut.id, result: { stopReason: "end_turn" } });
        }
      }, 20);
    } else if (message.method === "session/cancel") {
      log("cancel.log", message.params);
      const advertised = caps();
      if (goal !== null && goal.status === "active" && advertised && advertised.cancelPausesGoal) {
        goal = { ...goal, status: "paused", statusReason: { status: "paused", reason: "user_requested" }, updatedAt: nextUpdated() };
        saveGoal(goal);
        send({ jsonrpc: "2.0", method: "mcode/session/goal_update", params: { sessionId: "fake-1", goal } });
      }
      const cut = active;
      if (cut !== null) {
        active = null;
        setTimeout(() => send({ jsonrpc: "2.0", id: cut.id, result: { stopReason: "cancelled" } }), 10);
      }
    } else if (message.method === "mcode/session/goal/get") {
      log("goal-rpc.log", { method: message.method, ...message.params });
      send({ jsonrpc: "2.0", id: message.id, result: { goal } });
    } else if (message.method === "mcode/session/goal/create") {
      log("goal-rpc.log", { method: message.method, ...message.params });
      const created = baseGoal(message.params);
      saveGoal(created);
      send({ jsonrpc: "2.0", id: message.id, result: { goal: created } });
    } else if (message.method === "mcode/session/goal/patch") {
      log("goal-rpc.log", { method: message.method, ...message.params });
      if (goal === null) {
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "no goal" } });
      } else {
        const next = { ...goal };
        if (message.params.status !== undefined) {
          next.status = message.params.status;
          if (message.params.status === "active") next.statusReason = null;
          else if (message.params.status === "complete") next.statusReason = { status: "complete", reason: "worker_proposal" };
          else if (message.params.status === "paused") next.statusReason = { status: "paused", reason: "user_requested" };
          else if (message.params.status === "blocked") next.statusReason = { status: "blocked", reason: "worker_reported" };
          else if (message.params.status === "budget_limited") next.statusReason = { status: "budget_limited", reason: "token" };
          else if (message.params.status === "usage_limited") next.statusReason = { status: "usage_limited", reason: "provider_quota" };
        }
        for (const key of ["objective", "tokenBudget", "turnBudget", "timeBudgetSeconds", "verifyCommand", "verifyTimeoutSeconds", "verificationMode"]) {
          if (message.params[key] !== undefined) next[key] = message.params[key];
        }
        next.updatedAt = nextUpdated();
        saveGoal(next);
        send({ jsonrpc: "2.0", id: message.id, result: { goal: next } });
      }
    } else if (message.method === "mcode/session/goal/clear") {
      log("goal-rpc.log", { method: message.method, ...message.params });
      const cleared = goal !== null;
      saveGoal(null);
      send({ jsonrpc: "2.0", id: message.id, result: { cleared } });
    } else if (message.id !== undefined) {
      send({ jsonrpc: "2.0", id: message.id, result: {} });
    }
  }
}
`;

async function fakeControl(options?: {
  readonly legacy?: boolean;
  readonly files?: Readonly<Record<string, string>>;
  readonly turnTimeoutMs?: number;
  readonly cancelGraceMs?: number;
  readonly callTimeoutMs?: number;
}): Promise<McodeSessionControl> {
  dir = await tempDir("mcode-goal");
  if (options?.legacy === true) await writeFile(join(dir, "legacy"), "");
  for (const [name, content] of Object.entries(options?.files ?? {})) {
    await writeFile(join(dir, name), content);
  }
  const binary = join(dir, "mcode");
  await writeFile(binary, FAKE_GOAL_AGENT);
  await chmod(binary, 0o755);
  return createMinimaxAcpControl(
    {
      mode: "full",
      harness: harnessId("mcode-goal"),
      binary,
      ...(options?.turnTimeoutMs === undefined ? {} : { turnTimeoutMs: options.turnTimeoutMs }),
      ...(options?.cancelGraceMs === undefined ? {} : { cancelGraceMs: options.cancelGraceMs }),
      ...(options?.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs }),
    },
    { ...UPSTREAM_DIALECT, stopMarkedAlways: false },
  ).control;
}

function watch(target: McodeSessionControl, id: SessionId): LifeEvent[] {
  const events: LifeEvent[] = [];
  void (async () => {
    for await (const event of target.life(id)) events.push(event);
  })();
  return events;
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(10);
  }
  throw new Error("timed out waiting for the mock agent");
}

async function lines(name: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(join(dir, name), "utf8").catch(() => "");
  return raw
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function outbox(frame: unknown): void {
  appendFileSync(join(dir, "outbox.jsonl"), `${JSON.stringify(frame)}\n`);
}

function goalUpdate(goal: Record<string, unknown>): void {
  outbox({ jsonrpc: "2.0", method: "mcode/session/goal_update", params: { sessionId: "fake-1", goal } });
}

function snapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    goalId: "goal-remote",
    sessionId: "fake-1",
    objective: "remote objective",
    status: "active",
    statusReason: null,
    createdAt: 1_000,
    updatedAt: 2_000,
    tokensUsed: 10,
    turnsUsed: 1,
    timeUsedSeconds: 5,
    tokenBudget: null,
    turnBudget: null,
    timeBudgetSeconds: null,
    verifyCommand: null,
    verifyTimeoutSeconds: 120,
    verificationMode: null,
    hasKickoffAttachments: false,
    executionWait: null,
    ...overrides,
  };
}

test("goal capabilities parse and all four RPCs work with a deferred active goal", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  expect(control.goal.capabilities?.(id)).toEqual({
    version: 1,
    perGoalLimits: ["tokenBudget", "turnBudget", "timeBudgetSeconds"],
    verifyCommand: true,
    verificationModes: ["none", "evaluator", "subagent"],
    promptMetaKeys: ["minimax-code/goal", "ncode/goal"],
    deferKickoff: true,
    pauseOnRestart: true,
    cancelPausesGoal: true,
  });
  expect(await control.goal.get(id)).toEqual({ goal: null });

  const created = await control.goal.create(id, {
    objective: "ship the goal contract",
    tokenBudget: 1_000,
    turnBudget: 5,
    timeBudgetSeconds: 60,
    verifyCommand: "bun test",
    verifyTimeoutSeconds: 30,
    verificationMode: "evaluator",
    deferKickoff: true,
  });
  expect(created.goal).toMatchObject({
    goalId: "goal-11",
    objective: "ship the goal contract",
    status: "active",
    tokenBudget: 1_000,
    turnBudget: 5,
    timeBudgetSeconds: 60,
    verifyCommand: "bun test",
    verifyTimeoutSeconds: 30,
    verificationMode: "evaluator",
  });
  // A deferred active goal is not idle even though no turn is running.
  expect(await control.state(id)).toBe("running");
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.status === "active"));

  const patched = await control.goal.patch(id, {
    status: "paused",
    objective: "ship it twice",
    tokenBudget: null,
    verifyCommand: null,
    verificationMode: "none",
  });
  expect(patched.goal).toMatchObject({
    status: "paused",
    statusReason: { status: "paused", reason: "user_requested" },
    objective: "ship it twice",
    tokenBudget: null,
    verifyCommand: null,
    verificationMode: "none",
  });
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.status === "paused"));

  const calls = await lines("goal-rpc.log");
  expect(calls.map((call) => call["method"])).toEqual([
    "mcode/session/goal/get",
    "mcode/session/goal/create",
    "mcode/session/goal/patch",
  ]);
  expect(calls[1]).toMatchObject({
    sessionId: "fake-1",
    objective: "ship the goal contract",
    tokenBudget: 1_000,
    turnBudget: 5,
    timeBudgetSeconds: 60,
    verifyCommand: "bun test",
    verifyTimeoutSeconds: 30,
    verificationMode: "evaluator",
    deferKickoff: true,
  });
  expect(calls[1]).not.toHaveProperty("_meta");
  expect(calls[2]).toMatchObject({ tokenBudget: null, verifyCommand: null, verificationMode: "none" });

  expect(await control.goal.clear(id)).toEqual({ cleared: true });
  expect(await control.goal.get(id)).toEqual({ goal: null });
  expect(await control.state(id)).toBe("idle");
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal === null));
});

test("legacy mcode advertises no goals and every goal field is refused before sending", async () => {
  control = await fakeControl({ legacy: true });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  expect(control.goal.capabilities?.(id)).toBeUndefined();
  await expect(control.goal.get(id)).rejects.toBeInstanceOf(Unsupported);
  await expect(control.goal.create(id, { objective: "x" })).rejects.toBeInstanceOf(Unsupported);
  await expect(control.goal.patch(id, { status: "active" })).rejects.toBeInstanceOf(Unsupported);
  await expect(control.goal.clear(id)).rejects.toBeInstanceOf(Unsupported);
  await expect(control.send(id, "work", { goal: { objective: "x" } })).rejects.toBeInstanceOf(Unsupported);
  await expect(
    control.start({ prompt: promptFromText("work"), cwd: dir, goal: { objective: "x" } }),
  ).rejects.toBeInstanceOf(Unsupported);
  expect(await lines("prompts.log")).toEqual([]);
  expect(await lines("goal-rpc.log")).toEqual([]);

  await control.send(id, "plain");
  await waitFor(async () => (await lines("prompts.log")).length === 1);
  const prompts = await lines("prompts.log");
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).not.toHaveProperty("_meta");
});

test("methods advertised without goal capabilities are still strictly refused", async () => {
  control = await fakeControl({ files: { "no-capabilities": "" } });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  expect(control.goal.capabilities?.(id)).toBeUndefined();
  await expect(control.goal.get(id)).rejects.toBeInstanceOf(Unsupported);
  await expect(control.goal.create(id, { objective: "x" })).rejects.toBeInstanceOf(Unsupported);
  await expect(control.send(id, "work", { goal: { objective: "x" } })).rejects.toBeInstanceOf(Unsupported);
  expect(await lines("goal-rpc.log")).toEqual([]);
  expect(await lines("prompts.log")).toEqual([]);
});

test("a missing or non-1 goal capability version fails closed", async () => {
  expect(goalCapabilitiesOf({ _meta: { "minimax-code/goalCapabilities": { perGoalLimits: ["tokenBudget"] } } })).toBeUndefined();
  expect(goalCapabilitiesOf({ _meta: { "minimax-code/goalCapabilities": { version: 2, perGoalLimits: ["tokenBudget"] } } })).toBeUndefined();
  expect(goalCapabilitiesOf({ _meta: { "minimax-code/goalCapabilities": "yes" } })).toBeUndefined();
  expect(goalCapabilitiesOf({})).toBeUndefined();
  expect(
    goalCapabilitiesOf({ _meta: { "minimax-code/goalCapabilities": { version: 1, verifyCommand: true } } }),
  ).toMatchObject({ version: 1, verifyCommand: true });

  control = await fakeControl({ files: { "caps.json": JSON.stringify({ perGoalLimits: ["tokenBudget"] }) } });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  expect(control.goal.capabilities?.(id)).toBeUndefined();
  await expect(control.goal.get(id)).rejects.toBeInstanceOf(Unsupported);
  await expect(control.send(id, "work", { goal: { objective: "x" } })).rejects.toBeInstanceOf(Unsupported);
  expect(await lines("prompts.log")).toEqual([]);
});

test("every malformed goal capability advertisement leaves goals unsupported before sending", async () => {
  const cases: readonly [string, Record<string, string>][] = [
    ["empty object", { "caps.json": "{}" }],
    ["version 0", { "caps.json": JSON.stringify({ version: 0, perGoalLimits: ["tokenBudget"] }) }],
    ["version text", { "caps.json": JSON.stringify({ version: "1", perGoalLimits: ["tokenBudget"] }) }],
    ["version 2", { "caps.json": JSON.stringify({ version: 2, perGoalLimits: ["tokenBudget"] }) }],
    ["malformed", { "caps.json": JSON.stringify("yes") }],
    ["missing key with goal methods", { "no-capabilities": "" }],
  ];
  for (const [label, files] of cases) {
    control = await fakeControl({ files });
    const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
    expect(control.goal.capabilities?.(id), label).toBeUndefined();
    await expect(control.goal.get(id), label).rejects.toBeInstanceOf(Unsupported);
    await expect(control.goal.create(id, { objective: "x" }), label).rejects.toBeInstanceOf(Unsupported);
    await expect(control.goal.patch(id, { status: "active" }), label).rejects.toBeInstanceOf(Unsupported);
    await expect(control.goal.clear(id), label).rejects.toBeInstanceOf(Unsupported);
    await expect(control.send(id, "work", { goal: { objective: "x" } }), label).rejects.toBeInstanceOf(Unsupported);
    expect(await lines("goal-rpc.log"), label).toEqual([]);
    expect(await lines("prompts.log"), label).toEqual([]);
    await control.dispose();
    control = undefined;
    await rm(dir, { recursive: true, force: true });
    dir = "";
  }
});

test("a goal method missing from extensions.methods is refused before sending", async () => {
  control = await fakeControl({ files: { "no-method-clear": "" } });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  expect(control.goal.capabilities?.(id)).toBeDefined();
  expect(await control.goal.get(id)).toEqual({ goal: null });
  await expect(control.goal.clear(id)).rejects.toBeInstanceOf(Unsupported);
  expect((await lines("goal-rpc.log")).map((call) => call["method"])).toEqual(["mcode/session/goal/get"]);
  await control.dispose();
  control = undefined;
  await rm(dir, { recursive: true, force: true });
  dir = "";

  control = await fakeControl({ files: { "no-method-get": "" } });
  const started = await control.start({ prompt: promptFromText(""), cwd: dir });
  expect(control.goal.capabilities?.(started.session)).toBeDefined();
  await expect(control.goal.get(started.session)).rejects.toBeInstanceOf(Unsupported);
  await expect(control.send(started.session, "work", { goal: { objective: "x" } })).rejects.toBeInstanceOf(Unsupported);
  expect(await lines("goal-rpc.log")).toEqual([]);
  expect(await lines("prompts.log")).toEqual([]);
});

test("negotiated limits, verification modes, deferKickoff and prompt meta keys are gated", async () => {
  const caps = {
    version: 1,
    perGoalLimits: ["turnBudget"],
    verifyCommand: false,
    verificationModes: ["none"],
    promptMetaKeys: ["ncode/goal"],
    deferKickoff: false,
    pauseOnRestart: false,
    cancelPausesGoal: false,
  };
  control = await fakeControl({ files: { "caps.json": JSON.stringify(caps) } });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  await expect(control.goal.create(id, { objective: "x", tokenBudget: 10 })).rejects.toBeInstanceOf(Unsupported);
  await expect(control.goal.create(id, { objective: "x", verifyCommand: "bun test" })).rejects.toBeInstanceOf(Unsupported);
  await expect(control.goal.create(id, { objective: "x", verificationMode: "evaluator" })).rejects.toBeInstanceOf(Unsupported);
  await expect(control.goal.create(id, { objective: "x", deferKickoff: true })).rejects.toBeInstanceOf(Unsupported);
  await expect(control.send(id, "work", { goal: { objective: "x", timeBudgetSeconds: 10 } })).rejects.toBeInstanceOf(
    Unsupported,
  );
  expect(await lines("goal-rpc.log")).toEqual([]);
  expect(await lines("prompts.log")).toEqual([]);

  const created = await control.goal.create(id, { objective: "allowed", turnBudget: 3 });
  expect(created.goal).toMatchObject({ objective: "allowed", turnBudget: 3, tokenBudget: null });
  const calls = await lines("goal-rpc.log");
  expect(calls).toHaveLength(1);
  expect(calls[0]).not.toHaveProperty("deferKickoff");

  const sent = await control.send(id, "work", { goal: { objective: "alias", turnBudget: 2 } });
  expect(sent).toMatchObject({ status: "started", turn: 1 });
  await waitFor(async () => (await lines("prompts.log")).length === 1);
  const prompts = await lines("prompts.log");
  expect(prompts).toHaveLength(1);
  expect((prompts[0]?.["_meta"] as Record<string, unknown>)["ncode/goal"]).toEqual({
    objective: "alias",
    turnBudget: 2,
  });
  expect(prompts[0]?.["_meta"]).not.toHaveProperty("minimax-code/goal");
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.objective === "alias"));
});

test("one-shot prompt carries goal _meta and an identical later send is an ordinary send", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  const first = await control.send(id, "work", { goal: { objective: "one-shot", tokenBudget: 500 } });
  expect(first).toMatchObject({ status: "started", turn: 1 });
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.objective === "one-shot"));
  await waitFor(() => events.some((event) => event.kind === "turn-ended"));
  const prompts = await lines("prompts.log");
  expect(prompts).toHaveLength(1);
  expect((prompts[0]?.["_meta"] as Record<string, unknown>)["minimax-code/goal"]).toEqual({
    objective: "one-shot",
    tokenBudget: 500,
  });

  const retried = await control.send(id, "work", { goal: { objective: "one-shot", tokenBudget: 500 } });
  expect(retried.status).toBe("started");
  await waitFor(async () => (await lines("prompts.log")).length === 2);
  expect(await lines("prompts.log")).toHaveLength(2);
  expect((await lines("goal-rpc.log")).some((call) => call["method"] === "mcode/session/goal/get")).toBe(false);
});

test("a start with a prompt and goal budgets carries the prompt meta without an objective", async () => {
  control = await fakeControl();
  const started = await control.start({
    prompt: promptFromText("kick off"),
    cwd: dir,
    goal: { tokenBudget: 77, verificationMode: "evaluator" },
  });
  expect(started.first).toMatchObject({ status: "started", turn: 1 });
  await waitFor(async () => (await lines("prompts.log")).length === 1);
  const prompt = (await lines("prompts.log"))[0];
  expect((prompt?.["_meta"] as Record<string, unknown>)["minimax-code/goal"]).toEqual({
    tokenBudget: 77,
    verificationMode: "evaluator",
  });
});

test("an unrelated pre-existing goal does not make an initial goal prompt handled", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await control.goal.create(id, { objective: "shared objective" });
  const sent = await control.send(id, "work", { goal: { objective: "shared objective" } });
  expect(sent).toMatchObject({ status: "started", turn: 1 });
  await waitFor(async () => (await lines("prompts.log")).length === 1);
  expect(await lines("prompts.log")).toHaveLength(1);
});

test("an ambiguous goal prompt retry checks goal/get and handles only a new matching goal", async () => {
  control = await fakeControl({ callTimeoutMs: 300 });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  await control.send(id, "stall");
  await waitFor(async () => (await control!.state(id)) === "idle");
  const huge = "x".repeat(4_000_000);
  await expect(
    control.send(id, huge, { goal: { objective: "retry goal", tokenBudget: 10 } }),
  ).rejects.toMatchObject({ code: "InputPossiblySent" });
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.objective === "retry goal"));
  const retried = await control.send(id, huge, { goal: { objective: "retry goal", tokenBudget: 10 } });
  expect(retried.status).toBe("handled");
  expect(await lines("prompts.log")).toHaveLength(2);
  expect((await lines("goal-rpc.log")).filter((call) => call["method"] === "mcode/session/goal/get")).toHaveLength(1);
});

test("an ambiguous retry with the same objective as a known pre-existing goal is resent", async () => {
  control = await fakeControl({ callTimeoutMs: 300 });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  await control.goal.create(id, { objective: "pre-existing" });
  await writeFile(join(dir, "ignore-goal-meta"), "");
  await control.send(id, "stall");
  await waitFor(() => events.filter((event) => event.kind === "turn-ended").length >= 1);
  const huge = "x".repeat(4_000_000);
  await expect(
    control.send(id, huge, { goal: { objective: "pre-existing" } }),
  ).rejects.toMatchObject({ code: "InputPossiblySent" });
  await waitFor(async () => (await lines("prompts.log")).length === 2);
  await Bun.sleep(100);
  await rm(join(dir, "ignore-goal-meta"));
  const retried = await control.send(id, huge, { goal: { objective: "pre-existing" } });
  expect(retried).toMatchObject({ status: "started" });
  await waitFor(async () => (await lines("prompts.log")).length === 3);
  expect(await lines("prompts.log")).toHaveLength(3);
});

test("an ambiguous landed goal prompt never swallows a later prompt with different text", async () => {
  control = await fakeControl({ callTimeoutMs: 300 });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  await control.send(id, "stall");
  await waitFor(() => events.filter((event) => event.kind === "turn-ended").length >= 1);
  const huge = "x".repeat(4_000_000);
  await expect(
    control.send(id, huge, { goal: { objective: "w1 goal", tokenBudget: 5 } }),
  ).rejects.toMatchObject({ code: "InputPossiblySent" });
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.objective === "w1 goal"));
  await waitFor(() => events.filter((event) => event.kind === "turn-ended").length >= 2);
  const other = await control.send(id, "unrelated follow-up", { goal: { objective: "w1 goal", tokenBudget: 5 } });
  expect(other).toMatchObject({ status: "started" });
  await waitFor(async () => (await lines("prompts.log")).length === 3);
  expect(await lines("prompts.log")).toHaveLength(3);
});

test("an ambiguous landed goal prompt never swallows a later prompt with different attachments", async () => {
  control = await fakeControl({ callTimeoutMs: 300 });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  await control.send(id, "stall");
  await waitFor(() => events.filter((event) => event.kind === "turn-ended").length >= 1);
  const huge = "x".repeat(4_000_000);
  await expect(
    control.send(id, huge, { goal: { objective: "w1 attachment", tokenBudget: 5 } }),
  ).rejects.toMatchObject({ code: "InputPossiblySent" });
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.objective === "w1 attachment"));
  await waitFor(() => events.filter((event) => event.kind === "turn-ended").length >= 2);
  const image = { kind: "image" as const, source: { base64: "aGVsbG8=", mime: "image/png" } };
  const other = await control.send(id, huge, {
    attachments: [image],
    goal: { objective: "w1 attachment", tokenBudget: 5 },
  });
  expect(other).toMatchObject({ status: "started" });
  await waitFor(async () => (await lines("prompts.log")).length === 3);
  const prompt = (await lines("prompts.log"))[2];
  expect(prompt?.["prompt"]).toEqual(
    expect.arrayContaining([expect.objectContaining({ type: "image", data: "aGVsbG8=", mimeType: "image/png" })]),
  );
});

test("out-of-order goal updates reconcile by updatedAt and stale snapshots are dropped", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  const base = Date.now() + 1_000;
  goalUpdate(snapshot({ goalId: "goal-ooo", objective: "newer", status: "paused", statusReason: { status: "paused", reason: "user_requested" }, updatedAt: base + 100 }));
  goalUpdate(snapshot({ goalId: "goal-ooo", objective: "stale", status: "active", updatedAt: base + 50 }));
  goalUpdate(snapshot({ goalId: "goal-ooo", objective: "duplicate", status: "active", updatedAt: base + 100 }));
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.objective === "newer"));
  await Bun.sleep(100);
  const goals = events.flatMap((event) => (event.kind === "goal" && event.goal !== null ? [event.goal] : []));
  expect(goals.map((goal) => goal.objective)).toEqual(["newer"]);
  expect(goals[0]?.updatedAt).toBe(base + 100);
});

test("malformed goal_update surfaces as an unknown variant without crashing the stream", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  goalUpdate({ goalId: "broken" });
  await waitFor(() => events.some((event) => event.kind === "unknown"));
  const unknown = events.find((event) => event.kind === "unknown");
  expect(unknown).toMatchObject({
    kind: "unknown",
    protocol: "acp-1.3.0/mcode",
    variant: "mcode/session/goal_update",
  });
  expect(events.some((event) => event.kind === "goal")).toBe(false);
});

test("a goal_update on a legacy agent without goal capabilities is an unknown variant", async () => {
  control = await fakeControl({ legacy: true });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  goalUpdate(snapshot({ goalId: "legacy-goal", updatedAt: Date.now() + 100 }));
  await waitFor(() => events.some((event) => event.kind === "unknown"));
  expect(events.find((event) => event.kind === "unknown")).toMatchObject({
    kind: "unknown",
    protocol: "acp-1.3.0/mcode",
    variant: "mcode/session/goal_update",
  });
  expect(events.some((event) => event.kind === "goal")).toBe(false);
});

test("a new goalId replaces the current goal even with an equal or lower epoch", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  const base = Date.now() + 1_000;
  goalUpdate(snapshot({ goalId: "goal-a", objective: "first", updatedAt: base + 100 }));
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.goalId === "goal-a"));
  goalUpdate(snapshot({ goalId: "goal-b", objective: "second", updatedAt: base + 50 }));
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.goalId === "goal-b"));
  goalUpdate(snapshot({ goalId: "goal-c", objective: "third", updatedAt: base + 50 }));
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.goalId === "goal-c"));
  const beforeLate = events.length;
  goalUpdate(snapshot({ goalId: "goal-a", objective: "late old goal", updatedAt: base + 200 }));
  await Bun.sleep(100);
  expect(events.slice(beforeLate).some((event) => event.kind === "goal")).toBe(false);
  const goals = events.flatMap((event) => (event.kind === "goal" && event.goal !== null ? [event.goal] : []));
  expect(goals.map((goal) => goal.goalId)).toEqual(["goal-a", "goal-b", "goal-c"]);
  expect(goals.map((goal) => goal.updatedAt)).toEqual([base + 100, base + 50, base + 50]);
});

test("a cleared goal id is tombstoned against late snapshots while a new goal id revives", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  const created = await control.goal.create(id, { objective: "to clear" });
  const clearedId = created.goal.goalId;
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.goalId === clearedId));
  expect(await control.goal.clear(id)).toEqual({ cleared: true });
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal === null));
  const afterClear = events.length;
  goalUpdate(snapshot({ goalId: clearedId, objective: "late revival", updatedAt: Date.now() + 5_000 }));
  await Bun.sleep(150);
  expect(events.slice(afterClear).some((event) => event.kind === "goal")).toBe(false);
  expect(await control.state(id)).toBe("idle");
  goalUpdate(snapshot({ goalId: "goal-revived", objective: "fresh goal", updatedAt: 100 }));
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.goalId === "goal-revived"));
  expect(await control.state(id)).toBe("running");
});

test("commandCheck and fullOutputRef are preserved verbatim on a goal update", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  const verification = {
    backend: "command",
    verdict: "not_met",
    reason: "the suite failed",
    missing: ["test alpha", "test beta"],
    notMetStreak: 2,
    at: 9_000,
    commandCheck: {
      command: "bun test",
      exitCode: 1,
      timedOut: false,
      durationMs: 123.5,
      passed: false,
      outputExcerpt: "preview of failures",
      fullOutputRef: "art://cmd-output/deadbeef?full=1",
      totalChars: 500_000,
      readHint: "read artifact art://cmd-output/deadbeef?full=1",
    },
  };
  goalUpdate(snapshot({ goalId: "goal-verify", updatedAt: Date.now() + 500, lastVerification: verification }));
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.goalId === "goal-verify"));
  const event = events.find((item) => item.kind === "goal" && item.goal?.goalId === "goal-verify");
  expect(event?.kind === "goal" ? event.goal?.lastVerification : undefined).toEqual(verification);
  expect(event?.kind === "goal" ? event.goal?.lastVerification?.commandCheck?.fullOutputRef : undefined).toBe(
    "art://cmd-output/deadbeef?full=1",
  );
});

test("a budget_limited goal is rearmed by clearing or raising its cap via patch", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  await control.goal.create(id, { objective: "budgeted", tokenBudget: 100 });
  const limited = await control.goal.patch(id, { status: "budget_limited" });
  expect(limited.goal).toMatchObject({
    status: "budget_limited",
    statusReason: { status: "budget_limited", reason: "token" },
    tokenBudget: 100,
  });
  const rearmed = await control.goal.patch(id, { status: "active", tokenBudget: null });
  expect(rearmed.goal).toMatchObject({ status: "active", statusReason: null, tokenBudget: null });
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.status === "active" && event.goal.tokenBudget === null));
});

test("cancelling a turn that pauses its goal is a clean pause, not a failed retryable turn", async () => {
  control = await fakeControl({ files: { "cancel-pauses-goal": "" } });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  await control.goal.create(id, { objective: "cancellable" });
  await control.send(id, "hang");
  await waitFor(async () => (await control!.state(id)) === "running");
  await control.interrupt(id);
  await waitFor(() => events.some((event) => event.kind === "turn-ended"));
  const ended = events.find((event) => event.kind === "turn-ended");
  expect(ended).toMatchObject({ kind: "turn-ended", outcome: "completed" });
  expect(ended?.kind === "turn-ended" ? ended.failure : "x").toBeUndefined();
  const paused = events.find((event) => event.kind === "goal" && event.goal?.status === "paused");
  expect(paused?.kind === "goal" ? paused.goal?.statusReason : undefined).toEqual({
    status: "paused",
    reason: "user_requested",
  });
  expect(await lines("cancel.log")).toHaveLength(1);
});

test("an active goal outlives the client turn timer without a timeout cancel", async () => {
  control = await fakeControl({ turnTimeoutMs: 80, cancelGraceMs: 50 });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  await control.goal.create(id, { objective: "long running", timeBudgetSeconds: 12 * 3600 });
  await control.send(id, "hang");
  await Bun.sleep(350);
  expect(await lines("cancel.log")).toEqual([]);
  expect(events.some((event) => event.kind === "turn-ended")).toBe(false);
  expect(await control.state(id)).toBe("running");
  await writeFile(join(dir, "release-prompt"), "");
  await waitFor(() => events.some((event) => event.kind === "turn-ended"));
  expect(events.find((event) => event.kind === "turn-ended")).toMatchObject({ outcome: "completed" });
});

test("the turn timer resumes once a goal leaves active", async () => {
  control = await fakeControl({ turnTimeoutMs: 100, cancelGraceMs: 50 });
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  await control.goal.create(id, { objective: "active then complete" });
  await control.send(id, "hang");
  await Bun.sleep(250);
  expect(await lines("cancel.log")).toEqual([]);
  await control.goal.patch(id, { status: "complete" });
  await waitFor(() => events.some((event) => event.kind === "turn-ended"));
  const ended = events.find((event) => event.kind === "turn-ended");
  expect(ended).toMatchObject({
    kind: "turn-ended",
    outcome: "failed",
    failure: { kind: "harness", code: "timeout" },
  });
  expect(await lines("cancel.log")).toHaveLength(1);
});

test("cold resume queries goal/get and surfaces paused(restarted) until an explicit patch resumes it", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await control.goal.create(id, { objective: "survive restart" });
  await control.stop(id);
  await control.resume(id, { cwd: dir });
  const events = watch(control, id);
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.status === "paused"));
  const paused = events.find((event) => event.kind === "goal" && event.goal?.status === "paused");
  expect(paused?.kind === "goal" ? paused.goal?.statusReason : undefined).toEqual({
    status: "paused",
    reason: "restarted",
  });
  expect(await control.state(id)).toBe("idle");
  const fetched = await control.goal.get(id);
  expect(fetched.goal).toMatchObject({ status: "paused", statusReason: { status: "paused", reason: "restarted" } });
  const resumed = await control.goal.patch(id, { status: "active" });
  expect(resumed.goal.status).toBe("active");
  expect(await control.state(id)).toBe("running");
});

test("a start without a prompt and a goal creates it, while a missing objective is refused", async () => {
  control = await fakeControl();
  const started = await control.start({
    prompt: promptFromText(""),
    cwd: dir,
    goal: { objective: "start only", tokenBudget: 5 },
  });
  expect(started.first).toBeUndefined();
  expect(await control.state(started.session)).toBe("running");
  expect(await lines("prompts.log")).toEqual([]);
  expect(await lines("goal-rpc.log")).toMatchObject([
    { method: "mcode/session/goal/create", objective: "start only", tokenBudget: 5 },
  ]);
  expect((await control.goal.get(started.session)).goal).toMatchObject({
    objective: "start only",
    tokenBudget: 5,
  });
  const before = (await lines("goal-rpc.log")).length;
  await expect(
    control.start({ prompt: promptFromText(""), cwd: dir, goal: { tokenBudget: 5 } }),
  ).rejects.toBeInstanceOf(Unsupported);
  expect((await lines("goal-rpc.log")).length).toBe(before);
  expect(await lines("prompts.log")).toEqual([]);
});

test("a warm resume with a prompt sends goal meta and without a prompt creates or refuses by objective", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  await control.resume(id, {
    cwd: dir,
    prompt: promptFromText("warm prompt"),
    goal: { objective: "warm goal", tokenBudget: 11 },
  });
  await waitFor(async () => (await lines("prompts.log")).length === 1);
  const prompt = (await lines("prompts.log"))[0];
  expect((prompt?.["_meta"] as Record<string, unknown>)["minimax-code/goal"]).toEqual({
    objective: "warm goal",
    tokenBudget: 11,
  });
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.objective === "warm goal"));
  await waitFor(() => events.some((event) => event.kind === "turn-ended"));
  await control.resume(id, { cwd: dir, goal: { objective: "warm create", tokenBudget: 12 } });
  await waitFor(() =>
    events.some((event) => event.kind === "goal" && event.goal?.objective === "warm create"),
  );
  expect((await control.goal.get(id)).goal).toMatchObject({ objective: "warm create", tokenBudget: 12 });
  expect(await lines("prompts.log")).toHaveLength(1);
  const before = (await lines("goal-rpc.log")).length;
  await expect(control.resume(id, { cwd: dir, goal: { tokenBudget: 13 } })).rejects.toBeInstanceOf(Unsupported);
  expect((await lines("goal-rpc.log")).length).toBe(before);
});

test("a cold resume with a prompt sends goal meta and without a prompt creates or refuses by objective", async () => {
  control = await fakeControl();
  const started = await control.start({ prompt: promptFromText(""), cwd: dir });
  const id = started.session;
  await control.stop(id);
  await control.resume(id, {
    cwd: dir,
    prompt: promptFromText("cold prompt"),
    goal: { objective: "cold goal", tokenBudget: 21 },
  });
  const events = watch(control, id);
  await waitFor(async () => (await lines("prompts.log")).length === 1);
  const prompt = (await lines("prompts.log"))[0];
  expect((prompt?.["_meta"] as Record<string, unknown>)["minimax-code/goal"]).toEqual({
    objective: "cold goal",
    tokenBudget: 21,
  });
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.objective === "cold goal"));
  await control.stop(id);
  await control.resume(id, { cwd: dir, goal: { objective: "cold create", tokenBudget: 22 } });
  expect((await control.goal.get(id)).goal).toMatchObject({ objective: "cold create", tokenBudget: 22 });
  expect(await lines("prompts.log")).toHaveLength(1);
  await control.stop(id);
  await expect(control.resume(id, { cwd: dir, goal: { tokenBudget: 23 } })).rejects.toBeInstanceOf(Unsupported);
});

test("both control kinds advertise goal capability on the registered sides", () => {
  expect(mcodeKind.capabilities.control.goal.supported).toBe(true);
  expect(mcodeSides.control?.goal).toBe(true);
});
