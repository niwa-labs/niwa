import { describe, expect, test } from "bun:test";

import type {
  DeliveryReceipt,
  Harness,
  LifeEvent,
  ResumeOptions,
  SessionControl,
  SessionId,
  SessionState,
  StartOptions,
  StartedSession,
} from "@niwa-labs/harness";
import { harnessId, harnessKind, machineId, sessionId } from "@niwa-labs/harness";
import { connectAsOwner, createNiwa, eventually, openBoxes, tempHome } from "@niwa-labs/testing";

import { sessionResume, sessionSend, sessionStart, sessionTurnWait, sessions } from "../src/index.ts";

const HARNESS = "wait-ms-harness";

class WaitControl implements SessionControl {
  startCalls = 0;
  resumeCalls = 0;
  sendCalls = 0;
  interruptCalls = 0;
  gone = false;
  startDelayMs = 0;
  private sessionSeq = 0;
  private readonly turnsBySession = new Map<string, number>();
  private readonly queues = new Map<string, LifeEvent[]>();
  private readonly wakes = new Map<string, () => void>();
  private closed = false;

  private queueFor(native: string): LifeEvent[] {
    let q = this.queues.get(native);
    if (q === undefined) {
      q = [];
      this.queues.set(native, q);
    }
    return q;
  }

  push(native: string, event: LifeEvent): void {
    this.queueFor(native).push(event);
    const wake = this.wakes.get(native);
    if (wake !== undefined) {
      this.wakes.delete(native);
      wake();
    }
  }

  async start(options: StartOptions): Promise<StartedSession> {
    this.startCalls += 1;
    if (this.startDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.startDelayMs));
    }
    const native = `s-${++this.sessionSeq}`;
    const id = sessionId(harnessId(HARNESS), native);
    const text = options.prompt.sections.map((s) => s.text).join("\n").trim();
    if (text === "") return { session: id };
    const head = (options.prompt.sections[0]?.text ?? "").trim();
    this.turnsBySession.set(native, 1);
    const first: DeliveryReceipt = { status: "started", turn: 1 };
    if (head.startsWith("instant:")) {
      const answer = head.slice("instant:".length).trim();
      queueMicrotask(() => {
        this.push(native, { kind: "turn-started", turn: 1 });
        this.push(native, {
          kind: "turn-ended",
          turn: 1,
          outcome: "completed",
          answer,
          usage: { input: 12, output: 5, total: 17 },
        });
      });
    } else if (head.startsWith("fail:")) {
      const diagnostic = head.slice("fail:".length).trim();
      queueMicrotask(() => {
        this.push(native, { kind: "turn-started", turn: 1 });
        this.push(native, {
          kind: "turn-ended",
          turn: 1,
          outcome: "failed",
          diagnostic,
          failure: { kind: "provider", code: "err_500" },
        });
      });
    } else {
      queueMicrotask(() => {
        this.push(native, { kind: "turn-started", turn: 1 });
      });
    }
    return { session: id, first, mode: options.mode };
  }

  async resume(id: SessionId, options?: ResumeOptions): Promise<void> {
    this.resumeCalls += 1;
    const native = id.native;
    if (this.gone) {
      this.gone = false;
      this.turnsBySession.set(native, 0);
    }
    const text = options?.prompt?.sections.map((s) => s.text).join("\n").trim() ?? "";
    if (text === "") return;
    const turn = (this.turnsBySession.get(native) ?? 0) + 1;
    this.turnsBySession.set(native, turn);
    if (text.startsWith("instant:")) {
      const answer = text.slice("instant:".length).trim();
      queueMicrotask(() => {
        this.push(native, { kind: "turn-started", turn });
        this.push(native, { kind: "turn-ended", turn, outcome: "completed", answer });
      });
    } else {
      queueMicrotask(() => {
        this.push(native, { kind: "turn-started", turn });
      });
    }
  }

  async send(id: SessionId, message: string): Promise<DeliveryReceipt> {
    this.sendCalls += 1;
    const native = id.native;
    const turn = (this.turnsBySession.get(native) ?? 0) + 1;
    this.turnsBySession.set(native, turn);
    if (message.startsWith("instant:")) {
      const answer = message.slice("instant:".length).trim();
      queueMicrotask(() => {
        this.push(native, { kind: "turn-started", turn });
        this.push(native, { kind: "turn-ended", turn, outcome: "completed", answer });
      });
    } else {
      queueMicrotask(() => {
        this.push(native, { kind: "turn-started", turn });
      });
    }
    return { status: "started", turn };
  }

  async interrupt(): Promise<void> {
    this.interruptCalls += 1;
  }

  async state(): Promise<SessionState> {
    return this.gone ? "unknown" : "idle";
  }

  async *life(id: SessionId): AsyncIterable<LifeEvent> {
    const native = id.native;
    const q = this.queueFor(native);
    for (;;) {
      const next = q.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.wakes.set(native, resolve);
      });
    }
  }

  async dispose(): Promise<void> {
    this.closed = true;
    for (const wake of this.wakes.values()) wake();
    this.wakes.clear();
  }
}

function makeHarness(): Harness {
  return {
    id: harnessId(HARNESS),
    kind: harnessKind("wait-kind"),
    machine: machineId("m-1"),
    home: "/tmp/wait-home",
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: true,
        ask: false,
        structuredOutput: false,
        launch: { model: false, effort: [], modes: ["ask", "auto", "full"] },
      },
    },
  };
}

describe("blocking waitMs on session.start, session.resume, and session.send", () => {
  test("session.start with waitMs returns settled result (text, schema, failure), leaves omitted waitMs unchanged, and ignores empty prompt", async () => {
    const home = await tempHome();
    const control = new WaitControl();
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
    await host.serve();

    try {
      // 1. Omitted waitMs: preserves existing non-blocking output with no result field.
      const nonBlocking = await host.call(sessionStart, {
        harness: HARNESS,
        prompt: "instant:hello",
        cwd: home.path,
      });
      expect(nonBlocking.handle).toBeDefined();
      expect(nonBlocking.result).toBeUndefined();

      // 2. Blocking start with fast completion returns settled result + usage directly.
      const completed = await host.call(sessionStart, {
        harness: HARNESS,
        prompt: "instant:quick answer",
        cwd: home.path,
        waitMs: 5_000,
      });
      expect(completed.handle).toBeDefined();
      expect(completed.result).toEqual({
        status: "completed",
        value: "quick answer",
        usage: { input: 12, output: 5, total: 17 },
      });

      // 3. Blocking start with JSON schema validates and parses value.
      const structured = await host.call(sessionStart, {
        harness: HARNESS,
        prompt: 'instant:{"ok":true,"count":3}',
        schema: {
          type: "object",
          properties: { ok: { type: "boolean" }, count: { type: "integer" } },
          required: ["ok", "count"],
        },
        cwd: home.path,
        waitMs: 5_000,
      });
      expect(structured.result).toEqual({
        status: "completed",
        value: { ok: true, count: 3 },
        usage: { input: 12, output: 5, total: 17 },
      });

      // 4. Blocking start when turn fails returns ended failure details.
      const failed = await host.call(sessionStart, {
        harness: HARNESS,
        prompt: "fail:upstream 500",
        cwd: home.path,
        waitMs: 5_000,
      });
      expect(failed.result).toEqual({
        status: "ended",
        how: "failed",
        diagnostic: "upstream 500",
        failure: { kind: "provider", code: "err_500" },
      });

      // 5. Empty idle start with waitMs ignores waitMs cleanly (no hang, no error, no result).
      const idle = await host.call(sessionStart, {
        harness: HARNESS,
        prompt: "",
        cwd: home.path,
        waitMs: 5_000,
      });
      expect(idle.handle).toBeUndefined();
      expect(idle.result).toBeUndefined();
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("session.start waitMs timeout leaves the turn running with handle preserved and supports idempotent retries across waitMs values", async () => {
    const home = await tempHome();
    const control = new WaitControl();
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
    await host.serve();

    try {
      // 1. Slow turn times out without interrupting or killing the turn.
      const timedOut = await host.call(sessionStart, {
        harness: HARNESS,
        prompt: "slow work",
        cwd: home.path,
        operation: "op-slow-start",
        waitMs: 40,
      });
      expect(timedOut.result).toEqual({ status: "timed-out" });
      expect(timedOut.handle).toEqual({
        session: `${HARNESS} s-1`,
        operation: "op-slow-start",
        turn: 1,
      });
      expect(control.startCalls).toBe(1);
      expect(control.interruptCalls).toBe(0);

      // 2. Retrying the same operation WITHOUT waitMs does not conflict and returns non-blocking answer.
      const nonBlockingRetry = await host.call(sessionStart, {
        harness: HARNESS,
        prompt: "slow work",
        cwd: home.path,
        operation: "op-slow-start",
      });
      expect(control.startCalls).toBe(1);
      expect(nonBlockingRetry.session).toBe(timedOut.session);
      expect(nonBlockingRetry.handle).toEqual(timedOut.handle);
      expect(nonBlockingRetry.result).toBeUndefined();

      // 3. Complete turn 1 while a retry with waitMs is waiting, and verify session.turn-wait also works.
      const waitingRetry = host.call(sessionStart, {
        harness: HARNESS,
        prompt: "slow work",
        cwd: home.path,
        operation: "op-slow-start",
        waitMs: 5_000,
      });
      setTimeout(() => {
        control.push("s-1", { kind: "turn-ended", turn: 1, outcome: "completed", answer: "settled later" });
      }, 25);
      const settled = await waitingRetry;
      expect(control.startCalls).toBe(1);
      expect(settled.session).toBe(timedOut.session);
      expect(settled.result).toEqual({ status: "completed", value: "settled later" });

      expect(await host.call(sessionTurnWait, { ...timedOut.handle!, timeoutMs: 0 })).toEqual({
        status: "completed",
        value: "settled later",
      });

      // 4. Same operation with a DIFFERENT prompt still raises operation-conflict.
      await expect(
        host.call(sessionStart, {
          harness: HARNESS,
          prompt: "different prompt",
          cwd: home.path,
          operation: "op-slow-start",
          waitMs: 5_000,
        }),
      ).rejects.toMatchObject({ code: "operation-conflict" });

      // 5. Concurrent duplicate starts (one non-blocking, one with waitMs) invoke control.start once;
      // non-blocking resolves before the turn finishes while waitMs waits for completion.
      control.startDelayMs = 40;
      const pNonBlocking = host.call(sessionStart, {
        harness: HARNESS,
        prompt: "concurrent work",
        cwd: home.path,
        operation: "op-concurrent",
      });
      const pBlocking = host.call(sessionStart, {
        harness: HARNESS,
        prompt: "concurrent work",
        cwd: home.path,
        operation: "op-concurrent",
        waitMs: 5_000,
      });
      const fastOut = await pNonBlocking;
      expect(fastOut.result).toBeUndefined();
      expect(control.startCalls).toBe(2);
      control.push("s-2", { kind: "turn-ended", turn: 1, outcome: "completed", answer: "concurrent done" });
      const slowOut = await pBlocking;
      expect(control.startCalls).toBe(2);
      expect(slowOut.session).toBe(fastOut.session);
      expect(slowOut.result).toEqual({ status: "completed", value: "concurrent done" });
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("session.resume and session.send support waitMs with completion, timeout preservation, and idempotency", async () => {
    const home = await tempHome();
    const control = new WaitControl();
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
    await host.serve();

    try {
      const { session } = await host.call(sessionStart, {
        harness: HARNESS,
        prompt: "",
        cwd: home.path,
      });

      // 1. session.send without waitMs/track keeps legacy untracked output.
      const plainSend = await host.call(sessionSend, { session, message: "instant:untracked" });
      expect(plainSend.handle).toBeUndefined();
      expect(plainSend.result).toBeUndefined();

      // 2. session.send with waitMs automatically tracks and returns settled result.
      const waitedSend = await host.call(sessionSend, {
        session,
        message: "instant:send answer",
        waitMs: 5_000,
      });
      expect(waitedSend.handle).toBeDefined();
      expect(waitedSend.result).toEqual({ status: "completed", value: "send answer" });

      // 3. session.send with waitMs timeout preserves handle, leaves turn running, and replays idempotently.
      const slowSend = await host.call(sessionSend, {
        session,
        message: "slow send",
        operation: "op-send-1",
        waitMs: 40,
      });
      expect(slowSend.result).toEqual({ status: "timed-out" });
      expect(slowSend.handle).toBeDefined();
      const sendCountBeforeRetry = control.sendCalls;
      expect(control.interruptCalls).toBe(0);

      // Complete the turn (turn 3) and replay same operation with waitMs.
      control.push("s-1", { kind: "turn-ended", turn: 3, outcome: "completed", answer: "send settled" });
      const replayedSend = await host.call(sessionSend, {
        session,
        message: "slow send",
        operation: "op-send-1",
        waitMs: 5_000,
      });
      expect(control.sendCalls).toBe(sendCountBeforeRetry);
      expect(replayedSend.result).toEqual({ status: "completed", value: "send settled" });

      // Same operation with track: true and no waitMs also matches digest without resending.
      const replayedHandleOnly = await host.call(sessionSend, {
        session,
        message: "slow send",
        operation: "op-send-1",
        track: true,
      });
      expect(control.sendCalls).toBe(sendCountBeforeRetry);
      expect(replayedHandleOnly.handle).toEqual(slowSend.handle);
      expect(replayedHandleOnly.result).toBeUndefined();

      // 4. session.resume without prompt ignores waitMs cleanly.
      control.gone = true;
      const idleResume = await host.call(sessionResume, { session, waitMs: 5_000 });
      expect(idleResume.resumed).toBe(true);
      expect(idleResume.coldLaunch).toBe(true);
      expect(idleResume.handle).toBeUndefined();
      expect(idleResume.result).toBeUndefined();

      // 5. Cold session.resume with prompt + waitMs waits for completion.
      control.gone = true;
      const fastResume = await host.call(sessionResume, {
        session,
        prompt: "instant:resumed ok",
        waitMs: 5_000,
      });
      expect(fastResume.resumed).toBe(true);
      expect(fastResume.coldLaunch).toBe(true);
      expect(fastResume.handle).toBeDefined();
      expect(fastResume.result).toEqual({ status: "completed", value: "resumed ok" });

      // 6. Cold session.resume with prompt + short waitMs times out cleanly and keeps turn alive.
      control.gone = true;
      const timedOutResume = await host.call(sessionResume, {
        session,
        prompt: "slow resumed work",
        waitMs: 40,
      });
      expect(timedOutResume.result).toEqual({ status: "timed-out" });
      expect(timedOutResume.handle).toBeDefined();
      expect(control.interruptCalls).toBe(0);

      // Process restarted so local turn is 1 (mapped to session turn handle.turn).
      control.push("s-1", { kind: "turn-ended", turn: 1, outcome: "completed", answer: "late resumed" });
      expect(await host.call(sessionTurnWait, { ...timedOutResume.handle!, timeoutMs: 5_000 })).toEqual({
        status: "completed",
        value: "late resumed",
      });
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("aborting a caller waiting inside session.start stops waiting without harming the started session or turn", async () => {
    const home = await tempHome();
    const control = new WaitControl();
    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
    await host.serve();
    const client = await connectAsOwner(home.path);

    try {
      const ac = new AbortController();
      const pending = client.call(
        sessionStart,
        {
          harness: HARNESS,
          prompt: "long turn",
          cwd: home.path,
          operation: "op-abort-wait",
          waitMs: 10_000,
        },
        { signal: ac.signal },
      );
      await eventually(() => control.startCalls === 1);
      // Give the host a brief moment to enter waitForTurn after starting completes.
      await new Promise((resolve) => setTimeout(resolve, 40));
      const beforeAbort = performance.now();
      ac.abort(new Error("caller gave up"));
      await expect(pending).rejects.toThrow("caller gave up");
      expect(performance.now() - beforeAbort).toBeLessThan(1_500);
      expect(control.interruptCalls).toBe(0);

      // The started turn is still alive: complete it and recover via same operation.
      control.push("s-1", { kind: "turn-ended", turn: 1, outcome: "completed", answer: "survived abort" });
      const recovered = await client.call(sessionStart, {
        harness: HARNESS,
        prompt: "long turn",
        cwd: home.path,
        operation: "op-abort-wait",
        waitMs: 5_000,
      });
      expect(control.startCalls).toBe(1);
      expect(recovered.result).toEqual({ status: "completed", value: "survived abort" });
    } finally {
      await client.close();
      await host.close();
      await home.cleanup();
    }
  });
});
