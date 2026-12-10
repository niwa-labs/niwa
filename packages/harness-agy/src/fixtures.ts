import { appendFile, chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { harnessId, sessionId } from "@niwa-labs/harness";
import type { FixtureWriter } from "@niwa-labs/harness";

export const AGY_HARNESS = harnessId("agy");

export const writeAgyFixtures: FixtureWriter = async (home, scenario) => {
  const native = `00000000-0000-4000-8000-${String(scenario.length).padStart(12, "0")}`;
  const child = sessionId(AGY_HARNESS, "00000000-0000-4000-9000-000000000001");
  const directory = join(home, "brain", native, ".system_generated", "logs");
  await mkdir(directory, { recursive: true });
  const path = join(directory, "transcript_full.jsonl");
  const summary = "Compacted earlier turns into a concise summary.";
  const base: object[] = [
    { type: "USER_INPUT", content: "<USER_REQUEST>\nHello Antigravity\n</USER_REQUEST>" },
    {
      type: "PLANNER_RESPONSE", step_index: 2, thinking: "Read the notes",
      tool_calls: [{ name: "read_file", args: { Path: "notes.md" } }], content: "Done.",
    },
    { type: "GENERIC", step_index: 3, status: "DONE", content: "Created At: today\nThe notes" },
  ];
  if (scenario === "nested") base.push({
    type: "GENERIC", step_index: 4, status: "DONE",
    content: `Created the following subagent:\n${JSON.stringify({ conversationId: child.native })}`,
  });
  if (scenario === "compaction") base.push({ type: "CHECKPOINT", content: summary });
  if (scenario === "broken") base.push({ type: "FUTURE_RECORD", content: "Unfamiliar" });
  const tail = JSON.stringify({ type: "PLANNER_RESPONSE", content: "Finished streaming." });
  const split = tail.indexOf("streaming");
  await writeFile(path, base.map((record) => JSON.stringify(record)).join("\n") + "\n" +
    (scenario === "running" ? tail.slice(0, split) : ""));
  return {
    session: sessionId(AGY_HARNESS, native),
    ...(scenario === "nested" ? { child } : {}),
    ...(scenario === "compaction" ? { summary } : {}),
    ...(scenario === "running" ? { finish: () => appendFile(path, tail.slice(split) + "\n") } : {}),
    makeUnreadable: () => chmod(path, 0o000),
    remove: () => rm(join(home, "brain", native), { recursive: true, force: true }),
  };
};

/** An executable ACP fixture used by the adapter and umbrella conformance suites. */
export const FAKE_AGY = String.raw`#!/usr/bin/env bun
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
const log = "@LOG@";
const record = (value) => appendFileSync(log, JSON.stringify(value) + "\n");
record({
  method: "test/launch", argv: process.argv.slice(2),
  inherited: Boolean(process.env.ANTIGRAVITY_TEST_INHERITED),
  explicit: process.env.ANTIGRAVITY_TEST_EXPLICIT,
});
if (process.argv[2] === "models") {
  if (!process.env.TEST_AGY_EMPTY_CATALOG) console.log("gemini-test-high\tGemini Test (High)\nclaude-test\tClaude Test");
  process.exit(0);
}
if (process.argv[2] !== "acp") process.exit(2);

const out = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
const reply = (id, result = {}) => out({ id, result });
let sessionId = "00000000-0000-4000-8000-000000000001";
let model = "gemini-test";
let effort = "high";
const models = ["gemini-test-high", "gemini-test-low", "gemini-other-low", "gemini-other-medium", "claude-test"];
const configOptions = () => [
  { id: "model", category: "model", currentValue: model, options: [
    { value: "gemini-test" }, { value: "gemini-other" }, { value: "claude-test" },
  ] },
  { id: "thought_level", category: "thought_level", currentValue: effort,
    options: (model === "gemini-test" ? ["high", "low"] : ["low", "medium"]).map((value) => ({ value })),
  },
];
const update = (sessionUpdate, fields = {}) =>
  out({ method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });
const pending = [];
let timer;
function finish(stopReason) {
  clearTimeout(timer);
  if (!pending.length) return;
  if (stopReason === "end_turn") {
    update("agent_message_chunk", { content: { type: "text", text: "Done." } });
    update("usage_update", { size: 1048576 });
  }
  const last = pending.pop();
  for (const id of pending.splice(0)) reply(id, { stopReason });
  reply(last, {
    stopReason,
    usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 4, cachedWriteTokens: 0, thoughtTokens: 2, totalTokens: 21 },
  });
}
const stop = setInterval(() => {
  if (existsSync("@STOP@")) {
    appendFileSync(log, "stopped\n");
    process.exit(0);
  }
}, 25);
stop.unref();

for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  record(frame);
  const { id, method, params } = frame;
  switch (method) {
    case "initialize":
      if (process.env.TEST_AGY_INIT_ERROR) {
        console.error("setup diagnostic");
        setTimeout(() => out({ id, error: { code: -32603, message: "initialize rejected" } }), 20);
        break;
      }
      reply(id, {
        protocolVersion: process.env.TEST_AGY_VERSION === "wrong" ? 9 : 1,
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
      });
      break;
    case "session/new":
    case "session/resume":
      sessionId = params.sessionId ?? sessionId;
      reply(id, {
        sessionId, configOptions: configOptions(),
        models: { currentModelId: "gemini-test-high", availableModels: models.map((modelId) => ({ modelId, name: modelId })) },
        modes: { currentModeId: "default", availableModes: ["default", "accept-edits", "auto"].map((id) => ({ id })) },
      });
      break;
    case "session/set_model":
      model = params.modelId === "claude-test" ? "claude-test" : params.modelId.slice(0, params.modelId.lastIndexOf("-"));
      effort = params.modelId.endsWith("-medium") ? "medium" : "low";
      if (process.env.TEST_AGY_NO_CONFIG_UPDATE) {
        reply(id);
      } else if (process.env.TEST_AGY_CONFIG_DELAY) {
        reply(id);
        setTimeout(() => update("config_option_update", { configOptions: configOptions() }), 20);
      } else {
        update("config_option_update", { configOptions: configOptions() });
        reply(id);
      }
      break;
    case "session/set_config_option":
      if (params.configId === "model") {
        model = params.value;
        effort = "low";
      } else effort = params.value;
      reply(id, { configOptions: configOptions() });
      break;
    case "session/set_mode":
    case "session/close":
      reply(id);
      break;
    case "session/prompt": {
      const text = params.prompt.filter((block) => block.type === "text").map((block) => block.text).join(" ");
      if (!pending.length) update("agent_message_chunk", { content: { type: "text", text: "Working. " } });
      pending.push(id);
      if (text.startsWith("hold")) break;
      if (text === "exit with unread events") process.exit(0);
      if (text === "diagnostic failure") {
        pending.pop();
        console.error("turn diagnostic");
        setTimeout(() => out({ id, error: { code: -32603, message: "prompt rejected" } }), 20);
        break;
      }
      if (text === "tool without id") {
        update("tool_call", {
          name: "run_command", title: "Command description", args: { CommandLine: "echo hello" },
        });
        update("tool_call_update", {
          name: "run_command", title: "Command result", status: "completed", rawOutput: "hello",
        });
      }
      if (text.startsWith("permission")) {
        const toolCall = { toolCallId: "call", name: "run_command", title: "echo hello", kind: "execute", rawInput: { CommandLine: "echo hello" } };
        update("tool_call", toolCall);
        update("plan", { entries: [{ content: "Run the command", status: "in_progress" }] });
        out({ id: "permission-1", method: "session/request_permission", params: {
          sessionId, toolCall, options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
            { optionId: "always", name: "Always allow", kind: "allow_always" },
          ],
        } });
        if (text.endsWith("cancel")) setTimeout(() => out({ method: "$/cancel_request", params: { requestId: "permission-1" } }), 20);
        break;
      }
      clearTimeout(timer);
      timer = setTimeout(() => finish("end_turn"), 40);
      break;
    }
    case "session/cancel":
      finish("cancelled");
      break;
    default:
      if (id === "permission-1") {
        update("tool_call_update", {
          toolCallId: "call", title: "command output", status: "completed", content: [
            { type: "content", content: { type: "text", text: "hello" } },
          ],
        });
        finish("end_turn");
      }
      break;
  }
}
clearTimeout(timer);
`;
