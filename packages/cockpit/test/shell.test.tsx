import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { act } from "react";
import { target, type Item } from "@niwa-labs/ui";
import { createWebClient } from "../src/client.ts";
import { appPath, decisions } from "../src/workspace.tsx";
import { moduleAsset, loadScreen } from "../src/screen.tsx";
import { pages, route } from "../src/router.tsx";
import { fetching, json } from "./support.ts";

let createRoot: typeof import("react-dom/client").createRoot;
let CockpitApp: typeof import("../src/boot.tsx").CockpitApp;
let bootCockpit: typeof import("../src/boot.tsx").bootCockpit;
let readBasePath: typeof import("../src/boot.tsx").readBasePath;

beforeAll(async () => {
  GlobalRegistrator.register({ url: "file:///" });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  ({ createRoot } = await import("react-dom/client"));
  ({ CockpitApp, bootCockpit, readBasePath } = await import("../src/boot.tsx"));
});
afterAll(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;
  await GlobalRegistrator.unregister();
});
const item: Item = {
  id: "one",
  decisionKey: "d",
  subject: { kind: "request", id: "r" },
  title: "Решить",
  short: "Ответ",
  open: target.entity("request", "r"),
  severity: "act",
  origin: "system",
  commands: [],
  measures: [],
};
test("one decision, distinct back links, identical wording alone does not deduplicate", () => {
  const rows = decisions([
    item,
    { ...item, id: "b", run: "w", session: "s" },
    { ...item, id: "c", decisionKey: "c" },
  ]);
  expect(rows).toHaveLength(2);
  expect(rows[0]?.related).toContainEqual({ kind: "run", id: "w" });
});
test("only catalogued screens can load on the shell origin", async () => {
  for (const bad of [
    "/a/app/",
    "/modules/x/../app.js",
    "//bad",
    "data:text/javascript,1",
    "/modules/other/hash/index.js",
  ])
    expect(() => moduleAsset(bad, "x")).toThrow();
  expect(() => appPath("..")).toThrow();
  expect(appPath("demo")).toBe("/a/demo/");
  const component = () => null;
  const module = {
    id: "x",
    plugin: "demo",
    entry: "/modules/x/abcd/index.js",
    digest: "abcd",
    screens: [{ id: "x.one", layouts: ["full" as const], commands: [], params: {}, title: "One" }],
  };
  const load = async () => ({ default: { id: "x", screens: { "x.one": component } } });
  expect((await loadScreen(module, "x.one", load)).default).toBe(component);
  await expect(loadScreen(module, "x.two", load)).rejects.toThrow();
});
test("raw HTTP call envelope and operation identity, revoked live connection discards in-flight responses", async () => {
  const events = new EventTarget() as EventSource;
  events.close = () => {};
  let send!: (value: Response) => void;
  let body: any;
  const web = createWebClient({
    events: () => events,
    fetch: ((_: unknown, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Promise<Response>((resolve) => (send = resolve));
    }) as typeof fetch,
  });
  const ready = web.listen();
  events.dispatchEvent(new Event("ready"));
  await ready;
  const result = web.client.call("session.start", { prompt: "work" }, { operationId: "once" });
  expect(body).toEqual({ action: "session.start", input: { prompt: "work", operation: "once" } });
  events.dispatchEvent(new Event("revoked"));
  send(Response.json({ session: "private" }));
  await expect(result).rejects.toThrow("отозван");
});
test("four permanent destinations survive missing catalogue, glance and modules", async () => {
  const source = new EventTarget() as EventSource;
  source.close = () => {};
  const cockpit = await bootCockpit({
    events: () => {
      queueMicrotask(() => source.dispatchEvent(new Event("ready")));
      return source;
    },
    fetch: fetching({ "/api/viewer": json({ id: "owner", owner: true, actions: [] }) }, []),
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<CockpitApp cockpit={cockpit} />));
    expect(pages).toHaveLength(4);
    expect([...container.querySelectorAll("nav button")].map((b) => b.textContent)).toEqual([
      "Сейчас",
      "Входящие",
      "Работа",
      "Приложения",
    ]);
    await act(async () => source.dispatchEvent(new Event("revoked")));
    expect(container.textContent).toContain("отозван");
    expect(container.querySelector("nav")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    cockpit.stop();
  }
});

test("launch sheet preflights a project, submits once and opens the returned session", async () => {
  const source = new EventTarget() as EventSource;
  source.close = () => {};
  const launches: Record<string, string>[] = [];
  const request = (async (path: string, init: RequestInit) => {
    if (path === "/api/viewer") return Response.json({ owner: true, id: "owner", actions: ["session.start"] });
    if (path === "/api/catalogue") return Response.json({ modules: [], views: [], favorites: [] });
    const { action, input } = JSON.parse(String(init.body));
    if (action === "session.start") {
      launches.push(input);
      return Response.json({ session: "s-123" });
    }
    if (action === "surface.read")
      return Response.json({
        state: "ok",
        value: { scope: { kind: "global" }, sections: [], view: "home", asOf: 10 },
        stamp: { rev: "initial" },
      });
    if (action === "git.root.list") return Response.json({ items: [{ id: "sample", name: "Sample" }] });
    if (action === "git.root.get") return Response.json({ local: "worktree" });
    if (action === "session.overview")
      return Response.json({
        harnesses: [
          {
            name: "demo",
            model: "Pro",
            block: "demo",
            control: { start: true },
            sandbox: { inner: "os-optional", scope: "shell-only" },
          },
        ],
        box: { defaultBox: { allow: ["project", "git"] }, defaultByHarness: { demo: "harness" } },
      });
    if (action === "session.pool.resolve") return Response.json({ pool: "Main", available: true });
    if (action === "surface.resolve") return Response.json({ found: true, target: input.target });
    return Response.json({});
  }) as unknown as typeof fetch;
  const cockpit = await bootCockpit({
    events: () => {
      queueMicrotask(() => source.dispatchEvent(new Event("ready")));
      return source;
    },
    fetch: request,
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<CockpitApp cockpit={cockpit} />));
    await act(async () => container.querySelector<HTMLButtonElement>(".primary")!.click());
    const form = container.querySelector("form")!;
    expect(form.textContent).toContain("Main");
    expect(form.textContent).toContain("worktree");
    const textarea = form.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Проверить");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      for (let i = 0; i < 2; i++) form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(launches).toHaveLength(1);
    expect(launches[0]?.prompt).toBe("Проверить");
    expect(launches[0]?.operation).toBeTruthy();
    expect(container.textContent).toContain("s-123");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    cockpit.stop();
  }
});

test("launch sheet loads paginated models, supports refresh, and submits named profiles", async () => {
  const source = new EventTarget() as EventSource;
  source.close = () => {};
  const launches: Record<string, unknown>[] = [];
  const poolChecks: Record<string, unknown>[] = [];
  let refreshCalls = 0;

  const page1 = Array.from({ length: 12 }, (_, i) => ({ id: `m-${i + 1}`, name: `Model ${i + 1}`, default: i === 0 }));
  const page2 = Array.from({ length: 5 }, (_, i) => ({ id: `m-${i + 13}`, name: `Model ${i + 13}` }));

  const request = (async (path: string, init: RequestInit) => {
    if (path === "/api/viewer") return Response.json({ owner: true, id: "owner", actions: ["session.start"] });
    if (path === "/api/catalogue") return Response.json({ modules: [], views: [], favorites: [] });
    const { action, input } = JSON.parse(String(init.body));
    if (action === "session.start") {
      launches.push(input);
      return Response.json({ session: "s-prof-42" });
    }
    if (action === "surface.read")
      return Response.json({
        state: "ok",
        value: { scope: { kind: "global" }, sections: [], view: "home", asOf: 10 },
        stamp: { rev: "initial" },
      });
    if (action === "git.root.list") return Response.json({ items: [{ id: "sample", name: "Sample" }] });
    if (action === "git.root.get") return Response.json({ local: "/tmp/worktree" });
    if (action === "session.overview")
      return Response.json({
        harnesses: [
          {
            name: "agy",
            model: "m-1",
            control: { start: true },
            models: page1.slice(0, 10),
            modelsSource: "live",
            modelsUpdatedAt: Date.now(),
          },
        ],
        profiles: [
          {
            name: "deep-review",
            harness: "agy",
            description: "Deep code review",
            vendor: "Google",
            model: "m-17",
          },
        ],
        box: { defaultBox: { allow: ["project"] } },
      });
    if (action === "harness.models") {
      return Response.json(
        input.cursor
          ? { harness: "agy", models: page2, source: "live", updatedAt: Date.now() }
          : { harness: "agy", models: page1, source: "live", updatedAt: Date.now(), hasMore: true, nextCursor: "p2" },
      );
    }
    if (action === "harness.models.refresh") {
      refreshCalls += 1;
      return Response.json({ harness: "agy", total: 17, updatedAt: Date.now() });
    }
    if (action === "session.pool.resolve") {
      poolChecks.push(input);
      return Response.json({ pool: "Main", available: true });
    }
    if (action === "surface.resolve") return Response.json({ found: true, target: input.target });
    return Response.json({});
  }) as unknown as typeof fetch;

  const cockpit = await bootCockpit({
    events: () => {
      queueMicrotask(() => source.dispatchEvent(new Event("ready")));
      return source;
    },
    fetch: request,
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<CockpitApp cockpit={cockpit} />));
    await act(async () => container.querySelector<HTMLButtonElement>(".primary")!.click());
    await act(async () => {
      await Bun.sleep(25);
    });
    const form = container.querySelector("form")!;

    // Full paginated model list loaded (17 models, not truncated to 10).
    const modelSelect = form.querySelector<HTMLSelectElement>('select[aria-label="Модель"]')!;
    expect([...modelSelect.querySelectorAll("option")].map((o) => o.value)).toContain("m-17");

    // Manual refresh button calls harness.models.refresh.
    await act(async () => {
      form.querySelector<HTMLButtonElement>('[data-slot="launch-refresh-models"]')!.click();
    });
    await act(async () => {
      await Bun.sleep(20);
    });
    expect(refreshCalls).toBe(1);

    // Model picker is a select-only control with no manual text input fallback.
    expect(form.querySelector('[data-slot="launch-toggle-custom-model"]')).toBeNull();
    expect(form.querySelector('input[aria-label="Модель"]')).toBeNull();

    // Pick named profile -> resolves pool for profile's harness+model and submits profile without model override.
    const profileSelect = form.querySelector<HTMLSelectElement>('select[aria-label="Профиль"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(profileSelect, "deep-review");
      profileSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      await Bun.sleep(20);
    });
    expect(poolChecks.at(-1)).toMatchObject({ harness: "agy", model: "m-17" });

    const textarea = form.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Сделать ревью");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({ profile: "deep-review", prompt: "Сделать ревью", cwd: "/tmp/worktree" });
    expect(launches[0]?.model).toBeUndefined();
    expect(launches[0]?.harness).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    cockpit.stop();
  }
});

import { NiwaProvider, useGlance, useAction, type ChangeNotice, type NiwaClient } from "@niwa-labs/ui";
test("signals during read force another snapshot, unchanged renews TTL, revocation wins over a late read", async () => {
  let notice!: (n: ChangeNotice) => void;
  const pending: Array<(data: unknown) => void> = [];
  const inputs: unknown[] = [];
  const client = {
    ui: { theme: () => ({ resolved: "dark" }), onTheme: () => () => {} },
    on: (_: string, cb: typeof notice) => {
      notice = cb;
      return () => {};
    },
    call: (_: string, input: unknown) => {
      inputs.push(input);
      return new Promise((r) => pending.push(r));
    },
  } as unknown as NiwaClient;
  function Board() {
    const r = useGlance({ view: "home" });
    return <p>{r.data?.view ?? "empty"}</p>;
  }
  const container = document.createElement("div"),
    root = createRoot(container);
  const ping = (revoked = false) => notice({ topic: "surface", at: Date.now(), revoked });
  const stamp = { rev: "ok", policy: "p", epoch: "e", validUntil: Date.now() + 5000 };
  const fresh = { state: "ok", stamp, value: { view: "visible" } };
  try {
    await act(async () =>
      root.render(
        <NiwaProvider client={client}>
          <Board />
        </NiwaProvider>,
      ),
    );
    await act(async () => {
      ping();
      pending.shift()!(fresh);
    });
    expect(container.textContent).toBe("empty");
    await act(async () => pending.shift()!(fresh));
    expect(container.textContent).toBe("visible");
    await act(async () => {
      ping();
      pending.shift()!({ state: "unchanged", stamp: { ...stamp, validUntil: Date.now() + 40 } });
    });
    expect(inputs.at(-1)).toMatchObject({ ifStamp: stamp });
    await act(async () => {
      await Bun.sleep(65);
    });
    expect(container.textContent).toBe("empty");
    await act(async () => {
      ping(true);
      pending.shift()!(fresh);
    });
    expect(container.textContent).toBe("empty");
  } finally {
    await act(async () => root.unmount());
  }
});
test("unknown delivery is not automatically repeated", async () => {
  let action!: ReturnType<typeof useAction>;
  let attempts = 0;
  const client = {
    ui: { theme: () => ({ resolved: "dark" }), onTheme: () => () => {} },
    call: async () => {
      attempts++;
      throw Error("timeout");
    },
  } as unknown as NiwaClient;
  function Submit() {
    action = useAction("session.send");
    return null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () =>
      root.render(
        <NiwaProvider client={client}>
          <Submit />
        </NiwaProvider>,
      ),
    );
    await act(async () => {
      await Promise.allSettled([action.call({}), action.call({})]);
    });
    expect(action.unknownOutcome).toBe(true);
    await expect(action.call({})).rejects.toThrow("сверьте");
    expect(attempts).toBe(1);
  } finally {
    await act(async () => root.unmount());
  }
});

test("live replacement preserves the active stream, reconnects and clears on revocation", async () => {
  const sources: EventSource[] = [];
  const urls: string[] = [];
  const web = createWebClient({
    events: (url) => {
      const stream = new EventTarget() as EventSource;
      stream.close = () => {};
      sources.push(stream);
      urls.push(url);
      return stream;
    },
  });
  const ready = web.listen();
  expect(web.connection.snapshot()).toBe("connecting");
  sources[0]!.dispatchEvent(new Event("ready"));
  await ready;
  const changes: ChangeNotice[] = [];
  web.client.on("session:s", (signal) => changes.push(signal));
  await Promise.resolve();
  expect(urls).toEqual(["/api/live", "/api/live?topics=session%3As"]);
  sources[1]!.dispatchEvent(new Event("ready"));
  sources[1]!.onerror?.call(sources[1]!, new Event("error"));
  expect(web.connection.snapshot()).toBe("reconnecting");
  sources[0]!.dispatchEvent(new Event("ready"));
  expect(web.connection.snapshot()).toBe("reconnecting");
  sources[1]!.dispatchEvent(new Event("ready"));
  expect(web.connection.snapshot()).toBe("live");
  sources[1]!.dispatchEvent(new MessageEvent("live", { data: JSON.stringify({ topic: "session:s", at: 12 }) }));
  expect(changes.at(-1)?.at).toBe(12);
  sources[1]!.dispatchEvent(new Event("reset"));
  expect(changes.at(-1)?.reset).toBe(true);
  sources[1]!.dispatchEvent(new Event("revoked"));
  expect(changes.at(-1)?.revoked).toBe(true);
  expect(web.connection.snapshot()).toBe("offline");
});

test("app routes accept only web identifiers and full content digests", () => {
  for (const id of ["Demo", "a..b", "a-", "a.", "a_b", "a/b", "a".repeat(65)]) expect(() => appPath(id)).toThrow();
  for (const digest of ["a".repeat(8), "0".repeat(65), "A".repeat(64), ""])
    expect(() => appPath("app", digest)).toThrow();
  const version = "f".repeat(64);
  expect(appPath("app-2.x", version)).toBe("/a/app-2.x/" + version + "/");
});

test("home and work share Kimi progress, footer status, expanded studio, command palette and app pages", async () => {
  history.replaceState(null, "", "/");
  const sources: EventSource[] = [];
  const progress = {
    unit: "steps",
    criticalSteps: 2,
    totalWork: 4,
    parallelism: 2,
    toolCalls: 9,
    estimatedCalls: 9,
    estimateSource: "plan",
    done: 1,
    total: 3,
    tree: [
      {
        id: "one",
        state: "active",
        title: "Build",
        rounds: 5,
        estimatedRounds: 4,
        critical: true,
        children: [{ id: "two", state: "done", title: "Test" }],
      },
    ],
  };
  const entry = {
    ...item,
    id: "s1",
    title: "Review",
    progress,
    subject: { kind: "session", id: "s" },
    open: target.screen("sessions.session"),
  };
  const placements = new Set<string>();
  let resolveInitialRuns!: () => void;
  const initialRuns = new Promise<void>(resolve => { resolveInitialRuns = resolve; });
  const request = (async (path: string, init: RequestInit) => {
    if (path === "/api/viewer") return Response.json({ owner: true, id: "owner", actions: ["app.list"] });
    if (path === "/api/catalogue")
      return Response.json({
        nav: [],
        favorites: [],
        views: ["progress"],
        placements: {},
        epoch: "a",
        modules: [],
      });
    const { action, input } = JSON.parse(String(init.body));
    if (action === "app.list")
      return Response.json(
        input.cursor
          ? { apps: [{ id: "second", title: "Second", pinned: false, head: "release", reportsCount: 0 }], total: 2 }
          : {
              apps: [
                {
                  id: "first",
                  title: "First",
                  version: "v1",
                  head: "v2",
                  reportsCount: 3,
                  pinned: true,
                  pendingApprovalCount: 1,
                },
              ],
              nextCursor: "b",
              hasMore: true,
              total: 2,
            },
      );
    if (action === "session.list")
      return Response.json({ sessions: [{ id: "s", ref: "s", title: "Session", state: "active" }] });
    if (action === "workflow.runs") {
      await initialRuns;
      return Response.json({ entries: [{ run: "initial-run", name: "First batch", state: "finished" }] });
    }
    if (action === "surface.read") {
      if (input.placement) placements.add(input.placement);
      const items =
        input.placement === "cockpit.footer"
          ? [{ ...item, short: "Пул свободен" }]
          : input.view === "progress"
            ? [entry]
            : [];
      return Response.json({
        state: "ok",
        value: {
          view: input.view ?? "home",
          asOf: 1000,
          scope: { kind: "global" },
          sections: [{ id: "main", title: "Main", items, total: items.length, status: "fresh" }],
        },
        stamp: { rev: "a" },
      });
    }
    return Response.json({ items: [] });
  }) as unknown as typeof fetch;
  const c = await bootCockpit({
    fetch: request,
    events: () => {
      const source = new EventTarget() as EventSource;
      sources.push(source);
      source.close = () => {};
      queueMicrotask(() => source.dispatchEvent(new Event("ready")));
      return source;
    },
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const click = async (label: string, selector = "button") => {
    const node = Array.from(container.querySelectorAll<HTMLButtonElement>(selector)).find(
      (el) => el.textContent.trim() === label || el.getAttribute("aria-label") === label,
    );
    expect(node, label).toBeDefined();
    await act(async () => node!.click());
  };
  try {
    await act(async () => root.render(<CockpitApp cockpit={c} />));
    expect(placements).toContain("cockpit.home");
    expect(placements).toContain("cockpit.footer");
    expect(container.querySelector("footer")?.textContent).toContain("Пул свободен");
    const stream = sources.at(-1)!;
    await act(async () => stream.onerror?.call(stream, new Event("error")));
    expect(container.querySelector("footer")?.textContent).toContain("Переподключение");
    await act(async () => {
      stream.dispatchEvent(new Event("ready"));
    });
    expect(container.querySelector("footer")?.textContent).toContain("На связи");
    const prior = c.web.client.ui.theme().resolved;
    await click(prior === "dark" ? "Светлая тема" : "Тёмная тема");
    expect(c.web.client.ui.theme().resolved).not.toBe(prior);
    expect(container.querySelector(".home-activity")?.textContent).toContain("C=2 steps");
    const details = container.querySelector("details.activity")!;
    expect(details.querySelector("progress")?.value).toBe(1);
    expect(details.querySelector("progress")?.max).toBe(3);
    const fill = details.querySelector<HTMLElement>(".cpm-track > span")!;
    expect(parseFloat(fill.style.width)).toBeCloseTo(800 / 9);
    expect(details.querySelector(".cpm-forecast")?.textContent).toContain("~9/9 вызовов");
    await act(async () => details.querySelector("summary")!.click());
    expect(details.querySelector("[data-overrun]")?.textContent).toContain("! 5/~4 р.");
    expect(details.querySelector("[data-overrun] .cpm-track")).toBeNull();
    const branch = details.querySelector<HTMLButtonElement>(".cpm-branch button")!;
    expect(branch.getAttribute("aria-expanded")).toBe("true");
    await act(async () => branch.click());
    expect(branch.getAttribute("aria-expanded")).toBe("false");
    expect(details.querySelector("ul ul")?.hasAttribute("hidden")).toBe(true);
    await click("Работа");
    expect(container.querySelector(".nw-buffer .activity")?.textContent).toContain("~9/9 вызовов");
    expect(container.querySelector(".nw-buffer [data-overrun] strong")?.textContent).toBe("+1");
    // Requests can resolve out of order. An existing first page is not a new arrival.
    await act(async () => resolveInitialRuns());
    expect(container.querySelector(".nw-buffer")?.textContent).toContain("First batch");
    expect(container.querySelector(".nw-buffer .nw-new")).toBeNull();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
    });
    await click("Прогресс", "dialog button");
    expect(new URL(location.href).searchParams.get("target")).toBe("niwa://view/progress");
    const drawer = container.querySelector("aside");
    expect(drawer?.textContent).toContain("P=2×");
    await click("Развернуть");
    expect(container.querySelector("main")?.hidden).toBe(true);
    expect(container.querySelector(".desk")?.getAttribute("data-expanded")).toBe("true");
    await click("Свернуть");
    expect(container.querySelector("aside")).toBe(drawer);
    expect(container.querySelector("main")?.hidden).toBe(false);
    await click("Приложения");
    expect(container.querySelector(".gallery")?.textContent).toContain("Отчёты 3");
    expect(container.querySelector(".gallery code")?.textContent).toBe("v1");
    // Inspect the wrapper address without navigating the DOM test environment.
    container.remove();
    await click("Просмотр");
    expect(container.querySelector("iframe")?.getAttribute("src")).toBe("/a/first/?embed=1");
    expect(container.querySelector(".gallery a")?.getAttribute("href")).toBe("/a/first/");
    await click("Далее →");
    expect(container.querySelector(".gallery code")?.textContent).toBe("release");
    expect(container.querySelector("iframe")).toBeNull();
    await click("Диагностика", "footer button");
    expect(container.querySelector("aside h2")?.textContent).toBe("Диагностика");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    c.stop();
    history.replaceState(null, "", "/");
  }
});

test("pane keeps the footer, hides empty progress and never offers the split toggle", async () => {
  history.replaceState(null, "", "/?mode=pane&view=progress");
  const source = new EventTarget() as EventSource;
  source.close = () => {};
  const c = await bootCockpit({
    events: () => {
      queueMicrotask(() => source.dispatchEvent(new Event("ready")));
      return source;
    },
    fetch: fetching(
      {
        "/api/viewer": json({ id: "owner", owner: true, actions: [] }),
        "/api/call": json({
          state: "ok",
          items: [],
          value: { view: "progress", scope: { kind: "global" }, sections: [], asOf: 100 },
          stamp: { rev: "1" },
        }),
      },
      [],
    ),
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<CockpitApp cockpit={c} />));
    expect(container.querySelector(".nw")?.getAttribute("data-mode")).toBe("pane");
    expect(container.querySelector(".home-activity")).toBeNull();
    expect(container.querySelector("main")?.hidden).toBe(true);
    expect(container.querySelector("aside .back")?.textContent).not.toContain("Развернуть");
    expect(container.querySelector("footer button[aria-label=Журнал]")).not.toBeNull();
    expect(container.querySelector("footer")?.textContent).toContain("На связи");
  } finally {
    await act(async () => root.unmount());
    c.stop();
    history.replaceState(null, "", "/");
  }
});

test("legacy journal fallback advertises live only once the stream opens", async () => {
  const sources: EventSource[] = [];
  const urls: string[] = [];
  const web = createWebClient({
    events: (url) => {
      const stream = new EventTarget() as EventSource;
      stream.close = () => {};
      sources.push(stream);
      urls.push(url);
      return stream;
    },
  });
  const ready = web.listen();
  sources[0]!.onerror?.call(sources[0]!, new Event("error"));
  await ready;
  expect(urls).toEqual(["/api/live", "/api/events?after=0"]);
  expect(web.connection.snapshot()).toBe("reconnecting");
  sources[1]!.onopen?.call(sources[1]!, new Event("open"));
  expect(web.connection.snapshot()).toBe("live");
  web.stop();
  expect(web.connection.snapshot()).toBe("offline");
});

test("pinned studios render in the left navigation rail and open full-width", async () => {
  const source = new EventTarget() as EventSource;
  source.close = () => {};
  const request = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), location.href).pathname;
    if (path === "/api/viewer") return Response.json({ owner: true, id: "owner", actions: [] });
    if (path === "/api/catalogue")
      return Response.json({
        modules: [],
        views: ["progress"],
        favorites: ["swarm.missions", "progress"],
      });
    const { action, input: body } = JSON.parse(String(init?.body ?? "{}"));
    if (action === "surface.read")
      return Response.json({
        state: "ok",
        value: { scope: { kind: "global" }, sections: [], view: body?.view ?? "home", asOf: 10 },
        stamp: { rev: "initial" },
      });
    if (action === "git.root.list") return Response.json({ items: [] });
    if (action === "surface.resolve") return Response.json({ found: true, target: body.target });
    return Response.json({});
  }) as unknown as typeof fetch;

  const cockpit = await bootCockpit({
    events: () => {
      queueMicrotask(() => source.dispatchEvent(new Event("ready")));
      return source;
    },
    fetch: request,
  });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<CockpitApp cockpit={cockpit} />);
    });
    const nav = container.querySelector("nav")!;
    expect(nav.textContent).toContain("Свормы");
    expect(nav.textContent).toContain("Прогресс");
    const swarmBtn = Array.from(nav.querySelectorAll("button")).find((b) => b.textContent?.includes("Свормы"))!;
    await act(async () => swarmBtn.click());
    expect(new URL(location.href).searchParams.get("target")).toBe("niwa://screen/swarm.missions");
    expect(container.querySelector(".desk")?.getAttribute("data-expanded")).toBe("true");
    expect(swarmBtn.getAttribute("aria-current")).toBe("page");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    cockpit.stop();
    history.replaceState(null, "", "/");
  }
});

test("basePath helpers read meta tag, strip prefix in router, and prefix app, module, API, and trace URLs", async () => {
  const meta = document.createElement("meta");
  meta.name = "niwa-base";
  meta.content = "/niwa/";
  document.head.append(meta);
  try {
    expect(readBasePath()).toBe("/niwa");
    meta.content = "/";
    expect(readBasePath()).toBe("");
    meta.content = "/nested/sub/";
    expect(readBasePath()).toBe("/nested/sub");
  } finally {
    meta.remove();
  }
  expect(readBasePath()).toBe("");

  expect(route(new URL("https://example.com/niwa/apps"), "/niwa").page).toBe("apps");
  expect(route(new URL("https://example.com/niwa"), "/niwa").page).toBe("home");
  expect(route(new URL("https://example.com/niwa/journal"), "/niwa").selected).toEqual(target.screen("host.journal"));
  expect(route(new URL("https://example.com/apps"), "").page).toBe("apps");

  expect(appPath("demo", undefined, "/niwa")).toBe("/niwa/a/demo/");
  const version = "a".repeat(64);
  expect(appPath("demo", version, "/niwa/")).toBe(`/niwa/a/demo/${version}/`);

  expect(moduleAsset("/niwa/modules/x/abcd/index.js", "x", "/niwa")).toBe("/niwa/modules/x/abcd/index.js");
  expect(() => moduleAsset("/modules/x/abcd/index.js", "x", "/niwa")).toThrow();
  expect(() => moduleAsset("/niwa/modules/other/abcd/index.js", "x", "/niwa")).toThrow();

  const component = () => null;
  const mod = {
    id: "x",
    plugin: "demo",
    entry: "/niwa/modules/x/abcd/index.js",
    digest: "abcd",
    screens: [{ id: "x.one", layouts: ["full" as const], commands: [], params: {}, title: "One" }],
  };
  const loadedUrls: string[] = [];
  const load = async (url: string) => {
    loadedUrls.push(url);
    return { default: { id: "x", screens: { "x.one": component } } };
  };
  expect((await loadScreen(mod, "x.one", load, "/niwa")).default).toBe(component);
  expect(loadedUrls).toEqual(["/niwa/modules/x/abcd/index.js"]);

  // Full CockpitApp booted with base "/niwa" prefixes API, SSE, history URLs, Gallery links, and trace fetches.
  history.replaceState(null, "", "/niwa/");
  const seenUrls: string[] = [];
  const sseUrls: string[] = [];
  const origFetch = globalThis.fetch;
  const traceRequests: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    traceRequests.push(url);
    return Response.json({ causes: [], trace: [] });
  }) as unknown as typeof fetch;

  const request = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seenUrls.push(url);
    if (url === "/niwa/api/viewer") return Response.json({ owner: true, id: "owner", actions: ["app.list"] });
    if (url === "/niwa/api/catalogue") return Response.json({ modules: [], views: [], favorites: [] });
    if (url === "/niwa/api/info") return Response.json({ seq: 1 });
    if (url.startsWith("/niwa/api/history")) {
      return Response.json({
        records: [
          {
            seq: 1,
            id: "rec-trace-1",
            stream: "default",
            type: "task.created",
            schema: 1,
            root: "rec-trace-1",
            cause: null,
            at: 1_700_000_000_000,
            actor: { kind: "host" },
            data: { title: "Check basePath" },
          },
        ],
      });
    }
    const { action } = JSON.parse(String(init?.body ?? "{}"));
    if (action === "app.list") {
      return Response.json({ apps: [{ id: "demo", title: "Demo", pinned: false }], total: 1 });
    }
    if (action === "surface.read") {
      return Response.json({
        state: "ok",
        value: { view: "home", asOf: 1000, scope: { kind: "global" }, sections: [] },
        stamp: { rev: "1" },
      });
    }
    return Response.json({ items: [] });
  }) as unknown as typeof fetch;

  const cockpit = await bootCockpit({
    base: "/niwa/",
    fetch: request,
    events: (url) => {
      sseUrls.push(url);
      const source = new EventTarget() as EventSource;
      source.close = () => {};
      queueMicrotask(() => source.dispatchEvent(new Event("ready")));
      return source;
    },
  });
  expect(cockpit.base).toBe("/niwa");
  expect(cockpit.web.base).toBe("/niwa");
  expect(sseUrls[0]).toBe("/niwa/api/live");
  expect(seenUrls).toContain("/niwa/api/viewer");
  expect(seenUrls).toContain("/niwa/api/catalogue");

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<CockpitApp cockpit={cockpit} />));
    const appsBtn = Array.from(container.querySelectorAll("nav button")).find((b) => b.textContent?.includes("Приложения"))!;
    await act(async () => appsBtn.click());
    expect(new URL(location.href).pathname).toBe("/niwa/");
    expect(new URL(location.href).searchParams.get("tab")).toBe("apps");
    expect(container.querySelector(".gallery a")?.getAttribute("href")).toBe("/niwa/a/demo/");

    const journalBtn = container.querySelector<HTMLButtonElement>('footer button[aria-label="Журнал"]')!;
    await act(async () => journalBtn.click());
    const row = container.querySelector<HTMLButtonElement>('button[data-slot="record"]')!;
    await act(async () => row.click());
    expect(traceRequests).toContain("/niwa/trace-data/rec-trace-1");
  } finally {
    globalThis.fetch = origFetch;
    await act(async () => root.unmount());
    container.remove();
    cockpit.stop();
    history.replaceState(null, "", "/");
  }
});
