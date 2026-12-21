/** UI module bundle entry for `@niwa-labs/sessions` (all 5 trusted screens). */

import type { UiModuleBundle } from "@niwa-labs/ui";

import { SessionsListScreen } from "./list.tsx";
import { NewSessionScreen } from "./new-session.tsx";
import { OperationsScreen } from "./operations.tsx";
import { PoolsScreen } from "./pools.tsx";
import { SessionDetailScreen } from "./session.tsx";

export { SessionsListScreen, type SessionsListParams } from "./list.tsx";
export { SessionDetailScreen, type SessionDetailParams } from "./session.tsx";
export { PoolsScreen, ControlDialog, OperationListItem, type ControlDialogState, type PoolsScreenParams } from "./pools.tsx";
export { OperationsScreen, type OperationsScreenParams } from "./operations.tsx";
export { NewSessionScreen, type NewSessionParams } from "./new-session.tsx";
export {
  GOAL_PRESETS,
  GOAL_PRESET_BY_ID,
  commandCheckPreview,
  commandCheckSummary,
  executionWaitLabel,
  formatGoalSeconds,
  formatGoalSummary,
  goalCanExtend,
  goalCanPause,
  goalCanResume,
  goalIsTerminal,
  goalPresetCreateBudgets,
  goalPresetPatchBudgets,
  goalPromptForPreset,
  goalStatusMeta,
  goalStatusReasonLabel,
  goalUsageLines,
  verificationBackendLabel,
  verificationModeLabel,
  verificationVerdictLabel,
  type CommandCheckPreview,
  type GoalCommandCheck,
  type GoalExecutionWait,
  type GoalPreset,
  type GoalStatus,
  type GoalStatusReason,
  type GoalUsageLine,
  type GoalVerification,
  type GoalVerificationMode,
  type SessionGoal,
} from "./goal.ts";
export { GoalPanel, GoalSummaryBadge, type GoalPanelProps } from "./goal-panel.tsx";
export {
  itemsOf,
  formatTokens,
  formatCostUsd,
  formatSessionUsage,
  formatPoolStatusSummary,
  formatServerClock,
  formatCountdown,
  type FormattedPoolStatus,
  type TranscriptItem,
  type TranscriptRecord,
} from "./transcript.ts";

const bundle: UiModuleBundle = {
  id: "sessions",
  screens: {
    "sessions.list": SessionsListScreen,
    "sessions.session": SessionDetailScreen,
    "sessions.pools": PoolsScreen,
    "sessions.operations": OperationsScreen,
    "sessions.new": NewSessionScreen,
  },
};

export default bundle;
