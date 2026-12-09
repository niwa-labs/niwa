/**
 * Wave 3B wiring tests for `@niwa-labs/harness-mcode`:
 * - TurnUsage on `turn-ended` (from `McodePromptUsage` + `_meta["minimax-code/turn"]`)
 * - LifeEvent("compacted") on `compactionStage === "installed"`
 * - `ResumeOptions.effort` on cold resume (override + remembered fallback + invalid refusal)
 * - `SessionControl.delegation` + `control.delegation: true`
 * - `PromptAttachment` (image via base64 + local path, fail closed on file/artifact)
 */

import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  LifeEventSchema,
  TurnUsageSchema,
  Unsupported,
  harnessId,
  promptFromText,
  type LifeEvent,
  type PromptAttachment,
} from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import {
  MCODE_ATTACHMENTS,
  mcodeCapabilities,
  mcodeControl,
  mcodeSides,
  type McodeSessionControl,
} from "../src/index.ts";

let dir = "";
let control: McodeSessionControl | undefined;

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

async function startFakeMcode(): Promise<{ control: McodeSessionControl; readLog: (name: string) => Promise<unknown[]> }> {
  dir = await tempDir("mcode-w3b");
  const script = `#!/usr/bin/env bun
const decoder = new TextDecoder();
const { appendFileSync } = await import("node:fs");
const log = (name, value) => appendFileSync(${JSON.stringify(dir)} + "/" + name, JSON.stringify(value) + "\\n");
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const SESSION_ID = "mvs_w3b_mcode_001";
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
          _meta: {
            "minimax-code/extensions": {
              version: 1,
              methods: [
                "mcode/session/steer",
                "mcode/session/delegation/get",
                "mcode/session/delegation/stop",
                "mcode/session/delegation/message",
                "mcode/session/delegation/transcript",
              ],
              notifications: [],
            },
          },
        },
      });
    } else if (msg.method === "session/new" || msg.method === "session/load") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: SESSION_ID,
          models: {
            currentModelId: "minimax/MiniMax-M2.7#thinking",
            availableModels: [{ modelId: "minimax/MiniMax-M2.7#thinking", name: "MiniMax-M2.7 · thinking" }],
          },
          configOptions: [
            { id: "model", currentValue: "minimax/MiniMax-M2.7#thinking", options: [] },
            { id: "thinkingEffort", currentValue: "default", options: [] },
          ],
        },
      });
    } else if (msg.method === "session/set_config_option") {
      log("config.log", msg.params);
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
    } else if (msg.method === "mcode/session/delegation/get") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { snapshot: { schemaVersion: 1, rootSessionId: SESSION_ID, members: [{ sessionId: "mvs_sub_1" }] } },
      });
    } else if (msg.method === "mcode/session/delegation/stop") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          receipt: {
            schemaVersion: 1,
            rootSessionId: SESSION_ID,
            stoppedSessionIds: ["mvs_sub_1"],
            failedSessionIds: [],
          },
        },
      });
    } else if (msg.method === "mcode/session/delegation/message") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { targetSessionId: msg.params.targetSessionId, turnId: "t-sub", mode: "steered" },
      });
    } else if (msg.method === "mcode/session/delegation/transcript") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { targetSessionId: msg.params.targetSessionId, updates: [], hasMore: false },
      });
    } else if (msg.method === "session/prompt") {
      log("prompts.log", msg.params.prompt);
      const text = (msg.params.prompt ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
      if (text === "compact") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: SESSION_ID,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "compacted" },
              _meta: { informational: true, compactionStage: "installed" },
            },
          },
        });
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: SESSION_ID,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply:" + text } },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: {
            totalTokens: 900,
            inputTokens: 600,
            outputTokens: 150,
            cachedReadTokens: 100,
            cachedWriteTokens: 20,
            thoughtTokens: 30,
          },
          _meta: {
            "minimax-code/turn": {
              model: { providerId: "minimax", modelId: "MiniMax-M2.7" },
              usageIncomplete: false,
            },
          },
        },
      });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
}
`;
  const binary = join(dir, "mcode");
  await writeFile(binary, script);
  await chmod(binary, 0o755);
  control = mcodeControl({ harness: harnessId("mcode-w3b"), binary, mode: "full" });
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

describe("Wave 3B mcode wiring", () => {
  test("declares attachments and delegation in capabilities and sides", () => {
    expect(MCODE_ATTACHMENTS).toEqual({ image: true, file: false });
    expect(mcodeSides.control?.attachments).toEqual({ image: true, file: false });
    expect(mcodeSides.control?.delegation).toBe(true);
    expect(mcodeCapabilities().control.attachments).toEqual({
      image: { supported: true, status: "admitted" },
      file: { supported: false },
    });
    expect(mcodeCapabilities().control.delegation).toEqual({ supported: true, status: "admitted" });
  });

  test("emits TurnUsage on turn-ended and LifeEvent('compacted') on compactionStage installed", async () => {
    const { control: ctrl } = await startFakeMcode();
    const { session } = await ctrl.start({ prompt: promptFromText(""), cwd: dir });
    const stream = collectTurnEvents(ctrl.life(session));
    await ctrl.send(session, "compact");
    const events = await stream;

    const compacted = events.filter((e) => e.kind === "compaction");
    expect(compacted).toHaveLength(1);
    expect(() => LifeEventSchema.parse(compacted[0])).not.toThrow();

    const ended = events.find((e) => e.kind === "turn-ended");
    expect(ended?.kind).toBe("turn-ended");
    if (ended?.kind === "turn-ended") {
      expect(TurnUsageSchema.parse(ended.usage)).toEqual({
        input: 600,
        output: 150,
        cachedRead: 100,
        cachedWrite: 20,
        thought: 30,
        total: 900,
        model: "minimax/MiniMax-M2.7" as never,
        incomplete: false,
        scope: "turn",
      });
    }
  });

  test("honors ResumeOptions.effort on cold resume and exposes DelegationControl", async () => {
    const { control: ctrl, readLog } = await startFakeMcode();
    const { session } = await ctrl.start({ prompt: promptFromText(""), cwd: dir, effort: "medium" });

    expect(ctrl.delegation).toBeDefined();
    expect((await ctrl.delegation!.get(session)).snapshot.rootSessionId).toBe(session.native);
    expect((await ctrl.delegation!.message(session, { targetSessionId: "mvs_sub_1", text: "go" })).mode).toBe("steered");
    expect((await ctrl.delegation!.transcript(session, { targetSessionId: "mvs_sub_1" })).hasMore).toBe(false);
    expect((await ctrl.delegation!.stop(session)).receipt.stoppedSessionIds).toEqual(["mvs_sub_1"]);

    await ctrl.stop(session);
    await ctrl.resume(session, { cwd: dir, effort: "max" });
    await ctrl.stop(session);
    await ctrl.resume(session, { cwd: dir });

    await expect(ctrl.resume(session, { cwd: dir, effort: "invalid-level" })).rejects.toBeInstanceOf(Unsupported);

    const configs = (await readLog("config.log")) as Array<{ configId: string; value: string }>;
    expect(configs.filter((c) => c.configId === "thinkingEffort").map((c) => c.value)).toEqual([
      "medium",
      "max",
      "max",
    ]);
  });

  test("delivers image PromptAttachments via ACP ContentBlocks and fails closed on file/artifact", async () => {
    const { control: ctrl, readLog } = await startFakeMcode();
    const imgPath = join(dir, "pic.webp");
    const imgBytes = Buffer.from("RIFF\x00\x00\x00\x00WEBP");
    await writeFile(imgPath, imgBytes);

    const base64Img: PromptAttachment = { kind: "image", source: { base64: "ZGF0YQ==", mime: "image/png" } };
    const pathImg: PromptAttachment = { kind: "image", source: { path: imgPath } };
    const fileAtt: PromptAttachment = { kind: "file", source: { path: imgPath } };

    await expect(
      ctrl.start({ prompt: { sections: [], attachments: [fileAtt] }, cwd: dir }),
    ).rejects.toBeInstanceOf(Unsupported);

    const { session } = await ctrl.start({ prompt: { sections: [], attachments: [base64Img] }, cwd: dir });
    await collectTurnEvents(ctrl.life(session));

    const sent = collectTurnEvents(ctrl.life(session));
    await ctrl.send(session, "look", { attachments: [pathImg] });
    await sent;

    const prompts = (await readLog("prompts.log")) as Array<Array<Record<string, unknown>>>;
    expect(prompts[0]).toEqual([{ type: "image", data: "ZGF0YQ==", mimeType: "image/png" }]);
    expect(prompts[1]).toEqual([
      { type: "text", text: "look" },
      { type: "image", data: imgBytes.toString("base64"), mimeType: "image/webp" },
    ]);
  });

  test("hardens local image reads against symlinks to non-images, non-regular files, and >20 MiB files (P0-1)", async () => {
    const { control: ctrl } = await startFakeMcode();
    const secretPath = join(dir, "secret.txt");
    const leakPng = join(dir, "leak.png");
    await writeFile(secretPath, "not-an-image");
    await symlink(secretPath, leakPng);
    const subDir = join(dir, "dir.png");
    await mkdir(subDir);
    const hugePng = join(dir, "huge.png");
    await writeFile(hugePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    await truncate(hugePng, 20 * 1024 * 1024 + 1);

    for (const badPath of [leakPng, subDir, "/dev/zero", hugePng]) {
      await expect(
        ctrl.start({ prompt: { sections: [], attachments: [{ kind: "image", source: { path: badPath } }] }, cwd: dir }),
      ).rejects.toBeInstanceOf(Unsupported);
    }
  });
});
