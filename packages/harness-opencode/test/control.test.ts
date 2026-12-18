// Unit tests for OpenCode's native ACP control side against the fake stdio ACP fixture.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import { optionOfFlavor } from "@niwa-labs/core";
import {
  InputNotSent,
  Unavailable,
  Unsupported,
  harnessId,
  promptFromText,
  sessionId,
} from "@niwa-labs/harness";
import type { LifeEvent, ReverseHandler } from "@niwa-labs/harness";
import { LIVE_PROCESS_REFUSAL, realPlace } from "@niwa-labs/sandbox";
import { tempDir, unconfined } from "@niwa-labs/testing";

import { opencodeControl } from "../src/control.ts";
import type { OpenCodeControlOptions, OpenCodeSessionControl } from "../src/control.ts";

const FAKE_ACP = fileURLToPath(new URL("./fixtures/fake-opencode-acp.ts", import.meta.url));
const HARNESS = harnessId("opencode-acp-test");
const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";

let root = "";
let home = "";
let work = "";
let logPath = "";
let statePath = "";
const controls: OpenCodeSessionControl[] = [];

beforeEach(async () => {
  root = await tempDir("opencode-control");
  home = join(root, "opencode");
  work = join(root, "work");
  logPath = join(root, "rpc.jsonl");
  statePath = join(root, "state.json");
  await mkdir(home, { recursive: true });
  await mkdir(work, { recursive: true });
});

afterEach(async () => {
  for (const control of controls.splice(0)) {
    await control.dispose();
  }
  await rm(root, { recursive: true, force: true });
});

function makeControl(overrides: Partial<OpenCodeControlOptions> = {}): OpenCodeSessionControl {
  const control = opencodeControl({
    harness: HARNESS,
    program: [process.execPath, FAKE_ACP, "acp"],
    home,
    stopGraceMs: 300,
    ...overrides,
    env: {
      FAKE_OPENCODE_LOG: logPath,
      FAKE_STATE_FILE: statePath,
      ...overrides.env,
    },
  });
  controls.push(control);
  return control;
}

async function readLog(): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(logPath, "utf8");
  return raw
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function collectUntilTurnEnd(
  control: OpenCodeSessionControl,
  id: ReturnType<typeof sessionId>,
  turn = 1,
): Promise<LifeEvent[]> {
  const events: LifeEvent[] = [];
  for await (const event of control.life(id)) {
    events.push(event);
    if (event.kind === "turn-ended" && event.turn === turn) break;
  }
  return events;
}

test("start, send, queued turn, model+effort selection, and close over stdio ACP", async () => {
  const control = makeControl();
  const named: string[] = [];

  const started = await control.start({
    cwd: work,
    mode: "full",
    model: "openai/gpt-5",
    effort: "high",
    servers: [{ name: "niwa", command: "/bin/niwa", args: ["mcp"], env: { NIWA_ID: "test" } }],
    prompt: promptFromText("THINK"),
    named: (id) => {
      named.push(id.native);
    },
  });

  expect(started.mode).toBe("full");
  expect(started.first?.status).toBe("started");
  expect(started.first?.turn).toBe(1);
  expect(named).toEqual([started.session.native]);

  const firstEvents = await collectUntilTurnEnd(control, started.session, 1);
  expect(firstEvents.some((e) => e.kind === "model" && e.model === "openai/gpt-5")).toBe(true);
  expect(firstEvents.some((e) => e.kind === "turn-started" && e.turn === 1)).toBe(true);
  expect(firstEvents.some((e) => e.kind === "activity" && e.detail === "OpenCode reasoning")).toBe(true);
  expect(firstEvents.find((e) => e.kind === "turn-ended")).toMatchObject({
    kind: "turn-ended",
    turn: 1,
    outcome: "completed",
    answer: "thoughtful answer",
  });
  expect(await control.state(started.session)).toBe("idle");

  // Send a slow turn and queue a second turn behind it, watching life events before interrupting.
  const watched: LifeEvent[] = [];
  const watching = (async () => {
    for await (const event of control.life(started.session)) {
      watched.push(event);
      if (event.kind === "turn-ended" && event.turn === 3) break;
    }
  })();

  const slow = await control.send(started.session, "SLOW");
  expect(slow.status).toBe("started");
  expect(slow.turn).toBe(2);
  expect(await control.state(started.session)).toBe("running");

  const queued = await control.send(started.session, "after slow");
  expect(queued.status).toBe("queued");
  expect(queued.turn).toBe(3);

  await expect(control.send(started.session, "steer", { into: "turn" })).rejects.toBeInstanceOf(Unsupported);

  await control.interrupt(started.session);
  await watching;
  const turn2End = watched.find((e) => e.kind === "turn-ended" && e.turn === 2);
  const turn3End = watched.find((e) => e.kind === "turn-ended" && e.turn === 3);
  expect(turn2End).toMatchObject({ kind: "turn-ended", turn: 2, outcome: "failed" });
  expect(turn3End).toMatchObject({ kind: "turn-ended", turn: 3, outcome: "completed", answer: "echo:after slow" });
  expect(await control.state(started.session)).toBe("idle");

  await control.close(started.session);
  expect(await control.state(started.session)).toBe("unknown");

  const entries = await readLog();
  const boot = entries.find((e) => e["event"] === "boot");
  expect(boot?.["argv"]).toEqual(["acp", "--cwd", realPlace(work)]);
  expect((boot?.["env"] as Record<string, string>)["OPENCODE_PERMISSION"]).toBe('{"*":"allow"}');
  const sessionNew = entries.find((e) => e["event"] === "rpc" && e["method"] === "session/new");
  expect((sessionNew?.["params"] as Record<string, unknown>)["mcpServers"]).toEqual([
    { name: "niwa", command: "/bin/niwa", args: ["mcp"], env: [{ name: "NIWA_ID", value: "test" }] },
  ]);
  const configCalls = entries
    .filter((e) => e["event"] === "rpc" && e["method"] === "session/set_config_option")
    .map((e) => e["params"]);
  expect(configCalls).toEqual([
    { sessionId: started.session.native, configId: "model", value: "openai/gpt-5" },
    { sessionId: started.session.native, configId: "effort", value: "high" },
  ]);
  expect(entries.some((e) => e["event"] === "rpc" && e["method"] === "session/close")).toBe(true);
});

test("empty start, tool-call/tool-result, plan checklist, usage, and config_option_update model switch", async () => {
  const control = makeControl();
  const { session, first } = await control.start({ cwd: work, prompt: promptFromText("") });
  expect(first).toBeUndefined();
  expect(await control.state(session)).toBe("idle");

  await control.send(session, "TOOL");
  const toolEvents = await collectUntilTurnEnd(control, session, 1);
  expect(toolEvents.find((e) => e.kind === "tool-call")).toMatchObject({
    kind: "tool-call",
    callId: "call_1",
    name: "bash",
    category: "shell",
    target: "echo hi",
  });
  expect(toolEvents.find((e) => e.kind === "tool-result")).toMatchObject({
    kind: "tool-result",
    callId: "call_1",
    name: "bash",
    ok: true,
    output: { stdout: "hi\n" },
  });

  await control.send(session, "PLAN");
  const planEvents = await collectUntilTurnEnd(control, session, 2);
  expect(planEvents.find((e) => e.kind === "checklist")).toMatchObject({
    kind: "checklist",
    items: [
      { text: "Inspect code", state: "done" },
      { text: "Write tests", state: "active" },
      { text: "Ship it", state: "pending" },
    ],
  });

  await control.send(session, "USAGE");
  const usageEvents = await collectUntilTurnEnd(control, session, 3);
  expect(usageEvents.find((e) => e.kind === "turn-ended")).toMatchObject({
    outcome: "completed",
    usage: {
      input: 120,
      output: 45,
      cachedRead: 30,
      thought: 15,
      total: 165,
      contextWindow: 200_000,
      model: "opencode/big-pickle",
      scope: "turn",
    },
  });

  await control.send(session, "SWITCH_MODEL");
  const switchEvents = await collectUntilTurnEnd(control, session, 4);
  expect(switchEvents.some((e) => e.kind === "model" && e.model === "anthropic/claude-opus-4-6")).toBe(true);
});

test("warm resume updates reverse handler and refuses box; cold resume restores via session/resume and DB cwd", async () => {
  const control = makeControl();
  const { session } = await control.start({ cwd: work, prompt: promptFromText("") });

  // Warm resume refuses box on live process
  await expect(
    control.resume(session, { box: { sandbox: unconfined(), spec: { cwd: work } } }),
  ).rejects.toThrow(LIVE_PROCESS_REFUSAL);

  // Warm resume swaps reverse handler
  const asked: string[] = [];
  const allowOnce: ReverseHandler = async (_sid, req) => {
    asked.push(req.question.title);
    if (req.question.kind !== "permission") throw new Error("expected permission question");
    expect(req.question.options.map((o) => o.flavor)).toEqual(["allow_once", "reject_once"]);
    const opt = optionOfFlavor(req.question, "allow_once")!;
    return { ids: [opt.id] };
  };
  await control.resume(session, { reverse: allowOnce, prompt: promptFromText("PERMISSION") });
  const permEvents = await collectUntilTurnEnd(control, session, 1);
  expect(asked).toEqual(["bash"]);
  expect(permEvents.find((e) => e.kind === "turn-ended")).toMatchObject({
    outcome: "completed",
    answer: "permission:selected:opt_allow_once",
  });

  await control.close(session);
  expect(await control.state(session)).toBe("unknown");

  // Cold resume in the same control side (remembered cwd)
  await control.resume(session, { prompt: promptFromText("after cold resume") });
  const coldEvents = await collectUntilTurnEnd(control, session, 1);
  expect(coldEvents.find((e) => e.kind === "turn-ended")).toMatchObject({
    outcome: "completed",
    answer: "echo:after cold resume",
  });
  await control.close(session);

  // Cold resume in a brand-new control side with no cwd passed: looks up directory from opencode.db!
  const db = new Database(join(home, "opencode.db"));
  try {
    db.exec("CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER, time_updated INTEGER)");
    db.query("INSERT INTO session VALUES (?, ?, 1, 2)").run(session.native, work);
  } finally {
    db.close();
  }
  const fresh = makeControl();
  await fresh.resume(session, { prompt: promptFromText("from db cwd") });
  const freshEvents = await collectUntilTurnEnd(fresh, session, 1);
  expect(freshEvents.find((e) => e.kind === "turn-ended")).toMatchObject({
    outcome: "completed",
    answer: "echo:from db cwd",
  });
});

test("permissions fallback policy defaults to deny, supports allow, and handles $/cancel_request", async () => {
  const denyControl = makeControl();
  const s1 = await denyControl.start({ cwd: work, prompt: promptFromText("PERMISSION") });
  const denyEvents = await collectUntilTurnEnd(denyControl, s1.session, 1);
  expect(denyEvents.find((e) => e.kind === "turn-ended")).toMatchObject({
    outcome: "completed",
    answer: "permission:selected:opt_reject_once",
  });

  const allowControl = makeControl({ permissions: "allow" });
  const s2 = await allowControl.start({ cwd: work, prompt: promptFromText("PERMISSION") });
  const allowEvents = await collectUntilTurnEnd(allowControl, s2.session, 1);
  expect(allowEvents.find((e) => e.kind === "turn-ended")).toMatchObject({
    outcome: "completed",
    answer: "permission:selected:opt_allow_once",
  });

  // $/cancel_request aborts a pending reverse handler immediately
  let aborted = false;
  const hangingReverse: ReverseHandler = (_sid, req) =>
    new Promise((resolve) => {
      req.signal.addEventListener("abort", () => {
        aborted = true;
        resolve({ cancelled: true });
      });
    });
  const s3 = await denyControl.start({
    cwd: work,
    reverse: hangingReverse,
    prompt: promptFromText("CANCEL_PERMISSION"),
  });
  const cancelEvents = await collectUntilTurnEnd(denyControl, s3.session, 1);
  expect(aborted).toBe(true);
  expect(cancelEvents.find((e) => e.kind === "turn-ended")).toMatchObject({
    outcome: "completed",
    answer: "perm cancelled",
  });
});

test("attachments deliver image (base64 and path) and file (text and binary) blocks, refusing artifacts", async () => {
  const control = makeControl();
  const imgFile = join(work, "pixel.png");
  const txtFile = join(work, "note.txt");
  await writeFile(imgFile, Buffer.from(PNG_1X1_BASE64, "base64"));
  await writeFile(txtFile, "hello file");

  const { session } = await control.start({
    cwd: work,
    prompt: {
      sections: [{ id: "p", tier: "volatile", text: "inspect" }],
      attachments: [
        { kind: "image", source: { base64: PNG_1X1_BASE64, mime: "image/png" } },
        { kind: "image", source: { path: imgFile } },
        { kind: "file", source: { path: txtFile } },
      ],
    },
  });
  const events = await collectUntilTurnEnd(control, session, 1);
  expect(events.find((e) => e.kind === "turn-ended")).toMatchObject({
    outcome: "completed",
    answer: "echo:inspect [images=2,resources=1]",
  });

  await expect(
    control.send(session, "bad", {
      attachments: [
        {
          kind: "file",
          source: { artifact: { id: "art_1", uri: "artifact://art_1" } as never },
        },
      ],
    }),
  ).rejects.toBeInstanceOf(Unsupported);
});

test("fails closed on unsupported capabilities: tools, mode=ask, disabledTools, systemAppend, blocks, and ask()", async () => {
  const control = makeControl();
  const empty = promptFromText("");

  await expect(control.start({ cwd: work, prompt: empty, tools: "niwa-only" })).rejects.toBeInstanceOf(Unsupported);
  await expect(control.start({ cwd: work, prompt: empty, tools: { allow: ["read"] } })).rejects.toBeInstanceOf(
    Unsupported,
  );
  await expect(control.start({ cwd: work, prompt: empty, mode: "ask" })).rejects.toBeInstanceOf(Unsupported);
  await expect(
    control.start({ cwd: work, prompt: empty, visible: { actions: [], disabledTools: ["bash"] } }),
  ).rejects.toBeInstanceOf(Unsupported);
  await expect(control.start({ cwd: work, prompt: empty, systemAppend: "extra rules" })).rejects.toBeInstanceOf(
    Unsupported,
  );
  await expect(control.start({ cwd: work, prompt: empty, blocks: { claude: {} } })).rejects.toBeInstanceOf(Unsupported);

  const { session } = await control.start({ cwd: work, prompt: empty });
  await expect(
    control.ask(session, { schema: z.object({ ok: z.boolean() }), prompt: promptFromText("ok?") }),
  ).rejects.toBeInstanceOf(Unsupported);
});

test("classifies RPC and stopReason failures, handles mid-turn crash, interrupt timeout, and listModels", async () => {
  const control = makeControl({ cancelGraceMs: 150 });
  const { session } = await control.start({ cwd: work, prompt: promptFromText("") });

  // listModels reads from active session's advertised models
  const models = await control.listModels!();
  expect(models.map((m) => m.id)).toEqual(["opencode/big-pickle", "openai/gpt-5", "anthropic/claude-opus-4-6"]);

  await control.send(session, "FAIL_AUTH");
  const authEnd = (await collectUntilTurnEnd(control, session, 1)).find((e) => e.kind === "turn-ended");
  expect(authEnd).toMatchObject({ outcome: "failed", failure: { kind: "auth" } });
  // A bare JSON-RPC error answer says the prompt was refused, not that a turn ran and is over.
  expect(authEnd?.kind === "turn-ended" ? authEnd.failure?.delivery : "not a turn end").toBeUndefined();

  await control.send(session, "FAIL_RATE_LIMIT");
  const rateEnd = (await collectUntilTurnEnd(control, session, 2)).find((e) => e.kind === "turn-ended");
  expect(rateEnd).toMatchObject({ outcome: "failed", failure: { kind: "rate-limit", retryAfterMs: 2500 } });
  expect(rateEnd?.kind === "turn-ended" ? rateEnd.failure?.delivery : "not a turn end").toBeUndefined();

  await control.send(session, "FAIL_MAX_TOKENS");
  const maxEnd = (await collectUntilTurnEnd(control, session, 3)).find((e) => e.kind === "turn-ended");
  // The agent answered the prompt with a terminal stop reason: the turn is settled, delivered.
  expect(maxEnd).toMatchObject({ outcome: "failed", failure: { kind: "context-limit", delivery: "delivered" } });

  // Mid-turn crash emits unknown outcome and closes session
  await control.send(session, "CRASH");
  const crashEnd = (await collectUntilTurnEnd(control, session, 4)).find((e) => e.kind === "turn-ended");
  expect(crashEnd).toMatchObject({ outcome: "unknown" });
  expect(await control.state(session)).toBe("unknown");
  await expect(control.send(session, "after crash")).rejects.toBeInstanceOf(InputNotSent);

  // Interrupt timeout when agent ignores cancel
  const s2 = await control.start({ cwd: work, prompt: promptFromText("SLOW_IGNORE_CANCEL") });
  await expect(control.interrupt(s2.session)).rejects.toBeInstanceOf(Unavailable);

  // Cold listModels invokes `<binary> models`
  const cliControl = opencodeControl({
    harness: HARNESS,
    binary: FAKE_ACP,
    home,
  });
  controls.push(cliControl);
  const cliModels = await cliControl.listModels!();
  expect(cliModels.map((m) => m.id)).toEqual(["opencode/big-pickle", "openai/gpt-5", "anthropic/claude-opus-4-6"]);
});
