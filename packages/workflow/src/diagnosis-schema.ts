import { z } from "zod";

export const WorkflowCause = z.enum([
  "queued", "running", "waiting", "waiting-for-owner", "held", "manual-pause", "deadline",
  "handler-version-unavailable", "replay-mismatch", "step-failed", "step-denied", "step-outcome-unknown",
  "workflow-paused", "handler-paused", "completed", "failed", "cancelled", "superseded",
]);

const UncertainEffect = z.object({
  key: z.string(),
  action: z.string(),
  operation: z.string(),
  record: z.string(),
  reason: z.enum(["unsettled", "unknown", "effect-possible", "cancelled"]),
});

export const WorkflowDiagnosis = z.object({
  invocation: z.string().optional(),
  cause: WorkflowCause,
  reason: z.string().optional(),
  record: z.string(),
  step: z.object({
    key: z.string(),
    action: z.string(),
    operation: z.string(),
    error: z.string().optional(),
    record: z.string(),
  }).optional(),
  uncertainEffects: z.array(UncertainEffect),
});
export type WorkflowDiagnosis = z.infer<typeof WorkflowDiagnosis>;
