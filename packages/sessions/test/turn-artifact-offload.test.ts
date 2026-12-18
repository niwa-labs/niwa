import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { actionName, OptionIdSchema, owner } from "@niwa-labs/core";
import type { ArtifactRef, Question } from "@niwa-labs/core";
import {
  INSERT_REPORT_ACTION,
  HarnessInstanceRegistry,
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
  HarnessInsert,
  LifeEvent,
  Prompt,
  ReverseHandler,
  ResumeOptions,
  SessionControl,
  SessionId,
  SessionState,
  StartOptions,
  StartedSession,
} from "@niwa-labs/harness";
import { plugin } from "@niwa-labs/plugin";
import { RequestAnswered, RequestCreated } from "@niwa-labs/requests/records";
import { createNiwa, eventually, openBoxes, requests, tempHome } from "@niwa-labs/testing";

import {
  HarnessConfirmed,
  HarnessProposed,
  PermissionRouter,
  SessionReverseAnswered,
  harnessConfirm,
  harnessDiscovery,
  insertPlugin,
  sessionAsk,
  sessionResume,
  sessionSend,
  sessionStart,
  sessionTurnSend,
  sessionTurnWait,
  sessions,
} from "../src/index.ts";
import { SESSION_ENVIRONMENT_CONTEXT } from "../src/records-entry.ts";
import {
  SessionAskStarted,
  SessionInputSending,
  SessionInputSettled,
  SessionStartReserved,
  SessionTurnEnded,
  SessionTurnResult,
  SessionTurnSettled,
} from "../src/records.ts";

const HARNESS = harnessId("turn-artifact-harness");

const promptText = (prompt: Prompt): string => prompt.sections.map((section) => section.text).join("\n");

function makeHarness(id = HARNESS): Harness {
  return {
    id,
    kind: harnessKind("turn-artifact-kind"),
    machine: machineId("turn-artifact-machine"),
    home: "/tmp/turn-artifact-home",
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: true,
        ask: true,
        structuredOutput: true,
        launch: { model: false, effort: [], modes: ["full"] },
      },
    },
  };
}

class TurnControl implements SessionControl {
  readonly starts: StartOptions[] = [];
  readonly resumes: ResumeOptions[] = [];
  readonly messages: string[] = [];
  readonly questions: Prompt[] = [];
  readonly contextChannels?: SessionControl["contextChannels"];
  onSend?: (turn: number, message: string) => void;
  reverseHandler?: ReverseHandler;
  freshSession = false;
  private startsCount = 0;
  turn = 0;
  gone = false;
  private readonly queue: LifeEvent[] = [];
  private wake?: () => void;
  private over = false;
  constructor(
    private readonly id: SessionId,
    contextChannels?: SessionControl["contextChannels"],
  ) {
    this.contextChannels = contextChannels;
  }

  push(event: LifeEvent): void {
    this.queue.push(event);
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  async start(options: StartOptions): Promise<StartedSession> {
    this.starts.push(options);
    this.reverseHandler = options.reverse;
    let id = this.id;
    if (this.freshSession) {
      this.turn = 0;
      this.startsCount += 1;
      id = sessionId(this.id.harness, `${this.id.native}-${String(this.startsCount)}`);
    }
    const text = promptText(options.prompt).trim();
    if (text === "") return { session: id };
    this.turn += 1;
    const turn = this.turn;
    setTimeout(() => {
      this.push({ kind: "turn-started", turn });
      this.push({ kind: "turn-ended", turn, outcome: "completed", answer: "start answer" });
    }, 0);
    return { session: id, first: { status: "started", turn } };
  }

  async resume(_id: SessionId, options: ResumeOptions = {}): Promise<void> {
    this.resumes.push(options);
    if (options.reverse !== undefined) this.reverseHandler = options.reverse;
    if (this.gone) {
      this.gone = false;
      this.turn = 0;
    }
    if (options.prompt === undefined || promptText(options.prompt).trim() === "") return;
    this.turn += 1;
    const turn = this.turn;
    setTimeout(() => {
      this.push({ kind: "turn-started", turn });
      this.push({ kind: "turn-ended", turn, outcome: "completed", answer: "resume answer" });
    }, 0);
  }

  async send(_id: SessionId, message: string): Promise<DeliveryReceipt> {
    this.messages.push(message);
    this.turn += 1;
    const turn = this.turn;
    setTimeout(() => this.onSend?.(turn, message), 0);
    return { status: "started", turn };
  }

  async interrupt(): Promise<void> {}

  async ask<T>(session: SessionId, options: AskOptions<T>): Promise<AskAnswer<T>> {
    this.questions.push(options.prompt);
    return { session, value: options.schema.parse("asked") as T, at: 0 as never };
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

  async dispose(): Promise<void> {
    this.over = true;
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }
}

function artifactExists(home: string, digest: string): boolean {
  return existsSync(join(home, "artifacts", digest.slice("sha256:".length)));
}

function putArtifact(home: string, body: string, type = "application/json"): ArtifactRef {
  const dir = join(home, "artifacts");
  mkdirSync(dir, { recursive: true });
  const digest = `sha256:${createHash("sha256").update(body).digest("hex")}`;
  writeFileSync(join(dir, digest.slice("sha256:".length)), body);
  return { digest, size: Buffer.byteLength(body, "utf8"), type };
}

test("large tracked turn answer and diagnostic offload to artifacts and hydrate after restart", async () => {
  const home = await tempHome();
  const native = sessionId(HARNESS, "offload-1");
  const bigAnswer = "answer-".repeat(60 * 1024); // > 400 KiB
  const bigDiagnostic = "diagnostic-".repeat(40 * 1024); // > 400 KiB
  const control = new TurnControl(native);
  control.onSend = (turn, message) => {
    control.push({ kind: "turn-started", turn });
    if (message === "big-answer") {
      control.push({ kind: "turn-ended", turn, outcome: "completed", answer: bigAnswer });
    } else if (message === "big-diagnostic") {
      control.push({
        kind: "turn-ended",
        turn,
        outcome: "failed",
        diagnostic: bigDiagnostic,
        failure: { kind: "harness" },
      });
    }
  };
  let host = createNiwa({ home: home.path });
  try {
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
    await host.serve();
    const { session, ref } = await host.call(sessionStart, { harness: HARNESS, prompt: "" });

    const answered = await host.call(sessionTurnSend, { session, message: "big-answer" });
    const answerWait = await host.call(sessionTurnWait, { ...answered.handle, timeoutMs: 3000 });
    expect(answerWait).toEqual({ status: "completed", value: bigAnswer });

    const failed = await host.call(sessionTurnSend, { session, message: "big-diagnostic" });
    const diagnosticWait = await host.call(sessionTurnWait, { ...failed.handle, timeoutMs: 3000 });
    expect(diagnosticWait).toEqual({
      status: "ended",
      how: "failed",
      diagnostic: bigDiagnostic,
      failure: { kind: "harness" },
    });

    const results = (await host.records.read({ types: [SessionTurnResult] })).map((row) => row.data);
    expect(results).toHaveLength(2);
    const first = results[0]!;
    expect(first.turn).toBe(1);
    expect("answer" in first).toBe(false);
    expect(first.answerArtifact?.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(first.answerArtifact?.size).toBe(Buffer.byteLength(bigAnswer, "utf8"));
    expect(first.answerArtifact?.type).toBe("text/plain; charset=utf-8");
    expect(artifactExists(home.path, first.answerArtifact!.digest)).toBe(true);

    const second = results[1]!;
    expect(second.turn).toBe(2);
    expect("diagnostic" in second).toBe(false);
    expect(second.diagnosticArtifact?.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(second.diagnosticArtifact?.size).toBe(Buffer.byteLength(bigDiagnostic, "utf8"));
    expect(second.diagnosticArtifact?.type).toBe("text/plain; charset=utf-8");

    const ended = (await host.records.read({ types: [SessionTurnEnded] })).map((row) => row.data);
    expect(ended).toHaveLength(2);
    expect("diagnostic" in ended[1]!).toBe(false);
    expect(ended[1]!.diagnosticArtifact?.size).toBe(Buffer.byteLength(bigDiagnostic, "utf8"));

    const settledRows = (await host.records.read({ types: [SessionTurnSettled] })).map((row) => row.data);
    expect(settledRows).toHaveLength(2);
    const settledAnswer = settledRows[0]!.result;
    expect(settledAnswer.status).toBe("completed");
    if (settledAnswer.status === "completed") {
      expect("value" in settledAnswer).toBe(false);
      expect(settledAnswer.valueArtifact?.size).toBe(Buffer.byteLength(JSON.stringify(bigAnswer), "utf8"));
      expect(settledAnswer.valueArtifact?.type).toBe("application/json");
      expect(artifactExists(home.path, settledAnswer.valueArtifact!.digest)).toBe(true);
    }
    const settledDiagnostic = settledRows[1]!.result;
    expect(settledDiagnostic.status).toBe("ended");
    if (settledDiagnostic.status === "ended") {
      expect("diagnostic" in settledDiagnostic).toBe(false);
      expect(settledDiagnostic.diagnosticArtifact?.size).toBe(Buffer.byteLength(bigDiagnostic, "utf8"));
    }

    // Hydration covers the SQLite turn projection, not only the journal.
    const raw = new Database(join(home.path, "journal.db"), { readonly: true });
    try {
      const rows = raw
        .query("SELECT turn, answer, diagnostic FROM session_turns WHERE session_ref = ? ORDER BY turn")
        .all(ref) as Array<{ turn: number; answer: string | null; diagnostic: string | null }>;
      expect(rows).toEqual([
        { turn: 1, answer: bigAnswer, diagnostic: null },
        { turn: 2, answer: null, diagnostic: bigDiagnostic },
      ]);
    } finally {
      raw.close();
    }

    await host.close();
    host = createNiwa({ home: home.path });
    const restartedControl = new TurnControl(sessionId(HARNESS, "offload-2"));
    host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control: restartedControl }] }));
    await host.serve();
    expect(await host.call(sessionTurnWait, { ...answered.handle, timeoutMs: 3000 })).toEqual({
      status: "completed",
      value: bigAnswer,
    });
    expect(await host.call(sessionTurnWait, { ...failed.handle, timeoutMs: 3000 })).toEqual({
      status: "ended",
      how: "failed",
      diagnostic: bigDiagnostic,
      failure: { kind: "harness" },
    });
  } finally {
    await host.close();
    await home.cleanup();
  }
}, 20_000);

test("legacy inline turn records hydrate without artifact references", async () => {
  const home = await tempHome();
  const native = sessionId(HARNESS, "legacy-1");
  const control = new TurnControl(native);
  const host = createNiwa({ home: home.path });
  host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
  try {
    await host.serve();
    const { session, ref } = await host.call(sessionStart, { harness: HARNESS, prompt: "" });
    const legacyAnswer = "legacy-answer-".repeat(7 * 1024); // > ARTIFACT_THRESHOLD, kept inline as legacy
    const legacySettled = "legacy-settled-".repeat(7 * 1024);
    const legacyDiagnostic = "legacy-diagnostic-".repeat(2 * 1024);

    await host.emit(SessionInputSending, { session: ref, operation: "legacy-inline", digest: "sha256:legacy-inline" });
    await host.emit(SessionInputSettled, {
      session: ref,
      operation: "legacy-inline",
      outcome: { status: "accepted", receipt: { status: "started", turn: 1 } },
      track: {},
    });
    await host.emit(SessionTurnResult, { session: ref, turn: 1, how: "completed", answer: legacyAnswer });
    expect(await host.call(sessionTurnWait, { session, operation: "legacy-inline", timeoutMs: 300 })).toEqual({
      status: "completed",
      value: legacyAnswer,
    });

    await host.emit(SessionInputSending, { session: ref, operation: "legacy-settled", digest: "sha256:legacy-settled" });
    await host.emit(SessionInputSettled, {
      session: ref,
      operation: "legacy-settled",
      outcome: { status: "accepted", receipt: { status: "started", turn: 2 } },
      track: {},
    });
    await host.emit(SessionTurnSettled, {
      session: ref,
      operation: "legacy-settled",
      result: { status: "completed", value: legacySettled },
    });
    expect(await host.call(sessionTurnWait, { session, operation: "legacy-settled", timeoutMs: 300 })).toEqual({
      status: "completed",
      value: legacySettled,
    });

    await host.emit(SessionInputSending, { session: ref, operation: "legacy-ended", digest: "sha256:legacy-ended" });
    await host.emit(SessionInputSettled, {
      session: ref,
      operation: "legacy-ended",
      outcome: { status: "accepted", receipt: { status: "started", turn: 3 } },
      track: {},
    });
    await host.emit(SessionTurnResult, {
      session: ref,
      turn: 3,
      how: "failed",
      diagnostic: legacyDiagnostic,
    });
    expect(await host.call(sessionTurnWait, { session, operation: "legacy-ended", timeoutMs: 300 })).toEqual({
      status: "ended",
      how: "failed",
      diagnostic: legacyDiagnostic,
    });

    const results = (await host.records.read({ types: [SessionTurnResult] })).map((row) => row.data);
    expect(results[0]?.answer).toBe(legacyAnswer);
    expect("answerArtifact" in results[0]!).toBe(false);
  } finally {
    await host.close();
    await home.cleanup();
  }
}, 20_000);

test("a wait reads only its own turn artifact and ignores a missing one", async () => {
  const home = await tempHome();
  const control = new TurnControl(sessionId(HARNESS, "missing-artifact-1"));
  const host = createNiwa({ home: home.path });
  host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
  try {
    await host.serve();
    const { session, ref } = await host.call(sessionStart, { harness: HARNESS, prompt: "" });
    await host.emit(SessionTurnResult, {
      session: ref,
      turn: 1,
      how: "completed",
      answerArtifact: { digest: `sha256:${"0".repeat(64)}`, size: 500_000, type: "text/plain; charset=utf-8" },
    });
    await host.emit(SessionInputSending, { session: ref, operation: "after-missing", digest: "sha256:after-missing" });
    await host.emit(SessionInputSettled, {
      session: ref,
      operation: "after-missing",
      outcome: { status: "accepted", receipt: { status: "started", turn: 2 } },
      track: {},
    });
    await host.emit(SessionTurnResult, { session: ref, turn: 2, how: "completed", answer: "second answer" });
    expect(await host.call(sessionTurnWait, { session, operation: "after-missing", timeoutMs: 300 })).toEqual({
      status: "completed",
      value: "second answer",
    });
  } finally {
    await host.close();
    await home.cleanup();
  }
}, 20_000);

test("answers and diagnostics past the artifact limit settle as bounded failures and turns go on", async () => {
  const home = await tempHome();
  const control = new TurnControl(sessionId(HARNESS, "overflow-1"));
  const limit = 16 * 1024 * 1024;
  const hugeAnswer = "a".repeat(limit + 1);
  const hugeDiagnostic = "d".repeat(limit + 1);
  const escapedAnswer = '"'.repeat(9 * 1024 * 1024); // 9 MiB of text, past 16 MiB once escaped as JSON
  const escapedSize = Buffer.byteLength(JSON.stringify(escapedAnswer), "utf8");
  control.onSend = (turn, message) => {
    control.push({ kind: "turn-started", turn });
    if (message === "huge-answer") control.push({ kind: "turn-ended", turn, outcome: "completed", answer: hugeAnswer });
    else if (message === "escaped-answer") control.push({ kind: "turn-ended", turn, outcome: "completed", answer: escapedAnswer });
    else if (message === "huge-diagnostic") {
      control.push({ kind: "turn-ended", turn, outcome: "failed", diagnostic: hugeDiagnostic, failure: { kind: "harness" } });
    } else control.push({ kind: "turn-ended", turn, outcome: "completed", answer: "small answer" });
  };
  const host = createNiwa({ home: home.path });
  host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
  try {
    await host.serve();
    const { session, ref } = await host.call(sessionStart, { harness: HARNESS, prompt: "" });
    const refused = async (message: string, size: number, asJson: boolean): Promise<void> => {
      const sent = await host.call(sessionTurnSend, { session, message });
      const waited = await host.call(sessionTurnWait, { ...sent.handle, timeoutMs: 3000 });
      expect(waited).toMatchObject({ status: "ended", how: "failed" });
      const diagnostic = waited.status === "ended" ? waited.diagnostic ?? "" : "";
      expect(diagnostic).toContain(String(size));
      expect(diagnostic).toContain(String(limit));
      expect(diagnostic).toContain(asJson ? "as JSON" : "turn");
      expect(Buffer.byteLength(diagnostic, "utf8")).toBeLessThan(1024);
    };
    await refused("huge-answer", limit + 1, false);
    await refused("escaped-answer", escapedSize, true);
    await refused("huge-diagnostic", limit + 1, false);

    // The session and its leases are free after every refusal: a normal turn still completes.
    const ok = await host.call(sessionTurnSend, { session, message: "small" });
    expect(await host.call(sessionTurnWait, { ...ok.handle, timeoutMs: 3000 })).toEqual({
      status: "completed",
      value: "small answer",
    });

    const results = (await host.records.read({ types: [SessionTurnResult] })).map((row) => row.data);
    expect(results).toHaveLength(4);
    for (const row of results.slice(0, 3)) {
      expect(row.how).toBe("failed");
      expect("answer" in row).toBe(false);
      expect("answerArtifact" in row).toBe(false);
      expect(row.diagnostic).toContain(String(limit));
    }
    expect(results[3]).toMatchObject({ turn: 4, how: "completed", answer: "small answer" });

    const ended = (await host.records.read({ types: [SessionTurnEnded] })).map((row) => row.data);
    expect(ended).toHaveLength(4);
    for (const row of ended.slice(0, 3)) {
      expect("diagnosticArtifact" in row).toBe(false);
      expect(row.diagnostic).toContain(String(limit));
    }

    const settled = (await host.records.read({ types: [SessionTurnSettled] })).map((row) => row.data);
    const refusedSettled = settled.slice(0, 3).map((row) => row.result);
    for (const result of refusedSettled) {
      expect(result.status).toBe("ended");
      if (result.status !== "ended") throw new Error("ended expected");
      expect(result.diagnostic).toContain(String(limit));
    }

    for (const row of [...results, ...ended, ...settled]) {
      expect(Buffer.byteLength(JSON.stringify(row), "utf8")).toBeLessThan(64 * 1024);
    }
    expect(ref).toBeString();
  } finally {
    await host.close();
    await home.cleanup();
  }
}, 30_000);

test("512 KiB to 2 MiB prompts flow through start, send, ask and resume without journal overflow", async () => {
  const home = await tempHome();
  let nextNative = 0;
  const host = createNiwa({ home: home.path });
  const controls: TurnControl[] = [];
  const makeControl = (): TurnControl => {
    nextNative += 1;
    const control = new TurnControl(sessionId(HARNESS, `prompt-${String(nextNative)}`));
    controls.push(control);
    return control;
  };
  const control = makeControl();
  control.freshSession = true;
  control.onSend = (turn) => {
    control.push({ kind: "turn-started", turn });
    control.push({ kind: "turn-ended", turn, outcome: "completed", answer: "echo answer" });
  };
  host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance: makeHarness(), control }] }));
  try {
    await host.serve();
    for (const size of [512 * 1024, 2 * 1024 * 1024]) {
      const largePrompt = "p".repeat(size);
      const started = await host.call(sessionStart, {
        harness: HARNESS,
        prompt: largePrompt,
        waitMs: 3000,
      });
      expect(promptText(control.starts.at(-1)!.prompt)).toBe(largePrompt);
      expect(started.result).toEqual({ status: "completed", value: "start answer" });

      const sent = await host.call(sessionSend, {
        session: started.session,
        message: largePrompt,
        waitMs: 3000,
      });
      expect(control.messages.at(-1)).toBe(largePrompt);
      expect(sent.result).toEqual({ status: "completed", value: "echo answer" });

      const asked = await host.call(sessionAsk, {
        session: started.session,
        prompt: largePrompt,
        schema: { type: "string" },
      });
      expect(asked).toEqual({ value: "asked" });
      expect(promptText(control.questions.at(-1)!)).toBe(largePrompt);

      const resumed = await host.call(sessionResume, {
        session: started.session,
        prompt: largePrompt,
        waitMs: 3000,
      });
      expect(promptText(control.resumes.at(-1)!.prompt!)).toBe(largePrompt);
      expect(resumed.result).toEqual({ status: "completed", value: "resume answer" });
    }

    const startReserved = await host.records.read({ types: [SessionStartReserved] });
    const inputSending = await host.records.read({ types: [SessionInputSending] });
    const inputSettled = await host.records.read({ types: [SessionInputSettled] });
    const askStarted = await host.records.read({ types: [SessionAskStarted] });
    expect(startReserved.length).toBeGreaterThan(0);
    expect(inputSending.length).toBeGreaterThan(0);
    expect(inputSettled.length).toBeGreaterThan(0);
    for (const row of [...startReserved, ...inputSending, ...inputSettled, ...askStarted]) {
      expect(Buffer.byteLength(JSON.stringify(row.data), "utf8")).toBeLessThan(64 * 1024);
    }
  } finally {
    await host.close();
    await home.cleanup();
  }
}, 30_000);

test("launch context stays capped at 64000 bytes while a large user prompt is allowed", async () => {
  const home = await tempHome();
  const control = new TurnControl(sessionId(HARNESS, "context-1"), {
    turnContext: true,
    emptyStart: true,
    systemAppend: { start: true, coldResume: true },
  });
  const host = createNiwa({ home: home.path });
  host.use(
    sessions({
      sandbox: openBoxes(),
      harnesses: [{ instance: makeHarness(), control }],
      environmentContext: {},
    }),
    plugin("context-limit-fixture", (api) => {
      api.offer(SESSION_ENVIRONMENT_CONTEXT, {
        id: "bulk",
        sections: (snapshot) =>
          snapshot.mode === "full"
            ? Array.from({ length: 9 }, (_, index) => ({
                id: `section-${String(index)}`,
                channel: "turnContext" as const,
                text: "c".repeat(8192),
              }))
            : [],
      });
    }),
  );
  try {
    await host.serve();
    await expect(host.call(sessionStart, { harness: HARNESS, prompt: "task", mode: "full" })).rejects.toThrow(
      /64000 bytes/,
    );
    const largePrompt = "prompt-".repeat(300 * 1024);
    const started = await host.call(sessionStart, { harness: HARNESS, prompt: largePrompt });
    expect(promptText(control.starts.at(-1)!.prompt)).toEndWith(largePrompt);
    expect(started.session).toBeString();
  } finally {
    await host.close();
    await home.cleanup();
  }
}, 20_000);
