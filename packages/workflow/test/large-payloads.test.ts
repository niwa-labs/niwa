// End-to-end large payloads: parallel scouts, a combined prompt, run args and an answer that each
// exceed the size a record may hold.
//
// Proves that the whole chain keeps compact artifact references in the journal and in the workflow
// SQLite rows while every consumer reads the full value back: the script (run args and scout
// answers), workflow.inspect bounds its response and offers chunk retrieval pointers that rebuild
// every byte, a host restart still reads the artifacts, a replay of the run reuses every step
// without calling the harness, and a revision reuses the cached parallel scouts while rerunning the
// changed combine calls with sha256 input hashes.

import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { ARTIFACT_THRESHOLD, stableJson } from "@niwa-labs/core";
import type { ArtifactRef, ArtifactStore, StoredRecord } from "@niwa-labs/core";
import { harnessId, machineId } from "@niwa-labs/harness";
import type { AskAnswer, AskOptions, DeliveryReceipt, Harness, LifeEvent, SessionControl, SessionId, StartOptions } from "@niwa-labs/harness";
import { SessionTurnResult, SessionTurnSettled } from "@niwa-labs/sessions/records";
import { createNiwa, eventually, openBoxes, sessions, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import { workflow, workflowInspect, workflowResume, workflowRevise, workflowStart, workflowWait } from "../src/index.ts";
import type { WorkflowInspection } from "../src/inspect.ts";
import type { RevisionSummary } from "../src/contracts.ts";
import type { RunStatus } from "../src/status.ts";

const HARNESS = harnessId("payload-harness");
const SCOUT_COUNT = 6;
/** Each scout answer is larger than 60 KiB. */
const SCOUT_BYTES = 72 * 1024;
/** The run arguments are larger than 400 KiB. */
const SEED_BYTES = 420 * 1024;
/** The session answer is larger than 400 KiB. */
const ANSWER_BYTES = 420 * 1024;
/** Chunk size for workflow.inspect field retrieval (the contract allows 1024..65536). */
const CHUNK_BYTES = 64 * 1024;
const REVISION_ONE = "revision-one";
const REVISION_TWO = "revision-two";

const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0).reverse()) await host.close().catch(() => {});
  for (const home of homes.splice(0).reverse()) await home.cleanup();
}, 60_000);

function repeated(prefix: string, fill: string, bytes: number): string {
  return (prefix + fill.repeat(bytes)).slice(0, bytes);
}

const seedText = (): string => repeated("SEED:", "0123456789abcdef", SEED_BYTES);
const scoutAnswer = (index: number): string => repeated(`scout-${String(index)}:`, "abcdefghijklmnopqrstuvwxyz", SCOUT_BYTES);
const bigAnswer = (): string => repeated("ANSWER:", "ABCDEFGHIJKLMNOPQRSTUVWXYZ", ANSWER_BYTES);
const scoutKey = (index: number): string => `p1.${String(index)}.label:scout-${String(index)}`;
const scoutPrompt = (index: number, seed: string): string =>
  `scout ${String(index)}:${index === 1 ? seed : seed.slice(0, 128)}`;
const promptTextOf = (input: { prompt?: unknown }): string => {
  const prompt = input.prompt;
  if (typeof prompt === "string") return prompt;
  const sections = (prompt as { sections?: Array<{ text?: unknown }> } | undefined)?.sections;
  return Array.isArray(sections)
    ? sections.map((section) => (typeof section.text === "string" ? section.text : "")).join("\n\n")
    : "";
};

function combinedPrompt(responses: readonly string[], seed: string, revision: string): string {
  return [
    "# combined",
    ...responses.map((answer, index) => `## scout ${String(index)}\n${answer}`),
    `## seed\n${seed}`,
    `## revision\n${revision}`,
  ].join("\n\n");
}

const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");
const inputHashOf = (action: string, input: unknown): string => sha256Hex(stableJson({ action, input }));
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const artifactsOf = (host: Host): ArtifactStore => (host as unknown as { artifacts: ArtifactStore }).artifacts;
const readArtifact = (host: Host, ref: ArtifactRef): string => decode(artifactsOf(host).read(ref));

function querySqlite<T>(homePath: string, sql: string, ...params: unknown[]): T[] {
  const db = new Database(join(homePath, "journal.db"), { readonly: true });
  try {
    return db.query(sql).all(...(params as [])) as T[];
  } finally {
    db.close();
  }
}

/** The fake control side: scouts meet at a barrier so they are proven to run in parallel. */
class PayloadControl implements SessionControl {
  readonly asked: string[] = [];
  readonly sent: string[] = [];
  starts = 0;
  scoutMost = 0;
  private scoutInFlight = 0;
  private scoutReleased = false;
  private readonly scoutWaiters: Array<() => void> = [];
  private counter = 0;
  private turn = 0;
  private readonly streams = new Map<string, ReadableStreamDefaultController<LifeEvent>>();
  private readonly pending = new Map<string, LifeEvent[]>();

  async start(_options: StartOptions): Promise<{ session: SessionId }> {
    this.starts += 1;
    this.counter += 1;
    return { session: { harness: HARNESS, native: `payload-${String(this.counter)}` as never } };
  }

  async resume(): Promise<void> {}

  async send(id: SessionId, message: string): Promise<DeliveryReceipt> {
    this.sent.push(message);
    const turn = ++this.turn;
    this.enqueue(id.native, { kind: "turn-started", turn });
    this.enqueue(id.native, { kind: "turn-ended", turn, outcome: "completed", answer: bigAnswer() });
    return { status: "started" as const, turn };
  }

  async interrupt(): Promise<void> {}

  async ask<T>(id: SessionId, options: AskOptions<T>): Promise<AskAnswer<T>> {
    const prompt = options.prompt.sections.map((section) => section.text).join("\n\n");
    this.asked.push(prompt);
    if (prompt.startsWith("scout ")) {
      if (!this.scoutReleased) {
        this.scoutInFlight += 1;
        this.scoutMost = Math.max(this.scoutMost, this.scoutInFlight);
        await new Promise<void>((resolve) => {
          this.scoutWaiters.push(resolve);
          if (this.scoutWaiters.length >= SCOUT_COUNT) {
            this.scoutReleased = true;
            for (const release of this.scoutWaiters.splice(0)) release();
          }
        });
        this.scoutInFlight -= 1;
      }
      const index = Number(/^scout (\d+):/.exec(prompt)?.[1] ?? "-1");
      return { session: id, value: options.schema.parse({ answer: scoutAnswer(index) }) as T, at: 0 as never };
    }
    return { session: id, value: options.schema.parse({ answer: bigAnswer() }) as T, at: 0 as never };
  }

  async close(id: SessionId): Promise<void> {
    const stream = this.streams.get(id.native);
    this.streams.delete(id.native);
    this.pending.delete(id.native);
    try {
      stream?.close();
    } catch {
      // The stream was already closed by its reader.
    }
  }

  async *life(id: SessionId): AsyncIterable<LifeEvent> {
    const stream = new ReadableStream<LifeEvent>({
      start: (controller) => {
        this.streams.set(id.native, controller);
        for (const event of this.pending.get(id.native) ?? []) controller.enqueue(event);
        this.pending.delete(id.native);
      },
    });
    yield* stream;
  }

  async state(): Promise<"running" | "idle" | "unknown"> {
    return "idle";
  }

  private enqueue(native: string, event: LifeEvent): void {
    const stream = this.streams.get(native);
    if (stream !== undefined) {
      stream.enqueue(event);
      return;
    }
    this.pending.set(native, [...(this.pending.get(native) ?? []), event]);
  }
}

const instance: Harness = {
  id: HARNESS,
  kind: "fake-kind" as never,
  machine: machineId("machine-1"),
  home: "/tmp/payload-home",
  sides: {
    control: {
      start: true,
      resume: true,
      send: true,
      interrupt: true,
      ask: true,
      structuredOutput: true,
      launch: { model: false, effort: [], modes: [] },
    },
  },
};

async function boot(homePath: string, control: PayloadControl): Promise<Host> {
  const host = createNiwa({ home: homePath });
  host.use(sessions({ sandbox: openBoxes(), harnesses: [{ instance, control }] }));
  host.use(workflow({ harnesses: [HARNESS] }));
  await host.serve();
  hosts.push(host);
  return host;
}

function scriptSource(revision: string, sessionLabel: string): string {
  return [
    "export default workflow({",
    `  uses: ["session.start.${HARNESS}", "session.ask", "session.turn-send", "session.turn-wait", "session.end"],`,
    "  input: z.object({ seed: z.string() }),",
    "  output: z.json(),",
    "}, async (input) => {",
    `  const SCOUTS = ${String(SCOUT_COUNT)};`,
    `  const REVISION = ${JSON.stringify(revision)};`,
    `  const SESSION_LABEL = ${JSON.stringify(sessionLabel)};`,
    "  const responses = await parallel(Array.from({ length: SCOUTS }, (_, index) => () =>",
    '    ask({ harness: "payload-harness", label: "scout-" + index }, "scout " + index + ":" + (index === 1 ? input.seed : input.seed.slice(0, 128)))',
    "  ));",
    "  const combined = [",
    '    "# combined",',
    '    ...responses.map((response, index) => "## scout " + index + "\\n" + response.answer),',
    '    "## seed\\n" + input.seed,',
    '    "## revision\\n" + REVISION,',
    '  ].join("\\n\\n");',
    '  const conversation = session({ harness: "payload-harness", label: SESSION_LABEL });',
    '  const asked = await conversation.ask(combined, { label: "combine-ask" });',
    '  const turn = await conversation.send(combined, { label: "combine-send" });',
    '  const tracked = await turn.wait({ label: "combine-wait" });',
    '  await conversation.end({ label: "combine-end" });',
    "  return {",
    "    seedBytes: input.seed.length,",
    "    seedHead: input.seed.slice(0, 16),",
    "    seedTail: input.seed.slice(-16),",
    "    scouts: responses.map((response) => ({",
    "      bytes: response.answer.length,",
    "      head: response.answer.slice(0, 16),",
    "      tail: response.answer.slice(-16),",
    "    })),",
    "    combinedBytes: combined.length,",
    "    asked: { bytes: asked.answer.length, head: asked.answer.slice(0, 16), tail: asked.answer.slice(-16) },",
    "    tracked: { bytes: tracked.length, head: tracked.slice(0, 16), tail: tracked.slice(-16) },",
    "    revision: REVISION,",
    "  };",
    "});",
    "",
  ].join("\n");
}

function expectedSummary(seed: string, revision: string) {
  const answers = scoutedAnswers();
  const combined = combinedPrompt(answers, seed, revision);
  const answer = bigAnswer();
  return {
    seedBytes: seed.length,
    seedHead: seed.slice(0, 16),
    seedTail: seed.slice(-16),
    scouts: answers.map((one) => ({ bytes: one.length, head: one.slice(0, 16), tail: one.slice(-16) })),
    combinedBytes: combined.length,
    asked: { bytes: answer.length, head: answer.slice(0, 16), tail: answer.slice(-16) },
    tracked: { bytes: answer.length, head: answer.slice(0, 16), tail: answer.slice(-16) },
    revision,
  };
}

const scoutedAnswers = (): string[] => Array.from({ length: SCOUT_COUNT }, (_, index) => scoutAnswer(index));

async function waitRun(host: Host, run: string): Promise<RunStatus> {
  const status = (await host.call(workflowWait, { run, timeoutMs: 45_000 })) as RunStatus;
  if (status.state !== "finished" || status.outcome?.status !== "done") {
    throw new Error(
      `run ${run} did not finish done: ${JSON.stringify({ state: status.state, reason: status.reason, outcome: status.outcome })}`,
    );
  }
  return status;
}

function doneResult(status: RunStatus): unknown {
  return status.outcome?.status === "done" ? status.outcome.result : undefined;
}

async function inspect(host: Host, input: Record<string, unknown>): Promise<WorkflowInspection> {
  return (await host.call(workflowInspect, input as never)) as WorkflowInspection;
}

interface ChunkPage {
  readonly chunk?: { readonly field: string; readonly offsetBytes: number; readonly text: string; readonly nextOffsetBytes?: number; readonly totalBytes: number };
}

/** Read one large inspected field chunk by chunk and rebuild its exact UTF-8 text. */
async function readChunked(
  host: Host,
  run: string,
  request: { readonly field: "prompt" | "args" | "result"; readonly step?: string },
): Promise<{ text: string; totalBytes: number; chunks: number }> {
  let offset = 0;
  let text = "";
  let totalBytes: number | undefined;
  let chunks = 0;
  for (;;) {
    const page = (await host.call(workflowInspect, {
      run,
      ...(request.step === undefined ? {} : { step: request.step }),
      field: request.field,
      offsetBytes: offset,
      maxBytes: CHUNK_BYTES,
    } as never)) as ChunkPage;
    const chunk = page.chunk;
    if (chunk === undefined) throw new Error(`no chunk returned for ${request.field} of ${request.step ?? run} at ${String(offset)}`);
    expect(chunk.field).toBe(request.field);
    expect(chunk.offsetBytes).toBe(offset);
    totalBytes ??= chunk.totalBytes;
    expect(chunk.totalBytes).toBe(totalBytes);
    expect(Buffer.byteLength(JSON.stringify(chunk), "utf8")).toBeLessThanOrEqual(CHUNK_BYTES);
    text += chunk.text;
    chunks += 1;
    expect(chunks).toBeLessThan(400);
    if (chunk.nextOffsetBytes === undefined) break;
    expect(chunk.nextOffsetBytes).toBeGreaterThan(offset);
    offset = chunk.nextOffsetBytes;
  }
  return { text, totalBytes: totalBytes ?? 0, chunks };
}

function finishedRecord(records: readonly StoredRecord[], run: string): StoredRecord {
  const found = records.filter((row) => row.type === "workflow.run.finished" && (row.data as { run?: string }).run === run);
  if (found.length === 0) throw new Error(`no workflow.run.finished for ${run}`);
  return found[found.length - 1]!;
}

function startedStep(records: readonly StoredRecord[], run: string, key: string): Record<string, unknown> & {
  action: string;
  input?: unknown;
  inputArtifact?: ArtifactRef;
  inputHash: string;
} {
  const found = records.filter(
    (row) =>
      row.type === "workflow.step.started" &&
      (row.data as { run?: string }).run === run &&
      (row.data as { key?: string }).key === key,
  );
  if (found.length !== 1) throw new Error(`expected one step.started for ${key} in ${run}, got ${String(found.length)}`);
  return found[0]!.data as Record<string, unknown> & { action: string; input?: unknown; inputArtifact?: ArtifactRef; inputHash: string };
}

function settledStep(records: readonly StoredRecord[], run: string, key: string): Record<string, unknown> {
  const found = records.filter(
    (row) =>
      row.type === "workflow.step.settled" &&
      (row.data as { run?: string }).run === run &&
      (row.data as { key?: string }).key === key,
  );
  if (found.length === 0) throw new Error(`no step.settled for ${key} in ${run}`);
  return found[found.length - 1]!.data as Record<string, unknown>;
}

/** Assert every workflow record of the run is compact (oversized values live in artifacts). */
function expectCompactWorkflowRecords(records: readonly StoredRecord[], run: string): void {
  const types = new Set([
    "workflow.run.requested",
    "workflow.run.started",
    "workflow.step.started",
    "workflow.step.settled",
    "workflow.step.reused",
    "workflow.run.finished",
  ]);
  const rows = records.filter((row) => types.has(row.type) && (row.data as { run?: string }).run === run);
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    expect(Buffer.byteLength(JSON.stringify(row.data), "utf8")).toBeLessThan(ARTIFACT_THRESHOLD);
  }
}

test("large parallel scout payloads, run args and answers stay compact artifacts through inspect retrieval and host restart", async () => {
  const home = await tempHome();
  homes.push(home);
  const control = new PayloadControl();
  const host = await boot(home.path, control);
  const file = join(home.path, "payload.js");
  await writeFile(file, scriptSource(REVISION_ONE, "combine"));
  const seed = seedText();
  const args = { seed };
  const answers = scoutedAnswers();
  const combined = combinedPrompt(answers, seed, REVISION_ONE);
  const answer = bigAnswer();
  const summary = expectedSummary(seed, REVISION_ONE);

  expect(seed.length).toBeGreaterThan(400 * 1024);
  expect(answer.length).toBeGreaterThan(400 * 1024);
  expect(combined.length).toBeGreaterThan(400 * 1024);
  for (const one of answers) expect(one.length).toBeGreaterThan(60 * 1024);

  const started = (await host.call(workflowStart, { file, args })) as { run: string };
  const run = started.run;
  const status = await waitRun(host, run);
  expect(doneResult(status)).toEqual(summary);
  expect(control.scoutMost).toBe(SCOUT_COUNT);
  expect(control.starts).toBe(SCOUT_COUNT + 1);
  const askedScouts = control.asked.filter((prompt) => prompt.startsWith("scout ")).sort();
  expect(askedScouts).toEqual(
    answers.map((_, index) => scoutPrompt(index, seed)).sort(),
  );
  expect(control.asked.filter((prompt) => prompt.startsWith("# combined"))).toEqual([combined]);
  expect(control.sent).toEqual([combined]);
  const askedAfterFirstRun = control.asked.length;
  const sentAfterFirstRun = control.sent.length;
  const startsAfterFirstRun = control.starts;

  await eventually(
    async () => (await host.records.read()).some((row) => row.type === SessionTurnSettled.name),
    10_000,
    "the tracked turn should settle into the journal",
  );
  let records = await host.records.read();
  expectCompactWorkflowRecords(records, run);

  // The run args are kept as an artifact in both run records.
  const expectedArgsJson = JSON.stringify(args);
  const expectedArgsBytes = Buffer.byteLength(expectedArgsJson, "utf8");
  expect(expectedArgsBytes).toBeGreaterThan(400 * 1024);
  for (const type of ["workflow.run.requested", "workflow.run.started"]) {
    const row = records.find((one) => one.type === type && (one.data as { run?: string }).run === run);
    expect(row).toBeDefined();
    const data = row!.data as { args?: unknown; argsArtifact?: ArtifactRef };
    expect(data.args).toBeUndefined();
    expect(data.argsArtifact).toBeDefined();
    expect(data.argsArtifact!.size).toBe(expectedArgsBytes);
    expect(readArtifact(host, data.argsArtifact!)).toBe(expectedArgsJson);
  }

  // Every scout answer is >60 KiB and lives in an artifact, not inline.
  for (let index = 0; index < SCOUT_COUNT; index += 1) {
    const key = scoutKey(index);
    const start = startedStep(records, run, key);
    expect(start.action).toBe(`session.start.${HARNESS}`);
    expect(start.branch).toBe(`p1.${String(index)}`);
    const settled = settledStep(records, run, key);
    const outcome = settled.outcome as { status: string; artifact?: ArtifactRef; value?: unknown };
    expect(outcome.status).toBe("completed");
    expect(outcome.value).toBeUndefined();
    expect(outcome.artifact).toBeDefined();
    const expectedOutcomeJson = JSON.stringify({ answer: answers[index] });
    expect(outcome.artifact!.size).toBe(Buffer.byteLength(expectedOutcomeJson, "utf8"));
    expect(outcome.artifact!.size).toBeGreaterThan(60 * 1024);
    expect(readArtifact(host, outcome.artifact!)).toBe(expectedOutcomeJson);
    const read = await readChunked(host, run, { step: key, field: "result" });
    expect(read.text).toBe(expectedOutcomeJson);
  }

  // The >400 KiB ask prompt, send message, and answer inputs are artifacts with sha256 input hashes.
  const askKey = "label:combine-ask";
  const askStart = startedStep(records, run, askKey);
  expect(askStart.action).toBe("session.ask");
  expect(askStart.input).toBeUndefined();
  expect(askStart.inputArtifact).toBeDefined();
  const askInputJson = readArtifact(host, askStart.inputArtifact!);
  const askInput = JSON.parse(askInputJson) as { session: string; prompt: { sections: Array<{ text: string }> }; schema: unknown };
  expect(askInput.prompt.sections.map((section) => section.text).join("\n\n")).toBe(combined);
  expect(Buffer.byteLength(askInputJson, "utf8")).toBeGreaterThan(400 * 1024);
  expect(askStart.inputHash).toMatch(/^[0-9a-f]{64}$/);
  expect(askStart.inputHash).toBe(inputHashOf("session.ask", askInput));

  const sendKey = "label:combine-send";
  const sendStart = startedStep(records, run, sendKey);
  expect(sendStart.action).toBe("session.turn-send");
  expect(sendStart.input).toBeUndefined();
  expect(sendStart.inputArtifact).toBeDefined();
  const sendInputJson = readArtifact(host, sendStart.inputArtifact!);
  const sendInput = JSON.parse(sendInputJson) as { session: string; message: string };
  expect(sendInput.message).toBe(combined);
  expect(Buffer.byteLength(sendInputJson, "utf8")).toBeGreaterThan(400 * 1024);
  expect(sendStart.inputHash).toMatch(/^[0-9a-f]{64}$/);
  expect(sendStart.inputHash).toBe(inputHashOf("session.turn-send", sendInput));

  const expectedAskResultJson = JSON.stringify({ value: { answer } });
  const askSettled = settledStep(records, run, askKey).outcome as { status: string; artifact?: ArtifactRef; value?: unknown };
  expect(askSettled.status).toBe("completed");
  expect(askSettled.value).toBeUndefined();
  expect(askSettled.artifact).toBeDefined();
  expect(askSettled.artifact!.size).toBe(Buffer.byteLength(expectedAskResultJson, "utf8"));
  expect(readArtifact(host, askSettled.artifact!)).toBe(expectedAskResultJson);

  const expectedWaitResultJson = JSON.stringify({ status: "completed", value: answer });
  const waitSettled = settledStep(records, run, "label:combine-wait").outcome as { status: string; artifact?: ArtifactRef; value?: unknown };
  expect(waitSettled.status).toBe("completed");
  expect(waitSettled.value).toBeUndefined();
  expect(waitSettled.artifact).toBeDefined();
  expect(waitSettled.artifact!.size).toBe(Buffer.byteLength(expectedWaitResultJson, "utf8"));
  expect(readArtifact(host, waitSettled.artifact!)).toBe(expectedWaitResultJson);

  // The tracked turn answer is kept in sessions artifacts, not in its records.
  const turnResults = records.filter((row) => row.type === SessionTurnResult.name);
  expect(turnResults).toHaveLength(1);
  const turnResult = turnResults[0]!.data as { how: string; answer?: string; answerArtifact?: ArtifactRef };
  expect(turnResult.how).toBe("completed");
  expect(turnResult.answer).toBeUndefined();
  expect(turnResult.answerArtifact).toBeDefined();
  expect(turnResult.answerArtifact!.size).toBe(ANSWER_BYTES);
  expect(readArtifact(host, turnResult.answerArtifact!)).toBe(answer);
  expect(Buffer.byteLength(JSON.stringify(turnResults[0]!.data), "utf8")).toBeLessThan(ARTIFACT_THRESHOLD);

  const turnSettledRows = records.filter((row) => row.type === SessionTurnSettled.name);
  expect(turnSettledRows).toHaveLength(1);
  const turnSettled = turnSettledRows[0]!.data as { result?: { status?: string; value?: unknown; valueArtifact?: ArtifactRef } };
  expect(turnSettled.result?.status).toBe("completed");
  expect(turnSettled.result?.value).toBeUndefined();
  expect(turnSettled.result?.valueArtifact).toBeDefined();
  expect(JSON.parse(readArtifact(host, turnSettled.result!.valueArtifact!))).toBe(answer);
  expect(Buffer.byteLength(JSON.stringify(turnSettledRows[0]!.data), "utf8")).toBeLessThan(ARTIFACT_THRESHOLD);

  // The run's final compact summary is kept inline and small.
  const finished = finishedRecord(records, run).data as { outcome: { status: string; result?: unknown } };
  expect(finished.outcome).toEqual({ status: "done", result: summary });
  expect(Buffer.byteLength(JSON.stringify(finished), "utf8")).toBeLessThan(4096);

  // Workflow DB rows hold artifact references, never the payload bytes.
  const runRows = querySqlite<{ args_json: string; args_artifact: string | null; outcome_json: string }>(
    home.path,
    "SELECT args_json, args_artifact, outcome_json FROM workflow_runs WHERE run_id = ?",
    run,
  );
  expect(runRows).toHaveLength(1);
  expect(runRows[0]!.args_json).toBe("null");
  expect(runRows[0]!.args_artifact).not.toBeNull();
  expect(Buffer.byteLength(runRows[0]!.args_artifact!, "utf8")).toBeLessThan(512);
  expect((JSON.parse(runRows[0]!.args_artifact!) as ArtifactRef).digest).toBe(
    (records.find((row) => row.type === "workflow.run.requested" && (row.data as { run?: string }).run === run)!.data as { argsArtifact: ArtifactRef }).argsArtifact.digest,
  );
  expect(runRows[0]!.outcome_json.length).toBeLessThan(4096);
  expect(JSON.parse(runRows[0]!.outcome_json)).toEqual({ status: "done", result: summary });

  const askRow = querySqlite<{ input_json: string; input_artifact: string | null; input_hash: string; outcome_json: string }>(
    home.path,
    "SELECT input_json, input_artifact, input_hash, outcome_json FROM workflow_steps WHERE run_id = ? AND key = ?",
    run,
    askKey,
  );
  expect(askRow).toHaveLength(1);
  expect(askRow[0]!.input_json).toBe("null");
  expect(askRow[0]!.input_artifact).not.toBeNull();
  expect(Buffer.byteLength(askRow[0]!.input_artifact!, "utf8")).toBeLessThan(512);
  expect(askRow[0]!.input_hash).toBe(askStart.inputHash);
  expect(askRow[0]!.outcome_json.length).toBeLessThan(1024);
  expect(JSON.parse(askRow[0]!.outcome_json)).toMatchObject({ status: "completed", artifact: { digest: expect.stringMatching(/^sha256:/) } });

  const sendRow = querySqlite<{ input_json: string; input_artifact: string | null }>(
    home.path,
    "SELECT input_json, input_artifact FROM workflow_steps WHERE run_id = ? AND key = ?",
    run,
    sendKey,
  );
  expect(sendRow).toHaveLength(1);
  expect(sendRow[0]!.input_json).toBe("null");
  expect(sendRow[0]!.input_artifact).not.toBeNull();
  expect(Buffer.byteLength(sendRow[0]!.input_artifact!, "utf8")).toBeLessThan(512);

  const scoutRow = querySqlite<{ input_json: string; outcome_json: string }>(
    home.path,
    "SELECT input_json, outcome_json FROM workflow_steps WHERE run_id = ? AND key = ?",
    run,
    scoutKey(0),
  );
  expect(scoutRow).toHaveLength(1);
  expect(scoutRow[0]!.outcome_json.length).toBeLessThan(1024);
  expect((JSON.parse(scoutRow[0]!.outcome_json) as { artifact?: ArtifactRef }).artifact!.size).toBeGreaterThan(60 * 1024);

  const maxes = querySqlite<{ max_input: number; max_outcome: number }>(
    home.path,
    "SELECT MAX(length(input_json)) AS max_input, MAX(length(outcome_json)) AS max_outcome FROM workflow_steps WHERE run_id = ?",
    run,
  );
  expect(maxes[0]!.max_input).toBeLessThan(ARTIFACT_THRESHOLD);
  expect(maxes[0]!.max_outcome).toBeLessThan(4096);

  // Bounded defaults: inspect never returns a payload whole; it previews and points to chunk retrieval.
  const overview = await inspect(host, { run });
  const overviewJson = JSON.stringify(overview);
  expect(Buffer.byteLength(overviewJson, "utf8")).toBeLessThan(32 * 1024);
  expect(overviewJson).not.toContain(seed.slice(0, 512));
  expect(overviewJson).not.toContain(combined.slice(0, 512));
  expect(overview.origin?.args).toBeUndefined();
  expect(overview.origin?.argsTruncated).toBe(true);
  expect(overview.origin?.argsTotalBytes).toBe(expectedArgsBytes);
  expect(overview.origin?.readHint).toContain('field: "args"');
  expect(overview.origin?.readHint).toContain("offsetBytes: 0");

  const originInspection = await inspect(host, { run, section: "origin" });
  expect(originInspection.origin?.args).toBeUndefined();
  expect(originInspection.origin?.argsTruncated).toBe(true);
  expect(originInspection.origin?.argsTotalBytes).toBe(expectedArgsBytes);
  expect(originInspection.origin?.readHint).toContain('section: "origin"');
  const originChunks = await readChunked(host, run, { field: "args" });
  expect(originChunks.chunks).toBeGreaterThan(1);
  expect(originChunks.totalBytes).toBe(expectedArgsBytes);
  expect(originChunks.text).toBe(expectedArgsJson);

  const stepInspection = await inspect(host, { run, step: askKey });
  const step = stepInspection.step!;
  expect(step.id).toBeDefined();
  expect(step.prompt).toBeDefined();
  expect(step.prompt).not.toBe(combined);
  expect(step.promptTruncated).toBe(true);
  expect(step.promptTotalChars).toBe(combined.length);
  expect(step.args).toBeUndefined();
  expect(step.argsTruncated).toBe(true);
  expect(step.argsTotalBytes).toBe(Buffer.byteLength(askInputJson, "utf8"));
  expect(step.result).toBeUndefined();
  expect(step.resultTruncated).toBe(true);
  expect(step.resultTotalBytes).toBe(Buffer.byteLength(expectedAskResultJson, "utf8"));
  expect(step.readHint).toContain('field: "prompt"');
  expect(step.readHint).toContain('field: "args"');
  expect(step.readHint).toContain('field: "result"');
  expect(Buffer.byteLength(JSON.stringify(stepInspection), "utf8")).toBeLessThan(16 * 1024);

  const promptChunks = await readChunked(host, run, { step: askKey, field: "prompt" });
  expect(promptChunks.chunks).toBeGreaterThan(1);
  expect(promptChunks.totalBytes).toBe(Buffer.byteLength(combined, "utf8"));
  expect(promptChunks.text).toBe(combined);

  const askArgChunks = await readChunked(host, run, { step: askKey, field: "args" });
  expect(askArgChunks.chunks).toBeGreaterThan(1);
  expect(askArgChunks.totalBytes).toBe(Buffer.byteLength(askInputJson, "utf8"));
  expect(askArgChunks.text).toBe(askInputJson);
  expect(JSON.parse(askArgChunks.text).prompt.sections[0].text).toBe(combined);

  const askResultChunks = await readChunked(host, run, { step: askKey, field: "result" });
  expect(askResultChunks.chunks).toBeGreaterThan(1);
  expect(askResultChunks.totalBytes).toBe(Buffer.byteLength(expectedAskResultJson, "utf8"));
  expect(askResultChunks.text).toBe(expectedAskResultJson);
  expect(JSON.parse(askResultChunks.text)).toEqual({ value: { answer } });

  const sendArgChunks = await readChunked(host, run, { step: sendKey, field: "args" });
  expect(sendArgChunks.text).toBe(sendInputJson);
  expect(JSON.parse(sendArgChunks.text).message).toBe(combined);

  const waitResultChunks = await readChunked(host, run, { step: "label:combine-wait", field: "result" });
  expect(waitResultChunks.text).toBe(expectedWaitResultJson);
  expect(JSON.parse(waitResultChunks.text)).toEqual({ status: "completed", value: answer });

  // Host restart: a fresh host reads the same artifacts and serves the same bounded inspect and chunks.
  await host.close();
  hosts.splice(hosts.indexOf(host), 1);
  const restarted = await boot(home.path, control);

  const restartedOrigin = await inspect(restarted, { run, section: "origin" });
  expect(restartedOrigin.origin?.args).toBeUndefined();
  expect(restartedOrigin.origin?.argsTruncated).toBe(true);
  expect(restartedOrigin.origin?.argsTotalBytes).toBe(expectedArgsBytes);
  const restartedArgs = await readChunked(restarted, run, { field: "args" });
  expect(restartedArgs.text).toBe(expectedArgsJson);

  const restartedStep = await inspect(restarted, { run, step: askKey });
  expect(restartedStep.step?.promptTruncated).toBe(true);
  expect(restartedStep.step?.argsTruncated).toBe(true);
  expect(restartedStep.step?.resultTruncated).toBe(true);
  const restartedPrompt = await readChunked(restarted, run, { step: askKey, field: "prompt" });
  expect(restartedPrompt.text).toBe(combined);
  const restartedResult = await readChunked(restarted, run, { step: askKey, field: "result" });
  expect(restartedResult.text).toBe(expectedAskResultJson);
  expect(readArtifact(restarted, turnResult.answerArtifact!)).toBe(answer);

  // Replay after restart: the new run reuses every finished step from its journal and calls nothing.
  const replayReply = (await restarted.call(workflowResume, { run })) as { run: string; superseded?: string };
  expect(replayReply.superseded).toBe(run);
  expect(replayReply.run).not.toBe(run);
  const replayRun = replayReply.run;
  const replayStatus = await waitRun(restarted, replayRun);
  expect(doneResult(replayStatus)).toEqual(summary);
  expect(control.asked).toHaveLength(askedAfterFirstRun);
  expect(control.sent).toHaveLength(sentAfterFirstRun);
  expect(control.starts).toBe(startsAfterFirstRun);

  records = await restarted.records.read();
  expectCompactWorkflowRecords(records, replayRun);
  const reused = records.filter(
    (row) => row.type === "workflow.step.reused" && (row.data as { run?: string }).run === replayRun,
  );
  const reusedKeys = reused.map((row) => (row.data as { key: string }).key);
  expect(reusedKeys).toEqual(
    expect.arrayContaining([
      ...Array.from({ length: SCOUT_COUNT }, (_, index) => scoutKey(index)),
      "label:combine",
      askKey,
      sendKey,
      "label:combine-wait",
      "label:combine-end",
    ]),
  );
  const reusedAsk = reused.find((row) => (row.data as { key: string }).key === askKey);
  expect(reusedAsk).toBeDefined();
  const reusedAskData = reusedAsk!.data as { input?: unknown; inputArtifact?: ArtifactRef; inputHash: string; outcome: { artifact?: ArtifactRef } };
  expect(reusedAskData.input).toBeUndefined();
  expect(reusedAskData.inputArtifact).toBeDefined();
  expect(readArtifact(restarted, reusedAskData.inputArtifact!)).toBe(askInputJson);
  expect(reusedAskData.inputHash).toBe(askStart.inputHash);
  expect(reusedAskData.outcome.artifact).toBeDefined();
  expect(readArtifact(restarted, reusedAskData.outcome.artifact!)).toBe(expectedAskResultJson);

  const reusedScout = reused.find((row) => (row.data as { key: string }).key === scoutKey(0));
  expect(reusedScout).toBeDefined();
  expect((reusedScout!.data as { outcome: { artifact?: ArtifactRef } }).outcome.artifact).toBeDefined();

  const replayInspect = await inspect(restarted, { run: replayRun, step: askKey });
  expect(replayInspect.step?.reused).toBe(true);
  expect(replayInspect.step?.promptTruncated).toBe(true);
  const replayPrompt = await readChunked(restarted, replayRun, { step: askKey, field: "prompt" });
  expect(replayPrompt.text).toBe(combined);
  const replayResult = await readChunked(restarted, replayRun, { step: askKey, field: "result" });
  expect(replayResult.text).toBe(expectedAskResultJson);
  const replayOrigin = await readChunked(restarted, replayRun, { field: "args" });
  expect(replayOrigin.text).toBe(expectedArgsJson);

  expect(records.filter((row) => row.type === SessionTurnResult.name)).toHaveLength(1);
  expect(records.filter((row) => row.type === SessionTurnSettled.name)).toHaveLength(1);
}, 60_000);

test("revising a payload-heavy run reuses cached parallel scouts and reruns changed combine calls with sha256 hashes", async () => {
  const home = await tempHome();
  homes.push(home);
  const control = new PayloadControl();
  const host = await boot(home.path, control);
  const file = join(home.path, "revise-payload.js");
  const seed = seedText();
  const args = { seed };
  const answers = scoutedAnswers();
  const combinedOne = combinedPrompt(answers, seed, REVISION_ONE);
  const combinedTwo = combinedPrompt(answers, seed, REVISION_TWO);
  const answer = bigAnswer();
  const summaryOne = expectedSummary(seed, REVISION_ONE);
  const summaryTwo = expectedSummary(seed, REVISION_TWO);

  await writeFile(file, scriptSource(REVISION_ONE, "combine"));
  const first = (await host.call(workflowStart, { file, args })) as { run: string };
  const oldRun = first.run;
  const firstStatus = await waitRun(host, oldRun);
  expect(doneResult(firstStatus)).toEqual(summaryOne);

  let records = await host.records.read();
  const oldScoutStart = startedStep(records, oldRun, scoutKey(0));
  expect(oldScoutStart.inputHash).toMatch(/^[0-9a-f]{64}$/);
  expect(oldScoutStart.inputHash).toBe(inputHashOf(oldScoutStart.action, oldScoutStart.input));
  const oldScoutInput = oldScoutStart.input;
  expect(oldScoutStart.input).toBeDefined();
  expect(oldScoutStart.inputArtifact).toBeUndefined();
  const oldScoutOneStart = startedStep(records, oldRun, scoutKey(1));
  expect(oldScoutOneStart.input).toBeUndefined();
  expect(oldScoutOneStart.inputArtifact).toBeDefined();
  expect(oldScoutOneStart.inputArtifact!.size).toBeGreaterThan(ARTIFACT_THRESHOLD);
  const oldScoutOneInputJson = readArtifact(host, oldScoutOneStart.inputArtifact!);
  const oldScoutOneInput = JSON.parse(oldScoutOneInputJson) as { prompt?: unknown };
  expect(promptTextOf(oldScoutOneInput)).toBe(`scout 1:${seed}`);
  expect(oldScoutOneInputJson).toContain(seed);
  expect(oldScoutOneStart.inputHash).toMatch(/^[0-9a-f]{64}$/);
  expect(oldScoutOneStart.inputHash).toBe(inputHashOf(oldScoutOneStart.action, oldScoutOneInput));
  const oldAskStart = startedStep(records, oldRun, "label:combine-ask");
  const oldAskInputJson = readArtifact(host, oldAskStart.inputArtifact!);
  const oldAskHash = oldAskStart.inputHash;
  const oldScoutArtifact = (settledStep(records, oldRun, scoutKey(0)).outcome as { artifact?: ArtifactRef }).artifact!;
  const oldScoutResultJson = JSON.stringify({ answer: answers[0] });
  expect(readArtifact(host, oldScoutArtifact)).toBe(oldScoutResultJson);
  const askedBeforeRevise = control.asked.length;
  const sentBeforeRevise = control.sent.length;
  const startsBeforeRevise = control.starts;

  // Edit the script: the combine session label and combined prompt change, the scouts do not.
  await writeFile(file, scriptSource(REVISION_TWO, "combine-two"));
  const revised = (await host.call(workflowRevise, { run: oldRun, file, detail: "full" })) as {
    run: string;
    superseded: string;
    finished: boolean;
    revision?: RevisionSummary;
  };
  expect(revised.superseded).toBe(oldRun);
  const reviseRun = revised.run;
  const revisedStatus = await waitRun(host, reviseRun);
  expect(doneResult(revisedStatus)).toEqual(summaryTwo);

  // Only the changed combine calls reached the harness; no scout was asked again.
  expect(control.asked).toHaveLength(askedBeforeRevise + 1);
  expect(control.sent).toHaveLength(sentBeforeRevise + 1);
  expect(control.starts).toBe(startsBeforeRevise + 1);
  expect(control.asked.filter((prompt) => prompt.startsWith("scout ")).length).toBe(SCOUT_COUNT);
  expect(control.asked.filter((prompt) => prompt.startsWith("# combined")).sort()).toEqual([combinedOne, combinedTwo].sort());
  expect(control.sent).toEqual([combinedOne, combinedTwo]);

  records = await host.records.read();
  expectCompactWorkflowRecords(records, reviseRun);

  // The parallel scouts were taken from the earlier run with their hashes and input artifacts intact.
  const reusedRows = records.filter(
    (row) => row.type === "workflow.step.reused" && (row.data as { run?: string }).run === reviseRun,
  );
  const reusedKeys = reusedRows.map((row) => (row.data as { key: string }).key);
  for (let index = 0; index < SCOUT_COUNT; index += 1) expect(reusedKeys).toContain(scoutKey(index));
  expect(reusedKeys).not.toContain("label:combine-ask");
  const reusedScoutRow = reusedRows.find((row) => (row.data as { key: string }).key === scoutKey(0))!;
  const reusedScout = reusedScoutRow.data as {
    from: string;
    input?: unknown;
    inputHash: string;
    outcome: { status: string; artifact?: ArtifactRef; value?: unknown };
  };
  expect(reusedScout.from).toBe(oldRun);
  expect(reusedScout.input).toEqual(oldScoutInput);
  expect((reusedScoutRow.data as { inputArtifact?: ArtifactRef }).inputArtifact).toBeUndefined();
  expect(reusedScout.inputHash).toBe(oldScoutStart.inputHash);
  expect(reusedScout.outcome.value).toBeUndefined();
  expect(reusedScout.outcome.artifact).toBeDefined();
  expect(reusedScout.outcome.artifact!.digest).toBe(oldScoutArtifact.digest);
  expect(readArtifact(host, reusedScout.outcome.artifact!)).toBe(oldScoutResultJson);
  expect(
    records.filter(
      (row) =>
        row.type === "workflow.step.started" &&
        (row.data as { run?: string }).run === reviseRun &&
        (row.data as { key?: string }).key === scoutKey(0),
    ),
  ).toHaveLength(0);

  const reusedScoutOneRow = reusedRows.find((row) => (row.data as { key: string }).key === scoutKey(1))!;
  expect(reusedScoutOneRow).toBeDefined();
  const reusedScoutOne = reusedScoutOneRow.data as {
    from: string;
    action: string;
    input?: unknown;
    inputArtifact?: ArtifactRef;
    inputHash: string;
  };
  expect(reusedScoutOne.from).toBe(oldRun);
  expect(reusedScoutOne.input).toBeUndefined();
  expect(reusedScoutOne.inputArtifact).toBeDefined();
  expect(reusedScoutOne.inputArtifact!.digest).toBe(oldScoutOneStart.inputArtifact!.digest);
  expect(reusedScoutOne.inputHash).toBe(oldScoutOneStart.inputHash);
  const reusedScoutOneInputJson = readArtifact(host, reusedScoutOne.inputArtifact!);
  expect(reusedScoutOneInputJson).toBe(oldScoutOneInputJson);
  const reusedScoutOneInput = JSON.parse(reusedScoutOneInputJson) as { prompt?: unknown };
  expect(reusedScoutOne.inputHash).toBe(inputHashOf(reusedScoutOne.action, reusedScoutOneInput));
  expect(promptTextOf(reusedScoutOneInput)).toBe(`scout 1:${seed}`);
  expect(reusedScoutOneInputJson).toContain(seed);
  expect(
    records.filter(
      (row) =>
        row.type === "workflow.step.started" &&
        (row.data as { run?: string }).run === reviseRun &&
        (row.data as { key?: string }).key === scoutKey(1),
    ),
  ).toHaveLength(0);

  // The changed combine-ask reran with a new session/prompt, a new sha256 hash, and a compact input artifact.
  const newAskStart = startedStep(records, reviseRun, "label:combine-ask");
  expect(newAskStart.action).toBe("session.ask");
  expect(newAskStart.input).toBeUndefined();
  expect(newAskStart.inputArtifact).toBeDefined();
  const newAskInputJson = readArtifact(host, newAskStart.inputArtifact!);
  const newAskInput = JSON.parse(newAskInputJson) as { session: string; prompt: { sections: Array<{ text: string }> }; schema: unknown };
  expect(newAskInput.prompt.sections.map((section) => section.text).join("\n\n")).toBe(combinedTwo);
  expect(newAskInputJson).not.toBe(oldAskInputJson);
  expect(newAskStart.inputHash).toMatch(/^[0-9a-f]{64}$/);
  expect(newAskStart.inputHash).toBe(inputHashOf("session.ask", newAskInput));
  expect(newAskStart.inputHash).not.toBe(oldAskHash);

  const newAskResult = await readChunked(host, reviseRun, { step: "label:combine-ask", field: "result" });
  expect(JSON.parse(newAskResult.text)).toEqual({ value: { answer } });
  const newAskPrompt = await readChunked(host, reviseRun, { step: "label:combine-ask", field: "prompt" });
  expect(newAskPrompt.text).toBe(combinedTwo);
  const newAskArgs = await readChunked(host, reviseRun, { step: "label:combine-ask", field: "args" });
  expect(newAskArgs.text).toBe(newAskInputJson);

  // Revision report: scouts reused, combine calls rerun, large revision entries bounded with read pointers.
  const revision = revised.revision;
  expect(revision).toBeDefined();
  expect(revision!.reusedCount).toBeGreaterThanOrEqual(SCOUT_COUNT);
  const revisionReusedKeys = revision!.reusedKeys ?? revision!.reused?.map((entry) => entry.key) ?? [];
  for (let index = 0; index < SCOUT_COUNT; index += 1) expect(revisionReusedKeys).toContain(scoutKey(index));
  const revisionRerunKeys = revision!.rerunKeys ?? revision!.rerun?.map((entry) => entry.key) ?? [];
  expect(revisionRerunKeys).toEqual(
    expect.arrayContaining(["label:combine-two", "label:combine-ask", "label:combine-send", "label:combine-wait", "label:combine-end"]),
  );
  expect(revisionRerunKeys).not.toContain(scoutKey(0));
  expect(Buffer.byteLength(JSON.stringify(revision), "utf8")).toBeLessThan(64 * 1024);
  expect(JSON.stringify(revision)).not.toContain(answer.slice(0, 512));
  expect(JSON.stringify(revision)).not.toContain(seed.slice(0, 512));

  const reusedScoutEntry = revision!.reused?.find((entry) => entry.key === scoutKey(0));
  expect(reusedScoutEntry).toBeDefined();
  expect(reusedScoutEntry!.outcome).toBeUndefined();
  expect(reusedScoutEntry!.outcomeTruncated).toBe(true);
  expect(reusedScoutEntry!.outcomeTotalBytes).toBe(Buffer.byteLength(oldScoutResultJson, "utf8"));
  expect(reusedScoutEntry!.outcomePreview).toBeDefined();
  expect(reusedScoutEntry!.readHint).toContain(`step: "${scoutKey(0)}"`);
  expect(reusedScoutEntry!.readHint).toContain('field: "result"');
  expect(reusedScoutEntry!.readHint).toContain("offsetBytes: 0");

  const rerunAskEntry = revision!.rerun?.find((entry) => entry.key === "label:combine-ask");
  expect(rerunAskEntry).toBeDefined();
  expect(rerunAskEntry!.reason).toBe("changed");
  expect(rerunAskEntry!.input).toBeUndefined();
  expect(rerunAskEntry!.inputTruncated).toBe(true);
  expect(rerunAskEntry!.inputTotalBytes).toBe(Buffer.byteLength(newAskInputJson, "utf8"));
  expect(rerunAskEntry!.inputPreview).toBeDefined();
  expect(rerunAskEntry!.readHint).toContain(`step: "label:combine-ask"`);
  expect(rerunAskEntry!.readHint).toContain('field: "args"');
  expect(rerunAskEntry!.readHint).toContain("offsetBytes: 0");

  // The revision section of workflow.inspect is bounded and the scout read pointer resolves to full content.
  const revisionInspection = await inspect(host, { run: reviseRun, section: "revision" });
  expect(Buffer.byteLength(JSON.stringify(revisionInspection), "utf8")).toBeLessThan(32 * 1024);
  const inspectedReuse = revisionInspection.revision?.reused?.find((entry) => entry.key === scoutKey(0));
  expect(inspectedReuse).toBeDefined();
  expect(inspectedReuse!.outcomeTruncated).toBe(true);
  expect(inspectedReuse!.readHint).toContain('field: "result"');
  const pointerResult = await readChunked(host, reviseRun, { step: scoutKey(0), field: "result" });
  expect(pointerResult.text).toBe(oldScoutResultJson);

  // Workflow DB rows for the revision hold compact references and the reused sha256 hash.
  const scoutRow = querySqlite<{ input_json: string; input_hash: string; reused_from: string | null; outcome_json: string }>(
    home.path,
    "SELECT input_json, input_hash, reused_from, outcome_json FROM workflow_steps WHERE run_id = ? AND key = ?",
    reviseRun,
    scoutKey(0),
  );
  expect(scoutRow).toHaveLength(1);
  expect(scoutRow[0]!.input_hash).toBe(oldScoutStart.inputHash);
  expect(scoutRow[0]!.reused_from).toBe(oldRun);
  expect(scoutRow[0]!.outcome_json.length).toBeLessThan(1024);
  expect(Buffer.byteLength(scoutRow[0]!.input_json, "utf8")).toBeLessThan(ARTIFACT_THRESHOLD);

  const reviseAskRow = querySqlite<{ input_json: string; input_artifact: string | null; input_hash: string; outcome_json: string }>(
    home.path,
    "SELECT input_json, input_artifact, input_hash, outcome_json FROM workflow_steps WHERE run_id = ? AND key = ?",
    reviseRun,
    "label:combine-ask",
  );
  expect(reviseAskRow).toHaveLength(1);
  expect(reviseAskRow[0]!.input_json).toBe("null");
  expect(reviseAskRow[0]!.input_artifact).not.toBeNull();
  expect(reviseAskRow[0]!.input_hash).toBe(newAskStart.inputHash);
  expect(reviseAskRow[0]!.outcome_json.length).toBeLessThan(1024);

  const reviseRunRow = querySqlite<{ args_json: string; args_artifact: string | null; outcome_json: string }>(
    home.path,
    "SELECT args_json, args_artifact, outcome_json FROM workflow_runs WHERE run_id = ?",
    reviseRun,
  );
  expect(reviseRunRow).toHaveLength(1);
  expect(reviseRunRow[0]!.args_json).toBe("null");
  expect(reviseRunRow[0]!.args_artifact).not.toBeNull();
  expect(reviseRunRow[0]!.outcome_json.length).toBeLessThan(4096);
  expect(JSON.parse(reviseRunRow[0]!.outcome_json)).toEqual({ status: "done", result: summaryTwo });
}, 60_000);
