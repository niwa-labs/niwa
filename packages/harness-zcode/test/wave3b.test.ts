import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import {
  LifeEventSchema,
  Unavailable,
  Unsupported,
  promptFromText,
} from "@niwa-labs/harness";
import type { LifeEvent, PromptAttachment } from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import { ZCODE_CAPABILITIES, zcodeControl, zcodeSides } from "../src/index.ts";
import type { ZcodeSessionControl } from "../src/index.ts";

const FAKE_ZCODE = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const dir = process.env.FAKE_DIR;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let seq = 1;
let turnCounter = 0;
const sid = "sess_wave3b";
const emit = (type, payload, sessionId = sid, turnId = "turn_" + Math.max(1, turnCounter)) => {
  send({
    method: "session/event",
    params: {
      eventId: "ev_" + seq,
      sessionId,
      turnId,
      seq: seq++,
      timestamp: Date.now(),
      type,
      payload,
    },
  });
};
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.method === "runtime/capabilities") {
      send({ id: req.id, result: { version: "1" } });
    } else if (req.method === "session/create") {
      send({ id: req.id, result: { session: { sessionId: sid, model: { providerId: "minimax", modelId: "MiniMax-M3.1-Flash" } } } });
    } else if (req.method === "session/resume") {
      if (process.env.FAKE_FAIL_RESUME === "1") {
        send({ id: req.id, error: { code: -32000, message: "simulated resume failure" } });
      } else {
        send({ id: req.id, result: { session: { sessionId: sid, model: { providerId: "minimax", modelId: "MiniMax-M3.1-Flash" } } } });
      }
    } else if (req.method === "session/subscribe") {
      send({ id: req.id, result: { ok: true } });
      emit("session.created", { mode: "edit", contextWindow: 200000 });
    } else if (req.method === "session/send") {
      appendFileSync(dir + "/sends.log", JSON.stringify(req.params) + "\\n");
      send({ id: req.id, result: { accepted: true, sessionId: sid } });
      turnCounter += 1;
      const content = req.params.content;
      const inputId = req.params.inputId;
      emit("turn.started", { turnNumber: turnCounter, input: content, inputId, messageId: "m" + turnCounter });
      if (content === "step-usage-and-events") {
        // In-progress compaction should not emit compacted yet.
        emit("part.started", {
          part: {
            partId: "tl_1",
            sessionId: sid,
            messageId: "m1",
            type: "timeline",
            timelineType: "context_compaction",
            display: "separator",
            status: "running",
            operationId: "op_1",
            trigger: "auto",
            preCompactTokenCount: 50000,
          },
        });
        // Completed compaction emits compacted once even if upserted twice.
        for (let i = 0; i < 2; i += 1) {
          emit("part.upserted", {
            part: {
              partId: "tl_1",
              sessionId: sid,
              messageId: "m1",
              type: "timeline",
              timelineType: "context_compaction",
              display: "separator",
              status: "completed",
              operationId: "op_1",
              trigger: "auto",
              preCompactTokenCount: 50000,
              truePostCompactTokenCount: 12000,
            },
          });
        }
        // Subagent part started + detached child events.
        emit("part.started", {
          part: {
            partId: "sub_part_1",
            sessionId: sid,
            messageId: "m1",
            type: "subagent",
            prompt: "review patch",
            description: "Review",
            agent: "reviewer",
          },
        });
        emit("session.created", { mode: "edit", contextWindow: 1000 }, "sess_child_1", "turn_c1");
        emit("turn.completed", { response: "reviewed", tokenCount: 10, toolCallCount: 0, duration: 10, resultType: "success" }, "sess_child_1", "turn_c1");
        // Repeated step-finish for sf_1 (should replace, not double-count) + second step sf_2 (should sum).
        emit("part.upserted", {
          part: {
            partId: "sf_1",
            sessionId: sid,
            messageId: "m1",
            type: "step-finish",
            reason: "tool-calls",
            cost: 0.001,
            tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 2 } },
          },
        });
        emit("part.upserted", {
          part: {
            partId: "sf_1",
            sessionId: sid,
            messageId: "m1",
            type: "step-finish",
            reason: "tool-calls",
            cost: 0.002,
            tokens: { input: 120, output: 30, reasoning: 10, cache: { read: 20, write: 5 } },
          },
        });
        emit("part.upserted", {
          part: {
            partId: "sf_2",
            sessionId: sid,
            messageId: "m1",
            type: "step-finish",
            reason: "stop",
            cost: 0.003,
            tokens: { input: 80, output: 40, reasoning: 0, cache: { read: 30, write: 0 } },
          },
        });
        emit("turn.completed", {
          response: "done with steps",
          tokenCount: 335,
          toolCallCount: 1,
          duration: 50,
          resultType: "success",
          inputId,
        });
      } else if (content === "turn-completed-usage-only") {
        emit("turn.completed", {
          response: "done direct",
          tokenCount: 150,
          usage: {
            source: "provider",
            inputTokens: 90,
            outputTokens: 40,
            cacheReadTokens: 15,
            cacheWriteTokens: 5,
            reasoningTokens: 10,
            totalTokens: 160,
          },
          toolCallCount: 0,
          duration: 20,
          resultType: "success",
          inputId,
        });
      } else if (content === "subagent-dedup") {
        // Emit overlapping child session/event AND parent part.subagent events for the same childId.
        emit("session.created", { mode: "edit", contextWindow: 1000 }, "child_dup_1", "turn_c1");
        emit("turn.started", { turnNumber: 1, input: "go" }, "child_dup_1", "turn_c1");
        emit("part.started", {
          part: {
            partId: "child_dup_1",
            sessionId: sid,
            messageId: "m1",
            type: "subagent",
            prompt: "review patch",
            description: "Review",
            agent: "reviewer",
          },
        });
        emit("part.upserted", {
          part: {
            partId: "child_dup_1",
            sessionId: sid,
            messageId: "m1",
            type: "subagent",
            prompt: "review patch",
            description: "Review",
            agent: "reviewer",
          },
        });
        emit("turn.completed", { response: "done", tokenCount: 10, toolCallCount: 0, duration: 5, resultType: "success" }, "child_dup_1", "turn_c1");
        emit("session.closed", { reason: "done" }, "child_dup_1", "turn_c1");
        emit("part.upserted", {
          part: {
            partId: "child_dup_1",
            sessionId: sid,
            messageId: "m1",
            type: "subagent",
            prompt: "review patch",
            description: "Review",
            agent: "reviewer",
          },
        });
        emit("turn.completed", { response: "dedup ok", tokenCount: 10, toolCallCount: 0, duration: 5, resultType: "success", inputId });
      } else if (content.includes("Answer with JSON only")) {
        emit("turn.completed", {
          response: JSON.stringify({ ok: true }),
          tokenCount: 10,
          toolCallCount: 0,
          duration: 5,
          resultType: "success",
          inputId,
        });
      } else if (content === "hold-busy") {
        // Stay busy to test steering with attachments fails closed.
      } else {
        emit("turn.completed", {
          response: "ok",
          tokenCount: 10,
          toolCallCount: 0,
          duration: 5,
          resultType: "success",
          inputId,
        });
      }
    }
  }
});
`;

let dir = "";
const controls: ZcodeSessionControl[] = [];

function makeControl(overrides: Partial<Parameters<typeof zcodeControl>[0]> = {}): ZcodeSessionControl {
  const c = zcodeControl({
    harness: "zcode-wave3b",
    binary: join(dir, "zcode"),
    home: join(dir, "home"),
    ...overrides,
  });
  controls.push(c);
  return c;
}

async function readSends(): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(join(dir, "sends.log"), "utf8").catch(() => "");
  return raw.trim() === "" ? [] : raw.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function collectUntilTurnEnd(c: ZcodeSessionControl, id: Parameters<ZcodeSessionControl["life"]>[0]): Promise<LifeEvent[]> {
  const out: LifeEvent[] = [];
  for await (const event of c.life(id)) {
    out.push(LifeEventSchema.parse(event));
    if (event.kind === "turn-ended") break;
  }
  return out;
}

beforeEach(async () => {
  dir = await tempDir("zcode-wave3b");
  await writeFile(join(dir, "zcode"), FAKE_ZCODE);
  await chmod(join(dir, "zcode"), 0o755);
  process.env.FAKE_DIR = dir;
});

afterEach(async () => {
  await Promise.all(controls.splice(0).map((c) => c.dispose()));
  delete process.env.FAKE_DIR;
  await rm(dir, { recursive: true, force: true });
});

test("zcode declares image and file attachments on capabilities and sides", () => {
  expect(zcodeSides.control?.attachments).toEqual({ image: true, file: true });
  expect(ZCODE_CAPABILITIES.control.attachments).toEqual({
    image: { supported: true, status: "admitted" },
    file: { supported: true, status: "admitted" },
  });
});

test("zcode emits TurnUsage from step-finish and turn.completed.usage, plus compacted and subagent LifeEvents", async () => {
  const c = makeControl();
  const { session } = await c.start({ prompt: promptFromText("step-usage-and-events"), cwd: dir });
  const first = await collectUntilTurnEnd(c, session);

  const compactions = first.filter((e) => e.kind === "compaction");
  expect(compactions).toHaveLength(1);
  expect(compactions[0]).toMatchObject({
    kind: "compaction",
    trigger: "auto",
    tokensBefore: 50000,
    tokensAfter: 12000,
  });

  const subagents = first.filter((e) => e.kind === "subagent");
  expect(subagents).toEqual([
    expect.objectContaining({ kind: "subagent", phase: "started", childId: "sub_part_1", role: "reviewer", status: "running" }),
    expect.objectContaining({ kind: "subagent", phase: "started", childId: "sess_child_1", status: "running" }),
    expect.objectContaining({ kind: "subagent", phase: "finished", childId: "sess_child_1", status: "completed" }),
  ]);

  const turnEnd1 = first.find((e) => e.kind === "turn-ended");
  expect(turnEnd1).toMatchObject({
    kind: "turn-ended",
    outcome: "completed",
    usage: {
      input: 200,
      output: 70,
      cachedRead: 50,
      cachedWrite: 5,
      thought: 10,
      total: 335,
      contextWindow: 200000,
      costUsd: 0.005,
      model: "minimax/MiniMax-M3.1-Flash",
      scope: "turn",
    },
  });

  // Fallback to turn.completed.payload.usage when no step-finish parts arrive.
  const secondPromise = collectUntilTurnEnd(c, session);
  await c.send(session, "turn-completed-usage-only");
  const second = await secondPromise;
  const turnEnd2 = second.find((e) => e.kind === "turn-ended");
  expect(turnEnd2).toMatchObject({
    kind: "turn-ended",
    outcome: "completed",
    usage: {
      input: 90,
      output: 40,
      cachedRead: 15,
      cachedWrite: 5,
      thought: 10,
      total: 160,
      contextWindow: 200000,
      model: "minimax/MiniMax-M3.1-Flash",
      scope: "turn",
    },
  });
});

test("zcode honors ResumeOptions.effort on cold resume and refuses invalid levels", async () => {
  const c = makeControl();
  const { session } = await c.start({
    prompt: promptFromText("first"),
    cwd: dir,
    model: "minimax/MiniMax-M3.1-Flash",
    effort: "low",
  });
  await collectUntilTurnEnd(c, session);
  await c.stop(session);

  await expect(c.resume(session, { cwd: dir, effort: "turbo" })).rejects.toBeInstanceOf(Unsupported);

  await c.resume(session, { cwd: dir, effort: "max", prompt: promptFromText("second") });
  const sends = await readSends();
  expect(sends[0]?.["modelSelection"]).toEqual({
    providerId: "minimax",
    modelId: "MiniMax-M3.1-Flash",
    options: { reasoningLevel: "low" },
  });
  expect(sends[1]?.["modelSelection"]).toEqual({
    providerId: "minimax",
    modelId: "MiniMax-M3.1-Flash",
    options: { reasoningLevel: "max" },
  });
});

test("zcode forwards image and file attachments on session/send and refuses artifact or steer attachments", async () => {
  const c = makeControl();
  const artifact: PromptAttachment = {
    kind: "image",
    source: { artifact: { digest: `sha256:${"b".repeat(64)}`, size: 4, type: "image/png" } },
  };
  await expect(
    c.start({ prompt: { sections: [{ id: "p", tier: "volatile", text: "hi" }], attachments: [artifact] }, cwd: dir }),
  ).rejects.toBeInstanceOf(Unsupported);

  const image: PromptAttachment = { kind: "image", source: { base64: "iVBORw==", mime: "image/png" }, name: "shot.png" };
  const file: PromptAttachment = { kind: "file", source: { path: "notes.md" } };

  const { session } = await c.start({
    prompt: { sections: [{ id: "p", tier: "volatile", text: "inspect" }], attachments: [image, file] },
    cwd: dir,
  });
  await collectUntilTurnEnd(c, session);

  const secondTurn = collectUntilTurnEnd(c, session);
  await c.send(session, "followup", { attachments: [image] });
  await secondTurn;

  const sends = await readSends();
  expect(sends[0]?.["attachments"]).toEqual([
    { kind: "image", filename: "shot.png", dataBase64: "iVBORw==", mimeType: "image/png" },
    { kind: "file", filename: "notes.md", localPath: join(dir, "notes.md") },
  ]);
  expect(sends[1]?.["attachments"]).toEqual([
    { kind: "image", filename: "shot.png", dataBase64: "iVBORw==", mimeType: "image/png" },
  ]);

  // Steering a busy turn with attachments fails closed with Unsupported.
  await c.send(session, "hold-busy");
  await expect(c.send(session, "steer-img", { into: "turn", attachments: [image] })).rejects.toBeInstanceOf(Unsupported);
});

test("zcode deduplicates subagent started and finished events across child and parent streams (P1-5)", async () => {
  const c = makeControl();
  const { session } = await c.start({ prompt: promptFromText("subagent-dedup"), cwd: dir });
  const events = await collectUntilTurnEnd(c, session);
  const subagents = events.filter((e) => e.kind === "subagent" && e.childId === "child_dup_1");
  expect(subagents.filter((e) => e.phase === "started")).toHaveLength(1);
  expect(subagents.filter((e) => e.phase === "finished")).toHaveLength(1);
  expect(subagents.map((e) => e.phase)).toEqual(["started", "updated", "finished"]);
});

test("zcode ask() forwards prompt.attachments and refuses unsupported artifact sources (P1-3)", async () => {
  const c = makeControl();
  const { session } = await c.start({ prompt: promptFromText(""), cwd: dir });
  const image: PromptAttachment = { kind: "image", source: { base64: "iVBORw==", mime: "image/png" }, name: "ask.png" };
  const artifact: PromptAttachment = {
    kind: "image",
    source: { artifact: { digest: `sha256:${"f".repeat(64)}`, size: 4, type: "image/png" } },
  };
  await expect(
    c.ask(session, { prompt: { sections: [{ id: "p", tier: "volatile", text: "bad" }], attachments: [artifact] }, schema: z.object({ ok: z.boolean() }) }),
  ).rejects.toBeInstanceOf(Unsupported);

  const answer = await c.ask(session, {
    prompt: { sections: [{ id: "p", tier: "volatile", text: "classify image" }], attachments: [image] },
    schema: z.object({ ok: z.boolean() }),
  });
  expect(answer.value).toEqual({ ok: true });

  const sends = await readSends();
  expect(sends.at(-1)?.["attachments"]).toEqual([
    { kind: "image", filename: "ask.png", dataBase64: "iVBORw==", mimeType: "image/png" },
  ]);
});

test("zcode carriedHub never leaks when validation or replacement session/resume fails (P0-4)", async () => {
  const c = makeControl();
  const { session } = await c.start({ prompt: promptFromText(""), cwd: dir });

  // 1. Throwing attachment validation on surface-changing resume must not kill held session or detach hub.
  const badArtifact: PromptAttachment = {
    kind: "file",
    source: { artifact: { digest: `sha256:${"1".repeat(64)}`, size: 4, type: "text/plain" } },
  };
  await expect(
    c.resume(session, {
      cwd: dir,
      servers: [{ name: "srv", command: "true", args: [], env: {} }],
      prompt: { sections: [{ id: "p", tier: "volatile", text: "x" }], attachments: [badArtifact] },
    }),
  ).rejects.toBeInstanceOf(Unsupported);
  expect(await c.state(session)).toBe("idle");

  // 2. Mid-resume failure after detachHub must close carriedHub so active life() loop exits cleanly.
  const watching = (async () => {
    for await (const _ of c.life(session)) {
      // waits until hub closes
    }
  })();
  await expect(
    c.resume(session, {
      cwd: dir,
      servers: [{ name: "srv-fail", command: "true", args: [], env: {} }],
      env: { FAKE_DIR: dir, FAKE_FAIL_RESUME: "1" },
    }),
  ).rejects.toBeInstanceOf(Unavailable);
  await Promise.race([
    watching,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("carriedHub leaked open")), 2000)),
  ]);
});
