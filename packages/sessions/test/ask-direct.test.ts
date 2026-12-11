// Direct turn-bound structured JSON answers (`session.ask` + `submit-answer`) on a harness
// without native structured output.
//
// Non-native `session.ask` must NOT write any `@niwa-labs/requests` records: it registers an
// in-memory turn-bound slot, delivers the prompt directly through the session send pipeline,
// validates caller identity and Zod schema on `submit-answer`, and cleans up cleanly on turn
// completion/failure, interrupt, abort, session end, or host dispose.

import { afterEach, expect, test } from "bun:test";

import { actionName, grant, owner, principalOf } from "@niwa-labs/core";
import type { ActionName, Token } from "@niwa-labs/core";
import { harnessId, harnessKind, machineId, sessionId } from "@niwa-labs/harness";
import type {
  AskAnswer,
  AskOptions,
  DeliveryReceipt,
  Harness,
  LifeEvent,
  PromptAttachment,
  ResumeOptions,
  SendOptions,
  SessionControl,
  SessionId,
  SessionState,
  StartOptions,
  StartedSession,
} from "@niwa-labs/harness";
import { connect, connectAsOwner, createNiwa, eventually, requests, tempHome, token } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import { PendingTurnAsks, SUBMIT_ANSWER_ACTION, sessionOpenQuestions, sessions } from "../src/index.ts";
import { z } from "zod";

const HARNESS = "plain-harness";

/** A control side without structured output that tracks delivered messages and pushes life events per session. */
class PlainControl implements SessionControl {
  readonly starts: StartOptions[] = [];
  readonly resumes: Array<{ session: string; options: ResumeOptions | undefined }> = [];
  readonly closes: string[] = [];
  readonly sent: Array<{ session: string; message: string; options: SendOptions | undefined }> = [];
  readonly interrupted: string[] = [];
  nextReceipt?: DeliveryReceipt;
  private counter = 0;
  private readonly turns = new Map<string, number>();
  private readonly states = new Map<string, SessionState>();
  private readonly lifeQueues = new Map<string, LifeEvent[]>();
  private readonly lifeWakes = new Map<string, () => void>();
  private readonly lifeEnded = new Set<string>();

  async start(options: StartOptions): Promise<StartedSession> {
    this.starts.push(options);
    this.counter += 1;
    const native = `session-${this.counter}`;
    this.states.set(native, "idle");
    return { session: sessionId(harnessId(HARNESS), native) };
  }

  async resume(id: SessionId, options?: ResumeOptions): Promise<void> {
    this.resumes.push({ session: id.native, options });
    this.states.set(id.native, "idle");
    this.turns.set(id.native, 0);
  }

  async close(id: SessionId): Promise<void> {
    this.closes.push(id.native);
    this.states.set(id.native, "unknown");
  }

  setState(native: string, state: SessionState): void {
    this.states.set(native, state);
  }

  async send(id: SessionId, message: string, options?: SendOptions): Promise<DeliveryReceipt> {
    this.sent.push({ session: id.native, message, options });
    if (this.nextReceipt !== undefined) {
      const receipt = this.nextReceipt;
      this.nextReceipt = undefined;
      return receipt;
    }
    const turn = (this.turns.get(id.native) ?? 0) + 1;
    this.turns.set(id.native, turn);
    return { status: "started", turn };
  }

  async interrupt(id: SessionId): Promise<void> {
    this.interrupted.push(id.native);
  }

  async ask<T>(id: SessionId, _options: AskOptions<T>): Promise<AskAnswer<T>> {
    throw new Error(`asked natively: ${id.native}`);
  }

  async *life(id: SessionId): AsyncIterable<LifeEvent> {
    const native = id.native;
    for (;;) {
      const queue = this.lifeQueues.get(native);
      const next = queue?.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.lifeEnded.has(native)) return;
      await new Promise<void>((resolve) => {
        this.lifeWakes.set(native, resolve);
      });
    }
  }

  pushLife(native: string, event: LifeEvent): void {
    const queue = this.lifeQueues.get(native) ?? [];
    queue.push(event);
    this.lifeQueues.set(native, queue);
    this.lifeWakes.get(native)?.();
  }

  endLife(native: string): void {
    this.lifeEnded.add(native);
    this.lifeWakes.get(native)?.();
  }

  async dispose(): Promise<void> {
    for (const native of [...this.lifeWakes.keys()]) {
      this.endLife(native);
    }
  }

  async state(id: SessionId): Promise<SessionState> {
    return this.states.get(id.native) ?? "idle";
  }
}

const installation: Harness = {
  id: harnessId(HARNESS),
  kind: harnessKind("plain-kind"),
  machine: machineId("machine-1"),
  home: "/tmp/plain-home",
  sides: {
    control: {
      start: true,
      resume: true,
      send: true,
      interrupt: true,
      ask: true,
      structuredOutput: false,
      launch: { model: false, effort: [], modes: [] },
      tools: { niwaOnly: true, allow: true },
    },
  },
};

const SCHEMA = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };
const COUNT_SCHEMA = { type: "object", properties: { count: { type: "integer" } }, required: ["count"] };

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {});
});

const call = <O>(niwa: Host, name: string, input: unknown): Promise<O> => niwa.call(name as ActionName, input) as Promise<O>;

function extractQuestionId(message: string): string {
  const match = /Question id: (\S+)/.exec(message);
  if (match?.[1] === undefined) throw new Error(`no question id found in prompt:\n${message}`);
  return match[1];
}

async function served(options?: { attachments?: { image: boolean; file: boolean } }) {
  const home = await tempHome();
  const control = new PlainControl();
  const niwa = createNiwa({ home: home.path });
  const harnessInstance: Harness =
    options?.attachments === undefined
      ? installation
      : {
          ...installation,
          sides: {
            control: {
              ...installation.sides.control!,
              attachments: options.attachments,
            },
          },
        };
  const sessionsPlugin = sessions({
    harnesses: [{ instance: harnessInstance, control }],
    niwaMcp: { command: "niwa", args: ["mcp"] },
  });
  niwa.use(requests({ bind: sessionsPlugin.bind(() => owner) }));
  niwa.use(sessionsPlugin);
  await niwa.serve();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await niwa.close();
    await home.cleanup();
  };
  cleanups.push(close);

  const startSession = async () => {
    const idx = control.starts.length;
    const started = await call<{ session: string; ref: string }>(niwa, "session.start", {
      harness: HARNESS,
      prompt: "init",
      visible: { actions: ["submit-answer"] },
    });
    const env = control.starts[idx]?.servers?.[0]?.env;
    const secret = env?.NIWA_ID;
    const mark = env?.NIWA_SESSION_MARK;
    if (secret === undefined || mark === undefined) throw new Error("session MCP credentials missing");
    const client = await connect({ home: home.path, token: token(secret) });
    cleanups.push(() => client.close());
    return { ...started, native: started.ref.split(" ")[1] ?? "", mark, client };
  };

  return { niwa, home: home.path, control, startSession, close };
}

test("valid answer resolves with zero request.created records written and JSON-text fallback works", async () => {
  const { niwa, control, startSession } = await served();
  const s = await startSession();

  const asked = call<{ value: unknown }>(niwa, "session.ask", {
    session: s.session,
    prompt: { sections: [{ id: "q", tier: "volatile", text: "say ok" }] },
    schema: SCHEMA,
  });
  void asked.catch(() => {});

  await eventually(() => control.sent.length === 1);
  const delivered = control.sent[0]!;
  expect(delivered.message).toContain("say ok");
  expect(delivered.message).toContain(SUBMIT_ANSWER_ACTION);
  const id = extractQuestionId(delivered.message);

  // Zero request.created records were written to the journal.
  expect(await niwa.records.read({ types: ["request.created"] })).toHaveLength(0);

  // `session.open-questions` exposes the active slot from memory.
  expect(await s.client.call(sessionOpenQuestions, { mark: s.mark })).toEqual({
    questions: [{ request: id, schema: SCHEMA }],
  });

  // Submitting as JSON text succeeds and resolves the waiting ask.
  expect(await s.client.call(actionName(SUBMIT_ANSWER_ACTION), { question: id, value: '{"answer":"ok"}' })).toEqual({
    accepted: true,
  });
  expect(await asked).toEqual({ value: { answer: "ok" } });

  // Slot is cleaned up and still zero request.created records exist.
  expect(await s.client.call(sessionOpenQuestions, { mark: s.mark })).toEqual({ questions: [] });
  expect(await niwa.records.read({ types: ["request.created", "request.answered"] })).toHaveLength(0);
});

test("invalid schema payload is rejected with clear errors without burning the turn slot", async () => {
  const { niwa, control, startSession } = await served();
  const s = await startSession();

  const asked = call<{ value: unknown }>(niwa, "session.ask", {
    session: s.session,
    prompt: "give answer",
    schema: SCHEMA,
  });
  void asked.catch(() => {});

  await eventually(() => control.sent.length === 1);
  const id = extractQuestionId(control.sent[0]!.message);

  // Wrong field type rejected without burning the slot.
  await expect(s.client.call(actionName(SUBMIT_ANSWER_ACTION), { question: id, value: { answer: 7 } })).rejects.toThrow(
    /not valid/,
  );
  // Plain non-JSON string rejected without burning the slot.
  await expect(s.client.call(actionName(SUBMIT_ANSWER_ACTION), { question: id, value: "not-an-object" })).rejects.toThrow(
    /not valid/,
  );
  // Invalid JSON text reports both direct and JSON-parsed failures without burning the slot.
  await expect(s.client.call(actionName(SUBMIT_ANSWER_ACTION), { question: id, value: '{"answer":42}' })).rejects.toThrow(
    /read as the JSON it holds/,
  );

  // Slot is still open for retry within the same turn.
  expect(await s.client.call(sessionOpenQuestions, { mark: s.mark })).toEqual({
    questions: [{ request: id, schema: SCHEMA }],
  });

  // Valid retry resolves cleanly.
  expect(await s.client.call(actionName(SUBMIT_ANSWER_ACTION), { question: id, value: { answer: "fixed" } })).toEqual({
    accepted: true,
  });
  expect(await asked).toEqual({ value: { answer: "fixed" } });
});

test("wrong-session caller and non-session clients are rejected without burning the owning session slot", async () => {
  const { niwa, home, control, startSession } = await served();
  const s1 = await startSession();
  const s2 = await startSession();

  const runToken: Token = niwa.issueToken(principalOf("run", "run-intruder"), { grant: grant([SUBMIT_ANSWER_ACTION]) });
  const runClient = await connect({ home, token: runToken });
  cleanups.push(() => runClient.close());

  const asked = call<{ value: unknown }>(niwa, "session.ask", {
    session: s1.session,
    prompt: "secret question for s1",
    schema: SCHEMA,
  });
  void asked.catch(() => {});

  await eventually(() => control.sent.length === 1);
  const id = extractQuestionId(control.sent[0]!.message);

  // Session 2 cannot answer session 1's question (even with a valid payload).
  await expect(
    s2.client.call(actionName(SUBMIT_ANSWER_ACTION), { question: id, value: { answer: "hijacked" } }),
  ).rejects.toThrow(/only the owning session/);

  // A run principal cannot answer a session's question either.
  await expect(
    runClient.call(actionName(SUBMIT_ANSWER_ACTION), { question: id, value: { answer: "hijacked-by-run" } }),
  ).rejects.toThrow(/only the owning session/);

  // Session 1's slot is still intact and accepts the real answer.
  expect(await s1.client.call(actionName(SUBMIT_ANSWER_ACTION), { question: id, value: { answer: "genuine" } })).toEqual({
    accepted: true,
  });
  expect(await asked).toEqual({ value: { answer: "genuine" } });
});

test("duplicate, stale, and unknown answers are rejected cleanly", async () => {
  const { niwa, control, startSession } = await served();
  const s = await startSession();

  // Unknown id rejected cleanly.
  await expect(
    s.client.call(actionName(SUBMIT_ANSWER_ACTION), { question: "ask-does-not-exist", value: { answer: "x" } }),
  ).rejects.toThrow(/does not exist/);

  const asked = call<{ value: unknown }>(niwa, "session.ask", {
    session: s.session,
    prompt: "once only",
    schema: SCHEMA,
  });
  void asked.catch(() => {});

  await eventually(() => control.sent.length === 1);
  const id = extractQuestionId(control.sent[0]!.message);

  expect(await s.client.call(actionName(SUBMIT_ANSWER_ACTION), { question: id, value: { answer: "first" } })).toEqual({
    accepted: true,
  });
  expect(await asked).toEqual({ value: { answer: "first" } });

  // Duplicate submission (different or identical payload) rejected as already answered.
  await expect(
    s.client.call(actionName(SUBMIT_ANSWER_ACTION), { question: id, value: { answer: "second" } }),
  ).rejects.toThrow(/already answered/);
  await expect(
    s.client.call(actionName(SUBMIT_ANSWER_ACTION), { question: id, value: { answer: "first" } }),
  ).rejects.toThrow(/already answered/);
});

test("turn end cleans up slot and rejects waiter cleanly, while an unrelated turn end leaves it open", async () => {
  const { niwa, control, startSession } = await served();
  const s = await startSession();

  // Send an earlier unrelated turn (turn 1) before the ask (turn 2).
  await call(niwa, "session.send", { session: s.session, message: "warmup" });

  const asked = call<{ value: unknown }>(niwa, "session.ask", {
    session: s.session,
    prompt: "answer before turn 2 ends",
    schema: SCHEMA,
  });
  void asked.catch(() => {});

  await eventually(() => control.sent.length === 2);
  const id = extractQuestionId(control.sent[1]!.message);

  // Turn 1 ending must NOT reject turn 2's pending slot.
  control.pushLife(s.native, { kind: "turn-ended", turn: 1, outcome: "completed" });
  await Bun.sleep(50);
  expect(await s.client.call(sessionOpenQuestions, { mark: s.mark })).toEqual({
    questions: [{ request: id, schema: SCHEMA }],
  });

  // Turn 2 ending without submit-answer cleans up the slot and rejects the waiter cleanly.
  control.pushLife(s.native, { kind: "turn-ended", turn: 2, outcome: "completed" });
  await expect(asked).rejects.toThrow(/turn 2.*ended.*without submitting a valid answer/);

  // Slot is gone and late submit-answer is rejected as stale.
  expect(await s.client.call(sessionOpenQuestions, { mark: s.mark })).toEqual({ questions: [] });
  await expect(
    s.client.call(actionName(SUBMIT_ANSWER_ACTION), { question: id, value: { answer: "too late" } }),
  ).rejects.toThrow(/already closed/);
});

test("abort signal, session interrupt, session end, and host dispose clean up pending slots cleanly", async () => {
  // 1. Caller AbortSignal aborts wait cleanly.
  {
    const { home, control, startSession } = await served();
    const s = await startSession();
    const ownerClient = await connectAsOwner(home);
    cleanups.push(() => ownerClient.close());
    const controller = new AbortController();

    const asked = ownerClient.call(
      actionName("session.ask"),
      { session: s.session, prompt: "will abort", schema: SCHEMA },
      { signal: controller.signal },
    );
    void asked.catch(() => {});
    await eventually(() => control.sent.length === 1);
    const id = extractQuestionId(control.sent[0]!.message);

    controller.abort("caller gave up");
    await expect(asked).rejects.toThrow();
    await eventually(async () => (await s.client.call(sessionOpenQuestions, { mark: s.mark })).questions.length === 0);
    await expect(
      s.client.call(actionName(SUBMIT_ANSWER_ACTION), { question: id, value: { answer: "late" } }),
    ).rejects.toThrow(/already closed/);
  }

  // 2. session.interrupt cleans up slot and rejects waiter cleanly.
  {
    const { niwa, control, startSession } = await served();
    const s = await startSession();

    const asked = call(niwa, "session.ask", { session: s.session, prompt: "will interrupt", schema: SCHEMA });
    void asked.catch(() => {});
    await eventually(() => control.sent.length === 1);
    const id = extractQuestionId(control.sent[0]!.message);

    await call(niwa, "session.interrupt", { session: s.session });
    await expect(asked).rejects.toThrow(/was interrupted/);
    expect(await s.client.call(sessionOpenQuestions, { mark: s.mark })).toEqual({ questions: [] });
    await expect(
      s.client.call(actionName(SUBMIT_ANSWER_ACTION), { question: id, value: { answer: "late" } }),
    ).rejects.toThrow(/already closed/);
  }

  // 3. session.end cleans up slot and rejects waiter cleanly.
  {
    const { niwa, control, startSession } = await served();
    const s = await startSession();

    const asked = call(niwa, "session.ask", { session: s.session, prompt: "will end", schema: SCHEMA });
    void asked.catch(() => {});
    await eventually(() => control.sent.length === 1);
    const id = extractQuestionId(control.sent[0]!.message);

    await call(niwa, "session.end", { session: s.session, reason: "done" });
    await expect(asked).rejects.toThrow(/ended before submitting an answer/);
    await expect(
      s.client.call(actionName(SUBMIT_ANSWER_ACTION), { question: id, value: { answer: "late" } }),
    ).rejects.toThrow();
  }

  // 4. Host dispose rejects active waiter cleanly without hanging.
  {
    const { niwa, control, startSession, close } = await served();
    const s = await startSession();

    const asked = call(niwa, "session.ask", { session: s.session, prompt: "host stopping", schema: SCHEMA });
    void asked.catch(() => {});
    await eventually(() => control.sent.length === 1);

    await close();
    await expect(asked).rejects.toThrow(/stopping|closed|detached/i);
  }
});

test("concurrent asks on two distinct sessions stay completely isolated", async () => {
  const { niwa, control, startSession } = await served();
  const s1 = await startSession();
  const s2 = await startSession();

  const ask1 = call<{ value: unknown }>(niwa, "session.ask", {
    session: s1.session,
    prompt: "question for s1",
    schema: SCHEMA,
  });
  const ask2 = call<{ value: unknown }>(niwa, "session.ask", {
    session: s2.session,
    prompt: "question for s2",
    schema: COUNT_SCHEMA,
  });
  void ask1.catch(() => {});
  void ask2.catch(() => {});

  await eventually(() => control.sent.length === 2);
  const msg1 = control.sent.find((entry) => entry.session === s1.native);
  const msg2 = control.sent.find((entry) => entry.session === s2.native);
  expect(msg1).toBeDefined();
  expect(msg2).toBeDefined();

  const id1 = extractQuestionId(msg1!.message);
  const id2 = extractQuestionId(msg2!.message);
  expect(id1).not.toBe(id2);

  // Each session sees only its own open question and schema.
  expect(await s1.client.call(sessionOpenQuestions, { mark: s1.mark })).toEqual({
    questions: [{ request: id1, schema: SCHEMA }],
  });
  expect(await s2.client.call(sessionOpenQuestions, { mark: s2.mark })).toEqual({
    questions: [{ request: id2, schema: COUNT_SCHEMA }],
  });

  // Cross-session answers are refused without burning either slot.
  await expect(s1.client.call(actionName(SUBMIT_ANSWER_ACTION), { question: id2, value: { count: 3 } })).rejects.toThrow(
    /only the owning session/,
  );
  await expect(
    s2.client.call(actionName(SUBMIT_ANSWER_ACTION), { question: id1, value: { answer: "x" } }),
  ).rejects.toThrow(/only the owning session/);

  // Answer session 2 first; session 1 remains open and unaffected.
  expect(await s2.client.call(actionName(SUBMIT_ANSWER_ACTION), { question: id2, value: { count: 42 } })).toEqual({
    accepted: true,
  });
  expect(await ask2).toEqual({ value: { count: 42 } });
  expect(await s1.client.call(sessionOpenQuestions, { mark: s1.mark })).toEqual({
    questions: [{ request: id1, schema: SCHEMA }],
  });

  // Answer session 1; both resolve cleanly with zero request.created records.
  expect(await s1.client.call(actionName(SUBMIT_ANSWER_ACTION), { question: id1, value: { answer: "from-s1" } })).toEqual({
    accepted: true,
  });
  expect(await ask1).toEqual({ value: { answer: "from-s1" } });
  expect(await niwa.records.read({ types: ["request.created"] })).toHaveLength(0);
});

test("handled receipt rejects immediately without hanging and leaves no open slot", async () => {
  const { niwa, control, startSession } = await served();
  const s = await startSession();
  control.nextReceipt = { status: "handled" };

  await expect(
    call(niwa, "session.ask", {
      session: s.session,
      prompt: "handled without turn",
      schema: SCHEMA,
    }),
  ).rejects.toThrow(/handled the prompt without starting a turn/);

  expect(await s.client.call(sessionOpenQuestions, { mark: s.mark })).toEqual({ questions: [] });
});

test("queued receipt without a turn number binds to the next turn-started and cleans up on turn-ended", async () => {
  const { niwa, control, startSession } = await served();
  const s = await startSession();

  // Start an unrelated turn 1, then queue the non-native ask with no turn number.
  await call(niwa, "session.send", { session: s.session, message: "earlier turn" });
  control.pushLife(s.native, { kind: "turn-started", turn: 1 });
  control.nextReceipt = { status: "queued" };

  const asked = call<{ value: unknown }>(niwa, "session.ask", {
    session: s.session,
    prompt: "queued structured ask",
    schema: SCHEMA,
  });
  void asked.catch(() => {});

  await eventually(() => control.sent.length === 2);
  const id = extractQuestionId(control.sent[1]!.message);

  // Turn 1 ending must NOT fail the queued ask before its own turn starts.
  control.pushLife(s.native, { kind: "turn-ended", turn: 1, outcome: "completed" });
  await Bun.sleep(50);
  expect(await s.client.call(sessionOpenQuestions, { mark: s.mark })).toEqual({
    questions: [{ request: id, schema: SCHEMA }],
  });

  // Turn 2 starts -> binds the queued slot; turn 2 ends unanswered -> rejects cleanly.
  control.pushLife(s.native, { kind: "turn-started", turn: 2 });
  control.pushLife(s.native, { kind: "turn-ended", turn: 2, outcome: "completed" });
  await expect(asked).rejects.toThrow(/turn 2.*ended.*without submitting a valid answer/);
  expect(await s.client.call(sessionOpenQuestions, { mark: s.mark })).toEqual({ questions: [] });
  await expect(
    s.client.call(actionName(SUBMIT_ANSWER_ACTION), { question: id, value: { answer: "too late" } }),
  ).rejects.toThrow(/already closed/);
});

test("scoped failSession only rejects slots registered before the stream cutoff", async () => {
  const pending = new PendingTurnAsks();
  const ref = `${HARNESS} session-1` as never;
  const schema = z.object({ answer: z.string() });

  const oldSlot = pending.register({ session: ref, schema, jsonSchema: SCHEMA });
  void oldSlot.promise.catch(() => {});
  const cutoff = pending.currentSeq();

  const freshSlot = pending.register({ session: ref, schema, jsonSchema: SCHEMA });
  pending.failSession(ref, "old process detached", { maxSeq: cutoff });

  await expect(oldSlot.promise).rejects.toThrow(/old process detached/);
  expect(pending.openFor(ref)).toEqual([{ request: freshSlot.id, schema: SCHEMA }]);
  expect(
    pending.submit({
      question: freshSlot.id,
      value: { answer: "still alive" },
      caller: { kind: "host" },
      sessionOfMark: () => undefined,
    }),
  ).toEqual({ accepted: true });
  expect(await freshSlot.promise).toEqual({ answer: "still alive" });
  expect(pending.size).toBe(0);
});

test("turn-started firing before send() returns an unnumbered queued receipt binds immediately to snapshot + 1", async () => {
  const pending = new PendingTurnAsks();
  const ref = `${HARNESS} session-race` as never;
  const schema = z.object({ answer: z.string() });

  // Turn 1 already started earlier in this session.
  pending.noteTurnStarted(ref, 1);

  // Register slot while snapshot is 1 (send() is now in flight).
  const slot = pending.register({ session: ref, schema, jsonSchema: SCHEMA });
  void slot.promise.catch(() => {});

  // Harness emits turn-started(2) BEFORE send() returns its unnumbered { status: "queued" } receipt!
  pending.noteTurnStarted(ref, 2);
  slot.markDelivered({ status: "queued" });

  // Turn 1 ending must NOT fail the slot bound to turn 2.
  pending.failTurn(ref, 1, "completed");
  expect(pending.size).toBe(1);

  // Turn 2 ending unanswered MUST reject the slot cleanly (proving it bound to snapshot + 1 = 2).
  pending.failTurn(ref, 2, "completed");
  await expect(slot.promise).rejects.toThrow(/turn 2.*ended.*without submitting a valid answer/);
  expect(pending.size).toBe(0);
});

test("unnumbered queued receipt after host restart binds to the exact started turn (e.g. turn 6), not turn 1", async () => {
  // Fresh PendingTurnAsks after host restart (no prior turn starts recorded in memory).
  const pending = new PendingTurnAsks();
  const ref = `${HARNESS} session-restarted` as never;
  const schema = z.object({ answer: z.string() });

  const slot = pending.register({ session: ref, schema, jsonSchema: SCHEMA });
  void slot.promise.catch(() => {});

  // Cold resume starts turn 6 BEFORE send() returns an unnumbered { status: "queued" } receipt.
  pending.noteTurnStarted(ref, 6);
  slot.markDelivered({ status: "queued" });

  // Turn 1 ending must NOT affect the slot bound to turn 6.
  pending.failTurn(ref, 1, "completed");
  expect(pending.size).toBe(1);

  // Turn 6 ending unanswered MUST reject the slot cleanly instead of hanging.
  pending.failTurn(ref, 6, "completed");
  await expect(slot.promise).rejects.toThrow(/turn 6.*ended.*without submitting a valid answer/);
  expect(pending.size).toBe(0);
});

test("session.ask on a non-native session started without visible upgrades MCP and grant on demand", async () => {
  const { niwa, home, control } = await served();
  const started = await call<{ session: string; ref: string }>(niwa, "session.start", {
    harness: HARNESS,
    prompt: "init",
  });
  expect(control.starts[0]?.servers).toBeUndefined();
  expect(control.starts[0]?.visible?.actions).toEqual([]);

  const asked = call<{ value: unknown }>(niwa, "session.ask", {
    session: started.session,
    prompt: "return structured ok",
    schema: SCHEMA,
  });
  void asked.catch(() => {});

  await eventually(() => control.sent.length === 1);
  expect(control.closes).toEqual(["session-1"]);
  expect(control.resumes).toHaveLength(1);
  const resumed = control.resumes[0]?.options;
  expect(resumed?.visible?.actions).toEqual([SUBMIT_ANSWER_ACTION]);
  expect(resumed?.servers?.[0]?.tools).toEqual(["submit_answer"]);
  const env = resumed?.servers?.[0]?.env;
  expect(env?.NIWA_VISIBLE).toBe(SUBMIT_ANSWER_ACTION);
  const secret = env?.NIWA_ID;
  const mark = env?.NIWA_SESSION_MARK;
  expect(secret).toBeTruthy();
  expect(mark).toBeTruthy();

  const id = extractQuestionId(control.sent[0]!.message);
  const sessionClient = await connect({ home, token: token(secret!) });
  cleanups.push(() => sessionClient.close());
  expect(await sessionClient.call(sessionOpenQuestions, { mark: mark! })).toEqual({
    questions: [{ request: id, schema: SCHEMA }],
  });
  expect(
    await sessionClient.call(actionName(SUBMIT_ANSWER_ACTION), { question: id, value: { answer: "upgraded" } }),
  ).toEqual({ accepted: true });
  expect(await asked).toEqual({ value: { answer: "upgraded" } });

  // A second session.ask reuses the already-upgraded session without closing or re-resuming.
  const second = call<{ value: unknown }>(niwa, "session.ask", {
    session: started.session,
    prompt: "second ask",
    schema: SCHEMA,
  });
  void second.catch(() => {});
  await eventually(() => control.sent.length === 2);
  expect(control.closes).toHaveLength(1);
  expect(control.resumes).toHaveLength(1);
  const id2 = extractQuestionId(control.sent[1]!.message);
  expect(
    await sessionClient.call(actionName(SUBMIT_ANSWER_ACTION), { question: id2, value: { answer: "warm" } }),
  ).toEqual({ accepted: true });
  expect(await second).toEqual({ value: { answer: "warm" } });
});

test("session.ask upgrade preserves launch tool rules and waits for a running turn before reattaching", async () => {
  const { niwa, home, control } = await served();
  const started = await call<{ session: string; ref: string }>(niwa, "session.start", {
    harness: HARNESS,
    prompt: "init",
    visible: { actions: ["tool:Read"] },
  });
  const native = started.ref.split(" ")[1]!;
  expect(control.starts[0]?.servers).toBeUndefined();
  expect(control.starts[0]?.tools).toEqual({ allow: ["Read"] });

  // Simulate an active turn running when session.ask arrives.
  control.setState(native, "running");
  const asked = call<{ value: unknown }>(niwa, "session.ask", {
    session: started.session,
    prompt: "answer after turn 1",
    schema: SCHEMA,
  });
  void asked.catch(() => {});

  // Must not kill the running turn immediately.
  await Bun.sleep(60);
  expect(control.closes).toHaveLength(0);
  expect(control.resumes).toHaveLength(0);

  // Once turn 1 settles to idle, session.ask reattaches with submit-answer AND preserved tool:Read.
  control.setState(native, "idle");
  control.pushLife(native, { kind: "turn-ended", turn: 1, outcome: "completed" });

  await eventually(() => control.sent.length === 1);
  expect(control.closes).toEqual([native]);
  expect(control.resumes).toHaveLength(1);
  expect(control.resumes[0]?.options?.tools).toEqual({ allow: ["Read"] });
  expect(control.resumes[0]?.options?.visible?.actions).toEqual([SUBMIT_ANSWER_ACTION]);

  const secret = control.resumes[0]?.options?.servers?.[0]?.env.NIWA_ID;
  const sessionClient = await connect({ home, token: token(secret!) });
  cleanups.push(() => sessionClient.close());
  const id = extractQuestionId(control.sent[0]!.message);
  expect(
    await sessionClient.call(actionName(SUBMIT_ANSWER_ACTION), { question: id, value: { answer: "preserved" } }),
  ).toEqual({ accepted: true });
  expect(await asked).toEqual({ value: { answer: "preserved" } });
});

test("cold resume by a limited run preserves submit-answer on a non-native session", async () => {
  const { niwa, home, control } = await served();
  const runToken = niwa.issueToken(principalOf("run", "run-limited"), {
    grant: grant(["call:session.start", "call:session.ask", "call:session.send", "call:session.resume"]),
  });
  const runClient = await connect({ home, token: runToken });
  cleanups.push(() => runClient.close());

  const started = await runClient.call<{ harness: string; prompt: string; visible: { actions: string[] } }, { session: string; ref: string }>(
    actionName("session.start"),
    { harness: HARNESS, prompt: "", visible: { actions: [SUBMIT_ANSWER_ACTION] } },
  );
  const native = started.ref.split(" ")[1]!;
  expect(control.starts[0]?.visible?.actions).toEqual([SUBMIT_ANSWER_ACTION]);

  // Simulate process detach -> cold resume by the same limited run.
  await control.close(sessionId(harnessId(HARNESS), native));
  const asked = runClient.call<unknown, { value: unknown }>(actionName("session.ask"), {
    session: started.session,
    prompt: "after cold resume",
    schema: SCHEMA,
  });
  void asked.catch(() => {});

  await eventually(() => control.sent.length === 1);
  expect(control.resumes).toHaveLength(1);
  expect(control.resumes[0]?.options?.visible?.actions).toEqual([SUBMIT_ANSWER_ACTION]);
  expect(control.resumes[0]?.options?.servers?.[0]?.env.NIWA_VISIBLE).toBe(SUBMIT_ANSWER_ACTION);

  const secret = control.resumes[0]?.options?.servers?.[0]?.env.NIWA_ID;
  const sessionClient = await connect({ home, token: token(secret!) });
  cleanups.push(() => sessionClient.close());
  const id = extractQuestionId(control.sent[0]!.message);
  expect(
    await sessionClient.call(actionName(SUBMIT_ANSWER_ACTION), { question: id, value: { answer: "resumed-run" } }),
  ).toEqual({ accepted: true });
  expect(await asked).toEqual({ value: { answer: "resumed-run" } });
});

test("non-native session.ask delivers resolved artifact image attachments on turn 1 and omits them on schema retries", async () => {
  const { niwa, home, control } = await served({ attachments: { image: true, file: false } });
  const runToken = niwa.issueToken(principalOf("run", "run-vision"), {
    grant: grant(["call:session.start", "call:session.ask", "call:session.send"]),
  });
  const runClient = await connect({ home, token: runToken });
  cleanups.push(() => runClient.close());

  const started = await runClient.call<{ harness: string; prompt: string; visible: { actions: string[] } }, { session: string; ref: string }>(
    actionName("session.start"),
    { harness: HARNESS, prompt: "", visible: { actions: [SUBMIT_ANSWER_ACTION] } },
  );
  const env = control.starts[0]?.servers?.[0]?.env;
  const sessionClient = await connect({ home, token: token(env!.NIWA_ID!) });
  cleanups.push(() => sessionClient.close());

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x10, 0x20]);
  const stored = niwa.artifacts.put(pngBytes, "image/png");
  const artifactImage: PromptAttachment = { kind: "image", source: { artifact: stored }, name: "capture.png" };

  // Non-owner run callers still cannot use host filesystem paths.
  await expect(
    runClient.call(actionName("session.ask"), {
      session: started.session,
      prompt: {
        sections: [{ id: "q", tier: "volatile", text: "read host path" }],
        attachments: [{ kind: "image", source: { path: "/etc/hosts" } }],
      },
      schema: SCHEMA,
    }),
  ).rejects.toThrow(/non-owner callers must pass attachments via base64 or artifact/);

  // Unsupported file attachments are refused before sending.
  await expect(
    runClient.call(actionName("session.ask"), {
      session: started.session,
      prompt: {
        sections: [{ id: "q", tier: "volatile", text: "read file" }],
        attachments: [{ kind: "file", source: { base64: "aGk=", mime: "text/plain" } }],
      },
      schema: SCHEMA,
    }),
  ).rejects.toThrow(/does not support control\.ask: attachments \[file\]/);
  expect(control.sent).toHaveLength(0);

  // Supported artifact image resolves to base64 and is delivered on turn 1.
  const asked = runClient.call<unknown, { value: unknown }>(actionName("session.ask"), {
    session: started.session,
    prompt: { sections: [{ id: "q", tier: "volatile", text: "describe capture" }], attachments: [artifactImage] },
    schema: SCHEMA,
  });
  void asked.catch(() => {});

  await eventually(() => control.sent.length === 1);
  expect(control.sent[0]?.options?.attachments).toEqual([
    { kind: "image", source: { base64: pngBytes.toString("base64"), mime: "image/png" }, name: "capture.png" },
  ]);
  const q1 = extractQuestionId(control.sent[0]!.message);

  // Invalid submit-answer retries within the same turn without re-sending the image.
  await expect(sessionClient.call(actionName(SUBMIT_ANSWER_ACTION), { question: q1, value: { answer: 123 } })).rejects.toThrow(/not valid/);
  expect(control.sent).toHaveLength(1);

  expect(await sessionClient.call(actionName(SUBMIT_ANSWER_ACTION), { question: q1, value: { answer: "saw capture" } })).toEqual({
    accepted: true,
  });
  expect(await asked).toEqual({ value: { answer: "saw capture" } });

  // Follow-up plain ask sends no attachments.
  const followUp = runClient.call<unknown, { value: unknown }>(actionName("session.ask"), {
    session: started.session,
    prompt: "plain follow-up",
    schema: SCHEMA,
  });
  void followUp.catch(() => {});

  await eventually(() => control.sent.length === 2);
  expect(control.sent[1]?.options).toBeUndefined();
  const q2 = extractQuestionId(control.sent[1]!.message);
  expect(await sessionClient.call(actionName(SUBMIT_ANSWER_ACTION), { question: q2, value: { answer: "plain" } })).toEqual({
    accepted: true,
  });
  expect(await followUp).toEqual({ value: { answer: "plain" } });
});

test("non-native session.ask refuses attachments when harness does not declare attachment capability", async () => {
  const { niwa, control, startSession } = await served();
  const s = await startSession();
  await expect(
    call(niwa, "session.ask", {
      session: s.session,
      prompt: {
        sections: [{ id: "q", tier: "volatile", text: "describe" }],
        attachments: [{ kind: "image", source: { base64: "AA==", mime: "image/png" } }],
      },
      schema: SCHEMA,
    }),
  ).rejects.toThrow(/does not support control\.ask: attachments \[image\]/);
  expect(control.sent).toHaveLength(0);
});
