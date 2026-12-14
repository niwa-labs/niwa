/** UI module entry for `@niwa-labs/workflow`. */

import type { UiModuleBundle } from "@niwa-labs/ui";

import { WorkflowRunScreen } from "./run.tsx";
import { WorkflowRunsScreen } from "./runs.tsx";
import { WorkflowsScreen } from "./workflows.tsx";

export { WorkflowRunsScreen, Runs, RunBlock, ringOf, type WorkflowRunsScreenParams } from "./runs.tsx";
export { WorkflowRunScreen, RunDetailView, type WorkflowRunScreenParams } from "./run.tsx";
export { WorkflowsScreen, WorkflowCatalogue, WorkflowDetails, type WorkflowsScreenParams } from "./workflows.tsx";
export { LaunchView } from "./launch.tsx";
export { RunCommands } from "./run-commands.tsx";
export { InspectedTrack, RunTrack } from "./track.tsx";
export { SourceCodeView, SourceCodeDetails, RunCodeView, WorkflowCodeView, sourceUrlOf } from "./source-view.tsx";
export { Statistics } from "./statistics.tsx";
export { IsolationMark } from "./isolation-mark.tsx";
export { RunInlinePreview, runEntryCaption, runEntryRailStations, runEntryWorkState } from "./run-chip.tsx";
export { runSummary } from "./run-summary.ts";
export { directoryName, groupByDirectory, type RunGroup } from "./groups.ts";
export {
  partitionInspectionSteps,
  phaseState,
  planOf,
  recomputeOf,
  stepDuration,
  stepState,
  STEPS_PHASE,
  stopOf,
} from "./plan.ts";
export { workflowStepLabel, workflowTimeline, type Moment } from "./timeline.ts";
export { formatCostUsd, formatTokens, formatUsageCompact, formatUsageDetail } from "./usage.ts";
export { useWorkflowInspection, workflowInspectInput, type WorkflowInspectionResult } from "./use-inspection.ts";
export {
  catalogue,
  journalRecordTarget,
  runCodeTarget,
  runsTarget,
  runTarget,
  WORKFLOW_LIVE_TOPIC,
  workflowCodeTarget,
  workflowLaunchTarget,
  workflowTarget,
} from "./catalogue-actions.ts";
export { EntityChipLink, NavLink } from "./nav-link.tsx";
export { readFields, SchemaFields, type FormSchema } from "./schema-fields.tsx";
export { useViewerSummary, type WorkflowViewer } from "./viewer.ts";

const bundle: UiModuleBundle = {
  id: "workflow",
  screens: {
    "workflow.runs": WorkflowRunsScreen,
    "workflow.run": WorkflowRunScreen,
    "workflow.workflows": WorkflowsScreen,
  },
};

export default bundle;
