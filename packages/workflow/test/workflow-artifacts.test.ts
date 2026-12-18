// Workflow artifact production coverage: legacy SQLite compaction, lazy step decoding, hydrated
// session-operation recovery, and bounded inspect revision/chunk reads.

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { ArtifactMissing, recordId, seq } from "@niwa-labs/core";
import type { ArtifactRef, ArtifactStore, ArtifactWriter, JournalReader, JsonValue, StoredRecord } from "@niwa-labs/core";
import type { PluginDb, PluginDbTransaction } from "@niwa-labs/plugin";
import { sessionAsk, sessionOperationInspect, sessionOperationPrepare, sessionStart } from "@niwa-labs/sessions/records";

import { ANSWER_SCHEMA, buildAgentStartInput } from "../src/agent.ts";
import { WORKFLOW_MIGRATIONS, WorkflowDb } from "../src/db.ts";
import { formatRevisionReport, inspectRun } from "../src/inspect.ts";
import { RunId, RunRequested, RunStarted, StepReused, StepSettled, StepStarted } from "../src/records.ts";
import { RunStore } from "../src/run-store.ts";
import {
  agentPhaseKey,
  deriveWorkflowSessionOpId,
  rebuildPrepareInputForRecovery,
  sessionOperationDigest,
} from "../src/session-operation.ts";
import type { SessionOperationWaitSpec } from "../src/session-operation.ts";
import { StatsFold } from "../src/stats.ts";
import { WorkflowRunner } from "../src/workflow-runner.ts";

class MemoryArtifacts implements ArtifactStore {
  readonly kept = new Map<string, Uint8Array>();

  put(bytes: Uint8Array | string, type: string): ArtifactRef {
    const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
    const digest = `sha256:${createHash("sha256").update(data).digest("hex")}`;
    this.kept.set(digest, data);
    return { digest, size: data.length, type };
  }

  writer(type: string): ArtifactWriter {
    const store = this;
    let chunks: Uint8Array[] = [];
    return {
      write(chunk) {
        chunks.push(chunk);
      },
      finish() {
        return store.put(new Uint8Array(Buffer.concat(chunks)), type);
      },
      discard() {
        chunks = [];
      },
    };
  }

  read(ref: Pick<ArtifactRef, "digest">): Uint8Array {
    const data = this.kept.get(ref.digest);
    if (data === undefined) throw new ArtifactMissing(ref.digest);
    return data;
  }
}

function memoryPluginDb(sqlite: Database): PluginDb {
  const client = drizzle(sqlite);
  return {
    migrate: () => undefined,
    client,
    drizzle: client,
    sqlite,
    open: true,
    appliedMigrations: () => [],
    transaction: <T>(fn: (tx: PluginDbTransaction) => T) =>
      fn(Object.assign(Object.create(client), { client, sqlite }) as PluginDbTransaction),
  };
}

function storedRow(type: string, data: Record<string, unknown>, seqNum: number): StoredRecord {
  return {
    id: recordId(`r-${String(seqNum)}`),
    type: type as StoredRecord["type"],
    data,
    seq: seqNum as StoredRecord["seq"],
    cause: null,
    root: recordId(`r-${String(seqNum)}`),
    actor: { kind: "host" },
    at: (1_700_000_000_000 + seqNum) as StoredRecord["at"],
    schema: 1,
    stream: "main" as StoredRecord["stream"],
  };
}

function pusher(store: RunStore): (type: string, data: Record<string, unknown>) => void {
  let seqNum = 0;
  return (type, data) => {
    seqNum += 1;
    store.absorb(storedRow(type, data, seqNum));
  };
}

class MemoryJournal implements JournalReader {
  private readonly rows: readonly StoredRecord[];
  private readonly byId: Map<string, StoredRecord>;

  constructor(rows: readonly StoredRecord[]) {
    this.rows = [...rows].sort((a, b) => Number(a.seq) - Number(b.seq));
    this.byId = new Map(this.rows.map((row) => [String(row.id), row]));
  }

  get(id: Parameters<JournalReader["get"]>[0]): StoredRecord | undefined {
    return this.byId.get(String(id));
  }

  since(
    from: Parameters<JournalReader["since"]>[0],
    types?: Parameters<JournalReader["since"]>[1],
    limit?: number,
  ): StoredRecord[] {
    const wanted = types === undefined ? undefined : new Set(types);
    const rows = this.rows.filter((row) => row.seq > from && (wanted === undefined || wanted.has(row.type)));
    return limit === undefined ? rows : rows.slice(0, limit);
  }

  find(q: Parameters<JournalReader["find"]>[0]): StoredRecord[] {
    return this.rows.filter((row) => {
      if (row.type !== q.type) return false;
      if (q.after !== undefined && row.seq <= q.after) return false;
      if (q.field === undefined) return true;
      const value = (row.data as Record<string, unknown>)[q.field];
      return value === q.equals;
    });
  }

  query(): StoredRecord[] {
    return [...this.rows];
  }

  tail(_q: Parameters<JournalReader["tail"]>[0], count: number): StoredRecord[] {
    return this.rows.slice(-count);
  }

  last(): ReturnType<JournalReader["last"]> {
    return this.rows.at(-1)?.seq ?? seq(0);
  }
}

test("legacy SQLite artifact columns compact only oversized rows and keep inline rows readable", () => {
  const sqlite = new Database(":memory:");
  sqlite.exec(WORKFLOW_MIGRATIONS[0]!.sql!);
  const bigArgs = { prompt: "a".repeat(40_000) };
  const bigInput = { prompt: "b".repeat(40_000) };
  const smallArgs = { prompt: "small" };
  const smallInput = { prompt: "tiny" };
  const insertRun = sqlite.query(
    "INSERT INTO workflow_runs (run_id, file, args_json, status, requested_at, requested_record_id) VALUES (?, ?, ?, ?, ?, ?)",
  );
  insertRun.run("run-aaaaaa", "/synthetic/flow.ts", JSON.stringify(bigArgs), "running", 1, "r-1");
  insertRun.run("run-bbbbbb", "/synthetic/flow.ts", JSON.stringify(smallArgs), "running", 2, "r-2");
  const insertStep = sqlite.query(
    "INSERT INTO workflow_steps (run_id, key, attempt, action, input_json, input_hash, operation_id, started_at, start_record_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  insertStep.run("run-aaaaaa", "label:big", 1, "test.call", JSON.stringify(bigInput), "h", "op-1", 1, "r-3");
  insertStep.run("run-bbbbbb", "label:small", 1, "test.call", JSON.stringify(smallInput), "h", "op-2", 2, "r-4");
  for (const migration of WORKFLOW_MIGRATIONS.slice(1)) sqlite.exec(migration.sql!);

  const artifacts = new MemoryArtifacts();
  const db = new WorkflowDb(memoryPluginDb(sqlite), artifacts);
  expect(db.compactStoredPayloads()).toBe(2);
  expect(db.compactStoredPayloads()).toBe(0);

  const runRows = sqlite
    .query("SELECT run_id, args_json, args_artifact FROM workflow_runs ORDER BY run_id")
    .all() as Array<{ run_id: string; args_json: string; args_artifact: string | null }>;
  const bigRun = runRows.find((row) => row.run_id === "run-aaaaaa");
  const smallRun = runRows.find((row) => row.run_id === "run-bbbbbb");
  expect(bigRun?.args_json).toBe("null");
  expect(JSON.parse(new TextDecoder().decode(artifacts.read(JSON.parse(bigRun!.args_artifact!) as ArtifactRef)))).toEqual(bigArgs);
  expect(smallRun?.args_json).toBe(JSON.stringify(smallArgs));
  expect(smallRun?.args_artifact).toBeNull();

  const stepRows = sqlite
    .query("SELECT run_id, key, input_json, input_artifact FROM workflow_steps ORDER BY run_id")
    .all() as Array<{ run_id: string; key: string; input_json: string; input_artifact: string | null }>;
  const bigStep = stepRows.find((row) => row.run_id === "run-aaaaaa");
  const smallStep = stepRows.find((row) => row.run_id === "run-bbbbbb");
  expect(bigStep?.input_json).toBe("null");
  expect(JSON.parse(new TextDecoder().decode(artifacts.read(JSON.parse(bigStep!.input_artifact!) as ArtifactRef)))).toEqual(bigInput);
  expect(smallStep?.input_json).toBe(JSON.stringify(smallInput));
  expect(smallStep?.input_artifact).toBeNull();

  expect(db.listStepAttempts("run-aaaaaa")[0]?.input).toEqual(bigInput);
  expect(db.listStepAttempts("run-bbbbbb")[0]?.input).toEqual(smallInput);
});

test("a missing step artifact does not fail the whole step list and fails only when read", () => {
  const sqlite = new Database(":memory:");
  for (const migration of WORKFLOW_MIGRATIONS) sqlite.exec(migration.sql!);
  const artifacts = new MemoryArtifacts();
  const validInput = { prompt: "valid" };
  const validRef = artifacts.put(JSON.stringify(validInput), "application/json");
  const missingRef: ArtifactRef = { digest: `sha256:${"0".repeat(64)}`, size: 10, type: "application/json" };
  const insertStep = sqlite.query(
    "INSERT INTO workflow_steps (run_id, key, attempt, action, input_json, input_artifact, input_hash, operation_id, started_at, start_record_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  insertStep.run("run-cccccc", "label:valid", 1, "test.call", "null", JSON.stringify(validRef), "h", "op-1", 1, "r-1");
  insertStep.run("run-cccccc", "label:missing", 1, "test.call", "null", JSON.stringify(missingRef), "h", "op-2", 2, "r-2");

  const db = new WorkflowDb(memoryPluginDb(sqlite), artifacts);
  const attempts = db.listStepAttempts("run-cccccc");
  expect(attempts).toHaveLength(2);
  const valid = attempts.find((attempt) => attempt.key === "label:valid");
  const missing = attempts.find((attempt) => attempt.key === "label:missing");
  expect(valid?.input).toEqual(validInput);
  expect(() => missing?.input).toThrow(ArtifactMissing);
});

test("session operation recovery rebuilds the full hydrated input and canonical digest", () => {
  const artifacts = new MemoryArtifacts();
  const store = new RunStore(artifacts);
  const push = pusher(store);
  const run = RunId.parse("run-aaaaaa");
  push(RunRequested.name, { run, file: "/synthetic/flow.ts", args: {} });
  push(RunStarted.name, { run, file: "/synthetic/flow.ts", args: {} });

  const prompt = "p".repeat(40_000);
  const input = { session: "fake-h native-1", prompt, schema: ANSWER_SCHEMA };
  const key = "label:ask";
  const attempt = 1;
  const operationId = `${run}/${key}#1`;
  const op = deriveWorkflowSessionOpId(run, key, operationId);
  const digest = sessionOperationDigest(sessionAsk.name, input);
  const wait: SessionOperationWaitSpec = {
    kind: "session_operation",
    op,
    digest,
    action: sessionAsk.name,
    until: "answer",
  };
  const inputRef = artifacts.put(JSON.stringify(input), "application/json");
  push(StepStarted.name, {
    run,
    key,
    attempt,
    action: sessionAsk.name,
    inputArtifact: inputRef,
    inputHash: "h",
    operationId,
    wait,
  });

  const state = store.get(run)!;
  const step = state.steps.get(key)!;
  const rebuilt = rebuildPrepareInputForRecovery(state, step, wait, artifacts);
  expect(rebuilt?.input).toEqual(input);
  expect(sessionOperationDigest(sessionAsk.name, rebuilt?.input)).toBe(digest);
});

test("composite session operation recovery hydrates the prompt and start outcome", () => {
  const artifacts = new MemoryArtifacts();
  const store = new RunStore(artifacts);
  const push = pusher(store);
  const run = RunId.parse("run-bbbbbb");
  push(RunRequested.name, { run, file: "/synthetic/flow.ts", args: {} });
  push(RunStarted.name, { run, file: "/synthetic/flow.ts", args: {} });

  const prompt = "q".repeat(40_000);
  const key = "label:agent";
  const attempt = 1;
  const operationId = `${run}/${key}#1`;
  const rootInput = { harness: "fake-h", prompt, schema: ANSWER_SCHEMA };
  const rootRef = artifacts.put(JSON.stringify(rootInput), "application/json");
  const startKey = agentPhaseKey(key, attempt, "start");
  const startOutput = { session: "s-aaaaaa", ref: "fake-h native-1" };
  const startOutcomeRef = artifacts.put(JSON.stringify(startOutput), "application/json");
  const askInput = { session: "s-aaaaaa", prompt, schema: ANSWER_SCHEMA };
  const wait: SessionOperationWaitSpec = {
    kind: "session_operation",
    op: deriveWorkflowSessionOpId(run, key, operationId, "ask"),
    digest: sessionOperationDigest(sessionAsk.name, askInput),
    action: sessionAsk.name,
    until: "answer",
  };
  push(StepStarted.name, {
    run,
    key: startKey,
    attempt: 1,
    action: "workflow.agent.start",
    input: { harness: "fake-h", prompt: "" },
    inputHash: "h",
    operationId: `${run}/${startKey}#1`,
  });
  push(StepSettled.name, {
    run,
    key: startKey,
    attempt: 1,
    settledSeq: 1,
    outcome: { status: "completed", artifact: startOutcomeRef },
  });
  push(StepStarted.name, {
    run,
    key,
    attempt,
    action: "session.start.fake-h",
    inputArtifact: rootRef,
    inputHash: "h",
    operationId,
    wait,
  });

  const state = store.get(run)!;
  const step = state.steps.get(key)!;
  const rebuilt = rebuildPrepareInputForRecovery(state, step, wait, artifacts);
  expect(rebuilt?.input).toEqual(askInput);
  expect(rebuilt?.grantAction).toBe("session.start.fake-h");
  expect(rebuilt?.grantTarget).toBe("fake-h");
  expect(sessionOperationDigest(sessionAsk.name, rebuilt?.input)).toBe(wait.digest);
});

test("composite session operation recovery rebuilds the ask of a branch whose start rides on it", () => {
  const artifacts = new MemoryArtifacts();
  const store = new RunStore(artifacts);
  const push = pusher(store);
  const run = RunId.parse("run-cccccc");
  push(RunRequested.name, { run, file: "/synthetic/flow.ts", args: {} });
  push(RunStarted.name, { run, file: "/synthetic/flow.ts", args: {} });

  const key = "label:agent";
  const attempt = 1;
  const operationId = `${run}/${key}#1`;
  const prompt = "q".repeat(40_000);
  const rootInput = { harness: "fake-h", prompt, model: "large", schema: ANSWER_SCHEMA };
  const rootRef = artifacts.put(JSON.stringify(rootInput), "application/json");
  // The session is made by the ask itself: no start substep, and no resource on the root step.
  const wait: SessionOperationWaitSpec = {
    kind: "session_operation",
    op: deriveWorkflowSessionOpId(run, key, operationId, "ask"),
    digest: sessionOperationDigest(sessionAsk.name, {
      harness: "fake-h",
      prompt,
      schema: ANSWER_SCHEMA,
      start: buildAgentStartInput("fake-h", rootInput as never, undefined, {}),
    }),
    action: sessionAsk.name,
    until: "answer",
  };
  push(StepStarted.name, {
    run,
    key,
    attempt,
    action: "session.start.fake-h",
    inputArtifact: rootRef,
    inputHash: "h",
    operationId,
    wait,
  });

  const state = store.get(run)!;
  const step = state.steps.get(key)!;
  const rebuilt = rebuildPrepareInputForRecovery(state, step, wait, artifacts);
  expect(rebuilt?.input).toMatchObject({ harness: "fake-h", prompt, schema: ANSWER_SCHEMA });
  // The start the composite would have prepared is on the ask, and the digest still matches.
  expect((rebuilt?.input as { start?: unknown }).start).toEqual(
    buildAgentStartInput("fake-h", rootInput as never, undefined, {}),
  );
  expect(rebuilt?.grantAction).toBe("session.start.fake-h");
  expect(rebuilt?.grantTarget).toBe("fake-h");
  expect(sessionOperationDigest(sessionAsk.name, rebuilt?.input)).toBe(wait.digest);
});

test("runner startup recovery prepares the hydrated input with its canonical digest", async () => {
  const artifacts = new MemoryArtifacts();
  const store = new RunStore(artifacts);
  const push = pusher(store);
  const run = RunId.parse("run-dddddd");
  push(RunRequested.name, { run, file: "/synthetic/flow.ts", args: {} });
  push(RunStarted.name, { run, file: "/synthetic/flow.ts", args: {} });
  const prompt = "m".repeat(40_000);
  const input = { session: "fake-h native-1", prompt, schema: ANSWER_SCHEMA };
  const key = "label:ask";
  const attempt = 1;
  const operationId = `${run}/${key}#1`;
  const wait: SessionOperationWaitSpec = {
    kind: "session_operation",
    op: deriveWorkflowSessionOpId(run, key, operationId),
    digest: sessionOperationDigest(sessionAsk.name, input),
    action: sessionAsk.name,
    until: "answer",
  };
  push(StepStarted.name, {
    run,
    key,
    attempt,
    action: sessionAsk.name,
    inputArtifact: artifacts.put(JSON.stringify(input), "application/json"),
    inputHash: "h",
    operationId,
    wait,
  });

  const calls: Array<{ readonly action: unknown; readonly input: unknown }> = [];
  const api = {
    artifacts,
    actionMeta: () => ({}),
    call: async (target: unknown, callInput: unknown) => {
      calls.push({ action: target, input: callInput });
      if (target === sessionOperationInspect) return { status: "missing" };
      if (target === sessionOperationPrepare) return { ready: false };
      throw new Error("unexpected action call");
    },
  };
  const runner = new WorkflowRunner({ api, db: { open: false }, store } as never);
  const internals = runner as unknown as {
    reconcileSessionOpOnBoot(
      run: RunId,
      key: string,
      attempt: number,
      wait: SessionOperationWaitSpec,
    ): Promise<void>;
  };
  await internals.reconcileSessionOpOnBoot(run, key, attempt, wait);
  const prepared = calls.find((call) => call.action === sessionOperationPrepare);
  expect(prepared?.input).toMatchObject({
    op: wait.op,
    action: sessionAsk.name,
    input,
    digest: wait.digest,
  });
});

test("a queued composite ask is prepared with its deferred start again after a restart", async () => {
  const artifacts = new MemoryArtifacts();
  const store = new RunStore(artifacts);
  const push = pusher(store);
  const run = RunId.parse("run-eeeeee");
  push(RunRequested.name, { run, file: "/synthetic/flow.ts", args: {} });
  push(RunStarted.name, { run, file: "/synthetic/flow.ts", args: {} });

  const key = "label:agent";
  const attempt = 1;
  const operationId = `${run}/${key}#1`;
  const prompt = "n".repeat(40_000);
  const rootInput = { harness: "fake-h", prompt, schema: ANSWER_SCHEMA };
  const deferred = {
    harness: "fake-h",
    prompt,
    schema: ANSWER_SCHEMA,
    start: buildAgentStartInput("fake-h", rootInput as never, undefined, {}),
  };
  const wait: SessionOperationWaitSpec = {
    kind: "session_operation",
    op: deriveWorkflowSessionOpId(run, key, operationId, "ask"),
    digest: sessionOperationDigest(sessionAsk.name, deferred),
    action: sessionAsk.name,
    until: "answer",
  };
  push(StepStarted.name, {
    run,
    key,
    attempt,
    action: "session.start.fake-h",
    inputArtifact: artifacts.put(JSON.stringify(rootInput), "application/json"),
    inputHash: "h",
    operationId,
    wait,
  });

  const calls: Array<{ readonly action: unknown; readonly input: unknown }> = [];
  const api = {
    artifacts,
    actionMeta: () => ({}),
    call: async (target: unknown, callInput: unknown) => {
      calls.push({ action: target, input: callInput });
      if (target === sessionOperationInspect) return { status: "missing" };
      if (target === sessionOperationPrepare) return { ready: false };
      throw new Error("unexpected action call");
    },
  };
  const runner = new WorkflowRunner({ api, db: { open: false }, store } as never);
  const internals = runner as unknown as {
    reconcileSessionOpOnBoot(
      run: RunId,
      key: string,
      attempt: number,
      wait: SessionOperationWaitSpec,
    ): Promise<void>;
  };
  await internals.reconcileSessionOpOnBoot(run, key, attempt, wait);
  const prepared = calls.find((call) => call.action === sessionOperationPrepare);
  // The branch was waiting with no process: the host that comes after prepares the same ask, and
  // the harness is still started by that operation once it holds a slot.
  expect(prepared?.input).toMatchObject({ op: wait.op, action: sessionAsk.name, digest: wait.digest });
  expect((prepared?.input as { input?: unknown }).input).toEqual(deferred);
});

test("workflow stats resolve direct session.start harness from inline and offloaded inputs only", () => {
  const build = (offloaded: boolean) => {
    const artifacts = new MemoryArtifacts();
    const run = RunId.parse("run-aaaaaa");
    const input = { harness: "fake-h", prompt: "" };
    const inputRef = artifacts.put(JSON.stringify(input), "application/json");
    const missingRef: ArtifactRef = { digest: `sha256:${"0".repeat(64)}`, size: 10, type: "application/json" };
    const rows: StoredRecord[] = [
      storedRow(RunRequested.name, { run, file: "/synthetic/flow.ts", args: {} }, 1),
      storedRow(
        StepStarted.name,
        {
          run,
          key: "label:start",
          attempt: 1,
          action: sessionStart.name,
          ...(offloaded ? { inputArtifact: inputRef } : { input }),
          inputHash: "h",
          operationId: "op-start",
        },
        2,
      ),
      storedRow(
        StepSettled.name,
        {
          run,
          key: "label:start",
          attempt: 1,
          settledSeq: 1,
          outcome: { status: "completed", value: { session: "s-000001", ref: "fake-h native-1" } },
          resource: { kind: "session", id: "s-000001", ref: "fake-h native-1" },
        },
        3,
      ),
      storedRow(
        StepStarted.name,
        {
          run,
          key: "label:other",
          attempt: 1,
          action: "test.call",
          inputArtifact: missingRef,
          inputHash: "h",
          operationId: "op-other",
        },
        4,
      ),
      storedRow(
        StepSettled.name,
        {
          run,
          key: "label:other",
          attempt: 1,
          settledSeq: 2,
          outcome: { status: "completed", value: "ok" },
        },
        5,
      ),
    ];
    const fold = new StatsFold(artifacts);
    fold.catchUp(new MemoryJournal(rows));
    return fold.answer({});
  };
  const inline = build(false);
  const offloaded = build(true);
  expect(inline.total.agentCalls).toEqual([expect.objectContaining({ harness: "fake-h", calls: 1 })]);
  expect(offloaded.total.agentCalls).toEqual(inline.total.agentCalls);
});

test("inspect bounds revision summaries and serves full offloaded args and results in chunks", () => {
  const artifacts = new MemoryArtifacts();
  const run = RunId.parse("run-cccccc");
  const oldRun = RunId.parse("run-aaaaaa");
  const bigArgs = { prompt: "a".repeat(20_000) };
  const bigInput = { prompt: "r".repeat(20_000) };
  const bigOutcome = { answer: "o".repeat(20_000) };
  const argsRef = artifacts.put(JSON.stringify(bigArgs), "application/json");
  const inputRef = artifacts.put(JSON.stringify(bigInput), "application/json");
  const outcomeRef = artifacts.put(JSON.stringify(bigOutcome), "application/json");
  const rows: StoredRecord[] = [
    storedRow(RunRequested.name, { run, file: "/synthetic/flow.ts", argsArtifact: argsRef, resumedFrom: oldRun }, 1),
    storedRow(RunStarted.name, { run, file: "/synthetic/flow.ts", argsArtifact: argsRef }, 2),
    storedRow(
      StepReused.name,
      {
        run,
        key: "label:reuse",
        from: oldRun,
        action: "test.call",
        inputArtifact: inputRef,
        inputHash: "h",
        settledSeq: 1,
        outcome: { status: "completed", artifact: outcomeRef },
      },
      3,
    ),
    storedRow(
      StepStarted.name,
      {
        run,
        key: "label:rerun",
        attempt: 1,
        action: "test.call",
        inputArtifact: inputRef,
        inputHash: "h",
        operationId: `${run}/label:rerun#1`,
      },
      4,
    ),
  ];
  const journal = new MemoryJournal(rows);

  const origin = inspectRun(journal, run, artifacts, { section: "origin", maxBytes: 4096 });
  expect(origin?.origin?.args).toBeUndefined();
  expect(origin?.origin?.argsTruncated).toBe(true);
  expect(origin?.origin?.argsTotalBytes).toBe(Buffer.byteLength(JSON.stringify(bigArgs)));
  expect(String(origin?.origin?.readHint)).toContain('field: "args"');

  const revision = inspectRun(journal, run, artifacts, { section: "revision", limit: 10, maxBytes: 4096 });
  expect(revision?.revision?.reusedCount).toBe(1);
  expect(revision?.revision?.rerunCount).toBe(1);
  const reused = revision?.revision?.reused?.[0] as Record<string, unknown> | undefined;
  expect(reused?.input).toBeUndefined();
  expect(reused?.inputTruncated).toBe(true);
  expect(reused?.inputTotalBytes).toBe(Buffer.byteLength(JSON.stringify(bigInput)));
  expect(reused?.outcome).toBeUndefined();
  expect(reused?.outcomeTruncated).toBe(true);
  expect(String(reused?.readHint)).toContain('field: "args"');
  expect(String(reused?.readHint)).toContain('field: "result"');
  const rerun = revision?.revision?.rerun?.[0] as Record<string, unknown> | undefined;
  expect(rerun?.inputTruncated).toBe(true);
  expect(String(rerun?.readHint)).toContain('field: "args"');

  const report = {
    reused: [{ key: "label:reuse", action: "test.call", input: bigInput as JsonValue, outcome: bigOutcome as JsonValue }],
    rerun: [{ key: "label:rerun", action: "test.call", input: bigInput as JsonValue, reason: "recomputed" as const }],
  };
  const summary = formatRevisionReport(report, run, "summary");
  expect(summary).toMatchObject({
    reusedCount: 1,
    rerunCount: 1,
    reusedKeys: ["label:reuse"],
    rerunKeys: ["label:rerun"],
  });
  expect(summary.readHint).toContain('section: "revision"');
  const full = formatRevisionReport(report, run, "full");
  const fullReused = full.reused?.[0] as Record<string, unknown> | undefined;
  expect(fullReused?.input).toBeUndefined();
  expect(fullReused?.inputTruncated).toBe(true);
  expect(String(fullReused?.readHint)).toContain('field: "args"');

  const readAll = (options: Parameters<typeof inspectRun>[3]): string => {
    let offset = 0;
    let content = "";
    for (let n = 0; n < 100; n++) {
      const inspection = inspectRun(journal, run, artifacts, { ...options, offsetBytes: offset, maxBytes: 2048 });
      const chunk = inspection?.chunk;
      expect(chunk).toBeDefined();
      content += chunk!.text;
      if (chunk!.nextOffsetBytes === undefined) return content;
      offset = chunk!.nextOffsetBytes;
    }
    throw new Error("chunk read did not finish");
  };
  expect(readAll({ field: "args" })).toBe(JSON.stringify(bigArgs));
  expect(readAll({ step: "label:reuse", field: "args" })).toBe(JSON.stringify(bigInput));
  expect(readAll({ step: "label:reuse", field: "result" })).toBe(JSON.stringify(bigOutcome));
});
