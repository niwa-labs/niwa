// Pillar B lifecycle contracts:
// - Conversation vs ProcessAttachment (`SessionDetached` vs `SessionEnded`),
// - Per-session attachment lock (`withSessionLock`) & unified `ensureAttached`,
// - Run-to-run `session.handoff` with narrowed grants & single open `session:<mark>` invariant,
// - Parkable `SessionTurnSettled` terminal records (live completion, detach, and startup orphan sweep).

import { describe, expect, test } from "bun:test";

import {
  AccessClosed,
  AccessGranted,
  TOKEN_ENV,
  actionName,
  grant,
  principalOf,
  timestamp,
} from "@niwa-labs/core";
import {
  LifeEventHub,
  harnessId,
  harnessKind,
  machineId,
  sessionId,
} from "@niwa-labs/harness";
import type {
  AskAnswer,
  AskOptions,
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
import { connect, createNiwa, eventually, openBoxes, tempHome } from "@niwa-labs/testing";

import {
  SessionDetached,
  SessionEnded,
  SessionMarked,
  SessionTransferred,
  SessionTurnSettled,
  sessionAsk,
  sessionEnd,
  sessionGet,
  sessionHandoff,
  sessionResume,
  sessionStart,
  sessionTurnSend,
  sessionTurnWait,
  sessions,
} from "../src/index.ts";

const HARNESS = harnessId("life-v2");

function makeHarness(): Harness {
  return {
    id: HARNESS,
    kind: harnessKind("life-v2-kind"),
    machine: machineId("machine-1"),
    home: "/tmp/life-v2-home",
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: true,
        ask: true,
        structuredOutput: true,
        launch: { model: true, effort: [], modes: ["auto", "full"] },
        tools: { niwaOnly: true, allow: true },
      },
    },
  };
}

class LifecycleControl implements SessionControl {
  alive = false;
  hub = new LifeEventHub();
  starts: StartOptions[] = [];
  resumes: ResumeOptions[] = [];
  asks: Array<{ id: SessionId; options: AskOptions<unknown> }> = [];
  sends: Array<{ id: SessionId; message: string; turn: number }> = [];
  closes = 0;
  turn = 0;
  autoFinishSend = true;
  resumeDelayMs = 0;
  disposeClosesLife = true;

  constructor(readonly nativeId = "conv-1") {}

  async start(options: StartOptions): Promise<StartedSession> {
    this.starts.push(options);
    this.alive = true;
    this.hub = new LifeEventHub();
    const id = sessionId(HARNESS, this.nativeId);
    const hasPrompt = options.prompt.sections.some((s) => s.text.trim().length > 0);
    if (!hasPrompt) return { session: id };
    this.turn += 1;
    const t = this.turn;
    const receipt: DeliveryReceipt = { status: "started", turn: t, at: timestamp(Date.now()) };
    if (this.autoFinishSend) {
      queueMicrotask(() => {
        this.hub.emit({ kind: "turn-started", turn: t, at: Date.now() });
        this.hub.emit({ kind: "turn-ended", turn: t, at: Date.now(), outcome: "completed", answer: `start-${t}` });
      });
    }
    return { session: id, first: receipt };
  }

  async resume(_id: SessionId, options?: ResumeOptions): Promise<void> {
    if (this.resumeDelayMs > 0) await Bun.sleep(this.resumeDelayMs);
    this.resumes.push(options ?? {});
    this.alive = true;
    this.turn = 0;
    this.hub = new LifeEventHub();
  }

  async send(id: SessionId, message: string): Promise<DeliveryReceipt> {
    if (!this.alive) throw new Error("process is not attached");
    this.turn += 1;
    const t = this.turn;
    this.sends.push({ id, message, turn: t });
    if (this.autoFinishSend) {
      queueMicrotask(() => {
        this.hub.emit({ kind: "turn-started", turn: t, at: Date.now() });
        this.hub.emit({ kind: "turn-ended", turn: t, at: Date.now(), outcome: "completed", answer: `reply:${message}` });
      });
    }
    return { status: "started", turn: t, at: timestamp(Date.now()) };
  }

  async ask<T>(id: SessionId, options: AskOptions<T>): Promise<AskAnswer<T>> {
    if (!this.alive) throw new Error("process is not attached");
    this.asks.push({ id, options: options as AskOptions<unknown> });
    const promptText = options.prompt.sections.map((s) => s.text).join("\n");
    return {
      session: id,
      value: options.schema.parse({ ok: true, echo: promptText }),
      at: timestamp(Date.now()),
    };
  }

  async interrupt(): Promise<void> {}

  async close(): Promise<void> {
    this.closes += 1;
    this.alive = false;
    this.hub.close();
  }

  async dispose(): Promise<void> {
    this.alive = false;
    if (this.disposeClosesLife) this.hub.close();
  }

  life(): AsyncIterable<LifeEvent> {
    return this.hub.stream();
  }

  async state(): Promise<SessionState> {
    return this.alive ? "idle" : "unknown";
  }
}

const ECHO_SCHEMA = {
  type: "object",
  properties: { ok: { type: "boolean" }, echo: { type: "string" } },
  required: ["ok", "echo"],
} as const;

describe("Pillar B — Conversation vs ProcessAttachment, Handoff & Parkable Turns", () => {
  test("host.close() emits SessionDetached (not SessionEnded), and session.ask / session.turn-send auto-reattach via ensureAttached", async () => {
    const home = await tempHome();
    const firstControl = new LifecycleControl("conv-restart");
    const firstHost = createNiwa({ home: home.path });
    firstHost.use(
      sessions({
        harnesses: [{ instance: makeHarness(), control: firstControl }],
        sandbox: openBoxes(),
      }),
    );
    await firstHost.serve();

    let sessionNiwaId: string;
    let sessionRefStr: string;
    try {
      const started = await firstHost.call(sessionStart, {
        harness: HARNESS,
        prompt: "",
        cwd: home.path,
      });
      sessionNiwaId = started.session;
      sessionRefStr = started.ref;

      const ask1 = await firstHost.call(sessionAsk, {
        session: sessionNiwaId,
        prompt: "before restart",
        schema: ECHO_SCHEMA,
      });
      expect(ask1.value).toEqual({ ok: true, echo: "before restart" });
      expect(firstControl.resumes).toHaveLength(0);
    } finally {
      await firstHost.close();
    }

    // Boot a fresh host on the same home: the conversation detached, NEVER ended!
    const secondControl = new LifecycleControl("conv-restart");
    const secondHost = createNiwa({ home: home.path });
    secondHost.use(
      sessions({
        harnesses: [{ instance: makeHarness(), control: secondControl }],
        sandbox: openBoxes(),
      }),
    );
    await secondHost.serve();
    try {
      const detached = await secondHost.records.read({ types: [SessionDetached] });
      const ended = await secondHost.records.read({ types: [SessionEnded] });
      expect(detached.length).toBeGreaterThanOrEqual(1);
      expect(detached[0]?.data.session).toBe(sessionRefStr);
      expect(ended).toHaveLength(0);

      // Session state in catalog is idle (conversation alive, no open turn cut off).
      const entry = await secondHost.call(sessionGet, { id: sessionNiwaId });
      expect(entry.state).toBe("idle");

      // Calling session.ask directly after restart auto-attaches via ensureAttached with a fresh mark!
      const ask2 = await secondHost.call(sessionAsk, {
        session: sessionNiwaId,
        prompt: "after restart ask",
        schema: ECHO_SCHEMA,
      });
      expect(ask2.value).toEqual({ ok: true, echo: "after restart ask" });
      expect(secondControl.resumes).toHaveLength(1);

      // Detach the process again; calling session.turn-send also auto-attaches and completes!
      await secondControl.close();
      await eventually(async () => (await secondHost.records.read({ types: [SessionDetached] })).length >= 2);
      const sent = await secondHost.call(sessionTurnSend, {
        session: sessionNiwaId,
        message: "after second detach",
      });
      expect(secondControl.resumes).toHaveLength(2);
      const waited = await secondHost.call(sessionTurnWait, { ...sent.handle, timeoutMs: 5_000 });
      expect(waited).toMatchObject({ status: "completed", value: "reply:after second detach" });

      // Invariant: at most one open session:<mark> grant exists for this conversation.
      const marks = (await secondHost.records.read({ types: [SessionMarked] }))
        .filter((r) => r.data.session === sessionRefStr)
        .map((r) => r.data.mark);
      const closedMarks = new Set(
        (await secondHost.records.read({ types: [AccessClosed] }))
          .filter((r) => r.data.principal.kind === "session")
          .map((r) => r.data.principal.id),
      );
      const openMarks = [...new Set(marks)].filter((m) => !closedMarks.has(m));
      expect(openMarks).toHaveLength(1);
      expect(openMarks[0]).toBe(marks.at(-1));
    } finally {
      await secondHost.close();
      await home.cleanup();
    }
  });

  test("concurrent session.ask after detach serializes under withSessionLock (only one cold resume)", async () => {
    const home = await tempHome();
    const control = new LifecycleControl("conv-lock");
    const host = createNiwa({ home: home.path });
    host.use(
      sessions({
        harnesses: [{ instance: makeHarness(), control }],
        sandbox: openBoxes(),
      }),
    );
    await host.serve();
    try {
      const started = await host.call(sessionStart, { harness: HARNESS, prompt: "", cwd: home.path });
      await control.close();
      control.resumeDelayMs = 40;

      const [a, b] = await Promise.all([
        host.call(sessionAsk, { session: started.session, prompt: "first", schema: ECHO_SCHEMA }),
        host.call(sessionAsk, { session: started.session, prompt: "second", schema: ECHO_SCHEMA }),
      ]);
      expect(a.value).toEqual({ ok: true, echo: "first" });
      expect(b.value).toEqual({ ok: true, echo: "second" });
      // Only a single cold resume process was launched!
      expect(control.resumes).toHaveLength(1);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("a limited issuer cannot widen a persistent session and its connected token is revoked", async () => {
    const home = await tempHome();
    const host = createNiwa({ home: home.path });
    const control = new LifecycleControl("persistent-grant");
    host.use(sessions({
      harnesses: [{ instance: makeHarness(), control }],
      niwaMcp: { command: "niwa", args: ["mcp"] },
      sandbox: openBoxes(),
    }));
    await host.serve();

    const principal = principalOf("client", "fixture-issuer");
    const issuer = await connect({
      home: home.path,
      id: "fixture-issuer",
      token: host.issueToken(principal, {
        grant: grant(["call:session.start", "call:session.resume", "call:session.list", "call:session.get"]),
      }),
    });
    try {
      const session = await issuer.call(sessionStart, {
        harness: HARNESS,
        prompt: "",
        cwd: home.path,
        visible: { actions: ["session.list"] },
      });
      const token = control.starts[0]?.env?.[TOKEN_ENV];
      if (!token) throw new Error("Missing session token");
      const attached = await connect({ home: home.path, id: "fixture-session", token });
      try {
        await expect(attached.call(actionName("session.list"), {})).resolves.toBeDefined();
        await expect(issuer.call(sessionResume, {
          session: session.session,
          visible: { actions: ["session.list", "session.get"] },
        })).rejects.toThrow(/cannot widen its grant/);
        await expect(attached.call(sessionGet, { id: session.session })).rejects.toThrow();
        await host.call(actionName("access.grant.close"), { principal, reason: "fixture revoked" });
        await expect(attached.call(actionName("session.list"), {})).rejects.toThrow();
      } finally {
        await attached.close();
      }
    } finally {
      await issuer.close();
      await host.close();
      await home.cleanup();
    }
  });

  test("session.handoff transfers run-1 -> run-2 with narrower grant, blocks run-1, and lets run-2 ask under narrowed grant", async () => {
    const home = await tempHome();
    const control = new LifecycleControl("conv-handoff");
    const host = createNiwa({ home: home.path });
    host.use(
      sessions({
        harnesses: [{ instance: makeHarness(), control }],
        niwaMcp: { command: "niwa", args: ["mcp"] },
        sandbox: openBoxes(),
      }),
    );
    await host.serve();

    const run1 = await connect({
      home: home.path,
      id: "run-1-client",
      token: host.issueToken(principalOf("run", "run-1"), {
        grant: grant([
          "call:session.start",
          "call:session.ask",
          "call:session.send",
          "call:session.end",
          "call:session.list",
          "call:session.get",
        ]),
      }),
    });
    const run2 = await connect({
      home: home.path,
      id: "run-2-client",
      token: host.issueToken(principalOf("run", "run-2"), {
        grant: grant([
          "call:session.ask",
          "call:session.send",
          "call:session.handoff",
          "call:session.list",
          // Narrower than run-1: does NOT hold call:session.get or call:session.end!
        ]),
      }),
    });

    try {
      const started = await run1.call(sessionStart, {
        harness: HARNESS,
        prompt: "",
        cwd: home.path,
        visible: { actions: ["session.list", "session.get"] },
      });
      const initialMark = (await host.records.read({ types: [SessionMarked] })).at(-1)!.data.mark;

      // Handoff from run-1 to run-2 (called by run-2 itself).
      const handed = await run2.call(sessionHandoff, {
        session: started.session,
        fromRun: "run-1",
        toRun: "run-2",
      });
      expect(handed).toEqual({ transferred: true });
      // Idempotent second call succeeds without error.
      expect(await run2.call(sessionHandoff, { session: started.session, fromRun: "run-1", toRun: "run-2" })).toEqual({
        transferred: true,
      });

      // Transferred record written, process closed, old mark grant closed, conversation NOT ended!
      expect((await host.records.read({ types: [SessionTransferred] })).at(-1)?.data).toEqual({
        session: started.ref,
        fromRun: "run-1",
        toRun: "run-2",
      });
      expect(control.closes).toBe(1);
      const closedAfterHandoff = (await host.records.read({ types: [AccessClosed] }))
        .filter((r) => r.data.principal.kind === "session" && r.data.principal.id === initialMark);
      expect(closedAfterHandoff.length).toBeGreaterThanOrEqual(1);
      expect(await host.records.read({ types: [SessionEnded] })).toHaveLength(0);

      // run-1 is now refused!
      await expect(
        run1.call(sessionAsk, { session: started.session, prompt: "stale run-1", schema: ECHO_SCHEMA }),
      ).rejects.toThrow(/outside the caller's run/);

      // Closing run-1's grant must NOT end the transferred conversation!
      await host.call(actionName("access.grant.close"), {
        principal: principalOf("run", "run-1"),
        reason: "superseded by run-2",
      });
      await Bun.sleep(50);
      expect(await host.records.read({ types: [SessionEnded] })).toHaveLength(0);

      // run-2 calls session.ask -> ensureAttached cold-resumes under a fresh mark narrowed to run-2's grant!
      const answer = await run2.call(sessionAsk, {
        session: started.session,
        prompt: "hello from run-2",
        schema: ECHO_SCHEMA,
      });
      expect(answer.value).toEqual({ ok: true, echo: "hello from run-2" });
      expect(control.resumes).toHaveLength(1);
      expect(control.resumes[0]?.env?.[TOKEN_ENV]).toBeTruthy();

      // Verify the new mark's grant is narrowed (has session.list, does NOT have session.get!) and parented to run-2.
      const allMarks = (await host.records.read({ types: [SessionMarked] }))
        .filter((r) => r.data.session === started.ref)
        .map((r) => r.data.mark);
      const newMark = allMarks.at(-1)!;
      expect(newMark).not.toBe(initialMark);
      const granted = (await host.records.read({ types: [AccessGranted] }))
        .findLast((r) => r.data.principal.kind === "session" && r.data.principal.id === newMark);
      expect(granted?.data.parent?.principal).toEqual(principalOf("run", "run-2"));
      expect(granted?.data.rules).toContain("call:session.list");
      expect(granted?.data.rules).not.toContain("call:session.get");

      // Catalog reflects new owner run.
      expect((await host.call(sessionGet, { id: started.session })).run).toBe("run-2");

      // Explicitly ending the session blocks subsequent ask / send / handoff with ended-session.
      await host.call(sessionEnd, { session: started.session, reason: "finished" });
      await expect(
        run2.call(sessionAsk, { session: started.session, prompt: "after end", schema: ECHO_SCHEMA }),
      ).rejects.toThrow(/ended/);
      await expect(
        host.call(sessionHandoff, { session: started.session, fromRun: "run-2", toRun: "run-3" }),
      ).rejects.toThrow(/ended/);
    } finally {
      await run1.close();
      await run2.close();
      await host.close();
      await home.cleanup();
    }
  });

  test("SessionTurnSettled is emitted on turn completion, on mid-turn detach, and on startup orphan sweep", async () => {
    const home = await tempHome();
    const control1 = new LifecycleControl("conv-settled");
    control1.autoFinishSend = false;
    // Simulate a crash on host.close() where the control stream never emits SessionDetached.
    control1.disposeClosesLife = false;

    const host1 = createNiwa({ home: home.path });
    host1.use(
      sessions({
        harnesses: [{ instance: makeHarness(), control: control1 }],
        sandbox: openBoxes(),
      }),
    );
    await host1.serve();

    let sessionIdStr: string;
    let sessionRefStr: string;
    let opCompleted: string;
    let opDetached: string;
    let opOrphan: string;

    try {
      const started = await host1.call(sessionStart, { harness: HARNESS, prompt: "", cwd: home.path });
      sessionIdStr = started.session;
      sessionRefStr = started.ref;

      // 1. Normal completion emits SessionTurnSettled with completed value.
      const sent1 = await host1.call(sessionTurnSend, { session: sessionIdStr, message: "turn 1" });
      opCompleted = sent1.handle.operation;
      control1.hub.emit({ kind: "turn-started", turn: 1, at: Date.now() });
      control1.hub.emit({ kind: "turn-ended", turn: 1, at: Date.now(), outcome: "completed", answer: "done-1" });

      await eventually(
        async () => (await host1.records.read({ types: [SessionTurnSettled] })).some((r) => r.data.operation === opCompleted),
        1_500,
        "opCompleted SessionTurnSettled",
      );
      const settled1 = (await host1.records.read({ types: [SessionTurnSettled] })).find(
        (r) => r.data.operation === opCompleted,
      );
      expect(settled1?.data).toEqual({
        session: sessionRefStr,
        operation: opCompleted,
        result: { status: "completed", value: "done-1" },
      });

      // 2. Detaching mid-turn emits SessionTurnSettled with { status: "ended", how: "unknown" }.
      const sent2 = await host1.call(sessionTurnSend, { session: sessionIdStr, message: "turn 2" });
      opDetached = sent2.handle.operation;
      control1.hub.emit({ kind: "turn-started", turn: 2, at: Date.now() });
      await control1.close();

      await eventually(
        async () => (await host1.records.read({ types: [SessionTurnSettled] })).some((r) => r.data.operation === opDetached),
        1_500,
        "opDetached SessionTurnSettled",
      );
      const settled2 = (await host1.records.read({ types: [SessionTurnSettled] })).find(
        (r) => r.data.operation === opDetached,
      );
      expect(settled2?.data).toEqual({
        session: sessionRefStr,
        operation: opDetached,
        result: { status: "ended", how: "unknown" },
      });

      // 3. Start a 3rd turn (auto-reattached!), leave it open, and close host1 WITHOUT emitting SessionDetached.
      const sent3 = await host1.call(sessionTurnSend, { session: sessionIdStr, message: "turn 3 orphan" });
      opOrphan = sent3.handle.operation;
      control1.hub.emit({ kind: "turn-started", turn: 1, at: Date.now() });
    } finally {
      await host1.close();
    }

    // Boot host2: startup orphan sweep must emit SessionTurnSettled for opOrphan with zero caller polling!
    const control2 = new LifecycleControl("conv-settled");
    const host2 = createNiwa({ home: home.path });
    host2.use(
      sessions({
        harnesses: [{ instance: makeHarness(), control: control2 }],
        sandbox: openBoxes(),
      }),
    );
    await host2.serve();
    try {
      await eventually(
        async () => (await host2.records.read({ types: [SessionTurnSettled] })).some((r) => r.data.operation === opOrphan),
        1_500,
        "opOrphan SessionTurnSettled",
      );
      const settled3 = (await host2.records.read({ types: [SessionTurnSettled] })).find(
        (r) => r.data.operation === opOrphan,
      );
      expect(settled3?.data).toEqual({
        session: sessionRefStr,
        operation: opOrphan,
        result: { status: "ended", how: "unknown" },
      });
    } finally {
      await host2.close();
      await home.cleanup();
    }
  });
});
