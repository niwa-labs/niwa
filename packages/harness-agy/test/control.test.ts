import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

import { OptionIdSchema } from "@niwa-labs/core";
import { InputNotSent, Unavailable, Unsupported, modelName, promptFromText } from "@niwa-labs/harness";
import type { LifeEvent, SessionId, StartOptions } from "@niwa-labs/harness";
import { BoxRefused, SandboxUnavailable, nono, realPlace } from "@niwa-labs/sandbox";
import { eventually, tempDir, unconfined } from "@niwa-labs/testing";

import { AGY_HARNESS, AgyAcpSession, FAKE_AGY, agyControl, boxedPosture, harnessBoxPosture } from "../src/index.ts";
import type { AgyControlOptions, AgySessionControl } from "../src/index.ts";

interface Frame {
  readonly method?: string;
  readonly id?: string;
  readonly argv?: string[];
  readonly inherited?: boolean;
  readonly explicit?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: unknown;
}

let root: string;
let binary: string;
let log: string;
const controls: AgySessionControl[] = [];

beforeEach(async () => {
  root = realPlace(await tempDir("agy-control"));
  binary = join(root, "agy");
  log = join(root, "frames.jsonl");
  await writeFile(binary, FAKE_AGY.replaceAll("@LOG@", log).replaceAll("@STOP@", join(root, "stop")), { mode: 0o755 });
});

afterEach(async () => {
  await Promise.all(controls.splice(0).map((control) => control.dispose()));
  await rm(root, { recursive: true, force: true });
});

function controlOf(options: AgyControlOptions = {}) {
  const control = agyControl({ id: AGY_HARNESS, home: root }, { binary, callTimeoutMs: 2000, ...options });
  controls.push(control);
  return control;
}

function start(control: AgySessionControl, plan: StartOptions) {
  return control.start({ cwd: root, ...plan });
}

async function frames(): Promise<Frame[]> {
  const text = await readFile(log, "utf8").catch(() => "");
  return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Frame);
}

function watch(control: AgySessionControl, id: SessionId, turnCount = 1): Promise<LifeEvent[]> {
  return (async () => {
    const seen: LifeEvent[] = [];
    let ended = 0;
    for await (const event of control.life(id)) {
      seen.push(event);
      if (event.kind === "turn-ended" && ++ended === turnCount) break;
    }
    return seen;
  })();
}

test("initializes honestly and applies a full model, its delayed effort picker, and boxed mode", async () => {
  const control = controlOf({ env: { TEST_AGY_CONFIG_DELAY: "1" } });
  let named = false;
  const started = await start(control, {
    prompt: promptFromText("first"),
    cwd: root, mode: "auto", posture: boxedPosture(),
    model: "gemini-other-low", effort: "medium", context: "isolated",
    blocks: { agy: { addDirs: ["src", "test"] } },
    systemAppend: "Host guidance",
    servers: [{ name: "niwa", command: "/bin/niwa", args: ["mcp"], env: { PURPOSE: "test" } }],
    named: async () => {
      expect((await frames()).some(({ method }) => method === "session/prompt")).toBe(false);
      named = true;
    },
  });
  expect(named).toBe(true);
  expect(started.first?.status).toBe("started");
  expect(control.contextChannels?.systemAppend).toEqual({ start: true, coldResume: true });
  const events = await watch(control, started.session);
  expect(events).toContainEqual({ kind: "model", model: modelName("gemini-other-medium") });
  expect(events.find((event) => event.kind === "turn-ended")).toMatchObject({
    answer: "Working. Done.", outcome: "completed",
    usage: { model: "gemini-other-medium", contextWindow: 1048576, cachedWrite: 0, thought: 2, scope: "turn" },
  });
  expect(await control.listModels?.()).toContainEqual({
    id: "gemini-other-medium", name: "gemini-other-medium", provider: "google", reasoning: true, contextWindow: 1048576,
  });
  await control.close(started.session);
  expect(await frames()).toMatchObject([
    { method: "test/launch", argv: [
      "acp", "--disable-telemetry", "--gemini-dir", join(root, ".."), "--app-data-dir", root.split("/").at(-1),
      "--add-dir", "src", "--add-dir", "test", "--include-default-customizations=false",
    ] },
    { method: "initialize", params: {
      protocolVersion: 1, clientInfo: { name: "niwa", version: "0.9.0" },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    } },
    { method: "session/new", params: {
      _meta: { antigravity: { systemPrompt: { append: "Host guidance" } } },
      mcpServers: [{ name: "niwa", command: "/bin/niwa", args: ["mcp"], env: [{ name: "PURPOSE", value: "test" }] }],
    } },
    { method: "session/set_model", params: { modelId: "gemini-other-low" } },
    { method: "session/set_config_option", params: { configId: "thought_level", value: "medium" } },
    { method: "session/set_mode", params: { modeId: "accept-edits" } },
    { method: "session/prompt", params: { prompt: [{ type: "text", text: "first" }] } },
    { method: "session/close" },
  ]);
});

test("cold resume recovers SQLite cwd and reapplies family, effort, mode, and system append", async () => {
  const control = controlOf();
  const { session, first } = await start(control, { prompt: promptFromText(""), cwd: root });
  expect(first).toBeUndefined();
  await control.close(session);
  const db = new Database(join(root, "conversation_summaries.db"));
  try {
    db.run("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, last_modified_time TEXT)");
    db.run("INSERT INTO conversation_summaries VALUES (?, '', ?, '')", [session.native, JSON.stringify([pathToFileURL(root).href])]);
  } finally { db.close(); }
  const fresh = controlOf();
  await fresh.resume(session, {
    systemAppend: "Guidance after reconnect",
    model: modelName("gemini-other"), effort: "medium", mode: "auto",
    posture: harnessBoxPosture(), prompt: promptFromText("resume"),
  });
  const events = await watch(fresh, session);
  expect(events.find((event) => event.kind === "turn-ended")).toMatchObject({ usage: { model: "gemini-other-medium" } });
  const incoming = await frames();
  expect(incoming.filter((frame) => frame.method === "test/launch").at(-1)?.argv).toContain("--sandbox");
  const resume = incoming.findIndex((frame) => frame.method === "session/resume");
  expect(incoming.slice(resume)).toMatchObject([
    {
      method: "session/resume", params: {
        sessionId: session.native, cwd: root, mcpServers: [],
        _meta: { antigravity: { systemPrompt: { append: "Guidance after reconnect" } } },
      },
    },
    { method: "session/set_config_option", params: { configId: "model", value: "gemini-other" } },
    { method: "session/set_config_option", params: { configId: "thought_level", value: "medium" } },
    { method: "session/set_mode", params: { modeId: "auto" } },
    { method: "session/prompt" },
  ]);
  await expect(fresh.resume(session, { systemAppend: "Change live guidance" })).rejects.toBeInstanceOf(Unsupported);
});

test("cold resume with a different model drops the former model's effort", async () => {
  const control = controlOf();
  const { session } = await start(control, {
    model: modelName("gemini-test-high"), effort: "high", prompt: promptFromText(""),
  });
  await control.close(session);
  const before = (await frames()).length;
  await control.resume(session, { model: modelName("claude-test"), prompt: promptFromText("resume") });
  const events = await watch(control, session);
  expect(events.find((event) => event.kind === "turn-ended")).toMatchObject({
    outcome: "completed", usage: { model: "claude-test" },
  });
  const incoming = (await frames()).slice(before);
  expect(incoming.find(({ method }) => method === "session/set_model")?.params).toMatchObject({ modelId: "claude-test" });
  expect(incoming.some(({ method }) => method === "session/set_config_option")).toBe(false);
});

test("a steered turn ends once with usage, then the queued turn starts", async () => {
  const control = controlOf();
  const { session } = await start(control, { prompt: promptFromText("hold primary") });
  const events = watch(control, session, 2);
  expect(await control.send(session, "queued")).toMatchObject({ status: "queued", turn: 2 });
  const steers = await Promise.all([
    control.send(session, "steer one", { into: "turn" }),
    control.send(session, "hold steering", { into: "turn" }),
  ]);
  expect(steers).toMatchObject([{ status: "delivered", turn: 1 }, { status: "delivered", turn: 1 }]);
  const seen = await events;
  expect(seen.filter((event) => event.kind === "turn-started")).toMatchObject([{ turn: 1 }, { turn: 2 }]);
  expect(seen.filter((event) => event.kind === "turn-ended")).toMatchObject([
    { turn: 1, answer: "Working. Done.", usage: { input: 10 }, outcome: "completed" },
    { turn: 2, answer: "Working. Done.", usage: { input: 10 }, outcome: "completed" },
  ]);
});

test("an unsent steer leaves the primary turn healthy", async () => {
  const original = AgyAcpSession.prototype.prompt;
  const prompt = spyOn(AgyAcpSession.prototype, "prompt").mockImplementation(function (this: AgyAcpSession, blocks, onWritten, timeoutMs) {
    if (blocks[0]?.["text"] === "unsent steer") {
      return Promise.resolve({ outcome: { ok: false, dispatch: "unsent", error: "test write refusal" } });
    }
    return original.call(this, blocks, onWritten, timeoutMs);
  });
  try {
    const control = controlOf();
    const { session } = await start(control, { prompt: promptFromText("hold primary") });
    const events = watch(control, session);
    await expect(control.send(session, "unsent steer", { into: "turn" })).rejects.toBeInstanceOf(InputNotSent);
    expect(await control.send(session, "steer one", { into: "turn" })).toMatchObject({ status: "delivered", turn: 1 });
    expect((await events).find((event) => event.kind === "turn-ended")).toMatchObject({
      turn: 1, outcome: "completed", answer: "Working. Done.",
    });
  } finally {
    prompt.mockRestore();
  }
});

test("closed sessions with unread buffered events expire without a lifetime subscriber", async () => {
  const control = controlOf();
  const { session } = await start(control, { prompt: promptFromText("") });
  await control.send(session, "exit with unread events");
  await eventually(async () => await control.state(session) === "unknown", 2_000);
  await Bun.sleep(5_250);
  await expect(control.life(session)[Symbol.asyncIterator]().next()).rejects.toBeInstanceOf(Unavailable);
}, 10_000);

test("interrupt sends native cancel and closes the turn, and full mode sets its launch flag", async () => {
  const control = controlOf();
  const { session } = await start(control, { mode: "full", prompt: promptFromText("hold primary") });
  const events = watch(control, session);
  await control.interrupt(session);
  expect((await events).find((event) => event.kind === "turn-ended")).toMatchObject({
    // Antigravity answered the cancel with a terminal stop reason of its own: delivered.
    outcome: "failed", failure: { code: "cancelled", delivery: "delivered" },
  });
  expect(await control.state(session)).toBe("idle");
  const incoming = await frames();
  expect(incoming[0]?.argv).toContain("--dangerously-skip-permissions");
  expect(incoming.some((frame) => frame.method === "session/set_mode")).toBe(false);
  expect(incoming.find((frame) => frame.method === "session/cancel")?.params).toEqual({ sessionId: session.native });
});

test("reverse permission uses string request IDs, only once options, and real tool names", async () => {
  const control = controlOf();
  const { session } = await start(control, {
    prompt: promptFromText("permission"),
    reverse: async (id, { question }) => {
      expect(String(id.native)).toBe("00000000-0000-4000-8000-000000000001");
      if (question.kind !== "permission") throw new Error("expected a permission question");
      expect(question.options.map(({ id }) => String(id))).toEqual(["allow", "deny"]);
      return { ids: [OptionIdSchema.parse("allow")] };
    },
  });
  const events = await watch(control, session);
  expect(events.find((event) => event.kind === "tool-call")).toMatchObject({ name: "run_command", category: "shell", target: "echo hello" });
  expect(events.find((event) => event.kind === "tool-result")).toMatchObject({ name: "run_command", output: "hello" });
  expect(events.find((event) => event.kind === "checklist")).toMatchObject({ items: [{ text: "Run the command", state: "active" }] });
  expect((await frames()).find(({ id }) => id === "permission-1")?.result).toEqual({
    outcome: { outcome: "selected", optionId: "allow" },
  });
});

test("tool updates without IDs keep their own names and input", async () => {
  const control = controlOf();
  const { session } = await start(control, { prompt: promptFromText("tool without id") });
  const events = await watch(control, session);
  const call = events.find((event) => event.kind === "tool-call");
  const result = events.find((event) => event.kind === "tool-result");
  expect(call).toMatchObject({
    name: "run_command", category: "shell", target: "echo hello", input: { CommandLine: "echo hello" },
  });
  expect(result).toMatchObject({ name: "run_command", category: "shell", output: "hello" });
  expect(call?.callId).toBeUndefined();
  expect(result?.callId).toBeUndefined();
});

test("permission cancellation aborts the reverse question", async () => {
  const control = controlOf();
  let aborted = false;
  const { session } = await start(control, {
    prompt: promptFromText("permission cancel"),
    reverse: async (_id, { signal }) => {
      if (!signal.aborted) await new Promise<void>((complete) => signal.addEventListener("abort", () => complete(), { once: true }));
      aborted = signal.aborted;
      return { cancelled: true };
    },
  });
  await watch(control, session);
  expect(aborted).toBe(true);
  expect((await frames()).find(({ id }) => id === "permission-1")?.result).toEqual({ outcome: { outcome: "cancelled" } });
});

for (const policy of ["allow", "deny"] as const) {
  test(`permission fallback selects ${policy} once`, async () => {
    const control = controlOf({ permissions: policy === "allow" ? policy : undefined });
    const { session } = await start(control, { prompt: promptFromText("permission") });
    await watch(control, session);
    expect((await frames()).find(({ id }) => id === "permission-1")?.result).toEqual({
      outcome: { outcome: "selected", optionId: policy },
    });
  });
}

test("images and complete text or binary files travel in ACP content blocks", async () => {
  const control = controlOf();
  const text = join(root, "notes.txt");
  const data = join(root, "raw.bin");
  const image = join(root, "image.png");
  const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  await Promise.all([writeFile(text, "the whole text 🌿"), writeFile(data, Buffer.from([0, 0xff])), writeFile(image, imageBytes)]);
  const { session } = await start(control, {
    prompt: {
      ...promptFromText(""),
      attachments: [
        { kind: "image", source: { path: image } },
        { kind: "image", source: { base64: "aGk=", mime: "image/png" } },
        { kind: "file", source: { path: text } }, { kind: "file", source: { path: data } },
        { kind: "file", name: "named file.bin", source: { base64: "AA==", mime: "application/octet-stream" } },
      ],
    },
  });
  await watch(control, session);
  expect((await frames()).find(({ method }) => method === "session/prompt")?.params?.["prompt"]).toMatchObject([
    { type: "image", mimeType: "image/png", data: imageBytes.toString("base64") },
    { type: "image", mimeType: "image/png", data: "aGk=" },
    { type: "resource", resource: { uri: pathToFileURL(text).href, text: "the whole text 🌿" } },
    { type: "resource", resource: { uri: pathToFileURL(data).href, blob: "AP8=" } },
    { type: "resource", resource: { uri: "file:///named%20file.bin", mimeType: "application/octet-stream", blob: "AA==" } },
  ]);
  await expect(control.ask(session, { prompt: promptFromText("ask"), schema: z.string() })).rejects.toBeInstanceOf(Unsupported);
});

test("unavailable tool controls and foreign blocks are refused before launch", async () => {
  const control = controlOf();
  const refused: Partial<StartOptions>[] = [
    { tools: "niwa-only" as const },
    { tools: { allow: ["run_command"] } },
    { blocks: { other: {} } },
    { blocks: { agy: { bad: true } } },
    { visible: { actions: [], disabledTools: ["run_command"] } },
    { effort: "very-high" },
  ];
  for (const plan of refused) {
    await expect(start(control, { prompt: promptFromText(""), ...plan })).rejects.toBeInstanceOf(Unsupported);
  }
  await expect(start(control, { prompt: {
    ...promptFromText(""),
    attachments: [{ kind: "file", source: { artifact: { digest: "example", size: 12, type: "application/octet-stream" } } }],
  } })).rejects.toBeInstanceOf(Unsupported);
  expect(await frames()).toEqual([]);
});

test("ACP handshake, model or per-model effort refusal sends no prompt", async () => {
  const prompt = promptFromText("never sent");
  await expect(start(controlOf({ env: { TEST_AGY_VERSION: "wrong" } }), { prompt })).rejects.toBeInstanceOf(Unavailable);
  await expect(start(controlOf(), { prompt, model: "not-advertised" })).rejects.toBeInstanceOf(InputNotSent);
  await expect(start(controlOf(), { prompt, model: "gemini-test-high", effort: "medium" })).rejects.toBeInstanceOf(InputNotSent);
  expect((await frames()).some(({ method }) => method === "session/prompt")).toBe(false);
});

test("box admission failures propagate unchanged before spawning agy", async () => {
  const control = controlOf();
  const prompt = promptFromText("");
  const sandbox = nono({ binary });
  await expect(start(control, {
    prompt, box: { sandbox, spec: { cwd: root, listen: { host: "127.0.0.1", port: 0, from: "agy" } } },
  })).rejects.toBeInstanceOf(BoxRefused);
  await expect(start(control, {
    prompt, box: { sandbox: { ...sandbox, available: async () => false }, spec: { cwd: root } },
  })).rejects.toBeInstanceOf(SandboxUnavailable);
  expect(await frames()).toEqual([]);
});

test("catalog uses agy models with scrubbed inheritance and caches the result", async () => {
  const previous = process.env.ANTIGRAVITY_TEST_INHERITED;
  process.env.ANTIGRAVITY_TEST_INHERITED = "stale session";
  try {
    const control = controlOf({ env: { ANTIGRAVITY_TEST_EXPLICIT: "explicit" } });
    const models = [
      { id: "gemini-test-high", name: "Gemini Test (High)", provider: "google", reasoning: true },
      { id: "claude-test", name: "Claude Test", provider: "anthropic", reasoning: false },
    ];
    expect(await Promise.all([control.listModels?.(), control.listModels?.()])).toEqual([models, models]);
    expect(await control.listModels?.()).toEqual(models);
    await start(control, { prompt: promptFromText(""), env: { ANTIGRAVITY_TEST_EXPLICIT: "plan" } });
    const incoming = await frames();
    expect(incoming.filter(({ method }) => method === "test/launch")).toMatchObject([
      { argv: ["models"], inherited: false, explicit: "explicit" },
      { inherited: false, explicit: "plan" },
    ]);
    expect(incoming.filter(({ method }) => method === "session/new")).toHaveLength(1);
  } finally {
    if (previous === undefined) delete process.env.ANTIGRAVITY_TEST_INHERITED;
    else process.env.ANTIGRAVITY_TEST_INHERITED = previous;
  }
});

test("an empty model catalog is retried", async () => {
  const control = controlOf({ env: { TEST_AGY_EMPTY_CATALOG: "1" } });
  expect(await control.listModels?.()).toEqual([]);
  expect(await control.listModels?.()).toEqual([]);
  expect((await frames()).filter(({ argv }) => argv?.[0] === "models")).toHaveLength(2);
});

test("selecting a full model in the same family keeps its advertised effort picker", async () => {
  const control = controlOf({ env: { TEST_AGY_NO_CONFIG_UPDATE: "1" } });
  const { session } = await start(control, {
    model: modelName("gemini-test-low"), effort: "high", prompt: promptFromText("first"),
  });
  expect((await watch(control, session)).find((event) => event.kind === "turn-ended")).toMatchObject({
    outcome: "completed", usage: { model: "gemini-test-high" },
  });
  expect((await frames()).filter(({ method }) => method === "session/set_model" || method === "session/set_config_option"))
    .toMatchObject([
      { method: "session/set_model", params: { modelId: "gemini-test-low" } },
      { method: "session/set_config_option", params: { configId: "thought_level", value: "high" } },
    ]);
});

test("ACP setup failures and failed turns carry stderr", async () => {
  const rejecting = controlOf({ env: { TEST_AGY_INIT_ERROR: "1" } });
  await expect(start(rejecting, { prompt: promptFromText("") })).rejects.toMatchObject({
    name: "InputNotSent", stderr: "setup diagnostic",
  });
  const control = controlOf();
  const { session } = await start(control, { prompt: promptFromText("diagnostic failure") });
  expect((await watch(control, session)).find((event) => event.kind === "turn-ended")).toMatchObject({
    outcome: "failed", diagnostic: "prompt rejected", stderr: "turn diagnostic",
  });
});

test("refuses cwd, addDirs, and box extraDirs inside <agyHome>/brain before launch while allowing sibling paths", async () => {
  const control = controlOf();
  const brain = join(root, "brain");
  const foreignConv = join(brain, "conv-foreign", "scratch");
  const brainSibling = join(root, "brain-other");
  const linkToBrain = join(root, "link-to-brain");
  await mkdir(foreignConv, { recursive: true });
  await mkdir(brainSibling, { recursive: true });
  await symlink(foreignConv, linkToBrain);

  const expectBrainRefusal = async (promise: Promise<unknown>) => {
    let caught: unknown;
    try {
      await promise;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Unsupported);
    expect((caught as Error).message).toMatch(/private artifact directory/);
    expect((caught as Error).message).toMatch(/write_file/);
    expect((caught as Error).message).toMatch(/\/tmp/);
  };

  await expectBrainRefusal(control.start({ cwd: brain, prompt: promptFromText("") }));
  await expectBrainRefusal(control.start({ cwd: foreignConv, prompt: promptFromText("") }));
  await expectBrainRefusal(control.start({ cwd: linkToBrain, prompt: promptFromText("") }));
  await expectBrainRefusal(
    start(control, { prompt: promptFromText(""), blocks: { agy: { addDirs: [foreignConv] } } }),
  );
  await expectBrainRefusal(
    start(control, { prompt: promptFromText(""), blocks: { agy: { addDirs: ["brain/conv-foreign/scratch"] } } }),
  );
  await expectBrainRefusal(
    start(control, { prompt: promptFromText(""), blocks: { agy: { addDirs: [linkToBrain] } } }),
  );
  await expectBrainRefusal(
    start(control, {
      prompt: promptFromText(""),
      box: { sandbox: unconfined(), spec: { cwd: root }, extraDirs: [foreignConv] },
    }),
  );
  expect(await frames()).toEqual([]);

  // Sibling path outside `<agyHome>/brain` starts cleanly, and resume still rejects new brain cwd or addDirs.
  const { session } = await control.start({ cwd: brainSibling, prompt: promptFromText("") });
  await expectBrainRefusal(control.resume(session, { cwd: foreignConv }));
  await expectBrainRefusal(control.resume(session, { blocks: { agy: { addDirs: [foreignConv] } } }));
  await control.close(session);

  // Cold resume of a recorded session without supplying a new `cwd` does not regress.
  const db = new Database(join(root, "conversation_summaries.db"));
  try {
    db.run("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, last_modified_time TEXT)");
    db.run("INSERT INTO conversation_summaries VALUES (?, '', ?, '')", [
      session.native,
      JSON.stringify([pathToFileURL(foreignConv).href]),
    ]);
  } finally {
    db.close();
  }
  const fresh = controlOf();
  await fresh.resume(session, { prompt: promptFromText("") });
  await fresh.close(session);
});

test("forwards deduplicated non-cwd box extraDirs to agy --add-dir on start and cold resume", async () => {
  const control = controlOf();
  const project = join(root, "project");
  const sub = join(project, "sub");
  const extraA = join(root, "exchange-a");
  const extraB = join(root, "exchange-b");
  await Promise.all([
    mkdir(sub, { recursive: true }),
    mkdir(extraA, { recursive: true }),
    mkdir(extraB, { recursive: true }),
  ]);

  const sandbox = unconfined();
  const { session } = await control.start({
    cwd: project,
    prompt: promptFromText(""),
    blocks: { agy: { addDirs: ["sub", extraA] } },
    box: {
      sandbox,
      spec: { cwd: project, write: [project, extraA, extraB] },
      extraDirs: [project, sub, extraA, extraB, extraB],
    },
  });
  await control.close(session);

  const startArgv = (await frames()).filter((frame) => frame.method === "test/launch").at(-1)?.argv ?? [];
  const addDirFlags = (argv: readonly string[]): string[] => {
    const out: string[] = [];
    for (let i = 0; i < argv.length - 1; i += 1) {
      if (argv[i] === "--add-dir") out.push(argv[i + 1]!);
    }
    return out;
  };
  expect(addDirFlags(startArgv)).toEqual(["sub", extraA, realPlace(extraB)]);

  // Cold resume picks up new box.extraDirs without duplicating earlier box dirs.
  const extraC = join(root, "exchange-c");
  await mkdir(extraC, { recursive: true });
  await control.resume(session, {
    prompt: promptFromText(""),
    box: {
      sandbox,
      spec: { cwd: project, write: [project, extraC] },
      extraDirs: [extraC],
    },
  });
  await control.close(session);

  const resumeArgv = (await frames()).filter((frame) => frame.method === "test/launch").at(-1)?.argv ?? [];
  expect(addDirFlags(resumeArgv)).toEqual(["sub", extraA, realPlace(extraC)]);
});

test("a workspace directory cannot inject an agy switch", async () => {
  const control = controlOf();
  await expect(start(control, {
    prompt: promptFromText(""), blocks: { agy: { addDirs: ["--unexpected"] } },
  })).rejects.toThrow();
  expect(await frames()).toEqual([]);
});
