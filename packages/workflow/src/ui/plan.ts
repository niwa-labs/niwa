/** The plan of a run as the kit's plan component takes it, from what `workflow.inspect` answers. */

import type { PhasePlanPhase, PhasePlanStep, PlanTarget, WorkState } from "@niwa-labs/ui-kit";

import type { WorkflowInspection as Inspection, WorkflowStep as Step } from "../actions.ts";
import type { InspectedPhase, RunStatusCore } from "../contracts.ts";

const STEP_STATE: Readonly<Record<Step["status"], WorkState>> = {
  running: "running",
  paused: "waiting",
  completed: "done",
  failed: "failed",
  unknown: "unknown",
  skipped: "skipped",
  cancelled: "stopped",
};

export function stepState(step: Step): WorkState {
  // Reusing an unconfirmed outcome leaves its effect uncertain.
  return step.reused === true && step.status !== "unknown" ? "reused" : STEP_STATE[step.status];
}

/** How long a step took, in milliseconds; undefined while it has not ended. */
export function stepDuration(step: Step): number | undefined {
  if (step.endedAt === undefined) return undefined;
  const took = Date.parse(step.endedAt) - Date.parse(step.startedAt);
  return Number.isFinite(took) && took >= 0 ? took : undefined;
}

/** Group flat `inspection.steps` into each declared phase plus loose steps outside declared phases. */
export function partitionInspectionSteps(inspection: Inspection): {
  readonly phases: Array<{ readonly phase: InspectedPhase; readonly steps: Step[] }>;
  readonly looseSteps: Step[];
} {
  const declared = inspection.phases ?? [];
  const byTitle = new Map<string, Step[]>();
  for (const phase of declared) byTitle.set(phase.title, []);
  const looseSteps: Step[] = [];
  for (const step of inspection.steps ?? []) {
    const bucket = step.phase === undefined ? undefined : byTitle.get(step.phase);
    if (bucket !== undefined) bucket.push(step);
    else looseSteps.push(step);
  }
  return {
    phases: declared.map((phase) => ({ phase, steps: byTitle.get(phase.title) ?? [] })),
    looseSteps,
  };
}

/** The state of a declared phase: a current phase takes on how the run ended or why it waits. */
export function phaseState(phase: InspectedPhase, status: RunStatusCore | undefined): WorkState {
  if (phase.state === "done") return "done";
  if (phase.state === "ahead") return "pending";
  if (status?.state === "paused") return "waiting";
  if (status?.outcome?.status === "failed") return "failed";
  if (status?.outcome?.status === "cancelled" || status?.outcome?.status === "superseded") return "stopped";
  return status?.state === "finished" ? "done" : "running";
}

/** The state of the run's own phase, for a script that declares none. */
function runState(status: RunStatusCore | undefined): WorkState {
  if (status?.state === "paused") return "waiting";
  if (status === undefined || status.state === "running") return "running";
  return status.outcome?.status === "failed"
    ? "failed"
    : status.outcome?.status === "cancelled" || status.outcome?.status === "superseded"
      ? "stopped"
      : "done";
}

export const STEPS_PHASE = "Steps";

/**
 * The phases of the plan. Steps that named no phase are the last phase, "Steps"; a script that declares no phases has that one
 * phase alone, so the run still has a row to hold its controls.
 */
export function planOf(inspection: Inspection, toStep: (step: Step) => PhasePlanStep): PhasePlanPhase[] {
  const { phases: grouped, looseSteps } = partitionInspectionSteps(inspection);
  const phases = grouped.map(
    ({ phase, steps }, index): PhasePlanPhase => ({
      id: `phase-${String(index)}`,
      title: phase.title,
      state: phaseState(phase, inspection.status),
      steps: steps.map(toStep),
    }),
  );
  if (looseSteps.length > 0 || phases.length === 0) {
    phases.push({
      id: "steps",
      title: phases.length === 0 ? "Run" : STEPS_PHASE,
      state:
        phases.length === 0
          ? runState(inspection.status)
          : looseSteps.some((step) => step.status === "running")
            ? "running"
            : "done",
      steps: looseSteps.map(toStep),
    });
  }
  return phases;
}

/** The phases of a run as `planOf` names them, each with the steps of its row and the title a resume names it by. */
function rowsOf(inspection: Inspection): Array<{ id: string; title: string | undefined; steps: readonly Step[] }> {
  const { phases: grouped, looseSteps } = partitionInspectionSteps(inspection);
  return [
    ...grouped.map(({ phase, steps }, index) => ({ id: `phase-${String(index)}`, title: phase.title, steps })),
    { id: "steps", title: undefined, steps: looseSteps },
  ];
}

/**
 * What recomputing a target of the plan asks the host: a step runs again from its key, a declared phase from its title, and
 * the row of the steps that named no phase from the top. The steps before it are taken from the run as it was.
 */
export function recomputeOf(inspection: Inspection, target: PlanTarget): { run: string; from?: string } {
  const row = rowsOf(inspection).find((one) => one.id === target.phase);
  if (target.step !== undefined) {
    const step = row?.steps.find((one) => one.id === target.step);
    if (step !== undefined) return { run: inspection.run, from: step.key };
  }
  return row?.title === undefined ? { run: inspection.run } : { run: inspection.run, from: row.title };
}

/** What stopping a target of the plan asks the host: a step stops by its key and the run goes on; a phase stops the run. */
export function stopOf(inspection: Inspection, target: PlanTarget): { run: string; at?: string } {
  if (target.step === undefined) return { run: inspection.run };
  const step = rowsOf(inspection)
    .find((one) => one.id === target.phase)
    ?.steps.find((one) => one.id === target.step);
  return step === undefined ? { run: inspection.run } : { run: inspection.run, at: step.key };
}
