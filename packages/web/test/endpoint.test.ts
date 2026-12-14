// Active web endpoint discovery (`<home>/run/web.json` mode 0600, ZERO login secrets, cleanup on close),
// `web.endpoint` snapshot read action, `/api/surface/*` HTTP endpoints, and `/api/live` SSE channel.

import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";

import { formatTarget, surfaces, target } from "@niwa-labs/surface";
import { createNiwa, loginWeb, plugin, tempHome, webFetch } from "@niwa-labs/testing";

import {
  createWebEndpointAction,
  readWebEndpoint,
  resolveTargetWebPath,
  webEndpoint,
  webEndpointFilePath,
  writeWebEndpoint,
} from "../src/index.ts";
import { serveWebPages } from "./fixtures/serve-web.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("<home>/run/web.json is written with mode 0600, excludes login secrets, and is cleaned up on close", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  host.use(
    plugin("web-endpoint-test", (api) => {
      api.action(createWebEndpointAction(() => home.path));
    }),
    surfaces(),
  );
  await host.serve();
  cleanups.push(async () => {
    await host.close();
    await home.cleanup();
  });

  // Before web server starts, web.endpoint reports unavailable.
  const before = await host.call(webEndpoint, {});
  expect(before.available).toBe(false);

  const web = await serveWebPages({ home: home.path, port: 0, speaksFor: "owner" });
  let closed = false;
  cleanups.push(async () => {
    if (!closed) await web.close();
  });

  const file = webEndpointFilePath(home.path);
  expect(existsSync(file)).toBe(true);
  const mode = statSync(file).mode & 0o777;
  expect(mode).toBe(0o600);

  const rawText = readFileSync(file, "utf8");
  const parsed = JSON.parse(rawText) as Record<string, unknown>;
  expect(parsed.origin).toBe(web.url);
  expect(parsed.path).toBe("/");
  expect(parsed.pid).toBe(process.pid);
  expect(typeof parsed.startedAt).toBe("number");
  // NEVER write loginUrl or one-time secret to <home>/run/web.json!
  const loginSecret = new URL(web.loginUrl).searchParams.get("secret") ?? "";
  expect(loginSecret.length).toBeGreaterThan(10);
  expect(rawText).not.toContain(loginSecret);
  expect(rawText).not.toContain("loginUrl");
  expect(rawText).not.toContain("/login");

  // `web.endpoint` resolves canonical targets into safe web URLs without exposing secrets.
  const homeEp = await host.call(webEndpoint, {});
  expect(homeEp).toMatchObject({ available: true, origin: web.url, path: "/", url: `${web.url}/` });

  const digest = "a".repeat(64);
  const appEp = await host.call(webEndpoint, { target: formatTarget(target.app("board", { digest })) });
  expect(appEp).toMatchObject({
    available: true,
    origin: web.url,
    path: `/a/board/${digest}/`,
    url: `${web.url}/a/board/${digest}/`,
  });

  const paneEp = await host.call(webEndpoint, { target: formatTarget(target.entity("run", "run-42")), pane: true });
  expect(paneEp).toMatchObject({
    available: true,
    origin: web.url,
    path: "/?target=niwa%3A%2F%2Fentity%2Frun%2Frun-42&mode=pane",
    url: `${web.url}/?target=niwa%3A%2F%2Fentity%2Frun%2Frun-42&mode=pane`,
  });

  // Closing the web server removes `<home>/run/web.json`.
  await web.close();
  closed = true;
  expect(existsSync(file)).toBe(false);
  expect(readWebEndpoint(home.path)).toBeNull();
  expect((await host.call(webEndpoint, {})).available).toBe(false);
});

test("readWebEndpoint ignores stale files whose PID is no longer alive", async () => {
  const home = await tempHome();
  cleanups.push(() => home.cleanup());

  await writeWebEndpoint(home.path, {
    origin: "http://127.0.0.1:41999",
    path: "/",
    pid: 999_999_999,
    startedAt: Date.now(),
  });
  expect(existsSync(webEndpointFilePath(home.path))).toBe(true);
  expect(readWebEndpoint(home.path)).toBeNull();
});

test("resolveTargetWebPath handles canonical niwa:// targets and rejects unsafe schemes", () => {
  expect(resolveTargetWebPath("/", undefined)).toBe("/");
  expect(resolveTargetWebPath("/", formatTarget(target.view("inbox")))).toBe("/inbox");
  expect(resolveTargetWebPath("/", formatTarget(target.view("home")), true)).toBe("/?mode=pane");
  expect(resolveTargetWebPath("/", formatTarget(target.app("demo")))).toBe("/a/demo/");
  expect(resolveTargetWebPath("/", formatTarget(target.entity("session", "s-9")))).toBe(
    "/?target=niwa%3A%2F%2Fentity%2Fsession%2Fs-9",
  );
  expect(resolveTargetWebPath("/", formatTarget(target.screen("apps.gallery")))).toBe(
    "/?target=niwa%3A%2F%2Fscreen%2Fapps.gallery",
  );
  expect(() => resolveTargetWebPath("/", "javascript:alert(1)")).toThrow();
  expect(() => resolveTargetWebPath("/", "https://evil.example/phish")).toThrow();
});

test("HTTP surface routes (/api/surface/read, resolve, catalog, explain) and /api/live SSE work cleanly", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  host.use(surfaces());
  await host.serve();
  const web = await serveWebPages({ home: home.path, port: 0, speaksFor: "owner" });
  await loginWeb(web);
  cleanups.push(async () => {
    await web.close();
    await host.close();
    await home.cleanup();
  });

  // Unauthenticated access denied.
  expect((await fetch(`${web.url}/api/surface/catalog`)).status).toBe(401);
  expect((await fetch(`${web.url}/api/live`)).status).toBe(401);

  const catalogRes = await webFetch(`${web.url}/api/surface/catalog`);
  expect(catalogRes.status).toBe(200);
  const catalog = (await catalogRes.json()) as { views: string[]; slices: unknown[] };
  expect(catalog.views).toContain("home");
  expect(catalog.views).toContain("line");

  const readRes = await webFetch(`${web.url}/api/surface/read`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ view: "home", audience: "owner" }),
  });
  expect(readRes.status).toBe(200);
  const readBody = (await readRes.json()) as { state: string; value?: { view: string; sections: unknown[] } };
  expect(readBody.state).toBe("ok");
  expect(readBody.value?.view).toBe("home");
  expect(Array.isArray(readBody.value?.sections)).toBe(true);

  const resolveRes = await webFetch(
    `${web.url}/api/surface/resolve?target=${encodeURIComponent(formatTarget(target.view("home")))}`,
  );
  expect(resolveRes.status).toBe(200);
  const resolved = (await resolveRes.json()) as { canonical: string; found: boolean };
  expect(resolved.canonical).toBe("niwa://view/home");

  const explainRes = await webFetch(`${web.url}/api/surface/explain?view=home`);
  expect(explainRes.status).toBe(200);
  const explained = (await explainRes.json()) as { view: string };
  expect(explained.view).toBe("home");

  // /api/live SSE streams connected handshake and rejects >32 topics.
  const tooManyTopics = Array.from({ length: 33 }, (_, i) => `t${i}`).join(",");
  expect((await webFetch(`${web.url}/api/live?topics=${encodeURIComponent(tooManyTopics)}`)).status).toBe(400);

  const controller = new AbortController();
  const liveRes = await webFetch(`${web.url}/api/live?topics=apps.rows`, { signal: controller.signal });
  expect(liveRes.status).toBe(200);
  expect(liveRes.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
  const reader = liveRes.body!.getReader();
  const firstChunk = await reader.read();
  const firstText = new TextDecoder().decode(firstChunk.value);
  expect(firstText).toContain("event: ready");
  expect(firstText).toContain('"apps.rows"');
  controller.abort();
  await reader.cancel().catch(() => undefined);
});
