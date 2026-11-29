// End-to-end verification over Host + Wire + Client + MCP + CLI:
// 1. SessionRefusal.code survives wire & MCP errorText intact (including SessionBeforeStart vetoes)
// 2. Boxed session.start failures surface DenialHint[] over wire (HostError.hints), MCP errorText, and SessionLaunchObserved
// 3. MCP & CLI auto-fill `cwd` for non-read actions (session.start) and leave read actions (session.list) untouched
// 4. session.box-profiles is discoverable and callable over MCP

import { expect, test } from "bun:test";
import { mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { HostError, connect, readOwnerToken } from "@niwa-labs/client";
import { TOKEN_ENV, actionName } from "@niwa-labs/core";
import type { Harness, LifeEvent, ResumeOptions, SessionControl, SessionId, SessionState, StartOptions, StartedSession } from "@niwa-labs/harness";
import { InputNotSent, harnessId, harnessKind, machineId, sessionId } from "@niwa-labs/harness";
import { createNiwa } from "@niwa-labs/host";
import { SIGNAL_HANDLER, plugin } from "@niwa-labs/plugin";
import { sandbox, spawnAgent, useSandbox } from "@niwa-labs/sandbox";
import type { LaunchedBox, Sandbox } from "@niwa-labs/sandbox";
import { SessionBeforeStart, SessionLaunchObserved, sessions } from "@niwa-labs/sessions";
import type { SessionLaunchObservedPayload } from "@niwa-labs/sessions";
import { bail, continueSignal } from "@niwa-labs/signal";
import { eventually, tempHome } from "@niwa-labs/testing";

import { jsonOf, mcpPair, textOf } from "./fixtures/mcp-pair.ts";

const HARNESS = "erg-harness";

function passthroughSandbox(name: "srt" | "nono"): Sandbox {
  return {
    name,
    class: "process",
    available: async () => true,
    manifest: (spec) => ({
      sandbox: name,
      cwd: spec.cwd,
      env: spec.env,
      policy: { write: spec.write, devices: [], read: { except: spec.closed }, net: spec.net },
    }),
    async launch(spec, argv): Promise<LaunchedBox> {
      const child = Bun.spawn([...argv], { cwd: spec.cwd, env: { ...spec.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      return { pid: child.pid, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, exited: child.exited, kill: () => child.kill() };
    },
  };
}

class ErgFakeControl implements SessionControl {
  readonly cwds: Array<string | undefined> = [];
  failWithStderr?: string;
  failResumeWithStderr?: string;
  gone = false;

  async start(options: StartOptions): Promise<StartedSession> {
    this.cwds.push(options.cwd);
    if (this.failWithStderr !== undefined) {
      const stderr = this.failWithStderr;
      this.failWithStderr = undefined;
      if (options.box !== undefined) {
        const child = await spawnAgent({
          harness: HARNESS,
          program: "/usr/bin/true",
          args: [],
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(options.env === undefined ? {} : { env: options.env }),
          box: options.box,
        });
        await new Promise((done) => child.once("exit", done));
      }
      throw new InputNotSent(harnessId(HARNESS), "start", "boxed process failed", { stderr });
    }
    return { session: sessionId(harnessId(HARNESS), `s-${this.cwds.length}`) };
  }

  async resume(_id: SessionId, options?: ResumeOptions): Promise<void> {
    if (this.failResumeWithStderr !== undefined) {
      const stderr = this.failResumeWithStderr;
      this.failResumeWithStderr = undefined;
      if (options?.box !== undefined) {
        const child = await spawnAgent({
          harness: HARNESS,
          program: "/usr/bin/true",
          args: [],
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(options.env === undefined ? {} : { env: options.env }),
          box: options.box,
        });
        await new Promise((done) => child.once("exit", done));
      }
      throw new InputNotSent(harnessId(HARNESS), "resume", "boxed resume failed", { stderr });
    }
  }
  async send(): Promise<{ status: "started"; turn: number }> {
    return { status: "started", turn: 1 };
  }
  async state(): Promise<SessionState> {
    return this.gone ? "unknown" : "idle";
  }
  async *life(): AsyncIterable<LifeEvent> {}
}

function ergHarness(): Harness {
  return {
    id: harnessId(HARNESS),
    kind: harnessKind("erg-kind"),
    machine: machineId("m-1"),
    home: "/tmp/erg-home",
    sides: {
      control: {
        start: true,
        resume: true,
        send: true,
        interrupt: false,
        ask: false,
        structuredOutput: false,
        launch: { model: false, effort: [], modes: [] },
      },
    },
  };
}

test("wire & MCP preserve SessionRefusal.code and DenialHint[], auto-fill cwd safely, and expose session.box-profiles", async () => {
  const home = await tempHome();
  const dir = join(home.path, "project");
  await mkdir(dir, { recursive: true });
  const workDir = await realpath(dir);
  const control = new ErgFakeControl();
  const observed: SessionLaunchObservedPayload[] = [];
  let veto = false;

  const gate = plugin("erg-gate", (api) => {
    api.offer(SIGNAL_HANDLER, {
      signal: SessionBeforeStart,
      run: () => (veto ? bail({ code: "maintenance-lock", reason: "starts paused" }) : continueSignal()),
    });
    api.offer(SIGNAL_HANDLER, {
      signal: SessionLaunchObserved,
      run: (event: SessionLaunchObservedPayload) => {
        observed.push(event);
      },
    });
  });

  const restoreSandbox = useSandbox("srt", passthroughSandbox("srt"));
  const niwa = createNiwa({ home: home.path });
  niwa.use(
    sessions({
      harnesses: [{ instance: ergHarness(), control }],
      sandbox: sandbox({ adapter: "srt", profiles: { "erg-extra": { use: ["git"] } } }),
      box: { allow: ["project", "toolchains", "git"] },
    }),
    gate,
  );
  await niwa.serve();

  const beforeCwd = process.cwd();
  process.chdir(workDir);
  const owner = readOwnerToken(home.path);
  const client = await connect({ home: home.path, client: "erg-test", ...(owner === undefined ? {} : { token: owner }) });
  const pair = await mcpPair(home.path);

  try {
    // 1. SessionRefusal.code ("empty-prompt") arrives intact on HostError.code and MCP errorText.
    let caught: unknown;
    try {
      await client.call(actionName("session.start"), {
        harness: HARNESS,
        prompt: "",
        schema: { type: "object" },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(HostError);
    expect((caught as HostError).code).toBe("empty-prompt");

    const mcpEmpty = await pair.client.callTool({
      name: "session_start",
      arguments: { harness: HARNESS, prompt: "", schema: { type: "object" } },
    });
    expect(mcpEmpty.isError).toBe(true);
    expect(textOf(mcpEmpty)).toContain('"code":"empty-prompt"');

    // 2. SessionBeforeStart bail refusal code flows cleanly over wire & MCP.
    veto = true;
    const mcpVeto = await pair.client.callTool({
      name: "session_start",
      arguments: { harness: HARNESS, prompt: "hi" },
    });
    expect(mcpVeto.isError).toBe(true);
    expect(textOf(mcpVeto)).toContain("starts paused");
    expect(textOf(mcpVeto)).toContain('"code":"maintenance-lock"');
    veto = false;

    // 3. Boxed session.start failure surfaces DenialHint[] over wire (HostError.hints), MCP errorText, and SessionLaunchObserved.
    const outside = join(await realpath(homedir()), "niwa-erg-outside.txt");
    control.failWithStderr = `bash: line 1: ${outside}: Operation not permitted\n`;
    let boxErr: unknown;
    try {
      await client.call(actionName("session.start"), { harness: HARNESS, prompt: "hi", cwd: workDir });
    } catch (err) {
      boxErr = err;
    }
    expect(boxErr).toBeInstanceOf(HostError);
    expect((boxErr as HostError).code).toBe("InputNotSent");
    expect((boxErr as HostError).hints).toEqual([
      expect.objectContaining({ op: "write", target: outside, why: "not-granted" }),
    ]);
    await eventually(() => observed.some((e) => e.outcome === "failed" && (e.hints?.length ?? 0) > 0));
    const observedFailure = observed.find((e) => e.outcome === "failed" && (e.hints?.length ?? 0) > 0);
    expect(observedFailure?.hints?.[0]).toMatchObject({ op: "write", path: outside, verdict: "not-granted" });

    control.failWithStderr = `bash: line 1: ${outside}: Operation not permitted\n`;
    const mcpBoxErr = await pair.client.callTool({
      name: "session_start",
      arguments: { harness: HARNESS, prompt: "hi", cwd: workDir },
    });
    expect(mcpBoxErr.isError).toBe(true);
    expect(textOf(mcpBoxErr)).toContain('"hints"');
    expect(textOf(mcpBoxErr)).toContain(outside);

    // 4. MCP auto-fills `cwd` on non-read `session_start` and does NOT inject `cwd` on read `session_list`.
    const started = await pair.client.callTool({
      name: "session_start",
      arguments: { harness: HARNESS, prompt: "hi" },
    });
    expect(started.isError).toBeFalsy();
    const startJson = jsonOf(started) as { cwd?: string; sandbox?: string; session: string };
    expect(startJson.cwd).toBe(workDir);
    expect(startJson.sandbox).toBe("srt");

    // 4b. Boxed cold resume failure also surfaces DenialHint[] over wire (HostError.hints) and SessionLaunchObserved.
    control.gone = true;
    control.failResumeWithStderr = `bash: line 1: ${outside}: Operation not permitted\n`;
    let resumeBoxErr: unknown;
    try {
      await client.call(actionName("session.resume"), { session: startJson.session, prompt: "retry" });
    } catch (err) {
      resumeBoxErr = err;
    }
    control.gone = false;
    expect(resumeBoxErr).toBeInstanceOf(HostError);
    expect((resumeBoxErr as HostError).code).toBe("InputNotSent");
    expect((resumeBoxErr as HostError).hints).toEqual([
      expect.objectContaining({ op: "write", target: outside, why: "not-granted" }),
    ]);
    await eventually(() => observed.some((e) => e.stage === "resume" && e.outcome === "failed" && (e.hints?.length ?? 0) > 0));
    const observedResumeFailure = observed.find((e) => e.stage === "resume" && e.outcome === "failed" && (e.hints?.length ?? 0) > 0);
    expect(observedResumeFailure?.hints?.[0]).toMatchObject({ op: "write", path: outside, verdict: "not-granted" });

    // Start a second session in a different directory, then call session_list WITHOUT cwd from workDir:
    // both sessions must appear because MCP did NOT inject workDir as a cwd filter!
    const otherDir = join(home.path, "other");
    await mkdir(otherDir, { recursive: true });
    await pair.client.callTool({
      name: "session_start",
      arguments: { harness: HARNESS, prompt: "hi", cwd: otherDir },
    });
    const listed = jsonOf(await pair.client.callTool({ name: "session_list", arguments: {} })) as {
      sessions: Array<{ cwd?: string }>;
    };
    expect(listed.sessions).toHaveLength(2);

    // 5. session_box_profiles is callable over MCP and returns host profile + builtins.
    const profiles = jsonOf(await pair.client.callTool({ name: "session_box_profiles", arguments: {} })) as {
      builtins: string[];
      profiles: Array<{ name: string; source: string }>;
    };
    expect(profiles.builtins).toEqual(["project", "toolchains"]);
    expect(profiles.profiles).toContainEqual(expect.objectContaining({ name: "erg-extra", source: "host" }));

    // 6. CLI also auto-fills `cwd` for `session.start` (non-read) and does NOT inject `cwd` for `session.list` (read).
    const { [TOKEN_ENV]: _ignored, ...env } = process.env;
    const cliRun = async (args: string[]) => {
      const child = Bun.spawn(
        [process.execPath, new URL("../bin/niwa.ts", import.meta.url).pathname, "--home", home.path, "--json", ...args],
        { cwd: workDir, env, stdout: "pipe", stderr: "pipe" },
      );
      const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(await child.exited, err).toBe(0);
      return JSON.parse(out);
    };
    const cliStarted = (await cliRun([
      "session.start",
      "--harness", HARNESS,
      "--prompt", "from-cli",
    ])) as { cwd?: string; sandbox?: string };
    expect(cliStarted.cwd).toBe(workDir);
    expect(cliStarted.sandbox).toBe("srt");

    const cliListed = (await cliRun(["session.list"])) as { sessions: unknown[] };
    expect(cliListed.sessions).toHaveLength(3);
  } finally {
    restoreSandbox();
    process.chdir(beforeCwd);
    await pair.close();
    await client.close();
    await niwa.close();
    await home.cleanup();
  }
}, 30_000);
