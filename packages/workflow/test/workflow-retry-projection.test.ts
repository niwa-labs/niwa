import { expect, test } from "bun:test";
import { recordId, seq } from "@niwa-labs/core";
import type { JournalReader, RecordTypeName, StoredRecord } from "@niwa-labs/core";
import { requestAsk } from "@niwa-labs/requests/records";
import { SessionStarted } from "@niwa-labs/sessions/records";

import { WorkflowInspection, inspectRun } from "../src/inspect.ts";
import { workflowInspect } from "../src/actions.ts";
import { WAIT_NAME } from "../src/bridge.ts";
import { PhaseEntered, RunFinished, RunId, RunPaused, RunRequested, RunStarted, RunSuperseded, StepPhase, StepResolved, StepSettled, StepStarted } from "../src/records.ts";
import { runEntry, statusOf } from "../src/status.ts";

function fixture(start = true) {
  let run = RunId.parse("run-58a60f");
  let settledSeq = 0;
  let runSeq = 0;
  const records: StoredRecord[] = [];
  const journal: JournalReader = {
    get: (id) => records.find((row) => row.id === id),
    find: ({ type, field, equals, after = 0 }) => records.filter((row) =>
      row.type === type && row.seq > after && (field === undefined || (row.data as Record<string, unknown>)[field] === equals)),
    since: (from, types) => records.filter((row) => row.seq > from && (types === undefined || types.includes(row.type))),
    last: () => seq(records.length),
    query: () => { throw new Error("Unexpected query"); },
    tail: () => { throw new Error("Unexpected tail"); },
  };
  function add(type: RecordTypeName, data: Record<string, unknown>, identifier = String(records.length)) {
    const id = recordId(identifier);
    records.push({
      id, type, data, seq: seq(records.length + 1), cause: null, root: id,
      actor: { kind: "plugin", plugin: "workflow" },
      at: 1_700_000_000_000 + records.length, schema: 1, stream: "main",
    } as StoredRecord);
  }
  const file = "example.js";
  const phases = [{ title: "agent" }, { title: "parallel wait" }];
  add(RunRequested.name, { run, file, args: {}, phases });
  if (start) add(RunStarted.name, { run, file, args: {}, phases });
  const agent = "p1.0.label:ask";
  const parallel = "p1.1.label:event";
  add(PhaseEntered.name, { run, branch: "p1.0", phase: "agent" });
  add(PhaseEntered.name, { run, branch: "p1.1", phase: "parallel wait" });
  add(StepPhase.name, { run, key: agent, phase: "agent" });
  add(StepPhase.name, { run, key: parallel, phase: "parallel wait" });
  function intent(
    key: string,
    action: string,
    input: unknown,
    attempt = 1,
    wait?: Record<string, unknown>,
  ) {
    const operationId = `${run}/${key}#${String(attempt)}`;
    const base = `${run}/step/${key}#${String(attempt)}`;
    add(
      StepStarted.name,
      {
        run,
        key,
        attempt,
        action,
        input,
        inputHash: "h",
        operationId,
        ...(action === "test.write" || action.startsWith("session.start.") ? { effect: "write", recovery: "do-not-repeat" } : {}),
        ...(wait === undefined ? {} : { wait }),
      },
      `${base}/started`,
    );
    return {
      operationId,
      session: (id: string) => add(SessionStarted.name, { run, id, session: "codex-sol native-" + id }, `${operationId}/emit/1`),
      end: (status: string, value?: unknown, resource?: Record<string, unknown>) =>
        add(
          StepSettled.name,
          {
            run,
            key,
            attempt,
            settledSeq: ++settledSeq,
            outcome:
              status === "unknown"
                ? { status: "unknown", reason: "unknown" }
                : status === "failed"
                  ? { status: "failed", error: typeof value === "string" ? value : "failed" }
                  : { status, ...(value === undefined ? {} : { value }) },
            ...(resource === undefined ? {} : { resource }),
          },
          `${base}/settled`,
        ),
    };
  }
  function startAgent(attempt: number, id: string) {
    const owner = intent(agent, "session.start.codex-sol", { prompt: "work" }, attempt);
    owner.session(id);
    return owner;
  }
  function revise() {
    const prev = run;
    run = RunId.parse(`run-58a61${String(++runSeq)}`);
    settledSeq = 0;
    add(RunSuperseded.name, { run: prev, by: run });
    add(RunRequested.name, { run, file, args: {}, phases, resumedFrom: prev });
    add(RunStarted.name, { run, file, args: {}, phases, resumedFrom: prev });
    add(PhaseEntered.name, { run, branch: "p1.0", phase: "agent" });
    add(StepPhase.name, { run, key: agent, phase: "agent" });
    return run;
  }
  return { run, journal, add, intent, startAgent, agent, parallel, revise };
}

test("inspection diagnoses queued, paused, and cancelled runs cleanly", () => {
  const { run, journal, add } = fixture(false);
  expect(inspectRun(journal, run)?.diagnosis).toMatchObject({ cause: "queued" });
  add(RunPaused.name, { run, reason: "script error", attempt: 0, choices: ["retry", "cancel"] }, "pause-rec");
  expect(inspectRun(journal, run)?.diagnosis).toMatchObject({
    cause: "workflow-paused",
    reason: "script error",
    record: "pause-rec",
  });
  add(RunFinished.name, { run, outcome: { status: "cancelled" } }, "cancel-rec");
  const cancelled = inspectRun(journal, run);
  expect(cancelled?.diagnosis).toMatchObject({ cause: "cancelled", record: "cancel-rec" });
  expect(cancelled?.origin.finishedAt).toBe(cancelled?.observedAt);
});

test("unknown writes retain their uncertain effect diagnosis across revisions", () => {
  const { run, journal, intent, revise } = fixture();
  intent("publish", "test.write", {}).end("unknown");
  expect(inspectRun(journal, run)?.diagnosis).toMatchObject({
    uncertainEffects: [{ action: "test.write", key: "publish", reason: "unknown" }],
  });
  revise();
  expect(inspectRun(journal, run)?.diagnosis).toMatchObject({
    cause: "superseded",
    uncertainEffects: [{ action: "test.write", key: "publish", reason: "unknown" }],
  });
});

test("retry keeps both session attempts and waits for the active step", () => {
  const { run, journal, add, intent, startAgent, agent, parallel } = fixture();
  const historical = startAgent(1, "s-a795ed");
  historical.end("unknown");
  add(StepResolved.name, { run, key: agent, attempt: 1, choice: "retry" });

  const current = startAgent(2, "s-d550d1");
  const event = intent(parallel, WAIT_NAME, { type: "test.release" }, 1, { kind: "record", type: "test.release", since: 0 });

  const inspect = (historical = true) => WorkflowInspection.parse(inspectRun(journal, run, undefined, { historical }));
  const active = inspect(true);
  expect(active.status?.waiting).toBe("session codex-sol s-d550d1");
  expect(statusOf(journal, run).waiting).toBe(active.status?.waiting);
  expect(runEntry(journal, run).waiting).toBe(active.status?.waiting);
  const activePhase0Steps = (active.steps ?? []).filter((step) => step.phase === active.phases?.[0]?.title);
  const activePhase1Steps = (active.steps ?? []).filter((step) => step.phase === active.phases?.[1]?.title);
  expect(activePhase0Steps.map((step) => step.historical)).toEqual([true, undefined]);
  expect((active.sessions ?? []).map((session) => session.id)).toEqual(["s-a795ed", "s-d550d1"]);
  expect(activePhase0Steps).toMatchObject([
    { status: "unknown", historical: true, session: "s-a795ed", branch: "p1.0", endedAt: expect.any(String) },
    { status: "running", session: "s-d550d1", branch: "p1.0" },
  ]);
  expect(activePhase0Steps[0]?.id).not.toBe(activePhase0Steps[1]?.id);
  expect(activePhase1Steps).toMatchObject([{ status: "running", waitEvent: "test.release", branch: "p1.1" }]);

  // Default (historical: false) omits superseded attempts and reports historicalOmitted.
  const defaultCompact = inspect(false);
  expect(defaultCompact.historicalOmitted).toBe(1);
  expect((defaultCompact.steps ?? []).every((step) => step.historical !== true)).toBe(true);

  current.end("completed", {}, { kind: "session", id: "s-d550d1", ref: "codex-sol native-s-d550d1" });
  expect(inspect().status?.waiting).toBe("wait test.release");
  event.end("completed");
  add(RunFinished.name, { run, outcome: { status: "done", result: null } });
  const finished = inspect();
  expect(finished.status?.waiting).toBeUndefined();
  expect(finished.status?.state).toBe("finished");
  expect((finished.steps ?? []).map((step) => step.status)).toEqual(["unknown", "completed", "completed"]);
});

test("retry resolution clears the pause and cancellation affects the subsequent attempt", () => {
  const { run, journal, add, startAgent, agent } = fixture();
  const first = startAgent(1, "s-a795ed");
  first.end("unknown");
  add(StepResolved.name, { run, key: agent, attempt: 1, choice: "retry" });
  expect(inspectRun(journal, run)?.steps).toMatchObject([
    { status: "unknown", session: "s-a795ed" },
  ]);
  expect(statusOf(journal, run).waiting).toBeUndefined();

  startAgent(2, "s-d550d1");
  add(RunFinished.name, { run, outcome: { status: "cancelled" } });
  const inspected = inspectRun(journal, run, undefined, { historical: true });
  expect(inspected?.status?.waiting).toBeUndefined();
  expect(inspected?.steps).toMatchObject([
    { status: "unknown", historical: true, session: "s-a795ed" },
    { status: "cancelled", endedAt: expect.any(String), session: "s-d550d1" },
  ]);
});

test("revising a run records a superseded predecessor and waits for the new run", () => {
  const { run, journal, startAgent, revise } = fixture();
  startAgent(1, "s-a795ed");
  const nextRun = revise();
  startAgent(1, "s-d550d1");
  const prevInspected = inspectRun(journal, run);
  expect(prevInspected?.status?.supersededBy).toBe(nextRun);
  const nextInspected = inspectRun(journal, nextRun);
  expect(nextInspected?.status?.resumedFrom).toBe(run);
  expect(nextInspected?.status?.waiting).toBe("session codex-sol s-d550d1");
  expect(nextInspected?.steps).toMatchObject([
    { status: "running", session: "s-d550d1" },
  ]);
});

test("the end of an old owner question remains with that attempt after a new one starts", () => {
  const { run, journal, intent, agent } = fixture();
  const first = intent(agent, requestAsk.name, {});
  first.end("failed", "expired");
  intent(agent, requestAsk.name, {}, 2);
  const inspected = inspectRun(journal, run, undefined, { historical: true });
  expect(inspected?.steps).toMatchObject([
    { status: "failed", historical: true, endedAt: expect.any(String) },
    { status: "running" },
  ]);
  expect(inspected?.status?.waiting).toBe("call request.ask");
});
