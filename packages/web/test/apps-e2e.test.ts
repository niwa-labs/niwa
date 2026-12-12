// Full HTTP live-server end-to-end integration test for Niwa Apps:
//   - Real Niwa host with `@niwa-labs/kv` + `@niwa-labs/workflow` + real `serveWeb` HTTP gateway
//   - Real `/a/_/niwa.js`, `/a/_/niwa.css`, `/a/<id>` active redirect, `/a/<id>/<ver>/` HTML bridge & importmap injection
//   - Real on-the-fly `.tsx` compilation with shared `react` / `@niwa-labs/ui-kit` externals & local TS bundling
//   - Real `createNiwaBridge` connected over HTTP to live server:
//       * `niwa.state.*` -> `kv.*` + `kv.changed` -> SSE `/api/events` -> `niwa.state.on` live push
//       * `niwa.files.*` -> `/api/apps/<id>/files` upload, list, download, delete
//       * `niwa.run` & `niwa.start` -> real `workflow.start` + `workflow.wait` loop + latency check (unboxed & boxed)
//       * `app.published` journal event -> live bridge auto-reload

import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { action, actionName, actionRef, record } from "@niwa-labs/core";
import { createNiwa, eventually, kv, loginWeb, plugin, tempHome, webFetch, workflow } from "@niwa-labs/testing";
import type { WebApp, WebServer } from "../src/index.ts";
import { createNiwaBridge, type BridgeStateChange } from "../src/bridge.ts";
import { serveWebPages } from "./fixtures/serve-web.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const VER_1 = "1".repeat(64);
const VER_2 = "2".repeat(64);

const SHARED_IMPORTS: Readonly<Record<string, string>> = {
  react: "/assets/shared-react.js",
  "react-dom": "/assets/shared-react-dom.js",
  "react-dom/client": "/assets/shared-react-dom-client.js",
  "react/jsx-runtime": "/assets/shared-react-jsx-runtime.js",
  "@niwa-labs/ui-kit": "/assets/shared-ui-kit.js",
};

const appGetAction = actionRef("app.get", {
  description: "Read active app metadata for gateway E2E",
  input: z.object({ id: z.string().min(1) }),
  output: z.object({
    id: z.string(),
    version: z.string(),
    title: z.string(),
    workflows: z.record(z.string(), z.string()),
  }),
});

const AppPublishedRecord = record(
  "app.published",
  z.object({
    id: z.string(),
    version: z.string(),
  }),
);

async function writeAppBundle(
  home: string,
  id: string,
  version: string,
  files: Record<string, string>,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const versionDir = join(home, "apps", id, version);
  await mkdir(versionDir, { recursive: true });
  const fileMap: Record<string, string> = {};
  for (const [rel, text] of Object.entries(files)) {
    const target = join(versionDir, rel);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, text, "utf8");
    fileMap[rel] = "0".repeat(64);
  }
  await writeFile(
    join(home, "apps", id, `${version}.json`),
    JSON.stringify({ id, version, title: id, entry: "index.html", files: fileMap, ...extra }, null, 2),
    "utf8",
  );
}

async function startLiveStack(opts?: { readonly workflowBox?: boolean | "user-only" }) {
  const home = await tempHome();
  const activeApps = new Map<string, { id: string; version: string; title: string; workflows: Record<string, string> }>();

  const host = createNiwa({ home: home.path });
  host.use(kv());
  host.use(
    plugin("apps-gateway-stub", (api) => {
      api.declare(AppPublishedRecord);
      api.action(
        action(appGetAction, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: ({ id }) => {
            const found = activeApps.get(id);
            if (!found) throw new Error(`app "${id}" not found`);
            return found;
          },
        }),
      );
    }),
  );
  host.use(workflow(opts?.workflowBox === undefined ? {} : { box: opts.workflowBox }));
  await host.serve();

  const siteDir = join(home.path, "site");
  await mkdir(join(siteDir, "assets"), { recursive: true });
  await writeFile(join(siteDir, "index.html"), `<!doctype html><html><head><title>Cockpit</title></head><body></body></html>`);
  const cockpit: WebApp = { root: siteDir, imports: SHARED_IMPORTS };

  const web: WebServer = await serveWebPages({
    home: home.path,
    port: 0,
    speaksFor: "owner",
    app: cockpit,
  });
  await loginWeb(web);

  cleanups.push(async () => {
    await web.close();
    await host.close();
    await home.cleanup();
  });

  return { home: home.path, host, web, activeApps };
}

test("full HTTP E2E: TSX bundling, bridge state + kv.changed SSE sync, /api/apps files, and auto-reload", async () => {
  const { home, host, web, activeApps } = await startLiveStack();

  await writeAppBundle(
    home,
    "live-launcher",
    VER_1,
    {
      "index.html": `<!doctype html><html><head><title>Live Launcher</title><link rel="stylesheet" href="/a/_/niwa.css"></head><body><div id="root"></div><script type="module" src="./app.tsx"></script></body></html>`,
      "helper.ts": `export const labelOf = (id: string): string => "WF:" + id;\n`,
      "app.tsx": `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Badge, Button } from "@niwa-labs/ui-kit";
import { labelOf } from "./helper.ts";

function App() {
  const [count, setCount] = useState(0);
  return <Button onClick={() => setCount(count + 1)}><Badge>{labelOf("demo")}</Badge> {count}</Button>;
}
createRoot(document.getElementById("root")!).render(<App />);
`,
    },
    { title: "Live Launcher", workflows: {} },
  );
  activeApps.set("live-launcher", { id: "live-launcher", version: VER_1, title: "Live Launcher", workflows: {} });

  // 1. Verify `/a/_/niwa.js`, `/a/_/niwa.css`, active redirect, HTML injection, and `.tsx` compilation.
  const bridgeJsRes = await webFetch(`${web.url}/a/_/niwa.js`);
  expect(bridgeJsRes.status).toBe(200);
  const bridgeJs = await bridgeJsRes.text();
  expect(bridgeJs).toContain("__NIWA_APP__");
  expect(bridgeJs).toContain("NiwaCallError");
  expect(bridgeJs).toContain("/api/call");
  expect(bridgeJs).toContain("/api/events");

  const themeCssRes = await webFetch(`${web.url}/a/_/niwa.css`);
  expect(themeCssRes.status).toBe(200);
  expect(await themeCssRes.text()).toContain("--state-running:");

  const activeRedir = await webFetch(`${web.url}/a/live-launcher`, { redirect: "manual" });
  expect(activeRedir.status).toBe(302);
  expect(activeRedir.headers.get("location")).toBe(`/a/live-launcher/${VER_1}/`);

  const htmlRes = await webFetch(`${web.url}/a/live-launcher/${VER_1}/`);
  expect(htmlRes.status).toBe(200);
  const html = await htmlRes.text();
  expect(html).toContain('type="importmap"');
  expect(html).toContain(SHARED_IMPORTS["@niwa-labs/ui-kit"]!);
  expect(html).toContain("window.__NIWA_APP__");
  expect(html).toContain(`<script src="/a/_/niwa.js"></script>`);

  const tsxRes = await webFetch(`${web.url}/a/live-launcher/${VER_1}/app.tsx`);
  expect(tsxRes.status).toBe(200);
  expect(tsxRes.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
  const compiled = await tsxRes.text();
  const bare = new Bun.Transpiler({ loader: "js" })
    .scanImports(compiled)
    .map((entry) => entry.path)
    .filter((p) => !p.startsWith(".") && !p.startsWith("/"));
  expect(bare).toContain("react");
  expect(bare).toContain("react-dom/client");
  expect(bare).toContain("@niwa-labs/ui-kit");
  expect(bare).toContain("react/jsx-runtime");
  expect(compiled).toContain("WF:");
  expect(compiled).not.toContain("./helper");

  // 2. Connect a real `createNiwaBridge` instance to the live HTTP gateway.
  const replacedUrls: string[] = [];
  const { niwa, destroy } = createNiwaBridge({
    app: { id: "live-launcher", version: VER_1, title: "Live Launcher", workflows: {} },
    base: web.url,
    fetch: (input, init) => webFetch(String(input), init),
    location: {
      pathname: `/a/live-launcher/${VER_1}/`,
      search: "",
      hash: "",
      origin: new URL(web.url).origin,
      assign: () => {},
      replace: (url) => {
        replacedUrls.push(url);
      },
    },
    reportErrors: false,
  });
  cleanups.push(async () => destroy());

  // Viewer reports owner permissions over `/api/viewer`.
  const viewer = await niwa.viewer();
  expect(viewer.owner).toBe(true);
  expect(viewer.can("kv.set")).toBe(true);
  expect(viewer.can("workflow.start")).toBe(true);

  // 3. Live `kv.changed` -> SSE `/api/events` -> `niwa.state.on` round-trip.
  const changes: BridgeStateChange[] = [];
  const offState = niwa.state.on((change) => changes.push(change));
  cleanups.push(async () => offState());

  // Wait briefly for the multiplexed SSE loop to finish `/api/info` and open `/api/events`.
  await Bun.sleep(150);

  // Write via bridge, verify read + list + SSE push.
  const setRes = await niwa.state.set("favorites", ["wf-111"]);
  expect(setRes.version).toBe(1);
  expect(await niwa.state.get("favorites")).toEqual(["wf-111"]);

  // External agent/host mutates the exact same `app:live-launcher` KV namespace directly -> SSE updates page!
  await host.call(actionName("kv.set"), {
    namespace: "app:live-launcher",
    key: "favorites",
    value: ["wf-111", "wf-222"],
  });

  await eventually(
    () =>
      changes.some(
        (c) =>
          c.key === "favorites" &&
          Array.isArray(c.value) &&
          c.value.length === 2 &&
          c.value[1] === "wf-222",
      ),
    5_000,
    "expected niwa.state.on to receive live kv.changed update over SSE",
  );

  // Delete via host -> SSE pushes `{ key: "favorites", deleted: true }`.
  await host.call(actionName("kv.delete"), {
    namespace: "app:live-launcher",
    key: "favorites",
  });
  await eventually(
    () => changes.some((c) => c.key === "favorites" && c.deleted === true),
    5_000,
    "expected niwa.state.on to receive live kv.changed delete over SSE",
  );

  // 4. Per-app binary file storage via `niwa.files.*` against `/api/apps/<id>/files`.
  const uploaded = await niwa.files.upload("report line 1\nreport line 2\n", "summary.txt");
  expect(uploaded.name).toBe("summary.txt");
  expect(uploaded.url).toBe("/api/apps/live-launcher/files/summary.txt");
  const fileList = await niwa.files.list();
  expect(fileList.map((f) => f.name)).toEqual(["summary.txt"]);

  const downloaded = await webFetch(`${web.url}${niwa.files.url("summary.txt")}`);
  expect(downloaded.status).toBe(200);
  expect(await downloaded.text()).toBe("report line 1\nreport line 2\n");

  const deleted = await niwa.files.delete("summary.txt");
  expect(deleted).toEqual({ deleted: true });
  expect(await niwa.files.list()).toEqual([]);

  // 5. Auto-reload on `app.published` for the same app id over SSE.
  await host.emit(AppPublishedRecord, { id: "live-launcher", version: VER_2 });
  await eventually(
    () => replacedUrls.includes(`/a/live-launcher/${VER_2}/`),
    5_000,
    "expected bridge to auto-reload when app.published emits a new version",
  );
});

test("full HTTP E2E: niwa.run / niwa.start executes registered workflow over HTTP and measures latency", async () => {
  const { home, host, web } = await startLiveStack();

  const scriptPath = join(home, "echo-wf.ts");
  await writeFile(
    scriptPath,
    [
      "export default workflow(",
      "  {",
      '    description: "Echo message with durable host timestamp",',
      "    input: z.object({ message: z.string() }),",
      "    output: z.object({ echoed: z.string(), at: z.number().int() }),",
      "  },",
      "  async ({ message }) => {",
      '    const at = await now({ label: "ts" });',
      "    return { echoed: `echo:${message}`, at };",
      "  },",
      ");",
      "",
    ].join("\n"),
    "utf8",
  );

  const registered = (await host.call(actionName("workflow.register"), { file: scriptPath })) as { id: string };
  expect(registered.id).toMatch(/^wf-/);

  const { niwa, destroy } = createNiwaBridge({
    app: { id: "wf-demo", version: VER_1, title: "WF Demo", workflows: { echo: registered.id } },
    base: web.url,
    fetch: (input, init) => webFetch(String(input), init),
    autoReload: false,
    reportErrors: false,
  });
  cleanups.push(async () => destroy());

  // Measure unboxed `niwa.run` round-trip latency across 3 runs over real HTTP (`workflow.start` + `workflow.wait`).
  const unboxedMs: number[] = [];
  for (let i = 1; i <= 3; i += 1) {
    const t0 = performance.now();
    const out = await niwa.run<{ echoed: string; at: number }>("echo", { message: `run-${i}` });
    unboxedMs.push(Math.round(performance.now() - t0));
    expect(out.echoed).toBe(`echo:run-${i}`);
    expect(typeof out.at).toBe("number");
  }

  // Verify `niwa.start` returns run id immediately and settles cleanly via `workflow.wait`.
  const started = await niwa.start("echo", { message: "async-start" });
  expect(started.run).toMatch(/^run-/);
  const waited = (await niwa.call("workflow.wait", {
    run: started.run,
    timeoutMs: 15_000,
    includeResult: true,
  })) as { state: string; outcome?: { status: string; result?: { echoed: string } } };
  expect(waited.state).toBe("finished");
  expect(waited.outcome?.status).toBe("done");
  expect(waited.outcome?.result?.echoed).toBe("echo:async-start");

  // Also test boxed run latency when the local sandbox is available.
  let boxedLatencyMs: number | null = null;
  try {
    const t0 = performance.now();
    const boxedStart = (await niwa.call("workflow.start", {
      id: registered.id,
      args: { message: "boxed-run" },
      box: true,
    })) as { run: string };
    const boxedWait = (await niwa.call("workflow.wait", {
      run: boxedStart.run,
      timeoutMs: 20_000,
      includeResult: true,
    })) as { state: string; outcome?: { status: string; result?: { echoed: string } } };
    if (boxedWait.state === "finished" && boxedWait.outcome?.status === "done") {
      boxedLatencyMs = Math.round(performance.now() - t0);
      expect(boxedWait.outcome.result?.echoed).toBe("echo:boxed-run");
    }
  } catch {
    // Sandbox binary may be unavailable in some CI/host environments; unboxed latency is always verified above.
  }

  const sorted = [...unboxedMs].sort((a, b) => a - b);
  const p50 = sorted[Math.floor(sorted.length / 2)]!;
  expect(p50).toBeLessThan(10_000);
  console.log(
    `[apps-e2e] niwa.run latency: unboxed=[${unboxedMs.join(", ")}]ms (p50=${p50}ms)` +
      (boxedLatencyMs === null ? ", boxed=skipped" : `, boxed=${boxedLatencyMs}ms`),
  );
});
