import { CORE_TYPES } from "@niwa-labs/core";
import type { JournalReader, StoredRecord } from "@niwa-labs/core";
import { z } from "zod";

import type { InvocationAttempt } from "./attempts.ts";
import { RunPaused, RunRequested } from "./records.ts";
import { runInvocationFor } from "./status.ts";
import type { RunStatus } from "./status.ts";

import type { WorkflowCause, WorkflowDiagnosis } from "./diagnosis-schema.ts";

const CoreState = z.object({ state: z.string(), reason: z.string().optional(), key: z.string().optional() });
const Settlement = z.object({
  outcome: z.object({ status: z.string(), error: z.string().optional(), reason: z.string().optional(), effectPossible: z.boolean().optional() }),
});

export interface WorkflowExecutionAttempts {
  start: StoredRecord;
  execution: string;
  attempts: readonly InvocationAttempt[];
}

export function diagnoseWorkflow(
  journal: JournalReader,
  status: RunStatus,
  requested: StoredRecord,
  started: StoredRecord | undefined,
  finished: StoredRecord | undefined,
  executions: readonly WorkflowExecutionAttempts[],
): { diagnosis: WorkflowDiagnosis; observed: number } {
  const execution = RunRequested.schema.parse(requested.data).execution ?? status.run;
  const invocation = runInvocationFor(journal, requested, started);
  const stateRow = invocation === undefined ? undefined : journal.find({
    type: CORE_TYPES.invocationState, field: "invocation", equals: invocation,
  }).at(-1);
  const state = CoreState.safeParse(stateRow?.data).data;
  const uncertainEffects: WorkflowDiagnosis["uncertainEffects"] = [];
  let step: WorkflowDiagnosis["step"];
  let stepCause: z.infer<typeof WorkflowCause> | undefined;

  for (const { start, execution: startExecution, attempts } of executions) {
    const current = start === started;
    for (const attempt of attempts) {
      const { key, action, operationId: operation, effect, recovery } = attempt.data;
      const outcome = Settlement.safeParse(attempt.outcome?.data).data?.outcome;
      const record = (attempt.outcome ?? attempt.row).id;
      if (current && key === state?.key && !attempt.superseded) {
        step = { key, action, operation, error: outcome?.error ?? outcome?.reason, record };
        stepCause = outcome?.status === "failed" ? "step-failed" : outcome?.status === "denied" ? "step-denied" : undefined;
      }
      // Legacy intents may lack effect metadata. A non-repeatable action still needs review.
      if (effect !== "write" && effect !== "irreversible" && (effect !== undefined || recovery === "repeat" || recovery === undefined)) continue;
      const reason = outcome === undefined
        ? current && status.state === "running" && attempt.open ? undefined : "unsettled"
        : outcome.status === "unknown" ? "unknown"
        : outcome.status === "failed" && outcome.effectPossible !== false ? "effect-possible"
        : outcome.status === "cancelled" ? "cancelled" : undefined;
      if (reason !== undefined) {
        uncertainEffects.push({ execution: startExecution, key, action, operation, record, reason });
        if (current && key === state?.key && !attempt.superseded && stepCause === undefined) stepCause = "step-outcome-unknown";
      }
    }
  }

  const coreReason = state?.reason;
  const pause = status.state === "paused" ? journal.find({ type: RunPaused.name, field: "run", equals: status.run, after: requested.seq }).at(-1) : undefined;
  const publishedPause = pause !== undefined && RunPaused.schema.parse(pause.data).reason === status.reason ? pause : undefined;
  const base = { execution, invocation, uncertainEffects };
  const evidence = stateRow ?? started ?? requested;
  const report = (cause: WorkflowDiagnosis["cause"], source: StoredRecord, details?: Pick<WorkflowDiagnosis, "reason" | "step">, record = String(source.id)) =>
    ({ diagnosis: { ...base, cause, record, ...details }, observed: source.at });
  if (status.state === "finished") {
    const outcome = status.outcome;
    const cause = outcome?.status === "done" ? "completed" : outcome?.status === "failed" ? "failed" : "cancelled";
    return report(cause, finished ?? evidence, { reason: outcome?.status === "failed" ? outcome.error.message : coreReason });
  }
  if (status.hold !== undefined) return report("held", evidence, undefined, status.hold.id);
  if (status.manualPause?.state === "paused" || status.manualPause?.kind === "deadline") {
    return report(status.manualPause.kind === "deadline" ? "deadline" : "manual-pause", evidence, { reason: status.reason }, status.manualPause.id);
  }
  if (status.state === "paused") {
    const cause = coreReason?.startsWith("plugin version unavailable:") ? "handler-version-unavailable"
      : coreReason?.startsWith("replay mismatch at ") ? "replay-mismatch"
      : stepCause ?? (publishedPause === undefined ? "handler-paused" : "workflow-paused");
    return report(cause, publishedPause ?? evidence, { reason: status.reason, step });
  }
  if (status.requests.length > 0) return report("waiting-for-owner", evidence, { reason: status.waiting }, status.requests[0]);
  if (status.waiting !== undefined || state?.state === "waiting") {
    return report("waiting", evidence, { reason: status.waiting ?? coreReason });
  }
  return report(started === undefined && state?.state !== "running" ? "queued" : "running", evidence);
}
