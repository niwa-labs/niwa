// The recovery of a composite whose session was lost before it ever ran a turn: a session the
// harness never wrote down cannot be attached again, so the composite ends it and starts one more
// once, and only when the failure proves that is what happened.

import { expect, test } from "bun:test";

import { rmSync } from "node:fs";
import { join } from "node:path";

import type { ActionName } from "@niwa-labs/core";
import { harnessId, machineId, sessionId } from "@niwa-labs/harness";
import type { Harness, SessionControl, SessionId } from "@niwa-labs/harness";
import type { SessionEvent } from "@niwa-labs/harness";
import { createNiwa, sessions, eventually, openBoxes, tempDirSync } from "@niwa-labs/testing";

import { workflow } from "../src/index.ts";

const HARNESS = harnessId("zero-turn-harness");

/**
 * A harness whose processes are lost before their first turn: its `resume` answers what a real one
 * answers for a session it never wrote down. How many sessions it loses that way is the difference
 * between a recovery that works and one that has to stop.
 */
class ZeroTurnControl implements SessionControl {
  starts = 0;
  asks = 0;
  /** Which sessions were asked a question: the first session of a recovered run never is. */
  readonly askedFor: string[] = [];
  readonly closed: string[] = [];
  /** How many sessions die before their first turn; "always" is a harness that keeps none. */
  dieCount: number | "always" = 1;
  /** The ask fails with this message instead of answering. */
  failWith?: string;
  /** What the harness says when it knows no such session; `{native}` is the session it was asked for. */
  missingMessage = "Resource not found: {native}";
  /** The harness reports a turn in progress for every session it is given. */
  turnStarted = false;
  private counter = 0;
  private lost = 0;
  private readonly dead = new Set<string>();
  private readonly asked = new Set<string>();

  private dies(id: SessionId): boolean {
    if (this.asked.has(id.native)) return false;
    if (this.dead.has(id.native)) return true;
    if (this.dieCount === "always" || this.lost < this.dieCount) {
      this.dead.add(id.native);
      this.lost += 1;
      return true;
    }
    return false;
  }

  async start(): Promise<{ session: SessionId }> {
    this.counter += 1;
    this.starts += 1;
    return { session: sessionId(HARNESS, `session-${String(this.counter)}`) };
  }

  async resume(id: SessionId): Promise<void> {
    if (this.dies(id)) throw new Error(this.missingMessage.replace("{native}", id.native));
  }

  async send() {
    return { status: "started" as const, turn: 1 };
  }

  async interrupt(): Promise<void> {}

  async ask<T>(id: SessionId): Promise<{ session: SessionId; value: T; at: never }> {
    this.asks += 1;
    this.askedFor.push(id.native);
    if (this.failWith !== undefined) throw new Error(this.failWith);
    this.asked.add(id.native);
    return { session: id, value: { answer: String(id.native) } as T, at: 0 as never };
  }

  async close(id: SessionId): Promise<void> {
    this.closed.push(id.native);
  }

  async *life(id: SessionId): AsyncIterable<SessionEvent> {
    if (this.turnStarted) yield { kind: "turn-started", turn: 1, at: Date.now() } as SessionEvent;
    void id;
    await new Promise<never>(() => {});
  }

  async state(id: SessionId): Promise<"running" | "idle" | "unknown"> {
    // The process of a session that was never asked anything is gone: the harness has to be asked
    // for it again, and says it knows no such session.
    return this.dies(id) ? "unknown" : "idle";
  }
}

const instance: Harness = {
  id: HARNESS,
  kind: "zero-turn-kind" as never,
  machine: machineId("machine-1"),
  home: "/tmp/zero-turn-home",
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

async function askScript(home: string): Promise<string> {
  const script = join(home, "script.js");
  await Bun.write(
    script,
    [
      "export default workflow({ output: z.json() }, async () => {",
      '  return await ask({ harness: "zero-turn-harness" }, "one");',
      "});",
      "",
    ].join("\n"),
  );
  return script;
}

/** Run one composite ask against the control and give back the records it left. */
async function runAsk(home: string, control: ZeroTurnControl): Promise<{ rows: Awaited<ReturnType<HostRecords>> }> {
  const niwa = createNiwa({ home });
  niwa.use(sessions({ harnesses: [{ instance, control }], sandbox: openBoxes(), pool: { idleTimeoutMs: 0 } }));
  niwa.use(workflow({ harnesses: [HARNESS] }));
  await niwa.serve();
  try {
    const script = await askScript(home);
    await niwa.call("workflow.start" as ActionName, { file: script } as never);
    return { rows: await settle(niwa) };
  } finally {
    await niwa.close();
  }
}

type HostRecords = Awaited<ReturnType<ReturnType<typeof createNiwa>["records"]["read"]>>;

/** Wait until the run has nothing left to do on its own: it finished or it paused for its owner. */
async function settle(niwa: ReturnType<typeof createNiwa>): Promise<HostRecords> {
  await eventually(
    async () => {
      const rows = await niwa.records.read();
      return (
        rows.some((row) => row.type === "workflow.run.finished") || rows.some((row) => row.type === "workflow.run.paused")
      );
    },
    15_000,
    "the run should either finish or pause for its owner",
  );
  await Bun.sleep(300);
  return await niwa.records.read();
}

const recoverySteps = (rows: HostRecords) =>
  rows.filter(
    (row) => row.type === "workflow.step.started" && String((row.data as { action?: string }).action) === "workflow.agent.recover",
  );

test("a session lost before its first turn is discarded and started once more", async () => {
  const control = new ZeroTurnControl();
  // The wording a harness with nothing to add gives: no session id in it at all.
  control.missingMessage = "Resource not found";
  const home = tempDirSync("agent-zero-turn");
  try {
    const rows = (await runAsk(home, control)).rows;
    // The first session was never asked anything: it is discarded, and the answer came from the
    // second, which the harness kept.
    expect(control.starts).toBe(2);
    expect(control.askedFor).toEqual(["session-2"]);
    expect(recoverySteps(rows)).toHaveLength(1);
    const finished = rows.filter((row) => row.type === "workflow.run.finished");
    expect(finished).toHaveLength(1);
    expect(finished[0]?.data).toMatchObject({ outcome: { status: "done", result: { answer: "session-2" } } });
    // The dead session is ended, and the record says why: the typed missing-session cleanup keeps
    // the words that say the harness never wrote the session down, not a generic failure.
    const ended = rows.filter((row) => row.type === "session.ended").map((row) => row.data as { session: string; reason: string });
    expect(ended.some((row) => row.reason.includes("never ran a turn"))).toBe(true);
    // Each session is closed exactly once: the lost one by its cleanup, the kept one when its
    // answer was taken. Nothing was replaced behind the script's back.
    expect(control.closed).toEqual(["session-1", "session-2"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("the recovery is bounded to one fresh session and leaves a second failure to the owner", async () => {
  const control = new ZeroTurnControl();
  // This harness keeps no session at all: the fresh one is lost the same way as the first.
  control.dieCount = "always";
  const home = tempDirSync("agent-zero-turn-bounded");
  try {
    const rows = (await runAsk(home, control)).rows;
    // Exactly one recovery, marked durably: two sessions were started, and the run waits for its owner.
    expect(control.starts).toBe(2);
    // Neither session was ever asked: the attach failed for both.
    expect(control.askedFor).toEqual([]);
    expect(rows.some((row) => row.type === "workflow.run.finished")).toBe(false);
    expect(recoverySteps(rows)).toHaveLength(1);
    // Both sessions were closed exactly once, by the cleanup of the failure that ended each.
    expect(control.closed).toEqual(["session-1", "session-2"]);
    const paused = rows.filter((row) => row.type === "workflow.run.paused");
    expect(paused).toHaveLength(2);
    expect((paused[1]?.data as { reason: string }).reason).toContain("never ran a turn");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("a failure that says nothing about a missing session is never recovered behind the script's back", async () => {
  const control = new ZeroTurnControl();
  control.dieCount = 0;
  control.failWith = "the harness refused the question";
  const home = tempDirSync("agent-zero-turn-other");
  try {
    const rows = (await runAsk(home, control)).rows;
    expect(control.starts).toBe(1);
    expect(rows.some((row) => row.type === "workflow.run.finished")).toBe(false);
    expect(recoverySteps(rows)).toHaveLength(0);
    expect(rows.filter((row) => row.type === "workflow.run.paused")).toHaveLength(1);
    // The failure closes the one session it was about; no other session is started.
    expect(control.closed).toEqual(["session-1"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("a session that already ran a turn is never replaced, even when the attach says not found", async () => {
  const control = new ZeroTurnControl();
  control.dieCount = 0;
  control.turnStarted = true;
  control.failWith = "Resource not found: session-1";
  const home = tempDirSync("agent-zero-turn-started");
  try {
    const rows = (await runAsk(home, control)).rows;
    // The turn in the journal is what makes this session the owner's, not a lost one to replace.
    expect(control.starts).toBe(1);
    expect(rows.some((row) => row.type === "session.turn-started")).toBe(true);
    expect(rows.some((row) => row.type === "workflow.run.finished")).toBe(false);
    expect(recoverySteps(rows)).toHaveLength(0);
    expect(rows.filter((row) => row.type === "workflow.run.paused")).toHaveLength(1);
    // Its own session is ended with the failure, and nothing was started in its place.
    expect(control.closed).toEqual(["session-1"]);
    expect(control.starts).toBe(1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
