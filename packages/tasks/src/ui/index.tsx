/** Trusted UI bundle for `@niwa-labs/tasks`. */

import type { UiModuleBundle } from "@niwa-labs/ui";

import { TaskDetailScreen, TasksListScreen } from "./pages.tsx";

const bundle: UiModuleBundle = {
  id: "tasks",
  screens: {
    "tasks.list": TasksListScreen,
    "tasks.task": TaskDetailScreen,
  },
};

export default bundle;
export { TaskDetailScreen, TasksListScreen };
