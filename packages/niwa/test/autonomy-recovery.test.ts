import { expect, test } from "bun:test";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { run as cli } from "@niwa-labs/cli";
import { TOKEN_ENV, action, grant, principalOf } from "@niwa-labs/core";
import type { Token } from "@niwa-labs/core";
import { InputNotSent, InputPossiblySent, harnessId, harnessKind, machineId, sessionId } from "@niwa-labs/harness";
import type { LifeEvent, ResumeOptions, SessionControl, SessionId, StartOptions } from "@niwa-labs/harness";
import { createMcpServer } from "@niwa-labs/mcp";
import { plugin } from "@niwa-labs/plugin";
import { useSandbox } from "@niwa-labs/sandbox";
import { sessionGet, sessionRecover, sessionRecoveryInspect, sessionSend, sessionTurnWait } from "@niwa-labs/sessions/records";
import { connect, connectAsOwner, createNiwa, eventually, openBoxes, ownerTokenOf, sessions, tempHome, unconfined } from "@niwa-labs/testing";
import { workflow } from "@niwa-labs/workflow";
import { workflowCancel, workflowInspect, workflowStart, workflowWait } from "@niwa-labs/workflow/records";
import { z } from "zod";

const harness = harnessId("recovery-test");
const native = sessionId(harness, "dialogue-before-stop");

class Control implements SessionControl {
  readonly contextChannels = { turnContext: true, emptyStart: true };
  readonly messages: { id: SessionId; message: string }[] = [];
  readonly attached: { id: SessionId; options: ResumeOptions }[] = [];
  readonly attachEntered = Promise.withResolvers<void>();
  readonly allowAttach = Promise.withResolvers<void>();
  originalToken?: Token;
  failSend?: "uncertain" | "unsent";
  refuseAttach = false;
  private stream?: ReadableStream<LifeEvent>;
  private events?: ReadableStreamDefaultController<LifeEvent>;
  private live = false;
  private turns = 0;

  private open() {
    this.live = true;
    this.turns = 0;
    this.stream = new ReadableStream({ start: controller => { this.events = controller; } });
  }
  async start(options: StartOptions) {
    this.originalToken = options.env?.[TOKEN_ENV] as Token;
    this.open();
    return { session: native };
  }
  async resume() { throw new Error("the old resume path must not be used"); }
  async attachIdle(id: SessionId, options: ResumeOptions) {
    if (this.live) throw new Error("already has a writer");
    this.attached.push({ id, options });
    this.attachEntered.resolve();
    await this.allowAttach.promise;
    if (this.refuseAttach) throw new Error("the old native turn is active");
    this.open();
  }
  async send(id: SessionId, message: string) {
    if (this.failSend === "unsent") throw new InputNotSent(harness, "send", "temporarily unavailable before dispatch");
    this.messages.push({ id, message });
    if (this.failSend === "uncertain") throw new InputPossiblySent(harness, "send", "lost after dispatch");
    const turn = ++this.turns;
    this.events?.enqueue({ kind: "turn-started", turn });
    this.events?.enqueue({ kind: "turn-ended", turn, answer: "the same conversation" });
    return { status: "started" as const, turn };
  }
  async interrupt() {}
  async ask(): Promise<never> { throw new Error("unexpected ask"); }
  life() { return this.stream!; }
  async state() { return this.live ? "idle" as const : "unknown" as const; }
  async close() {
    this.live = false;
    this.events?.close();
    this.events = undefined;
  }
  async dispose() { await this.close(); }
}

const probe = action("recovery.probe", {
  description: "Verify the authority granted to the recovered session.",
  input: z.object({}), output: z.string(), recovery: "repeat", effect: "read",
  run: () => "new authority",
});

async function fixture(environmentContext = false) {
  const home = await tempHome();
  const restore = useSandbox("srt", unconfined());
  let host: ReturnType<typeof createNiwa> | undefined;
  let writes = 0;
  const fail = action("recovery.fail", {
    description: "Simulate a write whose reply never arrived.",
    input: z.object({}), output: z.null(), recovery: "do-not-repeat", effect: "write", world: "external",
    run: () => { writes++; throw new Error("response lost after write"); },
  });

  const serve = async (control: Control) => {
    const instance = {
      id: harness, kind: harnessKind("recovery-fixture"), machine: machineId("local-test"), home: home.path,
      sides: { control: { start: true, resume: true, send: true, interrupt: true, ask: true, structuredOutput: true, launch: { model: false, effort: [], modes: [] } } },
    };
    host = createNiwa({ home: home.path });
    host.use(sessions({
      harnesses: [{ instance, control }],
      sandbox: openBoxes(),
      ...(environmentContext ? { environmentContext: {} } : {}),
      niwaMcp: { command: "niwa", args: ["mcp"] },
    }), workflow({ harnesses: [harness] }), plugin("recovery-fixture", api => { api.action(fail); api.action(probe); }));
    await host.serve();
    return host;
  };
  const cleanup = async () => {
    await host?.close();
    restore();
    await home.cleanup();
  };

  const control = new Control();
  try {
    const host = await serve(control);
    const file = join(home.path, "workflow.js");
    await Bun.write(file, `export default workflow({ uses: ["session.start.recovery-test", "recovery.fail"] }, async () => {
      await session({ harness: "recovery-test", cwd: ${JSON.stringify(home.path)} });
      await call("recovery.fail", {}, { label: "external-write" });
    });`);
    const { run } = await host.call(workflowStart, { file });
    await host.call(workflowWait, { run, timeoutMs: 10_000 });
    const inspection = await host.call(workflowInspect, { run });
    expect(inspection.diagnosis).toMatchObject({
      cause: "step-failed",
      step: { action: "recovery.fail", key: "label:external-write", error: "response lost after write" },
      uncertainEffects: [expect.objectContaining({ action: "recovery.fail", reason: "effect-possible" })],
    });
    const original = inspection.sessions[0]!;
    expect(original.ref).toBe(`${harness} ${native.native}`);
    expect((await host.call(sessionRecoveryInspect, { session: original.id })).blockers).toContain("execution-grant-open");
    await host.call(workflowCancel, { run });
    await eventually(async () => (await host.call(sessionRecoveryInspect, { session: original.id })).blockers.length === 0, 8_000);
    const ready = await host.call(sessionRecoveryInspect, { session: original.id });
    const input = {
      session: original.id, operation: "recover-01", version: ready.version,
      evidence: "Compared workflow.inspect's operation against the external receipt before issuing any follow-up.",
      message: "Continue this dialogue using the confirmed receipt.", visible: { actions: ["recovery.probe"] },
    };
    return { home, host, run, original, input, control, serve, cleanup, writes: () => writes };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

test("CLI diagnoses, MCP recovers the exact native session once, and a fresh capability serves its next turn", async () => {
  const f = await fixture(true);
  const owner = await connectAsOwner(f.home.path);
  const mcp = createMcpServer({ home: f.home.path, token: ownerTokenOf(f.home.path) });
  const mcpClient = new Client({ name: "recovery-test", version: "1" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  try {
    const result = await cli({ home: f.home.path, token: ownerTokenOf(f.home.path), command: "session.recovery-inspect", args: ["--session", f.original.id], json: true }, () => {});
    expect(result.code).toBe(0);
    expect(result.output).toBeTruthy();
    expect(JSON.parse(result.output)).toMatchObject({ version: f.input.version, blockers: [] });
    const diagnosed = await cli({ home: f.home.path, token: ownerTokenOf(f.home.path), command: "workflow.inspect", args: ["--run", f.run], json: true }, () => {});
    expect(JSON.parse(diagnosed.output).diagnosis).toMatchObject({ cause: "cancelled", uncertainEffects: [expect.objectContaining({ action: "recovery.fail" })] });
    await expect(owner.call(sessionRecover, { ...f.input, version: f.input.version - 1 })).rejects.toThrow("changed");

    const limitedToken = f.host.issueToken(principalOf("session", "foreign"), { grant: grant(["session.recover", "session.recovery-inspect", "session.send"]) });
    const foreign = await connect({ home: f.home.path, id: "foreign", token: limitedToken });
    try {
      await expect(foreign.call(sessionRecover, f.input)).rejects.toThrow("only the owner");
      await mcp.server.connect(serverSide);
      await mcpClient.connect(clientSide);
      expect((await mcpClient.listTools()).tools.map(t => t.name)).toContain("session_recover");
      const first = mcpClient.callTool({ name: "session_recover", arguments: f.input });
      await f.control.attachEntered.promise;
      await expect(owner.call(sessionRecover, { ...f.input, operation: "another-coordinator" })).rejects.toThrow("recovering");
      f.control.allowAttach.resolve();
      const response = await first;
      expect(response.isError).not.toBe(true);
      const receipt = await owner.call(sessionRecover, f.input);
      expect(receipt.status).toBe("accepted");
      if (receipt.status !== "accepted") throw new Error(receipt.reason);
      expect(receipt.ref).toBe(f.original.ref);
      expect(await owner.call(sessionTurnWait, { ...receipt.handle, timeoutMs: 2_000 })).toMatchObject({
        status: "completed", value: "the same conversation",
      });
      expect(f.control.attached.map(({ id }) => id)).toEqual([native]);
      expect(f.control.messages).toHaveLength(1);
      expect(f.control.messages[0]?.id).toEqual(native);
      expect(f.control.messages[0]?.message).toEndWith(f.input.message);
      expect(f.control.messages[0]?.message).toContain(f.control.attached[0]!.options.env!.TMPDIR!);
      expect((await owner.call(sessionGet, { id: f.original.id })).session?.run).toBeUndefined();
      expect(f.writes()).toBe(1);
      await expect(foreign.call(sessionSend, { session: f.original.id, message: "foreign" })).rejects.toThrow("current session and the owner");
      await expect(owner.call(sessionRecover, { ...f.input, message: "different follow-up" })).rejects.toThrow("different recovery");

      const newToken = f.control.attached[0]?.options.env?.[TOKEN_ENV] as Token;
      expect(newToken).toBeTruthy();
      expect(newToken).not.toBe(f.control.originalToken);
      const old = await connect({ home: f.home.path, id: "expired-session", token: f.control.originalToken });
      try {
        await expect(old.call(sessionSend, { session: f.original.id, message: "expired authority" })).rejects.toThrow();
      } finally {
        await old.close();
      }
      const recovered = await connect({ home: f.home.path, id: "recovered", token: newToken });
      try { expect(await recovered.call(probe, {})).toBe("new authority"); } finally { await recovered.close(); }
    } finally {
      f.control.allowAttach.resolve();
      await foreign.close();
    }
  } finally {
    await mcpClient.close();
    await mcp.close();
    await owner.close();
    await f.cleanup();
  }
}, 25_000);

test("a possibly sent recovery message is never submitted again after a host restart", async () => {
  const f = await fixture();
  try {
    f.control.failSend = "uncertain";
    f.control.allowAttach.resolve();
    expect(await f.host.call(sessionRecover, f.input)).toMatchObject({ status: "possibly-sent" });
    await f.host.close();
    const fresh = new Control();
    const restarted = await f.serve(fresh);
    expect(await restarted.call(sessionRecover, f.input)).toMatchObject({ status: "possibly-sent" });
    await expect(restarted.call(sessionRecover, { ...f.input, operation: "new-key" })).rejects.toThrow("different recovery");
    expect(fresh.attached).toEqual([]);
    expect(fresh.messages).toEqual([]);
    expect(f.control.messages).toHaveLength(1);
    expect(await restarted.call(sessionRecoveryInspect, { session: f.original.id })).toMatchObject({
      evidence: expect.arrayContaining([expect.objectContaining({ reason: "input-possibly-sent" })]),
    });
  } finally { await f.cleanup(); }
}, 25_000);

test("confirmed unsent retries only the message and never attaches twice", async () => {
  const f = await fixture();
  try {
    f.control.failSend = "unsent";
    f.control.allowAttach.resolve();
    expect(await f.host.call(sessionRecover, f.input)).toMatchObject({ status: "unsent" });
    f.control.failSend = undefined;
    expect(await f.host.call(sessionRecover, f.input)).toMatchObject({ status: "accepted", ref: f.original.ref });
    expect(f.control.attached).toHaveLength(1);
    expect(f.control.messages).toHaveLength(1);
  } finally { await f.cleanup(); }
}, 25_000);

test("native idle refusal leaves the claim for inspection and dispatches no message", async () => {
  const f = await fixture();
  try {
    f.control.refuseAttach = true;
    f.control.allowAttach.resolve();
    expect(await f.host.call(sessionRecover, f.input)).toMatchObject({ status: "attachment-uncertain", reason: "the old native turn is active" });
    expect(await f.host.call(sessionRecover, f.input)).toMatchObject({ status: "attachment-uncertain" });
    expect(f.control.attached).toHaveLength(1);
    expect(f.control.messages).toHaveLength(0);
    expect((await f.host.call(sessionRecoveryInspect, { session: f.original.id })).blockers).toContain("attachment-uncertain");
  } finally { await f.cleanup(); }
}, 25_000);
