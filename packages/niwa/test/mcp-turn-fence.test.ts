import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { connect } from "@niwa-labs/client";
import { TOKEN_ENV, action, actionName, actionRef, principalOf } from "@niwa-labs/core";
import type { Caller, Token } from "@niwa-labs/core";
import { LifeEventHub, harnessId, harnessKind, machineId, sessionId } from "@niwa-labs/harness";
import type { Harness, ResumeOptions, SessionControl, StartOptions } from "@niwa-labs/harness";
import { plugin } from "@niwa-labs/plugin";
import { sessions, sessionResume, sessionSleep, sessionStart } from "@niwa-labs/sessions";
import { createNiwa, openBoxes, tempHome } from "@niwa-labs/testing";

import { jsonOf } from "./fixtures/mcp-pair.ts";

const HARNESS = harnessId("test-pi");
const NIWA_CLI = fileURLToPath(new URL("../bin/niwa.ts", import.meta.url));
const LOOKUP = actionName("fence.lookup");
const inputSchema = z.object({ subject: z.string() });

/** Defer stream delivery without reordering frames written by the ordinary SDK. */
class PausableStdio extends StdioClientTransport {
  private queued = Promise.resolve();
  private held?: Promise<void>;

  pause(): () => void {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.held = promise;
    return () => {
      this.held = undefined;
      resolve();
    };
  }

  override send(frame: JSONRPCMessage): Promise<void> {
    const held = this.held;
    const sent = this.queued.then(async () => {
      await held;
      await super.send(frame);
    });
    this.queued = sent.catch(() => {});
    return sent;
  }
}

async function fixture() {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  const launched = new Map<string, StartOptions | ResumeOptions>();
  const live = new Map<string, LifeEventHub>();
  const nativeResume: string[] = [];
  let sessionNumber = 0;
  const control: SessionControl = {
    async start(options) {
      const session = sessionId(HARNESS, String(++sessionNumber));
      launched.set(session.native, options);
      live.set(session.native, new LifeEventHub());
      return { session };
    },
    async resume(session, options) {
      nativeResume.push(session.native);
      if (options !== undefined) launched.set(session.native, options);
      live.set(session.native, new LifeEventHub());
    },
    async state(session) { return live.has(session.native) ? "idle" : "unknown"; },
    async close(session) {
      live.get(session.native)?.close();
      live.delete(session.native);
    },
    async dispose() {
      for (const events of live.values()) events.close();
      live.clear();
    },
    async send() { return { status: "started" }; },
    async interrupt() {},
    life(session) {
      return live.get(session.native)?.stream() ?? (async function* () {})();
    },
    async ask() { throw new Error("No model in this fixture"); },
  };
  const instance: Harness = {
    id: HARNESS, kind: harnessKind("pi"), machine: machineId("local-test"), home: home.path,
    sides: { control: {
      start: true, resume: true, send: true, interrupt: true, ask: false, structuredOutput: true, processModel: "per-session",
      launch: { model: false, effort: [], modes: [] },
    } },
  };
  const calls: Caller[] = [];
  const observed: Caller[] = [];
  host.use(sessions({
    harnesses: [{ instance, control }],
    profiles: { room: { harness: HARNESS, description: "Test room" } },
    niwaMcp: { command: process.execPath, args: [NIWA_CLI, "--home", home.path, "mcp"] },
    sandbox: openBoxes(),
    mcpTurnFenceFor: ({ caller, stage, profile }) => {
      if (stage === "start" && profile === "room") {
        observed.push(caller);
        return true;
      }
    },
  }), plugin("fence", (api) => {
    api.action(action(actionRef(LOOKUP, {
      description: "Look up a test subject",
      input: inputSchema,
      output: z.object({ turn: z.string().nullable() }),
      target: ({ subject }) => subject,
    }), {
      effect: "read",
      world: "local",
      recovery: "repeat",
      run: async (input, ctx) => {
        await api.authorize(ctx.caller, "call", LOOKUP, { input, read: true });
        calls.push(ctx.caller);
        return { turn: ctx.caller.kind === "client" ? ctx.caller.mcpTurn?.id ?? null : null };
      },
    }));
  }));
  await host.serve();
  const start = () => host.call(sessionStart, { profile: "room", prompt: "", visible: { actions: [LOOKUP] } });
  const launch = (ref: string) => {
    const opts = launched.get(ref.split(" ")[1]!)!;
    return {
      mark: opts.servers![0]!.env.NIWA_SESSION_MARK!,
      plain: opts.env![TOKEN_ENV] as Token,
      transport: opts.servers![0]!.env[TOKEN_ENV] as Token,
      env: opts.servers![0]!.env as Record<string, string>,
    };
  };
  return {
    home, host, start, launch, calls, observed, nativeResume,
    close: async () => { await host.close(); await home.cleanup(); },
  };
}

test("protected Pi tools retain the admitted turn over real stdio and recheck it at the host", async () => {
  const f = await fixture();
  const started = await f.start();
  const launch = f.launch(started.ref);
  const sdk = new Client({ name: "test-pi", version: "1" });
  const stdio = new PausableStdio({
    command: process.execPath, args: [NIWA_CLI, "--home", f.home.path, "mcp"],
    env: launch.env, stderr: "pipe",
  });
  const matchingCallers: Caller[] = [];
  let held: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let entered: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const release = f.host.bindScope(principalOf("session", launch.mark), async (caller) => {
    if (caller?.kind !== "client" || caller.mcpTurn?.sessionId !== started.session) throw new Error("missing trusted turn");
    matchingCallers.push(caller);
    if (held !== undefined) {
      const wait = held.promise;
      held = undefined;
      entered?.resolve();
      await wait;
    }
    return ["call:fence.lookup@same"];
  });
  try {
    expect(f.observed).toEqual([{ kind: "host" }]);
    expect(f.host.mcpTurnFenceOf(started.session)).toBe("protected");
    await sdk.connect(stdio);
    const names = (await sdk.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain("fence_lookup");
    expect(names).not.toContain("session_begin_mcp_turn");
    expect(names).not.toContain("session_end_mcp_turn");
    const lookup = (signal?: AbortSignal, subject = "same") =>
      sdk.callTool({ name: "fence_lookup", arguments: { subject } }, undefined, { signal });
    expect((await lookup()).isError).toBe(true);
    const a = f.host.beginMcpTurn(started.session);
    expect(jsonOf(await lookup())).toEqual({ turn: a.id });
    expect(matchingCallers.at(-1)).toBe(f.calls.at(-1));
    expect((await lookup(undefined, "outside")).isError).toBe(true);

    // An abort in an outer tool also cancels a child MCP call. Its bytes reach the server under B.
    const resumeDelivery = stdio.pause();
    const parent = new AbortController();
    const lateA = lookup(AbortSignal.any([parent.signal]));
    parent.abort();
    await expect(lateA).rejects.toThrow();
    const b = f.host.beginMcpTurn(started.session);
    expect(f.host.endMcpTurn(a)).toBe(false);
    resumeDelivery();
    expect(jsonOf(await lookup())).toEqual({ turn: b.id });
    expect(f.calls).toHaveLength(2);

    // A call already waiting in the shared host policy keeps its original generation across A → B → A.
    entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    held = gate;
    const pending = lookup();
    await entered.promise;
    f.host.beginMcpTurn(started.session);
    const nextA = f.host.beginMcpTurn(started.session);
    gate.resolve();
    expect((await pending).isError).toBe(true);
    expect(jsonOf(await lookup())).toEqual({ turn: nextA.id });
    expect(f.calls).toHaveLength(3);
    expect(f.host.endMcpTurn(nextA)).toBe(true);
    expect(f.host.endMcpTurn(nextA)).toBe(false);
    expect((await lookup()).isError).toBe(true);
  } finally {
    release();
    await sdk.close();
    await f.close();
  }
}, 15000);

test("cold protection preserves a managed conversation and invalidates plain, old, forged and replayed leases", async () => {
  const f = await fixture();
  const clients: Awaited<ReturnType<typeof connect>>[] = [];
  const connectWith = async (token: Token) => {
    const client = await connect({ home: f.home.path, token });
    clients.push(client);
    return client;
  };
  try {
    const started = await f.host.call(sessionStart, { harness: HARNESS, prompt: "", visible: { actions: [LOOKUP] } });
    expect(f.host.mcpTurnFenceOf(started.session)).toBe("legacy");
    expect(f.host.mcpTurnFenceOf("s-000000")).toBeUndefined();
    const legacy = f.launch(started.ref);
    const plain = await connectWith(legacy.plain);
    const args = { subject: "same" };
    expect(await plain.call(LOOKUP, args)).toEqual({ turn: null });
    await expect(f.host.call(sessionResume, { session: started.session, mcpTurnFence: true })).rejects.toThrow(/cold/i);
    expect(await f.host.call(sessionSleep, { session: started.session })).toEqual({ evicted: true });
    expect((await f.host.call(sessionResume, { session: started.session, mcpTurnFence: true })).session).toBe(started.session);
    expect(f.nativeResume).toEqual([started.ref.split(" ")[1]!]);
    expect(f.host.mcpTurnFenceOf(started.session)).toBe("protected");

    const first = f.host.beginMcpTurn(started.session);
    const armed = f.launch(started.ref);
    const dedicated = await connectWith(armed.transport);
    const second = await connectWith(armed.transport);
    const ordinary = await connectWith(armed.plain);
    const stale = await connectWith(legacy.plain);
    await expect(stale.call(LOOKUP, args)).rejects.toThrow();
    await expect(ordinary.prepareMcpTurn!()).rejects.toThrow();
    await expect(dedicated.prepareMcpTurn!().then((lease) => ordinary.call(LOOKUP, args, { mcpTurnLease: lease }))).rejects.toThrow();
    await expect(dedicated.call(LOOKUP, { ...args, mcpTurn: first })).rejects.toThrow();
    await expect(dedicated.records.read()).rejects.toThrow();
    const lease = await dedicated.prepareMcpTurn!();
    await expect(second.call(LOOKUP, args, { mcpTurnLease: lease })).rejects.toThrow();
    expect(await dedicated.call(LOOKUP, args, { mcpTurnLease: lease })).toEqual({ turn: first.id });
    await expect(dedicated.call(LOOKUP, args, { mcpTurnLease: lease })).rejects.toThrow();

    expect(await f.host.call(sessionSleep, { session: started.session })).toEqual({ evicted: true });
    const waitingOnOldProcess = await dedicated.prepareMcpTurn!();
    const resumed = await f.host.call(sessionResume, { session: started.session });
    expect(resumed.session).toBe(started.session);
    expect(f.host.mcpTurnFenceOf(started.session)).toBe("protected");
    const current = await connectWith(f.launch(started.ref).transport);
    await expect(dedicated.call(LOOKUP, args, { mcpTurnLease: waitingOnOldProcess })).rejects.toThrow();
    await expect(second.prepareMcpTurn!()).rejects.toThrow();
    const owned = await current.prepareMcpTurn!();
    expect(await current.call(LOOKUP, args, { mcpTurnLease: owned })).toEqual({ turn: first.id });
    const beforeRevocation = await current.prepareMcpTurn!();
    await f.host.call(actionName("access.grant.close"), {
      principal: principalOf("session", f.launch(started.ref).mark), reason: "test revocation",
    });
    await expect(current.call(LOOKUP, args, { mcpTurnLease: beforeRevocation })).rejects.toThrow();
    expect(() => f.host.beginMcpTurn(started.session)).toThrow();
  } finally {
    await Promise.allSettled(clients.map((client) => client.close()));
    await f.close();
  }
}, 15000);
