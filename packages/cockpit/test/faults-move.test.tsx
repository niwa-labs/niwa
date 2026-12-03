import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { createMemoryHistory } from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { definePlugin } from "@niwa-labs/cockpit-sdk";

import { bootCockpit, CockpitApp, type Cockpit } from "../src/boot.tsx";
import { unavailableInvocationsFromRecords } from "../src/faults.tsx";
import { fetching, json, module, seen } from "./support.ts";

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

const opened: Array<{ cockpit: Cockpit; root: Root; container: Element }> = [];
afterEach(async () => {
  for (const { cockpit, root, container } of opened.splice(0)) {
    await act(async () => root.unmount());
    cockpit.stop();
    container.remove();
  }
});

test("unavailableInvocationsFromRecords folds latest state and clears moved invocations", () => {
  const paused = unavailableInvocationsFromRecords([
    { type: "niwa.invocation.state", data: { invocation: "inv-1", state: "paused", reason: "plugin version unavailable: v1 of foo" } },
    { type: "niwa.invocation.state", data: { invocation: "inv-2", state: "paused", reason: "plugin version unavailable: v1 of bar" } },
    { type: "niwa.invocation.state", data: { invocation: "inv-3", state: "paused", reason: "other pause" } },
    { type: "niwa.invocation.moved", data: { invocation: "inv-1", from: "1", to: "2" } },
  ]);
  expect(paused).toEqual([
    { invocation: "inv-2", reason: "plugin version unavailable: v1 of bar" },
  ]);
});

test("PausedPluginVersions renders move buttons for owner and calls niwa.invocation.move", async () => {
  const calls: Array<{ action: string; input: unknown }> = [];
  let movedAll = false;
  let movedOne = false;
  const baseFetch = fetching(
    {
      "/api/viewer": json({ id: "owner", owner: true, actions: ["niwa.records.read", "niwa.invocation.move"] }),
      "/api/info": json({ actions: ["niwa.records.read", "niwa.invocation.move"], seq: 5 }),
      "/api/catalogue": json({ modules: [module("alpha")] }),
    },
    seen(),
  );
  const fetchSpy: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/api/call")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action: string; input: unknown };
      calls.push(body);
      if (body.action === "niwa.records.read") {
        const records = [];
        if (!movedOne && !movedAll) {
          records.push({
            type: "niwa.invocation.state",
            data: { invocation: "inv-alpha", state: "paused", reason: "plugin version unavailable: v1 of alpha" },
          });
        }
        if (!movedAll) {
          records.push({
            type: "niwa.invocation.state",
            data: { invocation: "inv-beta", state: "paused", reason: "plugin version unavailable: v1 of beta" },
          });
        }
        return new Response(JSON.stringify({ records, next: 5 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (body.action === "niwa.invocation.move") {
        const arg = body.input as { invocation?: string; all?: boolean };
        if (arg.invocation === "inv-alpha") {
          movedOne = true;
          return new Response(JSON.stringify({ from: "1", to: "2" }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (arg.all === true) {
          movedAll = true;
          return new Response(JSON.stringify({ moved: [{ invocation: "inv-beta", from: "1", to: "2" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
      }
    }
    return baseFetch(input, init);
  };

  const cockpit = await bootCockpit({
    history: createMemoryHistory({ initialEntries: ["/"] }),
    fetch: fetchSpy,
    importModule: async () => ({ default: definePlugin({ id: "alpha", setup() {} }) }),
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  opened.push({ cockpit, root, container });

  await act(async () => {
    root.render(<CockpitApp cockpit={cockpit} />);
    await cockpit.router.load();
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });

  const block = container.querySelector('[data-slot="version-paused-invocations"]');
  expect(block).not.toBeNull();
  expect(block?.textContent).toContain("inv-alpha");
  expect(block?.textContent).toContain("inv-beta");
  expect(block?.textContent).toContain("Перенести все на текущую версию");

  const buttons = [...block!.querySelectorAll("button")];
  const moveOneBtn = buttons.find((b) => b.textContent === "Перенести на текущую версию");
  expect(moveOneBtn).toBeDefined();
  await act(async () => {
    moveOneBtn!.click();
    await new Promise((r) => setTimeout(r, 30));
  });
  expect(calls.some((c) => c.action === "niwa.invocation.move" && (c.input as { invocation?: string }).invocation === "inv-alpha")).toBe(true);

  const moveAllBtn = [...container.querySelectorAll('[data-slot="version-paused-invocations"] button')].find(
    (b) => b.textContent === "Перенести все на текущую версию",
  );
  expect(moveAllBtn).toBeDefined();
  await act(async () => {
    moveAllBtn!.click();
    await new Promise((r) => setTimeout(r, 30));
  });
  expect(calls.some((c) => c.action === "niwa.invocation.move" && (c.input as { all?: boolean }).all === true)).toBe(true);
  expect(container.querySelector('[data-slot="version-paused-invocations"]')).toBeNull();
});
