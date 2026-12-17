// The programmable actor harness: every turn input and environment part, virtual time and races,
// controlled faults, life events, transcripts read by the reading side, real host tool calls and
// nested readable history.

import { afterEach, expect, test } from "bun:test";
import { z } from "zod";

import { action, actionName } from "@niwa-labs/core";
import type { StoredRecord } from "@niwa-labs/core";
import { history } from "@niwa-labs/history";
import { createNiwa } from "@niwa-labs/host";
import type { Host } from "@niwa-labs/host";
import { messages } from "@niwa-labs/messages";
import { plugin } from "@niwa-labs/plugin";
import type { Plugin } from "@niwa-labs/plugin";
import { requests } from "@niwa-labs/requests";
import { sessions } from "@niwa-labs/sessions";
import { tasks } from "@niwa-labs/tasks";
import { timers } from "@niwa-labs/timer";
import { AskAnswerValidationError } from "@niwa-labs/harness";
import type {
  HarnessBinding,
  Locator,
  Prompt,
  SessionEvent,
  SessionId,
  SessionReading,
  SessionRecord,
} from "@niwa-labs/harness";

import {
  ActorWaitTimeoutError,
  actorHarness,
  eventually,
  openBoxes,
  tempHome,
  testClock,
} from "../src/index.ts";
import type { ActorTurnContext, ActorTurnResult, TestClock } from "../src/index.ts";

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

const promptFrom = (text: string, attachments?: Prompt["attachments"]): Prompt => ({
  sections: [{ id: "prompt", tier: "volatile", text }],
  ...(attachments === undefined ? {} : { attachments }),
});

async function recordsOf(reading: SessionReading, id: SessionId, from?: Locator): Promise<SessionRecord[]> {
  const out: SessionRecord[] = [];
  for await (const record of reading.read(id, from)) out.push(record);
  return out;
}

async function infosOf(reading: SessionReading): Promise<Array<{ id: SessionId; title?: string; cwd?: string }>> {
  const out: Array<{ id: SessionId; title?: string; cwd?: string }> = [];
  for await (const info of reading.list()) out.push(info);
  return out;
}

/** Collect life events of one session in the background until the test ends. */
function watchLife(iterable: AsyncIterable<SessionEvent>, into: SessionEvent[]): void {
  void (async () => {
    for await (const event of iterable) into.push(event);
  })().catch(() => {});
}

const Echo = action("probe.echo", {
  description: "Echoes text and reports its caller.",
  input: z.object({ text: z.string().min(1) }),
  output: z.object({ text: z.string(), callerKind: z.string(), principalKind: z.string() }),
  recovery: "repeat",
  effect: "read",
  world: "local",
  run: (input, ctx) => ({
    text: input.text,
    callerKind: ctx.caller.kind,
    principalKind: ctx.caller.kind === "client" ? (ctx.caller.principal?.kind ?? "none") : "none",
  }),
});

const Secret = action("probe.secret", {
  description: "A host action the session is not shown.",
  input: z.object({}),
  output: z.object({ secret: z.string() }),
  recovery: "repeat",
  effect: "read",
  world: "local",
  run: () => ({ secret: "hidden" }),
});

function probePlugin(): Plugin {
  return plugin("probe", (api) => {
    api.action(Echo);
    api.action(Secret);
  });
}

const LONG_TIMING = { pollMs: 5_000, pauseMs: 600_000, endMs: 1_200_000 };

async function makeHost(): Promise<{ readonly niwa: Host; readonly home: string }> {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await niwa.close();
    await home.cleanup();
  };
  open.push(close);
  return { niwa, home: home.path };
}

async function install(niwa: Host, harnesses: readonly HarnessBinding[], extra: Plugin[] = []): Promise<void> {
  niwa.use(
    messages(),
    requests(),
    tasks(),
    timers([]),
    sessions({ harnesses, niwaMcp: { command: "true", args: [] }, sandbox: openBoxes() }),
    history({ harnesses, timing: LONG_TIMING }),
    ...extra,
  );
  await niwa.serve();
}

const call = <O>(niwa: Host, name: string, input: unknown): Promise<O> =>
  niwa.call(actionName(name), input) as Promise<O>;

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

test("actorHarness gives every turn input field, virtual time, state, life events, transcripts and ask", async () => {
  type TestState = { notes: string[]; count: number };
  const clock = testClock(1_000);
  const contexts: Array<ActorTurnContext<TestState>> = [];
  const harness = actorHarness<TestState>({
    id: "actor-a",
    role: "worker",
    clock,
    skills: ["skill.alpha", "skill.beta"],
    initialState: { notes: [], count: 0 },
    actor: (ctx) => {
      contexts.push(ctx);
      ctx.state.count += 1;
      ctx.state.notes.push(ctx.promptText);
      if (ctx.promptText.includes("ask")) {
        return { structured: { answer: "yes" }, text: "answered" };
      }
      if (ctx.turnIndex === 1) {
        ctx.emit({ kind: "activity", detail: "started work" });
        return {
          text: "first answer",
          thinking: "consider",
          usage: { input: 10, output: 4, total: 14 },
        };
      }
      return { text: `done ${String(ctx.state.count)}` };
    },
  });

  const attachments = [
    { kind: "file" as const, source: { base64: "aGVsbG8=", mime: "text/plain" }, name: "context.txt" },
  ];
  const startPrompt: Prompt = {
    sections: [
      { id: "task", tier: "volatile", text: "build the thing" },
      { id: "meta", tier: "stable", text: "context" },
    ],
    attachments,
  };
  const started = await harness.control.start({
    prompt: startPrompt,
    model: "model-x",
    effort: "high",
    cwd: "/work/project",
    mode: "auto",
    visible: { actions: ["probe.echo"], disabledTools: ["Bash"] },
  });
  expect(started.session).toEqual({ harness: "actor-a", native: "worker-session-1" });
  expect(started.first).toEqual({ status: "started", turn: 1 });
  await eventually(async () => (await harness.control.state(started.session)) === "idle");

  const first = contexts[0]!;
  expect(first.role).toBe("worker");
  expect(first.sessionId).toEqual(started.session);
  expect(first.nativeId).toBe("worker-session-1");
  expect(first.turnIndex).toBe(1);
  expect(first.prompt).toEqual(startPrompt);
  expect(first.promptText).toBe("build the thing\ncontext");
  expect(first.attachments).toEqual(attachments);
  expect(first.visibleActions).toEqual({ actions: ["probe.echo"], disabledTools: ["Bash"] });
  expect(first.loadedSkills).toEqual(["skill.alpha", "skill.beta"]);
  expect(first.model).toBe("model-x");
  expect(first.effort).toBe("high");
  expect(first.signal).toBeInstanceOf(AbortSignal);
  expect(first.signal.aborted).toBe(false);
  expect(typeof first.sleep).toBe("function");
  expect(typeof first.waitUntil).toBe("function");
  expect(typeof first.callTool).toBe("function");
  expect(typeof first.hang).toBe("function");
  expect(typeof first.crash).toBe("function");
  expect(typeof first.timeout).toBe("function");
  expect(typeof first.malformed).toBe("function");
  expect(typeof first.emit).toBe("function");
  expect(typeof first.spawnSubagent).toBe("function");
  expect(first.state).toEqual({ notes: ["build the thing\ncontext"], count: 1 });

  // The first stream of life receives the buffered turn events, in order.
  const events: SessionEvent[] = [];
  watchLife(harness.control.life(started.session), events);
  await eventually(() => events.some((event) => event.kind === "turn-ended"));
  expect(events.map((event) => event.kind)).toEqual(["turn-started", "activity", "turn-ended"]);
  const ended = events.find((event) => event.kind === "turn-ended");
  expect(ended).toMatchObject({ kind: "turn-ended", turn: 1, answer: "first answer", usage: { input: 10, output: 4, total: 14 } });

  // The reading side lists the session and reads its transcript with distinct locators.
  const info = await infosOf(harness.reading);
  expect(info).toEqual([
    { id: started.session, title: "build the thing context", cwd: "/work/project", startedAt: 1_000, updatedAt: 1_000 },
  ]);
  const records = await recordsOf(harness.reading, started.session);
  expect(records.map((record) => record.kind)).toEqual(["user", "thinking", "assistant"]);
  expect(records[0]).toMatchObject({ kind: "user", text: "build the thing\ncontext", incomplete: false });
  expect(records[1]).toMatchObject({ kind: "thinking", text: "consider", redacted: false });
  expect(records[2]).toMatchObject({ kind: "assistant", text: "first answer", model: "model-x" });
  expect(new Set(records.map((record) => record.locator)).size).toBe(records.length);
  const afterFirst = await recordsOf(harness.reading, started.session, records[0]!.locator);
  expect(afterFirst.map((record) => record.kind)).toEqual(["thinking", "assistant"]);
  expect(await harness.reading.raw(started.session, records[1]!.locator)).toEqual(records[1]);
  expect(await harness.reading.coverage(started.session)).toEqual({ status: "not-scanned" });
  expect(await harness.reading.coverage(started.session, records[2]!.locator)).toEqual({ status: "empty" });

  // A second turn keeps the state and the session's options.
  const receipt = await harness.control.send(started.session, "second step");
  expect(receipt).toEqual({ status: "started", turn: 2 });
  await eventually(async () => (await harness.control.state(started.session)) === "idle");
  const second = contexts[1]!;
  expect(second.turnIndex).toBe(2);
  expect(second.promptText).toBe("second step");
  expect(second.attachments).toEqual([]);
  expect(second.model).toBe("model-x");
  expect(second.effort).toBe("high");
  expect(second.visibleActions).toEqual({ actions: ["probe.echo"], disabledTools: ["Bash"] });
  expect(second.state).toEqual({ notes: ["build the thing\ncontext", "second step"], count: 2 });
  await eventually(() => events.filter((event) => event.kind === "turn-ended").length === 2);
  expect(events.filter((event) => event.kind === "turn-ended")[1]).toMatchObject({ turn: 2, answer: "done 2" });

  // A question is answered natively and validated by the asked schema.
  const asked = await harness.control.ask(started.session, {
    schema: z.object({ answer: z.string() }),
    prompt: promptFrom("ask me"),
  });
  expect(asked.session).toEqual(started.session);
  expect(asked.value).toEqual({ answer: "yes" });
  expect(contexts[2]!.turnIndex).toBe(3);
  await expect(
    harness.control.ask(started.session, {
      schema: z.object({ answer: z.number() }),
      prompt: promptFrom("ask me"),
    }),
  ).rejects.toBeInstanceOf(AskAnswerValidationError);
  await eventually(async () => (await harness.control.state(started.session)) === "idle");

  // Compaction is recorded in the transcript when asked for.
  const compacted = await harness.control.compact?.(started.session, { customInstructions: "keep the plan" });
  expect(compacted).toEqual({ summary: "keep the plan" });
  const all = await recordsOf(harness.reading, started.session);
  expect(all.map((record) => record.kind)).toContain("compaction");

  // An unknown session has nothing to read and an unavailable coverage; an empty prompt starts no turn.
  expect(await harness.reading.coverage({ harness: "actor-a", native: "missing" })).toMatchObject({ status: "unavailable" });
  const idle = await harness.control.start({ prompt: { sections: [] }, cwd: "/work/project" });
  expect(idle.first).toBeUndefined();
  expect(await harness.control.state(idle.session)).toBe("idle");
  expect(await recordsOf(harness.reading, idle.session)).toEqual([]);
  expect(await harness.reading.coverage(idle.session)).toEqual({ status: "empty" });
});

test("ctx.sleep runs on the TestClock and ctx.waitUntil settles on events and predicates after a mid-turn race", async () => {
  const clock = testClock(5_000);
  let released = false;
  const log: string[] = [];
  const harness = actorHarness({
    id: "race-actor",
    clock,
    actor: (ctx): Promise<ActorTurnResult> | ActorTurnResult => {
      const text = ctx.promptText;
      if (text === "sleeper") {
        return (async () => {
          await ctx.sleep(100);
          released = true;
          ctx.emit({ kind: "activity", detail: "wake" });
          log.push("sleeper-awake");
          return { text: "slept" };
        })();
      }
      if (text === "event-waiter") {
        return (async () => {
          const event = await ctx.waitUntil({
            kind: "activity",
            match: (one) => one.kind === "activity" && one.detail === "wake",
          });
          log.push(`event:${event.kind}`);
          return { text: "event woke" };
        })();
      }
      if (text === "predicate-waiter") {
        return (async () => {
          await ctx.waitUntil(() => released);
          log.push(`predicate:${String(released)}`);
          return { text: "predicate woke" };
        })();
      }
      if (text === "timeout-waiter") {
        return (async () => {
          try {
            await ctx.waitUntil({ kind: "activity", match: () => false }, { timeoutMs: 75 });
            return { text: "no timeout" };
          } catch (error) {
            return { text: error instanceof ActorWaitTimeoutError ? error.name : "wrong error" };
          }
        })();
      }
      return { text: "unexpected" };
    },
  });

  const sleeper = await harness.control.start({ prompt: promptFrom("sleeper") });
  const eventWaiter = await harness.control.start({ prompt: promptFrom("event-waiter") });
  const predicateWaiter = await harness.control.start({ prompt: promptFrom("predicate-waiter") });
  expect(await harness.control.state(sleeper.session)).toBe("running");
  expect(await harness.control.state(eventWaiter.session)).toBe("running");
  expect(await harness.control.state(predicateWaiter.session)).toBe("running");
  expect((await recordsOf(harness.reading, sleeper.session)).map((record) => record.kind)).toEqual(["user"]);

  await clock.advance(50);
  expect(await harness.control.state(sleeper.session)).toBe("running");
  expect(log).toEqual([]);

  await clock.advance(50);
  await eventually(async () => (await harness.control.state(sleeper.session)) === "idle" &&
    (await harness.control.state(eventWaiter.session)) === "idle" &&
    (await harness.control.state(predicateWaiter.session)) === "idle");
  expect(log).toContain("sleeper-awake");
  expect(log).toContain("event:activity");
  expect(log).toContain("predicate:true");
  expect((await recordsOf(harness.reading, sleeper.session)).map((record) => record.kind)).toEqual(["user", "assistant"]);
  expect(await recordsOf(harness.reading, eventWaiter.session)).toMatchObject([
    { kind: "user", text: "event-waiter" },
    { kind: "assistant", text: "event woke" },
  ]);
  expect((await recordsOf(harness.reading, predicateWaiter.session)).at(-1)).toMatchObject({
    kind: "assistant",
    text: "predicate woke",
  });

  // A virtual-time timeout fires only when the clock reaches it.
  const timed = await harness.control.start({ prompt: promptFrom("timeout-waiter") });
  await clock.advance(74);
  expect(await harness.control.state(timed.session)).toBe("running");
  await clock.advance(1);
  await eventually(async () => (await harness.control.state(timed.session)) === "idle");
  expect((await recordsOf(harness.reading, timed.session)).at(-1)).toMatchObject({
    kind: "assistant",
    text: "ActorWaitTimeoutError",
  });
});

test("controlled faults: hang and interrupt, timeout, crash and resume, malformed records", async () => {
  const clock = testClock(2_000);
  let signalAborted = false;
  const harness = actorHarness({
    id: "fault-actor",
    clock,
    actor: (ctx): Promise<ActorTurnResult> | ActorTurnResult => {
      switch (ctx.promptText) {
        case "hang": {
          ctx.signal.addEventListener("abort", () => {
            signalAborted = true;
          });
          return ctx.hang().then(() => ({ text: "never" }));
        }
        case "timeout":
          return ctx.timeout("too slow");
        case "crash":
          return ctx.crash(new Error("boom"));
        case "malformed": {
          const record = ctx.malformed({ broken: true, items: [1, 2] });
          return { text: `recorded ${record.kind}` };
        }
        default:
          return { text: "ok" };
      }
    },
  });

  // Hang: the turn runs until the host interrupts it; the signal aborts and the turn ends.
  const hanging = await harness.control.start({ prompt: promptFrom("hang") });
  const hangLife: SessionEvent[] = [];
  watchLife(harness.control.life(hanging.session), hangLife);
  await eventually(() => hangLife.some((event) => event.kind === "turn-started"));
  expect(await harness.control.state(hanging.session)).toBe("running");
  await harness.control.interrupt(hanging.session);
  await eventually(async () => (await harness.control.state(hanging.session)) === "idle");
  expect(signalAborted).toBe(true);
  await eventually(() => hangLife.some((event) => event.kind === "turn-ended"));
  expect(hangLife.find((event) => event.kind === "turn-ended")).toMatchObject({
    turn: 1,
    outcome: "failed",
    diagnostic: "interrupted",
  });
  expect((await recordsOf(harness.reading, hanging.session)).map((record) => record.kind)).toEqual(["user"]);

  // Timeout: the turn ends failed with a timeout failure.
  const timedOut = await harness.control.start({ prompt: promptFrom("timeout") });
  await eventually(async () => (await harness.control.state(timedOut.session)) === "idle");
  const timeoutLife: SessionEvent[] = [];
  watchLife(harness.control.life(timedOut.session), timeoutLife);
  await eventually(() => timeoutLife.some((event) => event.kind === "turn-ended"));
  expect(timeoutLife.find((event) => event.kind === "turn-ended")).toMatchObject({
    turn: 1,
    outcome: "failed",
    diagnostic: "the actor turn timed out: too slow",
    failure: { kind: "harness", code: "timeout" },
  });
  expect((await recordsOf(harness.reading, timedOut.session)).map((record) => record.kind)).toEqual(["user"]);

  // Crash: the state turns unknown, a send is refused, and resume makes the session usable again.
  const crashed = await harness.control.start({ prompt: promptFrom("crash") });
  await eventually(async () => (await harness.control.state(crashed.session)) === "unknown");
  const crashLife: SessionEvent[] = [];
  watchLife(harness.control.life(crashed.session), crashLife);
  await eventually(() => crashLife.some((event) => event.kind === "turn-ended"));
  expect(crashLife.find((event) => event.kind === "turn-ended")).toMatchObject({
    turn: 1,
    outcome: "unknown",
    diagnostic: "boom",
    failure: { kind: "harness", code: "crash" },
  });
  await expect(harness.control.send(crashed.session, "after crash")).rejects.toThrow(/crashed/);
  await harness.control.resume(crashed.session);
  expect(await harness.control.state(crashed.session)).toBe("idle");
  expect(await harness.control.send(crashed.session, "recovered")).toEqual({ status: "started", turn: 2 });
  await eventually(async () => (await harness.control.state(crashed.session)) === "idle");
  expect(await recordsOf(harness.reading, crashed.session)).toMatchObject([
    { kind: "user", text: "crash" },
    { kind: "user", text: "recovered" },
    { kind: "assistant", text: "ok" },
  ]);

  // Malformed: an unknown transcript record keeps its payload whole and is emitted as a life event.
  const malformed = await harness.control.start({ prompt: promptFrom("malformed") });
  await eventually(async () => (await harness.control.state(malformed.session)) === "idle");
  const malformedRecords = await recordsOf(harness.reading, malformed.session);
  expect(malformedRecords.map((record) => record.kind)).toEqual(["user", "unknown", "assistant"]);
  expect(malformedRecords[1]).toMatchObject({ kind: "unknown", raw: { broken: true, items: [1, 2] } });
  expect(malformedRecords[2]).toMatchObject({ kind: "assistant", text: "recorded unknown" });
  const malformedLife: SessionEvent[] = [];
  watchLife(harness.control.life(malformed.session), malformedLife);
  await eventually(() => malformedLife.some((event) => event.kind === "unknown"));
  expect(malformedLife.find((event) => event.kind === "unknown")).toMatchObject({
    kind: "unknown",
    raw: { broken: true, items: [1, 2] },
  });
});

test("ctx.callTool goes through the real host grant and schemas; history sees the transcript, tools and usage", async () => {
  const { niwa, home } = await makeHost();
  const clock = testClock(10_000);
  type Seen = Record<string, unknown>;
  let seen: Seen | undefined;
  let done = false;
  let allowed: unknown;
  let denied: unknown;
  let invalid: unknown;
  const harness = actorHarness({
    id: "actor",
    role: "engineer",
    clock,
    home,
    host: niwa,
    skills: ["triage"],
    actor: async (ctx): Promise<ActorTurnResult> => {
      seen = {
        role: ctx.role,
        sessionId: ctx.sessionId,
        nativeId: ctx.nativeId,
        turnIndex: ctx.turnIndex,
        promptText: ctx.promptText,
        attachments: ctx.attachments.length,
        visibleActions: ctx.visibleActions,
        loadedSkills: ctx.loadedSkills,
        model: ctx.model,
        effort: ctx.effort,
        signal: ctx.signal instanceof AbortSignal,
        state: typeof ctx.state === "object",
      };
      allowed = await ctx.callTool("probe.echo", { text: "hello" });
      try {
        await ctx.callTool("probe.secret", {});
      } catch (error) {
        denied = error;
      }
      try {
        await ctx.callTool("probe.echo", { text: 42 });
      } catch (error) {
        invalid = error;
      }
      ctx.state.seen = seen;
      ctx.emit({ kind: "activity", detail: "called the tools" });
      done = true;
      return { text: "done", usage: { input: 3, output: 5, total: 8 } };
    },
  });

  await install(niwa, [harness.binding], [probePlugin()]);
  const started = await call<{ session: string; ref: string }>(niwa, "session.start", {
    harness: "actor",
    prompt: "call the tools",
    model: "actor-model",
    effort: "medium",
    visible: { actions: ["probe.echo"] },
  });
  expect(started.ref).toBe("actor engineer-session-1");
  await eventually(() => done, 10_000, "the actor turn did not finish");

  expect(allowed).toEqual({ text: "hello", callerKind: "client", principalKind: "session" });
  expect(errorMessage(denied)).toContain("probe.secret");
  expect(errorMessage(invalid)).toMatch(/text|expected|invalid/i);
  expect(seen).toMatchObject({
    role: "engineer",
    sessionId: { harness: "actor", native: "engineer-session-1" },
    nativeId: "engineer-session-1",
    turnIndex: 1,
    promptText: "call the tools",
    attachments: 0,
    visibleActions: { actions: ["probe.echo"], disabledTools: [] },
    loadedSkills: ["triage"],
    model: "actor-model",
    effort: "medium",
    signal: true,
    state: true,
  });

  // The host journal got the turn's usage and the activity event.
  let records: StoredRecord[] = [];
  await eventually(async () => {
    records = await niwa.records.read();
    return records.some((record) => record.type === "session.turn-ended");
  }, 10_000, "the turn end was not journaled");
  const ended = records.find((record) => record.type === "session.turn-ended");
  expect(ended?.data).toMatchObject({ turn: 1, how: "completed", usage: { input: 3, output: 5, total: 8 } });
  expect(records.some((record) => record.type === "session.activity")).toBe(true);
  await eventually(async () => {
    const listed = await call<{ sessions: Array<{ ref: string; usage?: { input: number; output: number; total: number } }> }>(
      niwa,
      "session.list",
      { includeUsage: true },
    );
    const entry = listed.sessions.find((one) => one.ref === "actor engineer-session-1");
    return entry?.usage?.input === 3 && entry.usage.output === 5 && entry.usage.total === 8;
  }, 10_000, "the session listing did not report the turn usage");

  // history.read and history.list read the simulated transcript.
  const read = await call<{ records: Array<Record<string, unknown>> }>(niwa, "history.read", {
    session: { harness: "actor", native: "engineer-session-1" },
    mode: "full",
    locators: "all",
  });
  expect(read.records.map((record) => record.kind)).toEqual([
    "user",
    "tool-call",
    "tool-result",
    "tool-call",
    "tool-result",
    "tool-call",
    "tool-result",
    "assistant",
  ]);
  expect(read.records[0]).toMatchObject({ kind: "user", text: "call the tools" });
  expect(read.records[1]).toMatchObject({ kind: "tool-call", name: "probe.echo", category: "mcp", input: { text: "hello" } });
  expect(read.records[2]).toMatchObject({ kind: "tool-result", name: "probe.echo", ok: true });
  expect(read.records[3]).toMatchObject({ kind: "tool-call", name: "probe.secret" });
  expect(read.records[4]).toMatchObject({ kind: "tool-result", name: "probe.secret", ok: false });
  expect(read.records[5]).toMatchObject({ kind: "tool-call", name: "probe.echo", input: { text: 42 } });
  expect(read.records[6]).toMatchObject({ kind: "tool-result", name: "probe.echo", ok: false });
  expect(read.records[7]).toMatchObject({ kind: "assistant", text: "done", model: "actor-model" });
  const historyList = await call<{ sessions: Array<{ session: SessionId; title?: string }> }>(niwa, "history.list", {});
  const entry = historyList.sessions.find((item) => item.session.harness === "actor" && item.session.native === "engineer-session-1");
  expect(entry).toMatchObject({ session: { harness: "actor", native: "engineer-session-1" }, title: "call the tools" });
});

test("nested subagents are recorded as nested, readable, and listed by history", async () => {
  const { niwa, home } = await makeHost();
  const clock = testClock(20_000);
  let finished = false;
  const harness = actorHarness({
    id: "nested-actor",
    role: "parent",
    clock,
    home,
    host: niwa,
    actor: async (ctx): Promise<ActorTurnResult> => {
      if (ctx.role !== "parent") return { text: "not the parent" };
      const child = await ctx.spawnSubagent({
        role: "helper",
        prompt: "child task",
        actor: async (childCtx): Promise<ActorTurnResult> => {
          await childCtx.sleep(25);
          const echoed = await childCtx.callTool<{ text: string }>("probe.echo", { text: "from child" });
          return { text: `child done ${echoed.text}` };
        },
      });
      finished = true;
      return { text: `parent saw ${child.session.native}` };
    },
  });

  await install(niwa, [harness.binding], [probePlugin()]);
  await call(niwa, "session.start", {
    harness: "nested-actor",
    prompt: "delegate the work",
    visible: { actions: ["probe.echo"] },
  });
  // The child sleeps on the same test clock, so the parent turn waits until the clock moves.
  expect(finished).toBe(false);
  await clock.advance(25);
  await eventually(async () => {
    const parentId: SessionId = { harness: "nested-actor", native: "parent-session-1" };
    return finished && (await harness.control.state(parentId)) === "idle";
  }, 10_000, "the nested turn did not finish");

  const parentId: SessionId = { harness: "nested-actor", native: "parent-session-1" };
  const childId: SessionId = { harness: "nested-actor", native: "parent-session-1.sub-1" };
  const actorInfos = await infosOf(harness.reading);
  expect(actorInfos.find((info) => info.id.native === childId.native)).toMatchObject({
    id: childId,
    parent: "nested-actor parent-session-1",
    isSubagent: true,
  });
  await eventually(async () => {
    const records = await recordsOf(harness.reading, parentId);
    return records.some((record) => record.kind === "assistant");
  });
  expect(await harness.control.state(parentId)).toBe("idle");

  const historyList = await call<{ sessions: Array<{ session: SessionId; title?: string }> }>(niwa, "history.list", {});
  const listed = historyList.sessions.filter((item) => item.session.harness === "nested-actor");
  expect(listed.map((item) => item.session.native).sort()).toEqual(["parent-session-1", "parent-session-1.sub-1"]);
  expect(listed.find((item) => item.session.native === "parent-session-1.sub-1")?.title).toBe("child task");

  const parentRead = await call<{ records: Array<Record<string, unknown>> }>(niwa, "history.read", {
    session: parentId,
    mode: "full",
    locators: "all",
  });
  expect(parentRead.records.map((record) => record.kind)).toEqual(["user", "nested", "assistant"]);
  expect(parentRead.records[1]).toMatchObject({ kind: "nested", child: childId });
  expect(parentRead.records[2]).toMatchObject({ kind: "assistant", text: "parent saw parent-session-1.sub-1" });

  const childRead = await call<{ records: Array<Record<string, unknown>> }>(niwa, "history.read", {
    session: childId,
    mode: "full",
    locators: "all",
  });
  expect(childRead.records.map((record) => record.kind)).toEqual([
    "user",
    "tool-call",
    "tool-result",
    "assistant",
  ]);
  expect(childRead.records[0]).toMatchObject({ kind: "user", text: "child task" });
  expect(childRead.records[1]).toMatchObject({ kind: "tool-call", name: "probe.echo" });
  expect(childRead.records[3]).toMatchObject({ kind: "assistant", text: "child done from child" });

  // The parent's life stream announced the child's start and finish, and the journal kept them.
  await eventually(async () => {
    const all = await niwa.records.read();
    return all.filter((record) => record.type === "session.subagent").length >= 2;
  }, 10_000, "the subagent life events were not journaled");
  const all = await niwa.records.read();
  const subagents = all.filter((record) => record.type === "session.subagent").map((record) => record.data);
  expect(subagents).toMatchObject([
    { session: "nested-actor parent-session-1", phase: "started", childId: childId.native, role: "helper" },
    { session: "nested-actor parent-session-1", phase: "finished", childId: childId.native, role: "helper" },
  ]);
});

test("ctx.callTool connects over the default unix socket with NIWA_ID when no in-process host is passed", async () => {
  const { niwa, home } = await makeHost();
  const clock = testClock(30_000);
  let done = false;
  let allowed: unknown;
  let denied: unknown;
  let invalid: unknown;
  const harness = actorHarness({
    id: "actor-socket",
    role: "worker",
    clock,
    home,
    actor: async (ctx): Promise<ActorTurnResult> => {
      allowed = await ctx.callTool("probe.echo", { text: "via-socket" });
      try {
        await ctx.callTool("probe.secret", {});
      } catch (error) {
        denied = error;
      }
      try {
        await ctx.callTool("probe.echo", { text: 42 });
      } catch (error) {
        invalid = error;
      }
      done = true;
      return { text: "socket done" };
    },
  });
  // Dispose the actor harness before host shutdown so its unix-socket client closes cleanly.
  open.unshift(() => harness.dispose());

  await install(niwa, [harness.binding], [probePlugin()]);
  const started = await call<{ session: string; ref: string }>(niwa, "session.start", {
    harness: "actor-socket",
    prompt: "call over unix socket",
    visible: { actions: ["probe.echo"] },
  });
  expect(started.ref).toBe("actor-socket worker-session-1");
  await eventually(() => done, 10_000, "the unix-socket actor turn did not finish");

  expect(allowed).toEqual({ text: "via-socket", callerKind: "client", principalKind: "session" });
  expect(errorMessage(denied)).toContain("probe.secret");
  expect(errorMessage(invalid)).toMatch(/text|expected|invalid/i);

  const read = await call<{ records: Array<Record<string, unknown>> }>(niwa, "history.read", {
    session: { harness: "actor-socket", native: "worker-session-1" },
    mode: "full",
    locators: "all",
  });
  expect(read.records.map((record) => record.kind)).toEqual([
    "user",
    "tool-call",
    "tool-result",
    "tool-call",
    "tool-result",
    "tool-call",
    "tool-result",
    "assistant",
  ]);
  expect(read.records[2]).toMatchObject({ kind: "tool-result", name: "probe.echo", ok: true });
  expect(read.records[4]).toMatchObject({ kind: "tool-result", name: "probe.secret", ok: false });
  expect(read.records[6]).toMatchObject({ kind: "tool-result", name: "probe.echo", ok: false });
  expect(read.records[7]).toMatchObject({ kind: "assistant", text: "socket done" });
});
