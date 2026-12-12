// Integration tests for the Niwa Apps web gateway:
//   - `/a/_/niwa.js` and `/a/_/niwa.css`
//   - `/a/<id>/<version>/...` static serving, containment, cache headers, HTML auto-injection
//   - `/a/<id>/...` active redirect via `app.get`
//   - On-the-fly `.ts` / `.tsx` compilation, import map injection, `.tsx` entry HTML shell
//   - Security and framing headers (Cockpit `frame-src 'self'`, `/a/*` `SAMEORIGIN` & `external` CSP)
//   - `/api/apps/<id>/files` binary file storage (multipart, raw, list, download, delete, limits, containment)
//   - `/api/sessions/<id>/stream` live SSE (journal `session.*` records + `api.live` frames)

import { afterEach, expect, test } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { action, actionRef, record } from "@niwa-labs/core";
import { createNiwa, loginWeb, plugin, tempHome, webFetch } from "@niwa-labs/testing";
import type { WebApp, WebServer } from "../src/index.ts";
import { isValidAppId, MAX_APP_FILE_BYTES } from "../src/apps.ts";
import { parseServerEvents, readTextChunks } from "../src/bridge.ts";
import { serveWebPages } from "./fixtures/serve-web.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const VER_A = "a".repeat(64);
const VER_B = "b".repeat(64);

const APP_IMPORTS: Readonly<Record<string, string>> = {
  react: "/assets/shared-react.js",
  "react-dom": "/assets/shared-react-dom.js",
  "react-dom/client": "/assets/shared-react-dom-client.js",
  "react/jsx-runtime": "/assets/shared-react-jsx-runtime.js",
  "@niwa-labs/ui-kit": "/assets/shared-ui-kit.js",
  "@niwa-labs/cockpit-sdk": "/assets/shared-sdk.js",
};

interface ActiveAppRecord {
  id: string;
  version: string;
  title: string;
  author?: string;
  workflows: Record<string, string>;
}

const appGetAction = actionRef("app.get", {
  description: "Mock app.get for web gateway tests",
  input: z.object({ id: z.string().min(1) }),
  output: z.object({
    id: z.string(),
    version: z.string(),
    title: z.string(),
    author: z.string().optional(),
    workflows: z.record(z.string(), z.string()),
  }),
});

const sessionGetAction = actionRef("session.get", {
  description: "Mock session.get for session stream tests",
  input: z.object({ id: z.string().min(1) }),
  output: z.object({ id: z.string(), ref: z.string() }),
});

const SessionStartedRecord = record(
  "session.started",
  z.object({ id: z.string(), session: z.string() }),
);

const SessionTurnStartedRecord = record(
  "session.turn-started",
  z.object({ session: z.string(), turn: z.number().int().positive() }),
);

async function writeBundle(
  home: string,
  id: string,
  version: string,
  files: Record<string, string | Uint8Array>,
  manifestExtra: Record<string, unknown> = {},
): Promise<string> {
  const versionDir = join(home, "apps", id, version);
  await mkdir(versionDir, { recursive: true });
  const fileMap: Record<string, string> = {};
  for (const [rel, content] of Object.entries(files)) {
    const dest = join(versionDir, rel);
    await mkdir(join(dest, ".."), { recursive: true });
    await writeFile(dest, content);
    fileMap[rel] = "0".repeat(64);
  }
  const manifest = {
    id,
    version,
    title: id,
    entry: "index.html",
    files: fileMap,
    ...manifestExtra,
  };
  await writeFile(join(home, "apps", id, `${version}.json`), JSON.stringify(manifest, null, 2));
  return versionDir;
}

async function setupGateway(options: {
  apps?: Record<string, ActiveAppRecord>;
  sessions?: Record<string, string>;
  withCockpit?: boolean;
} = {}) {
  const home = await tempHome();
  const activeApps = new Map<string, ActiveAppRecord>(Object.entries(options.apps ?? {}));
  const sessionMap = new Map<string, string>(Object.entries(options.sessions ?? {}));

  const host = createNiwa({ home: home.path });
  host.use(
    plugin("mock-apps", (api) => {
      api.declare(SessionStartedRecord, SessionTurnStartedRecord);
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
      api.action(
        action(sessionGetAction, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: ({ id }) => {
            const ref = sessionMap.get(id);
            if (!ref) throw new Error(`session "${id}" not found`);
            return { id, ref };
          },
        }),
      );
    }),
  );
  await host.serve();

  let cockpitApp: WebApp | undefined;
  if (options.withCockpit !== false) {
    const siteDir = join(home.path, "site");
    await mkdir(join(siteDir, "assets"), { recursive: true });
    await writeFile(
      join(siteDir, "index.html"),
      `<!doctype html><html><head><title>Cockpit</title><script type="module" src="/assets/app.js"></script></head><body><div id="root"></div></body></html>`,
    );
    await writeFile(join(siteDir, "assets", "app.js"), `console.log("cockpit");`);
    cockpitApp = { root: siteDir, imports: APP_IMPORTS, fontStylesheet: "/assets/fonts-fixture.css" };
  }

  const web: WebServer = await serveWebPages({
    home: home.path,
    port: 0,
    speaksFor: "owner",
    ...(cockpitApp ? { app: cockpitApp } : {}),
  });
  await loginWeb(web);

  cleanups.push(async () => {
    await web.close();
    await host.close();
    await home.cleanup();
  });

  return { home: home.path, host, web, activeApps, sessionMap };
}

function bareImports(code: string): string[] {
  return [...new Bun.Transpiler({ loader: "js" }).scanImports(code).map((entry) => entry.path)].filter(
    (path) => !path.startsWith(".") && !path.startsWith("/"),
  );
}

test("/a/_/niwa.js compiles cleanly and /a/_/niwa.css serves Cockpit theme tokens", async () => {
  const { web } = await setupGateway();

  // Unauthenticated access is rejected.
  expect((await fetch(`${web.url}/a/_/niwa.js`)).status).toBe(401);
  expect((await fetch(`${web.url}/a/_/niwa.css`)).status).toBe(401);

  const js1 = await webFetch(`${web.url}/a/_/niwa.js`);
  expect(js1.status).toBe(200);
  expect(js1.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  expect(js1.headers.get("cache-control")).toBe("no-cache");
  expect(js1.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  const jsCode = await js1.text();
  expect(jsCode).toContain("__NIWA_APP__");
  expect(jsCode).toContain("/api/call");
  expect(jsCode).toContain("/api/events");
  expect(jsCode).not.toMatch(/["'](node|bun):/);

  // Second request hits cache and returns identical bytes.
  const js2 = await webFetch(`${web.url}/a/_/niwa.js`);
  expect(js2.status).toBe(200);
  expect(await js2.text()).toBe(jsCode);

  const css = await webFetch(`${web.url}/a/_/niwa.css`);
  expect(css.status).toBe(200);
  expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
  expect(css.headers.get("cache-control")).toBe("no-cache");
  expect(css.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  const cssText = await css.text();
  expect(cssText).toStartWith('@import "/assets/fonts-fixture.css";');
  expect(cssText).toContain("--background:");
  expect(cssText).toContain("--foreground:");
  expect(cssText).toContain("--state-running:");
  expect(cssText).toContain('[data-theme="dark"]');
  expect(cssText).toContain(".dark");

  expect((await webFetch(`${web.url}/a/_/unknown.js`)).status).toBe(404);
});

test("versioned static serving, HTML bootstrap/bridge injection, XSS escaping, and cache headers", async () => {
  const { home, web } = await setupGateway({
    apps: {
      board: {
        id: "board",
        version: VER_A,
        title: `Board </script><script>alert(1)</script> $&`,
        author: "s-author1",
        workflows: { review: "wf-123456" },
      },
    },
  });

  await writeBundle(home, "board", VER_A, {
    "index.html": `<!doctype html><html><head><meta charset="utf-8"><title>Board</title></head><body><h1>Hello</h1><script type="module" src="./main.js"></script></body></html>`,
    "minimal.html": `<!doctype html><title>Minimal</title><main id="m"></main>`,
    "main.js": `console.log("board");`,
    "assets/style.css": `body { color: red; }`,
  });

  // Missing trailing slash on version redirects 302 with query string preserved.
  const noSlash = await webFetch(`${web.url}/a/board/${VER_A}?tab=open`, { redirect: "manual" });
  expect(noSlash.status).toBe(302);
  expect(noSlash.headers.get("location")).toBe(`/a/board/${VER_A}/?tab=open`);

  // Root HTML gets window.__NIWA_APP__ (escaped) + /a/_/niwa.js inside <head>, with no-cache.
  const page = await webFetch(`${web.url}/a/board/${VER_A}/`);
  expect(page.status).toBe(200);
  expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(page.headers.get("cache-control")).toBe("no-cache");
  expect(page.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  const html = await page.text();
  expect(html).not.toContain("</script><script>alert(1)");
  expect(html).toContain("\\u003c/script\\u003e");
  expect(html).toContain(`$\\u0026`);
  expect(html).not.toContain("<head><head>");
  expect(html).toContain(`<script src="/a/_/niwa.js"></script>`);
  expect(html.indexOf("window.__NIWA_APP__")).toBeGreaterThan(html.indexOf("<head>"));
  expect(html.indexOf("window.__NIWA_APP__")).toBeLessThan(html.indexOf(`<script src="/a/_/niwa.js"></script>`));
  expect(html.indexOf(`<script src="/a/_/niwa.js"></script>`)).toBeLessThan(html.indexOf(`<meta charset="utf-8">`));
  // Plain HTML without TSX/React does not get an unnecessary importmap.
  expect(html).not.toContain('type="importmap"');

  const metaMatch = /window\.__NIWA_APP__ = (\{.*?\});<\/script>/.exec(html);
  expect(metaMatch).not.toBeNull();
  const parsedMeta = JSON.parse(metaMatch![1]!) as Record<string, unknown>;
  expect(parsedMeta).toEqual({
    id: "board",
    version: VER_A,
    title: `Board </script><script>alert(1)</script> $&`,
    author: "s-author1",
    workflows: { review: "wf-123456" },
  });

  // Minimal HTML without <head> injects right after <!doctype html> (preserving standards mode).
  const minimalRes = await webFetch(`${web.url}/a/board/${VER_A}/minimal.html`);
  expect(minimalRes.status).toBe(200);
  const minimalHtml = await minimalRes.text();
  expect(minimalHtml.startsWith("<!doctype html><script>window.__NIWA_APP__")).toBe(true);
  expect(minimalHtml).toContain(`<script src="/a/_/niwa.js"></script><title>Minimal</title>`);

  // Non-HTML assets get immutable caching.
  const jsRes = await webFetch(`${web.url}/a/board/${VER_A}/main.js`);
  expect(jsRes.status).toBe(200);
  expect(jsRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  expect(jsRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  expect(await jsRes.text()).toBe(`console.log("board");`);

  const cssRes = await webFetch(`${web.url}/a/board/${VER_A}/assets/style.css`);
  expect(cssRes.status).toBe(200);
  expect(cssRes.headers.get("content-type")).toBe("text/css; charset=utf-8");
  expect(cssRes.headers.get("cache-control")).toContain("immutable");
});

test("path traversal, escaping symlinks, invalid ids/versions, and missing manifests return 404", async () => {
  const { home, web } = await setupGateway();
  await writeFile(join(home, "secret.txt"), "top-secret");
  const versionDir = await writeBundle(home, "safe-app", VER_A, {
    "index.html": `<!doctype html><title>Safe</title>`,
    "ok.txt": "ok",
  });
  // Uncommitted version directory without `<version>.json` manifest must NOT be served.
  const uncommittedDir = join(home, "apps", "safe-app", VER_B);
  await mkdir(uncommittedDir, { recursive: true });
  await writeFile(join(uncommittedDir, "index.html"), "uncommitted");

  await symlink(join(home, "secret.txt"), join(versionDir, "leak.txt"));
  await symlink(join(versionDir, "ok.txt"), join(versionDir, "alias.txt"));

  for (const path of [
    "/a",
    "/a/",
    `/a/BAD_ID/${VER_A}/index.html`,
    `/a/safe-app/${VER_A}/missing.js`,
    `/a/safe-app/${VER_A}/%2e%2e/secret.txt`,
    `/a/safe-app/${VER_A}/..%2f..%2f..%2fsecret.txt`,
    `/a/safe-app/${VER_A}/%00`,
    `/a/safe-app/${VER_A}/leak.txt`,
    `/a/safe-app/${VER_B}/index.html`,
  ]) {
    expect((await webFetch(`${web.url}${path}`)).status, path).toBe(404);
  }

  // Symlink staying inside version dir is served cleanly.
  const alias = await webFetch(`${web.url}/a/safe-app/${VER_A}/alias.txt`);
  expect(alias.status).toBe(200);
  expect(await alias.text()).toBe("ok");

  // Non-GET returns 405.
  expect((await webFetch(`${web.url}/a/safe-app/${VER_A}/index.html`, { method: "POST" })).status).toBe(405);
});

test("/a/<id> and /a/<id>/<rest> redirect 302 to active version preserving path and query", async () => {
  const { web, activeApps } = await setupGateway({
    apps: {
      tracker: {
        id: "tracker",
        version: VER_A,
        title: "Tracker",
        workflows: {},
      },
    },
  });

  const rootRedirect = await webFetch(`${web.url}/a/tracker`, { redirect: "manual" });
  expect(rootRedirect.status).toBe(302);
  expect(rootRedirect.headers.get("location")).toBe(`/a/tracker/${VER_A}/`);

  const subRedirect = await webFetch(`${web.url}/a/tracker/views/detail.html?id=42&sort=asc`, { redirect: "manual" });
  expect(subRedirect.status).toBe(302);
  expect(subRedirect.headers.get("location")).toBe(`/a/tracker/${VER_A}/views/detail.html?id=42&sort=asc`);

  // Switching active version immediately redirects to the new version.
  activeApps.set("tracker", { id: "tracker", version: VER_B, title: "Tracker", workflows: {} });
  const switched = await webFetch(`${web.url}/a/tracker/`, { redirect: "manual" });
  expect(switched.status).toBe(302);
  expect(switched.headers.get("location")).toBe(`/a/tracker/${VER_B}/`);

  // Missing app -> 404.
  expect((await webFetch(`${web.url}/a/does-not-exist`, { redirect: "manual" })).status).toBe(404);
  // Traversal in redirect rest -> 404.
  expect((await webFetch(`${web.url}/a/tracker/..%2fsecret`, { redirect: "manual" })).status).toBe(404);
});

test("on-the-fly .ts/.tsx bundling, shared Cockpit externals, import map injection, and .tsx entry shell", async () => {
  const { home, web } = await setupGateway();

  // Case 1: Manifest entry is `App.tsx` (no index.html required -> auto HTML shell + importmap).
  await writeBundle(
    home,
    "react-app",
    VER_A,
    {
      "App.tsx": `
import { useState } from "react";
import { Button } from "@niwa-labs/ui-kit";
import { greet } from "./helper.ts";

export default function App() {
  const [n, setN] = useState(0);
  return <Button onClick={() => setN(n + 1)}>{greet("Niwa")} {n}</Button>;
}
`,
      "helper.ts": `export function greet(name: string): string { return "Hello " + name; }\n`,
    },
    { title: "React Demo", entry: "App.tsx" },
  );

  const shellRes = await webFetch(`${web.url}/a/react-app/${VER_A}/`);
  expect(shellRes.status).toBe(200);
  expect(shellRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(shellRes.headers.get("cache-control")).toBe("no-cache");
  const shellHtml = await shellRes.text();
  expect(shellHtml).toContain("<title>React Demo</title>");
  expect(shellHtml).toContain(`<link rel="stylesheet" href="/a/_/niwa.css">`);
  expect(shellHtml).toContain(`import * as mod from "./App.tsx"`);
  expect(shellHtml).toContain(`<script src="/a/_/niwa.js"></script>`);
  const mapMatch = /<script type="importmap">(.*?)<\/script>/.exec(shellHtml);
  expect(mapMatch).not.toBeNull();
  const importMap = JSON.parse(mapMatch![1]!) as { imports: Record<string, string> };
  expect(importMap.imports.react).toBe(APP_IMPORTS.react);
  expect(importMap.imports["react-dom/client"]).toBe(APP_IMPORTS["react-dom/client"]);
  expect(importMap.imports["react/jsx-runtime"]).toBe(APP_IMPORTS["react/jsx-runtime"]);
  expect(importMap.imports["@niwa-labs/ui-kit"]).toBe(APP_IMPORTS["@niwa-labs/ui-kit"]);
  // Import map must come before any module script.
  expect(shellHtml.indexOf('type="importmap"')).toBeLessThan(shellHtml.indexOf('type="module"'));

  // Requesting `/a/react-app/<ver>/App.tsx` compiles on-the-fly with shared externals & bundled sibling.
  const compiledRes = await webFetch(`${web.url}/a/react-app/${VER_A}/App.tsx`);
  expect(compiledRes.status).toBe(200);
  expect(compiledRes.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
  expect(compiledRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  const code = await compiledRes.text();
  const bare = bareImports(code);
  expect(bare).toContain("react");
  expect(bare).toContain("@niwa-labs/ui-kit");
  expect(bare).toContain("react/jsx-runtime");
  expect(code).toContain("Hello ");
  expect(code).not.toContain("./helper");
  expect(code).not.toContain("jsx-dev-runtime");

  // Case 2: HTML file referencing `.tsx` also gets the import map injected.
  await writeBundle(home, "html-tsx", VER_A, {
    "index.html": `<!doctype html><html><head><title>Hybrid</title></head><body><script type="module" src="./main.tsx"></script></body></html>`,
    "main.tsx": `export const ok = <span>hi</span>;`,
  });
  const hybridHtml = await (await webFetch(`${web.url}/a/html-tsx/${VER_A}/`)).text();
  expect(hybridHtml).toContain('type="importmap"');
  expect(hybridHtml).toContain(APP_IMPORTS["@niwa-labs/ui-kit"]!);

  // Case 3: Bundler refuses imports escaping the version directory or importing Node built-ins.
  await writeFile(join(home, "outside.ts"), `export const secret = "nope";\n`);
  await writeBundle(home, "escape-app", VER_A, {
    "index.html": `<!doctype html><title>Escape</title>`,
    "bad.ts": `import { secret } from "../../../outside.ts"; console.log(secret);`,
    "node-bad.ts": `import fs from "node:fs"; console.log(fs);`,
  });
  const escapeRes = await webFetch(`${web.url}/a/escape-app/${VER_A}/bad.ts`);
  expect(escapeRes.status).toBe(500);
  expect(await escapeRes.text()).toContain("escapes the app bundle directory");

  const nodeRes = await webFetch(`${web.url}/a/escape-app/${VER_A}/node-bad.ts`);
  expect(nodeRes.status).toBe(500);
  expect(await nodeRes.text()).toContain("not available in browser apps");
});

test("framing and CSP headers: Cockpit allows frame-src 'self', /a/* allows SAMEORIGIN and honors external", async () => {
  const { home, web } = await setupGateway();

  // Cockpit main page must allow framing same-origin apps (`/a/...`).
  const cockpitRes = await webFetch(`${web.url}/`);
  expect(cockpitRes.status).toBe(200);
  const cockpitCsp = cockpitRes.headers.get("content-security-policy") ?? "";
  expect(cockpitCsp).toContain("frame-src 'self'");
  expect(cockpitRes.headers.get("x-frame-options")).toBe("DENY");

  // App without `external` gets local-friendly CSP allowing inline scripts/styles & CDNs + SAMEORIGIN framing.
  await writeBundle(home, "open-csp", VER_A, { "index.html": `<!doctype html><title>Open</title>` });
  const openRes = await webFetch(`${web.url}/a/open-csp/${VER_A}/`);
  expect(openRes.status).toBe(200);
  expect(openRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  const openCsp = openRes.headers.get("content-security-policy") ?? "";
  expect(openCsp).toContain("frame-ancestors 'self'");
  expect(openCsp).toContain("script-src 'self' 'unsafe-inline' https: http:");
  expect(openCsp).toContain("style-src 'self' 'unsafe-inline' https: http:");

  // App with explicit `external` restricts external origins strictly to those listed.
  await writeBundle(
    home,
    "strict-csp",
    VER_A,
    { "index.html": `<!doctype html><title>Strict</title>` },
    { external: ["https://cdn.jsdelivr.net/npm/lit", "https://esm.sh", "javascript:alert(1)"] },
  );
  const strictRes = await webFetch(`${web.url}/a/strict-csp/${VER_A}/`);
  expect(strictRes.status).toBe(200);
  expect(strictRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  const strictCsp = strictRes.headers.get("content-security-policy") ?? "";
  expect(strictCsp).toContain("frame-ancestors 'self'");
  expect(strictCsp).toContain("script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://esm.sh");
  expect(strictCsp).toContain("style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://esm.sh");
  expect(strictCsp).toContain("connect-src 'self' https://cdn.jsdelivr.net https://esm.sh");
  expect(strictCsp).toContain("img-src 'self' data: blob: https://cdn.jsdelivr.net https://esm.sh");
  expect(strictCsp).not.toContain("https: http:");
  expect(strictCsp).not.toContain("javascript:");
});

test("/api/apps/<id>/files supports multipart & raw uploads, listing, safe download, delete, and traversal rejection", async () => {
  const { web } = await setupGateway();

  // Auth & origin enforcement.
  expect((await fetch(`${web.url}/api/apps/notes/files`)).status).toBe(401);
  expect(
    (await webFetch(`${web.url}/api/apps/notes/files`, { headers: { origin: "https://evil.example" } })).status,
  ).toBe(403);

  // Initially empty list.
  const emptyRes = await webFetch(`${web.url}/api/apps/notes/files`);
  expect(emptyRes.status).toBe(200);
  expect(await emptyRes.json()).toEqual({ files: [] });

  // Multipart upload.
  const form = new FormData();
  form.append("file", new File(["hello multipart"], "hello.txt", { type: "text/plain" }));
  const mpRes = await webFetch(`${web.url}/api/apps/notes/files`, { method: "POST", body: form });
  expect(mpRes.status).toBe(200);
  const mpMeta = (await mpRes.json()) as { name: string; size: number; contentType: string; updatedAt: number; url: string };
  expect(mpMeta.name).toBe("hello.txt");
  expect(mpMeta.size).toBe(15);
  expect(mpMeta.contentType).toBe("text/plain; charset=utf-8");
  expect(mpMeta.url).toBe("/api/apps/notes/files/hello.txt");
  expect(typeof mpMeta.updatedAt).toBe("number");

  // Raw upload with `?name=` (binary PNG bytes).
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const rawQueryRes = await webFetch(`${web.url}/api/apps/notes/files?name=icon.png`, {
    method: "POST",
    body: pngBytes,
  });
  expect(rawQueryRes.status).toBe(200);
  expect((await rawQueryRes.json()) as { contentType: string }).toMatchObject({
    name: "icon.png",
    size: 8,
    contentType: "image/png",
  });

  // Raw upload with `X-Filename` header (HTML file -> served as attachment + sandboxed CSP).
  const htmlUpload = await webFetch(`${web.url}/api/apps/notes/files`, {
    method: "POST",
    headers: { "x-filename": "report.html" },
    body: "<script>alert(1)</script>",
  });
  expect(htmlUpload.status).toBe(200);

  // List returns all three sorted alphabetically.
  const listRes = await webFetch(`${web.url}/api/apps/notes/files`);
  expect(listRes.status).toBe(200);
  const listed = (await listRes.json()) as { files: Array<{ name: string }> };
  expect(listed.files.map((f) => f.name)).toEqual(["hello.txt", "icon.png", "report.html"]);

  // Download safe text/media inline.
  const txtGet = await webFetch(`${web.url}/api/apps/notes/files/hello.txt`);
  expect(txtGet.status).toBe(200);
  expect(txtGet.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(txtGet.headers.get("content-disposition")).toContain("inline");
  expect(await txtGet.text()).toBe("hello multipart");

  const pngGet = await webFetch(`${web.url}/api/apps/notes/files/icon.png`);
  expect(pngGet.status).toBe(200);
  expect(pngGet.headers.get("content-type")).toBe("image/png");
  expect(pngGet.headers.get("content-disposition")).toContain("inline");
  expect(new Uint8Array(await pngGet.arrayBuffer())).toEqual(pngBytes);

  // Download active HTML as attachment + sandbox CSP.
  const htmlGet = await webFetch(`${web.url}/api/apps/notes/files/report.html`);
  expect(htmlGet.status).toBe(200);
  expect(htmlGet.headers.get("content-disposition")).toContain("attachment");
  expect(htmlGet.headers.get("content-security-policy")).toBe("sandbox");

  // Delete removes file; second delete reports `{ deleted: false }`.
  const del1 = await webFetch(`${web.url}/api/apps/notes/files/hello.txt`, { method: "DELETE" });
  expect(del1.status).toBe(200);
  expect(await del1.json()).toEqual({ deleted: true });
  expect((await webFetch(`${web.url}/api/apps/notes/files/hello.txt`)).status).toBe(404);

  const del2 = await webFetch(`${web.url}/api/apps/notes/files/hello.txt`, { method: "DELETE" });
  expect(del2.status).toBe(200);
  expect(await del2.json()).toEqual({ deleted: false });

  // Traversal & invalid names rejected with 400 (or 404 when WHATWG URL normalizes bare `..` / `%2e%2e`).
  for (const badName of ["../evil.txt", "a/b.txt", ".hidden", "bad\0name.txt"]) {
    expect(
      (await webFetch(`${web.url}/api/apps/notes/files?name=${encodeURIComponent(badName)}`, { method: "POST", body: "x" })).status,
      `POST ${badName}`,
    ).toBe(400);
    const encoded = encodeURIComponent(badName);
    expect((await webFetch(`${web.url}/api/apps/notes/files/${encoded}`)).status, `GET ${badName}`).toBe(400);
    expect(
      (await webFetch(`${web.url}/api/apps/notes/files/${encoded}`, { method: "DELETE" })).status,
      `DELETE ${badName}`,
    ).toBe(400);
  }
  expect((await webFetch(`${web.url}/api/apps/notes/files?name=..`, { method: "POST", body: "x" })).status).toBe(400);
  expect((await webFetch(`${web.url}/api/apps/notes/files/..`)).status).toBe(404);
  expect((await webFetch(`${web.url}/api/apps/notes/files/%2e%2e`)).status).toBe(404);

  // Size limit enforcement (25 MiB + 1 byte -> 413).
  const tooBig = await webFetch(`${web.url}/api/apps/notes/files?name=huge.bin`, {
    method: "POST",
    body: new Uint8Array(MAX_APP_FILE_BYTES + 1),
  });
  expect(tooBig.status).toBe(413);

  // Method checks.
  expect((await webFetch(`${web.url}/api/apps/notes/files`, { method: "DELETE" })).status).toBe(405);
  expect((await webFetch(`${web.url}/api/apps/notes/files/icon.png`, { method: "POST", body: "x" })).status).toBe(405);
});

test("/api/sessions/<id>/stream delivers both live frames and matching session.* records", async () => {
  const { host, web } = await setupGateway({
    sessions: { "s-live1": "codex native-1" },
  });

  // Auth & method enforcement.
  expect((await fetch(`${web.url}/api/sessions/s-live1/stream`)).status).toBe(401);
  expect((await webFetch(`${web.url}/api/sessions/s-live1/stream`, { method: "POST" })).status).toBe(405);

  const ac = new AbortController();
  const streamRes = await webFetch(`${web.url}/api/sessions/s-live1/stream`, {
    headers: { accept: "text/event-stream" },
    signal: ac.signal,
  });
  expect(streamRes.status).toBe(200);
  expect(streamRes.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");

  const collected: Array<{ event: string; data: unknown }> = [];
  const readerDone = (async () => {
    try {
      for await (const sse of parseServerEvents(readTextChunks(streamRes.body!))) {
        collected.push({ event: sse.event, data: JSON.parse(sse.data) });
        if (collected.length >= 2) {
          ac.abort();
          break;
        }
      }
    } catch {
      // Aborted intentionally once both events arrive.
    }
  })();

  // Emit an unrelated session event (should be filtered out), a matching record (by resolved ref!), and a live frame.
  await host.emit(SessionTurnStartedRecord, { session: "codex native-other", turn: 1 });
  await host.emit(SessionTurnStartedRecord, { session: "codex native-1", turn: 1 });
  await host.live.send("session:s-live1", { channel: "session:s-live1", data: { delta: "streaming token" } });

  await Promise.race([
    readerDone,
    new Promise((_, reject) => setTimeout(() => reject(new Error("timed out waiting for session stream events")), 3000)),
  ]);

  const recordEvt = collected.find((e) => e.event === "record");
  const frameEvt = collected.find((e) => e.event === "frame");
  expect(recordEvt).toBeDefined();
  expect((recordEvt!.data as { type: string; data: { session: string; turn: number } })).toMatchObject({
    type: "session.turn-started",
    data: { session: "codex native-1", turn: 1 },
  });
  expect(frameEvt).toBeDefined();
  expect(frameEvt!.data).toEqual({
    channel: "session:s-live1",
    data: { delta: "streaming token" },
  });
});

test("APP_ID_RE and isValidAppId match @niwa-labs/apps AppId rules including digit-leading IDs like 2048", async () => {
  for (const valid of ["2048", "0", "a", "pr-review", "git.forge", "2048-game.v1", "a".repeat(64)]) {
    expect(isValidAppId(valid), `valid: ${valid}`).toBe(true);
  }
  for (const invalid of ["", "_", "BadCase", "bad..id", "bad.", "bad-", "-bad", ".bad", "bad_id", "a".repeat(65)]) {
    expect(isValidAppId(invalid), `invalid: ${invalid}`).toBe(false);
  }

  const { home, web } = await setupGateway({
    apps: {
      "2048": {
        id: "2048",
        version: VER_A,
        title: "2048 Puzzle",
        workflows: {},
      },
    },
  });
  await writeBundle(home, "2048", VER_A, {
    "index.html": `<!doctype html><html><head><title>2048</title></head><body><main>2048</main></body></html>`,
  });

  const redirect = await webFetch(`${web.url}/a/2048`, { redirect: "manual" });
  expect(redirect.status).toBe(302);
  expect(redirect.headers.get("location")).toBe(`/a/2048/${VER_A}/`);

  const page = await webFetch(`${web.url}/a/2048/${VER_A}/`);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain('"id":"2048"');

  const filesRes = await webFetch(`${web.url}/api/apps/2048/files`);
  expect(filesRes.status).toBe(200);
  expect(await filesRes.json()).toEqual({ files: [] });

  for (const badId of ["bad..id", "bad-", "bad.", "a".repeat(65)]) {
    expect((await webFetch(`${web.url}/a/${badId}/${VER_A}/`)).status, `/a/${badId}`).toBe(404);
    expect((await webFetch(`${web.url}/api/apps/${badId}/files`)).status, `/api/apps/${badId}/files`).toBe(400);
  }
});
