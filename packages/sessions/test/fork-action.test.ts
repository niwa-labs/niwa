import { describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { TOKEN_ENV } from "@niwa-labs/core";

import {
  Unsupported,
  harnessId,
  harnessKind,
  machineId,
  sessionId,
} from "@niwa-labs/harness";
import type {
  AskAnswer,
  AskOptions,
  DeliveryReceipt,
  ForkOptions,
  ForkResult,
  Harness,
  LifeEvent,
  SessionControl,
  SessionId,
  SessionState,
  StartOptions,
  StartedSession,
} from "@niwa-labs/harness";
import { createNiwa, openBoxes, tempHome } from "@niwa-labs/testing";

import {
  SessionEnded,
  SessionForked,
  SessionStarted,
  openSession,
  sessionEnd,
  sessionFork,
  sessionOf,
  sessionRef,
  sessionOverview,
  sessionSend,
  sessions,
} from "../src/index.ts";

class ForkableControl implements SessionControl {
  readonly tokens = new Map<string, string | undefined>();
  readonly forkCalls: Array<{ readonly parent: string; readonly at?: string; readonly token?: string }> = [];
  readonly closed: string[] = [];
  stateByNative = new Map<string, SessionState>();
  failAfterNamed: Error | undefined;
  private seq = 0;
  private readonly queues = new Map<string, LifeEvent[]>();
  private readonly wakes = new Map<string, () => void>();
  private disposed = false;

  constructor(private readonly harnessName: string) {}

  private push(native: string, event: LifeEvent): void {
    const q = this.queues.get(native) ?? [];
    q.push(event);
    this.queues.set(native, q);
    const wake = this.wakes.get(native);
    if (wake !== undefined) {
      this.wakes.delete(native);
      wake();
    }
  }

  async start(options: StartOptions): Promise<StartedSession> {
    const native = `nat-${++this.seq}`;
    this.tokens.set(native, options.env?.[TOKEN_ENV]);
    this.stateByNative.set(native, "idle");
    const id = sessionId(harnessId(this.harnessName), native);
    await options.named?.(id);
    return { session: id, mode: options.mode ?? "full" };
  }

  async resume(): Promise<void> {}

  async send(id: SessionId): Promise<DeliveryReceipt> {
    this.stateByNative.set(id.native, "idle");
    return { status: "started", turn: 1 };
  }

  async interrupt(): Promise<void> {}

  async ask<T>(_id: SessionId, _options: AskOptions<T>): Promise<AskAnswer<T>> {
    throw new Error("not used");
  }

  async fork(id: SessionId, options?: ForkOptions): Promise<ForkResult> {
    const childNative = `${id.native}-fork-${++this.seq}`;
    const childToken = options?.env?.[TOKEN_ENV];
    this.forkCalls.push({
      parent: id.native,
      ...(options?.at === undefined ? {} : { at: options.at }),
      ...(childToken === undefined ? {} : { token: childToken }),
    });
    this.tokens.set(childNative, childToken);
    this.stateByNative.set(childNative, "idle");
    const childId = sessionId(harnessId(this.harnessName), childNative);
    await options?.named?.(childId);
    if (this.failAfterNamed !== undefined) {
      const err = this.failAfterNamed;
      this.failAfterNamed = undefined;
      throw err;
    }
    return {
      session: childId,
      mode: options?.mode ?? "full",
      ...(options?.at === undefined ? {} : { at: options.at }),
    };
  }

  async state(id: SessionId): Promise<SessionState> {
    return this.stateByNative.get(id.native) ?? "unknown";
  }

  async *life(id: SessionId): AsyncIterable<LifeEvent> {
    const q = this.queues.get(id.native) ?? [];
    this.queues.set(id.native, q);
    for (;;) {
      const next = q.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.disposed) return;
      await new Promise<void>((resolve) => {
        this.wakes.set(id.native, resolve);
      });
    }
  }

  async close(id: SessionId): Promise<void> {
    this.closed.push(id.native);
    this.stateByNative.set(id.native, "unknown");
    this.push(id.native, { kind: "turn-discarded", turn: 0 });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const wake of this.wakes.values()) wake();
    this.wakes.clear();
  }
}

function makeHarness(id: string, fork: boolean): Harness {
  return {
    id: harnessId(id),
    kind: harnessKind("pi"),
    machine: machineId("local"),
    home: `/tmp/${id}`,
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: true,
        ...(fork ? { fork: true } : {}),
        ask: true,
        structuredOutput: false,
        launch: { model: true, effort: [], modes: ["full"] },
      },
    },
  };
}

describe("session.fork", () => {
  test("creates an independent warm child with fresh authority, preserves parent, and enforces refusals", async () => {
    const home = await tempHome();
    const forkControl = new ForkableControl("fork-yes");
    const noForkControl = new ForkableControl("fork-no");
    const host = createNiwa({ home: home.path });
    host.use(
      sessions({
        sandbox: openBoxes(),
        harnesses: [
          { instance: makeHarness("fork-yes", true), control: forkControl },
          { instance: makeHarness("fork-no", false), control: noForkControl },
        ],
      }),
    );
    await host.serve();
    try {
      const overview = await host.call(sessionOverview, {});
      expect(overview.harnesses.find((h) => h.name === "fork-yes")?.control?.fork).toBe(true);
      expect(overview.harnesses.find((h) => h.name === "fork-no")?.control?.fork).toBeUndefined();

      await using parent = await openSession(host, {
        harness: "fork-yes",
        prompt: "",
      });
      const parentNative = sessionOf(parent.ref).native;
      const parentToken = forkControl.tokens.get(parentNative);
      expect(parentToken).toBeTruthy();

      // Fork via SessionHandle.fork() with explicit boundary.
      const forked = await parent.fork({ at: "entry-2" });
      expect(forked.session).not.toBe(parent.id);
      expect(forked.ref).not.toBe(parent.ref);
      expect(forked.parent).toBe(parent.id);
      expect(forked.parentRef).toBe(parent.ref);
      expect(forked.harness).toBe("fork-yes");
      expect(forked.mode).toBe("full");
      expect(forked.at).toBe("entry-2");

      const childNative = sessionOf(forked.ref).native;
      const childToken = forkControl.tokens.get(childNative);
      expect(childToken).toBeTruthy();
      expect(childToken).not.toBe(parentToken);

      // Journal records SessionForked and SessionStarted with parentSession.
      const forkedRows = await host.records.read({ types: [SessionForked] });
      const forkedMatch = forkedRows.filter(
        (r) => SessionForked.schema.parse(r.data).session === forked.ref,
      );
      expect(forkedMatch).toHaveLength(1);
      expect(SessionForked.schema.parse(forkedMatch[0]!.data)).toEqual({
        parent: parent.ref,
        session: forked.ref,
        id: forked.session,
        at: "entry-2",
      });
      const startedRows = await host.records.read({ types: [SessionStarted] });
      const startedMatch = startedRows.filter(
        (r) => SessionStarted.schema.parse(r.data).session === forked.ref,
      );
      expect(startedMatch).toHaveLength(1);
      expect(SessionStarted.schema.parse(startedMatch[0]!.data).parentSession).toBe(parent.ref);

      // Ending child does not end or disturb parent.
      await host.call(sessionEnd, { session: forked.session, reason: "done" });
      expect(forkControl.closed).toContain(childNative);
      expect(forkControl.closed).not.toContain(parentNative);
      const sent = await host.call(sessionSend, { session: parent.id, message: "still live" });
      expect(sent.receipt.status).toBe("started");

      // Busy parent refuses fork cleanly.
      forkControl.stateByNative.set(parentNative, "running");
      await expect(host.call(sessionFork, { session: parent.id })).rejects.toThrow("running");
      forkControl.stateByNative.set(parentNative, "idle");

      // Failure after named() closes and ends the failed child without harming parent.
      forkControl.failAfterNamed = new Error("attach exploded");
      await expect(host.call(sessionFork, { session: parent.id })).rejects.toThrow("attach exploded");
      const lastChild = forkControl.forkCalls.at(-1)!;
      expect(lastChild.parent).toBe(parentNative);
      const failedChildNative = forkControl.closed.at(-1)!;
      const failedChildRef = sessionRef(sessionId(harnessId("fork-yes"), failedChildNative));
      const endedRows = await host.records.read({ types: [SessionEnded] });
      expect(
        endedRows.some((r) => SessionEnded.schema.parse(r.data).session === failedChildRef),
      ).toBe(true);
      expect(forkControl.closed).not.toContain(parentNative);

      // Ending parent refuses subsequent fork cleanly.
      await host.call(sessionEnd, { session: parent.id, reason: "done" });
      await expect(host.call(sessionFork, { session: parent.id })).rejects.toThrow("ended");

      // Unsupported harness refuses with Unsupported.
      await expect(
        host.call(sessionFork, { session: { harness: "fork-no", native: "x" } }),
      ).rejects.toBeInstanceOf(Unsupported);
    } finally {
      await host.close();
      await rm(home.path, { recursive: true, force: true });
    }
  });
});
