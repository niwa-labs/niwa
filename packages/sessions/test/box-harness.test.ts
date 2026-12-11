import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { grant, principalOf } from "@niwa-labs/core";
import type { Harness, HarnessConfinement, LifeEvent, ResumeOptions, SessionControl, SessionId, SessionState, StartOptions, StartedSession } from "@niwa-labs/harness";
import { approvalOf, harnessId, harnessKind, machineId, sessionId } from "@niwa-labs/harness";
import { HARNESS_BOX_RULE, realPlace } from "@niwa-labs/sandbox";
import { connect, createNiwa, openBoxes, tempDir, tempHome } from "@niwa-labs/testing";

import {
  SessionStarted,
  harnessGet,
  harnessList,
  sessionBoxProfiles,
  sessionResume,
  sessionStart,
  sessions,
} from "../src/index.ts";

class RecordingControl implements SessionControl {
  readonly starts: StartOptions[] = [];
  readonly resumes: (ResumeOptions | undefined)[] = [];
  gone = false;
  private seq = 0;

  constructor(private readonly id: string) {}

  async start(options: StartOptions): Promise<StartedSession> {
    this.starts.push(options);
    this.seq += 1;
    const session = sessionId(harnessId(this.id), `s-${this.seq}`);
    if (options.prompt.sections.every((s) => s.text.trim() === "")) return { session };
    return { session, first: { status: "started", turn: 1 }, mode: options.mode };
  }

  async resume(_id: SessionId, options?: ResumeOptions): Promise<void> {
    this.resumes.push(options);
    if (this.gone) this.gone = false;
  }

  async send(): Promise<{ status: "started"; turn: number }> {
    return { status: "started", turn: 1 };
  }

  async state(): Promise<SessionState> {
    return this.gone ? "unknown" : "idle";
  }

  async *life(): AsyncIterable<LifeEvent> {
    // idle
  }

  async dispose(): Promise<void> {}
}

function bindingFor(id: string, control: RecordingControl, confinement?: HarnessConfinement) {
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
  return {
    instance,
    control,
    ...(confinement === undefined ? {} : { confinement }),
  };
}

const optionalSandboxConfinement: HarnessConfinement = {
  inner: "os-optional",
  scope: "shell-only",
  note: "Confines Bash commands with built-in OS sandbox.",
  resolve: ({ mode, confinement }) =>
    confinement.boxed
      ? { inner: "off", approval: approvalOf(mode), launch: {}, enforcedBy: { reach: "box", approval: "harness" } }
      : confinement.inner === "required"
        ? { inner: "on", approval: approvalOf(mode), launch: {}, enforcedBy: { reach: "harness", approval: "harness" } }
        : { inner: "none", approval: approvalOf(mode), launch: {}, enforcedBy: { reach: "nobody", approval: "harness" } },
};

const alwaysSandboxConfinement: HarnessConfinement = {
  inner: "os-always",
  scope: "shell-only",
  note: "Confines shell commands with OS sandbox.",
  resolve: ({ mode, confinement }) =>
    confinement.boxed
      ? { inner: "off", approval: approvalOf(mode), launch: {}, enforcedBy: { reach: "box", approval: "harness" } }
      : { inner: "on", approval: approvalOf(mode), launch: {}, enforcedBy: { reach: "harness", approval: "harness" } },
};

describe("box: 'harness' and per-harness box defaults", () => {
  test("launches with harness's own OS sandbox, skips outer box, and resumes in the same mode", async () => {
    const home = await tempHome();
    const claude = new RecordingControl("claude");
    const pi = new RecordingControl("pi");
    const niwa = createNiwa({ home: home.path });
    niwa.use(
      sessions({
        sandbox: openBoxes(),
        harnesses: [
          bindingFor("claude", claude, optionalSandboxConfinement),
          bindingFor("pi", pi),
        ],
      }),
    );
    await niwa.serve();
    try {
      const started = await niwa.call(sessionStart, {
        harness: "claude",
        prompt: "",
        cwd: home.path,
        mode: "full",
        box: "harness",
      });
      expect(started.sandbox).toBe("harness");
      expect(claude.starts).toHaveLength(1);
      expect(claude.starts[0]?.box).toBeUndefined();
      expect(claude.starts[0]?.posture).toEqual({
        inner: "on",
        approval: "never",
        launch: {},
        enforcedBy: { reach: "harness", approval: "harness" },
      });

      // Cold resume keeps box: "harness" without needing to pass it again.
      claude.gone = true;
      const resumed = await niwa.call(sessionResume, { session: started.session });
      expect(resumed.coldLaunch).toBe(true);
      expect(claude.resumes).toHaveLength(1);
      expect(claude.resumes[0]?.box).toBeUndefined();
      expect(claude.resumes[0]?.posture?.inner).toBe("on");

      // A harness without its own OS sandbox refuses box: "harness" before control.start.
      await expect(
        niwa.call(sessionStart, { harness: "pi", prompt: "", cwd: home.path, box: "harness" }),
      ).rejects.toThrow(/no OS sandbox of its own/);
      expect(pi.starts).toHaveLength(0);
    } finally {
      await niwa.close();
      home.cleanup();
    }
  });

  test("per-harness box defaults select harness sandbox automatically and can be overridden back to outer box", async () => {
    const home = await tempHome();
    const codex = new RecordingControl("codex");
    const pi = new RecordingControl("pi");
    const niwa = createNiwa({ home: home.path });
    niwa.use(
      sessions({
        sandbox: openBoxes(),
        boxByHarness: { codex: "harness" },
        harnesses: [
          bindingFor("codex", codex, alwaysSandboxConfinement),
          bindingFor("pi", pi),
        ],
      }),
    );
    await niwa.serve();
    try {
      // Omitting `box` on codex picks per-harness default `"harness"` and records it in SessionStarted.
      const implicitHarness = await niwa.call(sessionStart, {
        harness: "codex",
        prompt: "",
        cwd: home.path,
      });
      expect(implicitHarness.sandbox).toBe("harness");
      expect(codex.starts[0]?.box).toBeUndefined();
      expect(codex.starts[0]?.posture?.inner).toBe("on");
      const startedRows = niwa.journal.find({ type: SessionStarted.name });
      expect(SessionStarted.schema.parse(startedRows.at(-1)!.data).box).toBe("harness");

      // Explicit outer box overrides per-harness `"harness"` default cleanly.
      const explicitOuter = await niwa.call(sessionStart, {
        harness: "codex",
        prompt: "",
        cwd: home.path,
        box: { allow: ["project"] },
      });
      expect(explicitOuter.sandbox).toBe("srt");
      expect(codex.starts[1]?.box).toBeDefined();
      expect(codex.starts[1]?.posture?.inner).toBe("off");

      // Unconfigured harness still uses host outer box default.
      const piStart = await niwa.call(sessionStart, {
        harness: "pi",
        prompt: "",
        cwd: home.path,
      });
      expect(piStart.sandbox).toBe("srt");
      expect(pi.starts[0]?.box).toBeDefined();

      // Discovery surfaces report sandbox capabilities and per-harness defaults.
      const list = await niwa.call(harnessList, {});
      expect(list.items.find((i) => i.name === "codex")?.sandbox).toEqual({
        inner: "os-always",
        supportsHarnessBox: true,
        scope: "shell-only",
      });
      const fullList = await niwa.call(harnessList, { detail: "full" });
      expect(fullList.items.find((i) => i.name === "codex")?.sandbox).toEqual({
        inner: "os-always",
        supportsHarnessBox: true,
        scope: "shell-only",
        note: "Confines shell commands with OS sandbox.",
      });
      expect(list.items.find((i) => i.name === "pi")?.sandbox).toEqual({
        inner: "none",
        supportsHarnessBox: false,
      });
      const got = await niwa.call(harnessGet, { name: "codex" });
      expect(got.sandbox?.supportsHarnessBox).toBe(true);

      const profiles = await niwa.call(sessionBoxProfiles, {});
      expect(profiles.defaultByHarness).toEqual({ codex: "harness" });
    } finally {
      await niwa.close();
      home.cleanup();
    }
  });

  test("restricted callers need box.harness to use box: 'harness'", async () => {
    const home = await tempHome();
    const claude = new RecordingControl("claude");
    const niwa = createNiwa({ home: home.path });
    niwa.use(
      sessions({
        sandbox: openBoxes(),
        harnesses: [bindingFor("claude", claude, optionalSandboxConfinement)],
      }),
    );
    await niwa.serve();
    try {
      const withoutRule = await connect({
        home: home.path,
        id: "without-rule",
        token: niwa.issueToken(principalOf("client", "without-rule"), { grant: grant(["call:session.start"]) }),
      });
      const withRule = await connect({
        home: home.path,
        id: "with-rule",
        token: niwa.issueToken(principalOf("client", "with-rule"), { grant: grant(["call:session.start", `call:${HARNESS_BOX_RULE}`]) }),
      });
      try {
        await expect(
          withoutRule.call(sessionStart, { harness: "claude", prompt: "", cwd: home.path, box: "harness" }),
        ).rejects.toThrow(`requires ${HARNESS_BOX_RULE}`);
        expect(claude.starts).toHaveLength(0);

        const started = await withRule.call(sessionStart, {
          harness: "claude",
          prompt: "",
          cwd: home.path,
          box: "harness",
        });
        expect(started.sandbox).toBe("harness");
        expect(claude.starts).toHaveLength(1);
      } finally {
        await withoutRule.close();
        await withRule.close();
      }
    } finally {
      await niwa.close();
      home.cleanup();
    }
  });

  test("outer box populates box.extraDirs only from explicit non-cwd directories", async () => {
    const home = await tempHome();
    const project = realPlace(await tempDir("extra-dirs-project"));
    const cwdSub = join(project, "sub");
    const exchangeWrite = realPlace(await tempDir("extra-dirs-write"));
    const sharedRead = realPlace(await tempDir("extra-dirs-read"));
    const extraFile = join(sharedRead, "notes.txt");
    await mkdir(cwdSub, { recursive: true });
    await writeFile(extraFile, "hello");

    const agy = new RecordingControl("agy");
    const niwa = createNiwa({ home: home.path });
    niwa.use(
      sessions({
        sandbox: openBoxes(),
        harnesses: [bindingFor("agy", agy, optionalSandboxConfinement)],
      }),
    );
    await niwa.serve();
    try {
      await niwa.call(sessionStart, {
        harness: "agy",
        prompt: "",
        cwd: project,
        box: {
          allow: [
            { write: exchangeWrite },
            { read: sharedRead },
            { read: extraFile },
            { write: cwdSub },
          ],
        },
      });
      expect(agy.starts).toHaveLength(1);
      expect(agy.starts[0]?.box?.extraDirs).toEqual([exchangeWrite, sharedRead]);
    } finally {
      await niwa.close();
      await home.cleanup();
    }
  });
});
