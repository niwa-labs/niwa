import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { actionName, toJsonSchema } from "@niwa-labs/core";
import type { Harness, LifeEvent, ResumeOptions, SessionControl, SessionId, SessionState, StartOptions, StartedSession } from "@niwa-labs/harness";
import { InputNotSent, harnessId, harnessKind, machineId, sessionId } from "@niwa-labs/harness";
import { SIGNAL_HANDLER, plugin } from "@niwa-labs/plugin";
import { sandbox } from "@niwa-labs/sandbox";
import { bail, continueSignal } from "@niwa-labs/signal";
import { createNiwa, eventually, openBoxes, tempHome } from "@niwa-labs/testing";

import {
  SessionBeforeResume,
  SessionBeforeStart,
  SessionEnvironmentPrepared,
  SessionLaunchObserved,
  sessionBoxProfiles,
  sessionResume,
  sessionStart,
  sessions,
} from "../src/index.ts";
import type { SessionLaunchObservedPayload } from "../src/index.ts";

const HARNESS = "sig-harness";

class FakeControl implements SessionControl {
  readonly starts: StartOptions[] = [];
  readonly resumes: (ResumeOptions | undefined)[] = [];
  gone = false;
  failNextStart?: Error;
  private turn = 0;
  private readonly queue: LifeEvent[] = [];
  private wake?: () => void;
  private over = false;

  async start(options: StartOptions): Promise<StartedSession> {
    this.starts.push(options);
    if (this.failNextStart !== undefined) {
      const err = this.failNextStart;
      this.failNextStart = undefined;
      throw err;
    }
    const id = sessionId(harnessId(HARNESS), "s-1");
    if (options.prompt.sections.every((s) => s.text.trim() === "")) return { session: id };
    this.turn += 1;
    this.queue.push({ kind: "turn-started", turn: this.turn });
    return { session: id, first: { status: "started", turn: this.turn }, mode: options.mode };
  }

  async resume(_id: SessionId, options?: ResumeOptions): Promise<void> {
    this.resumes.push(options);
    if (this.gone) {
      this.gone = false;
      this.turn = 0;
    }
    if (options?.prompt && options.prompt.sections.some((s) => s.text.trim() !== "")) {
      this.turn += 1;
      this.queue.push({ kind: "turn-started", turn: this.turn });
    }
  }

  async send(): Promise<{ status: "started"; turn: number }> {
    this.turn += 1;
    return { status: "started", turn: this.turn };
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

  async dispose(): Promise<void> {
    this.over = true;
    this.wake?.();
  }
}

function makeHarness(): Harness {
  return {
    id: harnessId(HARNESS),
    kind: harnessKind("sig-kind"),
    machine: machineId("m-1"),
    home: "/tmp/sig-home",
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: false,
        ask: false,
        structuredOutput: false,
        launch: { model: true, effort: ["low", "high"], modes: ["ask", "auto", "full"] },
      },
    },
  };
}

describe("sessions signal consumer & ergonomics", () => {
  test("session.start and session.resume input JSON schemas carry rich field descriptions", () => {
    const startSchema = toJsonSchema(sessionStart.input, "input") as {
      properties: Record<string, { description?: string }>;
      additionalProperties?: { description?: string };
    };
    for (const field of [
      "harness", "prompt", "effects", "model", "effort", "mode", "cwd",
      "visible", "box", "tools", "operation", "schema", "stuckAfter",
    ]) {
      expect(startSchema.properties[field]?.description, `missing description on ${field}`).toBeTruthy();
    }
    expect(startSchema.properties["harness"]?.description).toContain("harness.list");
    expect(sessionStart.description).toContain("session.box-profiles");
    expect(startSchema.properties["box"]?.description).toBeTruthy();
    expect(startSchema.additionalProperties?.description).toContain("harness.get");

    const resumeSchema = toJsonSchema(sessionResume.input, "input") as { properties: Record<string, { description?: string }> };
    for (const field of ["session", "prompt", "visible"]) {
      expect(resumeSchema.properties[field]?.description, `missing description on resume.${field}`).toBeTruthy();
    }
  });

  test("SessionBeforeStart & SessionBeforeResume bail vetoes and SessionLaunchObserved work in any install order", async () => {
    const home = await tempHome();
    const control = new FakeControl();
    const observed: SessionLaunchObservedPayload[] = [];
    let blockStart = true;
    let blockResume = false;

    const beforePlugin = plugin("policy-before", (api) => {
      api.offer(SIGNAL_HANDLER, {
        signal: SessionBeforeStart,
        id: "veto-start",
        run: (payload: { harness: string }) =>
          blockStart ? bail({ code: "policy-blocked", reason: `blocked ${payload.harness}` }) : continueSignal(),
      });
    });

    const afterPlugin = plugin("policy-after", (api) => {
      api.offer(SIGNAL_HANDLER, {
        signal: SessionBeforeResume,
        id: "veto-resume",
        run: () => (blockResume ? bail({ code: "resume-blocked", reason: "maintenance window" }) : continueSignal()),
      });
      api.offer(SIGNAL_HANDLER, {
        signal: SessionLaunchObserved,
        id: "audit-launch",
        run: (event: SessionLaunchObservedPayload) => {
          observed.push(event);
        },
      });
    });

    const niwa = createNiwa({ home: home.path });
    // Install one signal provider BEFORE sessions and one AFTER sessions.
    niwa.use(
      beforePlugin,
      sessions({
        harnesses: [{ instance: makeHarness(), control }],
        sandbox: openBoxes(),
      }),
      afterPlugin,
    );
    await niwa.serve();

    try {
      // 1. Vetoed start throws SessionRefusal with custom code and never touches harness control.
      await expect(
        niwa.call(actionName("session.start"), { harness: HARNESS, prompt: "hello", cwd: home.path }),
      ).rejects.toMatchObject({ code: "policy-blocked", message: `blocked ${HARNESS}` });
      expect(control.starts).toHaveLength(0);
      await eventually(() => observed.length === 1);
      expect(observed[0]).toMatchObject({
        stage: "start",
        outcome: "refused",
        harness: HARNESS,
        refusalCode: "policy-blocked",
        sandbox: "srt",
      });

      // 2. Allowed start succeeds and returns enriched metadata (cwd, mode, sandbox).
      blockStart = false;
      const started = (await niwa.call(actionName("session.start"), {
        harness: HARNESS,
        prompt: "go",
        cwd: home.path,
        mode: "auto",
        operation: "op-start-1",
      })) as z.output<typeof sessionStart.output>;
      expect(started).toMatchObject({
        ref: `${HARNESS} s-1`,
        cwd: home.path,
        mode: "auto",
        sandbox: "srt",
        handle: { operation: "op-start-1" },
      });
      expect(started.operation).toBeUndefined();
      // Idempotent retry returns the exact same enriched object.
      const replayed = await niwa.call(actionName("session.start"), {
        harness: HARNESS,
        prompt: "go",
        cwd: home.path,
        mode: "auto",
        operation: "op-start-1",
      });
      expect(replayed).toEqual(started);

      await eventually(() => observed.length === 2);
      expect(observed[1]).toMatchObject({
        stage: "start",
        outcome: "started",
        harness: HARNESS,
        session: started.session,
        cwd: home.path,
        mode: "auto",
        sandbox: "srt",
      });

      // 3. Vetoed resume throws SessionRefusal and never touches control.resume.
      blockResume = true;
      await expect(
        niwa.call(actionName("session.resume"), { session: started.session }),
      ).rejects.toMatchObject({ code: "resume-blocked", message: "maintenance window" });
      expect(control.resumes).toHaveLength(0);
      await eventually(() => observed.length === 3);
      expect(observed[2]).toMatchObject({
        stage: "resume",
        outcome: "refused",
        refusalCode: "resume-blocked",
      });

      // 4. Allowed cold resume with a real prompt returns enriched fields + handle usable with session.turn-wait.
      blockResume = false;
      control.gone = true;
      const resumed = (await niwa.call(actionName("session.resume"), {
        session: started.session,
        prompt: "continue work",
      })) as z.output<typeof sessionResume.output>;
      expect(resumed).toMatchObject({
        resumed: true,
        session: started.session,
        ref: started.ref,
        cwd: home.path,
        mode: "auto",
        coldLaunch: true,
        receipt: { status: "started", turn: 2 },
        handle: { session: started.ref, turn: 2 },
      });
      expect(resumed.handle?.operation).toBeTruthy();
      expect(resumed.operation).toBeUndefined();

      // Complete turn 1 (local to the restarted process, mapped to session turn 2) and wait via handle.
      control.pushLife({ kind: "turn-ended", turn: 1, outcome: "completed", answer: "resumed answer" });
      const waited = await niwa.call(actionName("session.turn-wait"), {
        ...resumed.handle!,
        timeoutMs: 5_000,
      });
      expect(waited).toEqual({ status: "completed", value: "resumed answer" });

      await eventually(() => observed.length === 4);
      expect(observed[3]).toMatchObject({
        stage: "resume",
        outcome: "resumed",
        session: started.session,
      });

      // 5. Failed launch observes outcome "failed".
      control.failNextStart = new InputNotSent(harnessId(HARNESS), "start", "boom");
      await expect(
        niwa.call(actionName("session.start"), { harness: HARNESS, prompt: "fail", cwd: home.path }),
      ).rejects.toThrow("boom");
      await eventually(() => observed.length === 5);
      expect(observed[4]).toMatchObject({ stage: "start", outcome: "failed", harness: HARNESS });
    } finally {
      await niwa.close();
      await home.cleanup();
    }
  });

  test("session.box-profiles returns adapter, defaultBox, builtins, and host + built-in profiles", async () => {
    const home = await tempHome();
    const control = new FakeControl();
    const boxes = sandbox({
      adapter: "nono",
      profiles: { "custom-ci": { use: ["git"], net: ["ci.example.com"] } },
    });
    const niwa = createNiwa({ home: home.path });
    niwa.use(
      sessions({
        harnesses: [{ instance: makeHarness(), control }],
        sandbox: boxes,
        box: { allow: ["project", "toolchains", "git"] },
      }),
    );
    await niwa.serve();
    try {
      const result = (await niwa.call(sessionBoxProfiles.name, {})) as z.output<typeof sessionBoxProfiles.output>;
      expect(result.adapter).toBe("nono");
      expect(result.defaultBox).toEqual({ allow: ["project", "toolchains", "git"] });
      expect(result.builtins).toEqual(["project", "toolchains"]);
      expect(result.profiles).toContainEqual({
        name: "custom-ci",
        source: "host",
        use: ["git"],
      });
      expect(result.profiles.some((p) => p.name === "git-auth" && p.sensitive === true)).toBe(true);
    } finally {
      await niwa.close();
      await home.cleanup();
    }
  });

  test("session.start returns environmentRevision when environmentContext is enabled and preserves it on retry, and a veto writes no prepared record", async () => {
    const home = await tempHome();
    const control = new FakeControl();
    let veto = true;
    const gate = plugin("env-veto", (api) => {
      api.offer(SIGNAL_HANDLER, {
        signal: SessionBeforeStart,
        run: () => (veto ? bail({ code: "env-vetoed", reason: "blocked before prepare" }) : continueSignal()),
      });
    });
    const niwa = createNiwa({ home: home.path });
    niwa.use(
      sessions({
        harnesses: [{ instance: makeHarness(), control }],
        sandbox: openBoxes(),
        environmentContext: {},
      }),
      gate,
    );
    await niwa.serve();
    try {
      await expect(
        niwa.call(actionName("session.start"), {
          harness: HARNESS,
          prompt: "hi",
          cwd: home.path,
        }),
      ).rejects.toMatchObject({ code: "env-vetoed", message: "blocked before prepare" });
      const preparedBefore = await niwa.records.read({ types: [SessionEnvironmentPrepared.name] });
      expect(preparedBefore).toHaveLength(0);

      veto = false;
      const first = (await niwa.call(actionName("session.start"), {
        harness: HARNESS,
        prompt: "hi",
        cwd: home.path,
        operation: "op-env-1",
      })) as z.output<typeof sessionStart.output>;
      expect(first.environmentRevision).toBeTruthy();
      expect(typeof first.environmentRevision).toBe("string");

      const replayed = await niwa.call(actionName("session.start"), {
        harness: HARNESS,
        prompt: "hi",
        cwd: home.path,
        operation: "op-env-1",
      });
      expect(replayed).toEqual(first);
    } finally {
      await niwa.close();
      await home.cleanup();
    }
  });
});
