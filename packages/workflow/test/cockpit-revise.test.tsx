import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import {
  callKey,
  CockpitProvider,
  createRecordStream,
  createViewer,
  definePlugin,
  loadPlugins,
  type HostClient,
} from "@niwa-labs/cockpit-sdk";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

import { workflowInspect, type WorkflowInspection as Inspection } from "../src/actions.ts";
import { RunCommands } from "../src/cockpit/run-commands.tsx";
import { RunPage } from "../src/cockpit/run-page.tsx";
import { workflowInspectInput } from "../src/cockpit/use-inspection.ts";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost:4000/", settings: { disableCSSFileLoading: true, handleDisabledFileLoadingAsSuccess: true } });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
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
      run: "run-old",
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

function makeHost(onCall?: (action: string, input: unknown) => unknown): HostClient {
  return {
    call: (async (action: string | { name: string }, input: unknown) => {
      const name = typeof action === "string" ? action : action.name;
      return onCall ? onCall(name, input) : {};
    }) as HostClient["call"],
    info: async () => ({ actions: [] }),
    records: {
      read: async () => [],
      since: async function* () {},
    },
  };
}

async function renderStatic(view: React.ReactNode, queries: QueryClient, actions: string[]) {
  const host = makeHost();
  const services = {
    host,
    viewer: createViewer({ id: "owner", owner: true, actions }),
    records: createRecordStream(host),
  };
  const { registry } = await loadPlugins(
    [{ id: "test", load: async () => ({ default: definePlugin({ id: "test", setup() {} }) }) }],
    services,
  );
  return renderToStaticMarkup(
    <QueryClientProvider client={queries}>
      <CockpitProvider runtime={{ ...services, registry, navigator: { navigate() {} }, reportFault() {} }}>
        {view}
      </CockpitProvider>
    </QueryClientProvider>,
  );
}

test("RunPage renders superseded and resumedFrom lineage links", async () => {
  const queries = new QueryClient();
  queries.setQueryData(
    callKey(workflowInspect, workflowInspectInput("run-old")),
    makeInspection({
      state: "finished",
      revisable: false,
      resumedFrom: "run-prev",
      supersededBy: "run-new",
      outcome: { status: "superseded", by: "run-new" },
    }),
  );
  const html = await renderStatic(<RunPage params={{ runId: "run-old" }} search={{}} />, queries, [workflowInspect.name]);
  expect(html).toContain('data-slot="run-resumed-from"');
  expect(html).toContain('href="/runs/run-prev"');
  expect(html).toContain('data-slot="run-superseded"');
  expect(html).toContain("Заменён ревизией");
  expect(html).toContain('href="/runs/run-new"');
});

test("RunCommands shows revise form for waiting/revisable runs and submits latest + from then navigates", async () => {
  const queries = new QueryClient();
  const inspected = makeInspection({ state: "running", waiting: "sleep nap", revisable: true }, "wf-demo");
  queries.setQueryData(callKey(workflowInspect, { run: "run-old" }), inspected);

  const calls: Array<{ action: string; input: unknown }> = [];
  const navigated: string[] = [];
  const host = makeHost((action, input) => {
    calls.push({ action, input });
    if (action === "workflow.inspect") return inspected;
    if (action === "workflow.revise") {
      return {
        run: "run-new",
        superseded: "run-old",
        finished: false,
        revision: { reused: [], rerun: [] },
      };
    }
    return {};
  });
  const services = {
    host,
    viewer: createViewer({ id: "owner", owner: true, actions: [workflowInspect.name, "workflow.revise"] }),
    records: createRecordStream(host),
  };
  const { registry } = await loadPlugins(
    [{ id: "test", load: async () => ({ default: definePlugin({ id: "test", setup() {} }) }) }],
    services,
  );

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push({ root, container });

  await act(async () => {
    root.render(
      <QueryClientProvider client={queries}>
        <CockpitProvider
          runtime={{
            ...services,
            registry,
            navigator: { navigate: (to) => navigated.push(to) },
            reportFault() {},
          }}
        >
          <RunCommands run="run-old" state="running" workflow="wf-demo" />
        </CockpitProvider>
      </QueryClientProvider>,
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
  expect(navigated).toEqual(["/runs/run-new"]);
  expect(container.querySelector('a[href="/runs/run-new"]')).not.toBeNull();
});

test("RunPage renders resultPreview fallback when outcome result is truncated and drains section='steps' pages", async () => {
  const queries = new QueryClient();
  const truncated = makeInspection({
    state: "finished",
    outcome: {
      status: "done",
      resultPreview: '{"summary":"large payload..."}',
      truncated: true,
      totalBytes: 90_000,
    },
  });
  queries.setQueryData(callKey(workflowInspect, workflowInspectInput("run-old")), truncated);
  const html = await renderStatic(<RunPage params={{ runId: "run-old" }} search={{}} />, queries, [workflowInspect.name]);
  expect(html).toContain('data-slot="run-result-preview"');
  expect(html).toContain("large payload...");
  expect(html).toContain("90000");

  // Multi-page steps drain on mount.
  const drainQueries = new QueryClient();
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
  const host = makeHost((action, input) => {
    calls.push({ action, input });
    if (action === "workflow.inspect") {
      const inp = input as { section?: string; cursor?: string };
      if (inp.section === "steps" && inp.cursor === "cur-page-2") return page2;
      return page1;
    }
    return {};
  });
  const services = {
    host,
    viewer: createViewer({ id: "owner", owner: true, actions: [workflowInspect.name] }),
    records: createRecordStream(host),
  };
  const { registry } = await loadPlugins(
    [{ id: "test", load: async () => ({ default: definePlugin({ id: "test", setup() {} }) }) }],
    services,
  );

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push({ root, container });

  await act(async () => {
    root.render(
      <QueryClientProvider client={drainQueries}>
        <CockpitProvider runtime={{ ...services, registry, navigator: { navigate() {} }, reportFault() {} }}>
          <RunPage params={{ runId: "run-old" }} search={{}} />
        </CockpitProvider>
      </QueryClientProvider>,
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
