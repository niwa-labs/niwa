import { describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Harness, HarnessConfinement, LifeEvent, ResumeOptions, SessionControl, SessionId, SessionState, StartOptions, StartedSession } from "@niwa-labs/harness";
import { approvalOf, harnessId, harnessKind, machineId, sessionId } from "@niwa-labs/harness";
import { createNiwa, openBoxes, tempHome } from "@niwa-labs/testing";

import { sessionPreflight, sessionResume, sessionStart, sessions } from "../src/index.ts";

class StubControl implements SessionControl {
  readonly starts: StartOptions[] = [];
  readonly resumes: (ResumeOptions | undefined)[] = [];
  gone = false;
  private seq = 0;

  constructor(private readonly id: string) {}

  async start(options: StartOptions): Promise<StartedSession> {
    this.starts.push(options);
    this.seq += 1;
    return { session: sessionId(harnessId(this.id), `s-${this.seq}`) };
  }

  async resume(_id: SessionId, options?: ResumeOptions): Promise<void> {
    this.resumes.push(options);
    this.gone = false;
  }

  async send(): Promise<{ status: "started"; turn: number }> {
    return { status: "started", turn: 1 };
  }

  async state(): Promise<SessionState> {
    return this.gone ? "unknown" : "idle";
  }

  async *life(): AsyncIterable<LifeEvent> {}
  async dispose(): Promise<void> {}
}

const sandboxConfinement: HarnessConfinement = {
  inner: "os-always",
  resolve: ({ mode, confinement }) =>
    confinement.boxed
      ? { inner: "off", approval: approvalOf(mode), launch: {}, enforcedBy: { reach: "box", approval: "harness" } }
      : { inner: "on", approval: approvalOf(mode), launch: {}, enforcedBy: { reach: "harness", approval: "harness" } },
};

function makeBinding(id: string, control: StubControl) {
  const instance: Harness = {
    id: harnessId(id),
    kind: harnessKind(id),
    machine: machineId("local"),
    home: `/tmp/${id}-home`,
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: false,
        ask: false,
        structuredOutput: false,
        launch: { model: false, effort: [], modes: ["ask", "auto", "full"] },
      },
    },
  };
  return { instance, control, confinement: sandboxConfinement };
}

describe("sessionPreflight plugin", () => {
  test("fails fast on missing cwd, file-as-cwd, missing binary, and custom checks without spawning harness", async () => {
    const home = await tempHome();
    const control = new StubControl("codex");
    const filePath = join(home.path, "not-a-dir.txt");
    writeFileSync(filePath, "hello");
    let customBlock = false;

    const niwa = createNiwa({ home: home.path });
    niwa.use(
      sessionPreflight({
        binaries: { codex: "/nonexistent/path/to/codex-bin" },
        checks: [
          (ctx) => (customBlock ? { code: "preflight-custom", reason: `blocked ${ctx.stage} on ${ctx.harness}` } : undefined),
        ],
      }),
      sessions({
        sandbox: openBoxes(),
        boxByHarness: { codex: "harness" },
        harnesses: [makeBinding("codex", control)],
      }),
    );
    await niwa.serve();
    try {
      // 1. Missing directory fails with preflight-cwd-missing.
      await expect(
        niwa.call(sessionStart, { harness: "codex", prompt: "", cwd: join(home.path, "does-not-exist") }),
      ).rejects.toMatchObject({ code: "preflight-cwd-missing" });

      // 2. File passed as cwd fails with preflight-cwd-not-directory.
      await expect(
        niwa.call(sessionStart, { harness: "codex", prompt: "", cwd: filePath }),
      ).rejects.toMatchObject({ code: "preflight-cwd-not-directory" });

      // 3. Valid cwd still fails on missing configured binary.
      await expect(
        niwa.call(sessionStart, { harness: "codex", prompt: "", cwd: home.path }),
      ).rejects.toMatchObject({ code: "preflight-binary-missing" });

      expect(control.starts).toHaveLength(0);
    } finally {
      await niwa.close();
      home.cleanup();
    }

    // 4. Valid binary + valid cwd succeeds, warm resume skips preflight, cold resume checks again.
    const home2 = await tempHome();
    const workdir = join(home2.path, "work");
    const control2 = new StubControl("codex");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(workdir, { recursive: true });
    customBlock = false;

    const niwa2 = createNiwa({ home: home2.path });
    niwa2.use(
      sessions({
        sandbox: openBoxes(),
        boxByHarness: { codex: "harness" },
        harnesses: [makeBinding("codex", control2)],
      }),
      sessionPreflight({
        binaries: { codex: process.execPath },
        checks: [
          (ctx) => (customBlock ? { code: "preflight-custom", reason: `blocked ${ctx.stage}` } : undefined),
        ],
      }),
    );
    await niwa2.serve();
    try {
      const started = await niwa2.call(sessionStart, { harness: "codex", prompt: "", cwd: workdir });
      expect(control2.starts).toHaveLength(1);

      // Warm resume does not run preflight even if customBlock is true (coldLaunch:false is omitted in summary mode).
      customBlock = true;
      const warm = await niwa2.call(sessionResume, { session: started.session });
      expect(warm.coldLaunch).toBeUndefined();
      const warmFull = await niwa2.call(sessionResume, { session: started.session, detail: "full" });
      expect(warmFull.coldLaunch).toBe(false);

      // Cold resume runs preflight and vetoes via custom check.
      control2.gone = true;
      await expect(
        niwa2.call(sessionResume, { session: started.session }),
      ).rejects.toMatchObject({ code: "preflight-custom" });

      // Cold resume also catches deleted cwd.
      customBlock = false;
      rmSync(workdir, { recursive: true, force: true });
      await expect(
        niwa2.call(sessionResume, { session: started.session }),
      ).rejects.toMatchObject({ code: "preflight-cwd-missing" });
    } finally {
      await niwa2.close();
      home2.cleanup();
    }
  });
});
