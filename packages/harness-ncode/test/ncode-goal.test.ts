/**
 * Offline mock-ACP coverage for Session Goals on the Ncode fork adapter.
 */

import { afterEach, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Unsupported, harnessId, promptFromText } from "@niwa-labs/harness";
import type { LifeEvent, SessionId } from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import { ncodeControl, ncodeKind, ncodeSides } from "../src/index.ts";
import type { NcodeSessionControl } from "../src/index.ts";

let dir = "";
let control: NcodeSessionControl | undefined;

afterEach(async () => {
  await control?.dispose();
  control = undefined;
  if (dir !== "") await rm(dir, { recursive: true, force: true });
  dir = "";
});

const FAKE_NCODE_GOAL = `#!/usr/bin/env bun
const decoder = new TextDecoder();
const { appendFileSync, existsSync, readFileSync, writeFileSync } = await import("node:fs");
const { join } = await import("node:path");
const path = (name) => join(process.cwd(), name);
const readJson = (name, fallback) => { try { return JSON.parse(readFileSync(path(name), "utf8")); } catch { return fallback; } };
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
const caps = () => existsSync(path("legacy")) ? undefined : defaultCaps;
const goalMethods = ["mcode/session/goal/get", "mcode/session/goal/create", "mcode/session/goal/patch", "mcode/session/goal/clear"];
let goal = readJson("goal-state.json", null);
let goalSeq = 20;
let detachedTurnId;
const nextUpdated = () => Math.max(Date.now(), ((goal && goal.updatedAt) || 0) + 1);
const saveGoal = (next) => {
  goal = next;
  writeFileSync(path("goal-state.json"), JSON.stringify(next));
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
}, 10);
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
      const methods = existsSync(path("legacy"))
        ? ["mcode/session/turn_status", "session/history"]
        : [
            "mcode/session/turn_status",
            "session/history",
            ...(existsSync(path("turn-result")) ? ["mcode/session/turn_result"] : []),
            ...goalMethods,
          ];
      const meta = {
        "minimax-code/extensions": { version: 1, methods, notifications: ["mcode/session/goal_update"] },
        ...(advertised === undefined ? {} : { "minimax-code/goalCapabilities": advertised }),
      };
      send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentInfo: { name: "minimax-code", title: "MiniMax Code", version: "0.7.2" }, _meta: meta } });
    } else if (message.method === "mcode/session/turn_status") {
      const busy = active !== null || existsSync(path("foreign-turn"));
      send({ jsonrpc: "2.0", id: message.id, result: { activeTurn: busy ? { turnId: "t0", busyReason: "turn", locallyOwned: true } : null, latestActivity: null, queue: { pendingCount: 0, paused: false } } });
    } else if (message.method === "mcode/session/turn_result") {
      const ready = existsSync(path("release"));
      const result = message.params.turnId !== detachedTurnId
        ? { status: "missing" }
        : !ready
          ? { status: "pending" }
          : { status: "completed", answer: "ok" };
      send({ jsonrpc: "2.0", id: message.id, result });
    } else if (message.method === "session/history") {
      send({ jsonrpc: "2.0", id: message.id, result: { entries: [] } });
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
      if (goalMeta !== undefined) {
        const created = baseGoal({ ...goalMeta, goalId: "goal-prompt" });
        saveGoal(created);
        send({ jsonrpc: "2.0", method: "mcode/session/goal_update", params: { sessionId: "fake-1", goal: created } });
      }
      if (message.params.prompt[0] && message.params.prompt[0].text === "detach") {
        detachedTurnId = meta && meta["minimax-code/turnId"];
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "Lost stream", data: { code: "turn_detached", turnId: detachedTurnId } } });
        continue;
      }
      active = { id: message.id, text: message.params.prompt[0] ? message.params.prompt[0].text : "" };
      if (active.text === "hang") continue;
      const cut = active;
      active = null;
      setTimeout(() => send({ jsonrpc: "2.0", id: cut.id, result: { stopReason: "end_turn" } }), 20);
    } else if (message.method === "session/cancel") {
      log("cancel.log", message.params);
      if (goal !== null && goal.status === "active") {
        goal = { ...goal, status: "paused", statusReason: { status: "paused", reason: "user_requested" }, updatedAt: nextUpdated() };
        saveGoal(goal);
        send({ jsonrpc: "2.0", method: "mcode/session/goal_update", params: { sessionId: "fake-1", goal } });
      }
      const cut = active;
      active = null;
      if (cut !== null) setTimeout(() => send({ jsonrpc: "2.0", id: cut.id, result: { stopReason: "cancelled" } }), 10);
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
      if (goal === null) send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "no goal" } });
      else {
        const next = { ...goal };
        if (message.params.status !== undefined) {
          next.status = message.params.status;
          if (message.params.status === "active") next.statusReason = null;
          else if (message.params.status === "paused") next.statusReason = { status: "paused", reason: "user_requested" };
          else if (message.params.status === "complete") next.statusReason = { status: "complete", reason: "worker_proposal" };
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
  readonly turnTimeoutMs?: number;
  readonly cancelGraceMs?: number;
}): Promise<NcodeSessionControl> {
  dir = await tempDir("ncode-goal");
  if (options?.legacy === true) await writeFile(join(dir, "legacy"), "");
  const binary = join(dir, "ncode");
  await writeFile(binary, FAKE_NCODE_GOAL);
  await chmod(binary, 0o755);
  return ncodeControl({
    mode: "full",
    harness: harnessId("ncode-goal"),
    binary,
    ...(options?.turnTimeoutMs === undefined ? {} : { turnTimeoutMs: options.turnTimeoutMs }),
    ...(options?.cancelGraceMs === undefined ? {} : { cancelGraceMs: options.cancelGraceMs }),
  });
}

function watch(target: NcodeSessionControl, id: SessionId): LifeEvent[] {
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
  throw new Error("timed out waiting for the mock ncode agent");
}

async function lines(name: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(join(dir, name), "utf8").catch(() => "");
  return raw
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("ncode negotiates goals, runs the RPCs and carries goal _meta on its prompt", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  expect(ncodeKind.capabilities.control.goal.supported).toBe(true);
  expect(ncodeSides.control?.goal).toBe(true);
  expect(control.goal.capabilities?.(id)).toMatchObject({
    version: 1,
    perGoalLimits: ["tokenBudget", "turnBudget", "timeBudgetSeconds"],
    promptMetaKeys: ["minimax-code/goal", "ncode/goal"],
  });
  const created = await control.goal.create(id, { objective: "ncode goal", tokenBudget: 2_000 });
  expect(created.goal).toMatchObject({ objective: "ncode goal", tokenBudget: 2_000, status: "active" });
  expect(await control.state(id)).toBe("running");
  const patched = await control.goal.patch(id, { tokenBudget: 3_000, status: "paused" });
  expect(patched.goal).toMatchObject({ tokenBudget: 3_000, status: "paused" });
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.status === "paused"));

  const sent = await control.send(id, "work", { goal: { objective: "ncode one-shot", turnBudget: 4 } });
  expect(sent).toMatchObject({ status: "started", turn: 1 });
  await waitFor(async () => (await lines("prompts.log")).length === 1);
  const prompt = (await lines("prompts.log"))[0];
  expect((prompt?.["_meta"] as Record<string, unknown>)["minimax-code/goal"]).toEqual({
    objective: "ncode one-shot",
    turnBudget: 4,
  });
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.objective === "ncode one-shot"));
  await waitFor(() => events.some((event) => event.kind === "turn-ended"));
  expect(await control.goal.clear(id)).toEqual({ cleared: true });
  expect(await control.goal.get(id)).toEqual({ goal: null });
  expect(await control.state(id)).toBe("idle");
});

test("ncode treats a cancelled goal turn as a clean pause and refuses legacy goals", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  await control.goal.create(id, { objective: "cancellable ncode" });
  await control.send(id, "hang");
  await waitFor(async () => (await control!.state(id)) === "running");
  await control.interrupt(id);
  await waitFor(() => events.some((event) => event.kind === "turn-ended"));
  const ended = events.find((event) => event.kind === "turn-ended");
  expect(ended).toMatchObject({ outcome: "completed" });
  expect(ended?.kind === "turn-ended" ? ended.failure : "x").toBeUndefined();
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.status === "paused"));

  await control.dispose();
  control = await fakeControl({ legacy: true });
  const legacy = await control.start({ prompt: promptFromText(""), cwd: dir });
  expect(control.goal.capabilities?.(legacy.session)).toBeUndefined();
  await expect(control.goal.get(legacy.session)).rejects.toBeInstanceOf(Unsupported);
  await expect(control.send(legacy.session, "work", { goal: { objective: "x" } })).rejects.toBeInstanceOf(Unsupported);
});

test("ncode cold resume surfaces paused(restarted) from goal/get", async () => {
  control = await fakeControl();
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  await control.goal.create(id, { objective: "ncode restart" });
  await control.stop(id);
  await control.resume(id, { cwd: dir });
  const events = watch(control, id);
  await waitFor(() => events.some((event) => event.kind === "goal" && event.goal?.status === "paused"));
  const paused = events.find((event) => event.kind === "goal" && event.goal?.status === "paused");
  expect(paused?.kind === "goal" ? paused.goal?.statusReason : undefined).toEqual({
    status: "paused",
    reason: "restarted",
  });
  expect((await control.goal.get(id)).goal).toMatchObject({
    status: "paused",
    statusReason: { status: "paused", reason: "restarted" },
  });
});

test("ncode extends the native turn poll deadline while a goal is active", async () => {
  control = await fakeControl({ turnTimeoutMs: 100, cancelGraceMs: 50 });
  await writeFile(join(dir, "turn-result"), "");
  const { session: id } = await control.start({ prompt: promptFromText(""), cwd: dir });
  const events = watch(control, id);
  await control.goal.create(id, { objective: "native poll active" });
  await control.send(id, "detach");
  await Bun.sleep(1_300);
  expect(await lines("cancel.log")).toEqual([]);
  expect(events.some((event) => event.kind === "turn-ended")).toBe(false);
  expect(await control.state(id)).toBe("running");
  await writeFile(join(dir, "release"), "");
  await waitFor(() => events.some((event) => event.kind === "turn-ended"));
  expect(events.find((event) => event.kind === "turn-ended")).toMatchObject({ outcome: "completed" });
});

test("ncode extends the foreign turn poll deadline while a goal is active", async () => {
  control = await fakeControl({ turnTimeoutMs: 100, cancelGraceMs: 300 });
  const started = await control.start({ prompt: promptFromText(""), cwd: dir });
  const id = started.session;
  await control.stop(id);
  await writeFile(join(dir, "foreign-turn"), "");
  await control.resume(id, { cwd: dir });
  const events = watch(control, id);
  await control.goal.create(id, { objective: "foreign poll active" });
  await Bun.sleep(1_300);
  expect(await lines("cancel.log")).toEqual([]);
  expect(events.some((event) => event.kind === "turn-ended")).toBe(false);
  expect(await control.state(id)).toBe("running");
  await rm(join(dir, "foreign-turn"));
  await waitFor(() => events.some((event) => event.kind === "turn-ended"));
  expect(events.find((event) => event.kind === "turn-ended")).toMatchObject({ outcome: "completed" });
});
