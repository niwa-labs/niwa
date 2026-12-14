import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { formatTarget, NiwaProvider, type NavigationController, type NiwaClient, type Target } from "@niwa-labs/ui";
import { act } from "react";
import type { Root } from "react-dom/client";

import type { RunEntry } from "../src/actions.ts";
import { Runs } from "../src/ui/runs.tsx";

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

const timerEntry: RunEntry = {
  run: "run-tmr001",
  name: "Alpha Sync",
  state: "finished",
  requestedAt: "2026-12-11T10:00:00.000Z",
  requests: 0,
};

function makeClient(onCall: (action: string, input: unknown) => unknown): NiwaClient {
  return {
    viewer: async () => ({
      principal: { kind: "owner", id: "owner" },
      audience: "owner",
      isOwner: true,
      capabilities: [],
    }),
    call: (async (action: string, input?: unknown) => onCall(action, input)) as NiwaClient["call"],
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

describe("Runs timer filter", () => {
  test("renders active timer badge with clear link and reads timer-filtered workflow.runs query", async () => {
    const client = makeClient((action, input) => {
      if (action === "workflow.runs") {
        const timer = (input as { timer?: string } | undefined)?.timer;
        if (timer === "alpha-job") return { entries: [timerEntry], total: 1 };
        return { entries: [], total: 0 };
      }
      return {};
    });

    const mount = async (timer: string) => {
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      roots.push({ root, container });
      await act(async () => {
        root.render(
          <NiwaProvider client={client} navigation={nav}>
            <Runs timer={timer} />
          </NiwaProvider>,
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      return container.innerHTML;
    };

    const filteredHtml = await mount("alpha-job");
    expect(filteredHtml).toContain('data-slot="runs-timer-filter"');
    expect(filteredHtml).toContain("Таймер: alpha-job");
    expect(filteredHtml).toContain('href="niwa://screen/workflow.runs"');
    expect(filteredHtml).toContain("Сбросить фильтр");
    expect(filteredHtml).toContain("Alpha Sync");

    const emptyHtml = await mount("empty-job");
    expect(emptyHtml).toContain('data-slot="runs-timer-filter"');
    expect(emptyHtml).toContain("Таймер: empty-job");
    expect(emptyHtml).toContain('href="niwa://screen/workflow.runs"');
    expect(emptyHtml).toContain("empty-job");
  });
});
