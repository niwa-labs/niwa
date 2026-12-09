/**
 * Diagnosis of a workflow run, projected cleanly from `RunRecordState`.
 */

import type { WorkflowCause, WorkflowDiagnosis } from "./diagnosis-schema.ts";
import type { RunRecordState } from "./run-store.ts";
import type { RunStatus } from "./status.ts";
import type { z } from "zod";

export function diagnoseWorkflow(
  status: RunStatus,
  state: RunRecordState,
): { diagnosis: WorkflowDiagnosis; observed: number } {
  const uncertainEffects: WorkflowDiagnosis["uncertainEffects"] = [];
  let step: WorkflowDiagnosis["step"];
  let stepCause: z.infer<typeof WorkflowCause> | undefined;

  const latestByKey = state.steps;
  for (const attempt of state.attempts) {
    if (attempt.key.includes("~")) continue;
    const isLatest = latestByKey.get(attempt.key) === attempt;
    const outcome = attempt.outcome;
    const record = String(attempt.settledRecordId ?? attempt.startRecordId);

    if (isLatest && state.paused?.key === attempt.key) {
      const error =
        outcome?.status === "failed"
          ? outcome.error
          : outcome?.status === "denied"
            ? outcome.reason
            : outcome?.status === "unknown"
              ? outcome.reason
              : undefined;
      step = { key: attempt.key, action: attempt.action, operation: attempt.operationId, ...(error === undefined ? {} : { error }), record };
      stepCause =
        outcome?.status === "failed"
          ? "step-failed"
          : outcome?.status === "denied"
            ? "step-denied"
            : outcome?.status === "unknown"
              ? "step-outcome-unknown"
              : undefined;
    }

    if (attempt.effect !== "write" && attempt.effect !== "irreversible" && (attempt.effect !== undefined || attempt.recovery === "repeat" || attempt.recovery === undefined)) {
      continue;
    }
    const reason =
      outcome === undefined
        ? isLatest && status.state === "running" && attempt.cancelledByStop === undefined
          ? undefined
          : attempt.cancelledByStop !== undefined
            ? "cancelled"
            : "unsettled"
        : outcome.status === "unknown"
          ? "unknown"
          : outcome.status === "failed" && outcome.effectPossible !== false
            ? "effect-possible"
            : outcome.status === "cancelled"
              ? "cancelled"
              : undefined;
    if (reason !== undefined) {
      uncertainEffects.push({
        key: attempt.key,
        action: attempt.action,
        operation: attempt.operationId,
        record,
        reason,
      });
      if (isLatest && state.paused?.key === attempt.key && stepCause === undefined) {
        stepCause = "step-outcome-unknown";
      }
    }
  }

  let observed = state.requestedAt;
  if (state.startedAt !== undefined) observed = Math.max(observed, state.startedAt);
  if (state.finished !== undefined) observed = Math.max(observed, state.finished.at);
  if (state.paused !== undefined) observed = Math.max(observed, state.paused.at);
  for (const attempt of state.attempts) {
    observed = Math.max(observed, attempt.startedAt, attempt.settledAt ?? 0, attempt.resolution?.at ?? 0);
  }

  const evidenceRecord = String(state.finished?.recordId ?? state.paused?.recordId ?? state.startedRecordId ?? state.requestedRecordId);
  const report = (
    cause: WorkflowDiagnosis["cause"],
    record: string,
    at: number,
    details?: Pick<WorkflowDiagnosis, "reason" | "step">,
  ) => ({
    diagnosis: { cause, record, uncertainEffects, ...details },
    observed: Math.max(observed, at),
  });

  if (status.state === "finished") {
    const outcome = status.outcome;
    const cause =
      outcome?.status === "done"
        ? "completed"
        : outcome?.status === "failed"
          ? "failed"
          : outcome?.status === "superseded"
            ? "superseded"
            : "cancelled";
    return report(
      cause,
      String(state.finished?.recordId ?? evidenceRecord),
      state.finished?.at ?? observed,
      outcome?.status === "failed" ? { reason: outcome.error.message } : undefined,
    );
  }
  if (status.hold !== undefined) {
    return report("held", status.hold.id, state.hold?.at ?? observed);
  }
  if (status.manualPause?.state === "paused" || status.manualPause?.kind === "deadline") {
    return report(
      status.manualPause.kind === "deadline" ? "deadline" : "manual-pause",
      status.manualPause.id,
      state.manualPause?.at ?? observed,
      { reason: status.reason },
    );
  }
  if (status.state === "paused") {
    const cause = stepCause ?? "workflow-paused";
    return report(cause, String(state.paused?.recordId ?? evidenceRecord), state.paused?.at ?? observed, {
      ...(status.reason === undefined ? {} : { reason: status.reason }),
      ...(step === undefined ? {} : { step }),
    });
  }
  if ((status.requests?.length ?? 0) > 0) {
    return report("waiting-for-owner", status.requests![0]!, observed, { ...(status.waiting === undefined ? {} : { reason: status.waiting }) });
  }
  if (status.waiting !== undefined || state.openWaits.size > 0) {
    return report("waiting", evidenceRecord, observed, { ...(status.waiting === undefined ? {} : { reason: status.waiting }) });
  }
  return report(state.started === undefined ? "queued" : "running", evidenceRecord, observed);
}
