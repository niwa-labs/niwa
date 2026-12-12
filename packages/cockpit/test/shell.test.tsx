// The cockpit drawn: what the frame shows of the modules, and what it does when starting fails.

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { createMemoryHistory } from "@tanstack/react-router";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";

import { definePlugin, PageLink } from "@niwa-labs/cockpit-sdk";

import { bootCockpit, CockpitApp, type BootOptions, type Cockpit } from "../src/boot.tsx";
import { fetching, json, module, seen, type Seen } from "./support.ts";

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

type Plugins = Record<string, ReturnType<typeof definePlugin>>;

function stubs(plugins: Plugins, saw: Seen, entries: ReturnType<typeof module>[] = Object.keys(plugins).map((id) => module(id))) {
  return {
    fetch: fetching(
      {
        "/api/viewer": json({ id: "web", owner: true, actions: [] }),
        "/api/info": json({ actions: [], seq: 10 }),
        "/api/catalogue": json({ modules: entries }),
      },
      saw,
    ),
    importModule: async (url: string) => {
      const found = plugins[url.split("/")[2] ?? ""];
      if (found === undefined) throw new Error("cannot be imported");
      return { default: found };
    },
  } satisfies BootOptions;
}

/** Start the cockpit and draw it at an address. */
async function open(at: string, options: BootOptions): Promise<{ cockpit: Cockpit; container: Element }> {
  const cockpit = await bootCockpit({ history: createMemoryHistory({ initialEntries: [at] }), ...options });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  opened.push({ cockpit, root, container });
  await act(async () => {
    root.render(<CockpitApp cockpit={cockpit} />);
    await cockpit.router.load();
  });
  return { cockpit, container };
}

function Fine() {
  return <p>a page</p>;
}

test("a home session replaces only the sidebar and keeps the project filter", async () => {
  const plugins: Plugins = {
    alpha: definePlugin({
      id: "alpha",
      setup(ctx) {
        ctx.pages.add({ path: "/sessions/$sessionId", title: "Сессия", homePanel: "fit",
          component: ({ params }) => <p>Чат {params.sessionId}</p> });
        ctx.slots.register("home.main", { key: "runs", component: () =>
          <div data-test="tracks"><PageLink to="/sessions/s-1">Агент на дорожке</PageLink></div> });
        ctx.slots.register("home.tile", { key: "sessions", component: () =>
          <PageLink to="/sessions/s-2">Самостоятельная сессия</PageLink> });
      },
    }),
  };
  const { cockpit, container } = await open("/?project=%2Fwork%2Falpha", stubs(plugins, seen()));
  const tracks = container.querySelector('[data-test="tracks"]');
  const nav = container.querySelector("nav");
  const sidebar = container.querySelector("aside");
  expect(sidebar?.getAttribute("aria-label")).toBe("Сводка");
  const click = async (selector: string) => {
    const link = container.querySelector<HTMLElement>(selector);
    if (!link) throw new Error("Missing test element: " + selector);
    await act(async () => link.click());
  };
  await click('[data-test="tracks"] a');
  expect(cockpit.router.history.location.pathname).toBe("/");
  expect(new URLSearchParams(cockpit.router.history.location.search).get("project")).toBe("/work/alpha");
  expect(container.querySelector('[data-test="tracks"]')).toBe(tracks);
  expect(container.querySelector("nav")).toBe(nav);
  expect(container.querySelector("aside")).toBe(sidebar);
  expect(sidebar?.getAttribute("aria-label")).toBe("Сессия");
  expect(sidebar?.textContent).toContain("Чат s-1");
  expect(sidebar?.querySelector("div[hidden]")?.textContent).toContain("Самостоятельная сессия");
  await click("aside button.desk-disclose");
  expect(sidebar?.getAttribute("aria-label")).toBe("Сводка");
  await click('aside a[href="/sessions/s-2"]');
  expect(sidebar?.textContent).toContain("Чат s-2");
  await act(async () => cockpit.router.history.back());
  expect(sidebar?.getAttribute("aria-label")).toBe("Сводка");

  const direct = await open("/sessions/s-2", stubs(plugins, seen()));
  expect(direct.container.querySelector("aside")).toBeNull();
  expect(direct.container.textContent).toContain("Чат s-2");
});

test("the icon of a page is drawn beside its label in the navigation, and an icon that throws does not take the navigation down", async () => {
  const saw = seen();
  const plugins: Plugins = {
    alpha: definePlugin({
      id: "alpha",
      setup: (ctx) =>
        ctx.pages.add({ path: "/alpha", title: "Alpha", nav: { order: 1, icon: (props) => <svg data-icon="alpha" className={props.className} /> }, component: Fine }),
    }),
    beta: definePlugin({
      id: "beta",
      setup: (ctx) =>
        ctx.pages.add({
          path: "/beta",
          title: "Beta",
          nav: {
            order: 2,
            icon: () => {
              throw new Error("icon exploded");
            },
          },
          component: Fine,
        }),
    }),
  };
  const { cockpit, container } = await open("/", stubs(plugins, saw));
  const nav = container.querySelector("nav")!;
  const links = [...nav.querySelectorAll("a")].map((link) => link.textContent);
  expect(links).toEqual(["Пульт", "Alpha", "Beta", "Журнал"]);
  const alpha = nav.querySelector('a[href="/alpha"]')!;
  expect(alpha.querySelector('svg[data-icon="alpha"]')).not.toBeNull();
  // The failed icon is a fault of its module, the label stays a link.
  expect(nav.querySelector('a[href="/beta"]')?.textContent).toBe("Beta");
  expect(cockpit.faults.snapshot().map((fault) => [fault.plugin, fault.phase, fault.place])).toEqual([["beta", "render", "nav.icon"]]);
});

function stylesOf(document: Document): string[] {
  return [...document.querySelectorAll("link[rel=stylesheet]")].map((link) => link.getAttribute("href") ?? "");
}

test("only the modules that were accepted put a stylesheet on the page, in catalogue order", async () => {
  const saw = seen();
  const plugins: Plugins = {
    alpha: definePlugin({ id: "alpha", setup: (ctx) => ctx.pages.add({ path: "/alpha", title: "Alpha", component: Fine }) }),
    broken: definePlugin({
      id: "broken",
      setup: () => {
        throw new Error("setup failed");
      },
    }),
    beta: definePlugin({ id: "beta", setup: (ctx) => ctx.pages.add({ path: "/beta", title: "Beta", component: Fine }) }),
  };
  const entries = [
    module("alpha", undefined, ["/modules/alpha/a/style-0-aaa.css"]),
    module("broken", undefined, ["/modules/broken/a/style-0-bbb.css"]),
    module("beta", undefined, ["/modules/beta/a/style-0-ccc.css", "/modules/beta/a/style-1-ddd.css"]),
  ];
  const page = document.implementation.createHTMLDocument("niwa");
  await open("/", { ...stubs(plugins, saw, entries), document: page });
  expect(stylesOf(page)).toEqual(["/modules/alpha/a/style-0-aaa.css", "/modules/beta/a/style-0-ccc.css", "/modules/beta/a/style-1-ddd.css"]);
});

test("a start that fails after the record feed was opened closes the feed", async () => {
  const saw = seen();
  const plugins: Plugins = {
    alpha: definePlugin({ id: "alpha", setup: (ctx) => ctx.pages.add({ path: "/alpha", title: "Alpha", component: Fine }) }),
  };
  const page = document.implementation.createHTMLDocument("niwa");
  page.head.append = () => {
    throw new Error("the page cannot take a stylesheet");
  };
  await expect(bootCockpit({ ...stubs(plugins, saw, [module("alpha", undefined, ["/modules/alpha/a/style-0-aaa.css"])]), document: page })).rejects.toThrow(
    "the page cannot take a stylesheet",
  );
  expect(saw.feedsOpened).toBe(1);
  // The feed is closed by aborting its request: give the abort a turn to reach the stub.
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(saw.feedsClosed).toBe(1);
});

test("a module that asks for the home page is reported, and the cockpit still opens with the home page and the other pages", async () => {
  const saw = seen();
  const plugins: Plugins = {
    greedy: definePlugin({ id: "greedy", setup: (ctx) => ctx.pages.add({ path: "/", title: "Mine", component: () => <p>greedy</p> }) }),
    fine: definePlugin({ id: "fine", setup: (ctx) => ctx.pages.add({ path: "/fine", title: "Fine", nav: {}, component: Fine }) }),
  };
  const home = await open("/", stubs(plugins, saw));
  expect(home.container.querySelector('[data-slot="home"]')).not.toBeNull();
  expect([...home.container.querySelectorAll("p")].map((p) => p.textContent)).not.toContain("greedy");
  expect(home.cockpit.faults.snapshot().map((fault) => [fault.plugin, fault.phase, fault.place])).toEqual([["greedy", "register", "/"]]);
  const page = await open("/fine", stubs(plugins, saw));
  expect(page.container.textContent).toContain("a page");
});

function demo(seq: number, type: string, data: unknown = {}) {
  return { id: `r${String(seq)}`, seq, stream: "main", type, schema: 1, data, actor: { kind: "host" }, cause: null, root: `r${String(seq)}`, at: 1_700_000_000_000 + seq };
}

test("the journal is a page of the frame: each record is drawn by the view its type was given, and by a plain row when none was", async () => {
  const saw = seen();
  const plugins: Plugins = {
    views: definePlugin({
      id: "views",
      setup: (ctx) => ctx.slots.register("record.view", { key: "demo.seen", component: ({ record }) => <p data-view="demo.seen">seen at {record.seq}</p> }),
    }),
  };
  const { container } = await open("/journal", stubs(plugins, saw));
  expect(container.querySelector('[data-slot="journal"]')).not.toBeNull();
  expect(container.querySelector("nav")?.textContent).toContain("Журнал");
  await act(async () => {
    saw.push?.(demo(11, "demo.seen"));
    saw.push?.(demo(12, "demo.other", { note: "plain" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  const rows = [...container.querySelectorAll('[data-slot="journal"] .journal-list > li')];
  expect(rows).toHaveLength(2);
  expect(rows[0]?.querySelector("button")?.textContent).toContain("#12demo.otherplain");
  expect(rows[0]?.querySelector("button time")?.dateTime).toBe("2023-11-14T22:13:20.012Z");
  expect(rows[0]?.textContent).not.toContain('{"note":');
  expect(rows[1]?.textContent).toBe("seen at 11");
  expect(container.querySelector('[data-view="demo.seen"]')).not.toBeNull();
});

test("the journal filters by author, family, time and nested record data", async () => {
  const saw = seen();
  const { container } = await open("/journal", stubs({}, saw));
  await act(async () => {
    saw.push?.({ ...demo(11, "timer.fired", { timer: "daily" }), at: 1_700_000_000_000 - 7_200_000 });
    saw.push?.({ ...demo(12, "workflow.run.started", { label: "Release smoke", args: { tag: "blue-orbit" } }), actor: { kind: "client", id: "dispatch" } });
    saw.push?.({ ...demo(13, "workflow.run.finished", { run: "run-000010" }), actor: { kind: "client", id: "dispatch" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  const rows = () => [...container.querySelectorAll('[data-slot="record"]')].map((row) => row.textContent);
  expect(rows()).toHaveLength(3);
  expect(container.textContent).toContain("Последние 500 записей");
  const author = container.querySelectorAll("select")[1]!;
  await act(async () => {
    author.value = "dispatch";
    author.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(rows()).toHaveLength(2);
  const input = container.querySelector('input[type="search"]') as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, " BLUE-orbit ");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(rows()).toHaveLength(1);
  expect(rows()[0]).toContain("Release smoke");

  const reset = () => [...container.querySelectorAll("button")].find((button) => button.textContent === "Сбросить фильтры");
  await act(async () => reset()!.click());
  const overview = container.querySelector(".journal-overview") as HTMLDetailsElement;
  overview.open = true;
  const timer = [...overview.querySelectorAll("button")].find((button) => button.textContent === "Таймеры1")!;
  await act(async () => timer.click());
  expect(timer.getAttribute("aria-pressed")).toBe("true");
  expect(rows()).toHaveLength(1);
  expect(rows()[0]).toContain("daily");
  await act(async () => reset()!.click());
  const oldHour = [...overview.querySelectorAll("button")].filter((button) => button.querySelector("time")).at(-1)!;
  await act(async () => oldHour.click());
  expect(oldHour.getAttribute("aria-pressed")).toBe("true");
  expect(rows()).toHaveLength(1);
  expect(rows()[0]).toContain("daily");
});

test("grouped pages, legacy modules and live shortcuts share one navigation", async () => {
  const pages = definePlugin({
    id: "pages",
    setup(ctx) {
      ctx.pages.add({ path: "/legacy", title: "Legacy", nav: {}, component: Fine });
      ctx.pages.add({ path: "/apps/$id", title: "Detail", component: Fine });
      ctx.pages.add({ path: "/apps", title: "Apps", component: Fine, nav: {
        group: "workspace",
        shortcuts: function Pins({ onChange }) {
          useEffect(() => onChange([
            { path: "/apps/notes", label: "Notes" },
            { path: "/apps/notes", label: "Duplicate" },
            { path: "/journal", label: "Other section" },
            { path: "/apps/no-title", label: " " },
          ]), [onChange]);
          return null;
        },
      } });
    },
  });
  const { container } = await open("/apps/notes", stubs({ pages }, seen()));
  const nav = container.querySelector("nav")!;
  expect(container.querySelectorAll("nav")).toHaveLength(1);
  expect(nav.querySelector('section[aria-label="Расширения"] a')?.textContent).toBe("Legacy");
  expect(nav.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
  expect(nav.querySelector('[aria-current="page"]')?.textContent).toBe("Notes");
  expect([...nav.querySelectorAll("a")].map(link => link.textContent)).toEqual(["Пульт", "Apps", "Notes", "Legacy", "Журнал"]);
});
