/**
 * Wave 3B wiring tests for `@niwa-labs/harness-ncode`:
 * - TurnUsage on `turn-ended` (from `NcodePromptUsage` + `_meta["minimax-code/turn"]`)
 * - LifeEvent("compacted") on `compactionStage === "installed"`
 * - `ResumeOptions.effort` on cold resume (override + remembered fallback + invalid refusal)
 * - `SessionControl.delegation` + `control.delegation: true`
 * - `PromptAttachment` (image via base64 + local path, image-only prompt, steer bypass, fail closed on file/artifact)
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
  NCODE_ATTACHMENTS,
  ncodeCapabilities,
  ncodeControl,
  ncodeSides,
  ncodeTurnUsage,
  type NcodeSessionControl,
} from "../src/index.ts";

let dir = "";
let control: NcodeSessionControl | undefined;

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

async function startFakeNcode(): Promise<{ control: NcodeSessionControl; readLog: (name: string) => Promise<unknown[]> }> {
  dir = await tempDir("ncode-w3b");
  const script = `#!/usr/bin/env bun
const decoder = new TextDecoder();
const { appendFileSync } = await import("node:fs");
const log = (name, value) => appendFileSync(${JSON.stringify(dir)} + "/" + name, JSON.stringify(value) + "\\n");
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const SESSION_ID = "mvs_w3b_ncode_001";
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
                "mcode/session/turn_status",
                "mcode/session/tools",
                "session/history",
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
            currentModelId: "minimax/MiniMax-M3.1-Flash",
            availableModels: [{ modelId: "minimax/MiniMax-M3.1-Flash", name: "MiniMax-M3.1-Flash" }],
          },
          configOptions: [
            { id: "model", currentValue: "minimax/MiniMax-M3.1-Flash", options: [] },
            { id: "thinkingEffort", currentValue: "default", options: [] },
          ],
        },
      });
    } else if (msg.method === "session/set_config_option") {
      log("config.log", msg.params);
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
    } else if (msg.method === "mcode/session/tools") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { policy: { mode: "legacy" }, catalog: [], effective: [] },
      });
    } else if (msg.method === "mcode/session/turn_status") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { activeTurn: null, latestActivity: null, queue: { pendingCount: 0, paused: false } },
      });
    } else if (msg.method === "mcode/session/steer") {
      log("steer.log", msg.params);
      send({ jsonrpc: "2.0", id: msg.id, result: { steered: true } });
    } else if (msg.method === "mcode/session/delegation/get") {
      log("delegation.log", { method: msg.method, params: msg.params });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { snapshot: { schemaVersion: 1, rootSessionId: SESSION_ID, members: [{ sessionId: "mvs_child_1" }] } },
      });
    } else if (msg.method === "mcode/session/delegation/stop") {
      log("delegation.log", { method: msg.method, params: msg.params });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          receipt: {
            schemaVersion: 1,
            rootSessionId: SESSION_ID,
            targetSessionId: msg.params?.targetSessionId,
            stoppedSessionIds: [msg.params?.targetSessionId ?? "mvs_child_1"],
            failedSessionIds: [],
          },
        },
      });
    } else if (msg.method === "mcode/session/delegation/message") {
      log("delegation.log", { method: msg.method, params: msg.params });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { targetSessionId: msg.params.targetSessionId, turnId: "turn-child-1", mode: "steered" },
      });
    } else if (msg.method === "mcode/session/delegation/transcript") {
      log("delegation.log", { method: msg.method, params: msg.params });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          targetSessionId: msg.params.targetSessionId,
          updates: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "subagent ok" } }],
          hasMore: false,
        },
      });
    } else if (msg.method === "session/prompt") {
      log("prompts.log", msg.params.prompt);
      const text = (msg.params.prompt ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
      if (text === "compact-turn") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: SESSION_ID,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "preparing compaction" },
              _meta: { informational: true, compactionStage: "preparing" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: SESSION_ID,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "compaction installed" },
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
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done:" + text } },
        },
      });
      const sendPromptResult = () => {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            stopReason: "end_turn",
            usage: {
              totalTokens: 1620,
              inputTokens: 1000,
              outputTokens: 200,
              cachedReadTokens: 300,
              cachedWriteTokens: 40,
              thoughtTokens: 80,
            },
            _meta: {
              "minimax-code/turn": {
                runId: "run-1",
                turnId: "turn-1",
                model: { providerId: "minimax", modelId: "MiniMax-M3.1-Flash" },
                usageIncomplete: true,
              },
            },
          },
        });
      };
      if (text === "slow-turn") setTimeout(sendPromptResult, 80);
      else sendPromptResult();
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
}
`;
  const binary = join(dir, "ncode");
  await writeFile(binary, script);
  await chmod(binary, 0o755);
  control = ncodeControl({ harness: harnessId("ncode-w3b"), binary, mode: "full" });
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

describe("Wave 3B ncode wiring", () => {
  test("declares attachments and delegation in capabilities and sides", () => {
    expect(NCODE_ATTACHMENTS).toEqual({ image: true, file: false });
    expect(ncodeSides.control?.attachments).toEqual({ image: true, file: false });
    expect(ncodeSides.control?.delegation).toBe(true);
    expect(ncodeCapabilities().control.attachments).toEqual({
      image: { supported: true, status: "admitted" },
      file: { supported: false },
    });
    expect(ncodeCapabilities().control.delegation).toEqual({ supported: true, status: "admitted" });
  });

  test("emits TurnUsage on turn-ended and LifeEvent('compacted') on compactionStage installed", async () => {
    const { control: ctrl } = await startFakeNcode();
    const { session } = await ctrl.start({ prompt: promptFromText(""), cwd: dir });
    const stream = collectTurnEvents(ctrl.life(session));
    await ctrl.send(session, "compact-turn");
    const events = await stream;

    const compacted = events.filter((e) => e.kind === "compaction");
    expect(compacted).toHaveLength(1);
    expect(() => LifeEventSchema.parse(compacted[0])).not.toThrow();

    const ended = events.find((e) => e.kind === "turn-ended");
    expect(ended?.kind).toBe("turn-ended");
    if (ended?.kind === "turn-ended") {
      expect(ended.usage).toBeDefined();
      const parsed = TurnUsageSchema.parse(ended.usage);
      expect(parsed).toEqual({
        input: 1000,
        output: 200,
        cachedRead: 300,
        cachedWrite: 40,
        thought: 80,
        total: 1620,
        model: "minimax/MiniMax-M3.1-Flash" as typeof parsed.model,
        incomplete: true,
        scope: "turn",
      });
    }

    expect(
      ncodeTurnUsage(
        { totalTokens: 50, inputTokens: 30, outputTokens: 20 },
        undefined,
        "minimax/fallback" as never,
      ),
    ).toEqual({
      input: 30,
      output: 20,
      total: 50,
      model: "minimax/fallback" as never,
      scope: "turn",
    });
  });

  test("honors ResumeOptions.effort on cold resume with fallback to remembered effort", async () => {
    const { control: ctrl, readLog } = await startFakeNcode();
    const { session } = await ctrl.start({ prompt: promptFromText(""), cwd: dir, effort: "low" });
    await ctrl.stop(session);

    // Cold resume without explicit effort inherits remembered "low"
    await ctrl.resume(session, { cwd: dir });
    await ctrl.stop(session);

    // Cold resume with explicit effort overrides to "high"
    await ctrl.resume(session, { cwd: dir, effort: "high" });
    await ctrl.stop(session);

    // Next cold resume inherits updated "high"
    await ctrl.resume(session, { cwd: dir });

    // Invalid effort fails closed before launch
    await expect(ctrl.resume(session, { cwd: dir, effort: "bogus" })).rejects.toBeInstanceOf(Unsupported);

    const configs = (await readLog("config.log")) as Array<{ configId: string; value: string }>;
    const efforts = configs.filter((c) => c.configId === "thinkingEffort").map((c) => c.value);
    expect(efforts).toEqual(["low", "low", "high", "high"]);
  });

  test("exposes standard SessionControl.delegation surface", async () => {
    const { control: ctrl } = await startFakeNcode();
    const { session } = await ctrl.start({ prompt: promptFromText(""), cwd: dir });

    expect(ctrl.delegation).toBeDefined();
    const got = await ctrl.delegation!.get(session);
    expect(got.snapshot.rootSessionId).toBe(session.native);
    const msg = await ctrl.delegation!.message(session, {
      targetSessionId: "mvs_child_1",
      text: "ping child",
      clientRequestId: "req-1",
    });
    expect(msg).toEqual({ targetSessionId: "mvs_child_1", turnId: "turn-child-1", mode: "steered" });
    const tx = await ctrl.delegation!.transcript(session, { targetSessionId: "mvs_child_1", limit: 10 });
    expect(tx.updates).toHaveLength(1);
    const stopped = await ctrl.delegation!.stop(session, { targetSessionId: "mvs_child_1" });
    expect(stopped.receipt.stoppedSessionIds).toEqual(["mvs_child_1"]);
  });

  test("delivers image PromptAttachments via ACP ContentBlocks and fails closed on unsupported kinds/sources", async () => {
    const { control: ctrl, readLog } = await startFakeNcode();
    const pngPath = join(dir, "sample.png");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    await writeFile(pngPath, pngBytes);

    const base64Img: PromptAttachment = {
      kind: "image",
      source: { base64: "aW1hZ2UtZGF0YQ==", mime: "image/jpeg" },
    };
    const pathImg: PromptAttachment = { kind: "image", source: { path: pngPath }, name: "sample.png" };
    const fileAttachment: PromptAttachment = {
      kind: "file",
      source: { base64: "aGVsbG8=", mime: "text/plain" },
    };
    const artifactAttachment: PromptAttachment = {
      kind: "image",
      source: { artifact: { digest: `sha256:${"a".repeat(64)}`, size: 12, type: "image/png" } },
    };

    // Fail closed on file and artifact attachments
    await expect(
      ctrl.start({ prompt: { sections: [{ id: "p", tier: "volatile", text: "hi" }], attachments: [fileAttachment] }, cwd: dir }),
    ).rejects.toBeInstanceOf(Unsupported);
    await expect(
      ctrl.start({ prompt: { sections: [{ id: "p", tier: "volatile", text: "hi" }], attachments: [artifactAttachment] }, cwd: dir }),
    ).rejects.toBeInstanceOf(Unsupported);

    // Start with image-only prompt (empty text)
    const { session, first } = await ctrl.start({
      prompt: { sections: [], attachments: [base64Img] },
      cwd: dir,
    });
    expect(first?.status).toBe("started");
    await collectTurnEvents(ctrl.life(session));

    // Send with local path image + fail closed on file attachment
    await expect(ctrl.send(session, "no file", { attachments: [fileAttachment] })).rejects.toBeInstanceOf(Unsupported);
    const sendDone = collectTurnEvents(ctrl.life(session));
    await ctrl.send(session, "describe", { attachments: [pathImg] });
    await sendDone;

    // into: "turn" with image attachment bypasses text-only steer and queues full session/prompt
    const twoTurns = collectTurnEvents(ctrl.life(session), 2);
    await ctrl.send(session, "slow-turn");
    const receipt = await ctrl.send(session, "attached-followup", { into: "turn", attachments: [base64Img] });
    expect(receipt.status).toBe("queued");
    await twoTurns;
    expect(await readLog("steer.log")).toEqual([]);

    // Resume with image attachment
    const resumeDone = collectTurnEvents(ctrl.life(session));
    await ctrl.resume(session, {
      prompt: { sections: [{ id: "p", tier: "volatile", text: "resumed" }], attachments: [base64Img] },
    });
    await resumeDone;

    const prompts = (await readLog("prompts.log")) as Array<Array<Record<string, unknown>>>;
    expect(prompts[0]).toEqual([{ type: "image", data: "aW1hZ2UtZGF0YQ==", mimeType: "image/jpeg" }]);
    expect(prompts[1]).toEqual([
      { type: "text", text: "describe" },
      { type: "image", data: pngBytes.toString("base64"), mimeType: "image/png" },
    ]);
    expect(prompts[3]).toEqual([
      { type: "text", text: "attached-followup" },
      { type: "image", data: "aW1hZ2UtZGF0YQ==", mimeType: "image/jpeg" },
    ]);
    expect(prompts[4]).toEqual([
      { type: "text", text: "resumed" },
      { type: "image", data: "aW1hZ2UtZGF0YQ==", mimeType: "image/jpeg" },
    ]);
  });

  test("hardens local image reads against symlinks to non-images, non-regular files, and >20 MiB files (P0-1)", async () => {
    const { control: ctrl } = await startFakeNcode();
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
