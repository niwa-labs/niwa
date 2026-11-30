/**
 * A fake ACP peer: a process that speaks the DeepSeek Harness's dialect of the Agent Client
 * Protocol over its stdio, and can be made to misbehave in the ways this side must survive.
 *
 * It is a program, not a mock of one: it is started through the `spawnAgent` funnel like
 * the real `dsh`, so what the transport does to a child — its argv, its cwd, its
 * environment, its stdin and its signals — is what is really done to it.
 *
 * Its behaviour is told to it by the files in its directory:
 *
 * - `version` — the protocol version it answers `initialize` with; without it, it answers 1.
 * - `no-resume` — it advertises no session resume capability.
 * - `no-close` — it advertises no session close capability.
 * - `models` — the JSON of the model option it advertises (its `currentValue` and its
 *   `values`); without it, it advertises `deepseek-v4-flash`.
 * - `hang` — it never answers the request whose method is named in the file.
 * - `rpc-error` — the method it answers with an error, and the code.
 * - `oversize` — it writes one line longer than the frame budget.
 * - `garbage` — it writes a line that is not JSON.
 * - `eof` — it exits as soon as it is asked for a session.
 * - `ignore-close` — it never answers `session/close`.
 * - `ignore-stdin` — it never ends on the end of its stdin.
 * - `hang-forever` — it stays alive and answers nothing, so it must be stopped.
 *
 * Everything it is asked is written to `calls.log`, one JSON object per line, so a test can
 * read the order of the methods and the params they carried.
 */

import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The program the peer runs, written by the test into a file and started by the transport.
 *
 * The file is a program of its own: the transport runs it as the binary, so the argv the
 * peer sees is the argv of the harness, `--profile acp` and nothing else.
 */
export const PEER_SCRIPT = "peer.ts";

/**
 * Write the peer program and its directory, and return the command that starts it.
 *
 * The program is started as the binary itself, so the argv the peer sees is exactly the
 * one the transport passed: `--profile acp`.
 */
export function writePeer(dir: string): string {
  const script = join(dir, PEER_SCRIPT);
  writeFileSync(script, peerSource(dir), "utf8");
  chmodSync(script, 0o755);
  return script;
}

/** The file that names the method the peer hangs on. */
export function hangFile(dir: string): string {
  return join(dir, "hang");
}

/** The file that names the method the peer answers with an error. */
export function rpcErrorFile(dir: string): string {
  return join(dir, "rpc-error");
}

/** The file that holds the model option the peer advertises. */
export function modelsFile(dir: string): string {
  return join(dir, "models");
}

/** The file the peer writes every request it was asked to. */
export function callsFile(dir: string): string {
  return join(dir, "calls.log");
}

/** The file the peer writes its own argv, cwd and environment to. */
export function launchFile(dir: string): string {
  return join(dir, "launch.json");
}

/**
 * Every request the peer was asked, in the order it was asked.
 */
export function callsOf(dir: string): Array<{ method: string; params: unknown }> {
  const file = callsFile(dir);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { method: string; params: unknown });
}

/**
 * The methods the peer was asked, in order.
 */
export function methodsOf(dir: string): string[] {
  return callsOf(dir).map((call) => call.method);
}

/**
 * The params of the first request of a method.
 */
export function paramsOf(dir: string, method: string): Record<string, unknown> | undefined {
  const call = callsOf(dir).find((entry) => entry.method === method);
  return call === undefined ? undefined : (call.params as Record<string, unknown>);
}

/**
 * What the peer was started with: its argv, its working directory and the environment it
 * was given.
 */
export function launchOf(dir: string): { argv: string[]; cwd: string; env: Record<string, string> } {
  const file = launchFile(dir);
  if (!existsSync(file)) return { argv: [], cwd: "", env: {} };
  return JSON.parse(readFileSync(file, "utf8")) as { argv: string[]; cwd: string; env: Record<string, string> };
}

/**
 * The peer itself. It is written into the test's directory and run as the binary of the
 * launch, so it is an ordinary child process with real pipes.
 */
const PEER_SOURCE = `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = __DIR__;

const hang = join(dir, "hang");
const rpcError = join(dir, "rpc-error");
const models = join(dir, "models");
const calls = join(dir, "calls.log");

const read = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const flag = (name) => existsSync(join(dir, name));

writeFileSync(
  join(dir, "launch.json"),
  JSON.stringify({
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    env: {
      DSH_HOME: process.env.DSH_HOME ?? "",
      NIWA_ID: process.env.NIWA_ID ?? "",
      DEEPSEEK_SENTINEL: process.env.DEEPSEEK_SENTINEL ?? "",
      HOME: process.env.HOME ?? "",
    },
  }),
);

const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");

const modelOption = () => {
  if (!existsSync(models)) {
    return {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "deepseek-v4-flash",
      options: [{ group: "deepseek-official", name: "DeepSeek", options: [
        { value: "deepseek-v4-flash", name: "DeepSeek V4 Flash" },
        { value: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
      ] }],
    };
  }
  return JSON.parse(read(models));
};

const effortOption = () => {
  if (flag("no-effort")) return undefined;
  return {
    id: "reasoning_effort",
    name: "Reasoning effort",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [
      { value: "off", name: "Off" },
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
      { value: "max", name: "Max" },
    ],
  };
};

let currentModel = modelOption();
let currentEffort = effortOption();

const allConfigOptions = () => [currentModel, ...(currentEffort ? [currentEffort] : [])];

const capabilities = () => {
  const sessionCapabilities = {};
  if (!flag("no-resume")) sessionCapabilities.resume = {};
  if (!flag("no-close")) sessionCapabilities.close = {};
  sessionCapabilities.list = {};
  return { mcpCapabilities: { http: true }, promptCapabilities: { image: false }, sessionCapabilities };
};

let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
  buffer += Buffer.from(chunk).toString("utf8");
  let at = buffer.indexOf("\\n");
  while (at !== -1) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    at = buffer.indexOf("\\n");
    if (line.trim() === "") continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.method === undefined) continue;
    appendFileSync(calls, JSON.stringify({ method: message.method, params: message.params }) + "\\n");

    // A method the peer was told to hang on never gets an answer.
    if (existsSync(hang) && read(hang).trim() === message.method) continue;

    // A method the peer was told to fail answers with an error.
    if (existsSync(rpcError) && read(rpcError).trim() === message.method) {
      const code = Number(read(join(dir, "rpc-code")).trim() || "-32603");
      send({ jsonrpc: "2.0", id: message.id, error: { code, message: "the peer refused " + message.method } });
      continue;
    }

    if (message.method === "initialize") {
      if (flag("stderr-secret")) {
        process.stderr.write("a bare secret sk-should-not-appear\\n", () => process.exit(3));
        continue;
      }
      const version = flag("version") ? Number(read(join(dir, "version")).trim()) : 1;
      send({ jsonrpc: "2.0", id: message.id, result: {
        protocolVersion: version,
        agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" },
        agentCapabilities: capabilities(),
        authMethods: [],
      } });
      continue;
    }

    if (message.method === "session/new") {
      if (flag("eof")) process.exit(4);
      currentModel = modelOption();
      currentEffort = effortOption();
      send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "native-1", configOptions: allConfigOptions() } });
      continue;
    }

    if (message.method === "session/resume") {
      if (flag("eof")) process.exit(4);
      currentModel = modelOption();
      currentEffort = effortOption();
      // The bridge answers a resume without naming a session.
      send({ jsonrpc: "2.0", id: message.id, result: { configOptions: allConfigOptions() } });
      continue;
    }

    if (message.method === "session/set_config_option") {
      if (message.params.configId === "reasoning_effort" && currentEffort) {
        currentEffort = { ...currentEffort, currentValue: message.params.value };
      } else {
        currentModel = { ...currentModel, currentValue: message.params.value };
      }
      send({ jsonrpc: "2.0", id: message.id, result: { configOptions: allConfigOptions() } });
      continue;
    }

    if (message.method === "session/prompt") {
      const text = message.params.prompt[0].text;
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "native-1", update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer: " + text },
      } } });
      send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
      continue;
    }

    if (message.method === "session/close") {
      if (flag("ignore-close")) continue;
      send({ jsonrpc: "2.0", id: message.id, result: {} });
      continue;
    }

    send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
  }
}

// The profile ends when its stdin ends, unless the peer was told to ignore it.
if (!flag("ignore-stdin")) process.exit(0);
`;

/**
 * The peer source, with the directory of the test baked in.
 */
export function peerSource(dir: string): string {
  return PEER_SOURCE.replace("__DIR__", JSON.stringify(dir));
}
