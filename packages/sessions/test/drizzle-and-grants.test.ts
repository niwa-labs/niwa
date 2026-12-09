import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";

import { AccessClosed, AccessGranted, TOKEN_ENV, action, grant, principalOf, timestamp } from "@niwa-labs/core";
import type { Token } from "@niwa-labs/core";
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
import { plugin } from "@niwa-labs/plugin";
import { connect, createNiwa, eventually, openBoxes, tempHome } from "@niwa-labs/testing";
import { z } from "zod";

import {
  SessionMarked,
  SessionStarted,
  sessionAsk,
  sessionBelong,
  sessionEnd,
  sessionGet,
  sessionList,
  sessionResume,
  sessionSend,
  sessionStart,
  sessions,
} from "../src/index.ts";

const HARNESS = harnessId("drizzle-test");

function makeHarness(): Harness {
  return {
    id: HARNESS,
    kind: harnessKind("drizzle-kind"),
    machine: machineId("local"),
    home: "/tmp/drizzle-home",
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: true,
        ask: true,
        structuredOutput: true,
        launch: { model: true, effort: [], modes: ["auto", "full"] },
      },
    },
  };
}

class TrackingControl implements SessionControl {
  alive = false;
  hub = new LifeEventHub();
  starts: StartOptions[] = [];
  resumes: ResumeOptions[] = [];
  turn = 0;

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
    queueMicrotask(() => {
      this.hub.emit({ kind: "turn-started", turn: t, at: Date.now() });
      this.hub.emit({ kind: "turn-ended", turn: t, at: Date.now(), outcome: "completed", answer: "ok" });
    });
    return { session: id, first: receipt };
  }

  async resume(_id: SessionId, options?: ResumeOptions): Promise<void> {
    this.resumes.push(options ?? {});
    this.alive = true;
    this.turn = 0;
    this.hub = new LifeEventHub();
  }

  async send(_id: SessionId, _message: string): Promise<DeliveryReceipt> {
    if (!this.alive) throw new Error("not attached");
    this.turn += 1;
    const t = this.turn;
    queueMicrotask(() => {
      this.hub.emit({ kind: "turn-started", turn: t, at: Date.now() });
      this.hub.emit({ kind: "turn-ended", turn: t, at: Date.now(), outcome: "completed", answer: "ok" });
    });
    return { status: "started", turn: t, at: timestamp(Date.now()) };
  }

  async ask<T>(id: SessionId, options: AskOptions<T>): Promise<AskAnswer<T>> {
    if (!this.alive) throw new Error("not attached");
    return { session: id, value: options.schema.parse({ ok: true }), at: timestamp(Date.now()) };
  }

  async interrupt(): Promise<void> {}
  async close(): Promise<void> {
    this.alive = false;
    this.hub.close();
  }
  async dispose(): Promise<void> {
    await this.close();
  }
  life(): AsyncIterable<LifeEvent> {
    return this.hub.stream();
  }
  async state(): Promise<SessionState> {
    return this.alive ? "idle" : "unknown";
  }
}

const OK_SCHEMA = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
} as const;

describe("Drizzle session tables, context persistence, and stable session grant IDs", () => {
  test("persists context mode across host restart and keeps one stable session:<mark> grant until session.end", async () => {
    const home = await tempHome();
    const control1 = new TrackingControl("ctx-1");
    const host1 = createNiwa({ home: home.path });
    host1.use(sessions({ harnesses: [{ instance: makeHarness(), control: control1 }], sandbox: openBoxes() }));
    await host1.serve();

    let sessionNiwaId: string;
    let sessionRefStr: string;
    let initialMark: string;
    try {
      const started = await host1.call(sessionStart, {
        harness: HARNESS,
        prompt: "hello",
        cwd: home.path,
        context: "project",
      });
      sessionNiwaId = started.session;
      sessionRefStr = started.ref;
      expect(started.context).toBe("project");
      expect(control1.starts[0]?.context).toBe("project");

      await eventually(async () => (await host1.call(sessionGet, { id: sessionNiwaId })).state === "idle");

      // Record a belonging to verify `session_belongings` Drizzle table survives restart too.
      const belonged = await host1.call(sessionBelong, {
        session: sessionNiwaId,
        to: { kind: "agent", id: "rin" },
        source: "explicit",
      });
      expect(belonged.known).toBe(false);

      const startedRecords = await host1.records.read({ types: [SessionStarted] });
      expect(startedRecords[0]?.data.context).toBe("project");

      const marks = await host1.records.read({ types: [SessionMarked] });
      expect(marks).toHaveLength(1);
      initialMark = marks[0]!.data.mark;
    } finally {
      await host1.close();
    }

    // Verify rows directly in SQLite Drizzle tables.
    const rawDb = new Database(join(home.path, "journal.db"), { readonly: true });
    try {
      const row = rawDb
        .query("SELECT id, context, grant_mark, state, last_turn FROM sessions WHERE ref = ?")
        .get(sessionRefStr) as { id: string; context: string; grant_mark: string; state: string; last_turn: number } | null;
      expect(row).toEqual({
        id: sessionNiwaId,
        context: "project",
        grant_mark: initialMark,
        state: "idle",
        last_turn: 1,
      });
      const turnRow = rawDb
        .query("SELECT turn, status FROM session_turns WHERE session_ref = ?")
        .get(sessionRefStr) as { turn: number; status: string } | null;
      expect(turnRow).toEqual({ turn: 1, status: "completed" });
    } finally {
      rawDb.close();
    }

    // Cold restart on the same home: resume and ask must preserve context="project" and the exact same grant mark!
    const control2 = new TrackingControl("ctx-1");
    const host2 = createNiwa({ home: home.path });
    host2.use(sessions({ harnesses: [{ instance: makeHarness(), control: control2 }], sandbox: openBoxes() }));
    await host2.serve();
    try {
      const got = await host2.call(sessionGet, { id: sessionNiwaId });
      expect(got.context).toBe("project");
      expect(got.belongings).toHaveLength(1);

      const listed = await host2.call(sessionList, { managedOnly: true });
      expect(listed.sessions.find((s) => s.id === sessionNiwaId)?.context).toBe("project");

      // Cold resume via session.ask remembers persisted context="project" without rotating session:<mark>!
      const asked = await host2.call(sessionAsk, {
        session: sessionNiwaId,
        prompt: "check",
        schema: OK_SCHEMA,
      });
      expect(asked.value).toEqual({ ok: true });
      expect(control2.resumes).toHaveLength(1);
      expect(control2.resumes[0]?.context).toBe("project");

      // Detach and send again: still the exact same grant mark, zero AccessClosed churn!
      await control2.close();
      await host2.call(sessionSend, { session: sessionNiwaId, message: "follow-up" });
      expect(control2.resumes).toHaveLength(2);
      expect(control2.resumes[1]?.context).toBe("project");

      const marksBeforeEnd = (await host2.records.read({ types: [SessionMarked] })).filter(
        (r) => r.data.session === sessionRefStr,
      );
      expect(marksBeforeEnd).toHaveLength(1);
      expect(marksBeforeEnd[0]!.data.mark).toBe(initialMark);

      const closedBeforeEnd = (await host2.records.read({ types: [AccessClosed] })).filter(
        (r) => r.data.principal.kind === "session",
      );
      expect(closedBeforeEnd).toHaveLength(0);

      // Explicit cold resume with context override updates persisted context to "owner".
      await control2.close();
      const resumed = await host2.call(sessionResume, { session: sessionNiwaId, context: "owner" });
      expect(resumed.context).toBe("owner");
      expect(control2.resumes[2]?.context).toBe("owner");
      expect((await host2.call(sessionGet, { id: sessionNiwaId })).context).toBe("owner");

      // Logical session.end finally closes the single stable session grant.
      await host2.call(sessionEnd, { session: sessionNiwaId, reason: "complete" });
      await eventually(async () =>
        (await host2.records.read({ types: [AccessClosed] })).some(
          (r) => r.data.principal.kind === "session" && r.data.principal.id === initialMark,
        ),
      );
      expect((await host2.call(sessionGet, { id: sessionNiwaId })).state).toBe("ended");
    } finally {
      await host2.close();
      await home.cleanup();
    }
  });

  test("defaults context to isolated when omitted on session.start", async () => {
    const home = await tempHome();
    const control = new TrackingControl("ctx-default");
    const host = createNiwa({ home: home.path });
    host.use(sessions({ harnesses: [{ instance: makeHarness(), control }], sandbox: openBoxes() }));
    await host.serve();
    try {
      const started = await host.call(sessionStart, { harness: HARNESS, prompt: "", cwd: home.path });
      expect(control.starts[0]?.context).toBe("isolated");
      expect((await host.call(sessionGet, { id: started.session })).context).toBe("isolated");
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("preserves exact GrantId and prior run approvals across pool eviction + cold resume, and refuses ungranted token reuse", async () => {
    const home = await tempHome();
    const control = new TrackingControl("ctx-grant");
    const probe = action("probe.read", {
      description: "Read-only probe gated by ask: true",
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      recovery: "repeat",
      effect: "read",
      run: () => ({ ok: true }),
    });
    let asks = 0;
    let issueUngranted!: () => Token;
    const sessPlugin = sessions({
      harnesses: [{ instance: makeHarness(), control }],
      niwaMcp: { command: "niwa", args: ["mcp"] },
      pool: { idleTimeoutMs: 0 },
      sandbox: openBoxes(),
    });
    const host = createNiwa({ home: home.path });
    host.use(
      plugin("probe-plugin", (api) => {
        api.action(probe);
        api.asker(async () => {
          asks += 1;
          return "run";
        });
        issueUngranted = () => api.issueToken("session", "never-granted", { parent: { kind: "host" } });
      }),
    );
    host.use(sessPlugin);
    await host.serve();

    const runClient = await connect({
      home: home.path,
      id: "run-grant-1",
      token: host.issueToken(principalOf("run", "run-grant-1"), {
        grant: grant(["call:session.start", "call:session.resume", "call:session.send", { do: "call:probe.read", ask: true }]),
      }),
    });

    try {
      // Plugin cannot mint an ungranted session token when no active grant exists.
      expect(() => issueUngranted()).toThrow(/no active grant exists/);

      const started = await runClient.call(sessionStart, {
        harness: HARNESS,
        prompt: "",
        cwd: home.path,
        visible: { actions: ["probe.read"] },
      });
      const token1 = control.starts[0]!.env![TOKEN_ENV] as Token;
      const mark = (await host.records.read({ types: [SessionMarked] }))[0]!.data.mark;
      const grantsBefore = (await host.records.read({ types: [AccessGranted] })).filter(
        (r) => r.data.principal.kind === "session" && r.data.principal.id === mark,
      );
      expect(grantsBefore).toHaveLength(1);

      // First probe call triggers owner ask -> answered "run" (keyed on GrantId).
      const sessionClient1 = await connect({ home: home.path, id: "sess-1", token: token1 });
      try {
        expect(await sessionClient1.call(probe, {})).toEqual({ ok: true });
        expect(asks).toBe(1);
      } finally {
        await sessionClient1.close();
      }

      // Evict idle process via pool, then transparently cold-resume on session.send.
      expect(await sessPlugin.pool.evict(started.ref as never, "idle timeout")).toBe(true);
      await runClient.call(sessionSend, { session: started.session, message: "resume after eviction" });
      expect(control.resumes).toHaveLength(1);

      // No new AccessGranted record was emitted -> GrantId is preserved!
      const grantsAfter = (await host.records.read({ types: [AccessGranted] })).filter(
        (r) => r.data.principal.kind === "session" && r.data.principal.id === mark,
      );
      expect(grantsAfter).toHaveLength(1);

      // New token issued on cold resume inherits the exact same GrantId and prior "run" approval (zero second prompt!).
      const token2 = control.resumes[0]!.env![TOKEN_ENV] as Token;
      const sessionClient2 = await connect({ home: home.path, id: "sess-2", token: token2 });
      try {
        expect(await sessionClient2.call(probe, {})).toEqual({ ok: true });
        expect(asks).toBe(1);
      } finally {
        await sessionClient2.close();
      }
    } finally {
      await runClient.close();
      await host.close();
      await home.cleanup();
    }
  });
});
