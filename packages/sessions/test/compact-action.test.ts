import { describe, expect, test } from "bun:test";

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
  CompactOptions,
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
import { createNiwa, eventually, openBoxes, tempHome } from "@niwa-labs/testing";

import {
  SessionCompacted,
  openSession,
  sessionCompact,
  sessionEnd,
  sessionStart,
  sessions,
} from "../src/index.ts";

class CompactableControl implements SessionControl {
  readonly compactCalls: Array<{ readonly native: string; readonly customInstructions?: string }> = [];
  stateValue: SessionState = "idle";
  emitLifeOnCompact = false;
  private seq = 0;
  private readonly queues = new Map<string, LifeEvent[]>();
  private readonly wakes = new Map<string, () => void>();
  private closed = false;

  constructor(
    private readonly harnessName: string,
    private readonly supportsCompact = true,
  ) {}

  private queueFor(native: string): LifeEvent[] {
    let q = this.queues.get(native);
    if (q === undefined) {
      q = [];
      this.queues.set(native, q);
    }
    return q;
  }

  private push(native: string, event: LifeEvent): void {
    this.queueFor(native).push(event);
    const wake = this.wakes.get(native);
    if (wake !== undefined) {
      this.wakes.delete(native);
      wake();
    }
  }

  async start(_options: StartOptions): Promise<StartedSession> {
    const native = `s-${++this.seq}`;
    return { session: sessionId(harnessId(this.harnessName), native) };
  }

  async resume(): Promise<void> {}

  async send(): Promise<DeliveryReceipt> {
    return { status: "started", turn: 1 };
  }

  async interrupt(): Promise<void> {}

  async ask<T>(_id: SessionId, _options: AskOptions<T>): Promise<AskAnswer<T>> {
    throw new Error("not used");
  }

  async compact(id: SessionId, options?: CompactOptions): Promise<CompactResult> {
    if (!this.supportsCompact) {
      throw new Unsupported(harnessId(this.harnessName), "control", "compact");
    }
    this.compactCalls.push({
      native: id.native,
      ...(options?.customInstructions === undefined ? {} : { customInstructions: options.customInstructions }),
    });
    const summary = options?.customInstructions
      ? `Summary (${options.customInstructions})`
      : `Compacted #${String(this.compactCalls.length)}`;
    if (this.emitLifeOnCompact) {
      this.push(id.native, {
        kind: "compaction",
        at: Date.now(),
        trigger: "manual",
        summary,
        tokensBefore: 10_000,
        tokensAfter: 1_500,
      });
    }
    return {
      summary,
      tokensBefore: 10_000,
      tokensAfter: 1_500,
    };
  }

  async state(): Promise<SessionState> {
    return this.stateValue;
  }

  async *life(id: SessionId): AsyncIterable<LifeEvent> {
    const q = this.queueFor(id.native);
    for (;;) {
      const next = q.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.wakes.set(id.native, resolve);
      });
    }
  }

  async dispose(): Promise<void> {
    this.closed = true;
    for (const wake of this.wakes.values()) wake();
    this.wakes.clear();
  }
}

function makeHarness(id: string, compact: boolean): Harness {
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
        ...(compact ? { compact: true } : {}),
        ask: true,
        structuredOutput: false,
        launch: { model: true, effort: [], modes: ["full"] },
      },
    },
  };
}

describe("session.compact", () => {
  test("compacts an idle session, emits SessionCompacted once without duplicates, and works via SessionHandle", async () => {
    const home = await tempHome();
    const control = new CompactableControl("pi-compact", true);
    const host = createNiwa({ home: home.path });
    host.use(
      sessions({
        sandbox: openBoxes(),
        harnesses: [{ instance: makeHarness("pi-compact", true), control }],
      }),
    );
    await host.serve();

    try {
      const handle = await openSession(host, { harness: "pi-compact", prompt: "" });

      // 1. Harness does not emit a background life compaction event -> action emits SessionCompacted once.
      const res1 = await handle.compact({ customInstructions: "Keep user profile" });
      expect(res1).toEqual({
        compacted: true,
        summary: "Summary (Keep user profile)",
        tokensBefore: 10_000,
        tokensAfter: 1_500,
      });
      expect(control.compactCalls).toHaveLength(1);
      const after1 = await host.records.read({ types: [SessionCompacted] });
      expect(after1).toHaveLength(1);
      expect(after1[0]!.data).toMatchObject({
        session: handle.ref,
        summary: "Summary (Keep user profile)",
        trigger: "manual",
        tokensBefore: 10_000,
        tokensAfter: 1_500,
      });

      // 2. Harness ALSO emits a compaction life event during compact() -> still recorded only once (no duplicate).
      control.emitLifeOnCompact = true;
      const res2 = await host.call(sessionCompact, {
        session: handle.id,
        customInstructions: "Keep active tickets",
      });
      expect(res2.compacted).toBe(true);
      await eventually(async () => (await host.records.read({ types: [SessionCompacted] })).length === 2);
      // Let any queued microtask/life consumer settle and confirm no duplicate record appears.
      await new Promise((r) => setTimeout(r, 30));
      const after2 = await host.records.read({ types: [SessionCompacted] });
      expect(after2).toHaveLength(2);

      // 3. Busy session refuses cleanly.
      control.stateValue = "running";
      await expect(host.call(sessionCompact, { session: handle.id })).rejects.toThrow(/while a turn is running/i);

      // 4. Ended session refuses cleanly.
      control.stateValue = "idle";
      await host.call(sessionEnd, { session: handle.id, reason: "done" });
      await expect(host.call(sessionCompact, { session: handle.id })).rejects.toThrow(/ended/i);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("refuses with Unsupported when the harness does not declare control.compact", async () => {
    const home = await tempHome();
    const control = new CompactableControl("no-compact", false);
    const host = createNiwa({ home: home.path });
    host.use(
      sessions({
        sandbox: openBoxes(),
        harnesses: [{ instance: makeHarness("no-compact", false), control }],
      }),
    );
    await host.serve();

    try {
      const started = await host.call(sessionStart, { harness: "no-compact", prompt: "" });
      await expect(host.call(sessionCompact, { session: started.session })).rejects.toBeInstanceOf(Unsupported);
      expect(control.compactCalls).toHaveLength(0);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });
});
