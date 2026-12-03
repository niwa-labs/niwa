/** The observed timeline of a workflow run, projected from `RunStore` and session records. */

import { recordId, storedOutcome } from "@niwa-labs/core";
import type { ArtifactStore, JournalReader, RecordTypeName, Seq, StoredRecord } from "@niwa-labs/core";
import { UsageAccumulator, UsageTotalsSchema } from "@niwa-labs/harness";
import { requestAsk } from "@niwa-labs/requests/records";
import {
  NiwaSessionIdSchema,
  SessionBoxManifest,
  SessionEnded,
  SessionMarked,
  SessionRefInput,
  SessionStarted,
  SessionTransferred,
  SessionTurnEnded,
  sessionAskAndWait,
  sessionEnd,
  sessionSend,
  sessionTurnWait,
} from "@niwa-labs/sessions/records";
import { z } from "zod";

import { WorkflowDiagnosis } from "./diagnosis-schema.ts";
import { diagnoseWorkflow } from "./diagnosis.ts";
import { InstallationId, RunId, WorkflowId, WorkflowVersion } from "./records.ts";
import type { StepOutcome } from "./records.ts";
import { runStoreOf } from "./run-store.ts";
import type { StepAttemptState } from "./run-store.ts";
import { PhaseProgress, RunStatus, statusOf } from "./status.ts";

const ReceivedAt = z.iso.datetime();

export const WorkflowStep = z.object({
  id: z.string(),
  label: z.string(),
  key: z.string(),
  action: z.string(),
  branch: z.string().optional(),
  prompt: z.string().optional(),
  waitEvent: z.string().optional(),
  dueAt: ReceivedAt.optional(),
  /** A predictable timer.fired filter: empty matches the next scheduled timer. */
  timerName: z.string().optional(),
  /** The step belongs to a superseded attempt. */
  historical: z.boolean().optional(),
  startedAt: ReceivedAt,
  endedAt: ReceivedAt.optional(),
  status: z.enum(["running", "paused", "completed", "failed", "unknown", "skipped", "cancelled"]),
  session: NiwaSessionIdSchema.optional(),
  sequence: z.number().optional(),
  endSequence: z.number().optional(),
  sessionResult: z.enum(["sent", "queued", "handled", "completed", "ended", "no-answer", "invalid-answer", "timed-out", "closed", "already-closed"]).optional(),
  sessionEndRecord: z.string().optional(),
  /** The declared phase the step belongs to, when the script named one. */
  phase: z.string().optional(),
  /** The call has an effect: it was made under a contract other than repeat, so running it again repeats the effect. */
  effect: z.boolean().optional(),
  /** A later start of the run took this step's answer instead of making the call again. */
  reused: z.boolean().optional(),
});
export type WorkflowStep = z.infer<typeof WorkflowStep>;

export const WorkflowInspection = z.object({
  run: RunId,
  status: RunStatus,
  diagnosis: WorkflowDiagnosis.optional(),
  observedAt: ReceivedAt.optional(),
  origin: z.object({
    file: z.string(),
    args: z.unknown().optional(),
    label: z.string().optional(),
    workflow: WorkflowId.optional(),
    version: WorkflowVersion.optional(),
    installation: InstallationId.optional(),
    directory: z.string().optional(),
    requestedAt: ReceivedAt,
    sourceSeq: z.number().optional(),
    startedAt: ReceivedAt.optional(),
    finishedAt: ReceivedAt.optional(),
  }),
  sessions: z.array(z.object({
    boxed: z.boolean().optional(),
    id: NiwaSessionIdSchema,
    ref: z.string(),
    parentSession: z.string().optional(),
    startedAt: ReceivedAt,
    startSequence: z.number().optional(),
    end: z.object({ at: ReceivedAt, sequence: z.number(), record: z.string() }).optional(),
    usage: UsageTotalsSchema.optional(),
  })),
  /** Aggregated token, cache and USD spend totals across sessions of this run that reported usage. */
  usage: UsageTotalsSchema.optional(),
  /** The phases the script declares, in order, each done, current or ahead, with the steps that named it. Empty when it declares none. */
  phases: z.array(PhaseProgress.extend({ steps: z.array(WorkflowStep) })),
  /** The steps that named no phase. */
  steps: z.array(WorkflowStep),
});
export type WorkflowInspection = z.infer<typeof WorkflowInspection>;

const Prompt = z.object({
  prompt: z.union([z.string(), z.object({ sections: z.array(z.object({ text: z.string() })) }).transform(({ sections }) => sections.map(({ text }) => text).join("\n\n"))]),
});
const OwnedSession = SessionStarted.schema.and(z.object({ parentSession: z.string().optional() }));
const SessionTarget = z.object({ session: SessionRefInput });
const SESSION_TARGET_ACTIONS = new Set([
  "session.ask", "session.ask-and-wait", "session.end", "session.interrupt", "session.resume", "session.send",
  "session.turn-send", "session.turn-wait",
]);
const Question = z.object({ title: z.string() });
const WrappedQuestion = z.object({ input: z.object({ title: z.string() }) });

const iso = (ms: number): string => new Date(ms).toISOString();

function sessionEmission(
  journal: JournalReader,
  operationId: string,
  startedSeq: Seq,
  type: RecordTypeName,
): StoredRecord | undefined {
  if (!operationId) return undefined;
  for (let ordinal = 1; ; ordinal++) {
    const row = journal.get(recordId(`${operationId}/emit/${ordinal}`));
    if (row === undefined) break;
    if (row.type === type && row.seq > startedSeq) return row;
  }
  for (let stepOrd = 1; ; stepOrd++) {
    const first = journal.get(recordId(`${operationId}/step-${stepOrd}/emit/1`));
    if (first === undefined) return undefined;
    for (let ordinal = 1; ; ordinal++) {
      const row = journal.get(recordId(`${operationId}/step-${stepOrd}/emit/${ordinal}`));
      if (row === undefined) break;
      if (row.type === type && row.seq > startedSeq) return row;
    }
  }
}

function labelFromKey(key: string, action: string): { label: string; branch?: string } {
  const labeled = /^(?:(.+)\.)?label:([^~]+)$/.exec(key);
  if (labeled !== null) {
    return { label: labeled[2]!, ...(labeled[1] ? { branch: labeled[1] } : {}) };
  }
  const legacy = /^((?:[^.~]+\.)*?)call-\d+$/.exec(key);
  if (legacy !== null) {
    const branch = legacy[1]?.slice(0, -1);
    return { label: action, ...(branch ? { branch } : {}) };
  }
  const sited = /^((?:@[^.~]+|[ps]\d+\.\d+)(?:\.(?:@[^.~]+|[ps]\d+\.\d+|[a-zA-Z0-9_-]+))*)\.[a-zA-Z0-9_.-]+#\d+(?:@\d+)?$/.exec(key);
  if (sited !== null) {
    return { label: action, branch: sited[1]! };
  }
  return { label: action };
}

function sessionResultOf(action: string, outcome: StepOutcome | undefined, artifacts: ArtifactStore | undefined): WorkflowStep["sessionResult"] {
  if (outcome === undefined || outcome.status !== "completed") return undefined;
  if (!["session.send", "session.turn-send", "session.turn-wait", "session.end", "session.ask-and-wait"].includes(action)) return undefined;
  let value = outcome.value;
  if (outcome.artifact !== undefined) {
    try {
      const read = storedOutcome(outcome, artifacts);
      if (read.status === "completed") value = read.value;
    } catch {
      return undefined;
    }
  }
  if (action === sessionTurnWait.name) return sessionTurnWait.output.safeParse(value).data?.status;
  if (action === sessionAskAndWait.name) return sessionAskAndWait.output.safeParse(value).data?.result.status;
  if (action === sessionEnd.name) {
    const result = sessionEnd.output.safeParse(value).data;
    return result === undefined ? undefined : result.ended ? "closed" : "already-closed";
  }
  const receipt = sessionSend.output.safeParse(value).data?.receipt;
  return receipt?.status === "queued" || receipt?.status === "handled" ? receipt.status : receipt && "sent";
}

function statusOfAttempt(
  attempt: StepAttemptState,
  isLatest: boolean,
  pausedKey: string | undefined,
  pausedAttempt: number | undefined,
  runFinished: boolean,
  runCancelled: boolean,
): WorkflowStep["status"] {
  if (attempt.resolution?.choice === "skip" || attempt.outcome?.status === "skipped") return "skipped";
  if (attempt.cancelledByStop !== undefined || attempt.outcome?.status === "cancelled") return "cancelled";
  if (attempt.outcome !== undefined) {
    if (attempt.outcome.status === "denied") return "failed";
    return attempt.outcome.status;
  }
  if (isLatest && pausedKey === attempt.key && pausedAttempt === attempt.attempt) return "paused";
  if (runCancelled && isLatest) return "cancelled";
  if (!isLatest || runFinished) return "unknown";
  return "running";
}

export function inspectRun(journal: JournalReader, run: RunId, artifacts?: ArtifactStore): WorkflowInspection | undefined {
  const store = runStoreOf(journal);
  const state = store.get(run);
  if (state === undefined) return undefined;

  const status = statusOf(journal, run, store);
  const { file, args, label, workflow, version, installation, directory } = state.requested;

  // Sessions started by this run OR transferred into this run.
  const transferredIn = new Set(
    journal
      .find({ type: SessionTransferred.name, field: "toRun", equals: run })
      .map((row) => SessionTransferred.schema.parse(row.data).session),
  );
  const sessionRows = journal
    .find({ type: SessionStarted.name })
    .filter((row) => {
      const data = SessionStarted.schema.safeParse(row.data).data;
      return data !== undefined && (data.run === run || transferredIn.has(data.session));
    });

  const identities = new Map<string, WorkflowStep["session"]>();
  for (const row of sessionRows) {
    const { id, session } = SessionStarted.schema.parse(row.data);
    identities.set(session, identities.has(session) ? undefined : id);
  }

  const phases = (status.phases ?? []).map((phase) => ({ ...phase, steps: [] as WorkflowStep[] }));
  const steps: WorkflowStep[] = [];
  const runFinished = state.finished !== undefined;
  const runCancelled = state.finished?.outcome.status === "cancelled";

  for (const attempt of state.attempts) {
    if (attempt.key.includes("~")) continue;
    const isLatest = state.steps.get(attempt.key) === attempt;
    const parsedKey = labelFromKey(attempt.key, attempt.action);
    const branch = attempt.branch || parsedKey.branch || undefined;
    const phase = attempt.phase ?? state.stepPhases.get(attempt.key);
    const stepStatus = statusOfAttempt(attempt, isLatest, state.paused?.key, state.paused?.attempt, runFinished, runCancelled);

    const endAt =
      attempt.resolution?.choice === "skip"
        ? attempt.resolution.at
        : attempt.cancelledByStop !== undefined
          ? attempt.cancelledByStop.at
          : attempt.settledAt ?? (runCancelled && isLatest ? state.finished?.at : undefined);
    const endSeq =
      attempt.resolution?.choice === "skip"
        ? attempt.resolution.seq
        : attempt.cancelledByStop !== undefined
          ? attempt.cancelledByStop.seq
          : attempt.settledJournalSeq ?? (runCancelled && isLatest ? state.finished?.seq : undefined);

    const waitEvent =
      attempt.wait?.kind === "record"
        ? attempt.wait.type
        : attempt.wait?.kind === "timer"
          ? "timer.slept"
          : undefined;
    const dueAtMs =
      attempt.wait?.kind === "timer"
        ? attempt.wait.wakeAt
        : attempt.wait?.kind === "record"
          ? attempt.wait.wakeAt
          : undefined;
    const timerName =
      attempt.wait?.kind === "record" &&
      attempt.wait.type === "timer.fired" &&
      Object.keys(attempt.wait.filter ?? {}).every((k) => k === "timer")
        ? String(attempt.wait.filter?.timer ?? "")
        : undefined;

    const prompt =
      attempt.action === requestAsk.name
        ? (WrappedQuestion.safeParse(attempt.input).data?.input.title ?? Question.safeParse(attempt.input).data?.title)
        : Prompt.safeParse(attempt.input).data?.prompt;

    const target = SESSION_TARGET_ACTIONS.has(attempt.action) ? SessionTarget.safeParse(attempt.input).data?.session : undefined;
    const exactTarget = typeof target === "object" ? `${target.harness} ${target.native}` : target;
    const startedRow =
      attempt.resource === undefined &&
      exactTarget === undefined &&
      (attempt.action === "session.start" || attempt.action.startsWith("session.start."))
        ? sessionEmission(journal, attempt.operationId, attempt.startedSeq, SessionStarted.name)
        : undefined;
    const session =
      attempt.resource?.kind === "session"
        ? NiwaSessionIdSchema.safeParse(attempt.resource.id).data ?? identities.get(attempt.resource.ref)
        : exactTarget !== undefined
          ? NiwaSessionIdSchema.safeParse(exactTarget).data ?? identities.get(exactTarget)
          : startedRow === undefined
            ? undefined
            : SessionStarted.schema.safeParse(startedRow.data).data?.id;
    const sessionEndRecord =
      attempt.action === sessionEnd.name
        ? sessionEmission(journal, attempt.operationId, attempt.startedSeq, SessionEnded.name)?.id
        : undefined;

    const isReused = attempt.reusedFrom !== undefined || (isLatest && state.reusedBySuccessor.has(attempt.key));
    const step: WorkflowStep = {
      ...(waitEvent === undefined ? {} : { waitEvent }),
      ...(timerName === undefined ? {} : { timerName }),
      ...(dueAtMs === undefined ? {} : { dueAt: iso(dueAtMs) }),
      ...(!isLatest ? { historical: true } : {}),
      id: String(attempt.startRecordId),
      key: attempt.key,
      label: parsedKey.label,
      action: attempt.action,
      ...(branch === undefined ? {} : { branch }),
      ...(prompt === undefined ? {} : { prompt }),
      startedAt: iso(attempt.startedAt),
      ...(endAt === undefined ? {} : { endedAt: iso(endAt) }),
      status: stepStatus,
      ...(session === undefined ? {} : { session }),
      sequence: attempt.startedSeq,
      ...(endSeq === undefined ? {} : { endSequence: endSeq }),
      ...(sessionResultOf(attempt.action, attempt.outcome, artifacts) === undefined
        ? {}
        : { sessionResult: sessionResultOf(attempt.action, attempt.outcome, artifacts) }),
      ...(sessionEndRecord === undefined ? {} : { sessionEndRecord: String(sessionEndRecord) }),
      ...(phase === undefined ? {} : { phase }),
      ...(attempt.recovery !== undefined && attempt.recovery !== "repeat" ? { effect: true } : {}),
      ...(isReused ? { reused: true } : {}),
    };
    (phases.find((one) => one.title === phase)?.steps ?? steps).push(step);
  }

  const diagnosed = diagnoseWorkflow(status, state);
  const finishedAt = state.finished === undefined ? undefined : iso(state.finished.at);

  const runUsage = new UsageAccumulator();
  const seenSessions = new Set<string>();
  const sessions = sessionRows.map((row) => {
    const session = OwnedSession.parse(row.data);
    const lastMark = journal.find({ type: SessionMarked.name, field: "session", equals: session.session }).at(-1);
    const mark = lastMark && SessionMarked.schema.parse(lastMark.data).mark;
    const manifested = mark && journal.find({ type: SessionBoxManifest.name, field: "mark", equals: mark }).length > 0;
    const boxed = manifested ? true : session.box === false || session.box === "harness" ? false : undefined;
    const end = identities.get(session.session) === session.id
      ? journal.find({ type: SessionEnded.name, field: "session", equals: session.session, after: row.seq })[0]
      : undefined;
    const sessionUsage = new UsageAccumulator();
    for (const turnRow of journal.find({ type: SessionTurnEnded.name, field: "session", equals: session.session, after: row.seq })) {
      if (end !== undefined && turnRow.seq > end.seq) break;
      const parsed = SessionTurnEnded.schema.safeParse(turnRow.data);
      if (parsed.success && parsed.data.usage !== undefined) {
        sessionUsage.add(session.session, parsed.data.usage);
      }
    }
    const totals = sessionUsage.snapshot();
    if (totals !== undefined && !seenSessions.has(session.session)) {
      seenSessions.add(session.session);
      runUsage.addTotals(totals);
    }
    return {
      ...(boxed === undefined ? {} : { boxed }),
      id: session.id,
      ref: session.session,
      parentSession: session.parentSession,
      startedAt: iso(row.at),
      startSequence: row.seq,
      ...(end && { end: { at: iso(end.at), sequence: end.seq, record: end.id } }),
      ...(totals === undefined ? {} : { usage: totals }),
    };
  });

  const runTotals = runUsage.snapshot();
  return {
    run,
    status,
    diagnosis: diagnosed.diagnosis,
    observedAt: iso(diagnosed.observed),
    origin: {
      file,
      args,
      ...(state.startedSeq === undefined ? {} : { sourceSeq: state.startedSeq }),
      label,
      workflow,
      version,
      installation,
      directory,
      requestedAt: iso(state.requestedAt),
      ...(state.startedAt === undefined ? {} : { startedAt: iso(state.startedAt) }),
      ...(finishedAt === undefined ? {} : { finishedAt }),
    },
    phases,
    steps,
    sessions,
    ...(runTotals === undefined ? {} : { usage: runTotals }),
  };
}
