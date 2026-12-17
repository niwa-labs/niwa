/**
 * The Claude Agent SDK control side.
 *
 * The SDK runs Claude Code in this process. The test is live: it starts a real session on
 * `--model haiku`, and it is skipped when this machine has no Claude auth — the SDK needs an
 * account, and a test that cannot run is said to be skipped, never to have passed.
 *
 * What it proves:
 *
 * - a session starts, and the id is the one the SDK named it with (the `system/init` message);
 * - the session is a real Claude Code session: the reading side finds it in the files;
 * - a resume continues the same session;
 * - a question with a schema is answered with a value that passes the schema;
 * - every session this side holds is stopped when it is disposed.
 */

import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { SDKMessage, SDKResultMessage, SDKSystemMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import {
  UsageAccumulator,
  modelName,
  promptFromText,
  type LifeEvent,
  InputNotSent,
  Unavailable,
  Unsupported,
  harnessId,
  NativeSessionIdSchema,
  sessionId,
} from "@niwa-labs/harness";
import { ClaudeCodeReading } from "../../src/code/reading.ts";
import { ClaudeSdkControl } from "../../src/sdk/control.ts";
import { onSpawn } from "@niwa-labs/sandbox";
import type { SessionId } from "@niwa-labs/harness";
import { claudePrompt, fakeSdkQuery, tempDir, live } from "@niwa-labs/testing";


/** The kinds of the events, with the turn numbers, so they can be compared. */
function kinds(events: readonly LifeEvent[]): string[] {
  return events.map((event) =>
    event.kind === "turn-started" || event.kind === "turn-ended"
      ? `${event.kind}:${event.turn}`
      : event.kind,
  );
}

/** The first model the first stream of life of a session names. */
async function firstModel(side: { life(id: SessionId): AsyncIterable<LifeEvent> }, id: SessionId): Promise<string | undefined> {
  for await (const event of side.life(id)) {
    if (event.kind === "model") return event.model;
  }
  return undefined;
}

/** Collects the events of a session until the predicate holds. */
async function collect(
  iterable: AsyncIterable<LifeEvent>,
  until: (events: readonly LifeEvent[]) => boolean,
): Promise<LifeEvent[]> {
  const seen: LifeEvent[] = [];
  for await (const event of iterable) {
    seen.push(event);
    if (until(seen)) return seen;
  }
  return seen;
}

const runReal = live && Bun.which("claude") !== null;

test.skipIf(!runReal)(
  "the SDK starts a session, names it, resumes it and answers a question by schema",
  async () => {
    const harness = harnessId("claude-sdk-proof");
    const control = new ClaudeSdkControl({ harness, model: "haiku", turnTimeoutMs: 120_000, claude: { advisor: false } });
    const cwd = tmpdir();

    try {
      // A session starts; the SDK names it in its `system/init` message.
      const { session: id } = await control.start({
        prompt: promptFromText(claudePrompt("Reply with ok")),
        cwd,
      });
      expect(id.harness).toBe(harness);
      expect(id.native).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      // The start returns once the session is named; its first turn runs on after it.
      while ((await control.state(id)) === "running") await Bun.sleep(200);
      expect(await control.state(id)).toBe("idle");

      // The program names the model it really ran: the alias the start asked for is not what it says.
      const named = await firstModel(control, id);
      expect(named).toContain("haiku");
      expect(named).not.toBe("haiku");

      // The session is a real Claude Code session: the reading side finds it in the files the SDK
      // wrote, under the same ids.
      const reading = new ClaudeCodeReading({ harness, home: join(homedir(), ".claude") });
      let found = false;
      for await (const info of reading.list()) {
        if (info.id.native === id.native) {
          found = true;
          break;
        }
      }
      expect(found).toBe(true);

      // The turn ended: the session is idle, and it said so.
      const life = collect(control.life(id), (events) =>
        kinds(events).some((kind) => kind.startsWith("turn-ended")),
      );
      await control.send(id, "Reply with ok too");
      expect(kinds(await life).some((kind) => kind.startsWith("turn-ended"))).toBe(true);

      // A resume continues the same session: the id does not change.
      await control.resume(id, { prompt: promptFromText(claudePrompt("Reply with still ok")) });
      expect(await control.state(id)).not.toBe("unknown");

      // A message sent mid-turn is queued; an interrupt ends the turn and the session goes on.
      while ((await control.state(id)) === "running") await Bun.sleep(200);
      const first = await control.send(id, "Count slowly from 1 to 200, one number per line.");
      expect(first.status).toBe("started");
      const second = await control.send(id, "Reply with ok");
      expect(second.status).toBe("queued");
      await control.interrupt(id);
      const third = await control.send(id, "Reply with ok");
      expect(["started", "queued"]).toContain(third.status);

      // A question with a schema is answered with a value that passes the schema.
      const answer = await control.ask(id, {
        schema: z.object({ word: z.string() }),
        prompt: promptFromText(claudePrompt("Reply with the single word ok, and nothing else.")),
      });
      expect(answer.session).toEqual(id);
      expect(typeof answer.value.word).toBe("string");
      expect(answer.value.word.toLowerCase()).toContain("ok");
    } finally {
      await control.dispose();
    }
  },
  300_000,
);

/** A session this side does not hold is refused by name, never emulated. */
test("the SDK side refuses what it cannot do", async () => {
  const control = new ClaudeSdkControl({ harness: harnessId("claude-sdk-proof") });
  const missing: SessionId = {
    harness: harnessId("claude-sdk-proof"),
    native: NativeSessionIdSchema.parse("not-held"),
  };
  await expect(control.send(missing, "hi")).rejects.toThrow("not held by this control side");
  // Nothing went: sending it again is safe.
  await expect(control.send(missing, "hi")).rejects.toBeInstanceOf(InputNotSent);
  expect(await control.state(missing)).toBe("unknown");
  await control.dispose();
});

test("the start returns once the SDK named the session: a first turn that never ends does not block it", async () => {
  const fake = fakeSdkQuery({ firstTurnMs: Number.POSITIVE_INFINITY });
  const control = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), query: fake.query });
  try {
    const { session: id, first } = await control.start({ prompt: promptFromText("one") });
    expect(id.native.length).toBeGreaterThan(0);
    // The prompt became the first turn; it is still running.
    expect(first).toMatchObject({ status: "started", turn: 1 });
    expect(await control.state(id)).toBe("running");
    // The first stream of life is given the start of that turn, which began before it existed.
    const iterator = control.life(id)[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ kind: "turn-started", turn: 1 });
    void iterator.return?.();
    // The session takes messages at once: they wait behind the first turn.
    expect(await control.send(id, "two")).toMatchObject({ status: "queued", turn: 2 });
  } finally {
    await control.dispose();
  }
});

test("a cold resume with a prompt returns before its turn ends: a turn that never ends does not block it", async () => {
  const fake = fakeSdkQuery({ holdText: "hold this turn" });
  const control = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), query: fake.query });
  try {
    const id = sessionId(harnessId("claude-sdk-fake"), "cold-session");
    // The prompt becomes the turn of the session resumed in a query of its own, and that turn waits.
    await control.resume(id, { prompt: promptFromText("hold this turn") });
    expect(await control.state(id)).toBe("running");
    // The first stream of life is given the start of that turn, which began inside the resume.
    const iterator = control.life(id)[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ kind: "turn-started", turn: 1 });
    void iterator.return?.();
    // The session takes messages at once: they wait behind the turn the resume began.
    expect(await control.send(id, "two")).toMatchObject({ status: "queued", turn: 2 });
    expect(fake.served()).toBe(1);
  } finally {
    await control.dispose();
  }
});

test("the model the program names is a sign of life: the name, not the alias that was asked for", async () => {
  const fake = fakeSdkQuery({ models: { opus: "claude-opus-real" } });
  const control = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), query: fake.query });
  try {
    const { session: id } = await control.start({ prompt: promptFromText("one"), model: "opus" });
    expect(fake.asked()[0]).toMatchObject({ model: "opus" });
    expect(await firstModel(control, id)).toBe("claude-opus-real");
  } finally {
    await control.dispose();
  }
});

test("a resume starts the session on the model that was named for it, not on the alias or the instance's default, and a question over it keeps that model", async () => {
  const fake = fakeSdkQuery({ models: { opus: "claude-opus-real" } });
  const control = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), model: "haiku", query: fake.query });
  try {
    const { session: id } = await control.start({ prompt: promptFromText("one"), model: "opus" });
    await firstModel(control, id);
    // The question runs in a query of its own over the session: it keeps the model the session runs.
    await control.ask(id, { schema: z.string(), prompt: promptFromText("word?") });
    expect(fake.asked().at(-1)).toMatchObject({ model: "claude-opus-real", resume: id.native });
    await control.dispose();

    const again = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), model: "haiku", query: fake.query });
    await again.resume(id, { model: modelName("claude-opus-real"), prompt: promptFromText("two") });
    expect(fake.asked().at(-1)).toMatchObject({ model: "claude-opus-real", resume: id.native });
    // A session whose model nobody named takes the instance's own.
    await again.resume(sessionId(harnessId("claude-sdk-fake"), "other"), { prompt: promptFromText("three") });
    expect(fake.asked().at(-1)).toMatchObject({ model: "haiku", resume: "other" });
    await again.dispose();
  } finally {
    await control.dispose();
  }
});

/** A `claude` that is a script which exits at once: what the SDK spawns is under test, not what it does. */
async function fakeClaudeIn(dir: string, name: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const bin = join(dir, name);
  await writeFile(bin, "#!/bin/sh\nexit 0\n");
  await chmod(bin, 0o755);
  return bin;
}

test("the SDK runs the local claude from the PATH, the executable the instance names wins, and no claude at all refuses the start by name", async () => {
  const dir = await tempDir("claude-sdk-executable");
  const onPath = await fakeClaudeIn(join(dir, "bin"), "claude");
  const named = await fakeClaudeIn(join(dir, "elsewhere"), "my-claude");
  const spawned: string[][] = [];
  const off = onSpawn((event) => spawned.push([...event.argv]));
  const savedPath = process.env.PATH;
  const sides: ClaudeSdkControl[] = [];
  const startedBy = async (executable: string | undefined): Promise<unknown> => {
    const side = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), startTimeoutMs: 5_000, ...(executable === undefined ? {} : { executable }) });
    sides.push(side);
    return await side.start({ prompt: promptFromText("one") }).catch((error: unknown) => error);
  };
  try {
    process.env.PATH = `${join(dir, "bin")}:${savedPath ?? ""}`;
    await startedBy(undefined);
    expect(spawned[0]?.[0]).toBe(onPath);
    await startedBy(named);
    expect(spawned[1]?.[0]).toBe(named);

    process.env.PATH = join(dir, "empty");
    const refusal = await startedBy(undefined);
    expect(refusal).toBeInstanceOf(Unavailable);
    expect(String(refusal)).toContain("control.executable");
    expect(spawned).toHaveLength(2);
  } finally {
    process.env.PATH = savedPath;
    off();
    for (const side of sides) await side.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a question right after the start waits for the first turn, so one query writes the session at a time", async () => {
  const fake = fakeSdkQuery({ firstTurnMs: 200 });
  const control = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), query: fake.query });
  try {
    const { session: id } = await control.start({ prompt: promptFromText("one") });
    const life = collect(control.life(id), (events) => kinds(events).includes("turn-ended:2"));
    const answer = await control.ask(id, { schema: z.string(), prompt: promptFromText("word?") });
    expect(answer.value).toBe("ok");
    // The question is the second turn, begun after the first one ended.
    expect(kinds(await life).filter((kind) => kind !== "activity" && kind !== "model")).toEqual([
      "turn-started:1",
      "turn-ended:1",
      "turn-started:2",
      "turn-ended:2",
    ]);
  } finally {
    await control.dispose();
  }
});

test("two questions after the start run one after the other: one query writes the session at a time", async () => {
  const fake = fakeSdkQuery({ firstTurnMs: 200 });
  const control = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), query: fake.query });
  try {
    const { session: id } = await control.start({ prompt: promptFromText("one") });
    const life = collect(control.life(id), (events) => kinds(events).includes("turn-ended:3"));
    const answers = await Promise.all([
      control.ask(id, { schema: z.string(), prompt: promptFromText("first?") }),
      control.ask(id, { schema: z.string(), prompt: promptFromText("second?") }),
    ]);
    expect(answers.map((answer) => answer.value)).toEqual(["ok", "ok"]);
    // Each question is a turn that ends before the next one begins.
    expect(kinds(await life).filter((kind) => kind !== "activity" && kind !== "model")).toEqual([
      "turn-started:1",
      "turn-ended:1",
      "turn-started:2",
      "turn-ended:2",
      "turn-started:3",
      "turn-ended:3",
    ]);
  } finally {
    await control.dispose();
  }
});

test("a question behind a first turn that never ends fails at the turn timeout and does not wait for ever", async () => {
  const fake = fakeSdkQuery({ firstTurnMs: Number.POSITIVE_INFINITY });
  const control = new ClaudeSdkControl({
    harness: harnessId("claude-sdk-fake"),
    query: fake.query,
    turnTimeoutMs: 300,
  });
  try {
    const { session: id } = await control.start({ prompt: promptFromText("one") });
    const started = Date.now();
    await expect(control.ask(id, { schema: z.string(), prompt: promptFromText("word?") })).rejects.toThrow(
      "did not end in time",
    );
    expect(Date.now() - started).toBeLessThan(3_000);
    // The question that gave up leaves nothing queued behind it: the next one waits its own time.
    await expect(control.ask(id, { schema: z.string(), prompt: promptFromText("again?") })).rejects.toThrow(
      "did not end in time",
    );
  } finally {
    await control.dispose();
  }
});

test.skipIf(!runReal)(
  "a schema given as JSON, with optional and loose objects, is answered by the real SDK",
  async () => {
    const control = new ClaudeSdkControl({
      harness: harnessId("claude-sdk-proof"),
      model: "haiku",
      turnTimeoutMs: 120_000,
      claude: { advisor: false },
    });
    try {
      const { session } = await control.start({
        prompt: { sections: [{ id: "p", tier: "volatile", text: claudePrompt("Reply only ready.") }] },
        cwd: tmpdir(),
      });
      const schema = z.fromJSONSchema({
        type: "object",
        properties: {
          answer: { type: "integer" },
          note: { type: "string" },
          inner: { type: "object", properties: { n: { type: "integer" } } },
        },
        required: ["answer"],
      });
      const answer = await control.ask(session, { schema, prompt: promptFromText(claudePrompt("What is 21+21? Put it in answer.")) });
      expect((answer.value as { answer: number }).answer).toBe(42);
    } finally {
      await control.dispose();
    }
  },
  240_000,
);

test("a model and an effort reach the SDK as its own options, and an effort it does not have is refused before a query is made", async () => {
  const fake = fakeSdkQuery();
  const control = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), query: fake.query });
  try {
    await control.start({ prompt: promptFromText("one"), model: "haiku", effort: "xhigh" });
    expect(fake.asked()[0]).toMatchObject({ model: "haiku", effort: "xhigh" });

    await expect(control.start({ prompt: promptFromText("two"), effort: "extreme" })).rejects.toThrow(
      /effort "extreme" is not one of low, medium, high, xhigh, max/,
    );
    expect(fake.served()).toBe(1);
  } finally {
    await control.dispose();
  }
});

test("the effort of the instance is the default of a session that names none", async () => {
  const fake = fakeSdkQuery();
  const control = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), effort: "low", query: fake.query });
  try {
    await control.start({ prompt: promptFromText("one") });
    expect(fake.asked()[0]).toMatchObject({ effort: "low" });
  } finally {
    await control.dispose();
  }
});

test("trusted launch instructions append to the preset through start, ask and cold resume", async () => {
  const fake = fakeSdkQuery();
  const harness = harnessId("claude-sdk-context");
  const control = new ClaudeSdkControl({ harness, query: fake.query });
  const cold = new ClaudeSdkControl({ harness, query: fake.query });
  const systemAppend = "Trusted launch instructions";
  const systemPrompt = { type: "preset", preset: "claude_code", append: systemAppend };
  try {
    const { session: id } = await control.start({ prompt: promptFromText("An ordinary task"), systemAppend });
    expect(fake.asked().at(-1)?.systemPrompt).toEqual(systemPrompt);
    await control.ask(id, { schema: z.string(), prompt: promptFromText("Ordinary question") });
    expect(fake.asked().at(-1)?.systemPrompt).toEqual(systemPrompt);
    await control.close(id);
    await control.resume(id, { systemAppend: undefined, prompt: promptFromText("Without the earlier instructions") });
    expect(fake.asked().at(-1)?.systemPrompt).toBeUndefined();
    await control.dispose();
    await cold.resume(id, { systemAppend, prompt: promptFromText("Follow up") });
    expect(fake.asked().at(-1)?.systemPrompt).toEqual(systemPrompt);
  } finally {
    await control.dispose();
    await cold.dispose();
  }
});

test("a working mode is the SDK's permission mode: ask is default, auto is auto, full is bypassPermissions; only full runs without asking", async () => {
  const fake = fakeSdkQuery();
  const control = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), query: fake.query });
  try {
    const modes = [
      ["ask", "default"],
      ["auto", "auto"],
      ["full", "bypassPermissions"],
    ] as const;
    for (const [mode, native] of modes) {
      const started = await control.start({ prompt: promptFromText("one"), mode });
      expect(started.mode).toBe(mode);
      const options = fake.asked().at(-1);
      expect(options?.permissionMode).toBe(native);
      expect(options?.allowDangerouslySkipPermissions).toBe(mode === "full" ? true : undefined);
      expect(options?.canUseTool === undefined).toBe(mode === "full");
    }
    // None chosen: the default of every harness is auto.
    expect((await control.start({ prompt: promptFromText("one") })).mode).toBe("auto");
    expect(fake.asked().at(-1)?.permissionMode).toBe("auto");
  } finally {
    await control.dispose();
  }
});

test("the control option is the default mode; a question over the session and a resumed session keep it", async () => {
  const fake = fakeSdkQuery();
  const control = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), mode: "full", query: fake.query });
  try {
    const { session: id, mode } = await control.start({ prompt: promptFromText("one") });
    expect(mode).toBe("full");
    await control.ask(id, { schema: z.string(), prompt: promptFromText("word?") });
    expect(fake.asked().at(-1)?.permissionMode).toBe("bypassPermissions");
    // A session started in another mode, and resumed by a process of its own, comes back in it.
    await control.dispose();
    const again = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), mode: "full", query: fake.query });
    await again.resume(id, { mode: "ask", prompt: promptFromText("two") });
    expect(fake.asked().at(-1)?.permissionMode).toBe("default");
    await again.dispose();
  } finally {
    await control.dispose();
  }
});

test("advisor off takes Claude Code's advisor tool away through its variable; by default the owner's settings stand", async () => {
  const DISABLE = "CLAUDE_CODE_DISABLE_ADVISOR_TOOL";
  const fake = fakeSdkQuery();
  const plain = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), query: fake.query });
  const off = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), claude: { advisor: false }, query: fake.query });
  try {
    await plain.start({ prompt: promptFromText("one") });
    expect(fake.asked().at(-1)?.env?.[DISABLE]).toBeUndefined();
    await plain.start({ prompt: promptFromText("two"), env: { KEEP: "1" }, blocks: { claude: { advisor: false } } });
    expect(fake.asked().at(-1)?.env).toMatchObject({ KEEP: "1", [DISABLE]: "1" });

    // The instance's option is the default; a start can turn the advisor back on.
    const { session: id } = await off.start({ prompt: promptFromText("three") });
    expect(fake.asked().at(-1)?.env?.[DISABLE]).toBe("1");
    // A question over the session runs a query of its own, with the options the session started with.
    await off.ask(id, { schema: z.string(), prompt: promptFromText("word?") });
    expect(fake.asked().at(-1)?.env?.[DISABLE]).toBe("1");
    await off.start({ prompt: promptFromText("four"), blocks: { claude: { advisor: true } } });
    expect(fake.asked().at(-1)?.env?.[DISABLE]).toBeUndefined();
  } finally {
    await plain.dispose();
    await off.dispose();
  }
});

test("a resume or a question that names the Claude options runs the process with them, though the host that started the session is gone", async () => {
  const DISABLE = "CLAUDE_CODE_DISABLE_ADVISOR_TOOL";
  const fake = fakeSdkQuery();
  const harness = harnessId("claude-sdk-fake");
  const started = new ClaudeSdkControl({ harness, query: fake.query });
  const fresh = new ClaudeSdkControl({ harness, query: fake.query });
  const plain = new ClaudeSdkControl({ harness, query: fake.query });
  try {
    const { session: id } = await started.start({ prompt: promptFromText("one"), blocks: { claude: { advisor: false } } });
    await started.dispose();
    // A process that is launched again is given what niwa recorded: the session's own options.
    await fresh.resume(id, { blocks: { claude: { advisor: false } }, prompt: promptFromText("two") });
    expect(fake.asked().at(-1)?.env?.[DISABLE]).toBe("1");
    // A resume that names none leaves the owner's settings.
    await plain.resume(id, { prompt: promptFromText("three") });
    expect(fake.asked().at(-1)?.env?.[DISABLE]).toBeUndefined();
    // A question over a session whose process this side launched again runs a query of its own, with the options it is given.
    const asker = new ClaudeSdkControl({ harness, query: fake.query });
    try {
      await asker.resume(id, {});
      await asker.ask(id, { schema: z.string(), prompt: promptFromText("word?"), blocks: { claude: { advisor: false } } });
      expect(fake.asked().at(-1)?.env?.[DISABLE]).toBe("1");
      await asker.ask(id, { schema: z.string(), prompt: promptFromText("word?") });
      expect(fake.asked().at(-1)?.env?.[DISABLE]).toBeUndefined();
    } finally {
      await asker.dispose();
    }
  } finally {
    await started.dispose();
    await fresh.dispose();
    await plain.dispose();
  }
});

test("a question over a session this side never held is refused before any query: it would run without the limits the session was launched with", async () => {
  const fake = fakeSdkQuery();
  const harness = harnessId("claude-sdk-fake");
  const started = new ClaudeSdkControl({ harness, query: fake.query });
  const restarted = new ClaudeSdkControl({ harness, query: fake.query });
  try {
    const { session: id } = await started.start({ prompt: promptFromText("one"), tools: "niwa-only" });
    await started.dispose();
    const served = fake.served();
    await expect(restarted.ask(id, { schema: z.string(), prompt: promptFromText("word?") })).rejects.toThrow("resume it");
    expect(fake.served()).toBe(served);
    // Resumed with its limits, it is asked under them.
    await restarted.resume(id, { tools: "niwa-only" });
    await restarted.ask(id, { schema: z.string(), prompt: promptFromText("word?") });
    expect(fake.asked().at(-1)).toMatchObject({ tools: [], strictMcpConfig: true, resume: id.native });
  } finally {
    await started.dispose();
    await restarted.dispose();
  }
});

test("a boxed posture pins the program's sandbox off in the options of every query of the session, and an unboxed launch sets none", async () => {
  const boxed = (approval: "ask" | "edits-auto" | "never") => ({
    inner: "off" as const,
    approval,
    launch: {},
    enforcedBy: { reach: "box" as const, approval: "harness" as const },
  });
  const fake = fakeSdkQuery();
  const control = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), query: fake.query });
  try {
    // The approval stays the mode's permission mode: boxed or not, ask is default.
    const { session: id } = await control.start({ prompt: promptFromText("one"), mode: "ask", posture: boxed("ask") });
    expect(fake.asked().at(-1)).toMatchObject({ sandbox: { enabled: false }, permissionMode: "default" });
    // A question over the session is a query of the session.
    await control.ask(id, { schema: z.string(), prompt: promptFromText("word?") });
    expect(fake.asked().at(-1)?.sandbox).toEqual({ enabled: false });
    // A process launched again is given the posture its resume names.
    await control.dispose();
    const again = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), query: fake.query });
    await again.resume(id, { mode: "auto", prompt: promptFromText("two"), posture: boxed("edits-auto") });
    expect(fake.asked().at(-1)).toMatchObject({ resume: id.native, sandbox: { enabled: false }, permissionMode: "auto" });
    await again.dispose();

    const plain = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), query: fake.query });
    await plain.start({ prompt: promptFromText("three"), mode: "ask" });
    expect(fake.asked().at(-1)?.sandbox).toBeUndefined();
    expect(fake.asked().at(-1)?.settings).toEqual({ autoMemoryEnabled: false });
    await plain.start({ prompt: promptFromText("four"), mode: "ask", posture: { ...boxed("ask"), inner: "none" } });
    expect(fake.asked().at(-1)?.sandbox).toBeUndefined();
    await plain.start({ prompt: promptFromText("five"), mode: "ask", context: "owner" });
    expect(fake.asked().at(-1)?.settings).toBeUndefined();
    await plain.dispose();
  } finally {
    await control.dispose();
  }
});

type SdkQueryFn = NonNullable<ConstructorParameters<typeof ClaudeSdkControl>[0]["query"]>;

const ZERO_USAGE: SDKResultMessage["usage"] = {
  cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
  fallback_credit: null,
  output_tokens_details: { thinking_tokens: 0 },
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  inference_geo: "",
  input_tokens: 0,
  iterations: [],
  output_tokens: 0,
  server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 },
  service_tier: "standard",
  speed: "standard",
};

function scriptedSdkQuery(
  buildTurnMessages: (session: string, turn: number) => ReadonlyArray<SDKMessage>,
): SdkQueryFn {
  return ({ prompt, options }) => {
    const session = options.resume ?? randomUUID();
    let closed = false;
    async function* messages(): AsyncGenerator<SDKMessage> {
      let named = options.resume !== undefined;
      let turn = 0;
      for await (const _message of prompt) {
        if (closed) return;
        turn += 1;
        if (!named) {
          named = true;
          const initMessage: SDKSystemMessage = {
            type: "system",
            subtype: "init",
            apiKeySource: "none",
            claude_code_version: "fake",
            cwd: "/",
            tools: [],
            mcp_servers: [],
            model: options.model ?? "fake",
            permissionMode: "default",
            slash_commands: [],
            output_style: "default",
            skills: [],
            plugins: [],
            uuid: randomUUID(),
            session_id: session,
          };
          yield initMessage;
        }
        for (const msg of buildTurnMessages(session, turn)) {
          if (closed) return;
          yield msg;
        }
      }
    }
    const stream = messages();
    return {
      [Symbol.asyncIterator]: () => stream,
      interrupt: async () => {},
      close: () => {
        closed = true;
      },
    };
  };
}

test("SDK rate_limit_event + assistant rate_limit + error result produces turn-ended with rate-limit failure", async () => {
  const resetsAt = Math.floor((Date.now() + 30_000) / 1000);
  const query = scriptedSdkQuery((session) => [
    {
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt },
      uuid: randomUUID(),
      session_id: session,
    },
    {
      type: "assistant",
      message: { content: [] } as never,
      parent_tool_use_id: null,
      error: "rate_limit",
      uuid: randomUUID(),
      session_id: session,
    },
    {
      type: "result",
      subtype: "error_during_execution",
      duration_ms: 0,
      duration_api_ms: 0,
      num_turns: 1,
      stop_reason: null,
      total_cost_usd: 0,
      usage: ZERO_USAGE,
      modelUsage: {},
      permission_denials: [],
      is_error: true,
      errors: ["rate limited"],
      uuid: randomUUID(),
      session_id: session,
    },
  ]);
  const control = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), query });
  try {
    const { session: id } = await control.start({ prompt: promptFromText("one") });
    const events = await collect(control.life(id), (seen) => kinds(seen).includes("turn-ended:1"));
    const ended = events.find((event) => event.kind === "turn-ended");
    expect(ended).toMatchObject({
      kind: "turn-ended",
      turn: 1,
      outcome: "failed",
      failure: { kind: "rate-limit", retryAfterMs: expect.any(Number), code: "rate_limit" },
    });
  } finally {
    await control.dispose();
  }
});

test("SDK error_max_budget_usd result produces turn-ended with quota failure", async () => {
  const query = scriptedSdkQuery((session) => [
    {
      type: "result",
      subtype: "error_max_budget_usd",
      duration_ms: 0,
      duration_api_ms: 0,
      num_turns: 1,
      stop_reason: null,
      total_cost_usd: 5,
      usage: ZERO_USAGE,
      modelUsage: {},
      permission_denials: [],
      is_error: true,
      errors: ["max budget exceeded"],
      uuid: randomUUID(),
      session_id: session,
    },
  ]);
  const control = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), query });
  try {
    const { session: id } = await control.start({ prompt: promptFromText("one") });
    const events = await collect(control.life(id), (seen) => kinds(seen).includes("turn-ended:1"));
    const ended = events.find((event) => event.kind === "turn-ended");
    expect(ended).toMatchObject({
      kind: "turn-ended",
      turn: 1,
      outcome: "failed",
      failure: { kind: "quota", code: "error_max_budget_usd" },
    });
  } finally {
    await control.dispose();
  }
});

test("SDK success result with is_error omits answer and classifies api_error_status", async () => {
  const query = scriptedSdkQuery((session) => [
    {
      type: "result",
      subtype: "success",
      duration_ms: 0,
      duration_api_ms: 0,
      num_turns: 1,
      stop_reason: null,
      total_cost_usd: 0,
      usage: ZERO_USAGE,
      modelUsage: {},
      permission_denials: [],
      is_error: true,
      api_error_status: 529,
      result: "API Error: 529 overloaded",
      uuid: randomUUID(),
      session_id: session,
    },
  ]);
  const control = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), query });
  try {
    const { session: id } = await control.start({ prompt: promptFromText("one") });
    const events = await collect(control.life(id), (seen) => kinds(seen).includes("turn-ended:1"));
    const ended = events.find((event) => event.kind === "turn-ended");
    expect(ended).toMatchObject({
      kind: "turn-ended",
      turn: 1,
      outcome: "failed",
      failure: { kind: "overloaded", code: "http:529" },
    });
    expect(ended && "answer" in ended ? ended.answer : undefined).toBeUndefined();
  } finally {
    await control.dispose();
  }
});

test("SDK failed ask on a held session forwards structured failure to the session's turn-ended event", async () => {
  let calls = 0;
  const query: SdkQueryFn = (params) => {
    calls += 1;
    const isAsk = calls > 1;
    return scriptedSdkQuery((session) =>
      isAsk
        ? [
            {
              type: "result",
              subtype: "error_during_execution",
              duration_ms: 0,
              duration_api_ms: 0,
              num_turns: 1,
              stop_reason: null,
              total_cost_usd: 0,
              usage: ZERO_USAGE,
              modelUsage: {},
              permission_denials: [],
              is_error: true,
              terminal_reason: "prompt_too_long",
              errors: ["prompt too long"],
              uuid: randomUUID(),
              session_id: session,
            },
          ]
        : [
            {
              type: "result",
              subtype: "success",
              duration_ms: 0,
              duration_api_ms: 0,
              num_turns: 1,
              stop_reason: "end_turn",
              total_cost_usd: 0,
              usage: ZERO_USAGE,
              modelUsage: {},
              permission_denials: [],
              is_error: false,
              result: "ok",
              uuid: randomUUID(),
              session_id: session,
            },
          ],
    )(params);
  };
  const control = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), query });
  try {
    const { session: id } = await control.start({ prompt: promptFromText("one") });
    const life = collect(control.life(id), (seen) => kinds(seen).includes("turn-ended:2"));
    await expect(control.ask(id, { schema: z.string(), prompt: promptFromText("word?") })).rejects.toThrow();
    const events = await life;
    const ended = events.find((event) => event.kind === "turn-ended" && event.turn === 2);
    expect(ended).toMatchObject({
      kind: "turn-ended",
      turn: 2,
      outcome: "failed",
      failure: { kind: "context-limit", code: "prompt_too_long" },
    });
  } finally {
    await control.dispose();
  }
});

test("SDK promptless cold resume preserves the resumed model for subsequent ask calls", async () => {
  const fake = fakeSdkQuery();
  const harness = harnessId("claude-sdk-fake");
  const control = new ClaudeSdkControl({ harness, model: "haiku", query: fake.query });
  try {
    const id = sessionId(harness, "cold-session");
    await control.resume(id, { model: modelName("claude-opus-real") });
    await control.ask(id, { schema: z.string(), prompt: promptFromText("word?") });
    expect(fake.asked().at(-1)).toMatchObject({ model: "claude-opus-real", resume: "cold-session" });
  } finally {
    await control.dispose();
  }
});

test("SDK live resume accepts an identical disabledTools set and refuses adding or removing tools", async () => {
  const fake = fakeSdkQuery();
  const control = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), query: fake.query });
  try {
    const { session: id } = await control.start({
      prompt: promptFromText("one"),
      visible: { actions: [], disabledTools: ["Bash", "WebFetch"] },
    });
    await control.resume(id, { visible: { actions: [], disabledTools: ["WebFetch", "Bash"] } });
    await expect(control.resume(id, { visible: { actions: [], disabledTools: [] } })).rejects.toMatchObject({
      code: "Unsupported",
    });
    await expect(control.resume(id, { visible: { actions: [], disabledTools: ["Bash"] } })).rejects.toMatchObject({
      code: "Unsupported",
    });
  } finally {
    await control.dispose();
  }
});

test("SDK harness-sandbox posture pins sandbox enabled across start, ask and cold resume", async () => {
  const harnessBox = {
    inner: "on" as const,
    approval: "edits-auto" as const,
    launch: {},
    enforcedBy: { reach: "harness" as const, approval: "harness" as const },
  };
  const fake = fakeSdkQuery();
  const control = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), query: fake.query });
  try {
    const { session: id } = await control.start({ prompt: promptFromText("one"), posture: harnessBox });
    expect(fake.asked().at(-1)?.sandbox).toEqual({ enabled: true });
    await control.ask(id, { schema: z.string(), prompt: promptFromText("word?") });
    expect(fake.asked().at(-1)?.sandbox).toEqual({ enabled: true });
    await control.close(id);
    await control.resume(id, { posture: harnessBox, prompt: promptFromText("two") });
    expect(fake.asked().at(-1)?.sandbox).toEqual({ enabled: true });
  } finally {
    await control.dispose();
  }
});

test("SDK emits TurnUsage (with per-turn cost delta), compacted, and subagent life events", async () => {
  let turn = 0;
  const query: Parameters<typeof ClaudeSdkControl.prototype.start>[0] extends never ? never : NonNullable<ConstructorParameters<typeof ClaudeSdkControl>[0]["query"]> = ({ prompt }) => ({
    interrupt: async () => {},
    close: () => {},
    async *[Symbol.asyncIterator]() {
      for await (const _msg of prompt) {
        turn += 1;
        if (turn === 1) {
          yield {
            type: "system",
            subtype: "init",
            session_id: "sdk-u1",
            model: "claude-sonnet-4-6",
            tools: [],
            uuid: randomUUID(),
          } as unknown as SDKMessage;
          yield {
            type: "system",
            subtype: "compact_boundary",
            session_id: "sdk-u1",
            compact_metadata: { trigger: "auto", pre_tokens: 80_000, post_tokens: 15_000 },
            uuid: randomUUID(),
          } as unknown as SDKMessage;
          yield {
            type: "system",
            subtype: "task_started",
            session_id: "sdk-u1",
            task_id: "sub-1",
            tool_use_id: "toolu-1",
            description: "Inspect",
            subagent_type: "Explore",
            uuid: randomUUID(),
          } as unknown as SDKMessage;
          yield {
            type: "system",
            subtype: "task_updated",
            session_id: "sdk-u1",
            task_id: "sub-1",
            patch: { status: "running" },
            uuid: randomUUID(),
          } as unknown as SDKMessage;
          yield {
            type: "system",
            subtype: "task_notification",
            session_id: "sdk-u1",
            task_id: "sub-1",
            tool_use_id: "toolu-1",
            status: "completed",
            output_file: "/tmp/sub-1",
            summary: "ok",
            uuid: randomUUID(),
          } as unknown as SDKMessage;
          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            result: "first",
            total_cost_usd: 0.05,
            usage: {
              input_tokens: 1000,
              output_tokens: 200,
              cache_read_input_tokens: 400,
              cache_creation_input_tokens: 100,
            },
            modelUsage: {
              "claude-sonnet-4-6": { contextWindow: 200_000 },
            },
            session_id: "sdk-u1",
            uuid: randomUUID(),
          } as unknown as SDKResultMessage;
        } else {
          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            result: "second",
            total_cost_usd: 0.12,
            usage: {
              input_tokens: 500,
              output_tokens: 100,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
            modelUsage: {
              "claude-sonnet-4-6": { contextWindow: 200_000 },
            },
            session_id: "sdk-u1",
            uuid: randomUUID(),
          } as unknown as SDKResultMessage;
        }
      }
    },
  });

  const control = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), query });
  try {
    const { session: id } = await control.start({ prompt: promptFromText("one") });
    const lifePromise = collect(control.life(id), (seen) => kinds(seen).includes("turn-ended:2"));
    await control.send(id, "two");
    const events = await lifePromise;

    expect(events.find((e) => e.kind === "compaction")).toMatchObject({
      kind: "compaction",
      trigger: "auto",
      tokensBefore: 80_000,
      tokensAfter: 15_000,
    });
    const subagents = events.filter((e) => e.kind === "subagent");
    expect(subagents.map((e) => ({ phase: e.phase, childId: e.childId, status: e.status, role: e.role }))).toEqual([
      { phase: "started", childId: "sub-1", status: undefined, role: "Explore" },
      { phase: "updated", childId: "sub-1", status: "running", role: undefined },
      { phase: "finished", childId: "sub-1", status: "completed", role: undefined },
    ]);

    const ended1 = events.find((e) => e.kind === "turn-ended" && e.turn === 1);
    const ended2 = events.find((e) => e.kind === "turn-ended" && e.turn === 2);
    expect(ended1 && ended1.kind === "turn-ended" ? ended1.usage : undefined).toEqual({
      input: 1000,
      output: 200,
      cachedRead: 400,
      cachedWrite: 100,
      total: 1700,
      contextWindow: 200_000,
      costUsd: 0.05,
      model: modelName("claude-sonnet-4-6"),
      scope: "turn",
    });
    expect(ended2 && ended2.kind === "turn-ended" ? ended2.usage : undefined).toEqual({
      input: 500,
      output: 100,
      cachedRead: 0,
      cachedWrite: 0,
      total: 600,
      contextWindow: 200_000,
      costUsd: 0.07,
      model: modelName("claude-sonnet-4-6"),
      scope: "turn",
    });

    const acc = new UsageAccumulator();
    if (ended1?.kind === "turn-ended" && ended1.usage) acc.add(id.native, ended1.usage);
    if (ended2?.kind === "turn-ended" && ended2.usage) acc.add(id.native, ended2.usage);
    expect(acc.snapshot()).toMatchObject({ turns: 2, input: 1500, output: 300, costUsd: 0.12 });
  } finally {
    await control.dispose();
  }
});

test("SDK cold resume honors ResumeOptions.effort, listModels reads supportedModels, and image attachments become content blocks", async () => {
  const dir = await tempDir("claude-sdk-attach");
  const pngPath = join(dir, "dot.png");
  const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  await writeFile(pngPath, Buffer.from(pngBase64, "base64"));

  const seenOptions: Array<Record<string, unknown>> = [];
  const seenMessages: unknown[] = [];
  let supportedCalls = 0;

  const query: NonNullable<ConstructorParameters<typeof ClaudeSdkControl>[0]["query"]> = ({ prompt, options }) => {
    seenOptions.push(options as unknown as Record<string, unknown>);
    return {
      interrupt: async () => {},
      close: () => {},
      supportedModels: async () => {
        supportedCalls += 1;
        return [
          {
            value: "default",
            resolvedModel: "claude-opus-4-7",
            displayName: "Claude Opus 4.7",
            description: "Default",
            supportsEffort: true,
          },
          {
            value: "claude-haiku-4-5",
            displayName: "Claude Haiku 4.5",
            description: "Fast",
            supportsEffort: false,
          },
        ];
      },
      async *[Symbol.asyncIterator]() {
        for await (const msg of prompt) {
          seenMessages.push(msg.message.content);
          yield {
            type: "system",
            subtype: "init",
            session_id: "sdk-a1",
            model: "claude-opus-4-7",
            tools: [],
            uuid: randomUUID(),
          } as unknown as SDKMessage;
          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            result: "ok",
            session_id: "sdk-a1",
            uuid: randomUUID(),
          } as unknown as SDKResultMessage;
        }
      },
    };
  };

  const control = new ClaudeSdkControl({ harness: harnessId("claude-sdk-fake"), query });
  try {
    // File attachments are refused with Unsupported before starting.
    await expect(
      control.start({
        prompt: { sections: [{ id: "p", tier: "volatile", text: "see file" }], attachments: [{ kind: "file", source: { path: pngPath } }] },
      }),
    ).rejects.toBeInstanceOf(Unsupported);

    const { session: id } = await control.start({
      effort: "low",
      prompt: {
        sections: [{ id: "p", tier: "volatile", text: "look" }],
        attachments: [{ kind: "image", source: { path: pngPath } }],
      },
    });
    expect(seenOptions.at(-1)?.effort).toBe("low");
    expect(seenMessages[0]).toEqual([
      { type: "text", text: "look" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: pngBase64 } },
    ]);

    const models = await control.listModels();
    expect(models).toEqual([
      { id: "claude-opus-4-7", name: "Claude Opus 4.7", provider: "anthropic", reasoning: true, default: true },
      { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic", reasoning: false },
    ]);
    expect(supportedCalls).toBe(1);

    await control.send(id, "another", {
      attachments: [{ kind: "image", source: { base64: pngBase64, mime: "image/jpeg" } }],
    });
    while ((await control.state(id)) === "running") await Bun.sleep(5);
    expect(seenMessages[1]).toEqual([
      { type: "text", text: "another" },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: pngBase64 } },
    ]);

    // Cold resume honors ResumeOptions.effort and caches listModels after close.
    await control.close(id);
    expect(await control.listModels()).toEqual(models);
    await expect(control.resume(id, { effort: "bogus" })).rejects.toBeInstanceOf(Unsupported);
    await control.resume(id, { effort: "xhigh", prompt: promptFromText("resumed") });
    expect(seenOptions.at(-1)?.effort).toBe("xhigh");
  } finally {
    await control.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
