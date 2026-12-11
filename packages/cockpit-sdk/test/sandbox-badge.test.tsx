import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";

import {
  CockpitProvider,
  createRecordStream,
  createViewer,
  loadPlugins,
  SessionSandboxBadge,
  type CockpitRuntime,
  type HostClient,
} from "../src/index.ts";
import { rec, scriptedClient, settle } from "./fixtures.ts";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost:4000/" });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;
  await GlobalRegistrator.unregister();
});

async function runtimeWith(
  handler: (actionName: string, input: Record<string, unknown>) => unknown,
): Promise<{
  runtime: CockpitRuntime;
  queryClient: QueryClient;
  push: ReturnType<typeof scriptedClient>["push"];
  calls: Array<{ name: string; input: Record<string, unknown> }>;
}> {
  const { client: base, push } = scriptedClient();
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  const client: HostClient = {
    ...base,
    call: (async (action: { name: string }, input: unknown) => {
      const payload = (input ?? {}) as Record<string, unknown>;
      calls.push({ name: action.name, input: payload });
      return handler(action.name, payload);
    }) as HostClient["call"],
  };
  const services = {
    viewer: createViewer({ id: "web", owner: true, actions: ["niwa.records.read"] }),
    host: client,
    records: createRecordStream(client),
  };
  const { registry } = await loadPlugins([], services);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    runtime: { ...services, registry, navigator: { navigate: () => {} }, reportFault: () => {} },
    queryClient,
    push,
    calls,
  };
}

describe("SessionSandboxBadge", () => {
  test("requests detail:'record' for session.marked and session.box.manifest and renders the sandbox badge", async () => {
    const { runtime, queryClient, calls } = await runtimeWith((_name, input) => {
      const types = input["types"] as string[] | undefined;
      if (types?.includes("session.marked")) {
        return { records: [{ data: { session: "codex s-1", mark: "mark-1" } }] };
      }
      if (types?.includes("session.box.manifest")) {
        return { records: [{ data: { mark: "mark-1", sandbox: "srt" } }] };
      }
      return { records: [] };
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <CockpitProvider runtime={runtime}>
              <SessionSandboxBadge session="codex s-1" />
            </CockpitProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await settle();
      });
      await act(async () => {
        await settle();
      });

      expect(calls).toEqual([
        {
          name: "niwa.records.read",
          input: { types: ["session.marked"], filter: { session: "codex s-1" }, tail: 1, includeData: true, detail: "record" },
        },
        {
          name: "niwa.records.read",
          input: { types: ["session.box.manifest"], filter: { mark: "mark-1" }, tail: 1, includeData: true, detail: "record" },
        },
      ]);
      const badge = host.querySelector('[data-slot="sandbox-badge"]');
      expect(badge?.textContent).toContain("srt");
    } finally {
      await act(async () => root.unmount());
      queryClient.clear();
    }
  });

  test("handles truncated or missing data records and empty live events without crashing", async () => {
    const { runtime, queryClient, push, calls } = await runtimeWith((_name, input) => {
      const types = input["types"] as string[] | undefined;
      if (types?.includes("session.marked")) {
        return { records: [{ data: { session: "codex s-big", mark: "mark-big" } }] };
      }
      if (types?.includes("session.box.manifest")) {
        // Simulate a truncated summary record with no `data` field (e.g. >12 KiB manifest).
        return { records: [{ preview: '{"mark":"mark-big"...', truncated: true }] };
      }
      return { records: [] };
    });

    runtime.records.start();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <CockpitProvider runtime={runtime}>
              <SessionSandboxBadge session="codex s-big" />
            </CockpitProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await settle();
      });
      await act(async () => {
        await settle();
      });

      expect(calls).toHaveLength(2);
      expect(host.querySelector('[data-slot="sandbox-badge"]')).toBeNull();

      // Live record with missing `data` must not throw inside refreshOn.where.
      await act(async () => {
        push(rec(1, "session.marked", "main", undefined));
        await settle();
      });
      expect(host.querySelector('[data-slot="sandbox-badge"]')).toBeNull();
    } finally {
      runtime.records.stop();
      await act(async () => root.unmount());
      queryClient.clear();
    }
  });
});
