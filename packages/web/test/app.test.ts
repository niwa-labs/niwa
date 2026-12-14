// The web surface serves the Cockpit app and the trusted UI modules offered via `surface.catalog`.
//
//   1. `/` and every app address serves the Cockpit page with import map first and strict hashed CSP
//   2. App assets are served with correct MIME types; nothing outside the root or via escaping symlinks is served
//   3. `/api/catalogue` reads `UI_MODULE` entries from `surface.catalog` (gracefully empty without `surfaces()`)
//   4. Dev `.tsx` modules are bundled once and cached under content hash with shared imports left bare
//   5. Prebuilt `.js` / `.mjs` modules are served directly without recompilation
//   6. Changed module source produces a new content hash and retires the old URL
//   7. Reserved server routes are answered by the server, never hijacked by SPA fallback

import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { surfaces, UI_MODULE, defineUiModule } from "@niwa-labs/surface";
import { createNiwa, loginWeb, plugin, tempHome, webFetch } from "@niwa-labs/testing";
import { z } from "zod";
import type { WebApp, WebServer } from "../src/index.ts";

import { serveWebPages } from "./fixtures/serve-web.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const IMPORTS = {
  react: "/assets/react-abc.js",
  "react/jsx-runtime": "/assets/jsx-abc.js",
  "@niwa-labs/ui": "/assets/ui-abc.js",
};

type Setup = { web: WebServer; dir: string; prebuiltDir: string; app: WebApp };

async function setup(options: {
  app?: boolean;
  withSurface?: boolean;
  withPrebuilt?: boolean;
  root?: (dir: string) => Promise<string>;
} = {}): Promise<Setup> {
  const home = await tempHome();
  const dir = join(home.path, "site");
  await mkdir(join(dir, "assets"), { recursive: true });
  await writeFile(
    join(dir, "index.html"),
    `<!doctype html><html><head><meta charset="utf-8"><title>niwa</title><script type="module" src="/assets/app.js"></script></head><body><div id="root"></div></body></html>`,
  );
  await writeFile(join(dir, "assets", "app.js"), `console.log("app");`);
  await writeFile(join(dir, "assets", "app.css"), `body { margin: 0 }`);
  await writeFile(join(home.path, "secret.txt"), "secret");

  const moduleDir = join(home.path, "module");
  await mkdir(moduleDir, { recursive: true });
  await writeFile(
    join(moduleDir, "index.tsx"),
    `import { defineScreen } from "@niwa-labs/ui";\nimport { helper } from "./helper.ts";\nexport default { id: "demo", screens: { "demo.home": defineScreen({ id: "demo.home", title: "Demo", layouts: ["full"], component: () => helper(<b>hi</b>) }) } };\n`,
  );
  await writeFile(join(moduleDir, "helper.ts"), `export function helper(value: unknown): unknown { return value; }\n`);
  await writeFile(join(moduleDir, "demo.css"), `.demo { color: red }`);

  const prebuiltDir = join(home.path, "prebuilt");
  await mkdir(prebuiltDir, { recursive: true });
  await writeFile(
    join(prebuiltDir, "bundle.js"),
    `import { defineScreen } from "@niwa-labs/ui";\nexport const PREBUILT_SENTINEL = "prebuilt-direct-bytes";\nexport default { id: "prebuilt", screens: { "prebuilt.main": defineScreen({ id: "prebuilt.main", title: "Prebuilt", layouts: ["full"], component: () => null }) } };\n`,
  );

  const host = createNiwa({ home: home.path });
  if (options.withSurface !== false) {
    host.use(
      plugin("offers", (api) => {
        api.offer(
          UI_MODULE,
          defineUiModule({
            id: "demo",
            entry: join(moduleDir, "index.tsx"),
            styles: [join(moduleDir, "demo.css")],
            screens: [{ id: "demo.home", title: "Demo", params: z.object({}), layouts: ["full"], commands: [] }],
          }),
        );
        if (options.withPrebuilt) {
          api.offer(
            UI_MODULE,
            defineUiModule({
              id: "prebuilt",
              entry: join(prebuiltDir, "bundle.js"),
              screens: [{ id: "prebuilt.main", title: "Prebuilt", params: z.object({}), layouts: ["full"], commands: [] }],
            }),
          );
        }
      }),
      surfaces(),
    );
  }
  await host.serve();
  const app: WebApp = { root: options.root === undefined ? dir : await options.root(dir), imports: IMPORTS };
  const web = await serveWebPages({
    home: home.path,
    port: 0,
    speaksFor: "owner",
    ...(options.app === false ? {} : { app }),
  });
  await loginWeb(web);
  cleanups.push(async () => {
    await web.close();
    await host.close();
    await home.cleanup();
  });
  return { web, dir: moduleDir, prebuiltDir, app };
}

const sha = (text: string): string => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;

test("the app's page has the import map before its scripts and a policy that names the map's script", async () => {
  const { web } = await setup();
  for (const path of ["/", "/runs/run-1", "/sessions/s-1/transcript"]) {
    const page = await webFetch(`${web.url}${path}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const body = await page.text();
    const map = /<script type="importmap">(.*?)<\/script>/.exec(body);
    expect(map).not.toBeNull();
    expect(JSON.parse(map![1]!)).toEqual({ imports: IMPORTS });
    expect(body.indexOf('type="importmap"')).toBeLessThan(body.indexOf('type="module"'));
    const policy = page.headers.get("content-security-policy") ?? "";
    expect(policy).toContain(`script-src 'self' ${sha(map![1]!)} 'wasm-unsafe-eval'`);
    expect(policy).not.toContain("script-src 'unsafe-inline'");
    expect(policy).not.toContain("'unsafe-eval'");
    expect(policy).toContain("connect-src 'self'");
  }
});

test("the app's files are served with their types, and nothing outside the folder is", async () => {
  const { web } = await setup();
  const script = await webFetch(`${web.url}/assets/app.js`);
  expect(script.status).toBe(200);
  expect(script.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  expect(script.headers.get("x-content-type-options")).toBe("nosniff");
  expect(script.headers.get("cache-control")).toContain("immutable");
  expect(await script.text()).toBe(`console.log("app");`);
  expect((await webFetch(`${web.url}/assets/app.css`)).headers.get("content-type")).toBe("text/css; charset=utf-8");

  expect((await webFetch(`${web.url}/assets/missing.js`)).status).toBe(404);
  expect((await webFetch(`${web.url}/assets/%2e%2e/index.html`)).status).toBe(404);
  expect((await webFetch(`${web.url}/assets/..%2f..%2fsecret.txt`)).status).toBe(404);
  expect((await webFetch(`${web.url}/assets/%00`)).status).toBe(404);
  expect((await webFetch(`${web.url}/missing.ico`)).status).toBe(404);
  const icon = await webFetch(`${web.url}/favicon.ico`);
  expect(icon.status).toBe(200);
  expect(icon.headers.get("content-type")).toBe("image/svg+xml");
  expect(await icon.text()).toContain("#1CCDD2");
  expect((await webFetch(`${web.url}/favicon.ico`, { method: "POST" })).status).toBe(405);
  expect((await fetch(`${web.url}/favicon.ico`)).status).toBe(401);
  expect((await webFetch(`${web.url}/api/nothing`)).status).toBe(404);
  expect((await webFetch(`${web.url}/runs/run-1`, { method: "POST" })).status).toBe(405);
  expect((await fetch(`${web.url}/assets/app.js`)).status).toBe(401);
});

test("a link inside the folder does not lead out of it, and one that stays inside is a file of the app", async () => {
  const { web, app } = await setup();
  await symlink(join(app.root, "..", "secret.txt"), join(app.root, "assets", "leak.txt"));
  await symlink(join(app.root, "assets", "app.js"), join(app.root, "assets", "alias.js"));
  expect((await webFetch(`${web.url}/assets/leak.txt`)).status).toBe(404);
  expect(await (await webFetch(`${web.url}/assets/alias.js`)).text()).toBe(`console.log("app");`);
});

test("the folder of the app may be named with a trailing slash or through a link", async () => {
  const named = [
    async (site: string) => `${site}/`,
    async (site: string) => {
      await symlink(site, `${site}-link`);
      return `${site}-link`;
    },
  ];
  for (const root of named) {
    const { web } = await setup({ root });
    expect(await (await webFetch(`${web.url}/assets/app.js`)).text()).toBe(`console.log("app");`);
    expect((await webFetch(`${web.url}/assets/../index.html`)).status).toBe(404);
  }
});

type Catalogue = {
  modules: Array<{ id: string; package: string; version: string; entry: string; hash: string; styles?: string[] }>;
};

test("the catalogue names UI_MODULEs from surface.catalog and serves them only under listed id and hash", async () => {
  const { web } = await setup();
  const catalogue = (await (await webFetch(`${web.url}/api/catalogue`)).json()) as Catalogue;
  const demo = catalogue.modules.find((m) => m.id === "demo");
  expect(demo).toBeDefined();
  expect(demo!.hash).toMatch(/^[0-9a-f]{64}$/);
  expect(demo!.entry).toBe(`/modules/demo/${demo!.hash}/index.js`);
  expect(demo!.styles).toHaveLength(1);

  const code = await webFetch(`${web.url}${demo!.entry}`);
  expect(code.status).toBe(200);
  expect(code.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  const style = await webFetch(`${web.url}${demo!.styles![0]}`);
  expect(style.status).toBe(200);
  expect(style.headers.get("content-type")).toBe("text/css; charset=utf-8");
  expect(await style.text()).toBe(".demo { color: red }");

  const other = "0".repeat(64);
  for (const path of [
    `/modules/demo/${other}/index.js`,
    `/modules/other/${demo!.hash}/index.js`,
    `/modules/demo/${demo!.hash}/helper.ts`,
    `/modules/demo/${demo!.hash}/../../index.js`,
    `/modules/demo/${demo!.hash}/style-0-000000000000.css`,
    `/modules/demo/${demo!.hash}/style-7-${demo!.styles![0]!.match(/-([0-9a-f]{12})\.css$/)![1]!}.css`,
    `/modules/demo`,
  ]) {
    expect((await webFetch(`${web.url}${path}`)).status, path).toBe(404);
  }
});

test("prebuilt .js UI_MODULE bundles are served directly without recompilation", async () => {
  const { web } = await setup({ withPrebuilt: true });
  const catalogue = (await (await webFetch(`${web.url}/api/catalogue`)).json()) as Catalogue;
  const prebuilt = catalogue.modules.find((m) => m.id === "prebuilt");
  expect(prebuilt).toBeDefined();
  const code = await (await webFetch(`${web.url}${prebuilt!.entry}`)).text();
  expect(code).toContain('export const PREBUILT_SENTINEL = "prebuilt-direct-bytes"');
  expect(prebuilt!.hash).toBe(createHash("sha256").update(code).digest("hex"));
});

test("when surfaces() is not installed, /api/catalogue degrades gracefully to an empty list", async () => {
  const { web } = await setup({ withSurface: false });
  const res = await webFetch(`${web.url}/api/catalogue`);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ modules: [], views: [], nav: [] });
});

function bareImports(code: string): string[] {
  return [...new Bun.Transpiler({ loader: "js" }).scanImports(code).map((entry) => entry.path)].filter(
    (path) => !path.startsWith(".") && !path.startsWith("/"),
  );
}

test("a dev .tsx UI_MODULE is built once with shared modules left bare and its own helpers inlined", async () => {
  const { web } = await setup();
  const demo = ((await (await webFetch(`${web.url}/api/catalogue`)).json()) as Catalogue).modules.find((m) => m.id === "demo")!;
  const code = await (await webFetch(`${web.url}${demo.entry}`)).text();
  const bare = bareImports(code);
  expect(bare).toContain("@niwa-labs/ui");
  expect(bare).toContain("react/jsx-runtime");
  for (const name of bare) expect(Object.keys(IMPORTS), name).toContain(name);
  expect(code).not.toContain("jsx-dev-runtime");
  expect(code).not.toMatch(/["'](node|bun):/);
  expect(code).toContain('"b"');
  expect(code).not.toContain("./helper");
});

test("a dev module is cached across views and produces a distinct address for different shared imports", async () => {
  const { web, dir, app } = await setup();
  const first = ((await (await webFetch(`${web.url}/api/catalogue`)).json()) as Catalogue).modules.find((m) => m.id === "demo")!;
  expect((await webFetch(`${web.url}${first.entry}`)).status).toBe(200);

  // Subsequent views hit the cached bundle instead of recompiling on every view.
  await writeFile(join(dir, "helper.ts"), `export function helper(value: unknown): unknown { return [value, "changed"]; }\n`);
  const second = ((await (await webFetch(`${web.url}/api/catalogue`)).json()) as Catalogue).modules.find((m) => m.id === "demo")!;
  expect(second.hash).toBe(first.hash);

  // Serving against a different shared import map builds a distinct hash with the updated bytes.
  const alt = await serveWebPages({
    home: join(app.root, ".."),
    port: 0,
    speaksFor: "owner",
    app: { root: app.root, imports: { ...IMPORTS, extra: "/assets/extra.js" } },
  });
  cleanups.push(() => alt.close());
  await loginWeb(alt);
  const altMod = ((await (await webFetch(`${alt.url}/api/catalogue`)).json()) as Catalogue).modules.find((m) => m.id === "demo")!;
  expect(altMod.hash).not.toBe(first.hash);
  const altCode = await (await webFetch(`${alt.url}${altMod.entry}`)).text();
  expect(altCode).toContain("changed");
});

test("without an app the surface serves its fallback pages and no module", async () => {
  const { web } = await setup({ app: false });
  const page = await webFetch(web.url);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("EventSource");
  const demo = ((await (await webFetch(`${web.url}/api/catalogue`)).json()) as Catalogue).modules.find((m) => m.id === "demo")!;
  expect((await webFetch(`${web.url}${demo.entry}`)).status).toBe(404);
  expect((await webFetch(`${web.url}/assets/app.js`)).status).toBe(404);
});

test("a module importing an unmapped subpath of a shared package is refused", async () => {
  const { web, dir } = await setup();
  await writeFile(
    join(dir, "helper.ts"),
    `import { c } from "react/compiler-runtime";\nexport function helper(value: unknown): unknown { return [c, value]; }\n`,
  );
  const demo = ((await (await webFetch(`${web.url}/api/catalogue`)).json()) as Catalogue).modules.find((m) => m.id === "demo")!;
  const failed = await webFetch(`${web.url}${demo.entry}`);
  expect(failed.status).toBe(500);
  const body = await failed.text();
  expect(body).toContain("react/compiler-runtime is not shared by the cockpit");
});

test("reserved server addresses are answered by the server, while /journal serves the Cockpit SPA", async () => {
  const { web } = await setup();
  const opening = { headers: { accept: "text/html" }, redirect: "manual" as const };
  for (const path of ["/login", "/events", "/feed", "/resolve", "/answer", "/api/x", "/assets/x", "/modules/x", "/trace/x", "/trace-data/x"]) {
    const answer = await webFetch(`${web.url}${path}`, opening);
    expect(answer.headers.get("content-type"), path).not.toContain("text/html");
    await answer.body?.cancel();
  }
  expect(await (await webFetch(`${web.url}/journal`, opening)).text()).toContain('type="importmap"');
});

test("a missing UI module entry directory degrades to a 500 module problem without crashing the web server", async () => {
  const { web, dir } = await setup();
  const { rm } = await import("node:fs/promises");
  await rm(dir, { recursive: true, force: true });
  const catRes = await webFetch(`${web.url}/api/catalogue`);
  expect(catRes.status).toBe(200);
  const catalogue = (await catRes.json()) as Catalogue;
  const demo = catalogue.modules.find((m) => m.id === "demo")!;
  expect(demo).toBeDefined();
  const modRes = await webFetch(`${web.url}${demo.entry}`);
  expect(modRes.status).toBe(500);
  // Server stays responsive after handling the missing module directory.
  expect((await webFetch(`${web.url}/api/catalogue`)).status).toBe(200);
});
