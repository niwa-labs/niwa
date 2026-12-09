import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  LifeEventSchema,
  Unsupported,
  promptFromText,
  sessionId,
} from "@niwa-labs/harness";
import type { HarnessId, LifeEvent, PromptAttachment, SessionId } from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import { PI_CAPABILITIES, PiControl, piSides } from "../src/index.ts";

const FAKE_PI = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const dir = process.env.FAKE_DIR;
appendFileSync(dir + "/spawns.log", JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }) + "\\n");
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let nl = buffer.indexOf("\\n"); nl !== -1; nl = buffer.indexOf("\\n")) {
    const frame = JSON.parse(buffer.slice(0, nl));
    buffer = buffer.slice(nl + 1);
    if (frame.type === "get_state") {
      send({
        type: "response",
        id: frame.id,
        command: "get_state",
        success: true,
        data: {
          sessionId: "s-wave3b",
          model: { provider: "bifrost", id: "minimax/MiniMax-M3.1-Flash", contextWindow: 128000 },
        },
      });
    } else if (frame.type === "get_available_models") {
      send({
        type: "response",
        id: frame.id,
        command: "get_available_models",
        success: true,
        data: {
          models: [
            { provider: "bifrost", id: "minimax/MiniMax-M3.1-Flash", name: "MiniMax M3.1 Flash", contextWindow: 128000, reasoning: true },
            { provider: "openai", id: "gpt-4o", name: "GPT-4o", contextWindow: 128000, reasoning: false },
          ],
        },
      });
    } else if (frame.type === "prompt") {
      appendFileSync(dir + "/prompts.log", JSON.stringify(frame) + "\\n");
      const disposition = frame.streamingBehavior === "steer" ? "queued" : "started";
      send({ type: "response", id: frame.id, command: "prompt", success: true, data: { disposition } });
      if (disposition === "queued") continue;
      send({ type: "agent_start" });
      if (frame.message === "compact-ok") {
        send({
          type: "compaction_end",
          reason: "threshold",
          aborted: false,
          willRetry: false,
          result: {
            summary: "Compacted earlier turns",
            firstKeptEntryId: "e-10",
            tokensBefore: 42000,
            estimatedTokensAfter: 9500,
          },
        });
      } else if (frame.message === "compact-aborted") {
        send({
          type: "compaction_end",
          reason: "overflow",
          aborted: true,
          willRetry: false,
        });
      }
      send({
        type: "agent_end",
        willRetry: false,
        messages: [
          {
            role: "assistant",
            provider: "bifrost",
            model: "minimax/MiniMax-M3.1-Flash",
            content: [{ type: "text", text: "step 1" }],
            stopReason: "toolUse",
            usage: {
              input: 100,
              output: 25,
              cacheRead: 40,
              cacheWrite: 10,
              reasoning: 15,
              totalTokens: 190,
              cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0.0002, total: 0.0033 },
            },
          },
          {
            role: "assistant",
            provider: "bifrost",
            model: "minimax/MiniMax-M3.1-Flash",
            content: [{ type: "text", text: "done" }],
            stopReason: "stop",
            usage: {
              input: 200,
              output: 50,
              cacheRead: 60,
              cacheWrite: 0,
              reasoning: 5,
              totalTokens: 315,
              cost: { input: 0.002, output: 0.004, cacheRead: 0.0002, cacheWrite: 0, total: 0.0062 },
            },
          },
        ],
      });
      send({ type: "agent_settled", aborted: false });
    }
  }
});
`;

const HARNESS = "pi-wave3b" as HarnessId;
const idOf = (native: string): SessionId => sessionId(HARNESS, native);

let dir = "";
const controls: PiControl[] = [];

function side(options: Partial<ConstructorParameters<typeof PiControl>[0]> = {}): PiControl {
  const control = new PiControl({
    mode: "full",
    harness: HARNESS,
    binary: join(dir, "pi"),
    cwd: dir,
    home: dir,
    settleMs: 30,
    ...options,
  });
  controls.push(control);
  return control;
}

async function readLog(name: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(join(dir, name), "utf8").catch(() => "");
  return raw.trim() === "" ? [] : raw.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function createSessionFile(native: string): Promise<void> {
  const project = `--${dir.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const folder = join(dir, "sessions", project);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, `2026-01-01_${native}.jsonl`), JSON.stringify({ type: "session", id: native }) + "\n");
}

async function collectUntilTurnEnd(control: PiControl, id: SessionId): Promise<LifeEvent[]> {
  const events: LifeEvent[] = [];
  for await (const event of control.life(id)) {
    events.push(LifeEventSchema.parse(event));
    if (event.kind === "turn-ended") break;
  }
  return events;
}

beforeEach(async () => {
  dir = await tempDir("pi-wave3b");
  await writeFile(join(dir, "pi"), FAKE_PI);
  await chmod(join(dir, "pi"), 0o755);
  process.env.FAKE_DIR = dir;
});

afterEach(async () => {
  await Promise.all(controls.splice(0).map((c) => c.dispose()));
  delete process.env.FAKE_DIR;
  await rm(dir, { recursive: true, force: true });
});

test("pi declares image-only attachments on capabilities and default sides", () => {
  expect(piSides.control?.attachments).toEqual({ image: true, file: false });
  expect(PI_CAPABILITIES.control.attachments).toEqual({
    image: { supported: true, status: "admitted" },
    file: { supported: false },
  });
});

test("pi emits aggregated TurnUsage on turn-ended and LifeEvent(compacted) on compaction_end", async () => {
  const pi = side();
  const { session } = await pi.start({ prompt: promptFromText("compact-ok") });
  const events = await collectUntilTurnEnd(pi, session);

  const compacted = events.find((event) => event.kind === "compaction");
  expect(compacted).toMatchObject({
    kind: "compaction",
    trigger: "auto",
    summary: "Compacted earlier turns",
    tokensBefore: 42000,
    tokensAfter: 9500,
  });

  const ended = events.find((event) => event.kind === "turn-ended");
  expect(ended).toMatchObject({
    kind: "turn-ended",
    outcome: "completed",
    answer: "done",
    usage: {
      input: 300,
      output: 75,
      cachedRead: 100,
      cachedWrite: 10,
      thought: 20,
      total: 505,
      contextWindow: 128000,
      costUsd: 0.0095,
      model: "bifrost/minimax/MiniMax-M3.1-Flash",
      scope: "turn",
    },
  });

  // Aborted compaction must not emit a compacted event.
  const nextEvents = collectUntilTurnEnd(pi, session);
  await pi.send(session, "compact-aborted");
  const second = await nextEvents;
  expect(second.some((event) => event.kind === "compaction")).toBe(false);
});

test("pi honors ResumeOptions.effort on cold resume and refuses invalid levels", async () => {
  await createSessionFile("s-wave3b");
  const pi = side();
  const { session } = await pi.start({ prompt: promptFromText(""), effort: "low" });
  await pi.stop(session);

  await expect(pi.resume(session, { effort: "ludicrous" })).rejects.toBeInstanceOf(Unsupported);

  await pi.resume(session, { effort: "high" });
  const spawns = await readLog("spawns.log");
  expect(spawns[0]?.["args"]).toEqual(["--mode", "rpc", "--thinking", "low"]);
  expect(spawns[1]?.["args"]).toEqual(expect.arrayContaining(["--thinking", "high"]));

  // Subsequent cold resume omitting effort preserves the updated effort.
  await pi.stop(session);
  await pi.resume(session);
  const after = await readLog("spawns.log");
  expect(after[2]?.["args"]).toEqual(expect.arrayContaining(["--thinking", "high"]));
});

test("pi listModels queries get_available_models via live session or ephemeral --no-session process", async () => {
  const pi = side({ model: "bifrost/minimax/MiniMax-M3.1-Flash" });
  // Without an active session, spawns ephemeral `--mode rpc --no-session` and cleans it up.
  const ephemeralModels = await pi.listModels();
  expect(ephemeralModels).toEqual([
    {
      id: "bifrost/minimax/MiniMax-M3.1-Flash",
      name: "MiniMax M3.1 Flash",
      provider: "bifrost",
      contextWindow: 128000,
      reasoning: true,
      default: true,
    },
    {
      id: "openai/gpt-4o",
      name: "GPT-4o",
      provider: "openai",
      contextWindow: 128000,
      reasoning: false,
    },
  ]);
  expect((await readLog("spawns.log"))[0]?.["args"]).toEqual(["--mode", "rpc", "--no-session"]);

  // With a live session, reuses it without spawning another process.
  await pi.start({ prompt: promptFromText("") });
  const liveModels = await pi.listModels();
  expect(liveModels).toHaveLength(2);
  expect(await readLog("spawns.log")).toHaveLength(2);
});

test("pi forwards image PromptAttachments on start, send, and resume, and refuses file/artifact attachments", async () => {
  await createSessionFile("s-wave3b");
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
  const imagePath = join(dir, "shot.bin");
  await writeFile(imagePath, pngBytes);

  const pi = side();
  const fileAttachment: PromptAttachment = { kind: "file", source: { path: imagePath } };
  const artifactAttachment: PromptAttachment = {
    kind: "image",
    source: { artifact: { digest: `sha256:${"a".repeat(64)}`, size: 10, type: "image/png" } },
  };
  await expect(pi.start({ prompt: { sections: [{ id: "p", tier: "volatile", text: "hi" }], attachments: [fileAttachment] } })).rejects.toBeInstanceOf(Unsupported);
  await expect(pi.start({ prompt: { sections: [{ id: "p", tier: "volatile", text: "hi" }], attachments: [artifactAttachment] } })).rejects.toBeInstanceOf(Unsupported);

  const base64Image: PromptAttachment = { kind: "image", source: { base64: "AAAA", mime: "image/jpeg" } };
  const pathImage: PromptAttachment = { kind: "image", source: { path: imagePath } };

  const { session } = await pi.start({
    prompt: { sections: [{ id: "p", tier: "volatile", text: "describe" }], attachments: [base64Image, pathImage] },
  });
  await collectUntilTurnEnd(pi, session);

  await expect(pi.send(session, "nope", { attachments: [fileAttachment] })).rejects.toBeInstanceOf(Unsupported);
  const secondTurn = collectUntilTurnEnd(pi, session);
  await pi.send(session, "second", { attachments: [base64Image] });
  await secondTurn;

  await pi.stop(session);
  await pi.resume(idOf("s-wave3b"), {
    prompt: { sections: [], attachments: [pathImage] },
  });

  const prompts = await readLog("prompts.log");
  expect(prompts).toHaveLength(3);
  expect(prompts[0]?.["images"]).toEqual([
    { type: "image", data: "AAAA", mimeType: "image/jpeg" },
    { type: "image", data: pngBytes.toString("base64"), mimeType: "image/png" },
  ]);
  expect(prompts[1]?.["images"]).toEqual([{ type: "image", data: "AAAA", mimeType: "image/jpeg" }]);
  expect(prompts[2]?.["images"]).toEqual([{ type: "image", data: pngBytes.toString("base64"), mimeType: "image/png" }]);
});

test("pi hardens local image reads against non-images, symlinks, non-regular files, and >20 MiB files (P0-1)", async () => {
  const pi = side();
  const secretPath = join(dir, "secret.txt");
  const leakPng = join(dir, "leak.png");
  await writeFile(secretPath, "root:x:0:0:root:/root:/bin/sh\n");
  await symlink(secretPath, leakPng);
  const subDir = join(dir, "dir.png");
  await mkdir(subDir);
  const hugePng = join(dir, "huge.png");
  await writeFile(hugePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  await truncate(hugePng, 20 * 1024 * 1024 + 1);

  for (const badPath of [secretPath, leakPng, subDir, "/dev/zero", hugePng]) {
    await expect(
      pi.start({ prompt: { sections: [], attachments: [{ kind: "image", source: { path: badPath } }] } }),
    ).rejects.toBeInstanceOf(Unsupported);
  }
});

test("pi listModels caches and coalesces concurrent ephemeral spawns (P1-7)", async () => {
  const pi = side({ model: "bifrost/minimax/MiniMax-M3.1-Flash" });
  const [m1, m2, m3] = await Promise.all([pi.listModels(), pi.listModels(), pi.listModels()]);
  const m4 = await pi.listModels();

  expect(m1).toHaveLength(2);
  expect(m2).toEqual(m1);
  expect(m3).toEqual(m1);
  expect(m4).toEqual(m1);
  expect(await readLog("spawns.log")).toHaveLength(1);
});
