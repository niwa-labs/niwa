import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { createMemoryHistory } from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { bootCockpit, CockpitApp, type Cockpit } from "../src/boot.tsx";
import { fetching, json, seen } from "./support.ts";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

beforeAll(() => {
  GlobalRegistrator.register({
    url: "http://localhost:4000/",
    settings: { disableCSSFileLoading: true, handleDisabledFileLoadingAsSuccess: true },
  });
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

test("journal displays compact token and cost usage on session.turn-ended rows", async () => {
  const saw = seen();
  const records = [
    {
      seq: 1,
      id: "rec-1",
      stream: "default",
      type: "session.turn-ended",
      schema: 1,
      root: "rec-1",
      cause: null,
      at: 1_700_000_000_000,
      actor: { kind: "host" },
      data: {
        session: "claude s1",
        turn: 1,
        how: "completed",
        usage: { input: 1000, output: 200, cachedRead: 300, total: 1500, costUsd: 0.02 },
      },
    },
    {
      seq: 2,
      id: "rec-2",
      stream: "default",
      type: "session.subagent",
      schema: 1,
      root: "rec-2",
      cause: null,
      at: 1_700_000_001_000,
      actor: { kind: "host" },
      data: { session: "claude s1", phase: "started", childId: "child-1", role: "reviewer" },
    },
  ];

  const cockpit = await bootCockpit({
    history: createMemoryHistory({ initialEntries: ["/journal"] }),
    fetch: fetching(
      {
        "/api/viewer": json({ id: "web", owner: true, actions: [] }),
        "/api/info": json({ actions: [], seq: 2 }),
        "/api/catalogue": json({ modules: [] }),
        "/api/records": json({ records, last: 2 }),
      },
      saw,
    ),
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
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const record of records) saw.push?.(record);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  const text = container.textContent ?? "";
  expect(text).toContain("Завершился ход сессии");
  expect(text).toContain("1.5k tok · $0.02");
  expect(text).toContain("Субагент сессии");
});
