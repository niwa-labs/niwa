import { describe, expect, test } from "bun:test";

import { actionName } from "@niwa-labs/core";
import type {
  Harness,
  LifeEvent,
  ResumeOptions,
  SessionControl,
  SessionId,
  SessionState,
  StartOptions,
  StartedSession,
  TurnUsage,
} from "@niwa-labs/harness";
import { INSERT_REPORT_ACTION, harnessId, harnessKind, machineId, modelName, sessionId } from "@niwa-labs/harness";
import { createNiwa, eventually, openBoxes, tempHome } from "@niwa-labs/testing";

import {
  SessionCompacted,
  SessionTurnEnded,
  SessionTurnResult,
  harnessGet,
  harnessList,
  insertPlugin,
  sessionResume,
  sessionSend,
  sessionStart,
  sessionTurnWait,
  sessions,
} from "../src/index.ts";

const HARNESS = harnessId("p0-harness");
const HARNESS_PLAIN = harnessId("p0-plain");

class ContractControl implements SessionControl {
  readonly starts: StartOptions[] = [];
  readonly resumes: (ResumeOptions | undefined)[] = [];
  readonly attached: Omit<ResumeOptions, "prompt">[] = [];
  readonly contextChannels?: SessionControl["contextChannels"];
  gone = false;
  private turn = 0;
  private readonly queue: LifeEvent[] = [];
  private wake?: () => void;
  private over = false;
  private readonly id: SessionId;
  onSend?: (turn: number, message: string) => void;

  constructor(id: SessionId, contextChannels?: SessionControl["contextChannels"]) {
    this.id = id;
    this.contextChannels = contextChannels;
  }

  async start(options: StartOptions): Promise<StartedSession> {
    this.starts.push(options);
    if (options.prompt.sections.every((s) => s.text.trim() === "")) return { session: this.id, mode: options.mode };
    this.turn += 1;
    this.queue.push({ kind: "turn-started", turn: this.turn });
    return { session: this.id, first: { status: "started", turn: this.turn }, mode: options.mode };
  }

  async resume(_id: SessionId, options?: ResumeOptions): Promise<void> {
    this.resumes.push(options);
    if (this.gone) {
      this.gone = false;
      this.turn = 0;
    }
  }

  async attachIdle(_id: SessionId, options: Omit<ResumeOptions, "prompt">): Promise<void> {
    this.attached.push(options);
    this.gone = false;
    this.turn = 0;
  }

  async send(_id: SessionId, message: string) {
    this.turn += 1;
    const current = this.turn;
    queueMicrotask(() => this.onSend?.(current, message));
    return { status: "started" as const, turn: current };
  }

  async interrupt(): Promise<void> {}

  async ask<T>(): Promise<never> {
    throw new Error("unused");
  }

  async state(): Promise<SessionState> {
    return this.gone ? "unknown" : "idle";
  }

  async *life(): AsyncIterable<LifeEvent> {
    for (;;) {
      const next = this.queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.over) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }

  pushLife(event: LifeEvent): void {
    this.queue.push(event);
    this.wake?.();
  }

  async close(): Promise<void> {
    this.gone = true;
  }

  async dispose(): Promise<void> {
    this.over = true;
    this.wake?.();
  }
}

function makeHarness(id = HARNESS): Harness {
  return {
    id,
    kind: harnessKind("p0-kind"),
    machine: machineId("m-1"),
    home: "/tmp/p0-home",
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: true,
        ask: true,
        structuredOutput: true,
        launch: { model: true, effort: ["low", "medium", "high"], modes: ["auto", "full"] },
      },
    },
  };
}

describe("Wave 2 SDK P0 contracts", () => {
  test("TurnUsage persists on SessionTurnEnded and SessionTurnResult and surfaces on TurnSettledResult", async () => {
    const home = await tempHome();
    const id = sessionId(HARNESS, "usage-1");
    const control = new ContractControl(id, {
      turnContext: true,
      emptyStart: true,
      systemAppend: { start: true, coldResume: true },
    });

    const completedUsage: TurnUsage = {
      input: 1500,
      output: 420,
      cachedRead: 900,
      cachedWrite: 120,
      thought: 80,
      total: 1920,
      contextWindow: 200_000,
      costUsd: 0.015,
      model: modelName("claude-sonnet-4-6"),
      incomplete: false,
      scope: "turn",
    };
    const failedUsage: TurnUsage = {
      input: 500,
      output: 12,
      costUsd: 0.002,
      incomplete: true,
      scope: "cumulative",
    };

    control.onSend = (turn, message) => {
      control.pushLife({ kind: "turn-started", turn });
      if (message === "ok") {
        control.pushLife({
          kind: "turn-ended",
          turn,
          outcome: "completed",
          answer: "all good",
          usage: completedUsage,
        });
      } else if (message.startsWith("json")) {
        control.pushLife({
          kind: "turn-ended",
          turn,
          outcome: "completed",
          answer: '{"ok":true}',
          usage: completedUsage,
        });
      } else if (message === "fail") {
        control.pushLife({
          kind: "turn-ended",
          turn,
          outcome: "failed",
          diagnostic: "upstream timeout",
          failure: { kind: "transient", retryAfterMs: 500, code: "http:504" },
          usage: failedUsage,
        });
      }
    };

    const client = createNiwa({ home: home.path });
    client.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
    try {
      await client.serve();
      const { session, ref } = await client.call(sessionStart, { harness: HARNESS, prompt: "" });

      const t1 = await client.call(sessionSend, { session, message: "ok", track: true });
      expect(await client.call(sessionTurnWait, { ...t1.handle!, timeoutMs: 3000 })).toEqual({
        status: "completed",
        value: "all good",
        usage: completedUsage,
      });

      const t2 = await client.call(sessionSend, {
        session,
        message: "json",
        track: true,
        schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      });
      expect(await client.call(sessionTurnWait, { ...t2.handle!, timeoutMs: 3000 })).toEqual({
        status: "completed",
        value: { ok: true },
        usage: completedUsage,
      });

      const t3 = await client.call(sessionSend, { session, message: "fail", track: true });
      expect(await client.call(sessionTurnWait, { ...t3.handle!, timeoutMs: 3000 })).toEqual({
        status: "ended",
        how: "failed",
        diagnostic: "upstream timeout",
        failure: { kind: "transient", retryAfterMs: 500, code: "http:504" },
        usage: failedUsage,
      });

      const ended = (await client.records.read({ types: [SessionTurnEnded] })).map((r) => r.data);
      expect(ended).toEqual([
        { session: ref, turn: 1, how: "completed", usage: completedUsage },
        { session: ref, turn: 2, how: "completed", usage: completedUsage },
        {
          session: ref,
          turn: 3,
          how: "failed",
          diagnostic: "upstream timeout",
          failure: { kind: "transient", retryAfterMs: 500, code: "http:504" },
          usage: failedUsage,
        },
      ]);

      const results = (await client.records.read({ types: [SessionTurnResult] })).map((r) => r.data);
      expect(results.map((r) => r.usage)).toEqual([completedUsage, completedUsage, failedUsage]);
    } finally {
      await client.close();
      await home.cleanup();
    }
  });

  test("cold resume threads journaled effort into control.resume options", async () => {
    const home = await tempHome();
    const id = sessionId(HARNESS, "effort-1");
    const control = new ContractControl(id, { turnContext: true, emptyStart: true });
    const client = createNiwa({ home: home.path });
    client.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
    try {
      await client.serve();
      const { session } = await client.call(sessionStart, {
        harness: HARNESS,
        prompt: "",
        effort: "high",
        mode: "full",
      });
      expect(control.starts[0]?.effort).toBe("high");

      control.gone = true;
      await client.call(sessionResume, { session });
      expect(control.resumes).toHaveLength(1);
      expect(control.resumes[0]?.effort).toBe("high");
      expect(control.resumes[0]?.mode).toBe("full");
    } finally {
      await client.close();
      await home.cleanup();
    }
  });

  test("LifeEvent compacted and insert.compacted emit SessionCompacted without duplicates", async () => {
    const home = await tempHome();
    const id = sessionId(HARNESS, "compact-1");
    const control = new ContractControl(id, { turnContext: true, emptyStart: true });
    const client = createNiwa({ home: home.path });
    client.use(insertPlugin());
    client.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
    try {
      await client.serve();
      const { ref } = await client.call(sessionStart, { harness: HARNESS, prompt: "" });

      // 1. Control life event with summary + metadata emits SessionCompacted.
      control.pushLife({
        kind: "compaction",
        at: 1000,
        summary: "Summary from control",
        trigger: "auto",
        tokensBefore: 110_000,
        tokensAfter: 16_000,
      });
      // 2. Boundary-only control life event (no summary) emits SessionCompacted cleanly.
      control.pushLife({
        kind: "compaction",
        at: 2000,
        trigger: "overflow",
      });

      await eventually(async () => (await client.records.read({ types: [SessionCompacted] })).length === 2);

      // 3. Duplicate insert.compacted with same summary is ignored.
      await client.call(actionName(INSERT_REPORT_ACTION), {
        kind: "compacted",
        session: id,
        summary: "Summary from control",
      });

      // 4. insert.compacted without summary does not emit SessionCompacted.
      await client.call(actionName(INSERT_REPORT_ACTION), {
        kind: "compacted",
        session: id,
      });

      // 5. insert.compacted with a new summary bridges to SessionCompacted.
      await client.call(actionName(INSERT_REPORT_ACTION), {
        kind: "compacted",
        session: id,
        summary: "Summary from insert hook",
      });

      await eventually(async () => (await client.records.read({ types: [SessionCompacted] })).length === 3);

      // 6. Control life event echoing the exact same summary with no extra metadata is skipped.
      control.pushLife({
        kind: "compaction",
        at: 3000,
        summary: "Summary from insert hook",
      });
      // Give the stream a moment to process any potential duplicate.
      await Bun.sleep(100);

      const records = (await client.records.read({ types: [SessionCompacted] })).map((r) => r.data);
      expect(records).toEqual([
        {
          session: ref,
          summary: "Summary from control",
          trigger: "auto",
          tokensBefore: 110_000,
          tokensAfter: 16_000,
        },
        {
          session: ref,
          trigger: "overflow",
        },
        {
          session: ref,
          summary: "Summary from insert hook",
        },
      ]);
    } finally {
      await client.close();
      await home.cleanup();
    }
  });

  test("harness.list and harness.get expose contextChannels when declared", async () => {
    const home = await tempHome();
    const withChannels = new ContractControl(sessionId(HARNESS, "h-1"), {
      turnContext: true,
      emptyStart: false,
      systemAppend: { start: true, coldResume: true },
    });
    const withoutChannels = new ContractControl(sessionId(HARNESS_PLAIN, "h-2"));
    const client = createNiwa({ home: home.path });
    client.use(
      sessions({
        sandbox: openBoxes(),
        harnesses: [
          { instance: makeHarness(HARNESS), control: withChannels },
          { instance: makeHarness(HARNESS_PLAIN), control: withoutChannels },
        ],
      }),
    );
    try {
      await client.serve();
      const listedCompact = await client.call(harnessList, {});
      expect(listedCompact.items.find((item) => item.name === HARNESS)?.contextChannels).toBeUndefined();

      const listed = await client.call(harnessList, { detail: "full" });
      const rich = listed.items.find((item) => item.name === HARNESS);
      const plain = listed.items.find((item) => item.name === HARNESS_PLAIN);

      expect(rich?.contextChannels).toEqual({
        turnContext: true,
        emptyStart: false,
        systemAppend: { start: true, coldResume: true },
      });
      expect(plain?.contextChannels).toBeUndefined();

      const gotRich = await client.call(harnessGet, { name: HARNESS, detail: "full" });
      expect(gotRich.contextChannels).toEqual({
        turnContext: true,
        emptyStart: false,
        systemAppend: { start: true, coldResume: true },
      });

      const gotPlain = await client.call(harnessGet, { name: HARNESS_PLAIN, detail: "full" });
      expect(gotPlain.contextChannels).toBeUndefined();
    } finally {
      await client.close();
      await home.cleanup();
    }
  });
});
