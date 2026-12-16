import { describe, expect, test } from "bun:test";
import { z } from "zod";

import type {
  DeliveryReceipt,
  Harness,
  HarnessModel,
  LifeEvent,
  SessionControl,
  SessionId,
  SessionReading,
  SessionState,
  StartOptions,
  StartedSession,
} from "@niwa-labs/harness";
import { harnessId, harnessKind, machineId, sessionId } from "@niwa-labs/harness";
import { sandbox } from "@niwa-labs/sandbox";
import { createNiwa, eventually, openBoxes, tempHome } from "@niwa-labs/testing";

import { defineProfiles, harnessModelsRefresh, harnessModels, sessionEnd, sessionOverview, sessionStart, sessions } from "../src/index.ts";

class OverviewControl implements SessionControl {
  listModelsCalls = 0;
  private seq = 0;
  private readonly queues = new Map<string, LifeEvent[]>();
  private readonly wakes = new Map<string, () => void>();
  private closed = false;
  readonly listModels?: () => Promise<readonly HarnessModel[]>;

  constructor(
    private readonly harnessName: string,
    opts?: {
      readonly listModels?: () => Promise<readonly HarnessModel[]>;
    },
  ) {
    if (opts?.listModels !== undefined) {
      const fn = opts.listModels;
      this.listModels = async () => {
        this.listModelsCalls += 1;
        return await fn();
      };
    }
  }

  private queueFor(native: string): LifeEvent[] {
    let q = this.queues.get(native);
    if (q === undefined) {
      q = [];
      this.queues.set(native, q);
    }
    return q;
  }

  push(native: string, event: LifeEvent): void {
    this.queueFor(native).push(event);
    const wake = this.wakes.get(native);
    if (wake !== undefined) {
      this.wakes.delete(native);
      wake();
    }
  }

  async start(options: StartOptions): Promise<StartedSession> {
    const native = `s-${++this.seq}`;
    const id = sessionId(harnessId(this.harnessName), native);
    const text = options.prompt.sections.map((s) => s.text).join("\n").trim();
    if (text === "") return { session: id };
    queueMicrotask(() => {
      if (options.model !== undefined) {
        this.push(native, { kind: "model", model: options.model as never });
      }
      this.push(native, { kind: "turn-started", turn: 1 });
    });
    return { session: id, first: { status: "started", turn: 1 }, mode: options.mode };
  }

  async resume(): Promise<void> {}
  async send(): Promise<DeliveryReceipt> {
    return { status: "started", turn: 1 };
  }
  async interrupt(): Promise<void> {}
  async state(): Promise<SessionState> {
    return "idle";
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

const dummyReading: SessionReading = {
  async *list() {},
  async *read() {},
  raw: async () => undefined,
  rawSchema: { parse: (v: unknown) => v } as never,
  coverage: async () => ({ status: "empty" }),
};

describe("session.overview", () => {
  test("aggregates harnesses, bounded models, failing/slow model resilience, box profiles, and active sessions", async () => {
    const home = await tempHome();

    const richControl = new OverviewControl("claude", {
      listModels: async () => [
        { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic", contextWindow: 200_000 },
        { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "anthropic", contextWindow: 200_000, reasoning: true, default: true },
        { id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic", contextWindow: 200_000, reasoning: true },
      ],
    });
    const configuredOnlyControl = new OverviewControl("codex");
    const failingControl = new OverviewControl("broken", {
      listModels: async () => {
        throw new Error("auth token expired\nplease re-login");
      },
    });
    let releaseHung: ((err?: Error) => void) | undefined;
    const slowControl = new OverviewControl("slow", {
      listModels: () =>
        new Promise<readonly HarnessModel[]>((_resolve, reject) => {
          releaseHung = (err) => reject(err ?? new Error("late failure after timeout"));
        }),
    });

    const claudeInst: Harness = {
      id: harnessId("claude"),
      kind: harnessKind("claude-code"),
      machine: machineId("m-1"),
      home: "/tmp/claude",
      model: "claude-sonnet-4-5",
      effort: "high",
      sides: {
        reading: { list: true, read: true, watch: false },
        control: {
          start: true,
          resume: true,
          send: true,
          interrupt: true,
          ask: true,
          structuredOutput: true,
          launch: { model: true, effort: ["low", "medium", "high"], modes: ["ask", "auto", "full"] },
          tools: { niwaOnly: true, allow: true },
          attachments: { image: true, file: false },
          delegation: true,
        },
      },
    };
    const codexInst: Harness = {
      id: harnessId("codex"),
      kind: harnessKind("codex"),
      machine: machineId("m-1"),
      home: "/tmp/codex",
      model: "gpt-5.4",
      sides: {
        control: {
          start: true,
          resume: true,
          send: true,
          interrupt: true,
          ask: true,
          structuredOutput: false,
          launch: { model: true, effort: ["low", "high"], modes: ["ask", "full"] },
        },
      },
    };
    const brokenInst: Harness = {
      id: harnessId("broken"),
      kind: harnessKind("pi"),
      machine: machineId("m-1"),
      home: "/tmp/broken",
      sides: {
        control: {
          start: true,
          resume: false,
          send: true,
          interrupt: false,
          ask: false,
          structuredOutput: false,
          launch: { model: true, effort: [], modes: ["auto"] },
        },
      },
    };
    const slowInst: Harness = {
      id: harnessId("slow"),
      kind: harnessKind("agy"),
      machine: machineId("m-1"),
      home: "/tmp/slow",
      sides: {
        control: {
          start: true,
          resume: true,
          send: true,
          interrupt: true,
          ask: false,
          structuredOutput: false,
          launch: { model: true, effort: [], modes: ["auto"] },
        },
      },
    };
    const readOnlyInst: Harness = {
      id: harnessId("archive"),
      kind: harnessKind("archive"),
      machine: machineId("m-1"),
      home: "/tmp/archive",
      sides: {
        reading: { list: true, read: true, watch: false },
      },
    };

    const boxes = sandbox({
      adapter: "srt",
      profiles: {
        "custom-ci": { use: ["git"], net: ["ci.example.com"] },
        "git": { read: ["/custom/git"] },
      },
    });

    const host = createNiwa({ home: home.path });
    host.use(
      sessions({
        sandbox: boxes,
        box: { allow: ["project", "toolchains", "git"] },
        boxByHarness: { codex: "harness" },
        profiles: defineProfiles({
          architect: {
            harness: "claude",
            description: "Deep architecture review",
            vendor: "Anthropic",
            model: "claude-opus-4-6",
            effort: "high",
          },
        }),
        harnesses: [
          {
            instance: claudeInst,
            control: richControl,
            reading: dummyReading,
            options: { block: "claude-code", schema: z.object({ advisor: z.boolean().optional() }) },
            confinement: { inner: "os-optional", scope: "process", note: "Inner sandbox available" },
          },
          { instance: codexInst, control: configuredOnlyControl, confinement: { inner: "os-always", scope: "shell-only" } },
          { instance: brokenInst, control: failingControl },
          { instance: slowInst, control: slowControl },
          { instance: readOnlyInst, reading: dummyReading },
        ],
      }),
    );
    await host.serve();

    try {
      // Initial overview: no active sessions yet, a hung background refresh never blocks reads.
      const startedAt = performance.now();
      const overview = await host.call(sessionOverview, { modelsPerHarness: 2, includeModels: true });
      const elapsed = performance.now() - startedAt;
      expect(elapsed).toBeLessThan(2_000);

      // Harnesses sorted alphabetically.
      expect(overview.harnesses.map((h) => h.name)).toEqual(["archive", "broken", "claude", "codex", "slow"]);

      // Read-only harness omits control and models.
      const archive = overview.harnesses.find((h) => h.name === "archive")!;
      expect(archive.reading).toBe(true);
      expect(archive.control).toBeUndefined();
      expect(archive.models).toBeUndefined();
      expect(archive.modelsSource).toBeUndefined();

      // Rich harness: default model/effort/mode, compact capabilities, top 2 models sorted default-first, modelsTotal=3.
      const claude = overview.harnesses.find((h) => h.name === "claude")!;
      expect(claude).toEqual({
        name: harnessId("claude"),
        kind: harnessKind("claude-code"),
        primary: true,
        model: "claude-sonnet-4-5",
        effort: "high",
        mode: "auto",
        block: "claude-code",
        reading: true,
        control: {
          start: true,
          resume: true,
          send: true,
          interrupt: true,
          structuredOutput: true,
          model: true,
          effort: ["low", "medium", "high"],
          modes: ["ask", "auto", "full"],
          tools: ["niwa-only", "allow"],
          attachments: ["image"],
          delegation: true,
        },
        sandbox: { inner: "os-optional", supportsHarnessBox: true },
        models: [
          { id: "claude-sonnet-4-5", provider: "anthropic", reasoning: true, default: true },
          { id: "claude-haiku-4-5", provider: "anthropic" },
        ],
        modelsSource: "live",
        modelsUpdatedAt: expect.any(Number),
        modelsTotal: 3,
      });

      // Harness without listModels falls back to configured model; default mode is first declared ("ask") when "auto" is absent.
      const codex = overview.harnesses.find((h) => h.name === "codex")!;
      expect(codex.mode).toBe("ask");
      expect(codex.modelsSource).toBe("configured");
      expect(codex.models).toEqual([{ id: "gpt-5.4", default: true }]);
      expect(codex.sandbox).toEqual({ inner: "os-always", supportsHarnessBox: true });

      // Failing harness preserves the complete error without failing overview.
      const broken = overview.harnesses.find((h) => h.name === "broken")!;
      expect(broken.models).toBeUndefined();
      expect(broken.modelsError).toBe("auth token expired\nplease re-login");

      // The adapter owns the deadline.
      const slow = overview.harnesses.find((h) => h.name === "slow")!;
      expect(slow.models).toBeUndefined();
      expect(slow.refreshing).toBe(true);

      // Release the pending promise with a rejection to ensure no unhandled rejection crashes the test.
      releaseHung?.(new Error("late rejection"));
      await new Promise((resolve) => setTimeout(resolve, 15));

      // Box profiles grouped cleanly by source + sensitive subset.
      expect(overview.box.adapter).toBe("srt");
      expect(overview.box.defaultBox).toEqual({ allow: ["project", "toolchains", "git"] });
      expect(overview.box.defaultByHarness).toEqual({ codex: "harness" });
      expect(overview.box.builtins).toEqual(["project", "toolchains"]);
      expect(overview.box.profiles.host).toEqual(["custom-ci"]);
      expect(overview.box.profiles.hostOverride).toEqual(["git"]);
      expect(overview.box.profiles.builtIn).toContain("bun");
      expect(overview.box.profiles.sensitive).toContain("git-auth");
      expect(overview.box.profileDetails).toBeUndefined();

      // Sessions empty initially.
      expect(overview.sessions).toEqual({ running: 0, idle: 0 });
      expect(overview.profiles).toEqual([
        { name: "architect", harness: "claude", description: "Deep architecture review", vendor: "Anthropic" },
      ]);

      // Detail: "full" expands model names/contextWindow, harness roots/sandbox notes, profile model/effort, and box profileDetails.
      const full = await host.call(sessionOverview, { harnesses: ["claude"], detail: "full", includeModels: true });
      expect(full.profiles).toEqual([
        {
          name: "architect",
          harness: "claude",
          description: "Deep architecture review",
          vendor: "Anthropic",
          model: "claude-opus-4-6",
          effort: "high",
        },
      ]);
      expect(full.harnesses).toHaveLength(1);
      expect(full.harnesses[0]?.root).toBe("/tmp/claude");
      expect(full.harnesses[0]?.sandbox).toEqual({
        inner: "os-optional",
        supportsHarnessBox: true,
        scope: "process",
        note: "Inner sandbox available",
      });
      expect(full.harnesses[0]?.models?.[0]).toEqual({
        id: "claude-sonnet-4-5",
        name: "Claude Sonnet 4.5",
        provider: "anthropic",
        contextWindow: 200_000,
        reasoning: true,
        default: true,
      });
      expect(full.box.defaultByHarness).toBeUndefined();
      expect(full.box.profileDetails).toContainEqual({
        name: "custom-ci",
        source: "host",
        use: ["git"],
      });

      // includeModels: false skips live listModels completely.
      const callsBefore = richControl.listModelsCalls;
      const fastNoModels = await host.call(sessionOverview, { harnesses: ["claude"], includeModels: false });
      expect(richControl.listModelsCalls).toBe(callsBefore);
      expect(fastNoModels.harnesses[0]?.models).toBeUndefined();
      expect(fastNoModels.harnesses[0]?.modelsTotal).toBe(3);

      // Unknown harness id in filter is rejected clearly.
      await expect(host.call(sessionOverview, { harnesses: ["nonexistent"] })).rejects.toThrow(/unknown harness: nonexistent/i);
    } finally {
      releaseHung?.();
      await host.close();
      await home.cleanup();
    }
  });

  test("shares model snapshots between aliases and reports live running/idle session summaries", async () => {
    const home = await tempHome();
    let probeCalls = 0;
    const control = new OverviewControl("alpha", {
      listModels: async () => {
        probeCalls += 1;
        if (probeCalls > 1) throw new Error("offline");
        await new Promise((resolve) => setTimeout(resolve, 40));
        return [{ id: "m-1", default: true }];
      },
    });
    const inst: Harness = {
      id: harnessId("alpha"),
      kind: harnessKind("alpha-kind"),
      machine: machineId("m-1"),
      home: "/tmp/alpha",
      sides: {
        control: {
          start: true,
          resume: true,
          send: true,
          interrupt: true,
          ask: false,
          structuredOutput: false,
          launch: { model: true, effort: [], modes: ["auto"] },
        },
      },
    };

    const host = createNiwa({ home: home.path });
    host.use(sessions({ sandbox: openBoxes(), harnesses: [
      { instance: inst, control },
      { instance: { ...inst, id: harnessId("alpha-alias") }, control },
    ] }));
    await host.serve();

    try {
      const initial = await host.call(sessionOverview, {});
      expect(initial.harnesses[0]?.models).toBeUndefined();
      expect(initial.hint).toContain("harness.models");
      const harness = harnessId("alpha");
      await eventually(async () => (await host.call(harnessModels, { harness })).models.length === 1, 2000);
      expect(probeCalls).toBe(1);
      const cached = await host.call(harnessModels, { harness });
      const refresh = await host.call(harnessModelsRefresh, { harness });
      expect(refresh.lastError).toBe("offline");
      expect(refresh.updatedAt).toBe(cached.updatedAt);
      expect((await host.call(sessionOverview, { includeModels: true })).harnesses[0]?.models)
        .toEqual([{ id: "m-1", default: true }]);
      expect(probeCalls).toBe(2);

      // Start one running session, one idle session, and one ended session.
      const running = await host.call(sessionStart, {
        harness: "alpha",
        prompt: "working",
        model: "m-1",
        cwd: home.path,
      });
      const idle = await host.call(sessionStart, {
        harness: "alpha",
        prompt: "",
        cwd: home.path,
      });
      const toEnd = await host.call(sessionStart, {
        harness: "alpha",
        prompt: "",
        cwd: home.path,
      });
      await host.call(sessionEnd, { session: toEnd.session, reason: "done" });

      await eventually(async () => {
        const snap = await host.call(sessionOverview, { includeModels: false });
        return snap.sessions.running === 1 && snap.sessions.active?.[0]?.model === "m-1";
      });

      const snap = await host.call(sessionOverview, { includeModels: false });
      expect(snap.sessions).toEqual({
        running: 1,
        idle: 1,
        active: [
          {
            id: running.session,
            harness: "alpha",
            model: "m-1",
            cwd: home.path,
          },
        ],
      });
      expect(idle.session).not.toBe(running.session);
    } finally {
      await host.close();
      await home.cleanup();
    }
  });
});
