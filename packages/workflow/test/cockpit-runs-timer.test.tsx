import { describe, expect, test } from "bun:test";
import {
  callKey,
  CockpitProvider,
  createRecordStream,
  createViewer,
  httpHostClient,
  loadPlugins,
} from "@niwa-labs/cockpit-sdk";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";

import { workflowRuns, type RunEntry } from "../src/actions.ts";
import workflowCockpit from "../src/cockpit/index.tsx";
import { Runs } from "../src/cockpit/runs.tsx";

const timerEntry: RunEntry = {
  run: "run-tmr001",
  name: "Alpha Sync",
  state: "finished",
  requestedAt: "2026-12-11T10:00:00.000Z",
  requests: 0,
};

describe("cockpit Runs timer filter", () => {
  test("renders active timer badge with clear link and reads timer-filtered workflow.runs query", async () => {
    const queries = new QueryClient();
    queries.setQueryData(callKey(workflowRuns, { limit: 50, timer: "alpha-job" }), {
      entries: [timerEntry],
      total: 1,
    });
    queries.setQueryData(callKey(workflowRuns, { limit: 50, timer: "empty-job" }), {
      entries: [],
      total: 0,
    });
    const host = httpHostClient();
    const services = {
      host,
      viewer: createViewer({ id: "owner", owner: true, actions: [workflowRuns.name] }),
      records: createRecordStream(host),
    };
    const { registry } = await loadPlugins(
      [{ id: "workflow", load: async () => ({ default: workflowCockpit }) }],
      services,
    );

    const render = (view: React.ReactNode) =>
      renderToStaticMarkup(
        <QueryClientProvider client={queries}>
          <CockpitProvider runtime={{ ...services, registry, navigator: { navigate() {} }, reportFault() {} }}>
            {view}
          </CockpitProvider>
        </QueryClientProvider>,
      );

    const filteredHtml = render(<Runs timer="alpha-job" />);
    expect(filteredHtml).toContain('data-slot="runs-timer-filter"');
    expect(filteredHtml).toContain("Таймер: alpha-job");
    expect(filteredHtml).toContain('href="/runs"');
    expect(filteredHtml).toContain("Сбросить фильтр");
    expect(filteredHtml).toContain("Alpha Sync");

    const emptyHtml = render(<Runs timer="empty-job" />);
    expect(emptyHtml).toContain('data-slot="runs-timer-filter"');
    expect(emptyHtml).toContain("Таймер: empty-job");
    expect(emptyHtml).toContain('href="/runs"');
    expect(emptyHtml).toContain("empty-job");
  });
});
