#!/usr/bin/env bun
/**
 * Fast, deterministic fake `opencode` CLI fixture supporting both `opencode models` and
 * `opencode acp --cwd <cwd>` over stdio JSON-RPC 2.0.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const argv = process.argv.slice(2);
const subcommand = argv[0];

if (subcommand === "--version" || subcommand === "-v") {
  process.stdout.write(`${process.env["FAKE_VERSION"] ?? "1.19.6"}\n`);
  process.exit(0);
}

if (subcommand === "models") {
  if (process.env["FAKE_MODELS_FAIL"] === "1") {
    process.stderr.write("models unavailable\n");
    process.exit(1);
  }
  process.stdout.write(
    [
      "opencode/big-pickle",
      "openai/gpt-5",
      "anthropic/claude-opus-4-6",
    ].join("\n") + "\n",
  );
  process.exit(0);
}

const logPath = process.env["FAKE_OPENCODE_LOG"];
function record(entry: Record<string, unknown>): void {
  if (!logPath) return;
  mkdirSync(dirname(logPath), { recursive: true });
  appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
}

const statePath = process.env["FAKE_STATE_FILE"];
function loadSessions(): Record<string, { cwd: string; model: string; effort?: string }> {
  if (!statePath || !existsSync(statePath)) return {};
  try {
    return JSON.parse(readFileSync(statePath, "utf8")) as Record<string, { cwd: string; model: string; effort?: string }>;
  } catch {
    return {};
  }
}

function saveSessions(sessions: Record<string, { cwd: string; model: string; effort?: string }>): void {
  if (!statePath) return;
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(sessions));
}

record({
  event: "boot",
  argv,
  cwd: process.cwd(),
  pid: process.pid,
  env: {
    OPENCODE_PERMISSION: process.env["OPENCODE_PERMISSION"],
    OPENCODE_DB: process.env["OPENCODE_DB"],
    XDG_DATA_HOME: process.env["XDG_DATA_HOME"],
    XDG_CONFIG_HOME: process.env["XDG_CONFIG_HOME"],
    XDG_STATE_HOME: process.env["XDG_STATE_HOME"],
    XDG_CACHE_HOME: process.env["XDG_CACHE_HOME"],
    TMPDIR: process.env["TMPDIR"],
  },
});

let currentSessionId = "";
let currentModel = "opencode/big-pickle";
let currentEffort: string | undefined = undefined;
let sessionSeq = 0;
let serverReqId = 100;
const pendingClientReplies = new Map<number, (msg: Record<string, unknown>) => void>();
let activeCancel: (() => void) | undefined;

function emit(frame: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
}

function reply(id: unknown, result: unknown): void {
  emit({ id, result });
}

function replyError(id: unknown, code: number, message: string, data?: unknown): void {
  emit({ id, error: { code, message, ...(data === undefined ? {} : { data }) } });
}

function notify(method: string, params: Record<string, unknown>): void {
  emit({ method, params });
}

function sendClientRequest(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const id = ++serverReqId;
  return new Promise((resolve) => {
    pendingClientReplies.set(id, resolve);
    emit({ id, method, params });
  });
}

function buildConfigOptions(): Array<Record<string, unknown>> {
  const options: Array<Record<string, unknown>> = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: "opencode/big-pickle", name: "Big Pickle" },
        { value: "openai/gpt-5", name: "GPT-5" },
        { value: "anthropic/claude-opus-4-6", name: "Claude Opus 4.6" },
      ],
    },
    {
      id: "mode",
      name: "Session Mode",
      category: "mode",
      type: "select",
      currentValue: "build",
      options: [
        { value: "build", name: "build" },
        { value: "plan", name: "plan" },
      ],
    },
  ];
  if (currentModel === "openai/gpt-5" || currentModel === "anthropic/claude-opus-4-6") {
    options.splice(1, 0, {
      id: "effort",
      name: "Reasoning Effort",
      category: "thought_level",
      type: "select",
      currentValue: currentEffort ?? "medium",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "max", name: "Max" },
      ],
    });
  }
  return options;
}

async function handlePrompt(id: unknown, params: Record<string, unknown>): Promise<void> {
  const sid = String(params["sessionId"] ?? "");
  const blocks = Array.isArray(params["prompt"]) ? (params["prompt"] as Array<Record<string, unknown>>) : [];
  const text = blocks
    .filter((b) => b["type"] === "text" && typeof b["text"] === "string")
    .map((b) => String(b["text"]))
    .join("\n");
  const images = blocks.filter((b) => b["type"] === "image").length;
  const resources = blocks.filter((b) => b["type"] === "resource").length;

  record({ event: "prompt", sessionId: sid, text, blocks });

  if (text.includes("CRASH")) {
    process.stderr.write("fatal crash in fake opencode\n");
    process.exit(1);
  }
  if (text.includes("FAIL_AUTH")) {
    replyError(id, -32000, "Authentication required: run `opencode auth login`");
    return;
  }
  if (text.includes("FAIL_RATE_LIMIT")) {
    replyError(id, -32001, "Too many requests", { status: 429, retryAfterMs: 2500 });
    return;
  }
  if (text.includes("FAIL_MAX_TOKENS")) {
    notify("session/update", {
      sessionId: sid,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "truncated" } },
    });
    reply(id, { stopReason: "max_tokens" });
    return;
  }

  if (text.includes("SLOW_IGNORE_CANCEL")) {
    notify("session/update", {
      sessionId: sid,
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "working forever" } },
    });
    return;
  }

  if (text.includes("SLOW")) {
    notify("session/update", {
      sessionId: sid,
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking slowly" } },
    });
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 30_000);
      timer.unref?.();
      activeCancel = () => {
        clearTimeout(timer);
        activeCancel = undefined;
        resolve();
      };
    });
    reply(id, { stopReason: "cancelled" });
    return;
  }

  if (text.includes("THINK")) {
    notify("session/update", {
      sessionId: sid,
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "reasoning step" } },
    });
    notify("session/update", {
      sessionId: sid,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "thoughtful answer" } },
    });
    reply(id, { stopReason: "end_turn" });
    return;
  }

  if (text.includes("TOOL")) {
    notify("session/update", {
      sessionId: sid,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_1",
        title: "bash",
        kind: "execute",
        rawInput: { command: "echo hi" },
      },
    });
    notify("session/update", {
      sessionId: sid,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_1",
        status: "in_progress",
      },
    });
    notify("session/update", {
      sessionId: sid,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_1",
        status: "completed",
        rawOutput: { stdout: "hi\n" },
      },
    });
    notify("session/update", {
      sessionId: sid,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "tool done" } },
    });
    reply(id, { stopReason: "end_turn" });
    return;
  }

  if (text.includes("PLAN")) {
    notify("session/update", {
      sessionId: sid,
      update: {
        sessionUpdate: "plan",
        entries: [
          { content: "Inspect code", status: "completed" },
          { content: "Write tests", status: "in_progress" },
          { content: "Ship it", status: "pending" },
        ],
      },
    });
    notify("session/update", {
      sessionId: sid,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "planned" } },
    });
    reply(id, { stopReason: "end_turn" });
    return;
  }

  if (text.includes("USAGE")) {
    notify("session/update", {
      sessionId: sid,
      update: { sessionUpdate: "usage_update", used: 1000, size: 200_000 },
    });
    notify("session/update", {
      sessionId: sid,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "usage ok" } },
    });
    reply(id, {
      stopReason: "end_turn",
      usage: {
        inputTokens: 120,
        outputTokens: 45,
        cachedReadTokens: 30,
        thoughtTokens: 15,
        totalTokens: 165,
      },
    });
    return;
  }

  if (text.includes("SWITCH_MODEL")) {
    currentModel = "anthropic/claude-opus-4-6";
    currentEffort = "high";
    notify("session/update", {
      sessionId: sid,
      update: { sessionUpdate: "config_option_update", configOptions: buildConfigOptions() },
    });
    notify("session/update", {
      sessionId: sid,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "switched" } },
    });
    reply(id, { stopReason: "end_turn" });
    return;
  }

  if (text.includes("CANCEL_PERMISSION")) {
    const reqId = ++serverReqId;
    emit({
      id: reqId,
      method: "session/request_permission",
      params: {
        sessionId: sid,
        toolCall: { toolCallId: "call_cancel", title: "bash", kind: "execute", rawInput: { command: "sleep 1" } },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 40));
    notify("$/cancel_request", { requestId: reqId });
    const answer = await new Promise<Record<string, unknown>>((resolve) => {
      pendingClientReplies.set(reqId, resolve);
      setTimeout(() => resolve({ timeout: true }), 1000);
    });
    record({ event: "cancelled-permission-reply", answer });
    notify("session/update", {
      sessionId: sid,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "perm cancelled" } },
    });
    reply(id, { stopReason: "end_turn" });
    return;
  }

  if (text.includes("PERMISSION")) {
    notify("session/update", {
      sessionId: sid,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_perm",
        title: "bash",
        kind: "execute",
        rawInput: { command: "rm -rf /tmp/example" },
        locations: [{ path: "/tmp/example" }],
      },
    });
    const permReply = await sendClientRequest("session/request_permission", {
      sessionId: sid,
      toolCall: { toolCallId: "call_perm" },
      options: [
        { optionId: "opt_allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "opt_allow_always", name: "Allow always", kind: "allow_always" },
        { optionId: "opt_reject_once", name: "Reject once", kind: "reject_once" },
        { optionId: "opt_reject_always", name: "Reject always", kind: "reject_always" },
      ],
    });
    record({ event: "permission-reply", reply: permReply });
    const result = (permReply["result"] ?? {}) as { outcome?: { outcome?: string; optionId?: string } };
    const outcome = result.outcome?.outcome ?? "unknown";
    const optionId = result.outcome?.optionId ?? "none";
    notify("session/update", {
      sessionId: sid,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `permission:${outcome}:${optionId}` },
      },
    });
    reply(id, { stopReason: "end_turn" });
    return;
  }

  const suffix =
    images > 0 || resources > 0 ? ` [images=${images},resources=${resources}]` : "";
  notify("session/update", {
    sessionId: sid,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `echo:${text}${suffix}` } },
  });
  reply(id, { stopReason: "end_turn" });
}

function handleMessage(frame: Record<string, unknown>): void {
  const hasId = Object.hasOwn(frame, "id");
  const method = typeof frame["method"] === "string" ? frame["method"] : undefined;

  // Reply from client to our server->client request (e.g. session/request_permission)
  if (method === undefined && hasId && typeof frame["id"] === "number") {
    const waiter = pendingClientReplies.get(frame["id"]);
    if (waiter) {
      pendingClientReplies.delete(frame["id"]);
      waiter(frame);
    }
    return;
  }

  const id = frame["id"];
  const params = (frame["params"] ?? {}) as Record<string, unknown>;
  record({ event: "rpc", method, params });

  switch (method) {
    case "initialize": {
      const version = process.env["FAKE_PROTOCOL_VERSION"] ? Number(process.env["FAKE_PROTOCOL_VERSION"]) : 1;
      const sessionCapabilities: Record<string, unknown> = {};
      if (process.env["FAKE_NO_RESUME"] !== "1") sessionCapabilities["resume"] = {};
      if (process.env["FAKE_NO_CLOSE"] !== "1") sessionCapabilities["close"] = {};
      reply(id, {
        protocolVersion: version,
        agentCapabilities: {
          loadSession: process.env["FAKE_NO_LOAD"] !== "1",
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities,
        },
        agentInfo: { name: "OpenCode-Fake", version: "1.19.6" },
      });
      return;
    }

    case "session/new": {
      sessionSeq += 1;
      currentSessionId = process.env["FAKE_SESSION_ID"] ?? `ses_fake_${process.pid}_${sessionSeq}`;
      currentModel = "opencode/big-pickle";
      currentEffort = undefined;
      const sessions = loadSessions();
      sessions[currentSessionId] = { cwd: String(params["cwd"] ?? ""), model: currentModel };
      saveSessions(sessions);
      reply(id, {
        sessionId: currentSessionId,
        configOptions: buildConfigOptions(),
      });
      return;
    }

    case "session/resume":
    case "session/load": {
      const requested = String(params["sessionId"] ?? "");
      const sessions = loadSessions();
      if (statePath && !sessions[requested]) {
        replyError(id, -32602, `session not found: ${requested}`);
        return;
      }
      currentSessionId = requested;
      currentModel = sessions[requested]?.model ?? "opencode/big-pickle";
      currentEffort = sessions[requested]?.effort;
      if (method === "session/load") {
        // Replay historical chunk before replying; adapter must not treat replay as live turn text.
        notify("session/update", {
          sessionId: currentSessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed history" } },
        });
      }
      reply(id, {
        sessionId: currentSessionId,
        configOptions: buildConfigOptions(),
      });
      return;
    }

    case "session/set_config_option": {
      const configId = String(params["configId"] ?? "");
      const value = String(params["value"] ?? "");
      if (configId === "model") {
        const known = ["opencode/big-pickle", "openai/gpt-5", "anthropic/claude-opus-4-6"];
        if (!known.includes(value)) {
          replyError(id, -32602, `Invalid params: model not found: ${value}`);
          return;
        }
        currentModel = value;
        currentEffort = value === "opencode/big-pickle" ? undefined : "medium";
      } else if (configId === "effort") {
        const known = ["low", "medium", "high", "max"];
        if (!known.includes(value)) {
          replyError(id, -32602, `Invalid params: unsupported effort: ${value}`);
          return;
        }
        currentEffort = value;
      } else {
        replyError(id, -32602, `Unknown configId: ${configId}`);
        return;
      }
      const sessions = loadSessions();
      if (sessions[currentSessionId]) {
        sessions[currentSessionId] = {
          ...sessions[currentSessionId]!,
          model: currentModel,
          ...(currentEffort === undefined ? {} : { effort: currentEffort }),
        };
        saveSessions(sessions);
      }
      reply(id, { configOptions: buildConfigOptions() });
      return;
    }

    case "session/prompt": {
      void handlePrompt(id, params);
      return;
    }

    case "session/cancel": {
      activeCancel?.();
      return;
    }

    case "session/close": {
      reply(id, {});
      return;
    }

    default: {
      if (hasId) replyError(id, -32601, `method not found: ${String(method)}`);
    }
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  for (;;) {
    const nl = buffer.indexOf("\n");
    if (nl === -1) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line === "") continue;
    try {
      handleMessage(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // Ignore malformed input in test fixture.
    }
  }
});
process.stdin.on("end", () => {
  process.exit(0);
});
