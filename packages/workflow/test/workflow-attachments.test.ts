// Workflow prompt and session attachment forwarding and type-checking.
//
// Proves:
//   1. `workflow.check` accepts `attachments` in `session.turn`, `session.ask`, `session.send`,
//      `session.startTurn`, and structured prompts, and rejects invalid attachment kinds.
//   2. A workflow calling `session.turn(prompt, { schema, attachments })` against a non-native
//      harness (`structuredOutput: false`, `attachments: { image: true, file: false }`) resolves
//      artifact image attachments and delivers them through `send` on turn 1 without re-sending
//      on schema-fix retries.
//   3. `session.send` merges structured prompt attachments and option attachments in order.

import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { actionName } from "@niwa-labs/core";
import { harnessId, harnessKind, machineId, sessionId } from "@niwa-labs/harness";
import type { Harness, LifeEvent, SendOptions, SessionControl, SessionId } from "@niwa-labs/harness";
import { SUBMIT_ANSWER_ACTION } from "@niwa-labs/sessions/records";
import { createNiwa, eventually, openBoxes, sessions, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import { workflow, workflowCheck } from "../src/index.ts";
import type { RunStatus } from "../src/status.ts";

const HARNESS = harnessId("vision-pi");
const START = actionName("workflow.start");
const WAIT = actionName("workflow.wait");
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x05, 0x06, 0x07]);
const PNG_BASE64 = PNG_BYTES.toString("base64");

class VisionControl implements SessionControl {
  readonly sends: Array<{ native: string; message: string; options: SendOptions | undefined }> = [];
  private counter = 0;
  private turn = 0;
  private readonly open: Array<{ turn: number; native: string }> = [];
  private readonly streams = new Map<string, ReadableStreamDefaultController<LifeEvent>>();

  async start(): Promise<{ session: SessionId }> {
    this.counter += 1;
    return { session: sessionId(HARNESS, `vision-${String(this.counter)}`) };
  }

  async resume(): Promise<void> {}

  async close(id: SessionId): Promise<void> {
    this.streams.get(id.native)?.close();
    this.streams.delete(id.native);
  }

  async send(id: SessionId, message: string, options?: SendOptions) {
    this.sends.push({ native: id.native, message, options });
    const turn = ++this.turn;
    this.open.push({ turn, native: id.native });
    this.streams.get(id.native)?.enqueue({ kind: "turn-started", turn });
    return { status: "started" as const, turn };
  }

  settle(answer: string): void {
    const next = this.open.shift();
    const stream = next === undefined ? undefined : this.streams.get(next.native);
    if (next === undefined || stream === undefined) return;
    stream.enqueue({ kind: "turn-ended", turn: next.turn, answer });
  }

  async interrupt(): Promise<void> {}

  async ask<T>(): Promise<{ session: SessionId; value: T; at: never }> {
    throw new Error("vision-pi is non-native and must not call control.ask");
  }

  async *life(id: SessionId): AsyncIterable<LifeEvent> {
    const stream = new ReadableStream<LifeEvent>({
      start: (controller) => {
        this.streams.set(id.native, controller);
      },
    });
    yield* stream;
  }

  async state(): Promise<"running" | "idle" | "unknown"> {
    return "idle";
  }
}

const instance: Harness = {
  id: HARNESS,
  kind: harnessKind("pi"),
  machine: machineId("machine-1"),
  home: "/tmp/vision-home",
  sides: {
    control: {
      start: true,
      resume: true,
      send: true,
      interrupt: true,
      ask: true,
      structuredOutput: false,
      attachments: { image: true, file: false },
      launch: { model: false, effort: [], modes: [] },
      tools: { niwaOnly: true, allow: true },
    },
  },
};

const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const home of homes.splice(0)) await home.cleanup();
}, 30_000);

async function served(): Promise<{ host: Host; home: string; control: VisionControl }> {
  const home = await tempHome();
  homes.push(home);
  const control = new VisionControl();
  const host = createNiwa({ home: home.path });
  host.use(sessions({ harnesses: [{ instance, control }], sandbox: openBoxes(), niwaMcp: { command: "niwa", args: ["mcp"] } }));
  host.use(workflow({ harnesses: [HARNESS] }));
  await host.serve();
  hosts.push(host);
  return { host, home: home.path, control };
}

async function scriptIn(home: string, name: string, lines: readonly string[]): Promise<string> {
  await mkdir(home, { recursive: true });
  const file = join(home, name);
  await writeFile(file, lines.join("\n"));
  return file;
}

const statusOf = async (host: Host, run: string): Promise<RunStatus> =>
  (await host.call(WAIT, { run, timeoutMs: 20_000 })) as RunStatus;

test("workflow.check accepts attachments on session.turn, session.ask, session.send, session.startTurn, and structured prompts", async () => {
  const { host, home } = await served();
  const uses = '["session.start.vision-pi", "session.ask", "session.turn-send", "session.turn-wait", "session.end"]';

  const good = await scriptIn(home, "attachments-good.ts", [
    "const ArtifactSchema = z.object({ digest: z.string(), size: z.number(), type: z.string() });",
    "const LabelSchema = z.object({ label: z.string() });",
    `export default workflow({ uses: ${uses}, input: z.object({ shot: ArtifactSchema }), output: z.string() }, async (input) => {`,
    '  const img = { kind: "image" as const, source: { artifact: input.shot }, name: "shot.png" };',
    '  const inlineImg = { kind: "image" as const, source: { base64: "AA==", mime: "image/png" } };',
    '  const s = session({ harness: "vision-pi", label: "reviewer" });',
    '  const a = await s.turn("inspect", { label: "t1", schema: LabelSchema, attachments: [img] });',
    '  const b = await s.ask("confirm", { label: "t2", attachments: [inlineImg] });',
    '  const t1 = await s.send("follow up", { label: "t3", schema: LabelSchema, attachments: [img] });',
    '  const t2 = await s.startTurn({ sections: [{ id: "q", tier: "volatile", text: "check" }], attachments: [img] }, { label: "t4", attachments: [inlineImg] });',
    "  const r1 = await t1.wait();",
    "  const r2 = await t2.wait();",
    '  const oneShot = await ask({ harness: "vision-pi", label: "one", schema: LabelSchema }, { sections: [{ id: "q", tier: "volatile", text: "once" }], attachments: [img] });',
    "  await s.end();",
    "  return a.label + b.answer + r1.label + r2 + oneShot.label;",
    "});",
  ]);
  const checkedGood = await host.call(workflowCheck, { file: good });
  expect(checkedGood.errors ?? []).toEqual([]);
  expect(checkedGood.ok).toBe(true);

  const bad = await scriptIn(home, "attachments-bad.ts", [
    `export default workflow({ uses: ${uses}, output: z.string() }, async () => {`,
    '  const s = session({ harness: "vision-pi", label: "reviewer" });',
    '  const a = await s.turn("inspect", { attachments: [{ kind: "video", source: { base64: "AA==", mime: "video/mp4" } }] });',
    "  await s.end();",
    "  return a.answer;",
    "});",
  ]);
  const checkedBad = await host.call(workflowCheck, { file: bad });
  expect(checkedBad.ok).toBe(false);
  expect((checkedBad.errors ?? []).some((err) => /^TS/.test(err.code))).toBe(true);
}, 30_000);

test("workflow session.turn and session.send forward resolved image attachments to a non-native session", async () => {
  const { host, home, control } = await served();
  const stored = host.artifacts.put(PNG_BYTES, "image/png");
  const uses = '["session.start.vision-pi", "session.ask", "session.turn-send", "session.turn-wait", "session.end"]';

  const file = await scriptIn(home, "vision-flow.ts", [
    "const ArtifactSchema = z.object({ digest: z.string(), size: z.number(), type: z.string() });",
    "const InspectSchema = z.object({ label: z.string() });",
    "const CountSchema = z.object({ count: z.number() });",
    `export default workflow({ uses: ${uses}, input: z.object({ shot: ArtifactSchema }), output: z.object({ label: z.string(), count: z.number() }) }, async (input) => {`,
    '  const s = session({ harness: "vision-pi", label: "inspector" });',
    '  const first = await s.turn("describe screenshot", {',
    '    label: "turn-1",',
    "    schema: InspectSchema,",
    '    attachments: [{ kind: "image", source: { artifact: input.shot }, name: "screen.png" }],',
    "  });",
    "  const secondTurn = await s.send(",
    '    { sections: [{ id: "q", tier: "volatile", text: "count panels" }], attachments: [{ kind: "image", source: { artifact: input.shot }, name: "from-prompt.png" }] },',
    "    {",
    '      label: "send-2",',
    "      schema: CountSchema,",
    `      attachments: [{ kind: "image", source: { base64: ${JSON.stringify(PNG_BASE64)}, mime: "image/png" }, name: "from-opts.png" }],`,
    "    },",
    "  );",
    "  const second = await secondTurn.wait();",
    "  await s.end();",
    "  return { label: first.label, count: second.count };",
    "});",
  ]);

  const { run } = (await host.call(START, { file, args: { shot: stored } })) as { run: string };

  // Turn 1 (`session.turn` -> non-native `session.ask`): artifact resolves to base64 on initial send.
  await eventually(() => control.sends.length === 1);
  expect(control.sends[0]?.options?.attachments).toEqual([
    { kind: "image", source: { base64: PNG_BASE64, mime: "image/png" }, name: "screen.png" },
  ]);
  const questionId = /Question id: (\S+)/.exec(control.sends[0]!.message)?.[1];
  expect(questionId).toBeDefined();

  // Schema retry rejects without re-sending images, then valid answer resolves turn 1.
  await expect(
    host.call(actionName(SUBMIT_ANSWER_ACTION), { question: questionId!, value: { label: 42 } }),
  ).rejects.toThrow(/not valid/);
  expect(control.sends).toHaveLength(1);
  expect(
    await host.call(actionName(SUBMIT_ANSWER_ACTION), { question: questionId!, value: { label: "login-form" } }),
  ).toEqual({ accepted: true });

  // Turn 2 (`session.send`): merges structured prompt attachments + option attachments in order.
  await eventually(() => control.sends.length === 2);
  expect(control.sends[1]?.options?.attachments).toEqual([
    { kind: "image", source: { base64: PNG_BASE64, mime: "image/png" }, name: "from-prompt.png" },
    { kind: "image", source: { base64: PNG_BASE64, mime: "image/png" }, name: "from-opts.png" },
  ]);
  // Settle turn 1 (open in VisionControl) and turn 2 with its JSON answer.
  control.settle("done");
  control.settle('{"count": 2}');

  const done = await statusOf(host, run);
  expect(done.outcome).toEqual({ status: "done", result: { label: "login-form", count: 2 } });
}, 30_000);
