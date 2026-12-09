import { describe, expect, test } from "bun:test";

import { actionName, grant, owner, principalOf } from "@niwa-labs/core";
import {
  DEFAULT_MAX_ATTACHMENT_BYTES,
  INSERT_REPORT_ACTION,
  LifeEventHub,
  harnessId,
  harnessKind,
  machineId,
  sessionId,
} from "@niwa-labs/harness";
import type {
  AskAnswer,
  AskOptions,
  DelegationControl,
  Harness,
  HarnessModel,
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
import { connect, connectAsOwner, createNiwa, eventually, openBoxes, requests, tempHome } from "@niwa-labs/testing";

import {
  SessionCompacted,
  harnessModels,
  insertPlugin,
  sessionAsk,
  sessionDelegationGet,
  sessionDelegationMessage,
  sessionDelegationStop,
  sessionDelegationTranscript,
  sessionEnd,
  sessionResume,
  sessionSend,
  sessionStart,
  sessionTurnSend,
  sessions,
} from "../src/index.ts";
import { sessionRecover, sessionRecoveryInspect } from "../src/recovery.ts";

const RICH = harnessId("rich-harness");
const PLAIN = harnessId("plain-harness");
const NON_NATIVE = harnessId("non-native-harness");

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
const PNG_BASE64 = PNG_BYTES.toString("base64");
const SCHEMA = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };

class ReviewControl implements SessionControl {
  readonly starts: StartOptions[] = [];
  readonly sends: Array<{ id: SessionId; message: string; options: SendOptions | undefined }> = [];
  readonly resumes: Array<{ id: SessionId; options: ResumeOptions | undefined }> = [];
  readonly asks: Array<{ id: SessionId; options: AskOptions<unknown> }> = [];
  readonly hub = new LifeEventHub();
  readonly delegation?: DelegationControl;
  readonly listModels?: () => Promise<readonly HarnessModel[]>;
  readonly attachIdle?: (id: SessionId, options?: ResumeOptions) => Promise<void>;
  readonly close?: (id: SessionId) => Promise<void>;
  askResults: Array<unknown> = [{ ok: true }];
  currentState: SessionState = "idle";
  private turn = 0;

  constructor(
    private readonly id: SessionId,
    extras?: {
      delegation?: DelegationControl;
      models?: readonly HarnessModel[];
      attachIdle?: (id: SessionId, options?: ResumeOptions) => Promise<void>;
      close?: (id: SessionId) => Promise<void>;
    },
  ) {
    if (extras?.delegation !== undefined) this.delegation = extras.delegation;
    if (extras?.models !== undefined) {
      const models = extras.models;
      this.listModels = async () => models;
    }
    if (extras?.attachIdle !== undefined) this.attachIdle = extras.attachIdle;
    if (extras?.close !== undefined) this.close = extras.close;
  }

  async start(options: StartOptions): Promise<StartedSession> {
    this.starts.push(options);
    const hasContent =
      options.prompt.sections.some((s) => s.text.trim() !== "") ||
      (options.prompt.attachments !== undefined && options.prompt.attachments.length > 0);
    if (!hasContent) return { session: this.id, mode: options.mode };
    this.turn += 1;
    this.hub.emit({ kind: "turn-started", turn: this.turn, at: Date.now() });
    return { session: this.id, first: { status: "started", turn: this.turn }, mode: options.mode };
  }

  async resume(id: SessionId, options?: ResumeOptions): Promise<void> {
    this.resumes.push({ id, options });
  }

  async send(id: SessionId, message: string, options?: SendOptions) {
    this.sends.push({ id, message, options });
    this.turn += 1;
    this.hub.emit({ kind: "turn-started", turn: this.turn, at: Date.now() });
    return { status: "started" as const, turn: this.turn };
  }

  async interrupt(): Promise<void> {}

  async ask<T>(id: SessionId, options: AskOptions<T>): Promise<AskAnswer<T>> {
    this.asks.push({ id, options: options as AskOptions<unknown> });
    const next = this.askResults.length > 1 ? this.askResults.shift() : this.askResults[0];
    return { value: next as T };
  }

  life(): AsyncIterable<LifeEvent> {
    return this.hub.stream();
  }

  async state(): Promise<SessionState> {
    return this.currentState;
  }

  async dispose(): Promise<void> {
    this.hub.close();
  }
}

function makeHarness(
  id: ReturnType<typeof harnessId>,
  overrides?: {
    attachments?: { image: boolean; file: boolean };
    delegation?: boolean;
    structuredOutput?: boolean;
  },
): Harness {
  return {
    id,
    kind: harnessKind("review-kind"),
    machine: machineId("m-1"),
    home: "/tmp/review-home",
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: true,
        ask: true,
        structuredOutput: overrides?.structuredOutput ?? true,
        launch: { model: true, effort: ["low", "high"], modes: ["auto"] },
        ...(overrides?.attachments === undefined ? {} : { attachments: overrides.attachments }),
        ...(overrides?.delegation === undefined ? {} : { delegation: overrides.delegation }),
      },
    },
  };
}

describe("Core review security and correctness regressions", () => {
  test("P0-1 & P1-4: non-owner callers cannot pass source.path and artifact attachments resolve to base64 before harness calls", async () => {
    const home = await tempHome();
    const control = new ReviewControl(sessionId(RICH, "att-1"));
    const host = createNiwa({ home: home.path });
    host.use(
      sessions({
        harnesses: [{ instance: makeHarness(RICH, { attachments: { image: true, file: true } }), control }],
        sandbox: openBoxes(),
      }),
    );
    await host.serve();
    const ownerClient = await connectAsOwner(home.path);
    const nonOwner = await connect({
      home: home.path,
      id: "boxed-caller",
      token: host.issueToken(principalOf("client", "boxed-caller"), {
        grant: grant([
          "call:session.start",
          "call:session.resume",
          "call:session.send",
          "call:session.turn-send",
          "call:session.ask",
        ]),
      }),
    });

    try {
      const pathImg: PromptAttachment = { kind: "image", source: { path: "/etc/passwd" }, name: "passwd.png" };
      const stored = host.artifacts.put(PNG_BYTES, "image/png");
      const artifactImg: PromptAttachment = { kind: "image", source: { artifact: stored }, name: "shot.png" };
      const expectedResolved: PromptAttachment = {
        kind: "image",
        source: { base64: PNG_BASE64, mime: "image/png" },
        name: "shot.png",
      };

      // Non-owner refused on session.start with path.
      await expect(
        nonOwner.call(sessionStart, { harness: RICH, prompt: "read secret", attachments: [pathImg] }),
      ).rejects.toThrow(/non-owner callers must pass attachments via base64 or artifact/);
      expect(control.starts).toHaveLength(0);

      // Non-owner succeeds on session.start with artifact; harness receives resolved base64.
      const started = await nonOwner.call(sessionStart, {
        harness: RICH,
        prompt: "inspect",
        attachments: [artifactImg],
      });
      expect(control.starts).toHaveLength(1);
      expect(control.starts[0]?.prompt.attachments).toEqual([expectedResolved]);

      // Non-owner refused on session.send, session.turn-send, session.resume, and session.ask with path.
      await expect(
        nonOwner.call(sessionSend, { session: started.session, message: "leak", attachments: [pathImg] }),
      ).rejects.toThrow(/non-owner callers must pass attachments via base64 or artifact/);
      await expect(
        nonOwner.call(sessionTurnSend, { session: started.session, message: "leak", attachments: [pathImg] }),
      ).rejects.toThrow(/non-owner callers must pass attachments via base64 or artifact/);
      await expect(
        nonOwner.call(sessionResume, {
          session: started.session,
          prompt: { sections: [{ id: "p", tier: "volatile", text: "leak" }], attachments: [pathImg] },
        }),
      ).rejects.toThrow(/non-owner callers must pass attachments via base64 or artifact/);
      await expect(
        nonOwner.call(sessionAsk, {
          session: started.session,
          prompt: { sections: [{ id: "p", tier: "volatile", text: "leak" }], attachments: [pathImg] },
          schema: SCHEMA,
        }),
      ).rejects.toThrow(/non-owner callers must pass attachments via base64 or artifact/);
      expect(control.sends).toHaveLength(0);
      expect(control.resumes).toHaveLength(0);
      expect(control.asks).toHaveLength(0);

      // Non-owner succeeds with artifact attachments across send, turn-send, resume, and ask.
      await nonOwner.call(sessionSend, { session: started.session, message: "s1", attachments: [artifactImg] });
      expect(control.sends[0]?.options?.attachments).toEqual([expectedResolved]);

      await nonOwner.call(sessionTurnSend, { session: started.session, message: "s2", attachments: [artifactImg] });
      expect(control.sends[1]?.options?.attachments).toEqual([expectedResolved]);

      await nonOwner.call(sessionResume, {
        session: started.session,
        prompt: { sections: [{ id: "p", tier: "volatile", text: "r1" }], attachments: [artifactImg] },
      });
      expect(control.resumes[0]?.options?.prompt?.attachments).toEqual([expectedResolved]);

      await nonOwner.call(sessionAsk, {
        session: started.session,
        prompt: { sections: [{ id: "p", tier: "volatile", text: "a1" }], attachments: [artifactImg] },
        schema: SCHEMA,
      });
      expect(control.asks[0]?.options.prompt.attachments).toEqual([expectedResolved]);

      // Owner client CAN pass source.path.
      await ownerClient.call(sessionSend, { session: started.session, message: "owner path", attachments: [pathImg] });
      expect(control.sends[2]?.options?.attachments).toEqual([pathImg]);

      // Missing, empty, and oversized artifacts fail cleanly before reaching harness.
      const missingRef = { digest: `sha256:${"0".repeat(64)}`, size: 12, type: "image/png" };
      await expect(
        nonOwner.call(sessionSend, {
          session: started.session,
          message: "missing",
          attachments: [{ kind: "image", source: { artifact: missingRef } }],
        }),
      ).rejects.toThrow(/could not be read/);

      const emptyRef = host.artifacts.put(new Uint8Array(0), "image/png");
      await expect(
        nonOwner.call(sessionSend, {
          session: started.session,
          message: "empty",
          attachments: [{ kind: "image", source: { artifact: emptyRef } }],
        }),
      ).rejects.toThrow(/is empty/);

      const oversizedRef = {
        digest: stored.digest,
        size: DEFAULT_MAX_ATTACHMENT_BYTES + 1,
        type: "image/png",
      };
      await expect(
        nonOwner.call(sessionSend, {
          session: started.session,
          message: "too large",
          attachments: [{ kind: "image", source: { artifact: oversizedRef } }],
        }),
      ).rejects.toThrow(/exceeding the/);
      expect(control.sends).toHaveLength(3);
    } finally {
      await nonOwner.close();
      await ownerClient.close();
      await host.close();
      await home.cleanup();
    }
  });

  test("P1-2: delegation fails closed when capability is omitted and write actions enforce checkActiveControl", async () => {
    const home = await tempHome();
    const calls: string[] = [];
    const delegation: DelegationControl = {
      async get(id) {
        calls.push(`get:${id.native}`);
        return { snapshot: { schemaVersion: 1, rootSessionId: id.native, members: [] } };
      },
      async stop(id) {
        calls.push(`stop:${id.native}`);
        return { receipt: { schemaVersion: 1, rootSessionId: id.native, stoppedSessionIds: [], failedSessionIds: [] } };
      },
      async message(id, options) {
        calls.push(`message:${id.native}:${options.targetSessionId}`);
        return { targetSessionId: options.targetSessionId, turnId: "t1", mode: "steered" };
      },
      async transcript(id, options) {
        calls.push(`transcript:${id.native}:${options.targetSessionId}`);
        return { targetSessionId: options.targetSessionId, updates: [], hasMore: false };
      },
    };

    // 1. Omitted `delegation` capability must fail closed EVEN IF `control.delegation` is defined!
    const undeclaredControl = new ReviewControl(sessionId(PLAIN, "u-deleg"), { delegation });
    // 2. Declared `delegation: true` control with `attachIdle` paused to verify checkActiveControl during recovery.
    let releaseAttach!: () => void;
    let attachStarted!: () => void;
    const attachReady = new Promise<void>((resolve) => {
      attachStarted = resolve;
    });
    const attachGate = new Promise<void>((resolve) => {
      releaseAttach = resolve;
    });
    const activeControl = new ReviewControl(sessionId(RICH, "r-deleg"), {
      delegation,
      attachIdle: async () => {
        attachStarted();
        await attachGate;
      },
      close: async () => {},
    });

    const host = createNiwa({ home: home.path });
    host.use(
      sessions({
        harnesses: [
          { instance: makeHarness(PLAIN), control: undeclaredControl },
          { instance: makeHarness(RICH, { delegation: true }), control: activeControl },
        ],
        sandbox: openBoxes(),
      }),
    );
    await host.serve();
    const runClient = await connect({
      home: home.path,
      id: "run-1",
      token: host.issueToken(principalOf("run", "run-1"), {
        grant: grant(["call:session.start", "call:session.end"]),
      }),
    });

    try {
      const undeclared = await host.call(sessionStart, { harness: PLAIN, prompt: "hi" });
      await expect(host.call(sessionDelegationGet, { session: undeclared.session })).rejects.toThrow(
        /does not support control\.delegation/,
      );
      await expect(host.call(sessionDelegationStop, { session: undeclared.session })).rejects.toThrow(
        /does not support control\.delegation/,
      );
      await expect(
        host.call(sessionDelegationMessage, { session: undeclared.session, targetSessionId: "c1", text: "hi" }),
      ).rejects.toThrow(/does not support control\.delegation/);
      await expect(
        host.call(sessionDelegationTranscript, { session: undeclared.session, targetSessionId: "c1" }),
      ).rejects.toThrow(/does not support control\.delegation/);
      expect(calls).toEqual([]);

      // Start a run-owned session, close the run grant and end its process/stream so recovery can run.
      const owned = await runClient.call(sessionStart, {
        harness: RICH,
        prompt: "work",
        cwd: home.path,
        visible: { actions: [] },
      });
      activeControl.hub.close();
      activeControl.currentState = "unknown";
      await host.call(actionName("access.grant.close"), {
        principal: principalOf("run", "run-1"),
        reason: "run finished",
      });
      await eventually(async () => {
        const diag = await host.call(sessionRecoveryInspect, { session: owned.session });
        return diag.blockers.length === 0;
      });
      const diag = await host.call(sessionRecoveryInspect, { session: owned.session });

      const recovering = host.call(sessionRecover, {
        session: owned.session,
        version: diag.version,
        operation: "rec-1",
        evidence: "process exited",
        message: "continue after recovery",
      });
      await attachReady;

      // While recovery is in progress, delegation write actions must be refused by checkActiveControl!
      await expect(host.call(sessionDelegationStop, { session: owned.session })).rejects.toThrow(
        /recovery is changing the session's authority/,
      );
      await expect(
        host.call(sessionDelegationMessage, { session: owned.session, targetSessionId: "c1", text: "steer" }),
      ).rejects.toThrow(/recovery is changing the session's authority/);

      releaseAttach();
      await recovering;

      // End the recovered session: checkActiveControl must refuse delegation writes on ended recovered session too.
      await host.call(sessionEnd, { session: owned.session, reason: "done" });
      await expect(host.call(sessionDelegationStop, { session: owned.session })).rejects.toThrow(
        /no longer has a live grant/,
      );
      await expect(
        host.call(sessionDelegationMessage, { session: owned.session, targetSessionId: "c1", text: "steer" }),
      ).rejects.toThrow(/no longer has a live grant/);
      expect(calls).toEqual([]);
    } finally {
      await runClient.close();
      await host.close();
      await home.cleanup();
    }
  });

  test("P1-3: session.ask validates attachments, preserves them across native retries, and refuses non-native attachments", async () => {
    const home = await tempHome();
    const nativeControl = new ReviewControl(sessionId(RICH, "ask-native"));
    nativeControl.askResults = [{ ok: "wrong-type" }, { ok: true }];
    const nonNativeControl = new ReviewControl(sessionId(NON_NATIVE, "ask-non-native"));

    const host = createNiwa({ home: home.path });
    host.use(requests({ bind: () => owner }));
    host.use(
      sessions({
        harnesses: [
          {
            instance: makeHarness(RICH, { attachments: { image: true, file: false }, structuredOutput: true }),
            control: nativeControl,
          },
          {
            instance: makeHarness(NON_NATIVE, { attachments: { image: true, file: false }, structuredOutput: false }),
            control: nonNativeControl,
          },
        ],
        sandbox: openBoxes(),
      }),
    );
    await host.serve();
    try {
      const nativeSession = await host.call(sessionStart, { harness: RICH, prompt: "init" });
      const nonNativeSession = await host.call(sessionStart, { harness: NON_NATIVE, prompt: "init" });

      const stored = host.artifacts.put(PNG_BYTES, "image/png");
      const imageAtt: PromptAttachment = { kind: "image", source: { artifact: stored }, name: "diagram.png" };
      const fileAtt: PromptAttachment = { kind: "file", source: { base64: "aGk=", mime: "text/plain" }, name: "a.txt" };

      // Unsupported attachment kind refused via requireAttachments before calling control.ask.
      await expect(
        host.call(sessionAsk, {
          session: nativeSession.session,
          prompt: { sections: [{ id: "q", tier: "volatile", text: "check" }], attachments: [fileAtt] },
          schema: SCHEMA,
        }),
      ).rejects.toThrow(/does not support control\.ask: attachments \[file\]/);
      expect(nativeControl.asks).toHaveLength(0);

      // Native retry preserves resolved attachments across attempts!
      const answer = await host.call(sessionAsk, {
        session: nativeSession.session,
        prompt: { sections: [{ id: "q", tier: "volatile", text: "describe" }], attachments: [imageAtt] },
        schema: SCHEMA,
      });
      expect(answer).toEqual({ value: { ok: true } });
      expect(nativeControl.asks).toHaveLength(2);
      const expected = [{ kind: "image", source: { base64: PNG_BASE64, mime: "image/png" }, name: "diagram.png" }];
      expect(nativeControl.asks[0]?.options.prompt.attachments).toEqual(expected);
      expect(nativeControl.asks[1]?.options.prompt.attachments).toEqual(expected);

      // Non-native ask refuses attachments cleanly (never silently drops them).
      await expect(
        host.call(sessionAsk, {
          session: nonNativeSession.session,
          prompt: { sections: [{ id: "q", tier: "volatile", text: "describe" }], attachments: [imageAtt] },
          schema: SCHEMA,
        }),
      ).rejects.toThrow(/attachments on session\.ask require native structured output/);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("P1-5: SessionCompacted deduplicates insert.compacted followed by LifeEvent compacted with metadata", async () => {
    const home = await tempHome();
    const id = sessionId(RICH, "compact-meta");
    const control = new ReviewControl(id);
    const host = createNiwa({ home: home.path });
    host.use(insertPlugin());
    host.use(sessions({ harnesses: [{ instance: makeHarness(RICH), control }], sandbox: openBoxes() }));
    await host.serve();
    try {
      const { ref } = await host.call(sessionStart, { harness: RICH, prompt: "" });

      // 1. Insert hook reports compaction summary first (no metadata).
      await host.call(actionName(INSERT_REPORT_ACTION), {
        kind: "compacted",
        session: id,
        summary: "Pi compaction summary",
      });
      await eventually(async () => (await host.records.read({ types: [SessionCompacted] })).length === 1);

      // 2. Control SessionEvent arrives later with the SAME summary PLUS metadata -> must be deduplicated!
      control.hub.emit({
        kind: "compaction",
        at: 2000,
        summary: "Pi compaction summary",
        trigger: "auto",
        tokensBefore: 90_000,
        tokensAfter: 12_000,
      });
      await Bun.sleep(100);

      // 3. A different compaction summary still emits a new record.
      control.hub.emit({
        kind: "compaction",
        at: 3000,
        summary: "Second distinct compaction",
        trigger: "manual",
        tokensBefore: 50_000,
        tokensAfter: 8_000,
      });
      await eventually(async () => (await host.records.read({ types: [SessionCompacted] })).length === 2);

      const records = (await host.records.read({ types: [SessionCompacted] })).map((r) => r.data);
      expect(records).toEqual([
        { session: ref, summary: "Pi compaction summary" },
        {
          session: ref,
          summary: "Second distinct compaction",
          trigger: "manual",
          tokensBefore: 50_000,
          tokensAfter: 8_000,
        },
      ]);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("P1-7: harness.models declares target for per-harness grant scoping", async () => {
    expect(harnessModels.target?.({ harness: RICH })).toBe(RICH);

    const home = await tempHome();
    const models: readonly HarnessModel[] = [{ id: "m-1", default: true }];
    const host = createNiwa({ home: home.path });
    host.use(
      sessions({
        harnesses: [
          { instance: makeHarness(RICH), control: new ReviewControl(sessionId(RICH, "hm1"), { models }) },
          { instance: makeHarness(PLAIN), control: new ReviewControl(sessionId(PLAIN, "hm2"), { models }) },
        ],
        sandbox: openBoxes(),
      }),
    );
    await host.serve();
    const scoped = await connect({
      home: home.path,
      id: "scoped-models",
      token: host.issueToken(principalOf("client", "scoped-models"), {
        grant: grant([`call:harness.models@${RICH}`]),
      }),
    });
    try {
      const allowed = await scoped.call(harnessModels, { harness: RICH });
      expect(allowed.harness).toBe(RICH);
      expect(allowed.models).toEqual([...models]);
      await expect(scoped.call(harnessModels, { harness: PLAIN })).rejects.toThrow();
    } finally {
      await scoped.close();
      await host.close();
      await home.cleanup();
    }
  });
});
