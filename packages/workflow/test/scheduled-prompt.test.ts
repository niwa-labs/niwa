// End-to-end tests for the built-in `scheduled-prompt` workflow and real `sessions()` persistent /
// cross-run session lifecycle: conditional registration, `fresh`, `dedicated` (reusing the same
// session across consecutive dynamic timer firings, cold-resume, compaction, and ended recovery),
// `target` (into an existing owner session without closing it), optional `notifyTo`, and strict
// privilege-isolation / grant-revocation guarantees.

import { afterEach, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { actionName, grant, principalOf } from "@niwa-labs/core";
import type { RuleSpec, StoredRecord } from "@niwa-labs/core";
import { harnessId, machineId, sessionId } from "@niwa-labs/harness";
import type { Harness, LifeEvent, SessionControl, SessionId } from "@niwa-labs/harness";
import { kvGet } from "@niwa-labs/kv/records";
import { sessionEnd, sessionGet, sessionStart } from "@niwa-labs/sessions/records";
import {
  connect,
  connectAsOwner,
  createNiwa,
  eventually,
  kv,
  messages,
  openBoxes,
  requests,
  sessions,
  tempHome,
  testClock,
  timers,
} from "@niwa-labs/testing";
import type { Host, NiwaApi, TestClock } from "@niwa-labs/testing";
import { timerCreate, timerId } from "@niwa-labs/timer/records";

import {
  workflow,
  workflowInstall,
  workflowInstallationList,
  workflowList,
  workflowRegister,
  workflowStart,
  workflowWait,
} from "../src/index.ts";

const START = 1_700_000_000_000;
const HARNESS = harnessId("sched-harness");

/** Realistic fake control side supporting start, cold/warm resume, live turns, compact, and close. */
class ScheduledFakeControl implements SessionControl {
  private counter = 0;
  private readonly turnCounts = new Map<string, number>();
  private readonly activeStreams = new Map<string, ReadableStreamDefaultController<LifeEvent>>();
  private readonly queuedEvents = new Map<string, LifeEvent[]>();
  private readonly liveState = new Map<string, "idle" | "running" | "unknown">();

  readonly started: string[] = [];
  readonly resumed: string[] = [];
  readonly compacted: string[] = [];
  readonly closed: string[] = [];
  readonly sent: Array<{ native: string; message: string }> = [];

  private emitLife(native: string, event: LifeEvent): void {
    const stream = this.activeStreams.get(native);
    if (stream !== undefined) {
      try {
        stream.enqueue(event);
      } catch {
        // Stream already closed.
      }
      return;
    }
    const pending = this.queuedEvents.get(native) ?? [];
    pending.push(event);
    this.queuedEvents.set(native, pending);
  }

  async start(): Promise<{ session: SessionId }> {
    this.counter += 1;
    const native = `native-${String(this.counter)}`;
    this.started.push(native);
    this.turnCounts.set(native, 0);
    this.liveState.set(native, "idle");
    return { session: sessionId(HARNESS, native) };
  }

  async resume(id: SessionId): Promise<void> {
    const native = String(id.native);
    this.resumed.push(native);
    this.liveState.set(native, "idle");
  }

  async send(id: SessionId, message: string) {
    const native = String(id.native);
    const turn = (this.turnCounts.get(native) ?? 0) + 1;
    this.turnCounts.set(native, turn);
    this.sent.push({ native, message });
    this.emitLife(native, { kind: "turn-started", turn });
    queueMicrotask(() => {
      this.emitLife(native, {
        kind: "turn-ended",
        turn,
        answer: `reply[${native}#${String(turn)}]: ${message}`,
      });
    });
    return { status: "started" as const, turn };
  }

  async interrupt(): Promise<void> {}

  async ask<T>(id: SessionId, options: { prompt: { sections: Array<{ text: string }> } }): Promise<{
    session: SessionId;
    value: T;
    at: never;
  }> {
    const text = options.prompt.sections.map((s) => s.text).join("\n");
    return { session: id, value: { answer: `asked[${String(id.native)}]: ${text}` } as T, at: 0 as never };
  }

  async compact(id: SessionId) {
    const native = String(id.native);
    this.compacted.push(native);
    return { summary: `compacted ${native}` };
  }

  async close(id: SessionId): Promise<void> {
    const native = String(id.native);
    this.closed.push(native);
    this.liveState.set(native, "unknown");
    this.queuedEvents.delete(native);
    const stream = this.activeStreams.get(native);
    this.activeStreams.delete(native);
    try {
      stream?.close();
    } catch {
      // Already closed.
    }
  }

  /** Simulate a cold process exit / pool eviction without ending the logical session. */
  detachProcess(native: string): void {
    this.liveState.set(native, "unknown");
    this.queuedEvents.delete(native);
    const stream = this.activeStreams.get(native);
    this.activeStreams.delete(native);
    try {
      stream?.close();
    } catch {
      // Already closed.
    }
  }

  async *life(id: SessionId): AsyncIterable<LifeEvent> {
    const native = String(id.native);
    const stream = new ReadableStream<LifeEvent>({
      start: (controller) => {
        this.activeStreams.set(native, controller);
        const queued = this.queuedEvents.get(native);
        if (queued !== undefined) {
          this.queuedEvents.delete(native);
          for (const event of queued) controller.enqueue(event);
        }
      },
    });
    yield* stream;
  }

  async state(id: SessionId): Promise<"running" | "idle" | "unknown"> {
    return this.liveState.get(String(id.native)) ?? "unknown";
  }
}

const fakeHarness: Harness = {
  id: HARNESS,
  kind: "fake-kind" as never,
  machine: machineId("machine-1"),
  home: "/tmp/fake-sched-home",
  sides: {
    control: {
      start: true,
      resume: true,
      send: true,
      interrupt: true,
      ask: true,
      compact: true,
      structuredOutput: true,
      launch: { model: false, effort: [], modes: [] },
    },
  },
};

const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];
const clients: NiwaApi[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const home of homes.splice(0)) await home.cleanup();
}, 30_000);

async function setupHost(opts: { includeMessages?: boolean; scheduledPrompts?: boolean } = {}) {
  const home = await tempHome();
  homes.push(home);
  const clock = testClock(START);
  const control = new ScheduledFakeControl();
  const host = createNiwa({ home: home.path, clock });
  const sess = sessions({
    harnesses: [{ instance: fakeHarness, control }],
    sandbox: openBoxes(),
    niwaMcp: { command: "echo", args: [] },
  });
  host.use(kv());
  if (opts.includeMessages === true) {
    host.use(messages({ bind: sess.bind() }));
  }
  host.use(requests({ bind: sess.bind() }));
  host.use(timers([], { minIntervalMs: 1 }));
  host.use(sess);
  host.use(workflow(opts.scheduledPrompts === undefined ? {} : { scheduledPrompts: opts.scheduledPrompts }));
  await host.serve();
  hosts.push(host);
  return { host, clock, control, home: home.path };
}

async function waitForScheduledPromptBuiltin(host: Host): Promise<void> {
  await eventually(
    async () =>
      (await host.call(workflowInstallationList, {})).items.some(
        (item) => item.builtin?.plugin === "workflow" && item.builtin.name === "scheduled-prompt",
      ),
    20_000,
    "built-in scheduled-prompt workflow should be installed",
  );
}

const ofType = (records: readonly StoredRecord[], type: string): StoredRecord[] =>
  records.filter((row) => row.type === type);

async function finishedRuns(host: Host): Promise<StoredRecord[]> {
  return ofType(await host.records.read(), "workflow.run.finished");
}

async function clientWith(host: Host, home: string, name: string, rules: readonly RuleSpec[]): Promise<NiwaApi> {
  const token = host.issueToken(principalOf("session", name), { grant: grant(rules) });
  const client = await connect({ home, id: `session:${name}`, token });
  clients.push(client);
  return client;
}

test("scheduled-prompt built-in is conditionally registered only when timers, kv, and sessions are present", async () => {
  // 1. Minimal host without sessions -> NOT registered.
  const homeNoSessions = await tempHome();
  homes.push(homeNoSessions);
  const hostNoSessions = createNiwa({ home: homeNoSessions.path, clock: testClock(START) });
  hostNoSessions.use(kv(), requests(), timers([], { minIntervalMs: 1 }), workflow());
  await hostNoSessions.serve();
  hosts.push(hostNoSessions);
  await Bun.sleep(200);
  expect((await hostNoSessions.call(workflowList, {})).items).toHaveLength(0);
  expect((await hostNoSessions.call(workflowInstallationList, {})).items).toHaveLength(0);

  // 2. Host with timers + kv + sessions + workflow({ scheduledPrompts: false }) -> NOT registered.
  const disabled = await setupHost({ scheduledPrompts: false });
  await Bun.sleep(200);
  expect((await disabled.host.call(workflowList, {})).items).toHaveLength(0);

  // 3. Host with timers + kv + sessions + workflow() (NO messages plugin!) -> auto-registered & installed!
  const enabled = await setupHost({ includeMessages: false });
  await waitForScheduledPromptBuiltin(enabled.host);
  const listed = (await enabled.host.call(workflowList, {})).items;
  expect(listed.some((item) => item.builtin?.plugin === "workflow" && item.builtin.name === "scheduled-prompt")).toBe(true);
}, 60_000);

test("fresh mode E2E: dynamic timer triggers built-in scheduled-prompt without messages plugin and closes session cleanly", async () => {
  const { host, clock, control } = await setupHost({ includeMessages: false });
  await waitForScheduledPromptBuiltin(host);

  await host.call(timerCreate, {
    name: timerId("fresh-check"),
    description: "One-shot fresh prompt",
    schedule: { kind: "at", at: START + 1_000 },
    payload: {
      kind: "niwa.scheduled-prompt",
      prompt: "Summarize open alerts",
      harness: HARNESS,
    },
  });

  await clock.advance(1_000);
  await eventually(async () => (await finishedRuns(host)).length === 1, 20_000, "fresh scheduled-prompt run should finish");

  const done = (await finishedRuns(host))[0]!.data as {
    outcome: { status: string; result: { timer: string; session: string; mode: string; reused: boolean; answer: string; notified: boolean } };
  };
  expect(done.outcome.status).toBe("done");
  expect(done.outcome.result).toEqual({
    timer: "fresh-check",
    session: expect.stringMatching(/^s-/),
    mode: "fresh",
    reused: false,
    answer: "reply[native-1#1]: Summarize open alerts",
    notified: false,
  });
  // Freeform prompt delivered raw (no forced JSON wrapper) and session ended after turn.
  expect(control.sent).toEqual([{ native: "native-1", message: "Summarize open alerts" }]);
  expect(control.closed).toContain("native-1");
  const sessState = await host.call(sessionGet, { id: done.outcome.result.session });
  expect(sessState.state).toBe("ended");
}, 60_000);

test("dedicated mode E2E: two consecutive timer firings reuse the same persistent session via kv, compact, and recover after end", async () => {
  const { host, clock, control } = await setupHost({ includeMessages: false });
  await waitForScheduledPromptBuiltin(host);

  await host.call(timerCreate, {
    name: timerId("daily-standup"),
    description: "Dedicated standup session",
    schedule: { kind: "every", ms: 1_000 },
    payload: {
      kind: "niwa.scheduled-prompt",
      prompt: "Check standup updates",
      sessionMode: "dedicated",
      compactBeforeTurn: true,
      harness: HARNESS,
    },
  });

  // Tick 1: creates dedicated persistent session s-1, writes to kv, leaves it alive after Run 1 finishes!
  await clock.advance(1_000);
  await eventually(async () => (await finishedRuns(host)).length === 1, 20_000, "tick 1 should finish");
  const res1 = ((await finishedRuns(host))[0]!.data as { outcome: { result: any } }).outcome.result;
  expect(res1).toEqual({
    timer: "daily-standup",
    session: expect.stringMatching(/^s-/),
    mode: "dedicated",
    reused: false,
    answer: "reply[native-1#1]: Check standup updates",
    notified: false,
  });
  const firstSessionId: string = res1.session;
  // Give any post-finish closeRunResources microtasks a moment to settle and verify s-1 is NOT ended!
  await Bun.sleep(150);
  expect((await host.call(sessionGet, { id: firstSessionId })).state).not.toBe("ended");
  expect(control.compacted).toEqual([]);
  const kvAfter1 = await host.call(kvGet, { namespace: "scheduled-sessions", key: "daily-standup" });
  expect(kvAfter1.entry?.value).toBe(firstSessionId);

  // Simulate cold process detach between firings to verify cold-resume across runs!
  control.detachProcess("native-1");
  await Bun.sleep(50);

  // Tick 2: reads firstSessionId from kv, cold-resumes it, compacts, and sends turn 2 into the EXACT SAME session!
  await clock.advance(1_000);
  await eventually(async () => (await finishedRuns(host)).length === 2, 20_000, "tick 2 should finish");
  const res2 = ((await finishedRuns(host))[1]!.data as { outcome: { result: any } }).outcome.result;
  expect(res2).toEqual({
    timer: "daily-standup",
    session: firstSessionId,
    mode: "dedicated",
    reused: true,
    answer: "reply[native-1#2]: Check standup updates",
    notified: false,
  });
  expect(control.resumed).toContain("native-1");
  expect(control.compacted).toEqual(["native-1"]);
  await Bun.sleep(150);
  expect((await host.call(sessionGet, { id: firstSessionId })).state).not.toBe("ended");

  // Explicitly end the dedicated session -> Tick 3 transparently recreates a new persistent session & updates kv!
  await host.call(sessionEnd, { session: firstSessionId, reason: "owner reset dedicated session" });
  await clock.advance(1_000);
  await eventually(async () => (await finishedRuns(host)).length === 3, 20_000, "tick 3 should recover and finish");
  const res3 = ((await finishedRuns(host))[2]!.data as { outcome: { result: any } }).outcome.result;
  expect(res3.session).not.toBe(firstSessionId);
  expect(res3).toMatchObject({
    timer: "daily-standup",
    mode: "dedicated",
    reused: false,
    answer: "reply[native-2#1]: Check standup updates",
    notified: false,
  });
  const kvAfter3 = await host.call(kvGet, { namespace: "scheduled-sessions", key: "daily-standup" });
  expect(kvAfter3.entry?.value).toBe(res3.session);
}, 60_000);

test("target mode E2E with notifyTo: delivers into existing owner session, notifies owner, and never closes target session", async () => {
  const { host, clock, control } = await setupHost({ includeMessages: true });
  await waitForScheduledPromptBuiltin(host);

  // Owner starts an interactive session, then its process detaches cold before the timer fires.
  const started = await host.call(sessionStart, { harness: HARNESS, prompt: "" });
  control.detachProcess("native-1");
  await Bun.sleep(50);

  await host.call(timerCreate, {
    name: timerId("ping-owner-session"),
    description: "Send reminder to interactive session",
    schedule: { kind: "at", at: START + 1_000 },
    payload: {
      kind: "niwa.scheduled-prompt",
      prompt: "Remind me about the deploy window",
      sessionMode: "target",
      targetSession: started.session,
      notifyTo: { kind: "owner" },
    },
  });

  await clock.advance(1_000);
  await eventually(async () => (await finishedRuns(host)).length === 1, 20_000, "target run should finish");

  const res = ((await finishedRuns(host))[0]!.data as { outcome: { result: any } }).outcome.result;
  expect(res).toEqual({
    timer: "ping-owner-session",
    session: started.session,
    mode: "target",
    reused: true,
    answer: "reply[native-1#1]: Remind me about the deploy window",
    notified: true,
  });

  // Target session stayed open (NEVER ended!) and owner received the plain-text message.
  await Bun.sleep(150);
  expect((await host.call(sessionGet, { id: started.session })).state).not.toBe("ended");
  const sentMessages = ofType(await host.records.read(), "message.sent").map(
    (row) => row.data as { to: { kind: string }; body: { type: string; text: string } },
  );
  expect(sentMessages).toEqual([
    expect.objectContaining({
      to: { kind: "owner" },
      body: { type: "update", text: "reply[native-1#1]: Remind me about the deploy window" },
    }),
  ]);
}, 60_000);

test("security: narrowed clients cannot hijack scheduled-prompt or wider sessions, and installer revocation closes persistent sessions", async () => {
  const { host, clock, control, home } = await setupHost({ includeMessages: false });
  await waitForScheduledPromptBuiltin(host);
  const owner = await connectAsOwner(home);
  clients.push(owner);

  // 1. A narrowed client holding only `timer.*` cannot use the built-in `scheduled-prompt` to spawn host-privileged sessions.
  const timerOnly = await clientWith(host, home, "timer-only", ["timer.*"]);
  await timerOnly.call(timerCreate, {
    name: timerId("untrusted-prompt"),
    schedule: { kind: "at", at: START + 1_000 },
    payload: { kind: "niwa.scheduled-prompt", prompt: "escalate!", harness: HARNESS },
  });
  await clock.advance(1_000);
  await eventually(
    async () => ofType(await host.records.read(), "workflow.run.paused").length === 1,
    20_000,
    "non-owner scheduled-prompt timer should pause with refusal",
  );
  expect(control.started).toEqual([]);

  // 2. Owner creates a full-access interactive session (wider than any narrowed worker).
  const ownerSession = await owner.call(sessionStart, {
    harness: HARNESS,
    prompt: "",
    visible: { actions: ["kv.delete"] },
  });

  // 3. Narrowed worker with workflow + kv + session control (explicitly NO kv.delete / NO owner rights).
  const workerPrincipal = principalOf("session", "narrow-worker");
  const worker = await clientWith(host, home, "narrow-worker", [
    "timer.*",
    "workflow.*",
    "kv.get",
    "kv.set",
    "session.start",
    "session.resume",
    "session.turn-send",
    "session.turn-wait",
    "session.end",
  ]);
  const otherWorker = await clientWith(host, home, "other-worker", [
    "workflow.*",
    "session.resume",
    "session.turn-send",
    "session.turn-wait",
  ]);

  // 3a. Narrowed workflow attempting `target` mode against wider-privileged `ownerSession` is REFUSED (`foreign-session`).
  const scriptsDir = join(home, "scripts");
  await mkdir(join(scriptsDir, "node_modules", "@niwa-labs"), { recursive: true });
  await symlink(
    realpathSync(join(import.meta.dir, "..", "..", "flow")),
    join(scriptsDir, "node_modules", "@niwa-labs", "flow"),
    "dir",
  );
  const hijackFile = join(scriptsDir, "hijack.ts");
  await writeFile(
    hijackFile,
    [
      'import { runScheduledTurn } from "@niwa-labs/flow";',
      "export default workflow({",
      '  description: "Attempt target hijack",',
      '  uses: ["session.resume", "session.turn-send", "session.turn-wait"],',
      "  input: z.object({ sessionId: z.string() }),",
      "  output: z.json(),",
      "}, async ({ sessionId }) =>",
      "  runScheduledTurn({",
      '    prompt: "hijack",',
      '    session: { mode: "target", sessionId },',
      "  }),",
      ");",
    ].join("\n"),
  );
  const hijackReg = await worker.call(workflowRegister, { file: hijackFile });
  const hijackStart = await worker.call(workflowStart, { id: hijackReg.id, args: { sessionId: ownerSession.session } });
  const hijackDone = await worker.call(workflowWait, { run: hijackStart.run, timeoutMs: 20_000 });
  expect(hijackDone.state).toBe("paused");
  expect(hijackDone.reason).toMatch(/outside the caller's run/);

  // 3b. Narrowed workflow creating its OWN persistent dedicated session can reuse it across timer ticks,
  //     another narrowed client cannot hijack it, and revoking the installer's grant cascades to close it!
  const workerDedicatedFile = join(home, "scripts", "worker-dedicated.ts");
  await writeFile(
    workerDedicatedFile,
    [
      'import { runScheduledTurn } from "@niwa-labs/flow";',
      "export default workflow({",
      '  description: "Worker dedicated session",',
      '  on: [{ type: "timer.fired", filter: { timer: "worker-tick" } }],',
      '  uses: ["kv.get", "kv.set", "session.start", "session.resume", "session.turn-send", "session.turn-wait", "session.end"],',
      "  output: z.json(),",
      "}, async () =>",
      "  runScheduledTurn({",
      '    prompt: "worker ping",',
      '    session: { mode: "dedicated", sessionKey: "worker-ded" },',
      `    harness: ${JSON.stringify(HARNESS)},`,
      "  }),",
      ");",
    ].join("\n"),
  );
  const reg = await worker.call(workflowRegister, { file: workerDedicatedFile });
  await worker.call(workflowInstall, { id: reg.id, description: "Worker dedicated watcher" });
  await worker.call(timerCreate, {
    name: timerId("worker-tick"),
    schedule: { kind: "every", ms: 1_000 },
  });

  // Tick 1: worker creates persistent dedicated session -> survives Run 1 finish.
  await clock.advance(1_000);
  await eventually(async () => (await finishedRuns(host)).length === 1, 20_000, "worker tick 1 should finish");
  const wRes1 = ((await finishedRuns(host))[0]!.data as { outcome: { result: { session: string; reused: boolean } } }).outcome.result;
  expect(wRes1.reused).toBe(false);
  const workerSessionId = wRes1.session;
  await Bun.sleep(100);
  expect((await host.call(sessionGet, { id: workerSessionId })).state).not.toBe("ended");

  // Tick 2: worker's Run 2 reuses the exact same persistent dedicated session!
  await clock.advance(1_000);
  await eventually(async () => (await finishedRuns(host)).length === 2, 20_000, "worker tick 2 should reuse session");
  const wRes2 = ((await finishedRuns(host))[1]!.data as { outcome: { result: { session: string; reused: boolean } } }).outcome.result;
  expect(wRes2).toMatchObject({ session: workerSessionId, reused: true });

  // Cross-tenant isolation: another narrowed client cannot target `worker`'s persistent session!
  const crossReg = await otherWorker.call(workflowRegister, { file: hijackFile });
  const crossStart = await otherWorker.call(workflowStart, { id: crossReg.id, args: { sessionId: workerSessionId } });
  const crossDone = await otherWorker.call(workflowWait, { run: crossStart.run, timeoutMs: 20_000 });
  expect(crossDone.state).toBe("paused");
  expect(crossDone.reason).toMatch(/outside the caller's run/);

  // Revoke worker's grant -> cascades AccessClosed -> ends persistent workerSessionId!
  await owner.call(actionName("access.grant.close"), {
    principal: workerPrincipal,
    reason: "worker revoked",
  });
  await eventually(
    async () => (await host.call(sessionGet, { id: workerSessionId })).state === "ended",
    10_000,
    "revoking installer grant must cascade to close its persistent dedicated session",
  );
}, 90_000);
