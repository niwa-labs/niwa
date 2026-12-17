// Sandboxed App Host Page (`/a/<id>/`, `/a/<id>/<digest>/`), strict CSP & HTML assembly,
// removal of legacy `/a/_/niwa.js` and on-the-fly `.tsx` compilation, parent binary files API
// (`/api/apps/<id>/files`), and viewing-session broker endpoints (`/api/app-broker/*`).

import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { action } from "@niwa-labs/core";
import { createNiwa, kv, loginWeb, plugin, tempHome, webFetch } from "@niwa-labs/testing";

import {
  assembleSandboxedAppDocument,
  buildSandboxedAppCsp,
  isSafeAppFilename,
  MAX_APP_FILE_BYTES,
  validateAndHashSandboxedHtml,
  type WebServer,
} from "../src/index.ts";
import { serveWebPages } from "./fixtures/serve-web.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface StoredAppSpec {
  id: string;
  version: string;
  generation: number;
  title: string;
  builtHtml: string;
  fullAccessPlugins?: string[];
  filesEnabled?: boolean;
  versions?: Array<{ version: string; active: boolean; approvalStatus: "approved" | "pendingApproval" | "rejected" }>;
}

function writeStoredApp(home: string, spec: StoredAppSpec): void {
  const versionDir = join(home, "apps", spec.id, spec.version);
  mkdirSync(join(versionDir, "_built"), { recursive: true });
  writeFileSync(join(versionDir, "_built", "document.html"), spec.builtHtml, "utf8");
  writeFileSync(
    join(home, "apps", spec.id, `${spec.version}.json`),
    JSON.stringify({
      id: spec.id,
      version: spec.version,
      entry: "index.html",
      builtEntry: "_built/document.html",
      title: spec.title,
      createdAt: Date.now(),
    }),
    "utf8",
  );
}

async function setupAppWorld(
  initialApps: Record<string, StoredAppSpec>,
  options: { readonly compactAppIds?: readonly string[] } = {},
): Promise<{
  home: string;
  web: WebServer;
  apps: Record<string, StoredAppSpec>;
}> {
  const home = await tempHome();
  const appsState: Record<string, StoredAppSpec> = { ...initialApps };
  for (const spec of Object.values(appsState)) {
    writeStoredApp(home.path, spec);
  }

  const host = createNiwa({ home: home.path });
  host.use(
    kv(),
    plugin("apps-stub", (api) => {
      api.action(
        action("app.get", {
          description: "Stub app.get for web gateway tests",
          input: z.object({ id: z.string(), versions: z.boolean().optional(), versionLimit: z.number().optional() }),
          output: z.any(),
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: ({ id }) => {
            const spec = appsState[id];
            if (!spec) throw new Error(`unknown app ${id}`);
            return {
              id: spec.id,
              version: spec.version,
              head: spec.version,
              generation: spec.generation,
              title: spec.title,
              removed: false,
              versions: spec.versions ?? [{ version: spec.version, active: true, approvalStatus: "approved" }],
              policy: {
                fullAccessPlugins: spec.fullAccessPlugins ?? [],
                approvedActions: [],
                capabilities: {
                  state: true,
                  files: spec.filesEnabled ?? true,
                  workflows: false,
                  sessions: false,
                  requests: false,
                },
                workflowBindings: {},
                approvalStatus: "approved",
                external: [],
              },
            };
          },
        }),
      );
      api.action(
        action("app.report", {
          description: "Stub app.report",
          input: z.any(),
          output: z.any(),
          recovery: "repeat",
          effect: "record",
          world: "niwa",
          run: () => ({ id: 1 }),
        }),
      );
    }),
  );
  await host.serve();
  const web = await serveWebPages({
    home: home.path,
    port: 0,
    speaksFor: "owner",
    ...(options.compactAppIds === undefined ? {} : { compactAppIds: options.compactAppIds }),
  });
  await loginWeb(web);
  cleanups.push(async () => {
    await web.close();
    await host.close();
    await home.cleanup();
  });
  return { home: home.path, web, apps: appsState };
}

function unescapeHtmlAttr(raw: string): string {
  return raw
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

test("legacy /a/_/niwa.js is permanently removed (404) and raw .tsx view compilation is absent", async () => {
  const v1 = createHash("sha256").update("v1").digest("hex");
  const { web } = await setupAppWorld({
    counter: {
      id: "counter",
      version: v1,
      generation: 1,
      title: "Counter",
      builtHtml: `<!doctype html><html><head><title>Counter</title></head><body><button id="b">0</button><script type="module">console.log("hi");</script></body></html>`,
    },
  });

  expect((await webFetch(`${web.url}/a/_/niwa.js`)).status).toBe(404);
  expect((await webFetch(`${web.url}/a/_/niwa.css`)).status).toBe(404);
  expect((await webFetch(`${web.url}/a/counter/app.tsx`)).status).toBe(404);
  // Trusted parent host script IS served under /assets/niwa-app-host.js.
  const hostJs = await webFetch(`${web.url}/assets/niwa-app-host.js`);
  expect(hostJs.status).toBe(200);
  expect(hostJs.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
});

test("/a/<id>/ serves trusted parent wrapper with sandbox='allow-scripts' (NO allow-same-origin, NO cookie) and strict hashed CSP before author code", async () => {
  const v1 = createHash("sha256").update("counter-v1").digest("hex");
  const { web } = await setupAppWorld({
    counter: {
      id: "counter",
      version: v1,
      generation: 1,
      title: "Counter App",
      fullAccessPlugins: ["forge", "memory"],
      builtHtml: `<!doctype html><html><head><title>Counter App</title></head><body><button id="count">0</button><script type="module">window.niwa.state.get("n");</script></body></html>`,
    },
  });

  // Unauthenticated access denied (401).
  expect((await fetch(`${web.url}/a/counter/`)).status).toBe(401);

  const res = await webFetch(`${web.url}/a/counter/`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
  const html = await res.text();

  // Trusted standalone frame renders app title, short digest/gen, permissions badge, and back/close link.
  expect(html).toContain("Counter App");
  expect(html).toContain(`gen 1 · ${v1.slice(0, 8)}`);
  expect(html).toContain("Полный доступ: forge, memory");
  expect(html).toContain("/assets/niwa-app-host.js");
  // NO legacy Cockpit importmap in standalone app host!
  expect(html).not.toContain('type="importmap"');

  // Strict sandbox attribute: ONLY allow-scripts!
  const iframeMatch = /<iframe\b([^>]*)\bdata-frame-url="([^"]*)"/i.exec(html);
  expect(iframeMatch).not.toBeNull();
  const attrs = iframeMatch![1]!;
  expect(attrs).toContain('sandbox="allow-scripts"');
  expect(attrs).not.toContain("allow-same-origin");
  expect(attrs).not.toContain("allow-forms");
  expect(attrs).not.toContain("allow-top-navigation");
  expect(attrs).not.toContain("allow-popups");
  expect(attrs).not.toContain("allow-downloads");

  expect(html).not.toContain('window.niwa.state.get("n")');
  expect(res.headers.get("content-security-policy")).toContain("script-src 'self';");
  const frameUrl = web.url + unescapeHtmlAttr(iframeMatch![2]!);
  expect((await webFetch(frameUrl, { headers: { "sec-fetch-dest": "document" } })).status).toBe(404);
  const frame = await webFetch(frameUrl);
  expect(frame.headers.get("cache-control")).toBe("no-store");
  expect(frame.status).toBe(200);
  expect(frame.headers.get("content-security-policy")).toContain("sandbox allow-scripts; frame-ancestors 'self'");
  expect((await webFetch(frameUrl)).status).toBe(404);
  const srcdoc = await frame.text();
  // Zero cookie value or session secret leaked into srcdoc!
  const loginSecret = new URL(web.loginUrl).searchParams.get("secret") ?? "";
  expect(loginSecret.length).toBeGreaterThan(10);
  expect(srcdoc).not.toContain(loginSecret);
  expect(srcdoc).not.toContain("avs_");

  // CSP meta tag appears BEFORE author code and forbids network/frames/objects/forms/base/unsafe-inline scripts.
  const cspMetaMatch = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/i.exec(srcdoc);
  expect(cspMetaMatch).not.toBeNull();
  const csp = unescapeHtmlAttr(cspMetaMatch![1]!);
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("connect-src 'none'");
  expect(csp).toContain("frame-src 'none'");
  expect(csp).toContain("object-src 'none'");
  expect(csp).toContain("form-action 'none'");
  expect(csp).toContain("base-uri 'none'");
  const scriptSrcDirective = csp.split(";").find((d) => d.trim().startsWith("script-src")) ?? "";
  expect(scriptSrcDirective).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+' 'sha256-[A-Za-z0-9+/=]+'/);
  expect(scriptSrcDirective).not.toContain("'unsafe-inline'");
  expect(scriptSrcDirective).not.toContain("'unsafe-eval'");

  // Bootstrap meta + script appear AFTER CSP meta and BEFORE author script!
  const cspIdx = srcdoc.indexOf('http-equiv="Content-Security-Policy"');
  const bootstrapIdx = srcdoc.indexOf('name="niwa-bootstrap"');
  const authorIdx = srcdoc.indexOf('window.niwa.state.get("n")');
  expect(cspIdx).toBeGreaterThan(-1);
  expect(bootstrapIdx).toBeGreaterThan(cspIdx);
  expect(authorIdx).toBeGreaterThan(bootstrapIdx);

  // Embedded Cockpit mode (?embed=1) omits redundant standalone chrome bar.
  const embedHtml = await (await webFetch(`${web.url}/a/counter/?embed=1`)).text();
  expect(embedHtml).not.toContain('data-slot="app-host-bar"');
  expect(embedHtml).toContain('sandbox="allow-scripts"');
});

test("validateAndHashSandboxedHtml rejects inline event handlers, javascript: URLs, nested iframes, and external scripts", () => {
  const badCases = [
    `<button onclick="alert(1)">x</button>`,
    `<img src="data:image/png;base64,AA" onerror="fetch('https://evil.test')">`,
    `<a href="javascript:alert(1)">click</a>`,
    `<iframe src="https://evil.test"></iframe>`,
    `<script src="https://cdn.evil.test/x.js"></script>`,
    `<base href="https://evil.test/">`,
  ];
  for (const html of badCases) {
    const res = validateAndHashSandboxedHtml(html);
    expect(res.ok, html).toBe(false);
    expect(res.problems.length).toBeGreaterThan(0);
  }

  const good = validateAndHashSandboxedHtml(`<!doctype html><html><body><button id="b">ok</button><script>console.log(1)</script></body></html>`);
  expect(good.ok).toBe(true);
  expect(good.scriptHashes).toHaveLength(1);
  const csp = buildSandboxedAppCsp(good.scriptHashes);
  expect(csp).toContain("connect-src 'none'");
  expect(csp).toContain(good.scriptHashes[0]!);

  const assembled = assembleSandboxedAppDocument({
    authorHtml: `<!doctype html><html><head><title>T</title></head><body><script>1+1</script></body></html>`,
    bootstrapCode: `window.__boot = true;`,
    bootstrapCspHash: `'sha256-${createHash("sha256").update("window.__boot = true;").digest("base64")}'`,
    handshakeNonce: "nonce-123",
  });
  expect(assembled.ok).toBe(true);
});

test("pinned digest /a/<id>/<digest>/ opens strictly read-only and refuses mutating broker RPCs", async () => {
  const v1 = createHash("sha256").update("v1-pinned").digest("hex");
  const v2 = createHash("sha256").update("v2-active").digest("hex");
  const { home, web } = await setupAppWorld({
    notes: {
      id: "notes",
      version: v2,
      generation: 2,
      title: "Notes v2",
      builtHtml: `<!doctype html><html><body>v2</body></html>`,
      versions: [
        { version: v2, active: true, approvalStatus: "approved" },
        { version: v1, active: false, approvalStatus: "approved" },
      ],
    },
  });
  // Write v1 artifact to disk as well.
  writeStoredApp(home, {
    id: "notes",
    version: v1,
    generation: 1,
    title: "Notes v1",
    builtHtml: `<!doctype html><html><body>v1 pinned body</body></html>`,
  });

  const pinnedRes = await webFetch(`${web.url}/a/notes/${v1}/`);
  expect(pinnedRes.status).toBe(200);
  const pinnedHtml = await pinnedRes.text();
  expect(pinnedHtml).toContain("Только чтение (закреплённая версия)");
  const child = /data-frame-url="([^"]+)"/.exec(pinnedHtml);
  expect(await (await webFetch(web.url + child![1]!)).text()).toContain("v1 pinned body");

  // Extract viewing session id from parent config script and verify broker enforces readOnly!
  const cfgMatch = /id="niwa-host-config"[^>]*>([\s\S]*?)<\/script>/.exec(pinnedHtml);
  expect(cfgMatch).not.toBeNull();
  const cfg = JSON.parse(cfgMatch![1]!) as { viewSessionId: string; readOnly: boolean; digest: string };
  expect(cfg.readOnly).toBe(true);
  expect(cfg.digest).toBe(v1);

  // Reading KV succeeds, writing KV is denied on a pinned read-only session!
  const readRpc = await webFetch(`${web.url}/api/app-broker/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ session: cfg.viewSessionId, op: "state.get", args: { key: "k" } }),
  });
  expect(readRpc.status).toBe(200);
  expect(((await readRpc.json()) as { ok: boolean }).ok).toBe(true);

  const writeRpc = await webFetch(`${web.url}/api/app-broker/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ session: cfg.viewSessionId, op: "state.set", args: { key: "k", value: 1 } }),
  });
  expect(writeRpc.status).toBe(200);
  const writeBody = (await writeRpc.json()) as { ok: boolean; error?: { code: string } };
  expect(writeBody.ok).toBe(false);
  expect(writeBody.error?.code).toBe("denied");
});

test("parent-side /api/apps/<id>/files handles binary upload/list/read/delete, rejects traversal & active execution, and enforces 25 MiB limit", async () => {
  const v1 = createHash("sha256").update("files-v1").digest("hex");
  const { web } = await setupAppWorld({
    vault: {
      id: "vault",
      version: v1,
      generation: 1,
      title: "Vault",
      builtHtml: `<!doctype html><html><body>vault</body></html>`,
    },
  });

  // Safe filename validation checks.
  expect(isSafeAppFilename("report.pdf")).toBe(true);
  expect(isSafeAppFilename("../secret.txt")).toBe(false);
  expect(isSafeAppFilename(".hidden")).toBe(false);
  expect(isSafeAppFilename("sub/file.txt")).toBe(false);
  expect(MAX_APP_FILE_BYTES).toBe(25 * 1024 * 1024);

  // Unauthenticated rejected.
  expect((await fetch(`${web.url}/api/apps/vault/files`)).status).toBe(401);

  // Upload an HTML file — served strictly as attachment + sandbox CSP (never executed on trusted origin!).
  const payload = new TextEncoder().encode("<html><script>alert(1)</script></html>");
  const up = await webFetch(`${web.url}/api/apps/vault/files?name=upload.html`, {
    method: "POST",
    headers: { "content-type": "text/html" },
    body: payload,
  });
  expect(up.status).toBe(200);
  const meta = (await up.json()) as { name: string; size: number };
  expect(meta.name).toBe("upload.html");
  expect(meta.size).toBe(payload.byteLength);

  // List returns uploaded file.
  const list = (await (await webFetch(`${web.url}/api/apps/vault/files`)).json()) as { files: Array<{ name: string }> };
  expect(list.files.map((f) => f.name)).toEqual(["upload.html"]);

  // Read forces attachment + nosniff + sandbox CSP for active types.
  const dl = await webFetch(`${web.url}/api/apps/vault/files/upload.html`);
  expect(dl.status).toBe(200);
  expect(dl.headers.get("content-disposition")).toContain("attachment");
  expect(dl.headers.get("x-content-type-options")).toBe("nosniff");
  expect(dl.headers.get("content-security-policy")).toBe("sandbox");
  expect(new Uint8Array(await dl.arrayBuffer())).toEqual(payload);

  // Traversal & invalid filenames rejected.
  expect((await webFetch(`${web.url}/api/apps/vault/files?name=../escape.txt`, { method: "POST", body: "x" })).status).toBe(400);
  expect((await webFetch(`${web.url}/api/apps/vault/files/%2e%2e%2fsecret`)).status).toBe(400);

  // Delete removes file cleanly.
  const del = await webFetch(`${web.url}/api/apps/vault/files/upload.html`, { method: "DELETE" });
  expect(del.status).toBe(200);
  expect((await webFetch(`${web.url}/api/apps/vault/files/upload.html`)).status).toBe(404);
});

test("an existing file for an unapproved release cannot open by digest", async () => {
  const active = "a".repeat(64), pending = "b".repeat(64);
  const spec = {id:"closed",generation:1,title:"Fixture",builtHtml:"<title>Private</title>"};
  const {web,home} = await setupAppWorld({closed:{...spec,version:active,versions:[
    {version:active,active:true,approvalStatus:"approved"},
    {version:pending,active:false,approvalStatus:"pendingApproval"},
  ]}});
  writeStoredApp(home,{...spec,version:pending});
  expect((await webFetch(web.url+"/a/closed/"+pending+"/")).status).toBe(404);
  expect((await webFetch(web.url+"/a/_/frame/invalid")).status).toBe(404);
});

test("configured compactAppIds use compact chrome with original permission badge and sandbox, while unconfigured apps keep standard chrome", async () => {
  const configuredId = "project-atlas";
  const otherId = "custom-board";
  const configuredVersion = createHash("sha256").update(configuredId).digest("hex");
  const otherVersion = createHash("sha256").update(otherId).digest("hex");
  const { web } = await setupAppWorld(
    {
      [configuredId]: { id: configuredId, version: configuredVersion, generation: 1, title: "Карта", builtHtml: "<html><head></head><body></body></html>" },
      [otherId]: { id: otherId, version: otherVersion, generation: 1, title: "Доска", builtHtml: "<html><head></head><body></body></html>" },
    },
    { compactAppIds: [configuredId] },
  );

  const compactHtml = await (await webFetch(web.url + "/a/" + configuredId + "/")).text();
  expect(compactHtml).toContain('class="niwa-frame-bar compact"');
  expect(compactHtml).toContain('data-slot="permissions-badge"');
  expect(compactHtml).toContain('sandbox="allow-scripts"');
  expect(compactHtml).not.toContain("allow-same-origin");
  expect(compactHtml).toContain('"compactChrome":true');

  const standardHtml = await (await webFetch(web.url + "/a/" + otherId + "/")).text();
  expect(standardHtml).toContain('class="niwa-frame-bar"');
  expect(standardHtml).not.toContain('class="niwa-frame-bar compact"');
  expect(standardHtml).not.toContain('"compactChrome":true');
});
