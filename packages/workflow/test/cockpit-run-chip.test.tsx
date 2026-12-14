import { describe, expect, test } from "bun:test";
import { formatTarget, NiwaProvider, type NavigationController, type NiwaClient, type Target } from "@niwa-labs/ui";
import { renderToStaticMarkup } from "react-dom/server";

import type { RunEntry } from "../src/actions.ts";
import { RunInlinePreview, runEntryCaption, runEntryRailStations, runEntryWorkState } from "../src/ui/run-chip.tsx";
import { runSummary } from "../src/ui/run-summary.ts";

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

function stubClient(): NiwaClient {
  return {
    viewer: async () => ({
      principal: { kind: "owner", id: "owner" },
      audience: "owner",
      isOwner: true,
      capabilities: [],
    }),
    call: (async () => ({})) as NiwaClient["call"],
    read: async () => ({ items: [] }),
    on: () => () => {},
    state: {
      get: async () => null,
      set: async (key) => ({ key, version: "1" }),
      delete: async () => ({ deleted: true }),
      list: async () => ({ items: [] }),
      on: () => () => {},
    },
    files: {
      list: async () => ({ items: [] }),
      upload: async (name) => ({ name, size: 0 }),
      read: async () => ({ data: new Uint8Array(), size: 0 }),
      delete: async () => ({ deleted: true }),
    },
    workflows: {
      start: async () => ({ runId: "run-1" }),
      inspect: async () => ({}),
    },
    sessions: {
      start: async () => ({ sessionId: "s-1" }),
      send: async () => ({}),
      read: async () => ({ items: [] }),
      stream: () => () => {},
    },
    requests: {
      open: async () => ({ items: [] }),
      review: async () => {},
    },
    ui: {
      theme: () => ({ mode: "dark", resolved: "dark" }),
      onTheme: () => () => {},
      navigate: () => {},
      discuss: () => {},
    },
    report: async () => {},
  };
}

const nav: NavigationController = {
  current: null,
  href: (to: Target | string) => (typeof to === "string" ? to : formatTarget(to)),
  navigate: () => {},
  back: () => {},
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

  test("RunInlinePreview renders live mini workflow rail with canonical niwa:// run target", () => {
    const html = renderToStaticMarkup(
      <NiwaProvider client={stubClient()} navigation={nav}>
        <RunInlinePreview entry={runningEntry} short />
      </NiwaProvider>,
    );
    expect(html).toContain('data-slot="workflow-run-chip"');
    expect(html).toContain('data-slot="workflow-run-rail"');
    expect(html).toContain('data-rail-twin="true"');
    expect(html).toContain('href="niwa://entity/run/run-a1b2c3"');
    expect(html).toContain("PR Review");
    expect(html).toContain("Lint ∥ Tests");
  });
});
