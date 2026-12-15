import { describe, expect, test } from "bun:test";

import {
  HarnessInstanceRegistry,
  LifeEventHub,
  harnessId,
  harnessKind,
  machineId,
  modelName,
  sessionId,
} from "@niwa-labs/harness";
import type {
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
import { createNiwa, eventually, openBoxes, tempHome } from "@niwa-labs/testing";

import {
  SessionSubagent,
  harnessModels,
  harnessSupport,
  harnessSupports,
  sessionDelegationGet,
  sessionDelegationMessage,
  sessionDelegationStop,
  sessionDelegationTranscript,
  sessionGet,
  sessionList,
  sessionResume,
  sessionSend,
  sessionStart,
  sessionTurnSend,
  sessions,
} from "../src/index.ts";

const RICH = harnessId("rich-harness");
const PLAIN = harnessId("plain-harness");
const CONFIGURED = harnessId("configured-harness");

class Wave3Control implements SessionControl {
  readonly starts: StartOptions[] = [];
  readonly sends: Array<{ id: SessionId; message: string; options: SendOptions | undefined }> = [];
  readonly resumes: Array<{ id: SessionId; options: ResumeOptions | undefined }> = [];
  readonly hub = new LifeEventHub();
  readonly delegation?: DelegationControl;
  readonly listModels?: () => Promise<readonly HarnessModel[]>;
  private turn = 0;

  constructor(
    private readonly id: SessionId,
    extras?: { delegation?: DelegationControl; models?: readonly HarnessModel[] },
  ) {
    if (extras?.delegation !== undefined) this.delegation = extras.delegation;
    if (extras?.models !== undefined) {
      const models = extras.models;
      this.listModels = async () => models;
    }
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

  async ask<T>(): Promise<never> {
    throw new Error("unused");
  }

  life(): AsyncIterable<LifeEvent> {
    return this.hub.stream();
  }

  async state(): Promise<SessionState> {
    return "idle";
  }

  async dispose(): Promise<void> {
    this.hub.close();
  }
}

function makeHarness(
  id: ReturnType<typeof harnessId>,
  overrides?: {
    model?: string;
    attachments?: { image: boolean; file: boolean };
    delegation?: boolean;
  },
): Harness {
  return {
    id,
    kind: harnessKind("wave3-kind"),
    machine: machineId("m-1"),
    home: "/tmp/wave3-home",
    ...(overrides?.model === undefined ? {} : { model: overrides.model }),
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: true,
        ask: true,
        structuredOutput: true,
        launch: { model: true, effort: ["low", "high"], modes: ["auto"] },
        ...(overrides?.attachments === undefined ? {} : { attachments: overrides.attachments }),
        ...(overrides?.delegation === undefined ? {} : { delegation: overrides.delegation }),
      },
    },
  };
}

describe("Wave 3A sessions SDK capabilities", () => {
  test("multimodal attachments fail closed when unsupported and forward cleanly when supported", async () => {
    const home = await tempHome();
    const richControl = new Wave3Control(sessionId(RICH, "r1"));
    const plainControl = new Wave3Control(sessionId(PLAIN, "p1"));

    const host = createNiwa({ home: home.path });
    host.use(
      sessions({
        harnesses: [
          { instance: makeHarness(RICH, { attachments: { image: true, file: false } }), control: richControl },
          { instance: makeHarness(PLAIN), control: plainControl },
        ],
        sandbox: openBoxes(),
      }),
    );
    await host.serve();
    try {
      const image: PromptAttachment = { kind: "image", source: { path: "/tmp/screen.png" }, name: "screen.png" };
      const file: PromptAttachment = { kind: "file", source: { base64: "aGVsbG8=", mime: "text/plain" }, name: "a.txt" };

      await expect(
        host.call(sessionStart, { harness: PLAIN, prompt: "look", attachments: [image] }),
      ).rejects.toThrow(/does not support control\.start: attachments \[image\]/);
      expect(plainControl.starts.length).toBe(0);

      await expect(
        host.call(sessionStart, { harness: RICH, prompt: "read", attachments: [file] }),
      ).rejects.toThrow(/does not support control\.start: attachments \[file\]/);
      expect(richControl.starts.length).toBe(0);

      const started = await host.call(sessionStart, {
        harness: RICH,
        prompt: { sections: [{ id: "prompt", tier: "volatile", text: "inspect" }], attachments: [image] },
      });
      expect(richControl.starts[0]?.prompt.attachments).toEqual([image]);

      await expect(
        host.call(sessionSend, { session: started.session, message: "attach file", attachments: [file] }),
      ).rejects.toThrow(/does not support control\.send: attachments \[file\]/);
      expect(richControl.sends.length).toBe(0);

      await host.call(sessionTurnSend, { session: started.session, message: "check image", attachments: [image] });
      expect(richControl.sends[0]?.options?.attachments).toEqual([image]);

      await expect(
        host.call(sessionResume, {
          session: started.session,
          prompt: { sections: [{ id: "p", tier: "volatile", text: "resume" }], attachments: [file] },
        }),
      ).rejects.toThrow(/does not support control\.resume: attachments \[file\]/);
      expect(richControl.resumes.length).toBe(0);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("subagent LifeEvent emits SessionSubagent and session.delegation.* proxies or fails closed", async () => {
    const home = await tempHome();
    const calls: string[] = [];
    const delegation: DelegationControl = {
      async get(id) {
        calls.push(`get:${id.native}`);
        return { snapshot: { schemaVersion: 1, rootSessionId: id.native, members: [{ sessionId: "child-1", status: "running" }] } };
      },
      async stop(id, options) {
        calls.push(`stop:${id.native}:${options?.targetSessionId ?? "all"}`);
        return {
          receipt: {
            schemaVersion: 1,
            rootSessionId: id.native,
            ...(options?.targetSessionId === undefined ? {} : { targetSessionId: options.targetSessionId }),
            stoppedSessionIds: [options?.targetSessionId ?? "child-1"],
            failedSessionIds: [],
          },
        };
      },
      async message(id, options) {
        calls.push(`message:${id.native}:${options.targetSessionId}:${options.text}`);
        return { targetSessionId: options.targetSessionId, turnId: "turn-9", mode: "steered" };
      },
      async transcript(id, options) {
        calls.push(`transcript:${id.native}:${options.targetSessionId}:${String(options.limit ?? "")}`);
        return { targetSessionId: options.targetSessionId, updates: [{ kind: "text", text: "working" }], hasMore: false };
      },
    };

    const richControl = new Wave3Control(sessionId(RICH, "d-root"), { delegation });
    const plainControl = new Wave3Control(sessionId(PLAIN, "p-root"));
    const registry = new HarnessInstanceRegistry();
    registry.register({ instance: makeHarness(RICH, { delegation: true }), control: richControl });
    registry.register({ instance: makeHarness(PLAIN), control: plainControl });

    const host = createNiwa({ home: home.path });
    host.use(sessions({ harnesses: registry, sandbox: openBoxes() }));
    host.use(harnessSupport(registry));
    await host.serve();
    try {
      expect((await host.call(harnessSupports, { harness: RICH, side: "control", ability: "delegation" })).supported).toBe(true);
      expect((await host.call(harnessSupports, { harness: PLAIN, side: "control", ability: "delegation" })).supported).toBe(false);

      const rich = await host.call(sessionStart, { harness: RICH, prompt: "coordinate" });
      const plain = await host.call(sessionStart, { harness: PLAIN, prompt: "solo" });

      richControl.hub.emit({
        kind: "subagent",
        at: 1000,
        phase: "started",
        childId: "child-1",
        parentCallId: "tool-1",
        role: "explorer",
        status: "running",
      });
      richControl.hub.emit({
        kind: "subagent",
        at: 2000,
        phase: "finished",
        childId: "child-1",
        status: "completed",
      });

      await eventually(
        async () => (await host.records.read({ types: [SessionSubagent.name] })).length === 2,
        5_000,
        "two SessionSubagent records should be journaled",
      );
      const subagents = (await host.records.read({ types: [SessionSubagent.name] })).map((row) =>
        SessionSubagent.schema.parse(row.data),
      );
      expect(subagents).toEqual([
        {
          session: rich.ref,
          phase: "started",
          childId: "child-1",
          parentCallId: "tool-1",
          role: "explorer",
          status: "running",
        },
        {
          session: rich.ref,
          phase: "finished",
          childId: "child-1",
          status: "completed",
        },
      ]);

      const snap = await host.call(sessionDelegationGet, { session: rich.session });
      expect(snap.snapshot.rootSessionId).toBe("d-root");
      const msg = await host.call(sessionDelegationMessage, {
        session: rich.session,
        targetSessionId: "child-1",
        text: "focus on tests",
      });
      expect(msg).toEqual({ targetSessionId: "child-1", turnId: "turn-9", mode: "steered" });
      const transcript = await host.call(sessionDelegationTranscript, {
        session: rich.session,
        targetSessionId: "child-1",
        limit: 10,
      });
      expect(transcript.updates).toEqual([{ kind: "text", text: "working" }]);
      const stopped = await host.call(sessionDelegationStop, { session: rich.session, targetSessionId: "child-1" });
      expect(stopped.receipt.stoppedSessionIds).toEqual(["child-1"]);
      expect(calls).toEqual([
        "get:d-root",
        "message:d-root:child-1:focus on tests",
        "transcript:d-root:child-1:10",
        "stop:d-root:child-1",
      ]);

      await expect(host.call(sessionDelegationGet, { session: plain.session })).rejects.toThrow(/does not support control\.delegation/);
      await expect(host.call(sessionDelegationStop, { session: plain.session })).rejects.toThrow(/does not support control\.delegation/);
      await expect(
        host.call(sessionDelegationMessage, { session: plain.session, targetSessionId: "c1", text: "hi" }),
      ).rejects.toThrow(/does not support control\.delegation/);
      await expect(
        host.call(sessionDelegationTranscript, { session: plain.session, targetSessionId: "c1" }),
      ).rejects.toThrow(/does not support control\.delegation/);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("harness.models returns live discovery when implemented and configured fallback otherwise", async () => {
    const home = await tempHome();
    const liveModels: readonly HarnessModel[] = [
      { id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic", contextWindow: 200_000, reasoning: true, default: true },
      { id: "claude-sonnet-4-6", provider: "anthropic", contextWindow: 200_000, reasoning: true },
    ];
    const richControl = new Wave3Control(sessionId(RICH, "m1"), { models: liveModels });
    const configuredControl = new Wave3Control(sessionId(CONFIGURED, "m2"));
    const plainControl = new Wave3Control(sessionId(PLAIN, "m3"));

    const host = createNiwa({ home: home.path });
    host.use(
      sessions({
        harnesses: [
          { instance: makeHarness(RICH), control: richControl },
          { instance: makeHarness(CONFIGURED, { model: "gpt-5.4" }), control: configuredControl },
          { instance: makeHarness(PLAIN), control: plainControl },
        ],
        sandbox: openBoxes(),
      }),
    );
    await host.serve();
    try {
      expect(await host.call(harnessModels, { harness: RICH })).toEqual({
        harness: RICH,
        models: [...liveModels],
        updatedAt: expect.any(Number),
        source: "live",
      });
      expect(await host.call(harnessModels, { harness: CONFIGURED })).toEqual({
        harness: CONFIGURED,
        models: [{ id: "gpt-5.4", default: true }],
        source: "configured",
      });
      expect(await host.call(harnessModels, { harness: PLAIN })).toEqual({
        harness: PLAIN,
        models: [],
        source: "configured",
      });
      await expect(host.call(harnessModels, { harness: harnessId("missing-harness") })).rejects.toThrow(/is not known/);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });

  test("SessionCatalog aggregates SessionTurnEnded usage onto session.list and session.get", async () => {
    const home = await tempHome();
    const control = new Wave3Control(sessionId(RICH, "u1"));

    const host = createNiwa({ home: home.path });
    host.use(
      sessions({
        harnesses: [{ instance: makeHarness(RICH), control }],
        sandbox: openBoxes(),
      }),
    );
    await host.serve();
    try {
      const started = await host.call(sessionStart, { harness: RICH, prompt: "first" });
      control.hub.emit({
        kind: "turn-ended",
        turn: 1,
        outcome: "completed",
        usage: { input: 1000, output: 200, cachedRead: 300, costUsd: 0.01, model: modelName("claude-sonnet-4-6") },
      });
      await host.call(sessionSend, { session: started.session, message: "second" });
      control.hub.emit({
        kind: "turn-ended",
        turn: 2,
        outcome: "completed",
        usage: { input: 500, output: 100, thought: 50, costUsd: 0.005 },
      });

      await eventually(
        async () => (await host.call(sessionGet, { id: started.session })).usage?.turns === 2,
        5_000,
        "session.get should surface aggregated usage across 2 turns",
      );

      const got = await host.call(sessionGet, { id: started.session });
      expect(got.usage).toEqual({
        turns: 2,
        input: 1500,
        output: 300,
        cachedRead: 300,
        thought: 50,
        total: 2150,
        costUsd: 0.015,
      });

      const gotFull = await host.call(sessionGet, { id: started.session, detail: "full" });
      expect(gotFull.usage).toEqual({
        turns: 2,
        input: 1500,
        output: 300,
        cachedRead: 300,
        cachedWrite: 0,
        thought: 50,
        total: 2150,
        costUsd: 0.015,
      });

      const listed = await host.call(sessionList, { managedOnly: true, includeUsage: true });
      expect(listed.sessions.find((s) => s.id === started.session)?.usage).toEqual(got.usage);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });
});
