/** The cockpit module of the workflow plugin: its runs on the home page, the list of runs and the page of one run. */

import { definePlugin, PageLink, useViewer, type PageProps } from "@niwa-labs/cockpit-sdk";

import { RunPage } from "./run-page.tsx";
import { LaunchPage } from "./launch.tsx";
import { WorkflowCatalogue, WorkflowDetails } from "./workflows.tsx";
import { DashboardRuns, RunSummary } from "./dashboard.tsx";
import { RunEntityChip } from "./run-chip.tsx";
import { Runs } from "./runs.tsx";
import { RunCodePage, WorkflowCodePage } from "./source-view.tsx";

function RunsPage({ search }: PageProps) {
  const viewer = useViewer();
  const timer = search.timer?.trim() || undefined;
  return (
    <div className="desk-page">
      <header className="desk-heading">
        <h1>Запуски по проектам</h1>
        <div className="desk-tools">
          <PageLink to="/workflows">Каталог сценариев</PageLink>
          {viewer.can("workflow.start") && (
            <PageLink className="desk-primary" to="/workflows/launch">
              Запустить сценарий
            </PageLink>
          )}
        </div>
      </header>
      <Runs timer={timer} />
    </div>
  );
}

export default definePlugin({
  id: "workflow",
  setup(ctx) {
    ctx.pages.add({ path: "/runs", title: "Запуски", nav: { group: "execution", order: 10 }, component: RunsPage });
    ctx.pages.add({ path: "/runs/$runId", panel: true, homePanel: "scroll", title: "Запуск", component: RunPage });
    ctx.pages.add({ path: "/runs/$runId/code", panel: true, homePanel: "scroll", title: "Код сценария", component: RunCodePage });
    ctx.pages.add({ path: "/workflows", title: "Сценарии", nav: { group: "execution", order: 9 }, component: WorkflowCatalogue });
    ctx.pages.add({ path: "/workflows/launch", panel: true, title: "Запустить workflow", component: LaunchPage });
    ctx.pages.add({ path: "/workflows/$workflowId", panel: true, homePanel: "scroll", title: "Сценарий", component: WorkflowDetails });
    ctx.pages.add({ path: "/workflows/$workflowId/code", panel: true, homePanel: "scroll", title: "Код сценария", component: WorkflowCodePage });
    if (ctx.viewer.can("workflow.runs")) {
      ctx.slots.register("home.summary", { key: "states", component: RunSummary });
      ctx.slots.register("home.main", { key: "runs", order: 0, component: DashboardRuns });
    }
    ctx.entities.register("workflow", {
      label: "Сценарий",
      prefix: "wf",
      href: (id) => "/workflows/" + encodeURIComponent(id),
    });
    ctx.entities.register("run", {
      label: "Запуск",
      prefix: "run",
      href: (id) => `/runs/${encodeURIComponent(id)}`,
      chip: RunEntityChip,
    });
  },
});
