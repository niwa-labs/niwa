import { target, type Target } from "@niwa-labs/ui";
import {
  workflowCheck,
  workflowContinue,
  workflowGet,
  workflowInstall,
  workflowInstallationGet,
  workflowList,
  workflowPause,
  workflowRegister,
  workflowResume,
  workflowRevise,
  workflowStart,
  workflowStats,
  workflowUninstall,
} from "../actions.ts";

export const catalogue = {
  list: workflowList,
  get: workflowGet,
  check: workflowCheck,
  register: workflowRegister,
  start: workflowStart,
  install: workflowInstall,
  installation: workflowInstallationGet,
  uninstall: workflowUninstall,
  stats: workflowStats,
  revise: workflowRevise,
  pause: workflowPause,
  resume: workflowResume,
  continue: workflowContinue,
};

export const WORKFLOW_LIVE_TOPIC = "workflow.*";

export const workflowTarget = (id: string): Target =>
  target.screen("workflow.workflows", { view: "detail", id });

export const workflowCodeTarget = (id: string, version?: string): Target =>
  target.screen("workflow.workflows", {
    view: "code",
    id,
    ...(version === undefined ? {} : { version }),
  });

export const workflowLaunchTarget = (params: { id?: string; run?: string; project?: string } = {}): Target =>
  target.screen("workflow.workflows", {
    view: "launch",
    ...(params.id ? { id: params.id } : {}),
    ...(params.run ? { run: params.run } : {}),
    ...(params.project ? { project: params.project } : {}),
  });

export const runTarget = (runId: string): Target => target.entity("run", runId);

export const runCodeTarget = (runId: string): Target =>
  target.screen("workflow.run", { id: runId, tab: "code" });

export const runsTarget = (timer?: string): Target =>
  target.screen("workflow.runs", timer ? { timer } : {});

export function journalRecordTarget(recordId: string): Target {
  return target.screen("host.journal", { record: recordId });
}
