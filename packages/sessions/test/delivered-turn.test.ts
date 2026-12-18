/**
 * A tool-bearing turn a live harness settled itself (`delivery: "delivered"`, Ncode's
 * `turn_failed` with reason `terminal_empty`) must free its pool charge and let the turn already
 * queued behind it go at once. The same disconnect after a tool call leaves the running turn
 * `uncertain`: the charge is held and the queued turn waits for an owner.
 *
 * Two shapes are covered: a follow-up turn queued on the same session behind the running turn, and
 * a second session's turn queued behind the one subscription slot.
 */

import { describe, expect, test } from "bun:test";

import { timestamp } from "@niwa-labs/core";
import {
  LifeEventHub,
  harnessId,
  harnessKind,
  machineId,
  sessionId,
} from "@niwa-labs/harness";
import type {
  CompactResult,
  DeliveryReceipt,
  Harness,
  LifeEvent,
  SessionControl,
  SessionId,
  SessionState,
  StartOptions,
  StartedSession,
} from "@niwa-labs/harness";
import { createNiwa, eventually, openBoxes, tempHome, testClock } from "@niwa-labs/testing";

import {
  sessionOperationGet,
  sessionPoolOperations,
  sessionPoolSummary,
  sessionStart,
  sessionTurnSend,
  sessionTurnSubmit,
  sessions,
} from "../src/index.ts";

const BASE_TIME = 1_760_000_000_000;

function makeHarness(id: string): Harness {
  return {
    id: harnessId(id),
    kind: harnessKind("ncode"),
    machine: machineId("machine-1"),
    home: `/tmp/${id}-home`,
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: true,
        ask: true,
        launch: { model: true, effort: [], modes: ["auto", "full"] },
        tools: { niwaOnly: true, allow: true },
      },
    },
  };
}

interface Sent {
  readonly nativeId: string;
  readonly message: string;
  readonly turn: number;
}

/**
 * A harness whose turns the test ends by hand. A message that arrives while a turn of the same
 * session is still running is queued behind it, as the live harnesses do, and starts when that
 * turn ends. A turn can call a tool before it ends.
 */
class ControlledHarness implements SessionControl {
  readonly hubs = new Map<string, LifeEventHub>();
  readonly turns = new Map<string, number>();
  readonly active = new Map<string, number>();
  /** Every message the host handed over, whether it started at once or queued. */
  readonly sends: Sent[] = [];
  /** The turns that actually began, in the order they began. */
  readonly started: Sent[] = [];
  readonly queued: Sent[] = [];
  #seq = 0;

  #hubOf(nativeId: string): LifeEventHub {
    let hub = this.hubs.get(nativeId);
    if (hub === undefined) {
      hub = new LifeEventHub();
      this.hubs.set(nativeId, hub);
    }
    return hub;
  }

  async start(options: StartOptions): Promise<StartedSession> {
    const nativeId = `n-${String(++this.#seq)}`;
    const hub = new LifeEventHub();
    this.hubs.set(nativeId, hub);
    const id = sessionId(harnessId("ncode-fake"), nativeId);
    const promptText = options.prompt.sections.map((section) => section.text).join("\n").trim();
    if (promptText.length > 0) await this.send(id, promptText);
    return { session: id };
  }

  async resume(id: SessionId): Promise<void> {
    this.hubs.set(id.native, new LifeEventHub());
  }

  async send(id: SessionId, message: string): Promise<DeliveryReceipt> {
    const turn = (this.turns.get(id.native) ?? 0) + 1;
    this.turns.set(id.native, turn);
    const sent: Sent = { nativeId: id.native, message, turn };
    this.sends.push(sent);
    if (this.active.has(id.native)) {
      this.queued.push(sent);
      return { status: "queued", turn, at: timestamp(Date.now()) };
    }
    this.#begin(sent);
    return { status: "started", turn, at: timestamp(Date.now()) };
  }

  #begin(sent: Sent): void {
    this.active.set(sent.nativeId, sent.turn);
    this.started.push(sent);
    const hub = this.#hubOf(sent.nativeId);
    queueMicrotask(() => {
      hub.emit({ kind: "turn-started", turn: sent.turn, at: Date.now() });
    });
  }

  /** The running turn called a tool: its side effects are committed before the turn ends. */
  callTool(nativeId: string, turn: number): void {
    const hub = this.#hubOf(nativeId);
    hub.emit({
      kind: "tool-call",
      at: Date.now(),
      callId: `call-${String(turn)}`,
      name: "read",
      category: "read",
      target: "README.md",
    });
    hub.emit({
      kind: "tool-result",
      at: Date.now(),
      callId: `call-${String(turn)}`,
      name: "read",
      category: "read",
      ok: true,
    });
  }

  /** End the running turn; a turn queued behind it on that session begins at once. */
  endTurn(
    nativeId: string,
    turn: number,
    outcome: {
      readonly kind: "completed" | "failed" | "unknown";
      readonly answer?: string;
      readonly diagnostic?: string;
      readonly failure?: Record<string, unknown>;
    },
  ): void {
    this.#hubOf(nativeId).emit({
      kind: "turn-ended",
      turn,
      at: Date.now(),
      outcome: outcome.kind,
      ...(outcome.answer === undefined ? {} : { answer: outcome.answer }),
      ...(outcome.diagnostic === undefined ? {} : { diagnostic: outcome.diagnostic }),
      ...(outcome.failure === undefined ? {} : { failure: outcome.failure as never }),
    });
    if (this.active.get(nativeId) === turn) this.active.delete(nativeId);
    // A turn that became uncertain kept the session busy; only a turn the harness let go of frees
    // the queue, so an `unknown` end leaves the queued turn where it is.
    if (outcome.kind === "unknown") return;
    const next = this.queued.findIndex((sent) => sent.nativeId === nativeId);
    if (next === -1) return;
    const [queued] = this.queued.splice(next, 1);
    if (queued !== undefined) this.#begin(queued);
  }

  async compact(): Promise<CompactResult> {
    return { summary: "compacted" };
  }

  async interrupt(): Promise<void> {}

  async close(): Promise<void> {}

  async dispose(): Promise<void> {
    for (const hub of this.hubs.values()) hub.close();
  }

  life(id: SessionId): AsyncIterable<LifeEvent> {
    return this.#hubOf(id.native).stream();
  }

  async state(): Promise<SessionState> {
    return "idle";
  }
}

async function hostWith(control: ControlledHarness) {
  const home = await tempHome();
  const clock = testClock(BASE_TIME);
  const host = createNiwa({ home: home.path, clock });
  host.use(
    sessions({
      harnesses: [{ instance: makeHarness("ncode-fake"), control }],
      sandbox: openBoxes(),
      // One subscription slot.
      quotas: {
        strict: false,
        pools: { "nc-main": { concurrency: 1 } },
        routes: { "ncode-fake": { default: { pool: "nc-main" } } },
      },
    }),
  );
  await host.serve();
  return { host, home };
}

/** The operation the pool holds on the running slot. */
async function activeOperation(host: Awaited<ReturnType<typeof hostWith>>["host"]): Promise<string> {
  const active = await host.call(sessionPoolOperations, { tab: "active" });
  const row = active.items[0];
  if (row === undefined) throw new Error("no active operation on the pool");
  return row.operation;
}

describe("a turn queued on the same session behind a delivered failed turn", () => {
  test("the queued follow-up runs on the same native session, the failed operation settles and its charge is gone", async () => {
    const control = new ControlledHarness();
    const { host, home } = await hostWith(control);
    try {
      const { session } = (await host.call(sessionStart, { harness: "ncode-fake", prompt: "" })) as {
        session: string;
      };
      const one = await host.call(sessionTurnSend, { session, message: "turn one" });
      await eventually(async () => control.started.length === 1);
      const running = control.started[0]!;
      control.callTool(running.nativeId, running.turn);
      const runningOp = await activeOperation(host);

      // Turn 2 goes to the same session while turn 1 still runs: the harness queues it behind the
      // running turn, and the host keeps its operation charged on that receipt.
      const two = await host.call(sessionTurnSend, { session, message: "turn two" });
      expect(two.receipt).toMatchObject({ status: "queued", turn: 2 });
      expect(two.handle.session).toBe(one.handle.session);
      expect(two.handle.turn).toBe(2);
      expect(control.sends.map((sent) => sent.nativeId)).toEqual([running.nativeId, running.nativeId]);
      expect(control.started.map((sent) => sent.message)).toEqual(["turn one"]);
      expect(control.queued.map((sent) => sent.turn)).toEqual([2]);
      const before = await host.call(sessionPoolSummary, {});
      expect(before.uncertain).toBe(0);
      expect(before.activeFinite).toBe(2);
      const bothOps = (await host.call(sessionPoolOperations, { tab: "active" })).items.map((row) => row.operation);
      expect(bothOps).toHaveLength(2);
      expect(bothOps).toContain(runningOp);
      const followUpOp = bothOps.find((op) => op !== runningOp)!;

      // Ncode's own turn failure after tool calls: `turn_failed` / `terminal_empty`, delivered.
      control.endTurn(running.nativeId, running.turn, {
        kind: "failed",
        diagnostic: "terminal_empty",
        failure: { kind: "harness", code: "turn_failed", delivery: "delivered" },
      });

      // Turn 1 settles terminal failed, never uncertain, and its charge is released...
      await eventually(
        async () => (await host.call(sessionOperationGet, { operation: runningOp })).state === "failed",
      );
      const failed = await host.call(sessionOperationGet, { operation: runningOp });
      expect(failed.state).toBe("failed");
      expect(failed.reason).toBe("terminal_empty");

      // ...and the queued follow-up went out on the same native session by itself.
      await eventually(async () => control.started.length === 2);
      const next = control.started[1]!;
      expect(next.message).toBe("turn two");
      expect(next.turn).toBe(2);
      expect(next.nativeId).toBe(running.nativeId);
      expect(control.queued).toEqual([]);

      // The failed turn's charge is gone: one charge left, the one the follow-up holds.
      const after = await host.call(sessionPoolSummary, {});
      expect(after.uncertain).toBe(0);
      expect(after.activeFinite).toBe(1);
      expect((await host.call(sessionPoolOperations, { tab: "active" })).items.map((row) => row.operation)).toEqual([
        followUpOp,
      ]);

      // The follow-up ends of itself; its operation succeeds and frees the last charge.
      control.endTurn(next.nativeId, next.turn, { kind: "completed", answer: "done" });
      await eventually(
        async () => (await host.call(sessionOperationGet, { operation: followUpOp })).state === "succeeded",
      );
      expect((await host.call(sessionPoolSummary, {})).activeFinite).toBe(0);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("a disconnect after the tool call keeps the same-session follow-up queued behind a held charge", async () => {
    const control = new ControlledHarness();
    const { host, home } = await hostWith(control);
    try {
      const { session } = (await host.call(sessionStart, { harness: "ncode-fake", prompt: "" })) as {
        session: string;
      };
      await host.call(sessionTurnSend, { session, message: "turn one" });
      await eventually(async () => control.started.length === 1);
      const running = control.started[0]!;
      control.callTool(running.nativeId, running.turn);
      const runningOp = await activeOperation(host);
      await host.call(sessionTurnSend, { session, message: "turn two" });
      expect(control.queued.map((sent) => sent.turn)).toEqual([2]);

      // Nobody can say what the provider did with the tool-bearing turn: the connection went.
      control.endTurn(running.nativeId, running.turn, {
        kind: "unknown",
        diagnostic: "the control side closed the session",
      });

      await eventually(
        async () => (await host.call(sessionOperationGet, { operation: runningOp })).state === "uncertain",
      );
      // The queued follow-up never began: the harness kept it behind the turn nobody settled.
      await Bun.sleep(150);
      expect(control.started.map((sent) => sent.message)).toEqual(["turn one"]);
      expect(control.queued.map((sent) => sent.turn)).toEqual([2]);
      const summary = await host.call(sessionPoolSummary, {});
      expect(summary.uncertain).toBe(1);
      expect(summary.activeFinite).toBe(2);
      expect((await host.call(sessionPoolOperations, { tab: "resolve" })).items.map((row) => row.operation)).toEqual([
        runningOp,
      ]);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });
});

describe("a turn queued on a second session behind the one pool slot", () => {
  test("the queued turn goes out at once, the failed operation settles and its charge is gone", async () => {
    const control = new ControlledHarness();
    const { host, home } = await hostWith(control);
    try {
      const first = (await host.call(sessionStart, { harness: "ncode-fake", prompt: "" })) as { session: string };
      const second = (await host.call(sessionStart, { harness: "ncode-fake", prompt: "" })) as { session: string };
      await host.call(sessionTurnSubmit, { session: first.session, operation: "turn-one", message: "turn one" });
      await eventually(async () => control.started.length === 1);
      const running = control.started[0]!;
      control.callTool(running.nativeId, running.turn);

      // Turn 2 is submitted while turn 1 still runs: the pool has no free slot, so it queues.
      await host.call(sessionTurnSubmit, { session: second.session, operation: "turn-two", message: "turn two" });
      const failedOp = await activeOperation(host);
      const queuedRows = await host.call(sessionPoolOperations, { tab: "queue" });
      expect(queuedRows.items).toHaveLength(1);
      const queuedOp = queuedRows.items[0]!.operation;
      const before = await host.call(sessionPoolSummary, {});
      expect(before.queued).toBe(1);
      expect(before.activeFinite).toBe(1);
      expect(before.uncertain).toBe(0);
      expect(control.started.map((sent) => sent.message)).toEqual(["turn one"]);

      // Ncode's own turn failure after tool calls: `turn_failed` / `terminal_empty`, delivered.
      control.endTurn(running.nativeId, running.turn, {
        kind: "failed",
        diagnostic: "terminal_empty",
        failure: { kind: "harness", code: "turn_failed", delivery: "delivered" },
      });

      await eventually(
        async () => (await host.call(sessionOperationGet, { operation: failedOp })).state === "failed",
      );
      const failed = await host.call(sessionOperationGet, { operation: failedOp });
      expect(failed.state).toBe("failed");
      expect(failed.reason).toBe("terminal_empty");

      // The turn queued behind it went out on its own, nobody resolving anything by hand.
      await eventually(async () => control.started.length === 2);
      expect(control.started.map((sent) => sent.message)).toEqual(["turn one", "turn two"]);
      await eventually(
        async () => (await host.call(sessionOperationGet, { operation: queuedOp })).state === "running",
      );

      // One slot, one charge: the failed turn's charge is gone, the second turn holds the only one.
      const settled = await host.call(sessionPoolSummary, {});
      expect(settled.uncertain).toBe(0);
      expect(settled.queued).toBe(0);
      expect(settled.activeFinite).toBe(1);
      const active = await host.call(sessionPoolOperations, { tab: "active" });
      expect(active.items.map((row) => row.operation)).toEqual([queuedOp]);

      const next = control.started[1]!;
      control.endTurn(next.nativeId, next.turn, { kind: "completed", answer: "done" });
      await eventually(
        async () => (await host.call(sessionOperationGet, { operation: queuedOp })).state === "succeeded",
      );
      expect((await host.call(sessionPoolSummary, {})).activeFinite).toBe(0);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("a disconnect after the tool call keeps the turn uncertain and holds the queued turn back", async () => {
    const control = new ControlledHarness();
    const { host, home } = await hostWith(control);
    try {
      const first = (await host.call(sessionStart, { harness: "ncode-fake", prompt: "" })) as { session: string };
      const second = (await host.call(sessionStart, { harness: "ncode-fake", prompt: "" })) as { session: string };
      await host.call(sessionTurnSubmit, { session: first.session, operation: "turn-one", message: "turn one" });
      await eventually(async () => control.started.length === 1);
      const running = control.started[0]!;
      control.callTool(running.nativeId, running.turn);
      await host.call(sessionTurnSubmit, { session: second.session, operation: "turn-two", message: "turn two" });
      const uncertainOp = await activeOperation(host);

      control.endTurn(running.nativeId, running.turn, {
        kind: "unknown",
        diagnostic: "the control side closed the session",
      });

      await eventually(
        async () => (await host.call(sessionOperationGet, { operation: uncertainOp })).state === "uncertain",
      );
      const summary = await host.call(sessionPoolSummary, {});
      expect(summary.uncertain).toBe(1);
      expect(summary.activeFinite).toBe(1);
      expect(summary.queued).toBe(1);
      expect((await host.call(sessionPoolOperations, { tab: "resolve" })).items.map((row) => row.operation)).toEqual([
        uncertainOp,
      ]);

      // The queued turn stays queued behind the held charge: the harness never saw a second prompt.
      await Bun.sleep(150);
      expect(control.started.map((sent) => sent.message)).toEqual(["turn one"]);
      expect((await host.call(sessionPoolOperations, { tab: "queue" })).items).toHaveLength(1);
      expect((await host.call(sessionPoolOperations, { tab: "active" })).items.map((row) => row.operation)).toEqual([
        uncertainOp,
      ]);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });
});
