/**
 * Wave 3B wiring tests for `@niwa-labs/harness-grok`:
 * - TurnUsage schema validation on `turn-ended`
 * - LifeEvent("compacted") schema validation on `auto_compact_completed`
 * - `ResumeOptions.effort` fallback + override on cold resume
 * - `PromptAttachment` (image via base64 + local path, image-only prompt, fail closed on file/artifact)
 */

import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  LifeEventSchema,
  TurnUsageSchema,
  Unavailable,
  Unsupported,
  harnessId,
  promptFromText,
  sessionId,
  type LifeEvent,
  type PromptAttachment,
} from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import {
  GROK_ATTACHMENTS,
  GROK_CAPABILITIES,
  grok,
  grokSides,
  type GrokSessionControl,
} from "../src/index.ts";

let dir = "";
let control: GrokSessionControl | undefined;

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

async function startFakeGrok(): Promise<{
  control: GrokSessionControl;
  readLog: (name: string) => Promise<unknown[]>;
}> {
  dir = await tempDir("grok-w3b");
  const script = `#!/usr/bin/env bun
const decoder = new TextDecoder();
const { appendFileSync } = await import("node:fs");
const log = (name, value) => appendFileSync(${JSON.stringify(dir)} + "/" + name, JSON.stringify(value) + "\\n");
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const SESSION_ID = "grok-w3b-001";
let currentEffort = "high";
const configOptions = () => [
  {
    id: "model",
    category: "model",
    currentValue: "grok-4.6",
    options: [{ value: "grok-4.6", name: "Grok 4.6" }],
  },
  {
    id: "reasoning_effort",
    category: "thought_level",
    currentValue: currentEffort,
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "XHigh" },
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
          _meta: {
            modelState: {
              currentModelId: "grok-4.6",
              availableModels: [{ modelId: "grok-4.6", _meta: { totalContextTokens: 256000 } }],
            },
          },
        },
      });
    } else if (msg.method === "session/new" || msg.method === "session/resume") {
      log("session.log", { method: msg.method, meta: msg.params?._meta });
      if (msg.params?._meta?.reasoningEffort) currentEffort = msg.params._meta.reasoningEffort;
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { sessionId: msg.params?.sessionId ?? SESSION_ID, configOptions: configOptions() },
      });
    } else if (msg.method === "session/set_config_option") {
      if (msg.params.configId === "reasoning_effort") currentEffort = msg.params.value;
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: configOptions() } });
    } else if (msg.method === "session/prompt") {
      log("prompts.log", msg.params.prompt);
      const text = (msg.params.prompt ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
      send({
        jsonrpc: "2.0",
        method: "_x.ai/session_notification",
        params: {
          sessionId: SESSION_ID,
          update: {
            sessionUpdate: "auto_compact_completed",
            summary_preview: "compacted summary",
            tokens_before: 180000,
            tokens_after: 42000,
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: SESSION_ID,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + text } },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          _meta: {
            modelId: "grok-4.6",
            usage: {
              inputTokens: 1500,
              outputTokens: 250,
              cachedReadTokens: 500,
              cacheCreationTokens: 50,
              reasoningTokens: 100,
              totalTokens: 2400,
              costUsdTicks: 25_000_000,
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
  const binary = join(dir, "grok");
  await writeFile(binary, script);
  await chmod(binary, 0o755);
  const binding = grok({
    id: harnessId("grok-w3b"),
    home: join(dir, "home"),
    control: { binary, stopGraceMs: 200 },
  });
  control = binding.control as GrokSessionControl;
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

describe("Wave 3B grok wiring", () => {
  test("declares image attachments in capabilities and sides", () => {
    expect(GROK_ATTACHMENTS).toEqual({ image: true, file: false });
    expect(grokSides.control?.attachments).toEqual({ image: true, file: false });
    expect(GROK_CAPABILITIES.control.attachments).toEqual({
      image: { supported: true, status: "admitted" },
      file: { supported: false },
    });
  });

  test("validates TurnUsage and auto_compact_completed against Wave 3A schemas", async () => {
    const { control: ctrl } = await startFakeGrok();
    const { session } = await ctrl.start({ prompt: promptFromText(""), cwd: dir, effort: "low" });
    const stream = collectTurnEvents(ctrl.life(session));
    await ctrl.send(session, "check");
    const events = await stream;

    const compacted = events.find((e) => e.kind === "compaction");
    expect(compacted).toBeDefined();
    expect(LifeEventSchema.parse(compacted)).toMatchObject({
      kind: "compaction",
      trigger: "auto",
      summary: "compacted summary",
      tokensBefore: 180000,
      tokensAfter: 42000,
    });

    const ended = events.find((e) => e.kind === "turn-ended");
    expect(ended?.kind).toBe("turn-ended");
    if (ended?.kind === "turn-ended") {
      expect(TurnUsageSchema.parse(ended.usage)).toEqual({
        input: 1500,
        output: 250,
        cachedRead: 500,
        cachedWrite: 50,
        thought: 100,
        total: 2400,
        contextWindow: 256000,
        costUsd: 0.0025,
        model: "grok-4.6" as never,
        scope: "turn",
      });
    }
  });

  test("delivers image PromptAttachments via ACP ContentBlocks and fails closed on file/artifact", async () => {
    const { control: ctrl, readLog } = await startFakeGrok();
    const pngPath = join(dir, "shot.png");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await writeFile(pngPath, pngBytes);

    const base64Img: PromptAttachment = { kind: "image", source: { base64: "cG5n", mime: "image/png" } };
    const pathImg: PromptAttachment = { kind: "image", source: { path: pngPath } };
    const fileAtt: PromptAttachment = { kind: "file", source: { path: pngPath } };
    const artifactAtt: PromptAttachment = {
      kind: "image",
      source: { artifact: { digest: `sha256:${"c".repeat(64)}`, size: 8, type: "image/png" } },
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
      effort: "low",
    });
    expect(first?.status).toBe("started");
    await collectTurnEvents(ctrl.life(session));

    const sent = collectTurnEvents(ctrl.life(session));
    await ctrl.send(session, "annotate", { attachments: [pathImg] });
    await sent;

    // Cold resume falls back to remembered effort "low", and delivers image attachment
    await ctrl.close(session);
    await ctrl.resume(session, {
      cwd: dir,
      prompt: { sections: [{ id: "p", tier: "volatile", text: "after" }], attachments: [base64Img] },
    });
    await collectTurnEvents(ctrl.life(session));

    const prompts = (await readLog("prompts.log")) as Array<Array<Record<string, unknown>>>;
    expect(prompts[0]).toEqual([{ type: "image", data: "cG5n", mimeType: "image/png" }]);
    expect(prompts[1]).toEqual([
      { type: "text", text: "annotate" },
      { type: "image", data: pngBytes.toString("base64"), mimeType: "image/png" },
    ]);
    expect(prompts[2]).toEqual([
      { type: "text", text: "after" },
      { type: "image", data: "cG5n", mimeType: "image/png" },
    ]);

    const sessions = (await readLog("session.log")) as Array<{ method: string; meta?: { reasoningEffort?: string } }>;
    expect(sessions.find((s) => s.method === "session/resume")?.meta?.reasoningEffort).toBe("low");
  });

  test("hardens local image reads against symlinks to non-images, non-regular files, and >20 MiB files (P0-1)", async () => {
    const { control: ctrl } = await startFakeGrok();
    const secretPath = join(dir, "secret.txt");
    const leakPng = join(dir, "leak.png");
    await writeFile(secretPath, "secret-data");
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

  test("rejects ../../ path traversal in findPersistedCwd, validates warm systemAppend, and forgets drained closed sessions (P1-6, P2-3)", async () => {
    const { control: ctrl } = await startFakeGrok();

    // Create a decoy summary.json outside $GROK_HOME/sessions/<cwdDir>/ that ../../escape would hit.
    const home = join(dir, "home");
    const cwdBucket = join(home, "sessions", encodeURIComponent(dir));
    const decoyDir = join(home, "escape");
    await mkdir(cwdBucket, { recursive: true });
    await mkdir(decoyDir, { recursive: true });
    await writeFile(join(decoyDir, "summary.json"), JSON.stringify({ info: { id: "escape", cwd: dir } }));

    for (const badNative of ["../../escape", "../escape", "a/b", "a\\b", "bad\0id", ".."]) {
      await expect(ctrl.resume(sessionId(harnessId("grok-wave3"), badNative))).rejects.toBeInstanceOf(Unavailable);
    }

    // Warm resume allows omitted or unchanged systemAppend, refuses mutated systemAppend.
    const { session } = await ctrl.start({
      prompt: promptFromText(""),
      cwd: dir,
      systemAppend: "KEEP_BRIEF",
    });
    await ctrl.resume(session, {});
    await ctrl.resume(session, { systemAppend: "KEEP_BRIEF" });
    await expect(ctrl.resume(session, { systemAppend: "CHANGED" })).rejects.toBeInstanceOf(Unsupported);
    await expect(ctrl.resume(session, { systemAppend: "" })).rejects.toBeInstanceOf(Unsupported);

    // Cold resume refuses non-empty systemAppend, and closed session is removed cleanly after close/drain.
    await ctrl.close(session);
    await expect(ctrl.resume(session, { cwd: dir, systemAppend: "KEEP_BRIEF" })).rejects.toBeInstanceOf(Unsupported);
    const drain = async () => {
      for await (const _ of ctrl.life(session)) {
        // should reject immediately because closed session was forgotten
      }
    };
    await expect(drain()).rejects.toBeInstanceOf(Unavailable);
  });
});
