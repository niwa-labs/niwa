import { describe, expect, test } from "bun:test";
import {
  callKey,
  CockpitProvider,
  createRecordStream,
  createViewer,
  EntityLink,
  httpHostClient,
  loadPlugins,
} from "@niwa-labs/cockpit-sdk";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";

import { runsAction, type RunEntry } from "../src/cockpit/actions.ts";
import workflowCockpit from "../src/cockpit/index.tsx";
import { runEntryCaption, runEntryRailStations, runEntryWorkState } from "../src/cockpit/run-chip.tsx";
import { runSummary } from "../src/cockpit/run-summary.ts";

const runningEntry: RunEntry = {
  run: "run-a1b2c3",
  name: "PR Review",
  state: "running",
  requestedAt: "2026-11-30T10:00:00.000Z",
  about: "Tests (2/3)",
  requests: 0,
  phases: [
    { title: "Collect", state: "done" },
    { title: "Lint", state: "current" },
    { title: "Tests", state: "current" },
    { title: "Report", state: "ahead" },
  ],
};

describe("workflow run chip mapping", () => {
  test("maps parallel current phases and overall states accurately", () => {
    expect(runEntryWorkState(runningEntry)).toBe("running");
    expect(runEntryCaption(runningEntry)).toBe("Lint ∥ Tests");
    expect(runEntryRailStations(runningEntry)).toEqual([
      { title: "Collect", state: "done" },
      { title: "Lint", state: "running", parallel: true },
      { title: "Tests", state: "running", parallel: true },
      { title: "Report", state: "pending" },
    ]);

    expect(
      runEntryWorkState({ ...runningEntry, state: "finished", about: "failed: timeout" }),
    ).toBe("failed");
    expect(
      runEntryWorkState({ ...runningEntry, state: "finished", about: "cancelled" }),
    ).toBe("stopped");
    expect(
      runEntryWorkState({ ...runningEntry, state: "finished", about: "superseded: run-next" }),
    ).toBe("stopped");
    expect(
      runSummary({ ...runningEntry, state: "finished", about: "superseded: run-next" }),
    ).toBe("Заменён ревизией · run-next");
    expect(
      runEntryWorkState({ ...runningEntry, state: "paused", requests: 1 }),
    ).toBe("waiting");
  });

  test("EntityLink renders the live mini workflow rail when the run is cached and falls back to IdChip otherwise", async () => {
    const queries = new QueryClient();
    queries.setQueryData(callKey(runsAction, {}), { entries: [runningEntry] });
    const host = httpHostClient();
    const services = {
      host,
      viewer: createViewer({ id: "owner", owner: true, actions: [runsAction.name] }),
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

    const liveHtml = render(<EntityLink entity={{ kind: "run", id: "run-a1b2c3" }} short />);
    expect(liveHtml).toContain('data-slot="workflow-run-chip"');
    expect(liveHtml).toContain('data-slot="workflow-run-rail"');
    expect(liveHtml).toContain('data-rail-twin="true"');
    expect(liveHtml).toContain('href="/runs/run-a1b2c3"');
    expect(liveHtml).toContain("PR Review");
    expect(liveHtml).toContain("Lint ∥ Tests");

    const fallbackHtml = render(<EntityLink entity={{ kind: "run", id: "run-missing" }} short />);
    expect(fallbackHtml).toContain('data-slot="id-chip"');
    expect(fallbackHtml).toContain('href="/runs/run-missing"');
  });
});
