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

// `workflow.*` covers `workflow.run.superseded`, `workflow.step.started`, `workflow.step.settled`, `workflow.step.reused`.
export const catalogueEvents = {
  types: [
    "workflow.*",
    "request.*",
    "niwa.invocation.state",
    "niwa.invocation.resolved",
    "niwa.invocation.moved",
    "niwa.step.*",
    "session.turn.*",
    "session.started",
    "session.detached",
    "session.transferred",
    "session.ended",
    "timer.sleep.requested",
    "timer.fired",
  ],
};
export const workflowPath = (id: string) => "/workflows/" + encodeURIComponent(id);
