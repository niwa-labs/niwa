import { describe, expect, test } from "bun:test";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { OptionIdSchema } from "@niwa-labs/core";
import {
  AskAnswerValidationError,
  Unsupported,
  controlConformance,
  harnessId,
  machineId,
  modelName,
  promptFromText,
} from "@niwa-labs/harness";
import type { LifeEvent } from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import { grok, grokKind, grokSides } from "../src/index.ts";

const HARNESS = harnessId("grok-test");
const MACHINE = machineId("m-1");

const FAKE_GROK_SCRIPT = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const log = process.env.FAKE_GROK_LOG;
const mode = process.env.FAKE_GROK_MODE ?? "normal";
const out = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");

let currentModel = "grok-4.6";
let currentEffort = "high";
let pending = null;
let sessionId = "019a0000-0000-7000-8000-111111111111";

function configOptions() {
  return [
    {
      id: "model",
      category: "model",
      currentValue: currentModel,
      options: [
        { value: "grok-4.6", name: "Grok 4.6" },
        { value: "grok-4.5", name: "Grok 4.5" },
      ],
    },
    {
      id: "reasoning_effort",
      category: "thought_level",
      currentValue: currentEffort,
      options:
        currentModel === "grok-4.6"
          ? [
              { value: "xhigh", name: "Extra High" },
              { value: "high", name: "High" },
              { value: "medium", name: "Medium" },
              { value: "low", name: "Low" },
            ]
          : [
              { value: "high", name: "High" },
              { value: "medium", name: "Medium" },
              { value: "low", name: "Low" },
            ],
    },
  ];
}

function finishPrompt(stopReason, opts = {}) {
  if (!pending) return;
  const req = pending;
  pending = null;
  if (opts.error) {
    out({ id: req.id, error: opts.error });
    return;
  }
  if (stopReason !== "cancelled" && opts.text !== undefined) {
    out({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: opts.text },
        },
      },
    });
  }
  out({
    id: req.id,
    result: {
      stopReason,
      _meta: {
        modelId: currentModel,
        usage: {
          inputTokens: 1200,
          outputTokens: 80,
          totalTokens: 1280,
          cachedReadTokens: 400,
          cacheCreationTokens: 50,
          reasoningTokens: 30,
          costUsdTicks: 25_000_000,
        },
        ...(opts.structuredOutput !== undefined ? { structuredOutput: opts.structuredOutput } : {}),
        ...(opts.structuredOutputError ? { structuredOutputError: opts.structuredOutputError } : {}),
      },
    },
  });
}

let buf = "";
for await (const chunk of process.stdin) {
  buf += chunk;
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const frame = JSON.parse(line);
    if (log) appendFileSync(log, JSON.stringify(frame) + "\\n");

    if (frame.method === "initialize") {
      if (mode === "bad-version") {
        out({ id: frame.id, result: { protocolVersion: 99, agentCapabilities: {} } });
        continue;
      }
      out({
        id: frame.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { list: {}, resume: {}, close: {} },
          },
          authMethods: [],
          _meta: {
            modelState: {
              currentModelId: currentModel,
              availableModels: [
                { modelId: "grok-4.6", _meta: { totalContextTokens: 500000 } },
                { modelId: "grok-4.5", _meta: { totalContextTokens: 500000 } },
              ],
            },
          },
        },
      });
    } else if (frame.method === "session/new") {
      if (frame.params?._meta?.modelId) currentModel = frame.params._meta.modelId;
      if (frame.params?._meta?.reasoningEffort) currentEffort = frame.params._meta.reasoningEffort;
      out({ id: frame.id, result: { sessionId, configOptions: configOptions() } });
    } else if (frame.method === "session/resume") {
      sessionId = frame.params.sessionId;
      if (frame.params?._meta?.reasoningEffort) currentEffort = frame.params._meta.reasoningEffort;
      out({ id: frame.id, result: { sessionId, configOptions: configOptions() } });
    } else if (frame.method === "session/set_config_option") {
      if (frame.params.configId === "model") currentModel = frame.params.value;
      if (frame.params.configId === "reasoning_effort") currentEffort = frame.params.value;
      out({ id: frame.id, result: { configOptions: configOptions() } });
    } else if (frame.method === "session/close") {
      out({ id: frame.id, result: { _meta: { "x.ai/closeOutcome": "closed" } } });
    } else if (frame.method === "session/prompt") {
      pending = frame;
      const text = frame.params?.prompt?.[0]?.text ?? "";
      const hasSchema = Boolean(frame.params?._meta?.outputSchema);

      if (text.includes("trigger-compact")) {
        out({
          method: "_x.ai/session_notification",
          params: {
            sessionId,
            update: {
              sessionUpdate: "auto_compact_completed",
              tokens_before: 180000,
              tokens_after: 22000,
              summary_preview: "Compacted earlier turns.",
            },
          },
        });
        finishPrompt("end_turn", { text: "after compact" });
      } else if (text.includes("trigger-rate-limit")) {
        finishPrompt("end_turn", {
          error: { code: -32003, message: "Rate limited", data: { message: "Slow down", retryAfterMs: 3000 } },
        });
      } else if (text.includes("trigger-permission")) {
        out({
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-99",
              title: "run_terminal_command",
              kind: "execute",
              rawInput: { command: "echo hi" },
            },
          },
        });
        out({
          id: "perm-99",
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: { toolCallId: "tc-99" },
            options: [
              { optionId: "allow_once", name: "Allow", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          },
        });
      } else if (text.includes("bad-schema")) {
        finishPrompt("end_turn", {
          text: "{\\"wrong\\":true}",
          structuredOutput: { wrong: true },
          structuredOutputError: "missing required fields",
        });
      } else if (hasSchema) {
        const schema = frame.params._meta.outputSchema;
        const isWrapped = schema?.properties?.value !== undefined && Object.keys(schema.properties).length === 1;
        const payload = isWrapped ? { value: "structured-ok" } : { answer: 42, ok: true };
        finishPrompt("end_turn", {
          text: JSON.stringify(payload),
          structuredOutput: payload,
        });
      } else if (text.includes("hold")) {
        // Stay open until cancelled.
      } else {
        finishPrompt("end_turn", { text: "reply:" + text });
      }
    } else if (frame.method === "session/cancel") {
      finishPrompt("cancelled");
    } else if (frame.method === undefined && frame.id === "perm-99") {
      finishPrompt("end_turn", { text: "perm:" + JSON.stringify(frame.result) });
    }
  }
}
`;

async function makeFake(mode = "normal") {
  const dir = await tempDir("grok-control-test");
  const bin = join(dir, "fake-grok");
  const log = join(dir, "frames.jsonl");
  await writeFile(bin, FAKE_GROK_SCRIPT);
  await chmod(bin, 0o755);
  return {
    dir,
    bin,
    log,
    env: { FAKE_GROK_LOG: log, FAKE_GROK_MODE: mode },
    async frames(): Promise<Array<Record<string, unknown>>> {
      const raw = await readFile(log, "utf8").catch(() => "");
      return raw
        .split("\n")
        .filter((line) => line.trim().startsWith("{"))
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
    async cleanup() {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function collectUntilTurnEnd(stream: AsyncIterator<LifeEvent>): Promise<LifeEvent[]> {
  const events: LifeEvent[] = [];
  for (;;) {
    const next = await stream.next();
    if (next.done) break;
    events.push(next.value);
    if (next.value.kind === "turn-ended") break;
  }
  return events;
}

describe("grokControl", () => {
  test("validates unsupported options before spawning", async () => {
    const fake = await makeFake();
    const binding = grok({
      id: HARNESS,
      home: fake.dir,
      control: { binary: fake.bin, env: fake.env },
    });
    const control = binding.control!;
    try {
      expect(control.contextChannels).toEqual({
        turnContext: true,
        emptyStart: true,
        systemAppend: { start: true, coldResume: false },
      });

      await expect(
        control.start({ prompt: promptFromText("hi"), tools: "niwa-only" }),
      ).rejects.toBeInstanceOf(Unsupported);
      await expect(
        control.start({ prompt: promptFromText("hi"), tools: { allow: ["read_file"] } }),
      ).rejects.toBeInstanceOf(Unsupported);
      await expect(
        control.start({
          prompt: promptFromText("hi"),
          visible: { actions: [], disabledTools: ["bash"] },
        }),
      ).rejects.toBeInstanceOf(Unsupported);
      await expect(
        control.start({ prompt: promptFromText("hi"), blocks: { claude: {} } }),
      ).rejects.toBeInstanceOf(Unsupported);
      await expect(
        control.start({ prompt: promptFromText("hi"), effort: "turbo" }),
      ).rejects.toBeInstanceOf(Unsupported);

      // Zero frames sent to the fake binary.
      expect(await fake.frames()).toEqual([]);
    } finally {
      await control.dispose?.();
      await fake.cleanup();
    }
  });

  test("handles start with systemAppend, TurnUsage, compaction, structured ask, failure, interrupt, and cold resume with effort", async () => {
    const fake = await makeFake();
    const binding = grok({
      id: HARNESS,
      home: fake.dir,
      control: { binary: fake.bin, env: fake.env },
    });
    const control = binding.control!;
    try {
      // 1. Start with systemAppend, model, effort, mode="full", servers
      const started = await control.start({
        cwd: fake.dir,
        model: "grok-4.6",
        effort: "low",
        mode: "full",
        systemAppend: "ALWAYS_BE_BRIEF",
        servers: [{ name: "niwa", command: "bun", args: ["mcp.ts"], env: { A: "1" } }],
        prompt: promptFromText("hello world"),
      });
      expect(started.mode).toBe("full");
      expect(started.first?.status).toBe("started");

      const iter = control.life(started.session)[Symbol.asyncIterator]();
      const firstEvents = await collectUntilTurnEnd(iter);
      expect(firstEvents.some((e) => e.kind === "model" && e.model === modelName("grok-4.6"))).toBe(true);
      const firstEnd = firstEvents.find((e) => e.kind === "turn-ended");
      expect(firstEnd?.kind).toBe("turn-ended");
      if (firstEnd?.kind === "turn-ended") {
        expect(firstEnd.outcome).toBe("completed");
        expect(firstEnd.answer).toBe("reply:hello world");
        expect(firstEnd.usage).toMatchObject({
          input: 1200,
          output: 80,
          cachedRead: 400,
          cachedWrite: 50,
          thought: 30,
          total: 1280,
          contextWindow: 500_000,
          costUsd: 0.0025,
          scope: "turn",
        });
      }

      // Verify _meta.rules, yoloMode, modelId, reasoningEffort, and mcpServers on session/new.
      const frames1 = await fake.frames();
      const newReq = frames1.find((f) => f.method === "session/new");
      expect(newReq?.params).toMatchObject({
        mcpServers: [{ name: "niwa", command: "bun", args: ["mcp.ts"], env: [{ name: "A", value: "1" }] }],
        _meta: {
          yoloMode: true,
          autoMode: false,
          modelId: "grok-4.6",
          reasoningEffort: "low",
          rules: "ALWAYS_BE_BRIEF",
        },
      });

      // 2. Compaction notification emits LifeEvent("compacted")
      await control.send(started.session, "trigger-compact");
      const compactEvents = await collectUntilTurnEnd(iter);
      expect(compactEvents).toContainEqual(
        expect.objectContaining({
          kind: "compaction",
          trigger: "auto",
          tokensBefore: 180000,
          tokensAfter: 22000,
          summary: "Compacted earlier turns.",
        }),
      );

      // 3. Rate limit failure emits structured TurnFailure
      await control.send(started.session, "trigger-rate-limit");
      const failEvents = await collectUntilTurnEnd(iter);
      const failEnd = failEvents.find((e) => e.kind === "turn-ended");
      expect(failEnd?.kind === "turn-ended" && failEnd.outcome).toBe("failed");
      if (failEnd?.kind === "turn-ended") {
        expect(failEnd.failure).toEqual({
          kind: "rate-limit",
          retryAfterMs: 3000,
          code: "acp:-32003",
        });
      }

      // 4. Native structured output ask (object schema + primitive schema + validation error)
      const objAnswer = await control.ask(started.session, {
        schema: z.object({ answer: z.number(), ok: z.boolean() }),
        prompt: promptFromText("compute"),
      });
      expect(objAnswer.value).toEqual({ answer: 42, ok: true });
      await collectUntilTurnEnd(iter);

      const strAnswer = await control.ask(started.session, {
        schema: z.string(),
        prompt: promptFromText("one string"),
      });
      expect(strAnswer.value).toBe("structured-ok");
      await collectUntilTurnEnd(iter);

      await expect(
        control.ask(started.session, {
          schema: z.object({ answer: z.number() }),
          prompt: promptFromText("bad-schema"),
        }),
      ).rejects.toBeInstanceOf(AskAnswerValidationError);
      await collectUntilTurnEnd(iter);

      // 5. Interrupt held turn
      await control.send(started.session, "hold");
      expect(await control.state(started.session)).toBe("running");
      await control.interrupt(started.session);
      const cancelEvents = await collectUntilTurnEnd(iter);
      expect(cancelEvents.find((e) => e.kind === "turn-ended")).toMatchObject({
        outcome: "failed",
        // Grok answered the cancel with a terminal stop reason of its own: delivered.
        failure: { kind: "harness", code: "cancelled", delivery: "delivered" },
      });

      // 6. Cold resume refuses systemAppend, accepts ResumeOptions.effort
      await expect(
        control.resume(started.session, { systemAppend: "NOPE" }),
      ).rejects.toBeInstanceOf(Unsupported);

      await control.close?.(started.session);
      expect(await control.state(started.session)).toBe("unknown");

      await control.resume(started.session, {
        cwd: fake.dir,
        effort: "medium",
        prompt: promptFromText("after cold resume"),
      });
      const resumedIter = control.life(started.session)[Symbol.asyncIterator]();
      const resumedEvents = await collectUntilTurnEnd(resumedIter);
      const resumedEnd = resumedEvents.find((e) => e.kind === "turn-ended");
      expect(resumedEnd?.kind === "turn-ended" && resumedEnd.answer).toBe("reply:after cold resume");

      const allFrames = await fake.frames();
      const resumeReq = allFrames.find((f) => f.method === "session/resume");
      expect(resumeReq?.params).toMatchObject({
        sessionId: started.session.native,
        _meta: { reasoningEffort: "medium" },
      });
    } finally {
      await control.dispose?.();
      await fake.cleanup();
    }
  });

  test("enriches reverse permission requests with tool_call metadata and supports emptyStart", async () => {
    const fake = await makeFake();
    const binding = grok({
      id: HARNESS,
      home: fake.dir,
      control: { binary: fake.bin, env: fake.env },
    });
    const control = binding.control!;
    try {
      let seenTitle = "";
      let seenTarget = "";
      const started = await control.start({
        cwd: fake.dir,
        mode: "ask",
        prompt: promptFromText(""),
        reverse: async (_session, req) => {
          seenTitle = req.question.title;
          seenTarget = req.question.subject?.target ?? "";
          return { ids: [OptionIdSchema.parse("allow_once")] };
        },
      });
      expect(started.first).toBeUndefined();
      expect(await control.state(started.session)).toBe("idle");

      const iter = control.life(started.session)[Symbol.asyncIterator]();
      await control.send(started.session, "trigger-permission");
      const events = await collectUntilTurnEnd(iter);
      const end = events.find((e) => e.kind === "turn-ended");
      expect(seenTitle).toBe("run_terminal_command");
      expect(seenTarget).toContain("echo hi");
      expect(end?.kind === "turn-ended" && end.answer).toContain('"allow_once"');
    } finally {
      await control.dispose?.();
      await fake.cleanup();
    }
  });

  test("passes Niwa controlConformance suite", async () => {
    const fake = await makeFake();
    const binding = grok({
      id: HARNESS,
      home: fake.dir,
      control: { binary: fake.bin, env: fake.env, permissions: "deny" },
    });
    const control = binding.control!;
    try {
      const report = await controlConformance("grok", {
        instance: {
          id: HARNESS,
          kind: grokKind.kind,
          machine: MACHINE,
          home: fake.dir,
          sides: grokSides,
        },
        control,
        declared: grokKind.capabilities,
        dispatched: async () => (await fake.frames()).length,
      })();
      const failed = report.results.filter((r) => !r.passed);
      expect(failed.map((r) => `${r.name}: ${r.detail ?? ""}`)).toEqual([]);
      expect(report.passed).toBe(true);
    } finally {
      await control.dispose?.();
      await fake.cleanup();
    }
  });

  test("refuses incompatible ACP protocol version", async () => {
    const fake = await makeFake("bad-version");
    const binding = grok({
      id: HARNESS,
      home: fake.dir,
      control: { binary: fake.bin, env: fake.env },
    });
    try {
      await expect(
        binding.control!.start({ cwd: fake.dir, prompt: promptFromText("hello") }),
      ).rejects.toThrow(/incompatible ACP version/);
    } finally {
      await binding.control?.dispose?.();
      await fake.cleanup();
    }
  });
});
