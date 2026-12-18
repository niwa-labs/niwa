// A fan-out of agent calls wider than the capacity that answers them waits in the queue: no
// harness process is made for a branch until the operation that asks its question holds a slot,
// and no branch is lost to the pool in the meantime.

import { expect, test } from "bun:test";

import { rmSync } from "node:fs";
import { join } from "node:path";

import type { ActionName } from "@niwa-labs/core";
import { harnessId, machineId, sessionId } from "@niwa-labs/harness";
import type { Harness, SessionControl, SessionId } from "@niwa-labs/harness";
import { createNiwa, sessions, eventually, openBoxes, tempDirSync } from "@niwa-labs/testing";

import { workflow, workflowCancel, workflowStart, workflowStop } from "../src/index.ts";

const HARNESS = harnessId("queue-harness");

/** The text of a prompt, however the sessions module shaped it. */
function promptText(prompt: unknown): string {
  if (typeof prompt === "string") return prompt;
  const sections = (prompt as { sections?: Array<{ text?: string }> } | undefined)?.sections;
  return Array.isArray(sections) ? sections.map((section) => section.text ?? "").join(" ") : "";
}

/**
 * A harness whose asks wait until the test answers them, that counts the processes it was asked to
 * start, and that — like a real one — refuses to attach a session that never ran a turn.
 */
class QueueControl implements SessionControl {
  readonly waiting: Array<() => void> = [];
  /** The prompt of every ask that is still waiting, in the order they were made. */
  readonly askingFor: string[] = [];
  /** Every ask that was made, with the session it was made on. */
  readonly asked: Array<{ readonly prompt: string; readonly native: string }> = [];
  readonly closed: string[] = [];
  starts = 0;
  asks = 0;
  most = 0;
  /** Holds the next `start` until the test releases it: a harness slow to name its session. */
  startGate: (() => void) | undefined;
  private holdStart = false;
  /** Fail the next ask with a transient failure the ledger may safely resend. */
  failNextAskTransient = false;
  private counter = 0;
  private readonly live = new Set<string>();
  private readonly turns = new Map<string, number>();

  /** Make the next `start` wait until `releaseStart` is called. */
  holdNextStart(): void {
    this.holdStart = true;
  }

  releaseStart(): void {
    const gate = this.startGate;
    this.startGate = undefined;
    gate?.();
  }

  async start(): Promise<{ session: SessionId }> {
    if (this.holdStart) {
      this.holdStart = false;
      await new Promise<void>((resolve) => {
        this.startGate = resolve;
      });
    }
    this.counter += 1;
    this.starts += 1;
    const id = sessionId(HARNESS, `session-${String(this.counter)}`);
    this.live.add(id.native);
    return { session: id };
  }

  async resume(id: SessionId): Promise<void> {
    if (!this.live.has(id.native)) throw new Error(`Resource not found: ${id.native}`);
    if ((this.turns.get(id.native) ?? 0) === 0) throw new Error(`Resource not found: ${id.native}`);
  }

  async send() {
    return { status: "started" as const, turn: 1 };
  }

  async interrupt(): Promise<void> {}

  async ask<T>(id: SessionId, options?: { prompt?: unknown }): Promise<{ session: SessionId; value: T; at: never }> {
    this.asks += 1;
    this.turns.set(id.native, (this.turns.get(id.native) ?? 0) + 1);
    const prompt = promptText(options?.prompt);
    this.askingFor.push(prompt);
    this.asked.push({ prompt, native: id.native });
    if (this.failNextAskTransient) {
      this.failNextAskTransient = false;
      // A failure the ledger resends: nothing was sent, so the same operation is tried again.
      throw Object.assign(new Error("connection reset"), {
        failure: { kind: "transient", code: "net:reset", delivery: "not-sent" },
      });
    }
    await new Promise<void>((resolve) => {
      this.waiting.push(resolve);
      this.most = Math.max(this.most, this.waiting.length);
    });
    return { session: id, value: { answer: String(id.native) } as T, at: 0 as never };
  }

  /** Answers the oldest ask that waits. */
  answer(): void {
    this.waiting.shift()?.();
    this.askingFor.shift();
  }

  /** Answers the ask whose prompt names `text`: the branch it was made from. */
  answerBranch(text: string): void {
    const at = this.askingFor.findIndex((prompt) => prompt.includes(text));
    if (at < 0) throw new Error(`no ask is waiting for "${text}"`);
    this.askingFor.splice(at, 1);
    this.waiting.splice(at, 1)[0]?.();
  }

  async close(id: SessionId): Promise<void> {
    this.live.delete(id.native);
    this.closed.push(id.native);
  }

  async *life(): AsyncIterable<never> {
    await new Promise<never>(() => {});
  }

  async state(id: SessionId): Promise<"running" | "idle" | "unknown"> {
    return this.live.has(id.native) ? "idle" : "unknown";
  }
}

const instance: Harness = {
  id: HARNESS,
  kind: "queue-kind" as never,
  machine: machineId("machine-1"),
  home: "/tmp/queue-home",
  sides: {
    control: {
      start: true,
      resume: true,
      send: true,
      interrupt: false,
      ask: true,
      structuredOutput: true,
      launch: { model: false, effort: [], modes: [] },
    },
  },
};

test("branches queued for a slot hold no harness process until they are admitted", async () => {
  const control = new QueueControl();
  const home = tempDirSync("agent-deferred");
  const niwa = createNiwa({ home });
  niwa.use(
    sessions({
      harnesses: [{ instance, control }],
      sandbox: openBoxes(),
      caps: { [HARNESS]: 1 },
      pool: { idleTimeoutMs: 60 },
    }),
  );
  niwa.use(workflow({ harnesses: [HARNESS] }));
  await niwa.serve();
  try {
    const script = join(home, "script.js");
    await Bun.write(
      script,
      [
        "export default workflow({ output: z.json() }, async () => {",
        '  return await parallel([',
        '    () => ask({ harness: "queue-harness" }, "one"),',
        '    () => ask({ harness: "queue-harness" }, "two"),',
        '    () => ask({ harness: "queue-harness" }, "three"),',
        "  ]);",
        "});",
        "",
      ].join("\n"),
    );
    await niwa.call("workflow.start" as ActionName, { file: script } as never);
    await eventually(() => control.waiting.length === 1, 10_000, "the first ask should be made");

    // The other two branches are queued for the one slot: they hold no process at all.
    await Bun.sleep(300);
    expect(control.starts).toBe(1);
    expect(control.waiting).toHaveLength(1);
    expect(control.most).toBe(1);
    // The idle timeout is far shorter than the wait: the session that holds the slot stays warm.
    expect(control.closed).toEqual([]);

    control.answer();
    await eventually(() => control.waiting.length === 1, 10_000, "the second ask should be made once the first is answered");
    expect(control.starts).toBe(2);
    control.answer();
    await eventually(() => control.waiting.length === 1, 10_000, "the third ask should be made once the second is answered");
    expect(control.starts).toBe(3);
    control.answer();
    await eventually(
      async () => (await niwa.records.read()).some((row) => row.type === "workflow.run.finished"),
      10_000,
      "every branch should be answered and the run should finish",
    );
    expect(control.starts).toBe(3);
    expect(control.most).toBe(1);
  } finally {
    await niwa.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("a run cancelled while its branches are queued leaves no harness process behind", async () => {
  const control = new QueueControl();
  const home = tempDirSync("agent-deferred-cancel");
  const niwa = createNiwa({ home });
  niwa.use(
    sessions({
      harnesses: [{ instance, control }],
      sandbox: openBoxes(),
      caps: { [HARNESS]: 1 },
      pool: { idleTimeoutMs: 60 },
    }),
  );
  niwa.use(workflow({ harnesses: [HARNESS] }));
  await niwa.serve();
  try {
    const script = join(home, "script.js");
    await Bun.write(
      script,
      [
        "export default workflow({ output: z.json() }, async () => {",
        '  return await parallel([',
        '    () => ask({ harness: "queue-harness" }, "one"),',
        '    () => ask({ harness: "queue-harness" }, "two"),',
        '    () => ask({ harness: "queue-harness" }, "three"),',
        "  ]);",
        "});",
        "",
      ].join("\n"),
    );
    const { run } = await niwa.call(workflowStart, { file: script });
    await eventually(() => control.waiting.length === 1, 10_000, "the first ask should be made");

    // Two branches are still queued for the one slot: cancelling them has nothing to stop.
    const before = control.starts;
    await niwa.call(workflowCancel, { run });
    await eventually(
      async () => (await niwa.records.read()).some((row) => row.type === "workflow.run.finished"),
      15_000,
      "the cancelled run should finish",
    );
    await Bun.sleep(250);
    const rows = await niwa.records.read();
    const finished = rows.filter((row) => row.type === "workflow.run.finished");
    expect(finished.map((row) => (row.data as { outcome: { status: string } }).outcome.status)).toEqual(["cancelled"]);
    // No pause for the owner, no further process, and no branch that was never admitted was asked.
    expect(rows.filter((row) => row.type === "workflow.run.paused")).toEqual([]);
    expect(control.starts).toBe(before);
    expect(control.asks).toBe(1);
  } finally {
    await niwa.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("a stopped branch ends the session its ask started while the run goes on", async () => {
  const control = new QueueControl();
  const home = tempDirSync("agent-deferred-branch-stop");
  const niwa = createNiwa({ home });
  niwa.use(
    sessions({
      harnesses: [{ instance, control }],
      sandbox: openBoxes(),
      caps: { [HARNESS]: 2 },
      pool: { idleTimeoutMs: 60 },
    }),
  );
  niwa.use(workflow({ harnesses: [HARNESS] }));
  await niwa.serve();
  try {
    const script = join(home, "script.js");
    await Bun.write(
      script,
      [
        "export default workflow({ output: z.json() }, async () => {",
        '  return await scope("work", undefined, async (s) => {',
        '    s.start("a", () => ask({ harness: "queue-harness" }, "branch a"));',
        '    s.start("b", () => ask({ harness: "queue-harness" }, "branch b"));',
        "    return await s.rest();",
        "  });",
        "});",
        "",
      ].join("\n"),
    );
    const { run } = await niwa.call(workflowStart, { file: script });
    await eventually(() => control.waiting.length === 2, 10_000, "both branches should be asked");
    expect(control.starts).toBe(2);
    // Which session belongs to which branch is the ask each was made with, not the order they came.
    const aSession = control.asked.find((entry) => entry.prompt.includes("branch a"))?.native;
    const bSession = control.asked.find((entry) => entry.prompt.includes("branch b"))?.native;
    expect(aSession).toBeString();
    expect(bSession).toBeString();

    // Branch a is stopped: the run goes on with branch b, and the session of the stopped branch —
    // which the composite started under its own ask, so no step resource names it — is ended.
    await niwa.call(workflowStop, { run, at: "@work.a", reason: "drop branch a" });
    await eventually(() => control.closed.length === 1, 10_000, "the stopped branch should end its session");
    // Only the stopped branch's session is closed, and only once, while the other branch waits.
    expect(control.closed).toEqual([aSession]);

    control.answerBranch("branch b");
    await eventually(
      async () => (await niwa.records.read()).some((row) => row.type === "workflow.run.finished"),
      15_000,
      "the run should finish with the branch that was left",
    );
    const rows = await niwa.records.read();
    const finished = rows.filter((row) => row.type === "workflow.run.finished");
    expect(finished).toHaveLength(1);
    expect(finished[0]?.data).toMatchObject({
      outcome: { status: "done", result: { a: { ok: false }, b: { ok: true } } },
    });
    // Both sessions are closed exactly once: the stopped one by the stop, the other when its
    // answer was taken. No session was started or closed in any other way.
    expect([...control.closed].sort()).toEqual([aSession, bSession].sort());
    expect(control.starts).toBe(2);
    expect(rows.filter((row) => row.type === "workflow.run.paused")).toEqual([]);
  } finally {
    await niwa.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("a retried ask asks the session its operation already made, never a second one", async () => {
  const control = new QueueControl();
  control.failNextAskTransient = true;
  const home = tempDirSync("agent-deferred-retry");
  const niwa = createNiwa({ home });
  niwa.use(
    sessions({
      harnesses: [{ instance, control }],
      sandbox: openBoxes(),
      caps: { [HARNESS]: 1 },
      pool: { idleTimeoutMs: 60 },
    }),
  );
  niwa.use(workflow({ harnesses: [HARNESS] }));
  await niwa.serve();
  try {
    const script = join(home, "script.js");
    await Bun.write(
      script,
      [
        "export default workflow({ output: z.json() }, async () => {",
        '  return await ask({ harness: "queue-harness" }, "one");',
        "});",
        "",
      ].join("\n"),
    );
    await niwa.call(workflowStart, { file: script });
    // The first attempt fails with a reset the ledger resends; the second ask waits for an answer.
    await eventually(() => control.asks === 2 && control.waiting.length === 1, 20_000, "the ask should be retried");
    // One session was made for this operation: the retry asks it, it does not start another.
    expect(control.starts).toBe(1);
    expect(control.asked.map((entry) => entry.native)).toEqual(["session-1", "session-1"]);
    control.answer();
    await eventually(
      async () => (await niwa.records.read()).some((row) => row.type === "workflow.run.finished"),
      15_000,
      "the retried ask should finish the run",
    );
    const rows = await niwa.records.read();
    const finished = rows.filter((row) => row.type === "workflow.run.finished");
    expect(finished).toHaveLength(1);
    expect(finished[0]?.data).toMatchObject({ outcome: { status: "done", result: { answer: "session-1" } } });
    expect(control.starts).toBe(1);
  } finally {
    await niwa.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("a run cancelled while its harness is still naming its session asks nothing and ends that session", async () => {
  const control = new QueueControl();
  control.holdNextStart();
  const home = tempDirSync("agent-deferred-cancel-start");
  const niwa = createNiwa({ home });
  niwa.use(
    sessions({
      harnesses: [{ instance, control }],
      sandbox: openBoxes(),
      caps: { [HARNESS]: 1 },
      pool: { idleTimeoutMs: 60 },
    }),
  );
  niwa.use(workflow({ harnesses: [HARNESS] }));
  await niwa.serve();
  try {
    const script = join(home, "script.js");
    await Bun.write(
      script,
      [
        "export default workflow({ output: z.json() }, async () => {",
        '  return await ask({ harness: "queue-harness" }, "one");',
        "});",
        "",
      ].join("\n"),
    );
    const { run } = await niwa.call(workflowStart, { file: script });
    await eventually(() => control.startGate !== undefined, 10_000, "the harness should be asked to start");

    // The stop lands while the harness has not named a session yet.
    await niwa.call(workflowCancel, { run });
    control.releaseStart();
    await eventually(
      async () => (await niwa.records.read()).some((row) => row.type === "workflow.run.finished"),
      15_000,
      "the cancelled run should finish",
    );
    await Bun.sleep(250);
    const rows = await niwa.records.read();
    const finished = rows.filter((row) => row.type === "workflow.run.finished");
    expect(finished.map((row) => (row.data as { outcome: { status: string } }).outcome.status)).toEqual(["cancelled"]);
    // The session the harness named after the stop is ended exactly once — the harness closed it,
    // and the pool holds no entry that would close it again — and nothing was ever asked of it.
    expect(control.asks).toBe(0);
    expect(control.closed).toEqual(["session-1"]);
    expect(control.waiting).toEqual([]);
    expect(rows.filter((row) => row.type === "workflow.run.paused")).toEqual([]);
    // The operation ended cancelled, and the one slot went with it: another ask runs at once.
    const cancelled = rows.filter((row) => row.type === "session.operation.cancelled");
    expect(cancelled.length).toBeGreaterThanOrEqual(1);
    const second = join(home, "second.js");
    await Bun.write(
      second,
      [
        "export default workflow({ output: z.json() }, async () => {",
        '  return await ask({ harness: "queue-harness" }, "two");',
        "});",
        "",
      ].join("\n"),
    );
    await niwa.call(workflowStart, { file: second });
    await eventually(() => control.waiting.length === 1, 15_000, "the slot of the cancelled ask should be free");
    control.answer();
    await eventually(
      async () => (await niwa.records.read()).filter((row) => row.type === "workflow.run.finished").length === 2,
      15_000,
      "the second run should finish on the freed slot",
    );
    expect(control.starts).toBe(2);
    expect([...control.closed].sort()).toEqual(["session-1", "session-2"]);
  } finally {
    await niwa.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("a prompt-less agent call still starts its session at once", async () => {
  const control = new QueueControl();
  const home = tempDirSync("agent-promptless");
  const niwa = createNiwa({ home });
  niwa.use(sessions({ harnesses: [{ instance, control }], sandbox: openBoxes(), pool: { idleTimeoutMs: 0 } }));
  niwa.use(workflow({ harnesses: [HARNESS] }));
  await niwa.serve();
  try {
    const script = join(home, "script.js");
    await Bun.write(
      script,
      [
        "export default workflow({ output: z.json() }, async () => {",
        '  const opened = await session({ harness: "queue-harness" });',
        "  const id = opened.id;",
        "  await opened.end();",
        "  return { id };",
        "});",
        "",
      ].join("\n"),
    );
    await niwa.call("workflow.start" as ActionName, { file: script } as never);
    await eventually(
      async () => (await niwa.records.read()).some((row) => row.type === "workflow.run.finished"),
      10_000,
      "a call without a prompt opens its session without waiting for a slot and asks nothing",
    );
    // The session of a call with no prompt is started at once, and no question is ever asked.
    expect(control.starts).toBe(1);
    expect(control.asks).toBe(0);
    expect(control.waiting).toEqual([]);
  } finally {
    await niwa.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
