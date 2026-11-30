import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  LifeEventSchema,
  Unsupported,
  promptFromText,
} from "@niwa-labs/harness";
import type { LifeEvent, PromptAttachment } from "@niwa-labs/harness";
import { tempDir } from "@niwa-labs/testing";

import { OPENCODE_CAPABILITIES, opencodeControl, opencodeSides } from "../src/index.ts";
import type { OpenCodeSessionControl } from "../src/index.ts";

const FAKE_OPENCODE = `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.FAKE_DIR;
const password = process.env.OPENCODE_PASSWORD ?? "";
const stateFile = join(dir, "state.json");
const loadState = () => {
  try { return JSON.parse(readFileSync(stateFile, "utf8")); }
  catch { return { sessions: {} }; }
};
const saveState = (state) => writeFileSync(stateFile, JSON.stringify(state));

const sseClients = new Set();
const encoder = new TextEncoder();
let seq = 1;
const publish = (type, data) => {
  const frame = JSON.stringify({
    id: "evt_" + seq,
    created: Date.now(),
    type,
    durable: { aggregateID: "agg", seq: seq++, version: 1 },
    data,
  });
  for (const controller of sseClients) {
    try { controller.enqueue(encoder.encode("data: " + frame + "\\n\\n")); } catch {}
  }
};

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === "/api/info") {
      return Response.json({ version: "2.3.2", urls: [] });
    }
    if (path === "/api/event") {
      const stream = new ReadableStream({
        start(controller) {
          sseClients.add(controller);
          controller.enqueue(encoder.encode("data: " + JSON.stringify({ id: "evt_0", created: Date.now(), type: "server.connected", data: {} }) + "\\n\\n"));
        },
        cancel() {},
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }
    if (path === "/api/model" && req.method === "GET") {
      return Response.json({
        location: { directory: dir },
        data: [
          {
            id: "MiniMax-M3.1-Flash",
            modelID: "MiniMax-M3.1-Flash",
            providerID: "minimax",
            name: "MiniMax M3.1 Flash",
            capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
            variants: [{ id: "low" }, { id: "high" }],
            time: { released: 1 },
            cost: [],
            status: "active",
            enabled: true,
            limit: { context: 196608, output: 8192 },
          },
          {
            id: "disabled-model",
            modelID: "disabled-model",
            providerID: "minimax",
            name: "Disabled",
            capabilities: { tools: false, input: ["text"], output: ["text"] },
            variants: [],
            time: { released: 1 },
            cost: [],
            status: "deprecated",
            enabled: false,
            limit: { context: 8192, output: 1024 },
          },
        ],
      });
    }
    if (path === "/api/model/default" && req.method === "GET") {
      return Response.json({
        location: { directory: dir },
        data: {
          id: "MiniMax-M3.1-Flash",
          modelID: "MiniMax-M3.1-Flash",
          providerID: "minimax",
          name: "MiniMax M3.1 Flash",
          capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
          variants: [{ id: "low" }, { id: "high" }],
          time: { released: 1 },
          cost: [],
          status: "active",
          enabled: true,
          limit: { context: 196608, output: 8192 },
        },
      });
    }
    const body = req.method === "GET" ? undefined : await req.json().catch(() => undefined);
    appendFileSync(dir + "/requests.log", JSON.stringify({ method: req.method, path, body }) + "\\n");

    if (path === "/api/session" && req.method === "POST") {
      const state = loadState();
      const id = "ses_w3b";
      const record = {
        id,
        projectID: "prj",
        location: { directory: body?.location?.directory ?? dir },
        permissions: body?.permissions ?? [],
        model: body?.model ?? { providerID: "minimax", id: "MiniMax-M3.1-Flash", variant: "low" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: Date.now(), updated: Date.now() },
      };
      state.sessions[id] = record;
      saveState(state);
      return Response.json({ data: record });
    }
    const getMatch = /^\\/api\\/session\\/([^/]+)$/.exec(path);
    if (getMatch && req.method === "GET") {
      const state = loadState();
      const found = state.sessions[getMatch[1]];
      if (!found) return new Response("not found", { status: 404 });
      return Response.json({ data: found });
    }
    const switchModelMatch = /^\\/api\\/session\\/([^/]+)\\/model$/.exec(path);
    if (switchModelMatch && req.method === "POST") {
      const state = loadState();
      const found = state.sessions[switchModelMatch[1]];
      if (found) {
        found.model = body.model;
        saveState(state);
      }
      return new Response(null, { status: 204 });
    }
    const promptMatch = /^\\/api\\/session\\/([^/]+)\\/prompt$/.exec(path);
    if (promptMatch && req.method === "POST") {
      const sid = promptMatch[1];
      const text = body?.text ?? "";
      setTimeout(() => {
        if (text === "step-and-compact") {
          publish("session.step.started", {
            sessionID: sid,
            assistantMessageID: "msg_1",
            agent: "build",
            model: { providerID: "minimax", id: "MiniMax-M3.1-Flash" },
          });
          publish("session.step.ended", {
            sessionID: sid,
            assistantMessageID: "msg_1",
            finish: "tool-calls",
            cost: 0.002,
            tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 2 } },
          });
          publish("session.compaction.ended", {
            sessionID: sid,
            reason: "auto",
            text: "Summary of compacted context",
          });
          publish("session.step.ended", {
            sessionID: sid,
            assistantMessageID: "msg_2",
            finish: "stop",
            cost: 0.003,
            tokens: { input: 50, output: 30, reasoning: 0, cache: { read: 5, write: 0 } },
          });
          publish("session.text.ended", { sessionID: sid, assistantMessageID: "msg_2", text: "all set" });
          publish("session.execution.succeeded", { sessionID: sid });
        } else if (text === "usage-updated-only") {
          publish("session.usage.updated", {
            sessionID: sid,
            cost: 0.012,
            tokens: { input: 500, output: 120, reasoning: 30, cache: { read: 80, write: 10 } },
          });
          publish("session.text.ended", { sessionID: sid, assistantMessageID: "msg_3", text: "cumulative ok" });
          publish("session.execution.succeeded", { sessionID: sid });
        } else {
          publish("session.text.ended", { sessionID: sid, assistantMessageID: "msg_4", text: "ok" });
          publish("session.execution.succeeded", { sessionID: sid });
        }
      }, 15);
      return Response.json({ data: { id: "inb_1", type: "user", time: { created: Date.now() }, text } });
    }
    return new Response("ok", { status: 200 });
  },
});

process.stdout.write(JSON.stringify({ url: server.url.origin }) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => {
  server.stop(true);
  process.exit(0);
});
`;

let dir = "";
const controls: OpenCodeSessionControl[] = [];

function makeControl(): OpenCodeSessionControl {
  const c = opencodeControl({
    harness: "opencode-wave3b",
    binary: join(dir, "opencode"),
    home: join(dir, "opencode"),
    env: { FAKE_DIR: dir },
  });
  controls.push(c);
  return c;
}

async function readRequests(): Promise<Array<{ method: string; path: string; body?: Record<string, unknown> }>> {
  const raw = await readFile(join(dir, "requests.log"), "utf8").catch(() => "");
  return raw.trim() === ""
    ? []
    : raw.trim().split("\n").map((line) => JSON.parse(line) as { method: string; path: string; body?: Record<string, unknown> });
}

async function collectUntilTurnEnd(c: OpenCodeSessionControl, id: Parameters<OpenCodeSessionControl["life"]>[0]): Promise<LifeEvent[]> {
  const out: LifeEvent[] = [];
  for await (const event of c.life(id)) {
    out.push(LifeEventSchema.parse(event));
    if (event.kind === "turn-ended") break;
  }
  return out;
}

beforeEach(async () => {
  dir = await tempDir("opencode-wave3b");
  await writeFile(join(dir, "opencode"), FAKE_OPENCODE);
  await chmod(join(dir, "opencode"), 0o755);
});

afterEach(async () => {
  await Promise.all(controls.splice(0).map((c) => c.dispose()));
  await rm(dir, { recursive: true, force: true });
});

test("opencode declares image and file attachments on capabilities and sides", () => {
  expect(opencodeSides.control?.attachments).toEqual({ image: true, file: true });
  expect(OPENCODE_CAPABILITIES.control.attachments).toEqual({
    image: { supported: true, status: "admitted" },
    file: { supported: true, status: "admitted" },
  });
});

test("opencode emits TurnUsage from session.step.ended and session.usage.updated, plus LifeEvent(compacted)", async () => {
  const c = makeControl();
  const { session } = await c.start({ prompt: promptFromText("step-and-compact"), cwd: dir });
  const first = await collectUntilTurnEnd(c, session);

  const compacted = first.find((e) => e.kind === "compacted");
  expect(compacted).toMatchObject({
    kind: "compacted",
    trigger: "auto",
    summary: "Summary of compacted context",
  });

  const ended1 = first.find((e) => e.kind === "turn-ended");
  expect(ended1).toMatchObject({
    kind: "turn-ended",
    outcome: "completed",
    answer: "all set",
    usage: {
      input: 150,
      output: 50,
      cachedRead: 15,
      cachedWrite: 2,
      thought: 5,
      total: 222,
      costUsd: 0.005,
      model: "minimax/MiniMax-M3.1-Flash",
      scope: "turn",
    },
  });

  // Fallback to session.usage.updated with scope: "cumulative" when no step.ended arrived.
  const secondPromise = collectUntilTurnEnd(c, session);
  await c.send(session, "usage-updated-only");
  const second = await secondPromise;
  const ended2 = second.find((e) => e.kind === "turn-ended");
  expect(ended2).toMatchObject({
    kind: "turn-ended",
    outcome: "completed",
    usage: {
      input: 500,
      output: 120,
      cachedRead: 80,
      cachedWrite: 10,
      thought: 30,
      total: 740,
      costUsd: 0.012,
      model: "minimax/MiniMax-M3.1-Flash",
      scope: "cumulative",
    },
  });
});

test("opencode honors ResumeOptions.effort via session.switchModel on cold resume and refuses invalid levels", async () => {
  const c = makeControl();
  const { session } = await c.start({
    prompt: promptFromText(""),
    cwd: dir,
    model: "minimax/MiniMax-M3.1-Flash",
    effort: "low",
  });
  await c.stop(session);

  await expect(c.resume(session, { cwd: dir, effort: "turbo" })).rejects.toBeInstanceOf(Unsupported);

  await c.resume(session, { cwd: dir, effort: "high" });
  const requests = await readRequests();
  const switchReq = requests.find((r) => r.method === "POST" && r.path === `/api/session/${session.native}/model`);
  expect(switchReq?.body).toEqual({
    model: { providerID: "minimax", id: "MiniMax-M3.1-Flash", variant: "high" },
  });
});

test("opencode listModels queries model.list and model.default, filtering disabled models", async () => {
  const c = makeControl();
  const models = await c.listModels!();
  expect(models).toEqual([
    {
      id: "minimax/MiniMax-M3.1-Flash",
      name: "MiniMax M3.1 Flash",
      provider: "minimax",
      contextWindow: 196608,
      reasoning: true,
      default: true,
    },
  ]);
});

test("opencode forwards image and file PromptAttachments as files on start, send, and resume", async () => {
  const c = makeControl();
  const artifact: PromptAttachment = {
    kind: "file",
    source: { artifact: { digest: `sha256:${"c".repeat(64)}`, size: 4, type: "text/plain" } },
  };
  await expect(
    c.start({ prompt: { sections: [{ id: "p", tier: "volatile", text: "hi" }], attachments: [artifact] }, cwd: dir }),
  ).rejects.toBeInstanceOf(Unsupported);

  const image: PromptAttachment = { kind: "image", source: { base64: "iVBORw==", mime: "image/png" }, name: "shot.png" };
  const file: PromptAttachment = { kind: "file", source: { path: "readme.md" }, name: "readme.md" };

  const { session } = await c.start({
    prompt: { sections: [{ id: "p", tier: "volatile", text: "check" }], attachments: [image, file] },
    cwd: dir,
  });
  await collectUntilTurnEnd(c, session);

  const secondPromise = collectUntilTurnEnd(c, session);
  await c.send(session, "steer-check", { into: "turn", attachments: [image] });
  await secondPromise;

  const prompts = (await readRequests()).filter((r) => r.method === "POST" && r.path === `/api/session/${session.native}/prompt`);
  const expectedFileUri = pathToFileURL(join(dir, "readme.md")).href;
  expect(prompts[0]?.body?.["files"]).toEqual([
    { uri: "data:image/png;base64,iVBORw==", source: { type: "inline" }, name: "shot.png" },
    { uri: expectedFileUri, source: { type: "uri", uri: expectedFileUri }, name: "readme.md" },
  ]);
  expect(prompts[1]?.body?.["files"]).toEqual([
    { uri: "data:image/png;base64,iVBORw==", source: { type: "inline" }, name: "shot.png" },
  ]);
});
