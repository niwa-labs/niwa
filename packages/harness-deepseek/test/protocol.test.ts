// The ACP transport of the DeepSeek Harness: the launch, the handshake, the session, the
// model, the turn, and the ways a peer can break all of it.

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { tempDir } from "@niwa-labs/testing";

import {
  DEEPSEEK_ACP_ARGS,
  DeepSeekIncompatible,
  DeepSeekRefused,
  configOptionsOf,
  deepSeekAcpTransport,
  effortOptionOf,
  mcpServersOf,
  modelOptionOf,
} from "../src/protocol.ts";
import { DSH_HOME_ENV } from "../src/profile.ts";
import type { DeepSeekAcpOptions, DeepSeekAcpSession, DeepSeekAcpTransport } from "../src/protocol.ts";
import {
  callsOf,
  launchOf,
  methodsOf,
  paramsOf,
  writePeer,
} from "./fixtures/acp-peer.ts";

const dirs: string[] = [];
const peers = new Map<DeepSeekAcpSession, DeepSeekAcpTransport>();

async function spawnPeer(transport: DeepSeekAcpTransport, ...args: Parameters<DeepSeekAcpTransport["spawn"]>) {
  const session = await transport.spawn(...args);
  peers.set(session, transport);
  return session;
}

afterEach(async () => {
  await Promise.all([...peers].map(([peer, transport]) => transport.close(peer)));
  peers.clear();
  for (const dir of dirs.splice(0)) {
    await Bun.$`rm -rf ${dir}`.quiet().nothrow();
  }
});

/**
 * The opening of a session in the order the control side makes it: `initialize`, then `session/new`
 * or `session/resume`, then the model. The control side holds the three steps apart (it checks the
 * connection between them), so the transport has no single call for them.
 */
async function handshake(
  transport: DeepSeekAcpTransport,
  session: DeepSeekAcpSession,
  options: { readonly cwd: string; readonly servers: Parameters<DeepSeekAcpTransport["openSession"]>[1]["servers"]; readonly model: string | undefined; readonly resume?: string },
): Promise<{ nativeId: string; resumed: boolean; model?: string }> {
  await transport.initialize(session);
  const answer = await transport.openSession(session, options);
  const model = (await transport.applyModel(session, modelOptionOf(answer.configOptions), options.model))?.currentValue;
  return { nativeId: answer.sessionId, resumed: options.resume !== undefined, ...(model === undefined ? {} : { model }) };
}

/** A directory with the peer program in it. */
async function peerDir(label: string): Promise<string> {
  const dir = await tempDir(label);
  dirs.push(dir);
  return dir;
}

/**
 * The transport of a peer that lives in `dir`.
 *
 * The peer program is the binary: the transport always adds `--profile acp` of its own, so
 * the peer is started with the harness's arguments and nothing else, which is how the real
 * `dsh` takes them.
 */
function transportOf(dir: string, overrides: Partial<DeepSeekAcpOptions> = {}): DeepSeekAcpTransport {
  return deepSeekAcpTransport({
    harness: "deepseek-test",
    binary: writePeer(dir),
    home: join(dir, "installation"),
    ...overrides,
  });
}

test("the launch pins the profile, the absolute cwd and the home of the installation", async () => {
  const dir = await peerDir("deepseek-launch");
  const transport = transportOf(dir);
  const launch = transport.launchOf(join(dir, "work"), { DEEPSEEK_SENTINEL: "kept", DSH_HOME: "/another-home", DSH_PERMISSION_MODE: "danger-full-access" });

  expect(launch.program).toBe(join(dir, "peer.ts"));
  expect(launch.args).toEqual(["--profile", "acp"]);
  expect(launch.cwd).toBe(join(dir, "work"));
  expect(launch.env[DSH_HOME_ENV]).toBe(join(dir, "installation"));
  // The environment of the session stands over the one the harness sets.
  expect(launch.env["DEEPSEEK_SENTINEL"]).toBe("kept");
  expect(launch.env["DSH_PERMISSION_MODE"]).toBe("workspace-write");
});

test("a relative cwd is made absolute, and a home that is not absolute is refused", async () => {
  const dir = await peerDir("deepseek-absolute");
  const transport = transportOf(dir);
  expect(transport.launchOf("relative/work", undefined).cwd).toBe(join(process.cwd(), "relative/work"));

  const bad = deepSeekAcpTransport({ harness: "deepseek-test", binary: "bun", home: "relative/home" });
  expect(() => bad.launchOf(dir, undefined)).toThrow(DeepSeekIncompatible);
});

test("the handshake opens a session and the methods come in the order the protocol says", async () => {
  const dir = await peerDir("deepseek-handshake");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);
  const facts = await handshake(transport, session, { cwd: dir, servers: undefined, model: undefined });

  expect(facts.nativeId).toBe("native-1");
  expect(facts.resumed).toBe(false);
  expect(methodsOf(dir)).toEqual(["initialize", "session/new"]);
});

test("a resume takes the native id back and asks the agent to bring it back", async () => {
  const dir = await peerDir("deepseek-resume");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);
  const facts = await handshake(transport, session, { cwd: dir, servers: undefined, model: undefined, resume: "native-1" });

  expect(facts.nativeId).toBe("native-1");
  expect(facts.resumed).toBe(true);
  expect(methodsOf(dir)).toEqual(["initialize", "session/resume"]);
  expect(paramsOf(dir, "session/resume")?.["sessionId"]).toBe("native-1");
});

test("the MCP servers travel as the standard ACP stdio shape, with the environment as pairs", async () => {
  const dir = await peerDir("deepseek-mcp");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);
  await handshake(transport, session, {
    cwd: dir,
    model: undefined,
    servers: [{ name: "niwa", command: "/usr/bin/niwa-mcp", args: ["--stdio"], env: { NIWA_ID: "s-1", Z: "26" } }],
  });

  const sent = paramsOf(dir, "session/new")?.["mcpServers"] as Array<Record<string, unknown>>;
  expect(sent).toEqual([
    {
      name: "niwa",
      command: "/usr/bin/niwa-mcp",
      args: ["--stdio"],
      env: [
        { name: "NIWA_ID", value: "s-1" },
        { name: "Z", value: "26" },
      ],
    },
  ]);
  // The shape is the one the bridge reads: no servers, no list at all.
  expect(mcpServersOf(undefined)).toEqual([]);
});

test("a model is set only when it is not the one the session already runs", async () => {
  const dir = await peerDir("deepseek-model");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);
  const facts = await handshake(transport, session, { cwd: dir, servers: undefined, model: "deepseek-v4-pro" });

  expect(facts.model).toBe("deepseek-v4-pro");
  expect(methodsOf(dir)).toEqual(["initialize", "session/new", "session/set_config_option"]);
  expect(paramsOf(dir, "session/set_config_option")).toEqual({
    sessionId: "native-1",
    configId: "model",
    value: "deepseek-v4-pro",
  });
});

test("the model the session already runs is not set again", async () => {
  const dir = await peerDir("deepseek-model-same");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);
  await handshake(transport, session, { cwd: dir, servers: undefined, model: "deepseek-v4-flash" });

  expect(methodsOf(dir)).toEqual(["initialize", "session/new"]);
});

test("a model the agent did not advertise is refused by name, and nothing is set", async () => {
  const dir = await peerDir("deepseek-model-unknown");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);

  await expect(
    handshake(transport, session, { cwd: dir, servers: undefined, model: "deepseek-v9-imaginary" }),
  ).rejects.toThrow("does not advertise the requested model");
  expect(methodsOf(dir)).toEqual(["initialize", "session/new"]);
});

test("reasoning effort is set via thought_level config option, skipped when unchanged, and refused when unadvertised", async () => {
  const dir = await peerDir("deepseek-effort");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);
  await transport.initialize(session);
  const answer = await transport.openSession(session, { cwd: dir });
  const initialEffort = effortOptionOf(answer.configOptions);
  expect(initialEffort?.id).toBe("reasoning_effort");
  expect(initialEffort?.currentValue).toBe("high");
  expect(initialEffort?.values).toEqual(["off", "low", "high", "max"]);

  const same = await transport.applyEffort(session, initialEffort, "high");
  expect(same?.currentValue).toBe("high");
  expect(methodsOf(dir)).toEqual(["initialize", "session/new"]);

  const changed = await transport.applyEffort(session, initialEffort, "max");
  expect(changed?.currentValue).toBe("max");
  expect(paramsOf(dir, "session/set_config_option")).toEqual({
    sessionId: "native-1",
    configId: "reasoning_effort",
    value: "max",
  });

  await expect(transport.applyEffort(session, changed, "medium")).rejects.toThrow(
    "does not advertise the requested reasoning effort",
  );
});

test("requesting effort when the peer advertises no thought_level option is refused", async () => {
  const dir = await peerDir("deepseek-no-effort");
  writeFileSync(join(dir, "no-effort"), "");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);
  await transport.initialize(session);
  const answer = await transport.openSession(session, { cwd: dir });
  expect(effortOptionOf(answer.configOptions)).toBeUndefined();
  await expect(transport.applyEffort(session, effortOptionOf(answer.configOptions), "low")).rejects.toThrow(
    "advertises no reasoning effort option",
  );
});

test("a peer that speaks another protocol version is refused before a session is asked for", async () => {
  const dir = await peerDir("deepseek-version");
  writeFileSync(join(dir, "version"), "2");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);

  await expect(handshake(transport, session, { cwd: dir, servers: undefined, model: undefined })).rejects.toThrow(
    DeepSeekIncompatible,
  );
  expect(methodsOf(dir)).toEqual(["initialize"]);
});

test("a peer that advertises no resume cannot carry a cold resume, and says so before the session", async () => {
  const dir = await peerDir("deepseek-no-resume");
  writeFileSync(join(dir, "no-resume"), "");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);

  await expect(
    handshake(transport, session, { cwd: dir, servers: undefined, model: undefined, resume: "native-1" }),
  ).rejects.toThrow(/advertises no session resume capability/);
  expect(methodsOf(dir)).toEqual(["initialize"]);
});

test("a peer that advertises no close cannot carry this side's contract", async () => {
  const dir = await peerDir("deepseek-no-close");
  writeFileSync(join(dir, "no-close"), "");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);

  await expect(handshake(transport, session, { cwd: dir, servers: undefined, model: undefined })).rejects.toThrow(
    /advertises no session close capability/,
  );
  expect(methodsOf(dir)).toEqual(["initialize"]);
});

test("a refusal of the agent is a refusal, with its code", async () => {
  const dir = await peerDir("deepseek-refusal");
  writeFileSync(join(dir, "rpc-error"), "session/new");
  writeFileSync(join(dir, "rpc-code"), "-32602");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);

  const failure = await handshake(transport, session, { cwd: dir, servers: undefined, model: undefined })
    .then(() => undefined)
    .catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(DeepSeekRefused);
  expect((failure as DeepSeekRefused).code).toBe(-32602);
});

test("the prompt is a full request, and its answer ends the turn", async () => {
  const dir = await peerDir("deepseek-prompt");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);
  await handshake(transport, session, { cwd: dir, servers: undefined, model: undefined });

  let written = false;
  const turn = await transport.prompt(session, "hello", { onWritten: () => (written = true) });
  expect(written).toBe(true);
  expect(turn.stopReason).toBe("end_turn");
  expect(turn.text).toBe("answer: hello");
  expect(paramsOf(dir, "session/prompt")?.["prompt"]).toEqual([{ type: "text", text: "hello" }]);
  expect(paramsOf(dir, "session/prompt")?.["sessionId"]).toBe("native-1");
});

test("a peer that dies leaves the calls in flight failed, not waiting", async () => {
  const dir = await peerDir("deepseek-eof");
  writeFileSync(join(dir, "eof"), "");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);

  await expect(handshake(transport, session, { cwd: dir, servers: undefined, model: undefined })).rejects.toThrow();
  // The child is gone: its client is closed, and nothing waits any more.
  expect(session.ended).toBe(true);
});

test("a peer that hangs is given up on in time, and the work is uncertain", async () => {
  const dir = await peerDir("deepseek-timeout");
  writeFileSync(join(dir, "hang"), "session/new");
  const transport = transportOf(dir, { handshakeTimeoutMs: 300 });
  const session = await spawnPeer(transport, dir, undefined);

  const failure = await handshake(transport, session, { cwd: dir, servers: undefined, model: undefined })
    .then(() => undefined)
    .catch((error: unknown) => error);
  expect((failure as Error).message).toContain("did not finish in time");
  await transport.stop(session);
});

test("a line that is not JSON is never a crash", async () => {
  const dir = await peerDir("deepseek-garbage");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);
  const unreadable: string[] = [];
  session.onUnreadable = (line) => unreadable.push(line);

  session.client.feed("not json\n");
  expect(unreadable).toEqual(["not json"]);
  // The session is still good.
  const facts = await handshake(transport, session, { cwd: dir, servers: undefined, model: undefined });
  expect(facts.nativeId).toBe("native-1");
});

test("a line longer than the frame budget is a transport failure", async () => {
  const dir = await peerDir("deepseek-oversize");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);
  let overflowed = 0;
  session.onOverflow = () => (overflowed += 1);

  session.client.feed(`${"x".repeat(17 * 1024 * 1024)}\n`);
  expect(overflowed).toBe(1);
});

test("a release tells the agent, closes the stdin, and lets the child go", async () => {
  const dir = await peerDir("deepseek-close");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);
  await handshake(transport, session, { cwd: dir, servers: undefined, model: undefined });

  await transport.close(session);
  expect(methodsOf(dir)).toEqual(["initialize", "session/new", "session/close"]);
  expect(paramsOf(dir, "session/close")?.["sessionId"]).toBe("native-1");
  expect(session.ended).toBe(true);
});

test("a child that hangs on the close is released anyway, within its own time", async () => {
  const dir = await peerDir("deepseek-close-hang");
  writeFileSync(join(dir, "ignore-close"), "");
  const transport = transportOf(dir, { closeTimeoutMs: 200, stopGraceMs: 200 });
  const session = await spawnPeer(transport, dir, undefined);
  await handshake(transport, session, { cwd: dir, servers: undefined, model: undefined });

  const started = Date.now();
  await transport.close(session);
  expect(Date.now() - started).toBeLessThan(2_000);
  expect(session.ended).toBe(true);
  await transport.stop(session);
});

test("a child that hangs is stopped: the group is signalled and a child that does not go is killed", async () => {
  const dir = await peerDir("deepseek-stop");
  writeFileSync(join(dir, "ignore-stdin"), "");
  const transport = transportOf(dir, { stopGraceMs: 200 });
  const session = await spawnPeer(transport, dir, undefined);
  await handshake(transport, session, { cwd: dir, servers: undefined, model: undefined });

  const pid = session.child.pid;
  expect(pid).toBeDefined();
  await transport.stop(session);

  // The child is gone: its exit was seen.
  expect(session.ended).toBe(true);
  await Bun.sleep(100);
  expect(session.child.exitCode !== null || session.child.signalCode !== null).toBe(true);
});

test("the config options of a session are read by id, with their category and their values", () => {
  const answer = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "deepseek-v4-flash",
      options: [
        {
          group: "deepseek-official",
          name: "DeepSeek",
          options: [
            { value: "deepseek-v4-flash", name: "Flash" },
            { value: "deepseek-v4-pro", name: "Pro" },
          ],
        },
      ],
    },
    { id: "reasoning_effort", category: "thought_level", type: "select", currentValue: "", options: [] },
  ];

  const options = configOptionsOf(answer);
  expect(options.map((option) => option.id)).toEqual(["model", "reasoning_effort"]);
  expect(modelOptionOf(answer)?.currentValue).toBe("deepseek-v4-flash");
  expect(modelOptionOf(answer)?.values).toEqual(["deepseek-v4-flash", "deepseek-v4-pro"]);
  expect(configOptionsOf(undefined)).toEqual([]);
  expect(modelOptionOf(undefined)).toBeUndefined();
});

test("the peer was really started with the argv, the cwd and the environment it was given", async () => {
  const dir = await peerDir("deepseek-real-launch");
  const work = join(dir, "work");
  mkdirSync(work, { recursive: true });
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, work, { DEEPSEEK_SENTINEL: "sentinel" });
  await handshake(transport, session, { cwd: dir, servers: undefined, model: undefined });
  await transport.close(session);

  const launch = launchOf(dir);
  expect(launch.argv).toEqual(["--profile", "acp"]);
  expect(launch.cwd).toBe(realpathSync(work));
  expect(launch.env[DSH_HOME_ENV]).toBe(join(dir, "installation"));
  expect(launch.env["DEEPSEEK_SENTINEL"]).toBe("sentinel");
});

test("the calls of the peer are written in the order they were asked", async () => {
  const dir = await peerDir("deepseek-order");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);
  await handshake(transport, session, { cwd: dir, servers: undefined, model: "deepseek-v4-pro" });
  await transport.prompt(session, "hello");

  expect(methodsOf(dir)).toEqual(["initialize", "session/new", "session/set_config_option", "session/prompt"]);
  const calls = callsOf(dir);
  expect(calls[0]?.params).toMatchObject({ protocolVersion: 1 });
});

test("only the updates of this session go on", async () => {
  const dir = await peerDir("deepseek-updates");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);
  await handshake(transport, session, { cwd: dir, servers: undefined, model: undefined });

  const seen: string[] = [];
  session.onUpdate = (notification) => {
    const params = notification.params as { sessionId?: string };
    seen.push(params.sessionId ?? "(none)");
  };

  const update = (sessionId: string): string =>
    `${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } } },
    })}\n`;

  session.client.feed(update("native-1"));
  session.client.feed(update("another-session"));
  session.client.feed(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {} })}\n`);

  session.client.feed(`${JSON.stringify({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 1 } })}\n`);

  expect(seen).toEqual(["native-1", "(none)"]);
});

test("an update of another session never reaches the text of the turn", async () => {
  const dir = await peerDir("deepseek-update-text");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);
  await handshake(transport, session, { cwd: dir, servers: undefined, model: undefined });

  const chunk = (sessionId: string, text: string): string =>
    `${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
    })}\n`;

  session.running = true;
  session.client.feed(chunk("another-session", "not mine"));
  session.client.feed(chunk("native-1", "mine"));
  expect(session.text).toBe("mine");
});

test("stderr is drained without entering the ACP conversation or failure diagnostic", async () => {
  const dir = await peerDir("deepseek-stderr");
  writeFileSync(join(dir, "stderr-secret"), "");
  const transport = transportOf(dir);
  const session = await spawnPeer(transport, dir, undefined);
  const ended: string[] = [];
  session.onEnd = (reason) => ended.push(reason);
  await expect(handshake(transport, session, { cwd: dir, servers: undefined, model: undefined })).rejects.toThrow("initialize");
  expect(ended.join("\n")).not.toContain("sk-should-not-appear");
  expect(session.client.waiting).toBe(0);
});
