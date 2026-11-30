/**
 * Wave 3B wiring tests for `@niwa-labs/harness-deepseek`:
 * - TurnUsage on `turn-ended` (from ACP `PromptResponse.usage` + `usage_update` and `usage_update`-only)
 * - `ResumeOptions.effort` on cold resume and `attachIdle`
 * - `PromptAttachment` (image via base64 + local path, fail closed on file/artifact)
 */

import { afterEach, describe, expect, test } from "bun:test";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  TurnUsageSchema,
  Unsupported,
  harnessId,
  promptFromText,
  type LifeEvent,
  type PromptAttachment,
} from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import {
  DEEPSEEK_ATTACHMENTS,
  DEEPSEEK_CAPABILITIES,
  deepseekControl,
  deepseekSides,
  type DeepSeekSessionControl,
} from "../src/index.ts";
import { extractTurnUsage } from "../src/protocol.ts";

let dir = "";
let control: DeepSeekSessionControl | undefined;

afterEach(async () => {
  await control?.dispose();
  control = undefined;
  if (dir !== "") await rm(dir, { recursive: true, force: true });
  dir = "";
});

function collectTurnEvents(stream: AsyncIterable<LifeEvent>, count = 1): Promise<LifeEvent[]> {
  return new Promise<LifeEvent[]>((resolve, reject) => {
    const events: LifeEvent[] = [];
    let ended = 0;
    void (async () => {
      for await (const event of stream) {
        events.push(event);
        if (event.kind === "turn-ended") {
          ended += 1;
          if (ended >= count) {
            resolve(events);
            return;
          }
        }
      }
      reject(new Error("session stream closed before expected turns ended"));
    })().catch(reject);
  });
}

async function startFakeDeepSeek(): Promise<{
  control: DeepSeekSessionControl;
  readLog: (name: string) => Promise<unknown[]>;
}> {
  dir = await tempDir("deepseek-w3b");
  const script = `#!/usr/bin/env bun
const decoder = new TextDecoder();
const { appendFileSync } = await import("node:fs");
const log = (name, value) => appendFileSync(${JSON.stringify(dir)} + "/" + name, JSON.stringify(value) + "\\n");
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const SESSION_ID = "dsh-w3b-001";
let currentModel = "deepseek-v4-pro";
let currentEffort = "high";
const options = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: currentModel,
    options: [{ value: "deepseek-v4-pro", name: "DeepSeek V4 Pro" }],
  },
  {
    id: "reasoning_effort",
    name: "Reasoning effort",
    category: "thought_level",
    type: "select",
    currentValue: currentEffort,
    options: [
      { value: "off", name: "Off" },
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
      { value: "max", name: "Max" },
    ],
  },
];

let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk);
  let at = buffer.indexOf("\\n");
  while (at !== -1) {
    const msg = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    at = buffer.indexOf("\\n");

    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { resume: {}, close: {}, list: {} } },
        },
      });
    } else if (msg.method === "session/new" || msg.method === "session/resume") {
      currentEffort = "high";
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { sessionId: msg.params?.sessionId ?? SESSION_ID, configOptions: options() },
      });
    } else if (msg.method === "session/set_config_option") {
      log("config.log", msg.params);
      if (msg.params.configId === "reasoning_effort") currentEffort = msg.params.value;
      if (msg.params.configId === "model") currentModel = msg.params.value;
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: options() } });
    } else if (msg.method === "session/prompt") {
      log("prompts.log", msg.params.prompt);
      const text = (msg.params.prompt ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: SESSION_ID,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + text } },
        },
      });
      if (text === "usage-update-only") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: SESSION_ID,
            update: {
              sessionUpdate: "usage_update",
              used: 4096,
              size: 131072,
              cost: { amount: 0.0125, currency: "USD" },
            },
          },
        });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      } else {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: SESSION_ID,
            update: { sessionUpdate: "usage_update", used: 2048, size: 131072 },
          },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            stopReason: "end_turn",
            usage: {
              inputTokens: 1200,
              outputTokens: 300,
              cachedReadTokens: 400,
              thoughtTokens: 148,
              totalTokens: 2048,
            },
          },
        });
      }
    } else if (msg.method === "session/close") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
}
`;
  const binary = join(dir, "dsh");
  await writeFile(binary, script);
  await chmod(binary, 0o755);
  control = deepseekControl(
    { id: harnessId("deepseek-w3b"), home: join(dir, "home"), binary: undefined, model: undefined },
    { program: [binary], stopGraceMs: 200 },
  );
  const readLog = async (name: string): Promise<unknown[]> => {
    try {
      const raw = await readFile(join(dir, name), "utf8");
      return raw.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  return { control, readLog };
}

describe("Wave 3B deepseek wiring", () => {
  test("declares image attachments in capabilities and sides", () => {
    expect(DEEPSEEK_ATTACHMENTS).toEqual({ image: true, file: false });
    expect(deepseekSides.control?.attachments).toEqual({ image: true, file: false });
    expect(DEEPSEEK_CAPABILITIES.control.attachments).toEqual({
      image: { supported: true, status: "admitted" },
      file: { supported: false },
    });
  });

  test("maps PromptResponse.usage and usage_update notifications to TurnUsage on turn-ended", async () => {
    const { control: ctrl } = await startFakeDeepSeek();
    const { session } = await ctrl.start({ prompt: promptFromText(""), cwd: dir });

    // Case 1: PromptResponse.usage + usage_update contextWindow
    const firstTurn = collectTurnEvents(ctrl.life(session));
    await ctrl.send(session, "with-prompt-usage");
    const firstEnd = (await firstTurn).find((e) => e.kind === "turn-ended");
    expect(firstEnd?.kind).toBe("turn-ended");
    if (firstEnd?.kind === "turn-ended") {
      expect(TurnUsageSchema.parse(firstEnd.usage)).toEqual({
        input: 1200,
        output: 300,
        cachedRead: 400,
        thought: 148,
        total: 2048,
        contextWindow: 131072,
        model: "deepseek-v4-pro" as never,
        scope: "turn",
      });
    }

    // Case 2: usage_update only (cumulative context + cost)
    const secondTurn = collectTurnEvents(ctrl.life(session));
    await ctrl.send(session, "usage-update-only");
    const secondEnd = (await secondTurn).find((e) => e.kind === "turn-ended");
    expect(secondEnd?.kind).toBe("turn-ended");
    if (secondEnd?.kind === "turn-ended") {
      expect(TurnUsageSchema.parse(secondEnd.usage)).toEqual({
        input: 4096,
        output: 0,
        total: 4096,
        contextWindow: 131072,
        costUsd: 0.0125,
        model: "deepseek-v4-pro" as never,
        scope: "cumulative",
      });
    }

    expect(extractTurnUsage(undefined, undefined)).toBeUndefined();
  });

  test("honors ResumeOptions.effort on cold resume and attachIdle", async () => {
    const { control: ctrl, readLog } = await startFakeDeepSeek();
    const { session } = await ctrl.start({ prompt: promptFromText(""), cwd: dir, effort: "low" });
    await ctrl.close(session);

    // Cold resume overrides remembered effort to "max"
    await ctrl.resume(session, { cwd: dir, effort: "max" });
    await ctrl.close(session);

    // Cold attachIdle overrides effort to "off"
    await ctrl.attachIdle!(session, { cwd: dir, effort: "off" });
    await ctrl.close(session);

    // Refuses unsupported effort before spawning
    await expect(ctrl.resume(session, { cwd: dir, effort: "xhigh" })).rejects.toBeInstanceOf(Unsupported);

    const configs = (await readLog("config.log")) as Array<{ configId: string; value: string }>;
    expect(configs.filter((c) => c.configId === "reasoning_effort").map((c) => c.value)).toEqual([
      "low",
      "max",
      "off",
    ]);
  });

  test("delivers image PromptAttachments via ACP ContentBlocks and fails closed on file/artifact", async () => {
    const { control: ctrl, readLog } = await startFakeDeepSeek();
    const jpgPath = join(dir, "photo.jpg");
    const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    await writeFile(jpgPath, jpgBytes);

    const base64Img: PromptAttachment = { kind: "image", source: { base64: "YWJj", mime: "image/png" } };
    const pathImg: PromptAttachment = { kind: "image", source: { path: jpgPath } };
    const fileAtt: PromptAttachment = { kind: "file", source: { path: jpgPath } };
    const artifactAtt: PromptAttachment = {
      kind: "image",
      source: { artifact: { digest: `sha256:${"b".repeat(64)}`, size: 6, type: "image/jpeg" } },
    };

    await expect(
      ctrl.start({ prompt: { sections: [], attachments: [fileAtt] }, cwd: dir }),
    ).rejects.toBeInstanceOf(Unsupported);
    await expect(
      ctrl.start({ prompt: { sections: [], attachments: [artifactAtt] }, cwd: dir }),
    ).rejects.toBeInstanceOf(Unsupported);

    const { session, first } = await ctrl.start({
      prompt: { sections: [], attachments: [base64Img] },
      cwd: dir,
    });
    expect(first?.status).toBe("started");
    await collectTurnEvents(ctrl.life(session));

    const sent = collectTurnEvents(ctrl.life(session));
    await ctrl.send(session, "inspect", { attachments: [pathImg] });
    await sent;

    const prompts = (await readLog("prompts.log")) as Array<Array<Record<string, unknown>>>;
    expect(prompts[0]).toEqual([{ type: "image", data: "YWJj", mimeType: "image/png" }]);
    expect(prompts[1]).toEqual([
      { type: "text", text: "inspect" },
      { type: "image", data: jpgBytes.toString("base64"), mimeType: "image/jpeg" },
    ]);
  });
});
