import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import {
  formatTarget,
  NiwaProvider,
  type NavigationController,
  type NiwaClient,
  type Target,
  type ViewerSummary,
} from "@niwa-labs/ui";
import { act } from "react";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

import { workflowInspect, type WorkflowInspection as Inspection } from "../src/actions.ts";
import { RunCommands } from "../src/ui/run-commands.tsx";
import { RunDetailView } from "../src/ui/run.tsx";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  GlobalRegistrator.register({
    url: "http://localhost:4000/",
    settings: { disableCSSFileLoading: true, handleDisabledFileLoadingAsSuccess: true },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  ({ createRoot } = await import("react-dom/client"));
});

afterAll(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;
  await GlobalRegistrator.unregister();
});

const roots: Array<{ root: Root; container: Element }> = [];
afterEach(async () => {
  for (const { root, container } of roots.splice(0)) {
    await act(async () => root.unmount());
    container.remove();
  }
});

function makeInspection(over: Partial<Inspection["status"]> = {}, workflow?: string): Inspection {
  return {
    run: "run-old",
    status: {
      state: "running",
      requests: [],
      ...over,
    },
    origin: {
      file: "/tmp/flow.ts",
      requestedAt: "2026-12-03T10:00:00.000Z",
      ...(workflow === undefined ? {} : { workflow }),
    },
    phases: [],
    steps: [],
    sessions: [],
  };
}

function makeClient(
  onCall?: (action: string, input: unknown) => unknown,
  actions: string[] = [workflowInspect.name],
): NiwaClient {
  const viewer: ViewerSummary = {
    principal: { kind: "owner", id: "owner" },
    audience: "owner",
    isOwner: true,
    capabilities: [],
    allowedActions: actions,
  };
  return {
    viewer: async () => viewer,
    call: (async (action: string, input?: unknown) => (onCall ? onCall(action, input) : {})) as NiwaClient["call"],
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

function makeNav(navigated: string[] = []): NavigationController {
  return {
    current: null,
    href: (to: Target | string) => (typeof to === "string" ? to : formatTarget(to)),
    navigate: (to: Target | string) => {
      navigated.push(typeof to === "string" ? to : formatTarget(to));
    },
    back: () => {},
  };
}

test("RunDetailView renders superseded and resumedFrom lineage links", () => {
  const inspected = makeInspection({
    state: "finished",
    revisable: false,
    resumedFrom: "run-prev",
    supersededBy: "run-new",
    outcome: { status: "superseded", by: "run-new" },
  });
  const html = renderToStaticMarkup(
    <NiwaProvider client={makeClient()} navigation={makeNav()}>
      <RunDetailView run="run-old" initialInspection={inspected} />
    </NiwaProvider>,
  );
  expect(html).toContain('data-slot="run-resumed-from"');
  expect(html).toContain('href="niwa://entity/run/run-prev"');
  expect(html).toContain('data-slot="run-superseded"');
  expect(html).toContain("Заменён ревизией");
  expect(html).toContain('href="niwa://entity/run/run-new"');
});

test("RunCommands shows revise form for waiting/revisable runs and submits latest + from then navigates", async () => {
  const inspected = makeInspection({ state: "running", waiting: "sleep nap", revisable: true }, "wf-demo");
  const calls: Array<{ action: string; input: unknown }> = [];
  const navigated: string[] = [];
  const client = makeClient(
    (action, input) => {
      calls.push({ action, input });
      if (action === "workflow.inspect") return inspected;
      if (action === "workflow.revise") {
        return {
          run: "run-new",
          superseded: "run-old",
          finished: false,
          revision: { reusedCount: 0, rerunCount: 0, reused: [], rerun: [] },
        };
      }
      return {};
    },
    [workflowInspect.name, "workflow.revise"],
  );

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push({ root, container });

  await act(async () => {
    root.render(
      <NiwaProvider client={client} navigation={makeNav(navigated)}>
        <RunCommands run="run-old" state="running" workflow="wf-demo" inspection={inspected} />
      </NiwaProvider>,
    );
  });

  const summary = container.querySelector("details > summary");
  expect(summary?.textContent).toBe("Пересмотреть сценарий");

  const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"][name="latest"]');
  expect(checkbox).not.toBeNull();
  await act(async () => {
    checkbox!.click();
  });

  const fromInput = container.querySelector<HTMLInputElement>('input[name="from"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(fromInput, "Build");
    fromInput.dispatchEvent(new Event("input", { bubbles: true }));
  });

  const form = container.querySelector("form")!;
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 20));
  });

  expect(calls.find((c) => c.action === "workflow.revise")?.input).toEqual({
    run: "run-old",
    id: "wf-demo",
    latest: true,
    from: "Build",
  });
  expect(navigated).toEqual(["niwa://entity/run/run-new"]);
  expect(container.querySelector('a[href="niwa://entity/run/run-new"]')).not.toBeNull();
});

test("RunDetailView renders resultPreview fallback when outcome result is truncated and drains section='steps' pages", async () => {
  const truncated = makeInspection({
    state: "finished",
    outcome: {
      status: "done",
      resultPreview: '{"summary":"large payload..."}',
      truncated: true,
      totalBytes: 90_000,
    },
  });
  const html = renderToStaticMarkup(
    <NiwaProvider client={makeClient()} navigation={makeNav()}>
      <RunDetailView run="run-old" initialInspection={truncated} />
    </NiwaProvider>,
  );
  expect(html).toContain('data-slot="run-result-preview"');
  expect(html).toContain("large payload...");
  expect(html).toContain("90000");

  // Multi-page steps drain on mount.
  const calls: Array<{ action: string; input: unknown }> = [];
  const page1: Inspection = {
    ...makeInspection({ state: "running" }),
    steps: [
      {
        id: "step-1",
        key: "label:first",
        label: "first-step",
        action: "niwa.now",
        startedAt: "2026-12-03T10:00:01.000Z",
        endedAt: "2026-12-03T10:00:02.000Z",
        status: "completed",
      },
    ],
    hasMore: true,
    nextCursor: "cur-page-2",
  };
  const page2: Inspection = {
    run: "run-old",
    section: "steps",
    steps: [
      {
        id: "step-2",
        key: "label:later",
        label: "later-live-step",
        action: "niwa.now",
        startedAt: "2026-12-03T10:00:03.000Z",
        status: "running",
      },
    ],
  };
  const client = makeClient((action, input) => {
    calls.push({ action, input });
    if (action === "workflow.inspect") {
      const inp = input as { section?: string; cursor?: string };
      if (inp.section === "steps" && inp.cursor === "cur-page-2") return page2;
      return page1;
    }
    return {};
  });

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push({ root, container });

  await act(async () => {
    root.render(
      <NiwaProvider client={client} navigation={makeNav()}>
        <RunDetailView run="run-old" />
      </NiwaProvider>,
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 50));
  });

  expect(container.textContent).toContain("first-step");
  expect(container.textContent).toContain("later-live-step");
  expect(calls).toContainEqual({
    action: "workflow.inspect",
    input: {
      run: "run-old",
      limit: 100,
      maxBytes: 65536,
      includeResult: true,
      section: "steps",
      cursor: "cur-page-2",
    },
  });
});
