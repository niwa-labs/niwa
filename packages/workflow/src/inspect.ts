/** The observed timeline of a workflow run, projected from `RunStore` and session records. */

import {
  PREVIEW_MAX_CHARS,
  SUMMARY_DEFAULT_MAX_BYTES,
  ValidationError,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  packPageWithinBytes,
  previewText,
  recordId,
  sliceFieldUtf8,
  storedOutcome,
} from "@niwa-labs/core";
import type { ArtifactStore, JournalReader, RecordTypeName, Seq, StoredRecord } from "@niwa-labs/core";
import { UsageAccumulator } from "@niwa-labs/harness";
import { SessionMeter } from "./turn-usage.ts";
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

import {
  InspectedOrigin,
  InspectedPhase,
  InspectedSession,
  RevisionSummary,
  WorkflowInspection,
  WorkflowStep,
} from "./contracts.ts";
import type { InspectSection } from "./contracts.ts";
import { diagnoseWorkflow } from "./diagnosis.ts";
import type { RunId, StepOutcome } from "./records.ts";
import type { RevisionReport } from "./revise.ts";
import { runStoreOf } from "./run-store.ts";
import type { RunRecordState, RunStore, StepAttemptState } from "./run-store.ts";
import { phasesOf, statusCoreOf, statusOf } from "./status.ts";

export { WorkflowInspection, WorkflowStep } from "./contracts.ts";

const Prompt = z.object({
  prompt: z.union([z.string(), z.object({ sections: z.array(z.object({ text: z.string() })) }).transform(({ sections }) => sections.map(({ text }) => text).join("\n\n"))]),
});
const OwnedSession = SessionStarted.schema.and(z.object({ parentSession: z.string().optional() }));
const SessionTarget = z.object({ session: SessionRefInput });
const SESSION_TARGET_ACTIONS = new Set([
  "session.ask", "session.ask-and-wait", "session.compact", "session.end", "session.goal.clear", "session.goal.create",
  "session.goal.get", "session.goal.patch", "session.interrupt", "session.resume", "session.send",
  "session.turn-send", "session.turn-wait",
]);
const Question = z.object({ title: z.string() });
const WrappedQuestion = z.object({ input: z.object({ title: z.string() }) });

const DEFAULT_INSPECT_LIMIT = 10;
const INLINE_RESULT_SUMMARY_MAX_BYTES = 1024;
const IndexCursorKey = z.number().int().nonnegative();

const iso = (ms: number): string => new Date(ms).toISOString();

export interface InspectRunOptions {
  readonly section?: InspectSection;
  readonly step?: string;
  readonly historical?: boolean;
  readonly includePrompt?: boolean;
  readonly includeArgs?: boolean;
  readonly includeResult?: boolean;
  readonly field?: "prompt" | "args" | "result";
  readonly offsetBytes?: number;
  readonly maxBytes?: number;
  readonly limit?: number;
  readonly cursor?: string;
  readonly revision?: RevisionReport;
}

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

function resolveStepOutcomeValue(outcome: StepOutcome | undefined, artifacts: ArtifactStore | undefined): unknown {
  if (outcome === undefined) return undefined;
  if (outcome.status === "completed") {
    if (outcome.artifact !== undefined) {
      try {
        const read = storedOutcome(outcome, artifacts);
        if (read.status === "completed") return read.value;
      } catch {
        return undefined;
      }
    }
    return outcome.value;
  }
  return outcome;
}

function sessionResultOf(action: string, outcome: StepOutcome | undefined, artifacts: ArtifactStore | undefined): WorkflowStep["sessionResult"] {
  if (outcome === undefined || outcome.status !== "completed") return undefined;
  if (!["session.send", "session.turn-send", "session.turn-wait", "session.end", "session.ask-and-wait"].includes(action)) return undefined;
  const value = resolveStepOutcomeValue(outcome, artifacts);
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

function promptOfAttempt(attempt: StepAttemptState): string | undefined {
  return attempt.action === requestAsk.name
    ? (WrappedQuestion.safeParse(attempt.input).data?.input.title ?? Question.safeParse(attempt.input).data?.title)
    : Prompt.safeParse(attempt.input).data?.prompt;
}

function buildStep(
  run: RunId,
  attempt: StepAttemptState,
  isLatest: boolean,
  state: RunRecordState,
  store: RunStore,
  journal: JournalReader,
  identities: ReadonlyMap<string, WorkflowStep["session"]>,
  artifacts: ArtifactStore | undefined,
  opts: {
    readonly includePrompt: boolean;
    readonly includeArgs: boolean;
    readonly includeResult: boolean;
    readonly maxBytes: number;
  },
): WorkflowStep {
  const runFinished = state.finished !== undefined;
  const runCancelled = state.finished?.outcome.status === "cancelled";
  const parsedKey = labelFromKey(attempt.key, attempt.action);
  const branch = attempt.branch || parsedKey.branch || undefined;
  const phase = attempt.phase ?? state.stepPhases.get(attempt.key);
  const stepStatus = statusOfAttempt(attempt, isLatest, state.paused?.key, state.paused?.attempt, runFinished, runCancelled);
  const stepId = String(attempt.startRecordId);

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

  const rawPrompt = promptOfAttempt(attempt);
  const hints: string[] = [];
  let promptFields: Pick<WorkflowStep, "prompt" | "promptTruncated" | "promptTotalChars"> = {};
  if (rawPrompt !== undefined) {
    const promptBytes = Buffer.byteLength(rawPrompt, "utf8");
    if (opts.includePrompt && promptBytes <= opts.maxBytes) {
      promptFields = { prompt: rawPrompt };
    } else if (opts.includePrompt && promptBytes > opts.maxBytes) {
      const prev = previewText(rawPrompt, PREVIEW_MAX_CHARS);
      promptFields = { prompt: prev.text, promptTruncated: true, promptTotalChars: rawPrompt.length };
      hints.push(`workflow.inspect({ run: "${run}", step: "${stepId}", field: "prompt", offsetBytes: 0 })`);
    } else {
      const prev = previewText(rawPrompt, PREVIEW_MAX_CHARS);
      promptFields = {
        prompt: prev.text,
        ...(prev.truncated ? { promptTruncated: true as const, promptTotalChars: prev.totalChars } : {}),
      };
      if (prev.truncated) {
        hints.push(
          promptBytes > SUMMARY_DEFAULT_MAX_BYTES
            ? `workflow.inspect({ run: "${run}", step: "${stepId}", field: "prompt", offsetBytes: 0 })`
            : `workflow.inspect({ run: "${run}", step: "${stepId}", includePrompt: true })`,
        );
      }
    }
  }

  let argsFields: Pick<WorkflowStep, "args" | "argsPreview" | "argsTruncated" | "argsTotalBytes"> = {};
  if (opts.includeArgs && attempt.input !== undefined && attempt.input !== null) {
    const rawArgs = JSON.stringify(attempt.input);
    const totalBytes = Buffer.byteLength(rawArgs, "utf8");
    if (totalBytes <= opts.maxBytes) {
      argsFields = { args: attempt.input };
    } else {
      argsFields = {
        argsPreview: previewText(rawArgs, PREVIEW_MAX_CHARS).text,
        argsTruncated: true,
        argsTotalBytes: totalBytes,
      };
      hints.push(`workflow.inspect({ run: "${run}", step: "${stepId}", field: "args", offsetBytes: 0 })`);
    }
  }

  let resultFields: Pick<WorkflowStep, "result" | "resultPreview" | "resultTruncated" | "resultTotalBytes"> = {};
  if (opts.includeResult && attempt.outcome !== undefined) {
    const resolved = resolveStepOutcomeValue(attempt.outcome, artifacts);
    if (resolved !== undefined) {
      const rawResult = JSON.stringify(resolved);
      const totalBytes = Buffer.byteLength(rawResult, "utf8");
      if (totalBytes <= opts.maxBytes) {
        resultFields = { result: resolved };
      } else {
        resultFields = {
          resultPreview: previewText(rawResult, PREVIEW_MAX_CHARS).text,
          resultTruncated: true,
          resultTotalBytes: totalBytes,
        };
        hints.push(`workflow.inspect({ run: "${run}", step: "${stepId}", field: "result", offsetBytes: 0 })`);
      }
    }
  }

  const target = SESSION_TARGET_ACTIONS.has(attempt.action) ? SessionTarget.safeParse(attempt.input).data?.session : undefined;
  const exactTarget = typeof target === "object" ? `${target.harness} ${target.native}` : target;
  const startedRow =
    attempt.resource === undefined &&
    exactTarget === undefined &&
    (attempt.action === "session.start" || attempt.action.startsWith("session.start."))
      ? sessionEmission(journal, attempt.operationId, attempt.startedSeq, SessionStarted.name)
      : undefined;
  const deferredSession =
    attempt.resource === undefined &&
    exactTarget === undefined &&
    startedRow === undefined &&
    attempt.wait?.kind === "session_operation" &&
    (attempt.action === "session.start" || attempt.action.startsWith("session.start."))
      ? store.sessionByOperation(attempt.wait.op, true)
      : undefined;
  const session =
    attempt.resource?.kind === "session"
      ? NiwaSessionIdSchema.safeParse(attempt.resource.id).data ?? identities.get(attempt.resource.ref)
      : exactTarget !== undefined
        ? NiwaSessionIdSchema.safeParse(exactTarget).data ?? identities.get(exactTarget)
        : startedRow !== undefined
          ? SessionStarted.schema.safeParse(startedRow.data).data?.id
          : deferredSession !== undefined && deferredSession.startedSeq > attempt.startedSeq
            ? NiwaSessionIdSchema.safeParse(deferredSession.id).data ?? identities.get(deferredSession.ref)
            : undefined;
  const sessionEndRecord =
    attempt.action === sessionEnd.name
      ? sessionEmission(journal, attempt.operationId, attempt.startedSeq, SessionEnded.name)?.id
      : undefined;

  const isReused = attempt.reusedFrom !== undefined || (isLatest && state.reusedBySuccessor.has(attempt.key));
  const sessionResult = sessionResultOf(attempt.action, attempt.outcome, artifacts);

  return {
    ...(waitEvent === undefined ? {} : { waitEvent }),
    ...(timerName === undefined ? {} : { timerName }),
    ...(dueAtMs === undefined ? {} : { dueAt: iso(dueAtMs) }),
    ...(!isLatest ? { historical: true as const } : {}),
    id: stepId,
    key: attempt.key,
    label: parsedKey.label,
    action: attempt.action,
    ...(branch === undefined ? {} : { branch }),
    ...promptFields,
    ...argsFields,
    ...resultFields,
    ...(hints.length === 0 ? {} : { readHint: hints.join("; ") }),
    startedAt: iso(attempt.startedAt),
    ...(endAt === undefined ? {} : { endedAt: iso(endAt) }),
    status: stepStatus,
    ...(session === undefined ? {} : { session }),
    sequence: attempt.startedSeq,
    ...(endSeq === undefined ? {} : { endSequence: endSeq }),
    ...(sessionResult === undefined ? {} : { sessionResult }),
    ...(sessionEndRecord === undefined ? {} : { sessionEndRecord: String(sessionEndRecord) }),
    ...(phase === undefined ? {} : { phase }),
    ...(attempt.recovery !== undefined && attempt.recovery !== "repeat" ? { effect: true as const } : {}),
    ...(isReused ? { reused: true as const } : {}),
  };
}

function buildSessions(journal: JournalReader, run: RunId): {
  sessions: InspectedSession[];
  identities: Map<string, WorkflowStep["session"]>;
  usage: ReturnType<UsageAccumulator["snapshot"]>;
  coverage: { ended: number; reported: number; priced: number; incomplete: number };
} {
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

  const runUsage = new UsageAccumulator();
  const coverage = { ended: 0, reported: 0, priced: 0, incomplete: 0 };
  const seenSessions = new Set<string>();
  const sessions: InspectedSession[] = sessionRows.map((row) => {
    const session = OwnedSession.parse(row.data);
    const lastMark = journal.find({ type: SessionMarked.name, field: "session", equals: session.session }).at(-1);
    const mark = lastMark && SessionMarked.schema.parse(lastMark.data).mark;
    const manifested = mark && journal.find({ type: SessionBoxManifest.name, field: "mark", equals: mark }).length > 0;
    const boxed = manifested ? true : session.box === false || session.box === "harness" ? false : undefined;
    const end =
      identities.get(session.session) === session.id
        ? journal.find({ type: SessionEnded.name, field: "session", equals: session.session, after: row.seq })[0]
        : undefined;
    const sessionUsage = new UsageAccumulator();
    const meter = new SessionMeter();
    const transfers = journal.find({ type: SessionTransferred.name, field: "session", equals: session.session, after: row.seq });
    let transfer = 0;
    let owner = session.run;
    const countOnce = !seenSessions.has(session.session);
    seenSessions.add(session.session);
    for (const turnRow of journal.find({ type: SessionTurnEnded.name, field: "session", equals: session.session, after: row.seq })) {
      if (end !== undefined && turnRow.seq > end.seq) break;
      while (transfers[transfer] && transfers[transfer]!.seq < turnRow.seq)
        owner = SessionTransferred.schema.parse(transfers[transfer++]!.data).toRun;
      const parsed = SessionTurnEnded.schema.safeParse(turnRow.data);
      if (!parsed.success) continue;
      const { turn, usage } = parsed.data;
      // Previous owners establish the cumulative baseline but are not billed here.
      const reading = meter.record(session.session, turn, usage);
      if (!reading || owner !== run) continue;
      if (countOnce) {
        coverage.ended++;
        if (usage) coverage.reported++;
        if (usage?.costUsd !== undefined) coverage.priced++;
        if (usage?.incomplete) coverage.incomplete++;
      }
      if (reading.delta) sessionUsage.addTotals(reading.delta);
    }
    const totals = sessionUsage.snapshot();
    if (totals && countOnce) runUsage.addTotals(totals);
    return {
      ...(boxed === undefined ? {} : { boxed }),
      id: session.id,
      ref: session.session,
      ...(session.parentSession === undefined ? {} : { parentSession: session.parentSession }),
      startedAt: iso(row.at),
      startSequence: row.seq,
      ...(end && { end: { at: iso(end.at), sequence: end.seq, record: end.id } }),
      ...(totals === undefined ? {} : { usage: totals }),
    };
  });

  return { sessions, identities, usage: runUsage.snapshot(), coverage };
}

function buildOrigin(
  state: RunRecordState,
  includeArgs: boolean,
  maxBytes: number,
): InspectedOrigin {
  const { file, args, label, workflow, version, installation, directory } = state.requested;
  const finishedAt = state.finished === undefined ? undefined : iso(state.finished.at);

  let argsFields: Pick<InspectedOrigin, "args" | "argsPreview" | "argsTruncated" | "argsTotalBytes"> = {};
  let readHint: string | undefined;
  if (args !== undefined && args !== null) {
    const raw = JSON.stringify(args);
    const totalBytes = Buffer.byteLength(raw, "utf8");
    const chunkHint = `workflow.inspect({ run: "${state.run}", section: "origin", field: "args", offsetBytes: 0 })`;
    if (includeArgs && totalBytes <= maxBytes) {
      argsFields = { args };
    } else if (includeArgs && totalBytes > maxBytes) {
      argsFields = {
        argsPreview: previewText(raw, PREVIEW_MAX_CHARS).text,
        argsTruncated: true,
        argsTotalBytes: totalBytes,
      };
      readHint = chunkHint;
    } else if (raw !== "{}" && raw !== "[]") {
      const prev = previewText(raw, PREVIEW_MAX_CHARS);
      argsFields = {
        argsPreview: prev.text,
        argsTruncated: true,
        argsTotalBytes: totalBytes,
      };
      readHint =
        totalBytes > SUMMARY_DEFAULT_MAX_BYTES
          ? chunkHint
          : `workflow.inspect({ run: "${state.run}", section: "origin", includeArgs: true })`;
    }
  }

  return {
    file,
    ...argsFields,
    ...(readHint === undefined ? {} : { readHint }),
    ...(state.started === undefined ? {} : { boxed: state.started.box === true }),
    ...(state.startedSeq === undefined ? {} : { sourceSeq: state.startedSeq }),
    ...(label === undefined ? {} : { label }),
    ...(workflow === undefined ? {} : { workflow }),
    ...(version === undefined ? {} : { version }),
    ...(installation === undefined ? {} : { installation }),
    ...(directory === undefined ? {} : { directory }),
    requestedAt: iso(state.requestedAt),
    ...(state.startedAt === undefined ? {} : { startedAt: iso(state.startedAt) }),
    ...(finishedAt === undefined ? {} : { finishedAt }),
  };
}

function reconstructRevision(state: RunRecordState, artifacts: ArtifactStore | undefined): RevisionReport {
  const reused: RevisionReport["reused"] = [];
  const rerun: RevisionReport["rerun"] = [];
  for (const attempt of state.attempts) {
    if (attempt.key.includes("~")) continue;
    if (state.steps.get(attempt.key) !== attempt) continue;
    if (attempt.reusedFrom !== undefined) {
      const outcome = resolveStepOutcomeValue(attempt.outcome, artifacts);
      reused.push({
        key: attempt.key,
        action: attempt.action,
        input: attempt.input,
        outcome: (outcome === undefined ? null : outcome) as RevisionReport["reused"][number]["outcome"],
      });
    } else if (state.resumedFrom !== undefined) {
      rerun.push({
        key: attempt.key,
        action: attempt.action,
        input: attempt.input,
        reason: "recomputed",
      });
    }
  }
  return { reused, rerun };
}

/** Keep one revision entry within a byte budget, replacing large input/outcome with a preview and read pointer. */
function boundRevisionEntry<T extends { readonly key: string }>(entry: T, run: RunId, maxBytes: number): T {
  let out: Record<string, unknown> = { ...entry };
  const hints: string[] = [];
  for (const [field, inspectField] of [
    ["input", "args"],
    ["outcome", "result"],
  ] as const) {
    if (!(field in out)) continue;
    const value = out[field];
    if (value === undefined) continue;
    const raw = JSON.stringify(value);
    if (raw === undefined) continue;
    const totalBytes = Buffer.byteLength(raw, "utf8");
    if (totalBytes <= maxBytes) continue;
    const { [field]: _large, ...rest } = out;
    out = {
      ...rest,
      [`${field}Preview`]: previewText(raw, PREVIEW_MAX_CHARS).text,
      [`${field}Truncated`]: true,
      [`${field}TotalBytes`]: totalBytes,
    };
    hints.push(`workflow.inspect({ run: "${run}", step: ${JSON.stringify(entry.key)}, field: "${inspectField}", offsetBytes: 0 })`);
  }
  if (hints.length > 0) {
    const existing = typeof out.readHint === "string" ? [out.readHint] : [];
    out.readHint = [...existing, ...hints].join("; ");
  }
  return out as T;
}

/** Build a compact summary or detailed view of a revision report. */
export function formatRevisionReport(
  report: RevisionReport,
  run: RunId,
  detail: "summary" | "full" = "summary",
): RevisionSummary {
  if (detail === "full") {
    const reused = report.reused.map((entry) => boundRevisionEntry(entry, run, SUMMARY_DEFAULT_MAX_BYTES));
    const rerun = report.rerun.map((entry) => boundRevisionEntry(entry, run, SUMMARY_DEFAULT_MAX_BYTES));
    return {
      reusedCount: report.reused.length,
      rerunCount: report.rerun.length,
      reused,
      rerun,
    };
  }
  const MAX_SUMMARY_KEYS = 20;
  const reusedKeys = report.reused.slice(0, MAX_SUMMARY_KEYS).map((entry) => entry.key);
  const rerunKeys = report.rerun.slice(0, MAX_SUMMARY_KEYS).map((entry) => entry.key);
  const hasMore = report.reused.length > MAX_SUMMARY_KEYS || report.rerun.length > MAX_SUMMARY_KEYS;
  return {
    reusedCount: report.reused.length,
    rerunCount: report.rerun.length,
    ...(reusedKeys.length === 0 ? {} : { reusedKeys }),
    ...(rerunKeys.length === 0 ? {} : { rerunKeys }),
    ...(hasMore ? { hasMore: true as const } : {}),
    ...(report.reused.length > 0 || report.rerun.length > 0
      ? { readHint: `workflow.inspect({ run: "${run}", section: "revision" })` }
      : {}),
  };
}

export function inspectRun(
  journal: JournalReader,
  run: RunId,
  artifacts?: ArtifactStore,
  options: InspectRunOptions = {},
): WorkflowInspection | undefined {
  const store = runStoreOf(journal, artifacts);
  const state = store.get(run);
  if (state === undefined) return undefined;

  const limit = options.limit ?? DEFAULT_INSPECT_LIMIT;
  const maxBytes = options.maxBytes ?? SUMMARY_DEFAULT_MAX_BYTES;
  const includeHistorical = options.historical === true;
  const includePrompt = options.includePrompt === true;
  const includeArgs = options.includeArgs === true;
  const includeResult = options.includeResult === true;

  // Point-read of a single step attempt (and optional chunked field read).
  if (options.step !== undefined) {
    const visibleAttempts = state.attempts.filter((attempt) => !attempt.key.includes("~"));
    const byId = visibleAttempts.find((attempt) => String(attempt.startRecordId) === options.step);
    const byKey = visibleAttempts.findLast((attempt) => attempt.key === options.step);
    const found = byId ?? byKey;
    if (found === undefined) {
      throw new ValidationError(`step "${options.step}" was not found in run "${run}"`);
    }
    const { identities } = buildSessions(journal, run);
    const isLatest = state.steps.get(found.key) === found;
    if (options.field !== undefined) {
      let content: string | undefined;
      if (options.field === "prompt") {
        content = promptOfAttempt(found);
      } else if (options.field === "args") {
        content = found.input === undefined ? undefined : JSON.stringify(found.input);
      } else if (options.field === "result") {
        const val = resolveStepOutcomeValue(found.outcome, artifacts);
        content = val === undefined ? undefined : JSON.stringify(val);
      }
      if (content === undefined) {
        throw new ValidationError(`field "${options.field}" is not present on step "${options.step}" in run "${run}"`);
      }
      const chunk = sliceFieldUtf8({
        field: options.field,
        content,
        offsetBytes: options.offsetBytes ?? 0,
        maxBytes,
      });
      const step = buildStep(run, found, isLatest, state, store, journal, identities, artifacts, {
        includePrompt: false,
        includeArgs: false,
        includeResult: false,
        maxBytes,
      });
      return { run, step, chunk };
    }
    const step = buildStep(run, found, isLatest, state, store, journal, identities, artifacts, {
      includePrompt: options.includePrompt ?? true,
      includeArgs: options.includeArgs ?? true,
      includeResult: options.includeResult ?? true,
      maxBytes,
    });
    return { run, step };
  }

  // Run-level chunked field read (`args` for origin.args, `result` for finished outcome result).
  if (options.field !== undefined) {
    if (options.field === "prompt") {
      throw new ValidationError('field="prompt" requires the step parameter in workflow.inspect');
    }
    if (options.field === "args") {
      const content = JSON.stringify(state.requested.args ?? null);
      const chunk = sliceFieldUtf8({ field: "args", content, offsetBytes: options.offsetBytes ?? 0, maxBytes });
      return { run, section: "origin", chunk };
    }
    const finishedOutcome = state.finished?.outcome;
    if (finishedOutcome?.status !== "done") {
      throw new ValidationError(`run "${run}" has no completed result to chunk-read`);
    }
    const content = JSON.stringify(finishedOutcome.result ?? null);
    const chunk = sliceFieldUtf8({ field: "result", content, offsetBytes: options.offsetBytes ?? 0, maxBytes });
    return { run, section: "status", chunk };
  }

  const section: InspectSection = options.section ?? "overview";

  const rawStatus = statusOf(journal, run, store, {
    includeResult: includeResult ? true : true,
    maxResultBytes: includeResult ? maxBytes : INLINE_RESULT_SUMMARY_MAX_BYTES,
  });
  const statusCore = statusCoreOf(rawStatus);

  if (section === "status") {
    return { run, section: "status", status: statusCore };
  }

  if (section === "origin") {
    return {
      run,
      section: "origin",
      origin: buildOrigin(state, options.includeArgs ?? true, maxBytes),
    };
  }

  if (section === "diagnosis") {
    const diagnosed = diagnoseWorkflow(rawStatus, state);
    return {
      run,
      section: "diagnosis",
      observedAt: iso(diagnosed.observed),
      diagnosis: diagnosed.diagnosis,
    };
  }

  if (section === "revision") {
    const report = options.revision ?? reconstructRevision(state, artifacts);
    const filterHash = hashCursorFilter({ run, section: "revision" });
    const startIndex =
      options.cursor === undefined
        ? 0
        : decodeCursor(options.cursor, {
            action: "workflow.inspect",
            filterHash,
            keySchema: IndexCursorKey,
          }).key + 1;

    type CombinedEntry =
      | { kind: "reused"; item: RevisionReport["reused"][number] }
      | { kind: "rerun"; item: RevisionReport["rerun"][number] };
    const combined: CombinedEntry[] = [
      ...report.reused.map((item): CombinedEntry => ({ kind: "reused", item: boundRevisionEntry(item, run, maxBytes) })),
      ...report.rerun.map((item): CombinedEntry => ({ kind: "rerun", item: boundRevisionEntry(item, run, maxBytes) })),
    ];
    const remaining = combined.slice(startIndex);
    const hasMoreByLimit = remaining.length > limit;
    const candidates = hasMoreByLimit ? remaining.slice(0, limit) : remaining;
    const buildPage = (slice: readonly CombinedEntry[], more: boolean): RevisionSummary => ({
      reusedCount: report.reused.length,
      rerunCount: report.rerun.length,
      reused: slice.flatMap((entry) => (entry.kind === "reused" ? [entry.item] : [])),
      rerun: slice.flatMap((entry) => (entry.kind === "rerun" ? [entry.item] : [])),
      ...(more ? { hasMore: true as const, nextCursor: "x".repeat(64) } : {}),
    });
    const packed = packPageWithinBytes(candidates, maxBytes, buildPage, hasMoreByLimit);
    const hasMore = hasMoreByLimit || packed.stoppedByBytes;
    const nextCursor =
      hasMore && packed.items.length > 0
        ? encodeCursor({ a: "workflow.inspect", f: filterHash, k: startIndex + packed.items.length - 1 })
        : undefined;
    const reused = packed.items.flatMap((entry) => (entry.kind === "reused" ? [entry.item] : []));
    const rerun = packed.items.flatMap((entry) => (entry.kind === "rerun" ? [entry.item] : []));
    return {
      run,
      section: "revision",
      revision: {
        reusedCount: report.reused.length,
        rerunCount: report.rerun.length,
        ...(reused.length === 0 ? {} : { reused }),
        ...(rerun.length === 0 ? {} : { rerun }),
        ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
      },
      ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
    };
  }

  // Collect attempts (filter historical unless requested) and build phase stepKeys index.
  const allAttempts = state.attempts.filter((attempt) => !attempt.key.includes("~"));
  let historicalOmitted = 0;
  const visibleAttempts = allAttempts.filter((attempt) => {
    const isLatest = state.steps.get(attempt.key) === attempt;
    if (!isLatest && !includeHistorical) {
      historicalOmitted += 1;
      return false;
    }
    return true;
  });

  const declaredPhases = phasesOf(journal, run, rawStatus, store) ?? [];
  const stepKeysByPhase = new Map<string, string[]>();
  for (const attempt of visibleAttempts) {
    const phase = attempt.phase ?? state.stepPhases.get(attempt.key);
    if (phase === undefined) continue;
    const list = stepKeysByPhase.get(phase) ?? [];
    if (!list.includes(attempt.key)) list.push(attempt.key);
    stepKeysByPhase.set(phase, list);
  }
  const allPhases: InspectedPhase[] = declaredPhases.map((phase) => {
    const keys = stepKeysByPhase.get(phase.title);
    return {
      ...phase,
      ...(keys === undefined || keys.length === 0 ? {} : { stepKeys: keys }),
    };
  });

  if (section === "phases") {
    const filterHash = hashCursorFilter({ run, section: "phases", historical: includeHistorical });
    const startIndex =
      options.cursor === undefined
        ? 0
        : decodeCursor(options.cursor, {
            action: "workflow.inspect",
            filterHash,
            keySchema: IndexCursorKey,
          }).key + 1;
    const remaining = allPhases.slice(startIndex);
    const hasMoreByLimit = remaining.length > limit;
    const page = hasMoreByLimit ? remaining.slice(0, limit) : remaining;
    const nextCursor =
      hasMoreByLimit && page.length > 0
        ? encodeCursor({ a: "workflow.inspect", f: filterHash, k: startIndex + page.length - 1 })
        : undefined;
    return {
      run,
      section: "phases",
      phases: page,
      phasesTotal: allPhases.length,
      ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
    };
  }

  const { sessions: allSessions, identities, usage: runTotals, coverage } = buildSessions(journal, run);

  if (section === "sessions") {
    const filterHash = hashCursorFilter({ run, section: "sessions" });
    const startIndex =
      options.cursor === undefined
        ? 0
        : decodeCursor(options.cursor, {
            action: "workflow.inspect",
            filterHash,
            keySchema: IndexCursorKey,
          }).key + 1;
    const remaining = allSessions.slice(startIndex);
    const hasMoreByLimit = remaining.length > limit;
    const candidates = hasMoreByLimit ? remaining.slice(0, limit) : remaining;
    const packed = packPageWithinBytes(
      candidates,
      maxBytes,
      (items, more) => ({
        run,
        section: "sessions",
        sessions: items,
        sessionsTotal: allSessions.length,
        ...(more ? { hasMore: true, nextCursor: "x".repeat(64) } : {}),
      }),
      hasMoreByLimit,
    );
    const hasMore = hasMoreByLimit || packed.stoppedByBytes;
    const nextCursor =
      hasMore && packed.items.length > 0
        ? encodeCursor({ a: "workflow.inspect", f: filterHash, k: startIndex + packed.items.length - 1 })
        : undefined;
    return {
      run,
      section: "sessions",
      sessions: packed.items,
      sessionsTotal: allSessions.length,
      ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
    };
  }

  // Build paginated steps (shared by `section: "steps"` and `section: "overview"`).
  // Both sections paginate the exact same step list, so an overview `nextCursor` can be followed via `section: "steps"`.
  const stepFilterHash = hashCursorFilter({
    run,
    section: "steps",
    historical: includeHistorical,
    includePrompt,
    includeArgs,
    includeResult,
  });
  const stepStartIndex =
    options.cursor === undefined
      ? 0
      : decodeCursor(options.cursor, {
          action: "workflow.inspect",
          filterHash: stepFilterHash,
          keySchema: IndexCursorKey,
        }).key + 1;

  const remainingAttempts = visibleAttempts.slice(stepStartIndex);
  const hasMoreStepsByLimit = remainingAttempts.length > limit;
  const candidateAttempts = hasMoreStepsByLimit ? remainingAttempts.slice(0, limit) : remainingAttempts;
  const builtSteps = candidateAttempts.map((attempt) =>
    buildStep(run, attempt, state.steps.get(attempt.key) === attempt, state, store, journal, identities, artifacts, {
      includePrompt,
      includeArgs,
      includeResult,
      maxBytes,
    }),
  );

  if (section === "steps") {
    const packed = packPageWithinBytes(
      builtSteps,
      maxBytes,
      (items, more) => ({
        run,
        section: "steps",
        steps: items,
        stepsTotal: visibleAttempts.length,
        ...(historicalOmitted > 0 ? { historicalOmitted } : {}),
        ...(more ? { hasMore: true, nextCursor: "x".repeat(64) } : {}),
      }),
      hasMoreStepsByLimit,
    );
    const hasMore = hasMoreStepsByLimit || packed.stoppedByBytes;
    const nextCursor =
      hasMore && packed.items.length > 0
        ? encodeCursor({ a: "workflow.inspect", f: stepFilterHash, k: stepStartIndex + packed.items.length - 1 })
        : undefined;
    return {
      run,
      section: "steps",
      steps: packed.items,
      stepsTotal: visibleAttempts.length,
      ...(historicalOmitted > 0 ? { historicalOmitted } : {}),
      ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
    };
  }

  // Default `section === "overview"`.
  const diagnosed = diagnoseWorkflow(rawStatus, state);
  const origin = buildOrigin(state, includeArgs, maxBytes);
  const sessionsPage = allSessions.slice(0, limit);
  const sessionsHasMore = allSessions.length > sessionsPage.length;
  const baseEnvelope = {
    run,
    status: statusCore,
    diagnosis: diagnosed.diagnosis,
    observedAt: iso(diagnosed.observed),
    origin,
    ...(allPhases.length === 0 ? {} : { phases: allPhases }),
    ...(sessionsPage.length === 0 ? {} : { sessions: sessionsPage }),
    ...(sessionsHasMore ? { sessionsTotal: allSessions.length, sessionsHasMore: true as const } : {}),
    ...(runTotals === undefined ? {} : { usage: runTotals }),
    ...(coverage.ended ? { usageCoverage: coverage } : {}),
    ...(historicalOmitted > 0 ? { historicalOmitted } : {}),
  };

  const packed = packPageWithinBytes(
    builtSteps,
    maxBytes,
    (items, more) => ({
      ...baseEnvelope,
      steps: items,
      stepsTotal: visibleAttempts.length,
      ...(more ? { hasMore: true, nextCursor: "x".repeat(64) } : {}),
    }),
    hasMoreStepsByLimit,
  );
  const hasMore = hasMoreStepsByLimit || packed.stoppedByBytes;
  const nextCursor =
    hasMore && packed.items.length > 0
      ? encodeCursor({ a: "workflow.inspect", f: stepFilterHash, k: stepStartIndex + packed.items.length - 1 })
      : undefined;

  return {
    ...baseEnvelope,
    steps: packed.items,
    ...(visibleAttempts.length > packed.items.length ? { stepsTotal: visibleAttempts.length } : {}),
    ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
  };
}
