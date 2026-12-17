// Embeddable `createWebHandler(options)` with URL `basePath`, reverse-proxy `publicOrigin` CSRF
// verification, external per-request authentication, scoped `NiwaApi`, and multi-user AppBroker isolation.

import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { action } from "@niwa-labs/core";
import { connect, readOwnerToken, type NiwaApi } from "@niwa-labs/client";
import { defineUiModule, surfaces, UI_MODULE } from "@niwa-labs/surface";
import { createNiwa, kv, plugin, tempHome } from "@niwa-labs/testing";

import {
  createWebHandler,
  normalizeBasePath,
  type WebApp,
  type WebAuthOutcome,
  type WebHandler,
} from "../src/index.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const IMPORTS = {
  react: "/assets/react-abc.js",
  "react/jsx-runtime": "/assets/jsx-abc.js",
  "@niwa-labs/ui": "/assets/ui-abc.js",
};

const sha = (text: string): string => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;

interface TestWorld {
  readonly home: string;
  readonly api: NiwaApi;
  readonly app: WebApp;
  readonly appVersion: string;
  readonly aliceApi: NiwaApi;
  readonly bobApi: NiwaApi;
  readonly apiCallLog: Array<{ readonly who: string; readonly action: string }>;
}

function wrapApiForTracking(baseApi: NiwaApi, who: string, log: Array<{ readonly who: string; readonly action: string }>): NiwaApi {
  return {
    ...baseApi,
    call: ((actionName: Parameters<NiwaApi["call"]>[0], input?: unknown, options?: Parameters<NiwaApi["call"]>[2]) => {
      log.push({ who, action: String(actionName) });
      return baseApi.call(actionName, input, options);
    }) as NiwaApi["call"],
  };
}

async function setupWorld(): Promise<TestWorld> {
  const home = await tempHome();
  const siteDir = join(home.path, "site");
  await mkdir(join(siteDir, "assets"), { recursive: true });
  await writeFile(
    join(siteDir, "index.html"),
    `<!doctype html><html><head><meta charset="utf-8"><script src="/assets/no-eval.js"></script><link rel="stylesheet" href="/assets/app.css"><script type="module" src="/assets/app.js"></script></head><body><div id="root"></div></body></html>`,
  );
  await writeFile(join(siteDir, "assets", "no-eval.js"), `globalThis.__zod_globalConfig = { jitless: true };`);
  await writeFile(join(siteDir, "assets", "app.js"), `console.log("cockpit-basepath");`);
  await writeFile(join(siteDir, "assets", "app.css"), `body{background:url(/assets/bg.png)}`);
  await writeFile(join(siteDir, "assets", "fonts.css"), `@font-face{src:url(/assets/golos.woff2)}`);

  const moduleDir = join(home.path, "module");
  await mkdir(moduleDir, { recursive: true });
  await writeFile(
    join(moduleDir, "bundle.js"),
    `export default { id: "demo", screens: { "demo.home": () => null } };\n`,
  );
  await writeFile(join(moduleDir, "demo.css"), `.demo { color: teal }`);

  const appVersion = createHash("sha256").update("counter-v1").digest("hex");
  const versionDir = join(home.path, "apps", "counter", appVersion);
  await mkdir(join(versionDir, "_built"), { recursive: true });
  await writeFile(
    join(versionDir, "_built", "document.html"),
    `<!doctype html><html><head><title>Counter</title></head><body><button id="b">0</button><script type="module">console.log("counter");</script></body></html>`,
  );
  await writeFile(
    join(home.path, "apps", "counter", `${appVersion}.json`),
    JSON.stringify({
      id: "counter",
      version: appVersion,
      entry: "index.html",
      builtEntry: "_built/document.html",
      title: "Counter App",
      createdAt: Date.now(),
    }),
  );

  const host = createNiwa({ home: home.path });
  host.use(
    kv(),
    plugin("test-plug", (api) => {
      api.offer(
        UI_MODULE,
        defineUiModule({
          id: "demo",
          entry: join(moduleDir, "bundle.js"),
          styles: [join(moduleDir, "demo.css")],
          screens: [{ id: "demo.home", title: "Demo", params: z.object({}), layouts: ["full"], commands: [] }],
        }),
      );
      api.action(
        action("demo.echo", {
          description: "Echo input",
          input: z.object({ text: z.string() }),
          output: z.object({ echoed: z.string() }),
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: ({ text }) => ({ echoed: text }),
        }),
      );
      api.action(
        action("app.get", {
          description: "Stub app.get",
          input: z.object({ id: z.string(), versions: z.boolean().optional(), versionLimit: z.number().optional() }),
          output: z.any(),
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: ({ id }) => {
            if (id !== "counter") throw new Error(`unknown app ${id}`);
            return {
              id: "counter",
              version: appVersion,
              head: appVersion,
              generation: 1,
              title: "Counter App",
              removed: false,
              versions: [{ version: appVersion, active: true, approvalStatus: "approved" }],
              policy: {
                fullAccessPlugins: [],
                approvedActions: ["demo.echo"],
                capabilities: { state: true, files: true, workflows: false, sessions: false, requests: false },
                workflowBindings: {},
                approvalStatus: "approved",
                external: [],
              },
            };
          },
        }),
      );
    }),
    surfaces(),
  );
  await host.serve();

  const api = await connect({ home: home.path, id: "embed-owner", token: () => readOwnerToken(home.path) });
  const apiCallLog: Array<{ readonly who: string; readonly action: string }> = [];
  const aliceApi = wrapApiForTracking(api, "alice", apiCallLog);
  const bobApi = wrapApiForTracking(api, "bob", apiCallLog);

  const app: WebApp = {
    root: siteDir,
    imports: IMPORTS,
    fontStylesheet: "/assets/fonts.css",
  };

  cleanups.push(async () => {
    await api.close();
    await host.close();
    await home.cleanup();
  });

  return { home: home.path, api, app, appVersion, aliceApi, bobApi, apiCallLog };
}

test("normalizeBasePath normalizes empty, root, and prefixed paths consistently", () => {
  expect(normalizeBasePath(undefined)).toBe("");
  expect(normalizeBasePath("")).toBe("");
  expect(normalizeBasePath("/")).toBe("");
  expect(normalizeBasePath("///")).toBe("");
  expect(normalizeBasePath("/niwa")).toBe("/niwa");
  expect(normalizeBasePath("/niwa/")).toBe("/niwa");
  expect(normalizeBasePath("niwa")).toBe("/niwa");
  expect(normalizeBasePath("/sub/path/")).toBe("/sub/path");
});

test("createWebHandler mounts full Niwa Web surface under basePath with publicOrigin CSRF and multi-user isolation", async () => {
  const world = await setupWorld();
  const authCalls: string[] = [];
  let narrowAlice = false;

  const handler: WebHandler = createWebHandler({
    home: world.home,
    api: world.api,
    app: world.app,
    basePath: "/niwa/",
    publicOrigin: "https://example.com",
    speaksFor: "owner",
    authenticate(request, innerPath): WebAuthOutcome {
      authCalls.push(innerPath);
      const user = request.headers.get("x-test-user");
      if (user === "alice") {
        return {
          ok: true,
          viewer: { id: "user-alice", kind: "client", owner: true, actions: narrowAlice ? ["demo.echo"] : ["demo.echo", "kv.get", "kv.set"] },
          api: world.aliceApi,
        };
      }
      if (user === "bob") {
        return {
          ok: true,
          viewer: { id: "user-bob", kind: "client", owner: false, actions: ["demo.echo", "app.get"] },
          api: world.bobApi,
        };
      }
      if (user === "unscoped") {
        return { ok: true, viewer: { id: "unscoped", kind: "client", owner: false, actions: ["app.get"] } };
      }
      if (request.headers.get("x-test-redirect") === "1") {
        return {
          ok: false,
          response: new Response(null, { status: 302, headers: { location: "/login" } }),
        };
      }
      return { ok: false, response: new Response("unauthorized", { status: 401 }) };
    },
  });
  cleanups.push(() => handler.close());

  expect(handler.basePath).toBe("/niwa");

  // 1. Bare /niwa redirects to /niwa/ preserving query string; outside prefix returns 404 without calling authenticate.
  const redir = await handler.fetch(new Request("http://niwa:8787/niwa?tab=work"));
  expect(redir.status).toBe(302);
  expect(redir.headers.get("location")).toBe("/niwa/?tab=work");

  const outside = await handler.fetch(new Request("http://niwa:8787/other"));
  expect(outside.status).toBe(404);
  const similarPrefix = await handler.fetch(new Request("http://niwa:8787/niwa-other/"));
  expect(similarPrefix.status).toBe(404);
  expect(authCalls).toEqual([]);

  // 2. Unauthenticated requests return authenticate's failure response (401 or 302).
  const unauth401 = await handler.fetch(new Request("http://niwa:8787/niwa/"));
  expect(unauth401.status).toBe(401);
  const unauth302 = await handler.fetch(
    new Request("http://niwa:8787/niwa/", { headers: { "x-test-redirect": "1" } }),
  );
  expect(unauth302.status).toBe(302);
  expect(unauth302.headers.get("location")).toBe("/login");

  // 3. Authenticated /niwa/ injects <meta name="niwa-base" content="/niwa">, prefixes /niwa/assets/... and importmap + CSP hash.
  const pageRes = await handler.fetch(
    new Request("http://niwa:8787/niwa/", { headers: { "x-test-user": "alice" } }),
  );
  expect(pageRes.status).toBe(200);
  const html = await pageRes.text();
  expect(html).toContain('<meta name="niwa-base" content="/niwa">');
  expect(html).toContain('src="/niwa/assets/no-eval.js"');
  expect(html).toContain('href="/niwa/assets/app.css"');
  expect(html).toContain('src="/niwa/assets/app.js"');
  const mapMatch = /<script type="importmap">(.*?)<\/script>/.exec(html);
  expect(mapMatch).not.toBeNull();
  expect(JSON.parse(mapMatch![1]!)).toEqual({
    imports: {
      react: "/niwa/assets/react-abc.js",
      "react/jsx-runtime": "/niwa/assets/jsx-abc.js",
      "@niwa-labs/ui": "/niwa/assets/ui-abc.js",
    },
  });
  expect(pageRes.headers.get("content-security-policy")).toContain(sha(mapMatch![1]!));

  // Static JS and CSS assets under /niwa/assets/ resolve cleanly and rewrite root CSS url(/assets/...).
  const assetJs = await handler.fetch(
    new Request("http://niwa:8787/niwa/assets/app.js", { headers: { "x-test-user": "alice" } }),
  );
  expect(assetJs.status).toBe(200);
  expect(await assetJs.text()).toContain("cockpit-basepath");

  const assetCss = await handler.fetch(
    new Request("http://niwa:8787/niwa/assets/fonts.css", { headers: { "x-test-user": "alice" } }),
  );
  expect(assetCss.status).toBe(200);
  expect(await assetCss.text()).toBe("@font-face{src:url(/niwa/assets/golos.woff2)}");

  // 4. GET /niwa/api/viewer returns the authenticated viewer's exact capabilities.
  const viewerRes = await handler.fetch(
    new Request("http://niwa:8787/niwa/api/viewer", { headers: { "x-test-user": "bob" } }),
  );
  expect(viewerRes.status).toBe(200);
  expect(await viewerRes.json()).toEqual({
    id: "user-bob",
    owner: false,
    actions: ["demo.echo", "app.get"],
    principal: { id: "user-bob", kind: "client" },
  });

  // 5. GET /niwa/api/catalogue prefixes /niwa/modules/... and serves those exact module URLs.
  const catRes = await handler.fetch(
    new Request("http://niwa:8787/niwa/api/catalogue", { headers: { "x-test-user": "alice" } }),
  );
  expect(catRes.status).toBe(200);
  const cat = (await catRes.json()) as { modules: Array<{ id: string; entry: string; styles?: string[] }> };
  const demo = cat.modules.find((m) => m.id === "demo");
  expect(demo).toBeDefined();
  expect(demo!.entry).toMatch(/^\/niwa\/modules\/demo\/[0-9a-f]{64}\/index\.js$/);
  expect(demo!.styles?.[0]).toMatch(/^\/niwa\/modules\/demo\/[0-9a-f]{64}\/style-0-[0-9a-f]{12}\.css$/);

  const modJs = await handler.fetch(
    new Request(`http://niwa:8787${demo!.entry}`, { headers: { "x-test-user": "alice" } }),
  );
  expect(modJs.status).toBe(200);
  expect(await modJs.text()).toContain('id: "demo"');
  const modCss = await handler.fetch(
    new Request(`http://niwa:8787${demo!.styles![0]}`, { headers: { "x-test-user": "alice" } }),
  );
  expect(modCss.status).toBe(200);
  expect(await modCss.text()).toBe(".demo { color: teal }");

  // 6. GET /niwa/a/<id>/ serves sandboxed app host with basePath, host client script, font stylesheet, and /niwa/apps links.
  const appHostRes = await handler.fetch(
    new Request("http://niwa:8787/niwa/a/counter/", { headers: { "x-test-user": "alice" } }),
  );
  expect(appHostRes.status).toBe(200);
  const appHostHtml = await appHostRes.text();
  expect(appHostHtml).toContain('href="/niwa/apps"');
  expect(appHostHtml).toContain('src="/niwa/assets/niwa-app-host.js"');
  expect(appHostHtml).toContain('href="/niwa/assets/fonts.css"');

  const hostCfgMatch = /id="niwa-host-config"[^>]*>([\s\S]*?)<\/script>/.exec(appHostHtml);
  expect(hostCfgMatch).not.toBeNull();
  const hostCfg = JSON.parse(hostCfgMatch![1]!) as { viewSessionId: string; basePath: string };
  expect(hostCfg.basePath).toBe("/niwa");
  const deniedTitle = await handler.fetch(new Request("http://niwa:8787/niwa/a/counter/", {
    headers: { "x-test-user": "unscoped" },
  }));
  expect(deniedTitle.status).toBe(403);
  expect(await deniedTitle.text()).not.toContain("Counter App");
  const readApp = (viewer: string, action: string) => handler.fetch(new Request("http://niwa:8787/niwa/api/call", {
    method: "POST",
    headers: { "x-test-user": viewer, "content-type": "application/json" },
    body: JSON.stringify({ action, input: { id: "counter" } }),
  }));
  expect((await readApp("unscoped", "app.get")).status).toBe(403);
  expect((await readApp("bob", "app.list")).status).toBe(403);
  expect(world.apiCallLog.some(({ action }) => action === "app.list")).toBe(false);
  const probe = (viewer: string) => handler.fetch(new Request(
    `http://niwa:8787/niwa/api/app-broker/verify?session=${encodeURIComponent(hostCfg.viewSessionId)}`,
    { headers: { "x-test-user": viewer } },
  ));
  expect((await probe("alice")).status).toBe(204);
  expect((await probe("bob")).status).toBe(403);


  const childUrl = /data-frame-url="([^"]+)"/.exec(appHostHtml)![1]!;
  expect(childUrl).toStartWith("/niwa/a/_/frame/");
  const childFor = (user: string) => handler.fetch(new Request("http://niwa:8787" + childUrl, { headers: { "x-test-user": user } }));
  expect((await childFor("bob")).status).toBe(404);
  expect((await childFor("alice")).status).toBe(200);
  expect((await childFor("alice")).status).toBe(404);
  const hidden = await handler.fetch(new Request("http://niwa:8787/niwa/api/app-broker/rpc", {
    method: "POST",
    headers: { "x-test-user": "alice", "content-type": "application/json" },
    body: JSON.stringify({ session: hostCfg.viewSessionId, op: "call", args: { action: "initiative.view" } }),
  }));
  expect(hidden.status).toBe(403);

  const hostClientJs = await handler.fetch(
    new Request("http://niwa:8787/niwa/assets/niwa-app-host.js", { headers: { "x-test-user": "alice" } }),
  );
  expect(hostClientJs.status).toBe(200);
  expect(hostClientJs.headers.get("content-type")).toBe("text/javascript; charset=utf-8");

  // App files API under /niwa/api/apps/<id>/files prefixes returned file URLs.
  const uploadRes = await handler.fetch(
    new Request("http://niwa:8787/niwa/api/apps/counter/files?name=note.txt", {
      method: "POST",
      headers: { "x-test-user": "alice", "content-type": "text/plain", origin: "https://example.com" },
      body: "hello",
    }),
  );
  expect(uploadRes.status).toBe(200);
  expect(((await uploadRes.json()) as { url: string }).url).toBe("/niwa/api/apps/counter/files/note.txt");

  // 7. /niwa/api/app-broker/* enforces multi-user session isolation and runs on the viewer's scoped auth.api.
  world.apiCallLog.length = 0;
  const aliceRpc = await handler.fetch(
    new Request("http://niwa:8787/niwa/api/app-broker/rpc", {
      method: "POST",
      headers: {
        "x-test-user": "alice",
        "content-type": "application/json",
        origin: "https://example.com",
      },
      body: JSON.stringify({ session: hostCfg.viewSessionId, op: "call", args: { action: "demo.echo", input: { text: "hi" } } }),
    }),
  );
  expect(aliceRpc.status).toBe(200);
  expect(await aliceRpc.json()).toEqual({ ok: true, value: { echoed: "hi" } });
  expect(world.apiCallLog).toContainEqual({ who: "alice", action: "demo.echo" });

  // User Bob gets 403 trying to hijack Alice's viewing session via RPC, events, or close!
  const bobRpc = await handler.fetch(
    new Request("http://niwa:8787/niwa/api/app-broker/rpc", {
      method: "POST",
      headers: {
        "x-test-user": "bob",
        "content-type": "application/json",
        origin: "https://example.com",
      },
      body: JSON.stringify({ session: hostCfg.viewSessionId, op: "state.get", args: { key: "k" } }),
    }),
  );
  expect(bobRpc.status).toBe(403);
  expect(await bobRpc.json()).toMatchObject({
    ok: false,
    error: { code: "denied", message: "viewing session belongs to another viewer" },
  });

  const bobEvents = await handler.fetch(
    new Request(`http://niwa:8787/niwa/api/app-broker/events?session=${encodeURIComponent(hostCfg.viewSessionId)}`, {
      headers: { "x-test-user": "bob" },
    }),
  );
  expect(bobEvents.status).toBe(403);
  expect(await bobEvents.text()).toContain("belongs to another viewer");

  const bobClose = await handler.fetch(
    new Request("http://niwa:8787/niwa/api/app-broker/close", {
      method: "POST",
      headers: {
        "x-test-user": "bob",
        "content-type": "application/json",
        origin: "https://example.com",
      },
      body: JSON.stringify({ session: hostCfg.viewSessionId }),
    }),
  );
  expect(bobClose.status).toBe(403);

  // Alice's session is still alive after Bob's blocked close attempt!
  const aliceAfterBob = await handler.fetch(
    new Request("http://niwa:8787/niwa/api/app-broker/rpc", {
      method: "POST",
      headers: { "x-test-user": "alice", "content-type": "application/json" },
      body: JSON.stringify({ session: hostCfg.viewSessionId, op: "viewer", args: {} }),
    }),
  );
  expect(aliceAfterBob.status).toBe(200);
  expect(((await aliceAfterBob.json()) as { ok: boolean; value: { principal: { id: string } } }).value.principal.id).toBe(
    "user-alice",
  );

  // 8. CSRF Origin check accepts publicOrigin and internal url.origin, and rejects foreign / null origins with 403.
  const okPublicOrigin = await handler.fetch(
    new Request("http://niwa:8787/niwa/api/call", {
      method: "POST",
      headers: {
        "x-test-user": "bob",
        "content-type": "application/json",
        origin: "https://example.com",
      },
      body: JSON.stringify({ action: "demo.echo", input: { text: "proxy-ok" } }),
    }),
  );
  expect(okPublicOrigin.status).toBe(200);
  expect(await okPublicOrigin.json()).toEqual({ echoed: "proxy-ok" });

  const okInternalOrigin = await handler.fetch(
    new Request("http://niwa:8787/niwa/api/call", {
      method: "POST",
      headers: {
        "x-test-user": "bob",
        "content-type": "application/json",
        origin: "http://niwa:8787",
      },
      body: JSON.stringify({ action: "demo.echo", input: { text: "internal-ok" } }),
    }),
  );
  expect(okInternalOrigin.status).toBe(200);

  const evilOrigin = await handler.fetch(
    new Request("http://niwa:8787/niwa/api/call", {
      method: "POST",
      headers: {
        "x-test-user": "bob",
        "content-type": "application/json",
        origin: "https://evil.example",
      },
      body: JSON.stringify({ action: "demo.echo", input: { text: "nope" } }),
    }),
  );
  expect(evilOrigin.status).toBe(403);

  const nullOrigin = await handler.fetch(
    new Request("http://niwa:8787/niwa/api/call", {
      method: "POST",
      headers: {
        "x-test-user": "bob",
        "content-type": "application/json",
        origin: "null",
      },
      body: JSON.stringify({ action: "demo.echo", input: { text: "nope" } }),
    }),
  );
  expect(nullOrigin.status).toBe(403);

  // 9. close() destroys broker sessions while leaving caller-owned api open by default.
  await handler.close();
  const afterClose = await handler.fetch(
    new Request("http://niwa:8787/niwa/api/app-broker/rpc", {
      method: "POST",
      headers: { "x-test-user": "alice", "content-type": "application/json" },
      body: JSON.stringify({ session: hostCfg.viewSessionId, op: "viewer", args: {} }),
    }),
  );
  expect(afterClose.status).toBe(200);
  expect(((await afterClose.json()) as { ok: boolean; error?: { code: string } }).ok).toBe(false);
  expect((await world.api.describe()).actions.length).toBeGreaterThan(0);
  narrowAlice = true;
  expect((await probe("alice")).status).toBe(403);
  narrowAlice = false;
  expect((await probe("alice")).status).toBe(403);

});

test("createWebHandler works without explicit pages or app and falls back to viewerOf when actions are omitted", async () => {
  const world = await setupWorld();
  const handler = createWebHandler({
    home: world.home,
    api: world.api,
    authenticate: () => ({
      ok: true,
      viewer: { id: "plain-viewer", kind: "client", owner: false },
      api: world.api,
    }),
  });
  cleanups.push(() => handler.close());

  const rootPage = await handler.fetch(new Request("http://localhost:8787/"));
  expect(rootPage.status).toBe(200);
  expect(await rootPage.text()).toContain("Niwa");

  const viewerRes = await handler.fetch(new Request("http://localhost:8787/api/viewer"));
  expect(viewerRes.status).toBe(200);
  const viewer = (await viewerRes.json()) as { id: string; owner: boolean; actions: string[]; principal: { id: string; kind: string } };
  expect(viewer.id).toBe("plain-viewer");
  expect(viewer.owner).toBe(false);
  expect(viewer.principal).toEqual({ id: "plain-viewer", kind: "client" });
  expect(viewer.actions).toContain("demo.echo");

  const defaultAppRes = await handler.fetch(new Request("http://localhost:8787/a/counter/"));
  expect(defaultAppRes.status).toBe(200);
  const defaultAppHtml = await defaultAppRes.text();
  expect(defaultAppHtml).toContain('class="niwa-frame-bar"');
  expect(defaultAppHtml).not.toContain('class="niwa-frame-bar compact"');
  expect(defaultAppHtml).not.toContain('"compactChrome":true');

  const compactHandler = createWebHandler({
    home: world.home,
    api: world.api,
    compactAppIds: ["counter"],
    authenticate: () => ({
      ok: true,
      viewer: { id: "plain-viewer", kind: "client", owner: false },
      api: world.api,
    }),
  });
  cleanups.push(() => compactHandler.close());
  const compactAppRes = await compactHandler.fetch(new Request("http://localhost:8787/a/counter/"));
  expect(compactAppRes.status).toBe(200);
  const compactAppHtml = await compactAppRes.text();
  expect(compactAppHtml).toContain('class="niwa-frame-bar compact"');
  expect(compactAppHtml).toContain('"compactChrome":true');
});
