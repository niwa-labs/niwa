// RunStore hydrates offloaded session turn results and request answers, keeps metadata-only folds
// free of artifact reads, and refuses a missing store instead of silently dropping a payload.

import { createHash } from "node:crypto";

import { expect, test } from "bun:test";

import { ArtifactMissing, recordId, storedOutcome } from "@niwa-labs/core";
import type { ArtifactRef, ArtifactStore, ArtifactWriter, StoredRecord } from "@niwa-labs/core";
import { RequestAnswered, RequestCreated } from "@niwa-labs/requests/records";
import { SessionTurnSettled, hydrateSettledResult } from "@niwa-labs/sessions/records";

import { REQUEST_WAIT_NAME } from "../src/bridge.ts";
import { RunRequested, RunId, RunStarted, StepStarted } from "../src/records.ts";
import { RunStore } from "../src/run-store.ts";
import { waitingFor } from "../src/waiting.ts";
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

function rowOf(type: string, data: Record<string, unknown>, seqNum: number): StoredRecord {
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
    store.absorb(rowOf(type, data, seqNum));
  };
}

const SESSION = "fake-h native-1";
const QUESTION = { kind: "text", title: "Ask" } as const;
const OWNER = { kind: "owner" } as const;

test("RunStore hydrates offloaded SessionTurnSettled values, keeps null values, and strips refs", () => {
  const artifacts = new MemoryArtifacts();
  const store = new RunStore(artifacts);
  const push = pusher(store);
  const run = RunId.parse("run-aaaaaa");
  push(RunRequested.name, { run, file: "/synthetic/flow.ts", args: { ok: true } });
  push(RunStarted.name, { run, file: "/synthetic/flow.ts", args: { ok: true } });

  const value = { report: "x".repeat(400 * 1024), nested: { ok: true } };
  const valueRef = artifacts.put(JSON.stringify(value), "application/json");
  push(SessionTurnSettled.name, {
    session: SESSION,
    operation: "op-completed",
    result: { status: "completed", valueArtifact: valueRef, usage: { input: 1, output: 2 } },
  });
  const completed = store.settledTurn(SESSION, "op-completed");
  expect(completed).toEqual({ status: "completed", value, usage: { input: 1, output: 2 } });
  expect("valueArtifact" in (completed ?? {})).toBe(false);

  push(SessionTurnSettled.name, { session: SESSION, operation: "op-null", result: { status: "completed", value: null } });
  const nullValue = store.settledTurn(SESSION, "op-null");
  expect(nullValue).toEqual({ status: "completed", value: null });
  expect(Object.hasOwn(nullValue ?? {}, "value")).toBe(true);

  const diagnostic = "d".repeat(400 * 1024);
  const diagnosticRef = artifacts.put(diagnostic, "text/plain; charset=utf-8");
  const failure = { kind: "harness" as const };
  push(SessionTurnSettled.name, {
    session: SESSION,
    operation: "op-ended",
    result: { status: "ended", how: "failed", diagnosticArtifact: diagnosticRef, failure },
  });
  const ended = store.settledTurn(SESSION, "op-ended");
  expect(ended).toEqual({ status: "ended", how: "failed", diagnostic, failure });
  expect("diagnosticArtifact" in (ended ?? {})).toBe(false);

  push(SessionTurnSettled.name, { session: SESSION, operation: "op-handled", result: { status: "handled" } });
  expect(store.settledTurn(SESSION, "op-handled")).toEqual({ status: "handled" });
});

test("RunStore hydrates offloaded args, inputs, request answers and turn results, letting the ref win", () => {
  const artifacts = new MemoryArtifacts();
  const bigArgs = { prompt: "a".repeat(400 * 1024) };
  const bigStarted = { prompt: "s".repeat(64 * 1024) };
  const bigInput = { prompt: "b".repeat(400 * 1024) };
  const bigAnswer = { text: "c".repeat(400 * 1024) };
  const bigValue = { report: "d".repeat(400 * 1024) };
  const argsRef = artifacts.put(JSON.stringify(bigArgs), "application/json");
  const startedRef = artifacts.put(JSON.stringify(bigStarted), "application/json");
  const inputRef = artifacts.put(JSON.stringify(bigInput), "application/json");
  const answerRef = artifacts.put(JSON.stringify(bigAnswer), "application/json");
  const valueRef = artifacts.put(JSON.stringify(bigValue), "application/json");
  const run = RunId.parse("run-bbbbbb");
  const rows: Array<{ type: string; data: Record<string, unknown> }> = [
    {
      type: RunRequested.name,
      data: { run, file: "/synthetic/flow.ts", argsArtifact: argsRef, label: "bridge" },
    },
    {
      type: RunStarted.name,
      data: { run, file: "/synthetic/flow.ts", argsArtifact: startedRef },
    },
    {
      type: StepStarted.name,
      data: {
        run,
        key: "label:call",
        attempt: 1,
        action: "test.call",
        inputArtifact: inputRef,
        inputHash: "h",
        operationId: `${run}/label:call#1`,
      },
    },
    {
      type: RequestCreated.name,
      data: { id: "req-aaaaaa", to: OWNER, question: "q", input: QUESTION },
    },
    {
      type: RequestAnswered.name,
      data: { id: "req-aaaaaa", answer: { text: "bounded stub" }, answerArtifact: answerRef },
    },
    {
      type: RequestCreated.name,
      data: { id: "req-bbbbbb", to: OWNER, question: "q2", input: QUESTION },
    },
    {
      type: RequestAnswered.name,
      data: { id: "req-bbbbbb", answer: { text: "second stub" }, answerArtifact: answerRef },
    },
    {
      type: SessionTurnSettled.name,
      data: { session: SESSION, operation: "op-1", result: { status: "completed", valueArtifact: valueRef } },
    },
  ];

  const plain = new RunStore();
  const pushPlain = pusher(plain);
  for (const row of rows) pushPlain(row.type, row.data);
  expect(plain.ids()).toEqual([run]);
  const plainState = plain.get(run);
  expect(plainState?.requested.file).toBe("/synthetic/flow.ts");
  expect(plainState?.requested.label).toBe("bridge");
  expect(() => plainState?.requested.args).toThrow(ArtifactMissing);
  const plainStep = plainState?.steps.get("label:call");
  expect(() => plainStep?.input).toThrow(ArtifactMissing);
  const plainRequest = plain.request("req-aaaaaa");
  expect(plainRequest?.status).toBe("answered");
  expect(() => plainRequest?.answer).toThrow(ArtifactMissing);
  expect(() => plain.request("req-bbbbbb")?.answer).toThrow(ArtifactMissing);
  expect(() => plain.settledTurn(SESSION, "op-1")).toThrow(ArtifactMissing);

  const hydrated = new RunStore(artifacts);
  const pushHydrated = pusher(hydrated);
  for (const row of rows) pushHydrated(row.type, row.data);
  const state = hydrated.get(run);
  expect(state?.requested.args).toEqual(bigArgs);
  expect("argsArtifact" in (state?.requested ?? {})).toBe(false);
  expect(state?.started?.args).toEqual(bigStarted);
  const step = state?.steps.get("label:call");
  expect(step?.input).toEqual(bigInput);
  expect("inputArtifact" in (step ?? {})).toBe(false);
  expect(hydrated.request("req-aaaaaa")?.answer).toEqual(bigAnswer);
  expect(hydrated.request("req-bbbbbb")?.answer).toEqual(bigAnswer);
  expect("answerArtifact" in (hydrated.request("req-aaaaaa") ?? {})).toBe(false);
  const turn = hydrated.settledTurn(SESSION, "op-1");
  expect(turn).toEqual({ status: "completed", value: bigValue });
  expect("valueArtifact" in (turn ?? {})).toBe(false);
});

test("RunStore keeps legacy inline args, inputs, answers and turn results whole without a store", () => {
  const store = new RunStore();
  const push = pusher(store);
  const run = RunId.parse("run-cccccc");
  const args = { prompt: "small" };
  const input = { prompt: "also small" };
  const answer = { text: "inline answer" };
  push(RunRequested.name, { run, file: "/synthetic/flow.ts", args });
  push(RunStarted.name, { run, file: "/synthetic/flow.ts", args });
  push(StepStarted.name, {
    run,
    key: "label:small",
    attempt: 1,
    action: "test.call",
    input,
    inputHash: "h",
    operationId: `${run}/label:small#1`,
  });
  push(RequestCreated.name, { id: "req-cccccc", to: OWNER, question: "q", input: QUESTION });
  push(RequestAnswered.name, { id: "req-cccccc", answer });
  push(SessionTurnSettled.name, {
    session: SESSION,
    operation: "op-inline",
    result: { status: "completed", value: { answer: "inline" } },
  });

  const state = store.get(run);
  expect(state?.requested.args).toEqual(args);
  expect(state?.started?.args).toEqual(args);
  expect(state?.steps.get("label:small")?.input).toEqual(input);
  expect(store.request("req-cccccc")?.answer).toEqual(answer);
  expect(store.settledTurn(SESSION, "op-inline")).toEqual({ status: "completed", value: { answer: "inline" } });
});

test("a referenced payload missing from the artifact store is reported as ArtifactMissing", () => {
  const artifacts = new MemoryArtifacts();
  const store = new RunStore(artifacts);
  const push = pusher(store);
  const missing: ArtifactRef = { digest: `sha256:${"0".repeat(64)}`, size: 12, type: "application/json" };
  push(SessionTurnSettled.name, {
    session: SESSION,
    operation: "op-missing",
    result: { status: "completed", valueArtifact: missing },
  });
  expect(() => store.settledTurn(SESSION, "op-missing")).toThrow(ArtifactMissing);
});

test("the sessions stored schema and hydrateSettledResult resolve optional refs and strip them", () => {
  const artifacts = new MemoryArtifacts();
  const ref = artifacts.put(JSON.stringify({ ok: true }), "application/json");
  const parseResult = (result: unknown) =>
    SessionTurnSettled.schema.parse({ session: SESSION, operation: "op", result }).result;
  expect(hydrateSettledResult(parseResult({ status: "completed", valueArtifact: ref }), artifacts)).toEqual({
    status: "completed",
    value: { ok: true },
  });
  expect(hydrateSettledResult(parseResult({ status: "completed", value: null }), artifacts)).toEqual({
    status: "completed",
    value: null,
  });
  expect(hydrateSettledResult(parseResult({ status: "completed", value: 1 }), undefined)).toEqual({ status: "completed", value: 1 });
  expect(hydrateSettledResult(parseResult({ status: "ended", how: "failed", diagnostic: "boom" }), undefined)).toEqual({
    status: "ended",
    how: "failed",
    diagnostic: "boom",
  });
  expect(() => parseResult({ status: "completed", valueArtifact: { digest: "nope" } })).toThrow();
});

test("metadata-only waiting projections survive offloaded step inputs without an artifact store", () => {
  const artifacts = new MemoryArtifacts();
  const inputRef = artifacts.put(JSON.stringify({ session: SESSION }), "application/json");
  const store = new RunStore();
  const push = pusher(store);
  const run = RunId.parse("run-dddddd");
  push(RunRequested.name, { run, file: "/synthetic/flow.ts" });
  push(StepStarted.name, {
    run,
    key: "label:call",
    attempt: 1,
    action: "test.call",
    inputArtifact: inputRef,
    inputHash: "h",
    operationId: `${run}/label:call#1`,
  });
  expect(waitingFor({} as never, run, [], store)).toBe("call test.call");

  const askRun = RunId.parse("run-eeeeee");
  const askStore = new RunStore();
  const pushAsk = pusher(askStore);
  pushAsk(RunRequested.name, { run: askRun, file: "/synthetic/flow.ts" });
  pushAsk(StepStarted.name, {
    run: askRun,
    key: "label:ask",
    attempt: 1,
    action: "session.ask",
    inputArtifact: inputRef,
    inputHash: "h",
    operationId: `${askRun}/label:ask#1`,
  });
  expect(waitingFor({} as never, askRun, [], askStore)).toBe("session turn");
});

interface RunnerInternals {
  handleCommit(rows: readonly StoredRecord[]): void;
  turnWaiters: Map<string, Set<{ run: RunId; key: string; attempt: number }>>;
  requestWaiters: Map<string, Set<{ run: RunId; key: string; attempt: number; requestId: string }>>;
  settleWait: (...args: unknown[]) => Promise<void>;
}

test("runner live turn listener settles with the hydrated SessionTurnSettled result", async () => {
  const artifacts = new MemoryArtifacts();
  const store = new RunStore(artifacts);
  const runner = new WorkflowRunner({ api: { artifacts }, db: { open: false }, store } as never);
  const internals = runner as unknown as RunnerInternals;
  const captured: unknown[] = [];
  internals.settleWait = (...args: unknown[]) => {
    captured.push(args[3]);
    return Promise.resolve();
  };
  const run = RunId.parse("run-ffffff");
  const value = { report: "z".repeat(400 * 1024) };
  const valueRef = artifacts.put(JSON.stringify(value), "application/json");
  internals.turnWaiters.set(`${SESSION}\0op-live`, new Set([{ run, key: "label:turn", attempt: 1 }]));

  internals.handleCommit([
    rowOf(
      SessionTurnSettled.name,
      { session: SESSION, operation: "op-live", result: { status: "completed", valueArtifact: valueRef } },
      1,
    ),
  ]);
  await Promise.resolve();
  await Promise.resolve();
  expect(captured).toHaveLength(1);
  const outcome = storedOutcome<unknown>(captured[0], artifacts);
  expect(outcome).toEqual({ status: "completed", value: { status: "completed", value } });
  const recorded = outcome.status === "completed" ? (outcome.value as { value?: unknown; valueArtifact?: unknown }) : {};
  expect("valueArtifact" in recorded).toBe(false);
});

test("runner live request listener settles with the hydrated RequestAnswered answer", async () => {
  const artifacts = new MemoryArtifacts();
  const store = new RunStore(artifacts);
  const push = pusher(store);
  const run = RunId.parse("run-abcdef");
  const answer = { text: "q".repeat(400 * 1024) };
  const answerRef = artifacts.put(JSON.stringify(answer), "application/json");
  push(RunRequested.name, { run, file: "/synthetic/flow.ts", args: {} });
  push(StepStarted.name, {
    run,
    key: "label:ask",
    attempt: 1,
    action: REQUEST_WAIT_NAME,
    input: {},
    inputHash: "h",
    operationId: `${run}/label:ask#1`,
  });
  push(RequestCreated.name, { id: "req-aaaaaa", to: OWNER, question: "q", input: QUESTION });

  const runner = new WorkflowRunner({ api: { artifacts }, db: { open: false }, store } as never);
  const internals = runner as unknown as RunnerInternals;
  const captured: unknown[] = [];
  internals.settleWait = (...args: unknown[]) => {
    captured.push(args[3]);
    return Promise.resolve();
  };
  internals.requestWaiters.set(
    "req-aaaaaa",
    new Set([{ run, key: "label:ask", attempt: 1, requestId: "req-aaaaaa" }]),
  );

  internals.handleCommit([
    rowOf(
      RequestAnswered.name,
      { id: "req-aaaaaa", answer: { text: "bounded stub" }, answerArtifact: answerRef },
      4,
    ),
  ]);
  await Promise.resolve();
  await Promise.resolve();
  expect(captured).toHaveLength(1);
  const outcome = storedOutcome<unknown>(captured[0], artifacts);
  expect(outcome).toEqual({ status: "completed", value: { id: "req-aaaaaa", answer } });
});
