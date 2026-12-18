/**
 * The ZCode control side against a stand-in for
 * `zcode app-server --stdio`: it speaks the wire as the real server does (NDJSON without the
 * `jsonrpc` field, requests of its own to the client, `session/event` notifications among other
 * noise) and writes what it was given into files, so a test can read what the control side asked.
 *
 * The signs of life are a forward-only stream, so a test subscribes before the action that starts
 * a turn. Every test disposes its control side, so no child outlives it.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import {
  controlConformance,
  harnessId,
  harnessKind,
  machineId,
  modelName,
  promptFromText,
  sessionId,
} from "@niwa-labs/harness";
import type { Harness, LifeEvent, ReverseHandler, SessionId } from "@niwa-labs/harness";
import { nono, onBoxManifest, onSpawn, useSandbox } from "@niwa-labs/sandbox";
import type { BoxRecord, LaunchedBox, Sandbox } from "@niwa-labs/sandbox";
import { ZCODE_FAKE as FAKE, tempDir } from "@niwa-labs/testing";

import { ZCODE_LAUNCH, zcodeControl } from "../src/control.ts";
import { ANSWER_SCHEMAS } from "../src/protocol/generated/zcode-protocol.ts";
import type { ZcodeControlOptions, ZcodeSessionControl } from "../src/control.ts";
import { assistant, createDatabase, user, writeSession } from "../src/fixtures.ts";
import { dbPathOf } from "../src/paths.ts";

let dir = "";
let bin = "";
const controls: ZcodeSessionControl[] = [];
const spawned: string[][] = [];
let unsubscribe = (): void => {};

beforeEach(async () => {
  dir = await tempDir("zcode-control");
  bin = join(dir, "zcode");
  await writeFile(bin, FAKE);
  await chmod(bin, 0o755);
  unsubscribe = onSpawn((event) => spawned.push([...event.argv]));
});

afterEach(async () => {
  unsubscribe();
  spawned.length = 0;
  for (const control of controls.splice(0)) await control.dispose();
  await rm(dir, { recursive: true, force: true });
});

function control(extra: Partial<ZcodeControlOptions> = {}): ZcodeSessionControl {
  const made = zcodeControl({ harness: "zcode-fake", binary: bin, stopGraceMs: 300, ...extra });
  controls.push(made);
  return made;
}

const logOf = async (name: string): Promise<Array<Record<string, unknown>>> =>
  (await readFile(join(dir, name), "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

/** The params of every request the fake got under a method. */
const requestsOf = async (method: string): Promise<Array<Record<string, unknown>>> =>
  (await logOf("requests.log")).filter((frame) => frame["method"] === method).map((frame) => frame["params"] as Record<string, unknown>);

/** Watches the signs of life until `count` turns have ended. */
function turnsEnded(c: ZcodeSessionControl, id: SessionId, count = 1): Promise<LifeEvent[]> {
  const seen: LifeEvent[] = [];
  const stream = c.life(id)[Symbol.asyncIterator]();
  return (async () => {
    let ended = 0;
    while (ended < count) {
      const next = await stream.next();
      if (next.done === true) throw new Error("the session ended before the turn did");
      seen.push(next.value);
      if (next.value.kind === "turn-ended") ended += 1;
    }
    void stream.return?.();
    return seen;
  })();
}

const hello = promptFromText("hello");

test("a start spawns one process, pings it, names the session and begins its first turn", async () => {
  const c = control();
  const started = await c.start({ prompt: hello, cwd: dir, env: { NIWA_ID: "k3f9" } });
  expect(String(started.session.native)).toBe("sess_fake-1");
  expect(started.first).toMatchObject({ status: "started", turn: 1 });

  expect(spawned).toEqual([[bin, "app-server", "--stdio", "--cwd", dir]]);
  expect((await logOf("env.log"))[0]).toMatchObject({ id: "k3f9" });
  const methods = (await logOf("requests.log")).map((frame) => frame["method"]);
  expect(methods.slice(0, 4)).toEqual(["runtime/capabilities", "session/create", "session/subscribe", "session/send"]);
  // The model does not go to the create; no mode was chosen, so the session is an `auto` one: ZCode's `edit`.
  expect(started.mode).toBe("auto");
  expect((await requestsOf("session/create"))[0]).toEqual({ workspace: { workspacePath: dir, workspaceKey: dir }, mode: "edit" });
  expect((await requestsOf("session/subscribe"))[0]).toMatchObject({ deliveryKind: "desktop-continuous", includeSnapshot: false });
  // Nothing was chosen, so the send names no model.
  expect((await requestsOf("session/send"))[0]).toEqual({ sessionId: "sess_fake-1", content: "hello", inputId: expect.any(String) });

  // The first turn began inside the start: its signs are kept for the first stream.
  // No model was asked for, so the model the session runs is the one the server names, and it is the first sign.
  const signs = await turnsEnded(c, started.session);
  expect(signs.map((event) => event.kind).filter((kind) => kind !== "activity" && kind !== "unknown")).toEqual(["model", "turn-started", "turn-ended"]);
  expect(signs[0]).toEqual({ kind: "model", model: modelName("fake/default-model") });
  expect(await c.state(started.session)).toBe("idle");
});

test("every request of the server is answered, whenever it comes, and unknown ones with an empty answer", async () => {
  const c = control();
  const { session } = await c.start({ prompt: hello, cwd: dir });
  await turnsEnded(c, session);
  const answers = await logOf("answers.log");
  const answerTo = (id: string) => answers.find((frame) => frame["id"] === id)?.["result"];
  // Preferences are asked when the session materializes and again with the send.
  expect(answerTo("server-1")).toMatchObject({ memoryEnabled: false, askUserQuestionAutoResolutionEnabled: true });
  expect(answerTo("server-2")).toMatchObject({ memoryEnabled: false });
  // The official MCP identity headers are asked for; niwa holds none and says so in the words of that answer.
  expect(answerTo("server-3")).toEqual({ ok: false, reason: "official_auth_unavailable" });
  // `session/readReplyLanguage` is answered explicitly with an empty object.
  expect(answerTo("server-4")).toEqual({});
});

test("every answer to a request of the server fits the schema of its method", async () => {
  const c = control();
  const { session } = await c.start({ prompt: promptFromText("needs permission"), cwd: dir });
  await turnsEnded(c, session);
  const asked = new Map((await logOf("asked.log")).map((frame) => [frame["id"], frame["method"]]));
  const answers = (await logOf("answers.log")).filter((frame) => asked.has(frame["id"]));
  expect(answers.length).toBeGreaterThanOrEqual(4);
  for (const frame of answers) {
    const method = String(asked.get(frame["id"]));
    if (!Object.hasOwn(ANSWER_SCHEMAS, method)) continue;
    const schema = ANSWER_SCHEMAS[method as keyof typeof ANSWER_SCHEMAS];
    expect(schema.safeParse(frame["result"]).success, `${method}: ${JSON.stringify(frame["result"])}`).toBe(true);
  }
});

test("a permission follows the policy: allowed by default and denied when denied; the mode is the working mode either way", async () => {
  const allowing = control();
  const first = await allowing.start({ prompt: promptFromText("needs permission"), cwd: dir });
  await turnsEnded(allowing, first.session);
  expect((await logOf("answers.log")).some((frame) => (frame["result"] as { decision?: string })?.decision === "allow")).toBe(true);

  await rm(join(dir, "answers.log"));
  await rm(join(dir, "requests.log"));
  const denying = control({ permissions: "deny" });
  const second = await denying.start({ prompt: promptFromText("needs permission"), cwd: dir });
  await turnsEnded(denying, second.session);
  expect((await logOf("answers.log")).some((frame) => (frame["result"] as { decision?: string })?.decision === "deny")).toBe(true);
  // The mode is always named: left out, the config of the user or the project would choose it.
  expect((await requestsOf("session/create"))[0]).toEqual({ workspace: { workspacePath: dir, workspaceKey: dir }, mode: "edit" });
});

test("a working mode is the mode of the created session: ask is guarded, auto is edit, full is yolo; the control option is the default", async () => {
  const modes = [
    ["ask", "guarded"],
    ["auto", "edit"],
    ["full", "yolo"],
  ] as const;
  for (const [mode, native] of modes) {
    await rm(join(dir, "requests.log"), { force: true });
    const started = await control().start({ prompt: promptFromText(""), cwd: dir, mode });
    expect(started.mode).toBe(mode);
    expect((await requestsOf("session/create"))[0]?.["mode"]).toBe(native);
  }
  await rm(join(dir, "requests.log"), { force: true });
  const configured = await control({ mode: "full" }).start({ prompt: promptFromText(""), cwd: dir });
  expect(configured.mode).toBe("full");
  expect((await requestsOf("session/create"))[0]?.["mode"]).toBe("yolo");
  // A mode the call names wins over the instance's.
  await rm(join(dir, "requests.log"), { force: true });
  expect((await control({ mode: "full" }).start({ prompt: promptFromText(""), cwd: dir, mode: "ask" })).mode).toBe("ask");
  expect((await requestsOf("session/create"))[0]?.["mode"]).toBe("guarded");
});

test("a model and an effort go with every send, never with the create", async () => {
  const c = control();
  const { session } = await c.start({
    prompt: promptFromText(""),
    cwd: dir,
    model: "builtin:zai-coding-plan/GLM-5.3-Flash",
    effort: "high",
  });
  expect((await requestsOf("session/create"))[0]).not.toHaveProperty("model");
  const selection = { providerId: "builtin:zai-coding-plan", modelId: "GLM-5.3-Flash", options: { reasoningLevel: "high" } };
  const ended = turnsEnded(c, session);
  await c.send(session, "one");
  // ZCode names no model back for a send that names one: the request is not taken for what runs.
  expect((await ended).filter((event) => event.kind === "model")).toEqual([]);
  expect((await requestsOf("session/send")).map((params) => params["modelSelection"])).toEqual([selection]);
});

test("a model id may hold slashes, and the control options are the defaults of a start", async () => {
  const c = control({ model: "2eafb73d/minimax/MiniMax-M3", effort: "max" });
  const { session } = await c.start({ prompt: promptFromText(""), cwd: dir });
  const ended = turnsEnded(c, session);
  await c.send(session, "one");
  await ended;
  expect((await requestsOf("session/send"))[0]?.["modelSelection"]).toEqual({
    providerId: "2eafb73d",
    modelId: "minimax/MiniMax-M3",
    options: { reasoningLevel: "max" },
  });
});

test("an effort with no model chosen is applied to the model the server names", async () => {
  const c = control();
  const { session } = await c.start({ prompt: promptFromText(""), cwd: dir, effort: "low" });
  const ended = turnsEnded(c, session);
  await c.send(session, "one");
  await ended;
  expect((await requestsOf("session/send"))[0]?.["modelSelection"]).toEqual({
    providerId: "fake",
    modelId: "default-model",
    options: { reasoningLevel: "low" },
  });
});

test("what ZCode cannot do is refused by name before any process is born", async () => {
  const c = control();
  const refuse = async (options: Parameters<ZcodeSessionControl["start"]>[0], detail: string) => {
    const refusal = await c.start(options).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: "Unsupported" });
    expect((refusal as Error).message).toContain(detail);
  };
  await refuse({ prompt: hello, effort: "xhigh" }, "is not one of low, high, max");
  await refuse({ prompt: hello, model: "no-provider" }, "providerId/modelId");
  await refuse({ prompt: hello, model: "provider/" }, "providerId/modelId");
  expect(spawned).toEqual([]);
  expect(ZCODE_LAUNCH).toEqual({ model: true, effort: ["low", "high", "max"], modes: ["ask", "auto", "full"] });
});

test("an allow-list gets niwa's own server tools appended; foreign server tools pass only when listed", async () => {
  const c = control();
  const niwa = { name: "niwa", command: "niwa", args: [], env: {}, tools: ["session_send", "submit_answer"] };
  const github = { name: "github", command: "gh-mcp", args: [], env: {} };
  const base = { workspace: { workspacePath: dir, workspaceKey: dir }, mode: "edit" };
  await c.start({ prompt: promptFromText(""), cwd: dir, servers: [niwa, github], tools: { allow: ["Read"] } });
  await c.start({ prompt: promptFromText(""), cwd: dir, servers: [niwa, github], tools: { allow: ["Read", "mcp__github__create_issue", "mcp__niwa__session_send"] } });
  // Without an allow-list nothing is filtered, so nothing is added.
  await c.start({ prompt: promptFromText(""), cwd: dir, servers: [niwa] });
  const created = await requestsOf("session/create");
  const wire = (server: { name: string; command: string }) => ({ name: server.name, command: server.command, args: [], env: [] });
  expect(created[0]).toEqual({ ...base, mcpServers: [wire(niwa), wire(github)], toolAllowlist: ["Read", "mcp__niwa__session_send", "mcp__niwa__submit_answer"] });
  expect(created[1]).toEqual({
    ...base,
    mcpServers: [wire(niwa), wire(github)],
    toolAllowlist: ["Read", "mcp__github__create_issue", "mcp__niwa__session_send", "mcp__niwa__submit_answer"],
  });
  expect(created[2]).toEqual({ ...base, mcpServers: [wire(niwa)] });
  expect(spawned.length).toBeGreaterThan(0);
});

test("a session of niwa's tools only allows none of ZCode's own tools, only those niwa's server lists", async () => {
  const c = control();
  const niwa = { name: "niwa", command: "niwa", args: [], env: {}, tools: ["session_send"] };
  const github = { name: "github", command: "gh-mcp", args: [], env: {} };
  await c.start({ prompt: promptFromText(""), cwd: dir, servers: [niwa, github], tools: "niwa-only" });
  await c.start({ prompt: promptFromText(""), cwd: dir, tools: "niwa-only" });
  await c.start({ prompt: promptFromText(""), cwd: dir, tools: "all" });
  const created = await requestsOf("session/create");
  expect(created[0]?.["toolAllowlist"]).toEqual(["mcp__niwa__session_send"]);
  expect(created[1]?.["toolAllowlist"]).toEqual([]);
  expect(created[2]).not.toHaveProperty("toolAllowlist");
});

test("the servers and the tool sets of a session go to session/create in ZCode's own shape", async () => {
  const c = control();
  const niwa = { name: "niwa", command: "niwa", args: ["--home", "/h", "mcp"], env: { NIWA_ID: "k3f9", EMPTY: "" } };
  // The deny-list and the servers together.
  await c.start({ prompt: promptFromText(""), cwd: dir, servers: [niwa], visible: { actions: ["a"], disabledTools: ["Bash", "Write"] } });
  expect((await requestsOf("session/create"))[0]).toEqual({
    workspace: { workspacePath: dir, workspaceKey: dir },
    mode: "edit",
    mcpServers: [
      { name: "niwa", command: "niwa", args: ["--home", "/h", "mcp"], env: [{ name: "NIWA_ID", value: "k3f9" }, { name: "EMPTY", value: "" }] },
    ],
    toolDenylist: ["Bash", "Write"],
  });
  // The allow-list alone, an empty one too: it allows nothing.
  await c.start({ prompt: promptFromText(""), cwd: dir, tools: { allow: ["Read", "Grep"] } });
  await c.start({ prompt: promptFromText(""), cwd: dir, tools: { allow: [] } });
  const created = await requestsOf("session/create");
  expect(created[1]).toEqual({ workspace: { workspacePath: dir, workspaceKey: dir }, mode: "edit", toolAllowlist: ["Read", "Grep"] });
  expect(created[2]).toEqual({ workspace: { workspacePath: dir, workspaceKey: dir }, mode: "edit", toolAllowlist: [] });
  // Visible actions that switch nothing off, and no servers, send nothing of the kind.
  await c.start({ prompt: promptFromText(""), cwd: dir, servers: [], visible: { actions: ["a"], disabledTools: [] } });
  expect((await requestsOf("session/create"))[3]).toEqual({ workspace: { workspacePath: dir, workspaceKey: dir }, mode: "edit" });
});

test("a message to a busy session waits for the turn after, and a steer goes into the running one", async () => {
  const c = control();
  const { session } = await c.start({ prompt: promptFromText("slow"), cwd: dir });
  const ended = turnsEnded(c, session, 2);
  const queued = await c.send(session, "second");
  expect(queued).toMatchObject({ status: "queued", turn: 2 });
  // The server has seen the first message only: the second waits on this side.
  expect((await requestsOf("session/send")).map((params) => params["content"])).toEqual(["slow"]);
  const events = await ended;
  expect(events.filter((event) => event.kind === "turn-ended").map((event) => (event as { turn: number }).turn)).toEqual([1, 2]);
  expect((await requestsOf("session/send")).map((params) => params["content"])).toEqual(["slow", "second"]);

  const running = await c.send(session, "third");
  expect(running).toMatchObject({ status: "started", turn: 3 });
  const steered = await c.send(session, "steer", { into: "turn" });
  expect(steered).toMatchObject({ status: "delivered", turn: 3 });
});

test("a steer goes through v4/command as a guided sendText, never as a session/send, which a running turn refuses", async () => {
  const c = control();
  const { session } = await c.start({ prompt: promptFromText("slow"), cwd: dir });
  const steered = await c.send(session, "steer", { into: "turn" });
  expect(steered).toMatchObject({ status: "delivered", turn: 1 });
  expect((await requestsOf("session/send")).map((params) => params["content"])).toEqual(["slow"]);
  const [command] = await requestsOf("v4/command");
  expect(command).toMatchObject({
    sessionId: "sess_fake-1",
    type: "sendText",
    payload: { text: "steer", requestedDelivery: "guide" },
    workspace: { workspacePath: dir, workspaceKey: dir },
  });
  expect(typeof command?.["commandId"]).toBe("string");
  // Each steer is a command of its own.
  await c.send(session, "again", { into: "turn" });
  const ids = (await requestsOf("v4/command")).map((params) => params["commandId"]);
  expect(new Set(ids).size).toBe(2);
  // What the command did not take is a message that was not sent.
  await expect(c.send(session, "reject this", { into: "turn" })).rejects.toMatchObject({ code: "InputNotSent" });
});

test("a ZCode without v4/command refuses a steer by name and sends nothing", async () => {
  await writeFile(join(dir, "no-v4"), "");
  const c = control();
  const { session } = await c.start({ prompt: promptFromText("slow"), cwd: dir });
  await expect(c.send(session, "steer", { into: "turn" })).rejects.toMatchObject({ code: "Unsupported" });
  expect((await requestsOf("session/send")).map((params) => params["content"])).toEqual(["slow"]);
});

test("a message the server refuses releases the session, and what queued behind it gets its turn", async () => {
  const c = control();
  const { session } = await c.start({ prompt: promptFromText(""), cwd: dir });
  // The ask holds the session while the server weighs its message; another message waits behind it.
  const refused = c.ask(session, { schema: z.string(), prompt: promptFromText("refuse") }).catch((error: unknown) => error);
  expect(await c.send(session, "after")).toMatchObject({ status: "queued" });
  expect(await refused).toMatchObject({ code: "InputNotSent" });
  while (!(await requestsOf("session/send")).some((params) => params["content"] === "after")) await Bun.sleep(10);
  expect(await c.state(session)).toBe("running");
});

test("a message whose answer never came keeps the session busy, so a later turn is not taken for it", async () => {
  const c = control({ callTimeoutMs: 150, turnTimeoutMs: 300 });
  const { session } = await c.start({ prompt: promptFromText(""), cwd: dir });
  const ended = turnsEnded(c, session, 2);
  await expect(c.send(session, "mute slow")).rejects.toMatchObject({ code: "InputPossiblySent" });
  // The turn may be running: it is not over, and the next message waits for it.
  expect(await c.state(session)).toBe("running");
  expect(await c.send(session, "next")).toMatchObject({ status: "queued", turn: 2 });
  await Bun.sleep(220);
  expect(await c.state(session)).toBe("running");
  expect((await requestsOf("session/send")).map((params) => params["content"])).toEqual(["mute slow"]);
  const events = await ended;
  expect(events.filter((event) => event.kind === "turn-ended").map((event) => (event as { turn: number }).turn)).toEqual([1, 2]);
  expect((await requestsOf("session/send")).map((params) => params["content"])).toEqual(["mute slow", "next"]);
});

test("an echoed input ID identifies a terminal even without a native turn ID", async () => {
  await Promise.all(["no-turn-id", "terminal-input-id"].map((name) => writeFile(join(dir, name), "")));
  const c = control();
  const { session } = await c.start({ prompt: promptFromText(""), cwd: dir });
  const ended = turnsEnded(c, session, 2);
  expect(await c.send(session, "hello")).toMatchObject({ status: "started", turn: 1 });
  expect(await c.send(session, "next")).toMatchObject({ status: "queued", turn: 2 });
  expect((await ended).filter((event) => event.kind === "turn-ended")).toMatchObject([
    { turn: 1, outcome: "completed", answer: "fake reply" },
    { turn: 2, outcome: "completed", answer: "fake reply" },
  ]);
  const ids = (await requestsOf("session/send")).map((params) => params["inputId"]);
  expect(ids).toEqual([expect.any(String), expect.any(String)]);
  expect(new Set(ids).size).toBe(2);
  expect(await requestsOf("session/read")).toEqual([]);
});

test("an answer to a send that is no acceptance of it is a message that may have gone", async () => {
  const c = control();
  const { session } = await c.start({ prompt: promptFromText(""), cwd: dir });
  const ended = turnsEnded(c, session);
  await expect(c.send(session, "bad ack")).rejects.toMatchObject({ code: "InputPossiblySent" });
  await ended;
  const bare = turnsEnded(c, session);
  await expect(c.send(session, "bare ack")).rejects.toMatchObject({ code: "InputPossiblySent" });
  await bare;
  expect(await c.state(session)).toBe("idle");
});

test("a resume of a held session with a prompt waits behind the running turn", async () => {
  const c = control();
  const { session } = await c.start({ prompt: promptFromText("slow"), cwd: dir });
  const ended = turnsEnded(c, session, 2);
  await c.resume(session, { prompt: promptFromText("after") });
  expect((await requestsOf("session/send")).map((params) => params["content"])).toEqual(["slow"]);
  await ended;
  expect((await requestsOf("session/send")).map((params) => params["content"])).toEqual(["slow", "after"]);
});

test("an ask returns the value that passed the schema, from the JSON in the answer or the answer itself", async () => {
  const c = control();
  const { session } = await c.start({ prompt: promptFromText(""), cwd: dir });
  const word = await c.ask(session, { schema: z.object({ word: z.string() }), prompt: promptFromText("give the word") });
  expect(word.value).toEqual({ word: "ok" });
  expect((await requestsOf("session/send"))[0]?.["content"]).toContain("Answer with JSON only");

  const fenced = await c.ask(session, { schema: z.object({ word: z.string() }), prompt: promptFromText("give the fenced word") });
  expect(fenced.value).toEqual({ word: "fenced" });
  const plain = await c.ask(session, { schema: z.string(), prompt: promptFromText("plain") });
  expect(plain.value).toBe("fake reply");
  // An answer the turn did not carry is read back from the transcript.
  const silent = await c.ask(session, { schema: z.string(), prompt: promptFromText("silent") });
  expect(silent.value).toBe("from the transcript");
  await expect(c.ask(session, { schema: z.object({ word: z.number() }), prompt: promptFromText("give the word") })).rejects.toThrow("did not pass the schema: word");
});

test("a turn that left no text of its own does not answer with the text of an earlier turn", async () => {
  const c = control();
  const { session } = await c.start({ prompt: promptFromText(""), cwd: dir });
  const word = z.object({ word: z.string() });
  // The transcript holds a valid answer from this turn; the next turn says nothing, anywhere.
  expect((await c.ask(session, { schema: word, prompt: promptFromText("give the word") })).value).toEqual({ word: "ok" });
  await expect(c.ask(session, { schema: word, prompt: promptFromText("empty") })).rejects.toThrow("the turn left no answer");
  await expect(c.ask(session, { schema: z.string(), prompt: promptFromText("empty") })).rejects.toThrow("the turn left no answer");
  // Its own answer is still read back for the turn that has one.
  expect((await c.ask(session, { schema: z.string(), prompt: promptFromText("silent") })).value).toBe("from the transcript");
});

test("a server that names no message for a turn is read by what was sent", async () => {
  await writeFile(join(dir, "no-message-id"), "");
  const c = control();
  const { session } = await c.start({ prompt: promptFromText(""), cwd: dir });
  expect((await c.ask(session, { schema: z.object({ word: z.string() }), prompt: promptFromText("give the word") })).value).toEqual({ word: "ok" });
  expect((await c.ask(session, { schema: z.string(), prompt: promptFromText("silent") })).value).toBe("from the transcript");
  await expect(c.ask(session, { schema: z.string(), prompt: promptFromText("empty") })).rejects.toThrow("the turn left no answer");
});

test("an ask to a busy session is answered after the turn that runs", async () => {
  const c = control();
  const { session } = await c.start({ prompt: promptFromText("slow"), cwd: dir });
  const answer = await c.ask(session, { schema: z.object({ word: z.string() }), prompt: promptFromText("give the word") });
  expect(answer.value).toEqual({ word: "ok" });
  expect((await requestsOf("session/send")).map((params) => String(params["content"]).slice(0, 4))).toEqual(["slow", "give"]);
});

test("an interrupt stops the turn through session/stop, ends it, and drops what waited behind it", async () => {
  const c = control();
  const { session } = await c.start({ prompt: promptFromText("hang"), cwd: dir });
  const queued = await c.send(session, "never sent");
  const discarded: number[] = [];
  const ended = (async () => {
    for await (const event of c.life(session)) {
      if (event.kind === "turn-discarded") discarded.push(event.turn);
      if (event.kind === "turn-ended") break;
    }
  })();
  await c.interrupt(session);
  await ended;
  expect(await requestsOf("session/stop")).toEqual([{ sessionId: "sess_fake-1" }]);
  expect(await c.state(session)).toBe("idle");
  expect((await requestsOf("session/send")).map((params) => params["content"])).toEqual(["hang"]);
  await expect(c.interrupt(session)).rejects.toMatchObject({ code: "Unavailable" });
  expect(queued.turn).toBe(2);
  expect(discarded).toEqual([2]);
  const next = await c.send(session, "new");
  expect(next.turn).toBe(3);
});

test("a turn that fails is an error for its asker, and a turn that was cut is one too", async () => {
  const c = control();
  const { session } = await c.start({ prompt: promptFromText(""), cwd: dir });
  await expect(c.ask(session, { schema: z.string(), prompt: promptFromText("fail") })).rejects.toThrow("the turn was failed: model exploded");
  expect(await c.state(session)).toBe("idle");

  const hanging = c.ask(session, { schema: z.string(), prompt: promptFromText("hang") });
  const settled = hanging.catch((error: unknown) => error);
  while ((await requestsOf("session/send")).length < 2) await Bun.sleep(10);
  await c.interrupt(session);
  expect(String(await settled)).toContain("the turn was cancelled");
});

test("a session whose process dies ends its stream and is unknown from then on", async () => {
  const c = control();
  const { session } = await c.start({ prompt: promptFromText(""), cwd: dir });
  const events: LifeEvent[] = [];
  const watching = (async () => {
    for await (const event of c.life(session)) events.push(event);
  })();
  await c.send(session, "die");
  await watching;
  expect(events.some((event) => event.kind === "activity" && event.detail?.includes("exited (3)"))).toBe(true);
  expect(await c.state(session)).toBe("unknown");
  // The process is gone: the message is never written, so sending it again is safe.
  await expect(c.send(session, "again")).rejects.toMatchObject({ code: "InputNotSent" });
});

test("a stray end of a turn when none runs is not a turn", async () => {
  const c = control();
  const { session } = await c.start({ prompt: promptFromText(""), cwd: dir });
  const events: LifeEvent[] = [];
  const watching = (async () => {
    for await (const event of c.life(session)) {
      events.push(event);
      if (event.kind === "activity" && event.detail?.includes("while none was running")) return;
    }
  })();
  await c.send(session, "stray");
  await watching;
  expect(events.filter((event) => event.kind === "turn-ended")).toHaveLength(1);
  expect(events.filter((event) => event.kind === "turn-started")).toHaveLength(1);
});

/** Starts a session with no turn, watches it, sends a turn and gives its signs once it ended. */
async function signsOf(c: ZcodeSessionControl, content: string): Promise<LifeEvent[]> {
  const { session } = await c.start({ prompt: promptFromText(""), cwd: dir });
  const events: LifeEvent[] = [];
  const watching = (async () => {
    for await (const event of c.life(session)) {
      events.push(event);
      if (event.kind === "turn-ended") return;
    }
  })();
  await c.send(session, content);
  await watching;
  return events;
}

const detailsOf = (events: readonly LifeEvent[]): string[] =>
  events.flatMap((event) => (event.kind === "activity" && event.detail !== undefined ? [event.detail] : []));

test("what the snapshot does not know is told in the log without flagging session/readReplyLanguage as unknown", async () => {
  await writeFile(join(dir, "script.json"), JSON.stringify([{ event: { type: "turn.hypothetical", payload: { x: 1 } } }]));
  const events = await signsOf(control(), "script");
  const details = detailsOf(events);
  // An event type that is new is still reported, while handled `session/readReplyLanguage` emits no unknown variant.
  expect(details.some((detail) => detail.startsWith('unknown zcode event type "turn.hypothetical" (not in the snapshot):') && detail.includes('"x":1'))).toBe(true);
  expect(details.some((detail) => detail.includes("session/readReplyLanguage"))).toBe(false);
  // Only the genuinely unknown event type reaches the typed unknown stream.
  const unknown = events.flatMap((event) => (event.kind === "unknown" ? [event] : []));
  expect(unknown.map((event) => [event.protocol, event.variant])).toEqual([
    ["zcode app-server", "session/event turn.hypothetical"],
  ]);
  expect(unknown.find((event) => event.variant === "session/event turn.hypothetical")?.raw).toMatchObject({
    method: "session/event",
    params: { type: "turn.hypothetical", payload: { x: 1 } },
  });
  // `session/readReplyLanguage` was still answered with `{}`.
  const answers = await logOf("answers.log");
  expect(answers.find((frame) => frame["id"] === "server-4")?.["result"]).toEqual({});
  // The turn still ended by the event that ends it.
  expect(events.filter((event) => event.kind === "turn-ended")).toHaveLength(1);
});

test("the messages of the v4 side channel and the notifications that are not about a turn leave no sign in the log", async () => {
  const details = detailsOf(await signsOf(control(), "hello"));
  expect(details.filter((detail) => detail.includes("v4/") || detail.includes("state.updated"))).toEqual([]);
  expect(details).toContain("turn.started");
  expect(details).toContain("model.streaming");
});

test("a turn that ends with an error result is a failed turn that says which result it ended with", async () => {
  await writeFile(join(dir, "script.json"), JSON.stringify([{ event: { type: "turn.completed", payload: { resultType: "error_max_turns" } } }]));
  const details = detailsOf(await signsOf(control(), "script"));
  expect(details).toContain("the turn ended with error_max_turns");
});

const outcomeOf = (events: readonly LifeEvent[]): unknown => events.find((event) => event.kind === "turn-ended")?.outcome;

test("a turn ends as completed when it was answered, and as failed when it ran out or broke", async () => {
  expect(outcomeOf(await signsOf(control(), "hello"))).toBe("completed");
  await writeFile(join(dir, "script.json"), JSON.stringify([{ event: { type: "turn.completed", payload: { resultType: "error_max_turns" } } }]));
  expect(outcomeOf(await signsOf(control(), "script"))).toBe("failed");
});

test("a provider rate limit survives both direct and reconciled wire endings", async () => {
  const check = async () => {
    const events = await signsOf(control(), "fail rate limit");
    expect(events.find((event) => event.kind === "turn-ended")).toMatchObject({
      outcome: "failed", failure: { kind: "rate-limit", retryAfterMs: 725, delivery: "delivered" },
    });
  };
  await check();
  await writeFile(join(dir, "uncorrelated-rate-limit"), "");
  await check();
});

test("the confirmed projection decides retryability when an uncorrelated error has the same text", async () => {
  await writeFile(join(dir, "uncorrelated-rate-limit"), "");
  const genericNotice = join(dir, "generic-notification-error");
  await writeFile(genericNotice, "");
  const typed = await signsOf(control(), "fail rate limit");
  expect(typed.find((event) => event.kind === "turn-ended")).toMatchObject({
    outcome: "failed", failure: { kind: "rate-limit", retryAfterMs: 725, delivery: "delivered" },
  });
  await rm(genericNotice);
  await writeFile(join(dir, "generic-projection-error"), "");
  const generic = await signsOf(control(), "fail rate limit");
  expect(generic.find((event) => event.kind === "turn-ended")).toMatchObject({
    outcome: "failed", failure: { kind: "harness", delivery: "delivered" },
  });
});

test("a turn that was cut ends as failed", async () => {
  const c = control();
  const { session } = await c.start({ prompt: promptFromText("hang"), cwd: dir });
  const ended = turnsEnded(c, session);
  await c.interrupt(session);
  expect(outcomeOf(await ended)).toBe("failed");
});

test("a process whose readiness answer is no capabilities report is refused, and left no process behind", async () => {
  await writeFile(join(dir, "bad-capabilities"), "");
  await expect(control().start({ prompt: hello, cwd: dir })).rejects.toThrow("no capabilities report");
  const pid = (await logOf("env.log"))[0]?.["pid"] as number;
  await Bun.sleep(100);
  expect(() => process.kill(pid, 0)).toThrow();
  expect(await requestsOf("session/create")).toEqual([]);
});

test("a subscription falls back to the older spelling, and a start is refused when the server takes none", async () => {
  await writeFile(join(dir, "old-subscribe"), "");
  const c = control();
  await c.start({ prompt: promptFromText(""), cwd: dir });
  expect((await requestsOf("session/subscribe")).map((params) => params["deliveryKind"])).toEqual(["desktop-continuous", "desktop"]);

  await writeFile(join(dir, "no-subscribe"), "");
  await expect(control().start({ prompt: promptFromText(""), cwd: dir })).rejects.toMatchObject({ code: "Unavailable" });
});

test("a resume that is given the model of the session pins it in its sends, and one that is given none reports the model the server names", async () => {
  const id = sessionId(harnessId("zcode-fake"), "sess_old");
  const pinned = control();
  await pinned.resume(id, { model: modelName("fake/pinned") });
  const pinnedEnded = turnsEnded(pinned, id);
  await pinned.send(id, "go");
  // The model was recorded when it was named: the pin goes with the sends, and nothing names it again.
  expect((await pinnedEnded).filter((event) => event.kind === "model")).toEqual([]);
  expect((await requestsOf("session/send"))[0]?.["modelSelection"]).toEqual({ providerId: "fake", modelId: "pinned" });

  const unpinned = control();
  await unpinned.resume(id);
  const unpinnedEnded = turnsEnded(unpinned, id);
  await unpinned.send(id, "go");
  expect((await unpinnedEnded)[0]).toEqual({ kind: "model", model: modelName("fake/default-model") });
});

test("a session that was not started here is resumed in a process of its own, in the directory it ran in", async () => {
  const home = join(dir, "home");
  await mkdir(join(home, "cli", "db"), { recursive: true });
  const db = createDatabase(dbPathOf(home));
  writeSession(db, "sess_old", [user("m1", "hi"), assistant("m2", "hello")], { directory: dir });
  db.close();

  const c = control({ home });
  const id = sessionId(harnessId("zcode-fake"), "sess_old");
  await c.resume(id, { prompt: promptFromText("go on") });
  expect(spawned[0]).toEqual([bin, "app-server", "--stdio", "--cwd", dir]);
  expect((await requestsOf("session/resume"))[0]).toEqual({ sessionId: "sess_old", workspace: { workspacePath: dir, workspaceKey: dir } });
  expect((await requestsOf("session/send")).map((params) => params["sessionId"])).toEqual(["sess_old"]);
  // The resume returns once the prompt is delivered: its turn runs on, and its end is a sign of life.
  expect(await c.state(id)).toBe("running");
  await turnsEnded(c, id);
  expect(await c.state(id)).toBe("idle");

  // A resume that launches a process again gives it the servers and tool sets too, for the runtime it rebuilds.
  const again = control({ home });
  await again.resume(id, {
    servers: [{ name: "niwa", command: "niwa", args: ["mcp"], env: { NIWA_ID: "t" } }],
    visible: { actions: [], disabledTools: ["Bash"] },
  });
  expect((await requestsOf("session/resume"))[1]).toEqual({
    sessionId: "sess_old",
    workspace: { workspacePath: dir, workspaceKey: dir },
    mcpServers: [{ name: "niwa", command: "niwa", args: ["mcp"], env: [{ name: "NIWA_ID", value: "t" }] }],
    toolDenylist: ["Bash"],
  });
  // The allow-list of a resume carries niwa's own server tools as well.
  await control({ home }).resume(id, { servers: [{ name: "niwa", command: "niwa", args: [], env: {}, tools: ["session_send"] }], tools: { allow: ["Read"] } });
  expect(((await requestsOf("session/resume"))[2] as Record<string, unknown>)["toolAllowlist"]).toEqual(["Read", "mcp__niwa__session_send"]);

  // Held now: a resume goes on in the same process, and cannot take another box.
  await c.resume(id);
  expect(spawned).toHaveLength(3);
  await expect(c.resume(id, { box: { sandbox: "srt", spec: { cwd: dir } } })).rejects.toMatchObject({ code: "Unsupported" });
  // Visible actions that switch nothing off take no tool set.
  await c.resume(id, { visible: { actions: ["a"], disabledTools: [] } });
});

test("a session the database does not know is resumed in the directory its caller says it started in", async () => {
  const where = join(dir, "workspace");
  await mkdir(where);
  const c = control();
  await c.resume(sessionId(harnessId("zcode-fake"), "sess_unlisted"), { cwd: where });
  expect(spawned[0]).toEqual([bin, "app-server", "--stdio", "--cwd", where]);
  expect((await requestsOf("session/resume"))[0]).toMatchObject({ workspace: { workspacePath: where, workspaceKey: where } });
});

test("resumes of one session that is not held yet share one process, and a prompt does not hold the others up", async () => {
  const c = control();
  const id = sessionId(harnessId("zcode-fake"), "sess_twice");
  // Both look for the session while it is absent: only the first launches it, the other finds it held.
  await Promise.all([c.resume(id), c.resume(id)]);
  expect(spawned).toHaveLength(1);
  expect(await requestsOf("session/resume")).toHaveLength(1);
  // The turn of a prompt runs after the session is let go of, so a second resume is not held up by it.
  const other = sessionId(harnessId("zcode-fake"), "sess_other");
  const first = c.resume(other, { prompt: promptFromText("slow") });
  const second = c.resume(other);
  await second;
  expect(await c.state(other)).toBe("running");
  await first;
  expect(spawned).toHaveLength(2);
});

test("a resume with a prompt returns before its turn ends, and the turn it began still ends", async () => {
  const c = control();
  // A session opened again in a process of its own: the prompt becomes its turn, which still runs.
  const id = sessionId(harnessId("zcode-fake"), "sess_slow");
  await c.resume(id, { cwd: dir, prompt: promptFromText("slow") });
  expect(await c.state(id)).toBe("running");
  const settled = await turnsEnded(c, id);
  expect(settled.find((sign) => sign.kind === "turn-ended")).toMatchObject({ turn: 1, outcome: "completed" });
  expect(await c.state(id)).toBe("idle");

  // The same for a session this side already holds: its resume does not wait for the turn either.
  const { session } = await c.start({ prompt: promptFromText(""), cwd: dir });
  await c.resume(session, { prompt: promptFromText("slow") });
  expect(await c.state(session)).toBe("running");
  expect((await turnsEnded(c, session)).find((sign) => sign.kind === "turn-ended")).toMatchObject({ outcome: "completed" });
});

test("a resume of a held session with the same surface changes nothing; with another, a new process takes the session on", async () => {
  const c = control();
  const server = { name: "niwa", command: "niwa", args: ["mcp"], env: { NIWA_ID: "t" } };
  const { session } = await c.start({ prompt: promptFromText(""), cwd: dir, servers: [server], visible: { actions: [], disabledTools: ["Bash"] } });
  const events: string[] = [];
  const watching = (async () => { for await (const event of c.life(session)) events.push(event.kind); })();
  expect(spawned).toHaveLength(1);
  // The same: accepted silently, no new process.
  await c.resume(session, { servers: [server], visible: { actions: [], disabledTools: ["Bash"] } });
  expect(spawned).toHaveLength(1);
  // Nothing asked: the process keeps what it has.
  await c.resume(session);
  expect(spawned).toHaveLength(1);
  // Another: the held process is ended and a new one resumes the session with the new surface.
  await c.resume(session, { servers: [server], tools: { allow: ["Read"] } });
  expect(spawned).toHaveLength(2);
  const resumed = await requestsOf("session/resume");
  expect(resumed).toHaveLength(1);
  expect(resumed[0]).toMatchObject({ sessionId: session.native, toolAllowlist: ["Read"] });
  // What the resume did not name is what the session had: the deny-list stays.
  expect(resumed[0]?.["toolDenylist"]).toEqual(["Bash"]);
  expect(await c.state(session)).toBe("idle");
  // Under a running turn the surface cannot change.
  await c.send(session, "slow");
  await expect(c.resume(session, { tools: { allow: [] } })).rejects.toMatchObject({ code: "Unavailable" });
  expect(spawned).toHaveLength(2);
});

test("a process that replaces a held one keeps its box, environment, tool restrictions, model and effort", async () => {
  const records: BoxRecord[] = [];
  const restore = useSandbox("nono", plainNono());
  const forget = onBoxManifest((record) => void records.push(record));
  try {
    const c = control();
    const niwa = { name: "niwa", command: "niwa", args: [], env: {}, tools: ["session_send"] };
    const { session } = await c.start({
      prompt: promptFromText(""),
      cwd: dir,
      env: { NIWA_ID: "k3f9" },
      box: { sandbox: "nono", spec: { cwd: dir, write: [dir], env: {} } },
      servers: [niwa],
      tools: { allow: ["Read"] },
      visible: { actions: [], disabledTools: ["Bash"] },
      model: "builtin:p/GLM-5.3",
      effort: "high",
    });
    // Only the servers change: the process is replaced.
    await c.resume(session, { servers: [niwa, { name: "extra", command: "extra", args: [], env: {} }] });
    expect(spawned).toHaveLength(2);
    // The new process is boxed as the old one was, with its environment and grants.
    expect(records).toHaveLength(2);
    expect(records[1]?.spec.write.map(String)).toEqual(records[0]?.spec.write.map(String));
    expect(Object.entries(records[1]?.spec.env ?? {})).toContainEqual(["NIWA_ID", "k3f9"]);
    expect((await logOf("env.log"))[1]).toMatchObject({ id: "k3f9" });
    // Its restrictions are the old ones, with the new server.
    const [resumed] = await requestsOf("session/resume");
    expect(resumed).toMatchObject({ toolAllowlist: ["Read", "mcp__niwa__session_send"], toolDenylist: ["Bash"] });
    expect((resumed?.["mcpServers"] as Array<{ name: string }>).map((server) => server.name)).toEqual(["niwa", "extra"]);
    // And it runs the model the old one did.
    const ended = turnsEnded(c, session);
    await c.send(session, "go");
    await ended;
    expect((await requestsOf("session/send")).at(-1)?.["modelSelection"]).toEqual({
      providerId: "builtin:p",
      modelId: "GLM-5.3",
      options: { reasoningLevel: "high" },
    });
  } finally {
    forget();
    restore();
  }
});

test("a resume that is refused does not change who answers the session's requests; one that is accepted does", async () => {
  const permission = {
    requestId: "perm-x",
    sessionId: "sess_fake-1",
    toolCallId: "call-perm-x",
    toolName: "Bash",
    reason: "the tool wants to run",
    riskLevel: "medium",
    input: { command: "ls" },
    options: [
      { optionId: "allow_once", kind: "allow_once", name: "Allow once", response: { decision: "allow", reason: "Approved once" } },
      { optionId: "deny", kind: "deny", name: "Deny", response: { decision: "deny", reason: "No" } },
    ],
  };
  await writeFile(join(dir, "script.json"), JSON.stringify([{ ms: 400 }, { ask: { method: "interaction/requestPermission", params: permission } }]));
  const first: string[] = [];
  const second: string[] = [];
  const answering = (log: string[]): ReverseHandler => async (_session, request) => {
    log.push(request.raw.method);
    return { cancelled: true };
  };
  const c = control();
  const { session } = await c.start({ prompt: promptFromText("script"), cwd: dir, reverse: answering(first) });
  // The turn runs, so the tools cannot change: the resume is refused, and it must leave the first handler in place.
  await expect(c.resume(session, { tools: { allow: [] }, reverse: answering(second) })).rejects.toMatchObject({ code: "Unavailable" });
  while (first.length + second.length === 0) await Bun.sleep(10);
  expect([first.length, second.length]).toEqual([1, 0]);
  // An accepted resume hands the requests to its caller.
  while ((await c.state(session)) !== "idle") await Bun.sleep(10);
  await writeFile(join(dir, "script.json"), JSON.stringify([{ ms: 400 }, { ask: { method: "interaction/requestPermission", params: { ...permission, requestId: "perm-y", toolCallId: "call-perm-y" } } }]));
  await c.send(session, "script");
  await c.resume(session, { reverse: answering(second) });
  while (second.length === 0) await Bun.sleep(10);
  expect([first.length, second.length]).toEqual([1, 1]);
});

test("the ZCode fields the installation sets for a server go through to its mcpServers entry, and are absent by default", async () => {
  const c = control({ mcp: { b: { alwaysLoad: true, timeoutMs: 5000, isolation: "session", scope: "workspace", cwd: "/w" } } });
  const plain = { name: "a", command: "a", args: [], env: {} };
  const set = { name: "b", command: "b", args: [], env: {} };
  await c.start({ prompt: promptFromText(""), cwd: dir, servers: [plain, set] });
  expect((await requestsOf("session/create"))[0]?.["mcpServers"]).toEqual([
    { name: "a", command: "a", args: [], env: [] },
    { name: "b", command: "b", args: [], env: [], alwaysLoad: true, timeoutMs: 5000, isolation: "session", scope: "workspace", cwd: "/w" },
  ]);
});

test("a cold resume is refused when ZCode restores another mode than niwa started the session in", async () => {
  const home = join(dir, "home");
  await mkdir(join(home, "cli", "db"), { recursive: true });
  const db = createDatabase(dbPathOf(home));
  const stamped = (id: string, mode: string) => {
    const message = assistant(id, "hello");
    return { ...message, data: { ...message.data, mode } };
  };
  writeSession(db, "sess_edit", [user("m1", "hi"), stamped("m2", "edit")], { directory: dir });
  writeSession(db, "sess_unstamped", [user("m3", "hi"), assistant("m4", "hello")], { directory: dir });
  writeSession(db, "sess_project", [user("m5", "hi"), assistant("m6", "hello")], { directory: dir, project: "proj" });
  db.query("insert into local_setting values ('project', 'proj', 'permission', 'mode', ?, 1, 1, 1)").run(JSON.stringify({ mode: "yolo" }));
  db.close();
  const c = control({ home });
  const edit = sessionId(harnessId("zcode-fake"), "sess_edit");
  // niwa's `ask` is ZCode's `guarded`; the session was stamped `edit`: refused, no process left running, not held.
  await expect(c.resume(edit, { mode: "ask", prompt: promptFromText("go") })).rejects.toThrow(/restores the session in the mode "edit".*"guarded"/);
  expect((await requestsOf("session/send")).length).toBe(0);
  expect(await c.state(edit)).toBe("unknown");
  // The same mode: resumed, and the turn runs. No mode is named to ZCode.
  await c.resume(edit, { mode: "auto", prompt: promptFromText("go") });
  expect((await requestsOf("session/send")).length).toBe(1);
  expect((await requestsOf("session/resume")).at(-1)?.["mode"]).toBeUndefined();
  // No assistant message: the project's permission mode, else ZCode's built-in `build`; either must be niwa's.
  const unstamped = sessionId(harnessId("zcode-fake"), "sess_unstamped");
  await expect(c.resume(unstamped, { mode: "full" })).rejects.toThrow(/restores the session in the mode "build".*"yolo"/);
  const withProject = sessionId(harnessId("zcode-fake"), "sess_project");
  await expect(c.resume(withProject, { mode: "auto" })).rejects.toThrow(/restores the session in the mode "yolo".*"edit"/);
  await c.resume(withProject, { mode: "full" });
  // A session the database does not know: the mode cannot be determined, and the resume fails.
  await expect(c.resume(sessionId(harnessId("zcode-fake"), "sess_nowhere"), { mode: "auto" })).rejects.toThrow(/cannot be read/);
});

test("a resume the server refuses leaves no process behind", async () => {
  await writeFile(join(dir, "resume-fail"), "");
  const c = control();
  await expect(c.resume(sessionId(harnessId("zcode-fake"), "sess_gone"))).rejects.toMatchObject({ code: "Unavailable" });
  const pid = (await logOf("env.log"))[0]?.["pid"] as number;
  await Bun.sleep(100);
  expect(() => process.kill(pid, 0)).toThrow();
});

/** A sandbox that wraps nothing: the process it launches is the program itself. */
function plainNono(): Sandbox {
  return {
    name: "nono",
    class: "process",
    available: async () => true,
    manifest: (spec) => ({ sandbox: "nono", cwd: spec.cwd, env: spec.env }),
    async launch(spec, argv): Promise<LaunchedBox> {
      const child = Bun.spawn([...argv], { cwd: spec.cwd, env: { ...spec.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      return { pid: child.pid, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, exited: child.exited, kill: () => child.kill() };
    },
  };
}

test("a session starts inside the box it is given, whose manifest is recorded before the process", async () => {
  const records: BoxRecord[] = [];
  const restore = useSandbox("nono", plainNono());
  const forget = onBoxManifest((record) => void records.push(record));
  try {
    const c = control();
    const started = await c.start({
      prompt: hello,
      cwd: dir,
      env: { NIWA_ID: "k3f9" },
      box: { sandbox: "nono", spec: { cwd: dir, write: [dir], env: {} } },
    });
    expect(String(started.session.native)).toBe("sess_fake-1");
    expect(records[0]?.spec.write.map(String)).toEqual([dir]);
    expect(Object.entries(records[0]?.spec.env ?? {})).toContainEqual(["NIWA_ID", "k3f9"]);
    expect((await logOf("env.log"))[0]).toMatchObject({ id: "k3f9" });
  } finally {
    forget();
    restore();
  }
});

test("the child, the box and the reader all use the installation the control side is given", async () => {
  const home = join(dir, "installation");
  const records: BoxRecord[] = [];
  const restore = useSandbox("nono", plainNono());
  const forget = onBoxManifest((record) => void records.push(record));
  try {
    await control({ home }).start({ prompt: hello, cwd: dir, box: { sandbox: "nono", spec: { cwd: dir, write: [dir], env: {} } } });
    // The box is the one given, the installation's profile in it; the child keeps its sessions where the reader looks.
    expect(records[0]?.spec.write.map(String)).toEqual([dir]);
    expect((await logOf("env.log"))[0]).toMatchObject({ storage: home, db: dbPathOf(home) });
    expect((await stat(join(home, "cli", "db"))).isDirectory()).toBe(true);
  } finally {
    forget();
    restore();
  }
  // Without one the child is left to its own default.
  await rm(join(dir, "env.log"));
  await control().start({ prompt: hello, cwd: dir });
  expect((await logOf("env.log"))[0]?.["storage"]).toBeUndefined();
});

test("a boxed database override grants only its resolved directory and is pinned in the child", async () => {
  const cwd = await realpath(dir);
  const home = join(cwd, "installation");
  const database = join(cwd, "external", "nested", "sessions.sqlite");
  const records: BoxRecord[] = [];
  const restore = useSandbox("nono", { ...plainNono(), manifest: nono().manifest });
  const forget = onBoxManifest((record) => void records.push(record));
  try {
    await control({ home }).start({
      prompt: hello,
      cwd,
      box: { sandbox: "nono", spec: { cwd, write: [home], env: { ZCODE_SESSION_DB: "external/other.sqlite" } } },
      env: { HOME: cwd, ZCODE_SESSION_DB: "~/external/nested/sessions.sqlite" },
    });
    expect(records[0]?.spec.write.map(String)).toEqual([home, join(cwd, "external", "nested")]);
    expect(records[0]?.manifest.policy?.write).toEqual([home, join(cwd, "external", "nested")]);
    expect(Object.entries(records[0]?.spec.env ?? {})).toContainEqual(["ZCODE_SESSION_DB_PATH", database]);
    expect(Object.keys(records[0]?.spec.env ?? {})).not.toContain("ZCODE_SESSION_DB");
    expect((await logOf("env.log"))[0]).toMatchObject({ storage: home, db: database });
    expect((await stat(join(cwd, "external", "nested"))).mode & 0o777).toBe(0o700);
  } finally {
    forget();
    restore();
  }
});

test("a boxed database path from the box environment is relative to the process cwd", async () => {
  const cwd = await realpath(dir);
  const database = join(cwd, "external", "sessions.sqlite");
  const restore = useSandbox("nono", plainNono());
  try {
    await control().start({
      prompt: hello,
      cwd,
      box: { sandbox: "nono", spec: { cwd, env: { ZCODE_SESSION_DB_PATH: "external/sessions.sqlite" } } },
    });
    expect((await logOf("env.log"))[0]).toMatchObject({ db: database });
    expect((await stat(join(cwd, "external"))).isDirectory()).toBe(true);
  } finally {
    restore();
  }
});

test("a database override overlapping a closed path refuses before directory creation", async () => {
  const cwd = await realpath(dir);
  for (const closed of ["private", "private/db/sessions.sqlite-shm"]) {
    await expect(control().start({
      prompt: hello,
      cwd,
      box: { sandbox: "nono", spec: { cwd, closed: [closed] } },
      env: { ZCODE_SESSION_DB_PATH: "private/db/sessions.sqlite" },
    })).rejects.toMatchObject({ name: "BoxRefused", reasons: [{ code: "closed" }] });
    await expect(stat(join(cwd, "private"))).rejects.toMatchObject({ code: "ENOENT" });
  }
  expect(spawned).toEqual([]);
});

test("dispose stops the process of every session", async () => {
  const c = control();
  await c.start({ prompt: promptFromText("hang"), cwd: dir });
  const pid = (await logOf("env.log"))[0]?.["pid"] as number;
  expect(() => process.kill(pid, 0)).not.toThrow();
  await c.dispose();
  expect(() => process.kill(pid, 0)).toThrow();
  await expect(c.start({ prompt: hello, cwd: dir })).rejects.toMatchObject({ code: "Unavailable" });
});

test("close stops the process of one session, as the contract's release", async () => {
  const c = control();
  const { session } = await c.start({ prompt: promptFromText("hang"), cwd: dir });
  const pid = (await logOf("env.log"))[0]?.["pid"] as number;
  expect(() => process.kill(pid, 0)).not.toThrow();
  await c.close!(session);
  expect(() => process.kill(pid, 0)).toThrow();
  expect(await c.state(session)).toBe("unknown");
});

test("a start tells the caller the session before its first prompt goes out", async () => {
  const named: string[] = [];
  let prompted: number | undefined;
  const { session } = await control().start({
    prompt: hello,
    cwd: dir,
    named: async (id) => {
      named.push(String(id.native));
      prompted = (await requestsOf("session/send")).length;
    },
  });
  expect(named).toEqual([String(session.native)]);
  expect(prompted).toBe(0);
});

test("a start whose session could not be written down gives it no work and stops the process", async () => {
  const c = control();
  await expect(
    c.start({
      prompt: hello,
      cwd: dir,
      named: async () => {
        throw new Error("the journal is full");
      },
    }),
  ).rejects.toThrow("the journal is full");
  expect(await requestsOf("session/send")).toEqual([]);
  const pid = (await logOf("env.log"))[0]?.["pid"] as number;
  expect(() => process.kill(pid, 0)).toThrow();
});

test("a start still being born when the control side is disposed leaves no session and no process", async () => {
  // The manifest of the box is waited for before the process exists: the launch is held there.
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const restore = useSandbox("nono", plainNono());
  const forget = onBoxManifest(() => gate);
  try {
    const c = control();
    const starting = c.start({ prompt: hello, cwd: dir, box: { sandbox: "nono", spec: { cwd: dir, write: [dir], env: {} } } }).catch((error: unknown) => error);
    await Bun.sleep(50);
    const disposing = c.dispose();
    open();
    await disposing;
    expect(await starting).toMatchObject({ code: "Unavailable" });
    const pid = (await logOf("env.log"))[0]?.["pid"] as number | undefined;
    await Bun.sleep(100);
    if (pid !== undefined) expect(() => process.kill(pid, 0)).toThrow();
    expect(await requestsOf("session/create")).toEqual([]);
  } finally {
    open();
    forget();
    restore();
  }
});

test("zcode passes the control conformance suite", async () => {
  const id = harnessId("zcode-fake");
  const instance: Harness = {
    id,
    kind: harnessKind("zcode"),
    machine: machineId("machine-1"),
    home: dir,
    sides: {
      control: { start: true, resume: true, send: true, interrupt: true, ask: true, structuredOutput: true, launch: ZCODE_LAUNCH },
    },
  };
  const report = await controlConformance("zcode", { instance, control: control() })();
  expect(report.results.filter((result) => !result.passed).map((result) => `${result.name}: ${result.detail ?? ""}`)).toEqual([]);
  expect(report.results.length).toBeGreaterThan(15);
});

test("zcode options block forwards dynamicWorkflow on session/create and session/resume", async () => {
  const c = control();
  const { session } = await c.start({
    prompt: promptFromText(""),
    cwd: dir,
    blocks: { zcode: { dynamicWorkflow: true } },
  });
  expect((await requestsOf("session/create"))[0]).toMatchObject({
    dynamicWorkflowEnabled: true,
    dynamicWorkflowMode: "alwaysOn",
  });
  await c.dispose();

  const c2 = control();
  await c2.resume(session, { cwd: dir, blocks: { zcode: { dynamicWorkflow: "onDemand" } } });
  expect((await requestsOf("session/resume"))[0]).toMatchObject({
    dynamicWorkflowEnabled: true,
    dynamicWorkflowMode: "onDemand",
  });
  await c2.dispose();
});

test("cold resume restores the last confirmed assistant model from ZCode's database instead of falling back to installation default", async () => {
  const home = join(dir, "home-model");
  await mkdir(join(home, "cli", "db"), { recursive: true });
  const db = createDatabase(dbPathOf(home));
  const msg = assistant("m2", "hello");
  writeSession(
    db,
    "sess_minimax",
    [user("m1", "hi"), { ...msg, data: { ...msg.data, providerId: "minimax", modelId: "MiniMax-M3.1-Flash" } }],
    { directory: dir },
  );
  db.close();

  const c = control({ home, model: "niwa-zai-coding-plan/GLM-5.4" });
  const id = sessionId(harnessId("zcode-fake"), "sess_minimax");
  await c.resume(id, { cwd: dir });
  const ended = turnsEnded(c, id);
  await c.send(id, "follow up");
  await ended;
  expect((await requestsOf("session/send"))[0]?.["modelSelection"]).toEqual({
    providerId: "minimax",
    modelId: "MiniMax-M3.1-Flash",
  });
  await c.dispose();
});

test("zcodeControl declares turnContext and emptyStart context channels and refuses native systemAppend", async () => {
  const c = control();
  expect(c.contextChannels).toEqual({ turnContext: true, emptyStart: true });
  await expect(c.start({ prompt: hello, cwd: dir, systemAppend: "host instructions" })).rejects.toMatchObject({ code: "Unsupported" });
  expect(spawned).toEqual([]);

  // Omitted or empty systemAppend is accepted (sessions passes undefined when channel is unavailable).
  const { session } = await c.start({ prompt: promptFromText(""), cwd: dir, systemAppend: undefined });
  await expect(c.resume(session, { systemAppend: "host instructions" })).rejects.toMatchObject({ code: "Unsupported" });
  await c.resume(session, { systemAppend: undefined });
  await c.dispose();

  const cold = control();
  await expect(cold.resume(session, { cwd: dir, model: "bad-no-slash" as never })).rejects.toMatchObject({ code: "Unsupported" });
  expect(spawned).toHaveLength(1);
});

test("dynamicWorkflow block is preserved across held-process replacement and triggers replacement when changed", async () => {
  const c = control();
  const s1 = { name: "niwa", command: "niwa", args: [], env: {} };
  const s2 = { name: "extra", command: "extra", args: [], env: {} };
  const { session } = await c.start({
    prompt: promptFromText(""),
    cwd: dir,
    servers: [s1],
    blocks: { zcode: { dynamicWorkflow: true } },
  });
  expect(spawned).toHaveLength(1);
  // Replacing the process for a server change preserves dynamicWorkflow from the original launch.
  await c.resume(session, { servers: [s1, s2] });
  expect(spawned).toHaveLength(2);
  expect((await requestsOf("session/resume"))[0]).toMatchObject({
    dynamicWorkflowEnabled: true,
    dynamicWorkflowMode: "alwaysOn",
  });
  // Changing dynamicWorkflow mode on an idle held session replaces the process with the new mode.
  await c.resume(session, { blocks: { zcode: { dynamicWorkflow: "onDemand" } } });
  expect(spawned).toHaveLength(3);
  expect((await requestsOf("session/resume"))[1]).toMatchObject({
    dynamicWorkflowEnabled: true,
    dynamicWorkflowMode: "onDemand",
  });
});

test("allow-list includes ZCode-sanitized MCP tool names when server or tool names carry punctuation", async () => {
  const c = control();
  const dotted = { name: "my.srv", command: "mcp", args: [], env: {}, tools: ["a.b", "plain_tool"] };
  await c.start({ prompt: promptFromText(""), cwd: dir, servers: [dotted], tools: "niwa-only" });
  expect((await requestsOf("session/create"))[0]?.["toolAllowlist"]).toEqual([
    "mcp__my.srv__a.b",
    "mcp__my_srv__a_b",
    "mcp__my.srv__plain_tool",
    "mcp__my_srv__plain_tool",
  ]);
});

test("subagent events keep parent alive with subagent detail and tool name; compaction and tool events emit activity metadata", async () => {
  const childEvent = {
    eventId: "ev-sub-1",
    sessionId: "sess_subagent_agent_1",
    seq: 1,
    timestamp: Date.now(),
    type: "tool.updated",
    payload: { kind: "started", toolCallId: "c-sub", toolName: "Read", startedAt: 1 },
  };
  await writeFile(
    join(dir, "script.json"),
    JSON.stringify([
      { event: { type: "tool.updated", payload: { kind: "started", toolCallId: "c1", toolName: "Grep", startedAt: 1 } } },
      { event: { type: "part.upserted", payload: { part: { partId: "p-cmp", sessionId: "sess_fake-1", messageId: "m1", type: "compaction", auto: true } } } },
    ]),
  );
  const events = await signsOf(control(), "script");
  const toolCalls = events.flatMap((event) => (event.kind === "tool-call" ? [event] : []));
  expect(toolCalls.some((call) => call.detail === "tool.updated" && call.name === "Grep" && call.category === "search")).toBe(true);
  const activities = events.flatMap((event) => (event.kind === "activity" ? [event] : []));
  expect(activities.some((a) => a.detail === "compaction")).toBe(true);

  // Verify subagent event emitted on a separate sessionId does not complete the parent turn and carries tool.
  const subFake = join(dir, "zcode-sub");
  await writeFile(
    subFake,
    `#!/usr/bin/env bun
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  for (let i = buf.indexOf("\\n"); i !== -1; i = buf.indexOf("\\n")) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.method === "runtime/capabilities") out({ id: msg.id, result: {} });
    else if (msg.method === "session/create") out({ id: msg.id, result: { session: { sessionId: "sess_parent", mode: "edit" } } });
    else if (msg.method === "session/subscribe") out({ id: msg.id, result: {} });
    else if (msg.method === "session/send") {
      out({ id: msg.id, result: { accepted: true, sessionId: "sess_parent" } });
      out({ method: "session/event", params: { eventId: "e1", sessionId: "sess_parent", turnId: "t1", seq: 1, timestamp: 1, type: "turn.started", payload: { turnNumber: 1, input: msg.params.content, inputId: msg.params.inputId } } });
      out({ method: "session/event", params: ${JSON.stringify(childEvent)} });
      out({ method: "session/event", params: { eventId: "e2", sessionId: "sess_subagent_agent_1", turnId: "t-sub", seq: 2, timestamp: 2, type: "turn.completed", payload: { response: "sub done", tokenCount: 1, toolCallCount: 1, duration: 1, resultType: "success" } } });
      out({ method: "session/event", params: { eventId: "e3", sessionId: "sess_parent", turnId: "t1", seq: 3, timestamp: 3, type: "turn.completed", payload: { response: "parent done", tokenCount: 1, toolCallCount: 0, duration: 1, resultType: "success", inputId: msg.params.inputId } } });
    }
  }
});
`,
  );
  await chmod(subFake, 0o755);
  const subEvents = await signsOf(control({ binary: subFake }), "go");
  expect(subEvents.some((e) => e.kind === "activity" && e.detail === "subagent:tool.updated" && e.tool === "Read")).toBe(true);
  expect(subEvents.some((e) => e.kind === "activity" && e.detail === "subagent:turn.completed")).toBe(true);
  expect(subEvents.find((e) => e.kind === "turn-ended")).toMatchObject({ outcome: "completed", answer: "parent done" });
});

test("attachIdle attaches a confirmed-idle saved session in a fresh process and refuses live or busy sessions", async () => {
  const idleFake = join(dir, "zcode-idle");
  await writeFile(
    idleFake,
    `#!/usr/bin/env bun
const { existsSync } = await import("node:fs");
const dir = import.meta.dir;
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  for (let i = buf.indexOf("\\n"); i !== -1; i = buf.indexOf("\\n")) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.method === "runtime/capabilities") out({ id: msg.id, result: {} });
    else if (msg.method === "session/subscribe") out({ id: msg.id, result: {} });
    else if (msg.method === "session/resume") {
      const sid = msg.params.sessionId;
      if (existsSync(dir + "/attach-no-projection")) {
        out({ id: msg.id, result: { session: { sessionId: sid, mode: "edit" } } });
      } else if (existsSync(dir + "/attach-busy")) {
        out({ id: msg.id, result: { session: { sessionId: sid, mode: "edit" }, projection: { sessionId: sid, status: "running" }, runtime: { eventSeq: 1, stateRevision: 1, pendingRequestIds: [], activeTurnId: "t1" } } });
      } else {
        out({ id: msg.id, result: { session: { sessionId: sid, mode: "edit" }, projection: { sessionId: sid, status: "idle" }, runtime: { eventSeq: 2, stateRevision: 1, pendingRequestIds: [] } } });
      }
    }
  }
});
`,
  );
  await chmod(idleFake, 0o755);
  const id = sessionId(harnessId("zcode-fake"), "sess_saved");

  // Missing projection/runtime snapshot: refused as unconfirmed idle.
  await writeFile(join(dir, "attach-no-projection"), "");
  const c1 = control({ binary: idleFake });
  await expect(c1.attachIdle!(id, { cwd: dir })).rejects.toThrow("confirmed idle");
  expect(await c1.state(id)).toBe("unknown");
  await rm(join(dir, "attach-no-projection"));

  // Active turn in snapshot: refused as unconfirmed idle.
  await writeFile(join(dir, "attach-busy"), "");
  await expect(c1.attachIdle!(id, { cwd: dir })).rejects.toThrow("confirmed idle");
  expect(await c1.state(id)).toBe("unknown");
  await rm(join(dir, "attach-busy"));

  // Confirmed idle: attaches cleanly, then refuses a second attach while held.
  await c1.attachIdle!(id, { cwd: dir });
  expect(await c1.state(id)).toBe("idle");
  await expect(c1.attachIdle!(id, { cwd: dir })).rejects.toThrow("already has a process");
  await c1.dispose();

  // A crashed process entry (`ended === true`) does not block attachIdle recovery.
  const crashAndAttach = join(dir, "zcode-crash-attach");
  await writeFile(
    crashAndAttach,
    `#!/usr/bin/env bun
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  for (let i = buf.indexOf("\\n"); i !== -1; i = buf.indexOf("\\n")) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.method === "runtime/capabilities") out({ id: msg.id, result: {} });
    else if (msg.method === "session/create") out({ id: msg.id, result: { session: { sessionId: "sess_dead", mode: "edit" } } });
    else if (msg.method === "session/subscribe") out({ id: msg.id, result: {} });
    else if (msg.method === "session/send") process.exit(2);
    else if (msg.method === "session/resume") {
      out({ id: msg.id, result: { session: { sessionId: msg.params.sessionId, mode: "edit" }, projection: { sessionId: msg.params.sessionId, status: "idle" }, runtime: { eventSeq: 1, stateRevision: 1, pendingRequestIds: [] } } });
    }
  }
});
`,
  );
  await chmod(crashAndAttach, 0o755);
  const c2 = control({ binary: crashAndAttach });
  const { session: dead } = await c2.start({ prompt: promptFromText(""), cwd: dir });
  const closed = (async () => { for await (const _ of c2.life(dead)) { /* drain */ } })();
  await c2.send(dead, "crash").catch(() => {});
  await closed;
  expect(await c2.state(dead)).toBe("unknown");
  await c2.attachIdle!(dead, { cwd: dir });
  expect(await c2.state(dead)).toBe("idle");
  await c2.dispose();
});
