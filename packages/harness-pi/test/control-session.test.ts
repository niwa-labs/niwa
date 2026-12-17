// The pi control side against a scripted `pi --mode rpc`: how it holds the processes it starts, what
// it writes into them, and how it reads what a prompt became.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { InputNotSent, InputPossiblySent, Unavailable, Unsupported, promptFromText, sessionId } from "@niwa-labs/harness";
import type { HarnessId, LifeEvent, SessionId } from "@niwa-labs/harness";
import { PiControl, piExcludeToolFlags, piToolFlags, piToolsModeFlags } from "../src/control.ts";
import { PI_OPTIONS, PiSessionOptions, pi, piBlockOf, piKind } from "../src/index.ts";
import { PI_MCP_SERVERS_ENV, decodeServers } from "../src/mcp/index.ts";
import { eventually, tempDir } from "@niwa-labs/testing";
import { EVENT_FIXTURES } from "./wire-fixtures.ts";

/**
 * A scripted pi. It logs each spawn (`spawns.log`: pid, arguments, working directory and the
 * environment niwa gave it) and each prompt it reads (`prompts.log`). FAKE_PROMPT is what it does with
 * a prompt: `started` (the default) takes it and runs it to its end, `hold` takes it and never ends
 * the run, `handled` takes it as a command of an extension, `strange` answers with a disposition no
 * pi has, `busy` refuses a bare prompt as a working pi does and queues one that says how.
 * FAKE_FLOOD makes it write a line that never ends after it has named its session.
 */
const FAKE = `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
const dir = process.env.FAKE_DIR;
appendFileSync(dir + "/spawns.log", JSON.stringify({
  pid: process.pid,
  args: process.argv.slice(2),
  cwd: process.cwd(),
  session: process.env.NIWA_SESSION ?? null,
  instance: process.env.NIWA_PI_INSTANCE ?? null,
  servers: process.env.NIWA_PI_MCP_SERVERS ?? null,
}) + "\\n");
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const mode = process.env.FAKE_PROMPT ?? "started";
let held;
let released = 0;
const finish = (aborted = false) => {
  const end = ${JSON.stringify(EVENT_FIXTURES.agent_end)};
  const answer = end.messages.at(-1);
  answer.content[0].text = held;
  if (aborted) answer.stopReason = "aborted";
  held = undefined;
  send(end);
  send({ type: "agent_settled", aborted });
};
if (mode === "hold") setInterval(() => {
  if (held === undefined) return;
  let wanted;
  try { wanted = Number(readFileSync(dir + "/release", "utf8")); } catch { return; }
  if (released < wanted) {
    released += 1;
    finish();
  }
}, 10);
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let nl = buffer.indexOf("\\n"); nl !== -1; nl = buffer.indexOf("\\n")) {
    const frame = JSON.parse(buffer.slice(0, nl));
    buffer = buffer.slice(nl + 1);
    if (frame.type === "get_state") {
      send({ type: "response", id: frame.id, command: "get_state", success: true, data: { sessionId: process.env.FAKE_SESSION ?? "s1" } });
      if (process.env.FAKE_FLOOD) for (let i = 0; i < 65; i += 1) process.stdout.write("x".repeat(1024 * 1024));
    } else if (frame.type === "prompt") {
      appendFileSync(dir + "/prompts.log", JSON.stringify(frame) + "\\n");
      const answer = (disposition) => send({ type: "response", id: frame.id, command: "prompt", success: true, data: { disposition } });
      if (mode === "handled") answer("handled");
      else if (mode === "strange") answer("already processing");
      else if (mode === "busy") {
        if (frame.streamingBehavior === undefined) send({ type: "response", id: frame.id, command: "prompt", success: false, error: "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message." });
        else answer("queued");
      } else if (mode === "hold") {
        if (frame.streamingBehavior === undefined) {
          held = frame.message;
          send({ type: "agent_start" });
        }
        answer(frame.streamingBehavior === undefined ? "started" : "queued");
      } else {
        answer("started");
        send({ type: "agent_start" });
        const messages = process.env.FAKE_BIG_FRAME
          ? [{ role: "user", content: [{ type: "image", data: "A".repeat(20 * 1024 * 1024), mimeType: "image/png" }] }]
          : [];
        send({ type: "agent_end", messages, willRetry: false });
      }
    } else if (frame.type === "abort") {
      if (held !== undefined) finish(true);
      send({ type: "response", id: frame.id, command: "abort", success: true });
    } else if (frame.type === "compact") {
      appendFileSync(dir + "/compacts.log", JSON.stringify(frame) + "\\n");
      const summary = frame.customInstructions ? "Summary: " + frame.customInstructions : "Compacted context";
      const result = { summary, firstKeptEntryId: "e-1", tokensBefore: 12000, estimatedTokensAfter: 2400 };
      if (process.env.FAKE_COMPACT_EVENTS !== "0") {
        send({ type: "compaction_start", reason: "manual" });
        send({ type: "compaction_end", reason: "manual", result, aborted: false, willRetry: false });
      }
      send({ type: "response", id: frame.id, command: "compact", success: true, data: result });
    }
  }
});
`;

let dir: string;
const controls: PiControl[] = [];

beforeEach(async () => {
  dir = await tempDir("pi-session");
  await writeFile(join(dir, "pi"), FAKE);
  await chmod(join(dir, "pi"), 0o755);
  process.env.FAKE_DIR = dir;
});

afterEach(async () => {
  await Promise.all(controls.splice(0).map((control) => control.dispose()));
  for (const name of ["FAKE_DIR", "FAKE_PROMPT", "FAKE_SESSION", "FAKE_FLOOD", "FAKE_BIG_FRAME", "FAKE_COMPACT_EVENTS"]) delete process.env[name];
  await rm(dir, { recursive: true, force: true });
});

const HARNESS = "pi-fake";

function side(options: Partial<ConstructorParameters<typeof PiControl>[0]> = {}): PiControl {
  const control = new PiControl({ mode: "full", harness: HARNESS, binary: join(dir, "pi"), ...options });
  controls.push(control);
  return control;
}

const idOf = (native: string): SessionId => sessionId(HARNESS as HarnessId, native);

interface Spawn {
  readonly pid: number;
  readonly args: string[];
  readonly cwd: string;
  readonly session: string | null;
  readonly instance: string | null;
  readonly servers: string | null;
}

async function logged<T>(name: string): Promise<T[]> {
  const text = await readFile(join(dir, name), "utf8").catch(() => "");
  return text.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as T);
}

const spawns = (): Promise<Spawn[]> => logged<Spawn>("spawns.log");
const prompts = (): Promise<Array<{ message: string; streamingBehavior?: string }>> => logged("prompts.log");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function dies(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (!alive(pid)) return true;
    await Bun.sleep(50);
  }
  return false;
}

/** The file pi keeps a session of the working directory `cwd` in. */
async function sessionFile(native: string, cwd: string): Promise<void> {
  const project = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  await mkdir(join(dir, "sessions", project), { recursive: true });
  await writeFile(join(dir, "sessions", project, `2026-01-01_${native}.jsonl`), "");
}

// -- the tools ----------------------------------------------------------------

test("an allow-list reaches pi as exactly the names given, with its MCP tools switched off", () => {
  expect(piToolFlags(HARNESS as HarnessId, "start", ["read", "grep"])).toEqual(["--tools", "read,grep", "--no-mcp"]);
  expect(piToolFlags(HARNESS as HarnessId, "start", [])).toEqual(["--no-tools"]);
  expect(piToolsModeFlags(HARNESS as HarnessId, "start", "all")).toEqual([]);
  expect(piToolsModeFlags(HARNESS as HarnessId, "start", undefined)).toEqual([]);
});

const NIWA = { name: "niwa", command: "/bin/bun", args: ["/opt/niwa/bin/niwa.ts", "--home", "/h", "mcp"], env: { NIWA_ID: "tok", NIWA_VISIBLE: "task.create" } };

test("with niwa's server the modes name its tools, and pi's MCP stays on for them", () => {
  const flags = (tools: Parameters<typeof piToolsModeFlags>[2]) => piToolsModeFlags(HARNESS as HarnessId, "start", tools, [NIWA]);
  // niwa's tools alone: pi's built-in tools off, and the list holds the tools of niwa's server and no others.
  expect(flags("niwa-only")).toEqual(["--no-builtin-tools", "--tools", "mcp__niwa__*"]);
  // An allow-list names pi's own tools and the tools of niwa's server; `--no-mcp` would switch the server off.
  expect(flags({ allow: ["read", "grep"] })).toEqual(["--tools", "read,grep,mcp__niwa__*"]);
  expect(flags({ allow: [] })).toEqual(["--tools", "mcp__niwa__*"]);
  expect(flags("all")).toEqual([]);
  expect(flags(undefined)).toEqual([]);
  // A session of niwa's tools alone that is given no server has no tool at all.
  expect(piToolsModeFlags(HARNESS as HarnessId, "start", "niwa-only", [])).toEqual(["--no-tools"]);
});

test("codemode opt-in appends codemode alongside served MCP tools in niwa-only mode and leaves defaults unchanged", () => {
  const extra = { ...NIWA, name: "docs-mcp" };
  // Default / codemode: false keeps exact existing behavior.
  expect(piToolsModeFlags(HARNESS as HarnessId, "start", "niwa-only", [NIWA], { codemode: false })).toEqual([
    "--no-builtin-tools", "--tools", "mcp__niwa__*",
  ]);
  // codemode: true exposes codemode alongside served MCP patterns while keeping built-ins disabled.
  expect(piToolsModeFlags(HARNESS as HarnessId, "start", "niwa-only", [NIWA], { codemode: true })).toEqual([
    "--no-builtin-tools", "--tools", "mcp__niwa__*,codemode",
  ]);
  expect(piToolsModeFlags(HARNESS as HarnessId, "start", "niwa-only", [NIWA, extra], { codemode: true })).toEqual([
    "--no-builtin-tools", "--tools", "mcp__niwa__*,mcp__docs_mcp__*,codemode",
  ]);
  // Without any served MCP server, niwa-only still disables all tools even if codemode is true.
  expect(piToolsModeFlags(HARNESS as HarnessId, "start", "niwa-only", [], { codemode: true })).toEqual(["--no-tools"]);
  // Other tool modes remain unchanged when codemode is true.
  expect(piToolsModeFlags(HARNESS as HarnessId, "start", "all", [NIWA], { codemode: true })).toEqual([]);
  expect(piToolsModeFlags(HARNESS as HarnessId, "start", { allow: ["read"] }, [NIWA], { codemode: true })).toEqual([
    "--tools", "read,mcp__niwa__*",
  ]);
});

test("PiControl and piKind forward codemode opt-in to start and cold resume flags", async () => {
  await sessionFile("s1", dir);

  // Default (codemode omitted): no codemode in --tools.
  const plain = side({ cwd: dir, home: dir });
  const startedPlain = await plain.start({ prompt: promptFromText(""), servers: [NIWA], tools: "niwa-only", env: { NIWA_ID: "tok" } });
  await plain.stop(startedPlain.session);

  // PiControl with codemode: true adds codemode on start and cold resume.
  const enabled = side({ cwd: dir, home: dir, codemode: true });
  const startedEnabled = await enabled.start({ prompt: promptFromText(""), servers: [NIWA], tools: "niwa-only", env: { NIWA_ID: "tok" } });
  await enabled.stop(startedEnabled.session);
  await enabled.resume(idOf("s1"), { servers: [NIWA], tools: "niwa-only", env: { NIWA_ID: "tok" } });
  await enabled.stop(idOf("s1"));

  // piKind.bind / pi() forwards both top-level codemode and control.codemode.
  const topLevel = pi({ id: HARNESS, home: dir, codemode: true, control: { mode: "full", binary: join(dir, "pi"), cwd: dir } });
  const nested = piKind.bind({ id: HARNESS, home: dir, control: { mode: "full", binary: join(dir, "pi"), cwd: dir, codemode: true } });
  try {
    await topLevel.control!.start({ prompt: promptFromText(""), servers: [NIWA], tools: "niwa-only", env: { NIWA_ID: "tok" } });
    await nested.control!.start({ prompt: promptFromText(""), servers: [NIWA], tools: "niwa-only", env: { NIWA_ID: "tok" } });
  } finally {
    await topLevel.control!.dispose();
    await nested.control!.dispose();
  }

  const all = await spawns();
  expect(all).toHaveLength(5);
  expect(all[0]!.args).toEqual(expect.arrayContaining(["--no-builtin-tools", "--tools", "mcp__niwa__*"]));
  expect(all[0]!.args).not.toContain("mcp__niwa__*,codemode");
  for (const spawn of all.slice(1)) {
    expect(spawn.args).toEqual(expect.arrayContaining(["--no-builtin-tools", "--tools", "mcp__niwa__*,codemode"]));
  }
});

test("PI_OPTIONS: per-session blocks.pi.codemode overrides default, remembers on cold resume, and refuses warm change", async () => {
  expect(piKind.options).toBe(PI_OPTIONS);
  expect(PI_OPTIONS.block).toBe("pi");
  expect(PiSessionOptions.safeParse({ codemode: true }).success).toBe(true);
  expect(PiSessionOptions.safeParse({ codemode: false }).success).toBe(true);
  expect(PiSessionOptions.safeParse({}).success).toBe(true);
  expect(PiSessionOptions.safeParse({ unknownFlag: true }).success).toBe(false);
  expect(piBlockOf({ pi: { codemode: true } })).toEqual({ codemode: true });
  expect(piBlockOf(undefined)).toBeUndefined();

  await sessionFile("s1", dir);

  // Start with blocks.pi.codemode: true on a default-false control side.
  const control = side({ cwd: dir, home: dir });
  const { session } = await control.start({
    prompt: promptFromText(""),
    servers: [NIWA],
    tools: "niwa-only",
    blocks: { pi: { codemode: true } },
    env: { NIWA_ID: "tok" },
  });

  // Warm resume with matching codemode or empty block is allowed; changing codemode live is refused.
  await control.resume(session, { blocks: { pi: {} } });
  await control.resume(session, { blocks: { pi: { codemode: true } } });
  await expect(control.resume(session, { blocks: { pi: { codemode: false } } })).rejects.toBeInstanceOf(Unsupported);

  // Cold resume with omitted blocks remembers codemode: true.
  await control.stop(session);
  await control.resume(session, { cwd: dir, servers: [NIWA], tools: "niwa-only", env: { NIWA_ID: "tok" } });

  // Cold resume with explicit blocks.pi.codemode: false disables codemode and refuses warm re-enabling.
  await control.stop(session);
  await control.resume(session, {
    cwd: dir,
    servers: [NIWA],
    tools: "niwa-only",
    blocks: { pi: { codemode: false } },
    env: { NIWA_ID: "tok" },
  });
  await control.resume(session, { blocks: { pi: { codemode: false } } });
  await expect(control.resume(session, { blocks: { pi: { codemode: true } } })).rejects.toBeInstanceOf(Unsupported);
  await control.stop(session);

  // Instance-level codemode: true can be disabled per session via blocks.pi.codemode: false.
  const defaultOn = side({ cwd: dir, home: dir, codemode: true });
  await defaultOn.start({
    prompt: promptFromText(""),
    servers: [NIWA],
    tools: "niwa-only",
    blocks: { pi: { codemode: false } },
    env: { NIWA_ID: "tok" },
  });

  const all = await spawns();
  expect(all).toHaveLength(4);
  expect(all[0]!.args).toEqual(expect.arrayContaining(["--no-builtin-tools", "--tools", "mcp__niwa__*,codemode"]));
  expect(all[1]!.args).toEqual(expect.arrayContaining(["--no-builtin-tools", "--tools", "mcp__niwa__*,codemode"]));
  expect(all[2]!.args).toEqual(expect.arrayContaining(["--no-builtin-tools", "--tools", "mcp__niwa__*"]));
  expect(all[2]!.args).not.toContain("mcp__niwa__*,codemode");
  expect(all[3]!.args).toEqual(expect.arrayContaining(["--no-builtin-tools", "--tools", "mcp__niwa__*"]));
  expect(all[3]!.args).not.toContain("mcp__niwa__*,codemode");
});

test("a name pi would read as a pattern is refused before a process is started", async () => {
  const pi = side();
  const patterns = ["*", "re*", "+read", "-write", "read,bash", "read bash", "mcp__radius__x", "", " read"];
  for (const name of patterns) {
    const refusal = await pi.start({ prompt: promptFromText("go"), tools: { allow: [name] } }).catch((error: unknown) => error);
    expect(refusal, name).toBeInstanceOf(Unsupported);
    expect(String(refusal)).toContain("start");
  }
  expect(await spawns()).toEqual([]);
});

// -- the tools of niwa ------------------------------------------------------------

test("a session given niwa's server is started with the extension that registers it, and told the servers", async () => {
  const pi = side();
  await pi.start({ prompt: promptFromText(""), servers: [NIWA], tools: "niwa-only", env: { NIWA_ID: "tok" } });
  const [spawn] = await spawns();
  const args = spawn!.args;
  const at = args.indexOf("--extension");
  expect(at).toBeGreaterThan(-1);
  expect(args[at + 1]!.endsWith("/src/mcp/extension.ts")).toBe(true);
  expect(args.slice(args.indexOf("--no-builtin-tools"))).toEqual(expect.arrayContaining(["--no-builtin-tools", "--tools", "mcp__niwa__*"]));
  expect(args).not.toContain("--no-mcp");
  // The servers reach the extension through the environment, with `--catalog direct` for niwa.
  expect(decodeServers(spawn!.servers!)).toEqual([{ ...NIWA, args: [...NIWA.args, "--catalog", "direct"] }]);
});

test("a session given no server is not given the extension, nor the servers", async () => {
  const pi = side();
  await pi.start({ prompt: promptFromText("") });
  const [spawn] = await spawns();
  expect(spawn!.args).not.toContain("--extension");
  expect(spawn!.servers).toBeNull();
  expect(PI_MCP_SERVERS_ENV in process.env).toBe(false);
});

test("a session resumed from its file is given the extension and the servers again", async () => {
  await sessionFile("s1", dir);
  const pi = side({ cwd: dir, home: dir });
  await pi.resume(idOf("s1"), { servers: [NIWA], tools: { allow: ["read"] } });
  const [spawn] = await spawns();
  expect(spawn!.args).toContain("--session");
  expect(spawn!.args).toContain("--extension");
  expect(spawn!.args).toEqual(expect.arrayContaining(["--tools", "read,mcp__niwa__*"]));
  expect(decodeServers(spawn!.servers!)).toEqual([{ ...NIWA, args: [...NIWA.args, "--catalog", "direct"] }]);
});

test("a process that is held cannot be given servers by a resume: they are fixed when it starts", async () => {
  const pi = side();
  const { session } = await pi.start({ prompt: promptFromText("") });
  const refusal = await pi.resume(session, { servers: [NIWA] }).catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(Unsupported);
  expect(await spawns()).toHaveLength(1);
});

test("what pi would not give a session as niwa asked is refused before a process is started", async () => {
  const pi = side();
  const start = (options: object) => pi.start({ prompt: promptFromText("go"), ...options }).catch((error: unknown) => error);
  // Niwa actions that no server brings.
  expect(await start({ visible: { actions: ["task.create"], disabledTools: [] } })).toBeInstanceOf(Unsupported);
  // A disabled tool name pi would read as a pattern or blank.
  for (const bad of ["*", "ba*", "bash,write", "bash write", "", " bash"]) {
    expect(await start({ visible: { actions: [], disabledTools: [bad] } }), bad).toBeInstanceOf(Unsupported);
  }
  // A server pi would read in another way than niwa wrote it.
  for (const server of [
    { ...NIWA, name: "ni wa" },
    { ...NIWA, args: ["~/bin/niwa.ts"] },
    { ...NIWA, command: "~/bin/bun" },
    { ...NIWA, env: { NIWA_ID: "${HOME}" } },
    { ...NIWA, env: { NIWA_ID: "!echo hi" } },
  ]) {
    expect(await start({ servers: [server] }), JSON.stringify(server)).toBeInstanceOf(Unsupported);
  }
  // Two names that are one server to pi.
  expect(await start({ servers: [{ ...NIWA, name: "a-b" }, { ...NIWA, name: "a_b" }] })).toBeInstanceOf(Unsupported);
  const resumed = await pi.resume(idOf("s1"), { servers: [{ ...NIWA, name: "ni wa" }] }).catch((error: unknown) => error);
  expect(resumed).toBeInstanceOf(Unsupported);
  expect(await spawns()).toEqual([]);
});

// -- what a prompt became ------------------------------------------------------

test("an answer that is no refusal is never read as one: the prompt is written once, and it may have been taken", async () => {
  process.env.FAKE_PROMPT = "strange";
  const pi = side({ callTimeoutMs: 2_000 });
  const { session } = await pi.start({ prompt: promptFromText("") });
  const failure = await pi.send(session, "go").catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(InputPossiblySent);
  expect(await prompts()).toHaveLength(1);
});

test("a prompt pi refuses because it is working is retried once for an explicit steer", async () => {
  process.env.FAKE_PROMPT = "busy";
  const pi = side({ callTimeoutMs: 2_000 });
  const { session } = await pi.start({ prompt: promptFromText("") });
  // The side has not seen a run: pi refuses the bare prompt, and the retry steers into the turn.
  const receipt = await pi.send(session, "now", { into: "turn" });
  expect(receipt).toMatchObject({ status: "delivered" });
  expect((await prompts()).map((prompt) => prompt.streamingBehavior)).toEqual([undefined, "steer"]);

  await expect(pi.send(session, "later")).rejects.toBeInstanceOf(InputNotSent);
  expect((await prompts()).map((prompt) => prompt.streamingBehavior)).toEqual([undefined, "steer", undefined]);
});

test("queued Pi prompts keep their reserved turns through completion and interrupt", async () => {
  process.env.FAKE_PROMPT = "hold";
  const pi = side();
  const { session } = await pi.start({ prompt: promptFromText("") });
  const signs: LifeEvent[] = [];
  const reading = (async () => {
    for await (const event of pi.life(session)) signs.push(event);
  })();
  const release = (count: number) => writeFile(join(dir, "release"), String(count));
  const ended = (turn: number) => signs.find(event => event.kind === "turn-ended" && event.turn === turn);
  expect(await pi.send(session, "first")).toMatchObject({ status: "started", turn: 1 });
  const [second, third] = await Promise.all([pi.send(session, "second"), pi.send(session, "third")]);
  expect(second).toMatchObject({ status: "queued", turn: 2 });
  expect(third).toMatchObject({ status: "queued", turn: 3 });
  expect(await prompts()).toEqual([expect.objectContaining({ message: "first" })]);
  await release(3);
  await eventually(() => ended(3) !== undefined);
  expect(ended(2)).toMatchObject({ answer: "second", outcome: "completed" });
  expect(ended(3)).toMatchObject({ answer: "third", outcome: "completed" });
  expect((await prompts()).map(prompt => prompt.streamingBehavior)).toEqual([undefined, undefined, undefined]);

  expect(await pi.send(session, "running")).toMatchObject({ status: "started", turn: 4 });
  expect(await pi.send(session, "discard this")).toMatchObject({ status: "queued", turn: 5 });
  await pi.interrupt(session);
  await eventually(() => signs.some(event => event.kind === "turn-discarded" && event.turn === 5));
  expect(await pi.send(session, "after abort")).toMatchObject({ status: "started", turn: 6 });
  await release(4);
  await eventually(() => ended(6) !== undefined);
  expect(ended(6)).toMatchObject({ answer: "after abort", outcome: "completed" });
  expect((await prompts()).map(prompt => prompt.message)).toEqual(["first", "second", "third", "running", "after abort"]);
  await pi.dispose();
  await reading;
});

test("a message an extension handled starts no turn and is receipted as handled with no turn named", async () => {
  process.env.FAKE_PROMPT = "handled";
  const pi = side({ callTimeoutMs: 2_000 });
  const { session, first } = await pi.start({ prompt: promptFromText("/command") });
  expect(first).toMatchObject({ status: "handled" });
  expect(first?.turn).toBeUndefined();
  const receipt = await pi.send(session, "/command again");
  expect(receipt.status).toBe("handled");
  expect(receipt.turn).toBeUndefined();
  expect(await pi.state(session)).toBe("idle");
});

test("a resume whose prompt an extension handled returns at once and leaves the process running", async () => {
  process.env.FAKE_PROMPT = "handled";
  await sessionFile("s1", dir);
  const pi = side({ cwd: dir, home: dir, turnTimeoutMs: 1_500, callTimeoutMs: 2_000 });
  const began = Date.now();
  await pi.resume(idOf("s1"), { prompt: promptFromText("/command") });
  expect(Date.now() - began).toBeLessThan(1_000);
  expect(await pi.state(idOf("s1"))).toBe("idle");
  expect(alive((await spawns())[0]!.pid)).toBe(true);
});

test("a resume with a prompt returns before its turn ends: a turn that never ends does not block it", async () => {
  process.env.FAKE_PROMPT = "hold";
  await sessionFile("s1", dir);
  const pi = side({ cwd: dir, home: dir, turnTimeoutMs: 1_000, callTimeoutMs: 2_000 });

  // A session opened again by its file: the prompt becomes its turn, and that turn never ends.
  await pi.resume(idOf("s1"), { prompt: promptFromText("go") });
  expect(await pi.state(idOf("s1"))).toBe("running");
  expect((await prompts()).map((prompt) => prompt.message)).toEqual(["go"]);
  // The session takes messages at once: they wait behind the turn that runs.
  expect(await pi.send(idOf("s1"), "two")).toMatchObject({ status: "queued", turn: 2 });

  // The same for a session this side already holds: its resume is not held up by the turn either.
  process.env.FAKE_SESSION = "s2";
  const { session } = await pi.start({ prompt: promptFromText(""), cwd: dir });
  await pi.resume(session, { prompt: promptFromText("warm") });
  expect(await pi.state(session)).toBe("running");
  expect((await prompts()).map((prompt) => prompt.message)).toEqual(["go", "warm"]);
});

// -- the processes --------------------------------------------------------------

test("a cold resume looks for the file where the caller says the session was started", async () => {
  const elsewhere = join(dir, "elsewhere");
  await mkdir(elsewhere, { recursive: true });
  await sessionFile("s1", elsewhere);
  const pi = side({ cwd: dir, home: dir });
  await pi.resume(idOf("s1"), { cwd: elsewhere });
  const [spawn] = await spawns();
  expect(spawn?.args).toContain("--session");
  expect(await pi.state(idOf("s1"))).toBe("idle");
  // Without the directory it was started in, the file is not where the side looks.
  const lost = await side({ cwd: dir, home: dir }).resume(idOf("s1")).catch((error: unknown) => error);
  expect(lost).toBeInstanceOf(Unavailable);
});

test("two resumes of one session at once share one process", async () => {
  await sessionFile("s1", dir);
  const pi = side({ cwd: dir, home: dir });
  await Promise.all([pi.resume(idOf("s1")), pi.resume(idOf("s1")), pi.resume(idOf("s1"))]);
  expect(await spawns()).toHaveLength(1);
  expect(await pi.state(idOf("s1"))).toBe("idle");
});

test("a resume that finds pi on another session than the one asked for does not take the id of a live one", async () => {
  process.env.FAKE_SESSION = "s2";
  const pi = side({ cwd: dir, home: dir });
  const { session } = await pi.start({ prompt: promptFromText("") });
  expect(session.native).toBe("s2" as typeof session.native);
  await sessionFile("s1", dir);
  const refused = await pi.resume(idOf("s1")).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(Unavailable);
  // The live session of that id is still the one that is held, and still answers.
  expect(await pi.state(session)).toBe("idle");
  await pi.send(session, "still here");
  expect(await prompts()).toHaveLength(1);
});

test("a dispose while a process is being started leaves no process behind", async () => {
  const pi = side();
  const starting = pi.start({ prompt: promptFromText("go") }).catch((error: unknown) => error);
  await pi.dispose();
  expect(await starting).toBeInstanceOf(Unavailable);
  // A process that began to run before it was stopped is gone; one that was stopped first never ran.
  await Bun.sleep(500);
  for (const spawn of await spawns()) expect(await dies(spawn.pid)).toBe(true);
});

test("a disposed side resumes nothing", async () => {
  await sessionFile("s1", dir);
  const pi = side({ cwd: dir, home: dir });
  await pi.dispose();
  const refused = await pi.resume(idOf("s1")).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(Unavailable);
  expect(await spawns()).toEqual([]);
});

test("every process is told it is niwa's, and which installation it belongs to, when started and when resumed", async () => {
  await sessionFile("s1", dir);
  const pi = side({ cwd: dir, home: dir });
  const { session } = await pi.start({ prompt: promptFromText("") });
  await pi.stop(session);
  await pi.resume(idOf("s1"));
  const [started, resumed] = await spawns();
  expect(started).toMatchObject({ session: "1", instance: HARNESS });
  expect(resumed).toMatchObject({ session: "1", instance: HARNESS });
});

test("an agent_end wire line larger than 16 MiB settles without severing the session", async () => {
  process.env.FAKE_BIG_FRAME = "1";
  const pi = side();
  const { session } = await pi.start({ prompt: promptFromText("") });
  const ended = new Promise<void>((resolve, reject) => {
    void (async () => {
      for await (const event of pi.life(session)) {
        if (event.kind === "turn-ended") {
          resolve();
          return;
        }
      }
      reject(new Error("life stream ended before turn-ended"));
    })();
  });
  await pi.send(session, "inspect screenshots");
  await ended;
  expect(await pi.state(session)).toBe("idle");
});

test("a line of the wire that never ends loses the session and ends its process", async () => {
  process.env.FAKE_FLOOD = "1";
  const pi = side({ stopGraceMs: 500 });
  const { session } = await pi.start({ prompt: promptFromText("") });
  const [spawn] = await spawns();
  await eventually(async () => (await pi.state(session)) === "unknown");
  expect(await dies(spawn!.pid)).toBe(true);
  // The session is lost, and a send says so before anything is written.
  await expect(pi.send(session, "go")).rejects.toBeInstanceOf(InputNotSent);
}, 20_000);

test("the life of a session that sent a line without end is over", async () => {
  process.env.FAKE_FLOOD = "1";
  const pi = side({ stopGraceMs: 500 });
  const { session } = await pi.start({ prompt: promptFromText("") });
  const events: LifeEvent[] = [];
  for await (const event of pi.life(session)) events.push(event);
  expect(events.filter((event) => event.kind === "turn-started")).toEqual([]);
}, 20_000);

test("closing one idle session stops its process and leaves the other session's alone", async () => {
  const pi = side();
  process.env.FAKE_SESSION = "s1";
  const first = await pi.start({ prompt: promptFromText("") });
  process.env.FAKE_SESSION = "s2";
  const second = await pi.start({ prompt: promptFromText("") });
  const [one, two] = await spawns();
  expect(one && two).toBeTruthy();
  // The contract's release, as the host calls it on a session that is ended.
  await pi.close(first.session);
  expect(await dies(one!.pid)).toBe(true);
  expect(alive(two!.pid)).toBe(true);
  expect(await pi.state(first.session)).toBe("unknown");
  expect(await pi.state(second.session)).toBe("idle");
});

// -- contextChannels, systemAppend, disabledTools, cold resume, process group --

test("contextChannels declares turnContext, emptyStart, and native systemAppend on start and coldResume", () => {
  const pi = side();
  expect(pi.contextChannels).toEqual({
    turnContext: true,
    emptyStart: true,
    systemAppend: { start: true, coldResume: true },
  });
});

test("systemAppend is passed via --append-system-prompt on start and cold resume, refused live, and cleared when undefined", async () => {
  await sessionFile("s1", dir);
  const pi = side({ cwd: dir, home: dir });
  const { session } = await pi.start({ prompt: promptFromText(""), systemAppend: "Trusted host context" });
  expect((await spawns())[0]!.args).toEqual(["--mode", "rpc", "--append-system-prompt", "Trusted host context"]);

  // Live resume refuses setting or clearing systemAppend on a running process.
  await expect(pi.resume(session, { systemAppend: "Changed live" })).rejects.toBeInstanceOf(Unsupported);
  await expect(pi.resume(session, { systemAppend: undefined })).rejects.toBeInstanceOf(Unsupported);
  expect(await spawns()).toHaveLength(1);

  // Cold resume with omitted systemAppend keeps the remembered value.
  await pi.stop(session);
  await pi.resume(session, { cwd: dir });
  expect((await spawns())[1]!.args).toEqual(["--mode", "rpc", "--session", join(dir, "sessions", `--${dir.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`, "2026-01-01_s1.jsonl"), "--append-system-prompt", "Trusted host context"]);

  // Cold resume with explicit { systemAppend: undefined } clears it.
  await pi.stop(session);
  await pi.resume(session, { cwd: dir, systemAppend: undefined });
  expect((await spawns())[2]!.args).not.toContain("--append-system-prompt");

  // Subsequent cold resume with omitted systemAppend stays cleared.
  await pi.stop(session);
  await pi.resume(session, { cwd: dir });
  expect((await spawns())[3]!.args).not.toContain("--append-system-prompt");

  // Cold resume with a fresh systemAppend applies the new instructions.
  await pi.stop(session);
  await pi.resume(session, { cwd: dir, systemAppend: "Updated instructions" });
  expect((await spawns())[4]!.args).toEqual(expect.arrayContaining(["--append-system-prompt", "Updated instructions"]));
});

test("systemAppend that matches an existing file path in cwd is guarded so pi treats it as literal text", async () => {
  await writeFile(join(dir, "README.md"), "secret file contents");
  const pi = side({ cwd: dir, home: dir });
  await pi.start({ prompt: promptFromText(""), cwd: dir, systemAppend: "README.md" });
  const [spawn] = await spawns();
  const at = spawn!.args.indexOf("--append-system-prompt");
  expect(at).toBeGreaterThan(-1);
  // Trailing newline makes pi's existsSync check return false while preserving the literal text.
  expect(spawn!.args[at + 1]).toBe("README.md\n");
});

test("disabledTools passes --exclude-tools on start and cold resume, refuses live changes, and clears when empty", async () => {
  expect(piExcludeToolFlags(HARNESS as HarnessId, "start", [])).toEqual([]);
  expect(piExcludeToolFlags(HARNESS as HarnessId, "start", ["bash", "bash", "mcp__probe__ping"])).toEqual([
    "--exclude-tools",
    "bash,mcp__probe__ping",
  ]);

  await sessionFile("s1", dir);
  const pi = side({ cwd: dir, home: dir });
  const { session } = await pi.start({
    prompt: promptFromText(""),
    visible: { actions: [], disabledTools: ["bash", "write"] },
  });
  expect((await spawns())[0]!.args).toEqual(["--mode", "rpc", "--exclude-tools", "bash,write"]);

  // Live resume cannot alter disabledTools on a running process.
  await expect(pi.resume(session, { visible: { actions: [], disabledTools: ["edit"] } })).rejects.toBeInstanceOf(Unsupported);

  // Cold resume preserves disabledTools when visible is omitted.
  await pi.stop(session);
  await pi.resume(session, { cwd: dir });
  expect((await spawns())[1]!.args).toEqual(expect.arrayContaining(["--exclude-tools", "bash,write"]));

  // Cold resume with empty disabledTools clears --exclude-tools.
  await pi.stop(session);
  await pi.resume(session, { cwd: dir, visible: { actions: [], disabledTools: [] } });
  expect((await spawns())[2]!.args).not.toContain("--exclude-tools");
});

test("cold resume preserves session effort, tools mode, and cwd when omitted", async () => {
  const elsewhere = join(dir, "project");
  await mkdir(elsewhere, { recursive: true });
  await sessionFile("s1", elsewhere);
  const pi = side({ cwd: dir, home: dir });
  const { session } = await pi.start({
    prompt: promptFromText(""),
    cwd: elsewhere,
    effort: "xhigh",
    tools: { allow: ["read", "grep"] },
  });
  const [started] = await spawns();
  expect(started!.args).toEqual(["--mode", "rpc", "--thinking", "xhigh", "--tools", "read,grep", "--no-mcp"]);

  await pi.stop(session);
  await pi.resume(session);
  const resumed = (await spawns())[1]!;
  expect(resumed.cwd).toBe(started!.cwd);
  expect(resumed.args).toEqual(expect.arrayContaining(["--thinking", "xhigh", "--tools", "read,grep", "--no-mcp"]));
});

test("stopping a session terminates descendant processes in its process group", async () => {
  const childPidFile = join(dir, "descendant.pid");
  const script = `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
const child = Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let nl = buffer.indexOf("\\n"); nl !== -1; nl = buffer.indexOf("\\n")) {
    const frame = JSON.parse(buffer.slice(0, nl));
    buffer = buffer.slice(nl + 1);
    if (frame.type === "get_state") {
      process.stdout.write(JSON.stringify({ type: "response", id: frame.id, command: "get_state", success: true, data: { sessionId: "s-pg" } }) + "\\n");
    }
  }
});
`;
  const wrapper = join(dir, "pi-pg");
  await writeFile(wrapper, script);
  await chmod(wrapper, 0o755);
  const pi = side({ binary: wrapper, stopGraceMs: 500 });
  const { session } = await pi.start({ prompt: promptFromText("") });
  const descendantPid = Number(await readFile(childPidFile, "utf8"));
  expect(alive(descendantPid)).toBe(true);
  await pi.close(session);
  expect(await dies(descendantPid)).toBe(true);
});

test("cold resume finds session files written under the canonical realpath of a symlinked cwd", async () => {
  const realDir = join(dir, "real-project");
  const linkDir = join(dir, "link-project");
  await mkdir(realDir, { recursive: true });
  await symlink(realDir, linkDir);
  const canonical = await realpath(realDir);
  await sessionFile("s1", canonical);
  const pi = side({ cwd: dir, home: dir });
  await pi.resume(idOf("s1"), { cwd: linkDir });
  expect(await pi.state(idOf("s1"))).toBe("idle");
});

test("compact sends RPC compact with customInstructions, emits compaction life event, and refuses while busy", async () => {
  const pi = side({ cwd: dir, home: dir });
  const { session } = await pi.start({ prompt: promptFromText("") });
  const events: LifeEvent[] = [];
  const watching = (async () => {
    for await (const event of pi.life(session)) {
      events.push(event);
    }
  })();

  const result = await pi.compact(session, { customInstructions: "Keep user preferences" });
  expect(result).toEqual({
    summary: "Summary: Keep user preferences",
    tokensBefore: 12000,
    tokensAfter: 2400,
  });
  await eventually(() => events.some((e) => e.kind === "compaction"));
  const compactEvent = events.find((e) => e.kind === "compaction");
  expect(compactEvent).toMatchObject({
    kind: "compaction",
    trigger: "manual",
    summary: "Summary: Keep user preferences",
    tokensBefore: 12000,
    tokensAfter: 2400,
  });

  const logged = (await readFile(join(dir, "compacts.log"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { type: string; customInstructions?: string });
  expect(logged).toHaveLength(1);
  expect(logged[0]).toMatchObject({ type: "compact", customInstructions: "Keep user preferences" });

  await pi.close(session);
  await watching;

  process.env.FAKE_PROMPT = "hold";
  const busyPi = side({ cwd: dir, home: dir });
  const started = await busyPi.start({ prompt: promptFromText("still thinking") });
  await eventually(async () => (await busyPi.state(started.session)) === "running");
  await expect(busyPi.compact(started.session)).rejects.toBeInstanceOf(Unavailable);
  await busyPi.close(started.session);
});
