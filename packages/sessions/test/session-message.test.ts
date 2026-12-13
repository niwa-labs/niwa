import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { CallError, ValidationError, actionName, grant, principalOf, seq, timestamp } from "@niwa-labs/core";
import {
  InputNotSent,
  InputPossiblySent,
  LifeEventHub,
  harnessId,
  harnessKind,
  machineId,
  sessionId,
} from "@niwa-labs/harness";
import type {
  DeliveryReceipt,
  Harness,
  LifeEvent,
  ResumeOptions,
  SendOptions,
  SessionControl,
  SessionId,
  SessionInfo,
  SessionReading,
  SessionState,
  StartOptions,
  StartedSession,
} from "@niwa-labs/harness";
import { connect, createNiwa, eventually, openBoxes, tempHome } from "@niwa-labs/testing";

import {
  SessionMessageChanged,
  sessionEnd,
  sessionMessageSend,
  sessionMessageStatus,
  sessionMessageTarget,
  sessionResume,
  sessionStart,
  sessions,
} from "../src/index.ts";

function makeControlHarness(id: string, opts?: { send?: boolean; reading?: boolean }): Harness {
  const send = opts?.send ?? true;
  const reading = opts?.reading ?? false;
  return {
    id: harnessId(id),
    kind: harnessKind(`${id}-kind`),
    machine: machineId("local"),
    home: `/tmp/${id}-home`,
    sides: {
      ...(reading ? { reading: { list: true, read: true, watch: false } } : {}),
      control: {
        start: true,
        resume: true,
        send,
        interrupt: true,
        processModel: "per-session",
        launch: { model: true, effort: [], modes: ["auto", "full"] },
      },
    },
  };
}

function makeReadOnlyHarness(id: string): Harness {
  return {
    id: harnessId(id),
    kind: harnessKind(`${id}-kind`),
    machine: machineId("local"),
    home: `/tmp/${id}-home`,
    sides: {
      reading: { list: true, read: true, watch: false },
    },
  };
}

class ControlledHarness implements SessionControl {
  readonly sessions = new Map<string, { alive: boolean; running: boolean; hub: LifeEventHub; turn: number }>();
  readonly sent: Array<{ native: string; message: string; options?: SendOptions }> = [];
  readonly resumed: string[] = [];
  autoFinish = true;
  sendBehavior: "ok" | "ambiguous-error" | "possibly-sent" | "not-sent" = "ok";
  counter = 0;

  constructor(private readonly harnessName: string) {}

  async start(options: StartOptions): Promise<StartedSession> {
    const native = `native-${++this.counter}`;
    const id = sessionId(harnessId(this.harnessName), native);
    const hub = new LifeEventHub();
    const state = { alive: true, running: false, hub, turn: 0 };
    this.sessions.set(native, state);
    const text = options.prompt.sections.map((s) => s.text).join("\n").trim();
    if (text === "") return { session: id };
    state.turn += 1;
    const t = state.turn;
    state.running = true;
    queueMicrotask(() => {
      hub.emit({ kind: "turn-started", turn: t, at: Date.now() });
      if (this.autoFinish) {
        state.running = false;
        hub.emit({ kind: "turn-ended", turn: t, at: Date.now(), outcome: "completed", answer: `start:${text}` });
      }
    });
    return { session: id, first: { status: "started", turn: t, at: timestamp(Date.now()) } };
  }

  async resume(id: SessionId, _options?: ResumeOptions): Promise<void> {
    this.resumed.push(id.native);
    const prev = this.sessions.get(id.native);
    if (prev && prev.alive) return;
    this.sessions.set(id.native, { alive: true, running: false, hub: new LifeEventHub(), turn: prev?.turn ?? 0 });
  }

  async send(id: SessionId, message: string, options?: SendOptions): Promise<DeliveryReceipt> {
    this.sent.push({ native: id.native, message, options });
    if (this.sendBehavior === "ambiguous-error") {
      this.sendBehavior = "ok";
      throw new Error("transport socket reset after write");
    }
    if (this.sendBehavior === "possibly-sent") {
      this.sendBehavior = "ok";
      throw new InputPossiblySent(harnessId(this.harnessName), "send", "ack lost after dispatch");
    }
    if (this.sendBehavior === "not-sent") {
      this.sendBehavior = "ok";
      throw new InputNotSent(harnessId(this.harnessName), "send", "harness rejected before queue");
    }
    const state = this.sessions.get(id.native);
    if (!state || !state.alive) {
      throw new InputNotSent(harnessId(this.harnessName), "send", "session is not attached");
    }
    state.turn += 1;
    const t = state.turn;
    state.running = true;
    queueMicrotask(() => {
      state.hub.emit({ kind: "turn-started", turn: t, at: Date.now() });
      if (this.autoFinish) {
        state.running = false;
        state.hub.emit({ kind: "turn-ended", turn: t, at: Date.now(), outcome: "completed", answer: `reply:${message}` });
      }
    });
    return { status: "started", turn: t, at: timestamp(Date.now()) };
  }

  finishActiveTurn(native: string): void {
    const state = this.sessions.get(native);
    if (!state || !state.running) return;
    state.running = false;
    state.hub.emit({ kind: "turn-ended", turn: state.turn, at: Date.now(), outcome: "completed", answer: "done" });
  }

  async interrupt(id: SessionId): Promise<boolean> {
    const state = this.sessions.get(id.native);
    if (!state || !state.running) return false;
    state.running = false;
    state.hub.emit({ kind: "turn-ended", turn: state.turn, at: Date.now(), outcome: "interrupted" });
    return true;
  }

  async state(id: SessionId): Promise<SessionState> {
    const state = this.sessions.get(id.native);
    if (!state || !state.alive) return "unknown";
    return state.running ? "running" : "idle";
  }

  life(id: SessionId): AsyncIterable<LifeEvent> {
    const state = this.sessions.get(id.native);
    if (!state) {
      return (async function* () {})();
    }
    return state.hub.stream();
  }

  async close(id: SessionId): Promise<void> {
    const state = this.sessions.get(id.native);
    if (!state) return;
    state.alive = false;
    state.running = false;
    state.hub.close();
  }

  async dispose(): Promise<void> {
    for (const state of this.sessions.values()) {
      state.alive = false;
      state.running = false;
      state.hub.close();
    }
  }
}

function fakeExternalReading(items: readonly SessionInfo[]): SessionReading {
  return {
    async *list(filter) {
      for (const item of items) {
        if (filter?.natives !== undefined && !filter.natives.includes(item.id.native)) continue;
        yield item;
      }
    },
    async *read() {},
    raw: async () => undefined,
    rawSchema: { parse: (v: unknown) => v } as never,
    coverage: async () => ({ status: "empty" }),
  };
}

describe("session.message.target / send / status", () => {
  test("sends to an idle interactive session, emits metadata-only session.message.changed, enforces idempotency, and never leaks message text", async () => {
    const home = await tempHome();
    const control = new ControlledHarness("h1");
    const host = createNiwa({ home: home.path });
    const plugin = sessions({
      harnesses: [{ instance: makeControlHarness("h1"), control }],
      boxes: openBoxes(),
    });
    host.use(plugin);
    await host.serve();
    try {
      const started = await host.call(sessionStart, { harness: "h1", prompt: "" });
      const target = await host.call(sessionMessageTarget, { session: started.session });
      expect(target.canMessage).toBe(true);
      expect(target.messageRev).toBe(1);
      expect(target.source).toStartWith(`smt:v1:id:${started.session}:`);
      expect(target.label.length).toBeGreaterThan(0);

      // Target lookup is deterministic and stable while the incarnation is unchanged.
      const targetAgain = await host.call(sessionMessageTarget, { session: started.session });
      expect(targetAgain).toEqual(target);

      const secretText = "TOP_SECRET_MESSAGE_BODY_981723";
      const key = randomUUID();
      const sent = await host.call(sessionMessageSend, {
        scope: "scope-alpha",
        key,
        source: target.source,
        messageRev: target.messageRev,
        text: `  ${secretText}  `,
      });
      expect(sent.status).toBe("accepted");
      expect(sent.source).toBe(target.source);
      expect(sent.receipt).toBe("turn:1");
      expect(sent.reason).toBeNull();

      expect(control.sent).toHaveLength(1);
      expect(control.sent[0]?.message).toBe(secretText);
      expect(control.sent[0]?.options).toBeUndefined();
      expect(control.resumed).toHaveLength(0);

      // Status action returns identical stored state and enforces scope matching.
      const status = await host.call(sessionMessageStatus, { id: sent.id, scope: "scope-alpha" });
      expect(status).toEqual(sent);
      await expect(host.call(sessionMessageStatus, { id: sent.id, scope: "scope-beta" })).rejects.toMatchObject({
        name: "CallError",
        code: "NOT_FOUND",
      });

      // Wait for the turn to settle so session becomes idle again and messageRev advances.
      await eventually(async () => {
        const refreshed = await host.call(sessionMessageTarget, { session: started.session });
        return refreshed.canMessage && refreshed.messageRev > target.messageRev;
      });

      // Idempotent retry with exact same key & payload returns stored status without re-sending,
      // even though messageRev has since advanced.
      const retrySame = await host.call(sessionMessageSend, {
        scope: "scope-alpha",
        key,
        source: target.source,
        messageRev: target.messageRev,
        text: secretText,
      });
      expect(retrySame).toEqual(sent);
      expect(control.sent).toHaveLength(1);

      // Same key with a different payload fails with IDEMPOTENCY and sends nothing.
      await expect(
        host.call(sessionMessageSend, {
          scope: "scope-alpha",
          key,
          source: target.source,
          messageRev: target.messageRev,
          text: "different text",
        }),
      ).rejects.toMatchObject({
        name: "CallError",
        code: "IDEMPOTENCY",
        details: { code: "IDEMPOTENCY", retryable: false },
      });
      expect(control.sent).toHaveLength(1);

      // Journal contains metadata-only session.message.changed and ZERO message text anywhere.
      const allRecords = await host.records.read({ from: seq(0) });
      const changedRecords = allRecords.filter((r) => r.type === SessionMessageChanged.name);
      expect(changedRecords).toHaveLength(1);
      expect(changedRecords[0]?.data).toEqual({ requestId: sent.id, status: "accepted" });
      for (const rec of allRecords) {
        expect(JSON.stringify(rec.data)).not.toContain(secretText);
      }

      // Neither does the SQLite session_messages table store raw message text.
      const db = new Database(join(home.path, "journal.db"), { readonly: true });
      try {
        const rows = db.query("SELECT * FROM session_messages").all();
        expect(rows).toHaveLength(1);
        expect(JSON.stringify(rows)).not.toContain(secretText);
      } finally {
        db.close();
      }
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("rejects stale messageRev with REVISION and currentRev without sending", async () => {
    const home = await tempHome();
    const control = new ControlledHarness("h1");
    const host = createNiwa({ home: home.path });
    host.use(sessions({ harnesses: [{ instance: makeControlHarness("h1"), control }], boxes: openBoxes() }));
    await host.serve();
    try {
      const started = await host.call(sessionStart, { harness: "h1", prompt: "" });
      const t1 = await host.call(sessionMessageTarget, { session: started.session });
      expect(t1.canMessage).toBe(true);

      await host.call(sessionMessageSend, {
        key: randomUUID(),
        source: t1.source,
        messageRev: t1.messageRev,
        text: "first turn",
      });
      await eventually(async () => {
        const refreshed = await host.call(sessionMessageTarget, { session: started.session });
        return refreshed.canMessage && refreshed.messageRev > t1.messageRev;
      });
      const t2 = await host.call(sessionMessageTarget, { session: started.session });
      expect(t2.source).toBe(t1.source);
      expect(t2.messageRev).toBeGreaterThan(t1.messageRev);

      const sentBefore = control.sent.length;
      let caught: unknown;
      try {
        await host.call(sessionMessageSend, {
          key: randomUUID(),
          source: t1.source,
          messageRev: t1.messageRev,
          text: "stale rev message",
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CallError);
      expect((caught as CallError).details).toMatchObject({
        code: "REVISION",
        retryable: true,
        currentRev: t2.messageRev,
      });
      expect(control.sent).toHaveLength(sentBefore);

      // Fresh messageRev succeeds.
      const ok = await host.call(sessionMessageSend, {
        key: randomUUID(),
        source: t2.source,
        messageRev: t2.messageRev,
        text: "fresh rev message",
      });
      expect(ok.status).toBe("accepted");
      expect(control.sent).toHaveLength(sentBefore + 1);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("rejects busy, ended, detached/cold-resume, and incarnation-changed targets with zero sends", async () => {
    const home = await tempHome();
    const control = new ControlledHarness("h1");
    control.autoFinish = false;
    const host = createNiwa({ home: home.path });
    const plugin = sessions({ harnesses: [{ instance: makeControlHarness("h1"), control }], boxes: openBoxes() });
    host.use(plugin);
    await host.serve();
    try {
      // 1. Busy session (turn in flight).
      const busy = await host.call(sessionStart, { harness: "h1", prompt: "long running task" });
      await eventually(async () => (await control.state(sessionId(harnessId("h1"), busy.ref.split(" ")[1]!))) === "running");
      const busyTarget = await host.call(sessionMessageTarget, { session: busy.session });
      expect(busyTarget.canMessage).toBe(false);
      await expect(
        host.call(sessionMessageSend, {
          key: randomUUID(),
          source: busyTarget.source,
          messageRev: busyTarget.messageRev,
          text: "do not steer",
        }),
      ).rejects.toMatchObject({ name: "CallError", code: "BUSY" });
      expect(control.sent).toHaveLength(0);

      // Finish active turn -> now idle & messageable.
      control.finishActiveTurn(busy.ref.split(" ")[1]!);
      await eventually(async () => (await host.call(sessionMessageTarget, { session: busy.session })).canMessage);
      const idleTarget = await host.call(sessionMessageTarget, { session: busy.session });
      expect(idleTarget.canMessage).toBe(true);

      // 1b. Session becomes busy AFTER target was fetched -> atomic re-verification rejects with BUSY and zero sends.
      const nativeBusy = busy.ref.split(" ")[1]!;
      control.sessions.get(nativeBusy)!.running = true;
      await expect(
        host.call(sessionMessageSend, {
          key: randomUUID(),
          source: idleTarget.source,
          messageRev: idleTarget.messageRev,
          text: "raced against live busy state",
        }),
      ).rejects.toMatchObject({ name: "CallError", code: "BUSY" });
      expect(control.sent).toHaveLength(0);
      control.sessions.get(nativeBusy)!.running = false;

      // 2. Detached session (requires cold resume) -> canMessage=false, send rejected, zero resume/send!
      const evicted = await plugin.pool.evict(busy.ref as never, "idle eviction");
      expect(evicted).toBe(true);
      const detachedTarget = await host.call(sessionMessageTarget, { session: busy.session });
      expect(detachedTarget.canMessage).toBe(false);
      expect(detachedTarget.source).not.toBe(idleTarget.source);
      await expect(
        host.call(sessionMessageSend, {
          key: randomUUID(),
          source: idleTarget.source,
          messageRev: idleTarget.messageRev,
          text: "no cold launch",
        }),
      ).rejects.toMatchObject({ name: "CallError", code: "UNAVAILABLE" });
      expect(control.resumed).toHaveLength(0);
      expect(control.sent).toHaveLength(0);

      // 3. Explicit cold resume -> new incarnation invalidates old source!
      await host.call(sessionResume, { session: busy.session });
      expect(control.resumed).toHaveLength(1);
      const resumedTarget = await host.call(sessionMessageTarget, { session: busy.session });
      expect(resumedTarget.canMessage).toBe(true);
      expect(resumedTarget.source).not.toBe(idleTarget.source);

      // Old incarnation source is permanently invalidated even after resume.
      await expect(
        host.call(sessionMessageSend, {
          key: randomUUID(),
          source: idleTarget.source,
          messageRev: resumedTarget.messageRev,
          text: "stale incarnation",
        }),
      ).rejects.toMatchObject({ name: "CallError", code: "UNAVAILABLE" });
      expect(control.sent).toHaveLength(0);

      // 4. Ended session -> canMessage=false and send rejected.
      await host.call(sessionEnd, { session: busy.session, reason: "finished" });
      const endedTarget = await host.call(sessionMessageTarget, { session: busy.session });
      expect(endedTarget.canMessage).toBe(false);
      await expect(
        host.call(sessionMessageSend, {
          key: randomUUID(),
          source: resumedTarget.source,
          messageRev: resumedTarget.messageRev,
          text: "after end",
        }),
      ).rejects.toMatchObject({ name: "CallError", code: "UNAVAILABLE" });
      expect(control.sent).toHaveLength(0);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("rejects workflow-owned, child/subagent, external disk, and read-only harness sessions with zero sends", async () => {
    const home = await tempHome();
    const control = new ControlledHarness("h1");
    const externalId = sessionId(harnessId("ext"), "disk-sess-1");
    const host = createNiwa({ home: home.path });
    host.use(
      sessions({
        harnesses: [
          { instance: makeControlHarness("h1"), control },
          {
            instance: makeReadOnlyHarness("ext"),
            reading: fakeExternalReading([{ id: externalId, title: "External terminal session", cwd: "/tmp/proj" }]),
          },
          {
            instance: makeControlHarness("ro", { send: false }),
            control: new ControlledHarness("ro"),
          },
        ],
        boxes: openBoxes(),
      }),
    );
    await host.serve();
    try {
      // External disk session.
      const extTarget = await host.call(sessionMessageTarget, { session: "ext disk-sess-1" });
      expect(extTarget.canMessage).toBe(false);
      expect(extTarget.label).toContain("External terminal session");
      await expect(
        host.call(sessionMessageSend, {
          key: randomUUID(),
          source: extTarget.source,
          messageRev: extTarget.messageRev,
          text: "external attempt",
        }),
      ).rejects.toMatchObject({ name: "CallError", code: "UNAVAILABLE" });

      // Read-only (send: false) managed session.
      const ro = await host.call(sessionStart, { harness: "ro", prompt: "" });
      const roTarget = await host.call(sessionMessageTarget, { session: ro.session });
      expect(roTarget.canMessage).toBe(false);
      await expect(
        host.call(sessionMessageSend, {
          key: randomUUID(),
          source: roTarget.source,
          messageRev: roTarget.messageRev,
          text: "read only attempt",
        }),
      ).rejects.toMatchObject({ name: "CallError", code: "UNAVAILABLE" });

      // Workflow-owned session (started by a `run` principal).
      const runPrincipal = principalOf("run", "run-wf-1");
      const runToken = host.issueToken(runPrincipal, { grant: grant(["call:*"]) });
      const runClient = await connect({ home: home.path, id: "wf-runner", token: runToken });
      try {
        const wfSession = await runClient.call(sessionStart, { harness: "h1", prompt: "", visible: { actions: [] } });
        const wfTarget = await host.call(sessionMessageTarget, { session: wfSession.session });
        expect(wfTarget.canMessage).toBe(false);
        await expect(
          host.call(sessionMessageSend, {
            key: randomUUID(),
            source: wfTarget.source,
            messageRev: wfTarget.messageRev,
            text: "workflow attempt",
          }),
        ).rejects.toMatchObject({ name: "CallError", code: "UNAVAILABLE" });
      } finally {
        await runClient.close();
      }

      // Child/subagent session (started by a parent session principal).
      const parent = await host.call(sessionStart, { harness: "h1", prompt: "" });
      const markRecord = (await host.records.read({ from: seq(0) })).find(
        (r) => r.type === "session.marked" && (r.data as { session?: string }).session === parent.ref,
      );
      const parentMark = (markRecord?.data as { mark: string }).mark;
      const parentPrincipal = principalOf("session", parentMark);
      const parentToken = host.issueToken(parentPrincipal, { grant: grant(["call:*"]) });
      const parentClient = await connect({ home: home.path, id: "parent-session", token: parentToken });
      try {
        const child = await parentClient.call(sessionStart, { harness: "h1", prompt: "", visible: { actions: [] } });
        const childTarget = await host.call(sessionMessageTarget, { session: child.session });
        expect(childTarget.canMessage).toBe(false);
        await expect(
          host.call(sessionMessageSend, {
            key: randomUUID(),
            source: childTarget.source,
            messageRev: childTarget.messageRev,
            text: "child attempt",
          }),
        ).rejects.toMatchObject({ name: "CallError", code: "UNAVAILABLE" });
      } finally {
        await parentClient.close();
      }

      expect(control.sent).toHaveLength(0);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("marks ambiguous transport failure as possibly-sent and InputNotSent as not-sent without auto-resending", async () => {
    const home = await tempHome();
    const control = new ControlledHarness("h1");
    const host = createNiwa({ home: home.path });
    host.use(sessions({ harnesses: [{ instance: makeControlHarness("h1"), control }], boxes: openBoxes() }));
    await host.serve();
    try {
      const started = await host.call(sessionStart, { harness: "h1", prompt: "" });

      // 1. Ambiguous transport error -> possibly-sent.
      const t1 = await host.call(sessionMessageTarget, { session: started.session });
      control.sendBehavior = "ambiguous-error";
      const key1 = randomUUID();
      const res1 = await host.call(sessionMessageSend, {
        key: key1,
        source: t1.source,
        messageRev: t1.messageRev,
        text: "uncertain delivery",
      });
      expect(res1.status).toBe("possibly-sent");
      expect(res1.receipt).toBeNull();
      expect(res1.reason).toContain("transport socket reset");
      expect(control.sent).toHaveLength(1);

      // Idempotent retry returns possibly-sent and NEVER auto-resends.
      const retry1 = await host.call(sessionMessageSend, {
        key: key1,
        source: t1.source,
        messageRev: t1.messageRev,
        text: "uncertain delivery",
      });
      expect(retry1).toEqual(res1);
      expect(control.sent).toHaveLength(1);
      expect(await host.call(sessionMessageStatus, { id: res1.id })).toEqual(res1);

      // 2. Explicit NotSent refusal during dispatch -> not-sent.
      const t2 = await host.call(sessionMessageTarget, { session: started.session });
      expect(t2.messageRev).toBeGreaterThan(t1.messageRev);
      control.sendBehavior = "not-sent";
      const key2 = randomUUID();
      const res2 = await host.call(sessionMessageSend, {
        key: key2,
        source: t2.source,
        messageRev: t2.messageRev,
        text: "explicitly unsent",
      });
      expect(res2.status).toBe("not-sent");
      expect(res2.receipt).toBeNull();
      expect(res2.reason).toContain("harness rejected before queue");
      expect(await host.call(sessionMessageStatus, { id: res2.id })).toEqual(res2);

      // Journal carries metadata-only records for both transitions.
      const changed = (await host.records.read({ types: [SessionMessageChanged] })).map((r) => r.data);
      expect(changed).toEqual([
        { requestId: res1.id, status: "possibly-sent" },
        { requestId: res2.id, status: "not-sent" },
      ]);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("enforces owner-only access over socket wire (FORBIDDEN) and validates unknown targets and strict schemas", async () => {
    const home = await tempHome();
    const control = new ControlledHarness("h1");
    const host = createNiwa({ home: home.path });
    host.use(sessions({ harnesses: [{ instance: makeControlHarness("h1"), control }], boxes: openBoxes() }));
    await host.serve();
    try {
      const started = await host.call(sessionStart, { harness: "h1", prompt: "" });
      const ownerTarget = await host.call(sessionMessageTarget, { session: started.session });
      const sent = await host.call(sessionMessageSend, {
        key: randomUUID(),
        source: ownerTarget.source,
        messageRev: ownerTarget.messageRev,
        text: "owner message",
      });
      await eventually(async () => (await host.call(sessionMessageTarget, { session: started.session })).canMessage);
      const freshTarget = await host.call(sessionMessageTarget, { session: started.session });

      // Non-owner client connected over Unix socket (even with call:* grant).
      const nonOwnerToken = host.issueToken(principalOf("client", "observer-app"), { grant: grant(["call:*"]) });
      const client = await connect({ home: home.path, id: "observer-app", token: nonOwnerToken });
      try {
        const nonOwnerTarget = await client.call(sessionMessageTarget, { session: started.session });
        expect(nonOwnerTarget.canMessage).toBe(false);

        let sendErr: unknown;
        try {
          await client.call(sessionMessageSend, {
            key: randomUUID(),
            source: freshTarget.source,
            messageRev: freshTarget.messageRev,
            text: "unauthorized send",
          });
        } catch (error) {
          sendErr = error;
        }
        expect(sendErr).toBeInstanceOf(CallError);
        expect((sendErr as CallError).details).toMatchObject({ code: "FORBIDDEN", retryable: false });

        let statusErr: unknown;
        try {
          await client.call(sessionMessageStatus, { id: sent.id });
        } catch (error) {
          statusErr = error;
        }
        expect(statusErr).toBeInstanceOf(CallError);
        expect((statusErr as CallError).details).toMatchObject({ code: "FORBIDDEN", retryable: false });
      } finally {
        await client.close();
      }

      // Unknown session & non-sessions target ID (e.g. Continuity Source.id) return NOT_FOUND.
      await expect(host.call(sessionMessageTarget, { session: "s-missing" })).rejects.toMatchObject({
        name: "CallError",
        code: "NOT_FOUND",
      });
      await expect(
        host.call(sessionMessageSend, {
          key: randomUUID(),
          source: "continuity-source-local-id",
          messageRev: 1,
          text: "wrong target format",
        }),
      ).rejects.toMatchObject({
        name: "CallError",
        code: "NOT_FOUND",
      });

      // Strict schemas reject extra keys, whitespace-only text, and non-UUID keys.
      await expect(
        host.call(actionName("session.message.target"), { session: started.session, extra: true }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        host.call(actionName("session.message.send"), {
          key: "not-a-uuid",
          source: freshTarget.source,
          messageRev: freshTarget.messageRev,
          text: "hello",
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        host.call(actionName("session.message.send"), {
          key: randomUUID(),
          source: freshTarget.source,
          messageRev: freshTarget.messageRev,
          text: "   ",
        }),
      ).rejects.toBeInstanceOf(ValidationError);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("persists idempotency and status across host restart while invalidating prior live incarnation targets", async () => {
    const home = await tempHome();
    const control1 = new ControlledHarness("h1");
    const host1 = createNiwa({ home: home.path });
    host1.use(sessions({ harnesses: [{ instance: makeControlHarness("h1"), control: control1 }], boxes: openBoxes() }));
    await host1.serve();
    let startedId = "";
    let oldSource = "";
    let oldRev = 1;
    const key = randomUUID();
    let sentId = "";
    try {
      const started = await host1.call(sessionStart, { harness: "h1", prompt: "" });
      startedId = started.session;
      const target = await host1.call(sessionMessageTarget, { session: startedId });
      oldSource = target.source;
      oldRev = target.messageRev;
      const sent = await host1.call(sessionMessageSend, {
        key,
        source: oldSource,
        messageRev: oldRev,
        text: "before restart",
      });
      sentId = sent.id;
      expect(sent.status).toBe("accepted");
    } finally {
      await host1.close();
    }

    // Restart host against same home: status & idempotent retry survive, but old live target is invalid.
    const control2 = new ControlledHarness("h1");
    const host2 = createNiwa({ home: home.path });
    host2.use(sessions({ harnesses: [{ instance: makeControlHarness("h1"), control: control2 }], boxes: openBoxes() }));
    await host2.serve();
    try {
      const status = await host2.call(sessionMessageStatus, { id: sentId });
      expect(status.status).toBe("accepted");
      expect(status.id).toBe(sentId);

      // Idempotent retry with same key returns stored receipt without calling harness.
      const retry = await host2.call(sessionMessageSend, {
        key,
        source: oldSource,
        messageRev: oldRev,
        text: "before restart",
      });
      expect(retry).toEqual(status);
      expect(control2.sent).toHaveLength(0);

      // New send with pre-restart target fails with UNAVAILABLE (no cold resume, incarnation invalidated).
      const targetAfterRestart = await host2.call(sessionMessageTarget, { session: startedId });
      expect(targetAfterRestart.canMessage).toBe(false);
      expect(targetAfterRestart.source).not.toBe(oldSource);
      await expect(
        host2.call(sessionMessageSend, {
          key: randomUUID(),
          source: oldSource,
          messageRev: targetAfterRestart.messageRev,
          text: "after restart with stale source",
        }),
      ).rejects.toMatchObject({ name: "CallError", code: "UNAVAILABLE" });
      expect(control2.sent).toHaveLength(0);
      expect(control2.resumed).toHaveLength(0);
      // Verify niwa.describe exposes JSON schemas for all three session.message.* actions.
      const described = await host2.describe();
      const names = new Set(described.actions.map((a) => String(a.name)));
      expect(names.has("session.message.target")).toBe(true);
      expect(names.has("session.message.send")).toBe(true);
      expect(names.has("session.message.status")).toBe(true);
      expect(described.types.some((t) => String(t.name) === "session.message.changed")).toBe(true);
    } finally {
      await host2.close();
      await home.cleanup();
    }
  });
});
