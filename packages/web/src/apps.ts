/**
 * apps.ts — Niwa Apps static gateway, active redirect, HTML bridge/import-map injection,
 * on-the-fly `.ts`/`.tsx` compilation, and per-app binary file storage.
 *
 * Boundary rule: this module never imports `@niwa-labs/apps`. It talks to the host exclusively
 * via generic `api.call("app.get", ...)` and reads/writes `<home>/apps/<id>/...` directly.
 */

import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import { actionName } from "@niwa-labs/core";
import type { NiwaApi } from "@niwa-labs/client";

import { typeOf } from "./app.ts";
import type { WebApp } from "./app.ts";
import { NIWA_THEME_CSS } from "./apps-theme.ts";
import { isDenied } from "./denial.ts";

/** URL prefix for served Niwa Apps and shared app bridge assets (`/a/_/...`). */
export const APPS_PREFIX = "/a/";

/** URL prefix for per-app file storage (`/api/apps/<id>/files`). */
export const APP_FILES_PREFIX = "/api/apps/";

/** Lowercase app identifier pattern aligned with `@niwa-labs/apps` (`AppId`). */
export const APP_ID_RE = /^[a-z0-9][a-z0-9.-]*$/;

/** Validate an app identifier using the exact same rules as `@niwa-labs/apps` `AppId`. */
export function isValidAppId(id: string): boolean {
  return (
    id.length >= 1 &&
    id.length <= 64 &&
    APP_ID_RE.test(id) &&
    id !== "_" &&
    !id.includes("..") &&
    !id.endsWith(".") &&
    !id.endsWith("-")
  );
}

/** Content-addressed version hash (sha256 hex). */
export const APP_VERSION_RE = /^[0-9a-f]{64}$/;

/** Maximum uploaded file size for `/api/apps/<id>/files` (25 MiB). */
export const MAX_APP_FILE_BYTES = 25 * 1024 * 1024;

/** Maximum compiled TS/TSX modules retained in the in-memory LRU cache. */
const MAX_SCRIPT_CACHE_ENTRIES = 500;

/** Immutable cache header for content-addressed non-HTML static assets and compiled modules. */
const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";

/** Shared Cockpit modules exposed to TSX/React apps via import map and marked external during bundling. */
export const APP_SHARED_MODULES = [
  "react",
  "react-dom",
  "react-dom/client",
  "react/jsx-runtime",
  "react/compiler-runtime",
  "@niwa-labs/ui-kit",
] as const;

const APP_SHARED_SET: ReadonlySet<string> = new Set(APP_SHARED_MODULES);

const BRIDGE_ENTRY_PATH = fileURLToPath(new URL("./bridge-entry.ts", import.meta.url));

const AppManifestSchema = z.object({
  id: z.string().optional(),
  version: z.string().optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  entry: z.string().min(1).optional(),
  author: z.string().optional(),
  workflows: z.record(z.string(), z.string()).optional(),
  external: z.array(z.string()).optional(),
  files: z.record(z.string(), z.string()).optional(),
});

type AppManifest = z.output<typeof AppManifestSchema>;

const ActiveAppInfoSchema = z.object({
  id: z.string().optional(),
  version: z.string().optional(),
  head: z.string().optional(),
  title: z.string().optional(),
  author: z.string().nullable().optional(),
  workflows: z.record(z.string(), z.string()).optional(),
});

export interface AppBootstrapMeta {
  readonly id: string;
  readonly version: string;
  readonly title: string;
  readonly author?: string;
  readonly workflows: Readonly<Record<string, string>>;
}

export interface AppGatewayContext {
  readonly home: string;
  readonly api: NiwaApi;
  readonly app: WebApp | undefined;
  readonly apps: AppGateway;
}

type BuildOutcome = { readonly code: string } | { readonly problem: string };

const SCRIPT_EXTENSIONS = new Set([".ts", ".tsx"]);
const HTML_EXTENSIONS = new Set([".html", ".htm"]);
const RESOLVE_CANDIDATES = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".json", "/index.ts", "/index.tsx", "/index.js", "/index.jsx"];

const INLINE_SAFE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/x-icon",
  "application/pdf",
  "text/plain; charset=utf-8",
  "text/csv; charset=utf-8",
  "text/markdown; charset=utf-8",
  "application/json; charset=utf-8",
  "audio/mpeg",
  "audio/wav",
  "video/mp4",
  "video/webm",
  "font/woff",
  "font/woff2",
]);

const ACTIVE_CONTENT_TYPES = new Set([
  "text/html; charset=utf-8",
  "image/svg+xml",
  "text/javascript; charset=utf-8",
  "application/javascript; charset=utf-8",
  "application/xml; charset=utf-8",
]);

const BASE_APP_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "SAMEORIGIN",
  "referrer-policy": "no-referrer",
} as const;

/** Validate an uploaded/stored filename: single clean path segment with no traversal, separators, or leading dot. */
export function isSafeAppFilename(name: string | null | undefined): name is string {
  if (typeof name !== "string") return false;
  if (name.length === 0 || name.length > 255) return false;
  if (name === "." || name === ".." || name.startsWith(".")) return false;
  if (/[/\\\x00-\x1f\x7f]/.test(name)) return false;
  return basename(name) === name;
}

/** Extract valid `http:` / `https:` origins from an optional manifest `external` array. */
function validExternalOrigins(external: readonly string[] | undefined): string[] {
  if (!external || external.length === 0) return [];
  const origins: string[] = [];
  for (const entry of external) {
    try {
      const parsed = new URL(entry);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        origins.push(parsed.origin);
      }
    } catch {
      // Ignore malformed origin entries.
    }
  }
  return [...new Set(origins)];
}

/**
 * Local-friendly CSP for Niwa Apps under `/a/*`.
 *
 * By default allows inline scripts/styles and external HTTPS/HTTP CDNs for smooth local authoring,
 * while restricting framing to `'self'`. When the version manifest explicitly sets a non-empty
 * `external` array of origins, external `script-src`, `style-src`, `connect-src`, `img-src`, and
 * `font-src` are restricted to `'self'` plus those origins.
 */
export function userAppPolicy(external?: readonly string[]): string {
  const hasExplicitExternal = Array.isArray(external) && external.length > 0;
  if (hasExplicitExternal) {
    const origins = validExternalOrigins(external);
    const ext = origins.length > 0 ? ` ${origins.join(" ")}` : "";
    return [
      "default-src 'self'",
      `script-src 'self' 'unsafe-inline'${ext}`,
      `style-src 'self' 'unsafe-inline'${ext}`,
      `img-src 'self' data: blob:${ext}`,
      `font-src 'self' data:${ext}`,
      `connect-src 'self'${ext}`,
      `media-src 'self' data: blob:${ext}`,
      "frame-src 'self'",
      "base-uri 'self'",
      "frame-ancestors 'self'",
    ].join("; ");
  }
  return [
    "default-src 'self' https: data: blob:",
    "script-src 'self' 'unsafe-inline' https: http:",
    "style-src 'self' 'unsafe-inline' https: http:",
    "img-src 'self' data: blob: https: http:",
    "font-src 'self' data: https: http:",
    "connect-src 'self' https: http: ws: wss:",
    "media-src 'self' data: blob: https: http:",
    "frame-src 'self'",
    "base-uri 'self'",
    "frame-ancestors 'self'",
  ].join("; ");
}

/** Serialize JSON safely for embedding inside an inline `<script>` element. */
export function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sharedImportsForApp(cockpit: WebApp | undefined): Record<string, string> {
  if (cockpit === undefined) return {};
  const mapped: Record<string, string> = {};
  for (const name of APP_SHARED_MODULES) {
    const target = cockpit.imports[name];
    if (typeof target === "string" && target.length > 0) mapped[name] = target;
  }
  return mapped;
}

function appUsesTsxOrReact(html: string, manifest: AppManifest, entryIsScript: boolean): boolean {
  if (entryIsScript) return true;
  if (manifest.files !== undefined && Object.keys(manifest.files).some((file) => SCRIPT_EXTENSIONS.has(extname(file).toLowerCase()))) {
    return true;
  }
  if (/\.tsx?(?:["'?#\s>]|$)/i.test(html)) return true;
  if (/["'](?:react(?:\/jsx-runtime|\/compiler-runtime|-dom(?:\/client)?)?|@niwa-labs\/ui-kit)["']/.test(html)) return true;
  return false;
}

/**
 * Inject bootstrap metadata (`window.__NIWA_APP__`), bridge script (`/a/_/niwa.js`), and optional
 * Cockpit shared-module import map into an app HTML document.
 */
export function injectAppHtml(
  template: string,
  meta: AppBootstrapMeta,
  sharedImports?: Readonly<Record<string, string>>,
): string {
  const parts: string[] = [];
  if (sharedImports !== undefined && Object.keys(sharedImports).length > 0) {
    parts.push(`<script type="importmap">${safeInlineJson({ imports: sharedImports })}</script>`);
  }
  parts.push(`<script>window.__NIWA_APP__ = ${safeInlineJson(meta)};</script>`);
  parts.push(`<script src="/a/_/niwa.js"></script>`);
  const injected = parts.join("");

  if (/<head(?:\s[^>]*)?>/i.test(template)) {
    return template.replace(/<head(?:\s[^>]*)?>/i, (head) => `${head}${injected}`);
  }
  if (/<!doctype[^>]*>\s*<html(?:\s[^>]*)?>/i.test(template)) {
    return template.replace(/<!doctype[^>]*>\s*<html(?:\s[^>]*)?>/i, (prefix) => `${prefix}${injected}`);
  }
  if (/<!doctype[^>]*>/i.test(template)) {
    return template.replace(/<!doctype[^>]*>/i, (doctype) => `${doctype}${injected}`);
  }
  if (/<html(?:\s[^>]*)?>/i.test(template)) {
    return template.replace(/<html(?:\s[^>]*)?>/i, (htmlTag) => `${htmlTag}${injected}`);
  }
  return `${injected}${template}`;
}

/** Build a clean HTML wrapper shell for apps whose manifest `entry` is a `.ts` or `.tsx` module. */
function scriptEntryHtmlShell(entryRelPath: string, title: string): string {
  const encodedPath = entryRelPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/a/_/niwa.css">
</head>
<body>
<div id="root"></div>
<script type="module">
import * as mod from "./${encodedPath}";
const rootEl = document.getElementById("root");
if (typeof mod.default === "function") {
  const [{ createElement }, { createRoot }] = await Promise.all([
    import("react"),
    import("react-dom/client"),
  ]);
  createRoot(rootEl).render(createElement(mod.default));
} else if (typeof mod.mount === "function") {
  mod.mount(rootEl);
}
</script>
</body>
</html>
`;
}

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && !isAbsolute(rel) && rel.split(sep)[0] !== "..";
}

/** Resolve a requested relative path strictly inside `rootDir` (blocks traversal, null bytes, escaping symlinks, and dirs). */
async function containedFile(rootDir: string, rawPath: string): Promise<{ readonly path: string; readonly rel: string } | undefined> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return undefined;
  const normalized = decoded.replace(/^\/+/, "");
  if (normalized === "") return undefined;
  try {
    const root = await realpath(rootDir);
    const candidate = await realpath(join(root, normalized));
    if (!isWithinRoot(root, candidate)) return undefined;
    if (!(await stat(candidate)).isFile()) return undefined;
    return { path: candidate, rel: relative(root, candidate).split(sep).join("/") };
  } catch {
    return undefined;
  }
}

async function resolveConfinedImport(versionRoot: string, baseDir: string, specifier: string): Promise<string> {
  const unresolved = resolve(baseDir, specifier);
  if (!isWithinRoot(versionRoot, unresolved)) {
    throw new Error(`import "${specifier}" escapes the app bundle directory`);
  }
  for (const suffix of RESOLVE_CANDIDATES) {
    const target = `${unresolved}${suffix}`;
    try {
      const real = await realpath(target);
      if (!isWithinRoot(versionRoot, real)) {
        throw new Error(`import "${specifier}" escapes the app bundle directory`);
      }
      if ((await stat(real)).isFile()) return real;
    } catch (error) {
      if (error instanceof Error && error.message.includes("escapes the app bundle directory")) throw error;
    }
  }
  throw new Error(`could not resolve "${specifier}" inside app bundle`);
}

function appBundlerPlugin(versionRoot: string): Bun.BunPlugin {
  return {
    name: "niwa-app-bundler",
    setup(build) {
      build.onResolve({ filter: /.*/ }, async (args) => {
        if (args.importer === "" || args.kind === "entry-point-build" || args.kind === "entry-point-run") return undefined;
        const spec = args.path;
        if (spec.startsWith("node:") || spec.startsWith("bun:")) {
          throw new Error(`built-in module "${spec}" is not available in browser apps`);
        }
        if (/^https?:\/\//.test(spec)) {
          return { path: spec, external: true };
        }
        if (APP_SHARED_SET.has(spec)) {
          return { path: spec, external: true };
        }
        if (spec.startsWith(".") || spec.startsWith("/")) {
          const baseDir = args.importer ? dirname(args.importer) : versionRoot;
          const verified = await resolveConfinedImport(versionRoot, baseDir, spec);
          return { path: verified };
        }
        throw new Error(`module "${spec}" is not shared by Cockpit (shared: ${APP_SHARED_MODULES.join(", ")})`);
      });
    },
  };
}

async function buildBridgeBundle(): Promise<BuildOutcome> {
  const result = await Bun.build({
    throw: false,
    entrypoints: [BRIDGE_ENTRY_PATH],
    target: "browser",
    format: "iife",
    minify: true,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  });
  if (!result.success) {
    return { problem: result.logs.map((log) => log.message).join("\n") || "failed to build niwa.js bridge" };
  }
  const output = result.outputs.find((file) => file.kind === "entry-point") ?? result.outputs[0];
  if (output === undefined) return { problem: "bridge build produced no output" };
  return { code: await output.text() };
}

async function buildAppScript(entryFile: string, versionRoot: string): Promise<BuildOutcome> {
  const result = await Bun.build({
    throw: false,
    entrypoints: [entryFile],
    target: "browser",
    format: "esm",
    plugins: [appBundlerPlugin(versionRoot)],
    minify: false,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    jsx: { runtime: "automatic", importSource: "react", development: false },
  });
  if (!result.success) {
    return { problem: result.logs.map((log) => log.message).join("\n") || "failed to compile app script" };
  }
  const output = result.outputs.find((file) => file.kind === "entry-point") ?? result.outputs[0];
  if (output === undefined) return { problem: "script build produced no output" };
  return { code: await output.text() };
}

/** Caches the compiled browser bridge (`/a/_/niwa.js`) and compiled app `.ts`/`.tsx` modules. */
export class AppGateway {
  #bridge: Promise<BuildOutcome> | undefined;
  readonly #scripts = new Map<string, Promise<BuildOutcome>>();

  /** Build once and cache `/a/_/niwa.js`; retry automatically if a build failed. */
  async bridge(): Promise<BuildOutcome> {
    if (this.#bridge === undefined) {
      const pending = buildBridgeBundle();
      this.#bridge = pending;
      void pending.then((outcome) => {
        if ("problem" in outcome && this.#bridge === pending) this.#bridge = undefined;
      });
    }
    return this.#bridge;
  }

  /** Compile a `.ts`/`.tsx` file inside `<home>/apps/<id>/<version>/` and cache by `<id>/<version>/<relPath>`. */
  async compileScript(id: string, version: string, versionRoot: string, entryFile: string, relPath: string): Promise<BuildOutcome> {
    const key = `${id}/${version}/${relPath}`;
    let pending = this.#scripts.get(key);
    if (pending !== undefined) {
      // Refresh LRU ordering.
      this.#scripts.delete(key);
      this.#scripts.set(key, pending);
      return pending;
    }
    pending = buildAppScript(entryFile, versionRoot);
    this.#scripts.set(key, pending);
    if (this.#scripts.size > MAX_SCRIPT_CACHE_ENTRIES) {
      const oldest = this.#scripts.keys().next().value;
      if (oldest !== undefined) this.#scripts.delete(oldest);
    }
    void pending.then((outcome) => {
      if ("problem" in outcome && this.#scripts.get(key) === pending) this.#scripts.delete(key);
    });
    return pending;
  }
}

async function readVersionManifest(home: string, id: string, version: string): Promise<AppManifest | undefined> {
  const appsRoot = join(home, "apps", id);
  const manifestPath = join(appsRoot, `${version}.json`);
  try {
    const rootReal = await realpath(appsRoot);
    const fileReal = await realpath(manifestPath);
    if (!isWithinRoot(rootReal, fileReal)) return undefined;
    if (!(await stat(fileReal)).isFile()) return undefined;
    const raw = await readFile(fileReal, "utf8");
    const parsed = AppManifestSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return undefined;
    if (parsed.data.id !== undefined && parsed.data.id !== id) return undefined;
    if (parsed.data.version !== undefined && parsed.data.version !== version) return undefined;
    return parsed.data;
  } catch {
    return undefined;
  }
}

function parseActiveAppInfo(raw: unknown): z.output<typeof ActiveAppInfoSchema> | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const candidate = "app" in raw && (raw as { app?: unknown }).app !== null && typeof (raw as { app?: unknown }).app === "object"
    ? (raw as { app: unknown }).app
    : raw;
  const parsed = ActiveAppInfoSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

async function fetchActiveAppInfo(api: NiwaApi, id: string): Promise<z.output<typeof ActiveAppInfoSchema> | undefined> {
  try {
    const raw = await api.call(actionName("app.get"), { id });
    return parseActiveAppInfo(raw);
  } catch (error) {
    if (isDenied(error)) throw error;
    return undefined;
  }
}

async function resolveBootstrapMeta(
  api: NiwaApi,
  id: string,
  version: string,
  manifest: AppManifest,
): Promise<AppBootstrapMeta> {
  let active: z.output<typeof ActiveAppInfoSchema> | undefined;
  try {
    active = await fetchActiveAppInfo(api, id);
  } catch {
    active = undefined;
  }
  const title = active?.title ?? manifest.title ?? id;
  const author = (typeof active?.author === "string" && active.author.length > 0 ? active.author : undefined) ?? manifest.author;
  const workflows = active?.workflows ?? manifest.workflows ?? {};
  return {
    id,
    version,
    title,
    ...(author !== undefined ? { author } : {}),
    workflows,
  };
}

function appText(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...BASE_APP_HEADERS, ...headers },
  });
}

function appJson(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...BASE_APP_HEADERS, ...headers },
  });
}

function isSafeRedirectRest(rest: string): boolean {
  if (rest === "") return true;
  if (/[\r\n\0\\]/.test(rest)) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    return false;
  }
  if (/[\r\n\0\\]/.test(decoded)) return false;
  const segments = decoded.split("/");
  return !segments.some((seg) => seg === "..");
}

/** Handle `GET /a/...` routes: shared bridge/theme assets, active app redirects, and versioned app bundles. */
export async function userAppResponse(context: AppGatewayContext, request: Request, url: URL): Promise<Response> {
  if (request.method !== "GET") {
    return new Response("the method is not allowed here", {
      status: 405,
      headers: { allow: "GET", "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...BASE_APP_HEADERS },
    });
  }

  const pathname = url.pathname;
  if (pathname === "/a" || pathname === "/a/") return appText(404, "there is no such app");

  // Shared bridge and Cockpit theme tokens (`/a/_/...`).
  if (pathname === "/a/_/niwa.js") {
    const built = await context.apps.bridge();
    if ("problem" in built) return appText(500, `the app bridge could not be built: ${built.problem}`);
    return new Response(built.code, {
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "no-cache",
        ...BASE_APP_HEADERS,
      },
    });
  }
  if (pathname === "/a/_/niwa.css") {
    const fonts = context.app?.fontStylesheet;
    const css = fonts ? `@import ${JSON.stringify(fonts)};\n${NIWA_THEME_CSS}` : NIWA_THEME_CSS;
    return new Response(css, {
      headers: {
        "content-type": "text/css; charset=utf-8",
        "cache-control": "no-cache",
        ...BASE_APP_HEADERS,
      },
    });
  }
  if (pathname.startsWith("/a/_/")) return appText(404, "there is no such app asset");

  // Parse `/a/<id>` or `/a/<id>/<second>[/<rest...>]`.
  const afterPrefix = pathname.slice(APPS_PREFIX.length);
  const firstSlash = afterPrefix.indexOf("/");
  const id = firstSlash < 0 ? afterPrefix : afterPrefix.slice(0, firstSlash);
  if (!isValidAppId(id)) return appText(404, "there is no such app");

  const remainder = firstSlash < 0 ? "" : afterPrefix.slice(firstSlash + 1);
  const secondSlash = remainder.indexOf("/");
  const secondSegment = secondSlash < 0 ? remainder : remainder.slice(0, secondSlash);

  // Versioned URL: `/a/<id>/<64-hex>[/...]`
  if (APP_VERSION_RE.test(secondSegment)) {
    const version = secondSegment;
    const manifest = await readVersionManifest(context.home, id, version);
    if (manifest === undefined) return appText(404, "there is no such app version");

    // Ensure trailing slash on version root so relative imports & links resolve inside `<version>/`.
    if (secondSlash < 0) {
      return new Response(null, {
        status: 302,
        headers: {
          location: `/a/${id}/${version}/${url.search}`,
          "cache-control": "no-store",
          ...BASE_APP_HEADERS,
        },
      });
    }

    const subpath = remainder.slice(secondSlash + 1);
    const versionDir = join(context.home, "apps", id, version);
    let versionRoot: string;
    try {
      versionRoot = await realpath(versionDir);
    } catch {
      return appText(404, "there is no such app version");
    }

    const csp = userAppPolicy(manifest.external);
    const isRoot = subpath === "";
    const targetPath = isRoot ? (manifest.entry ?? "index.html") : subpath;
    const resolved = await containedFile(versionRoot, targetPath);
    if (resolved === undefined) return appText(404, "there is no such file");

    const ext = extname(resolved.path).toLowerCase();

    // Manifest entry is `.ts` or `.tsx` -> serve generated HTML wrapper shell at `/a/<id>/<version>/`.
    if (isRoot && SCRIPT_EXTENSIONS.has(ext)) {
      const meta = await resolveBootstrapMeta(context.api, id, version, manifest);
      const shell = scriptEntryHtmlShell(resolved.rel, meta.title);
      const shared = sharedImportsForApp(context.app);
      const body = injectAppHtml(shell, meta, shared);
      return new Response(body, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-cache",
          ...BASE_APP_HEADERS,
          "content-security-policy": csp,
        },
      });
    }

    // On-the-fly `.ts` / `.tsx` compilation.
    if (SCRIPT_EXTENSIONS.has(ext)) {
      const compiled = await context.apps.compileScript(id, version, versionRoot, resolved.path, resolved.rel);
      if ("problem" in compiled) {
        return appText(500, `the app script could not be built: ${compiled.problem}`);
      }
      return new Response(compiled.code, {
        headers: {
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": IMMUTABLE_CACHE,
          ...BASE_APP_HEADERS,
          "content-security-policy": csp,
        },
      });
    }

    // HTML file -> auto-inject bootstrap metadata, bridge script, and optional shared import map.
    if (HTML_EXTENSIONS.has(ext)) {
      const rawHtml = await readFile(resolved.path, "utf8");
      const meta = await resolveBootstrapMeta(context.api, id, version, manifest);
      const needsImportMap = appUsesTsxOrReact(rawHtml, manifest, false);
      const shared = needsImportMap ? sharedImportsForApp(context.app) : undefined;
      const body = injectAppHtml(rawHtml, meta, shared);
      return new Response(body, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-cache",
          ...BASE_APP_HEADERS,
          "content-security-policy": csp,
        },
      });
    }

    // Immutable non-HTML static asset.
    return new Response(Bun.file(resolved.path), {
      headers: {
        "content-type": typeOf(resolved.path),
        "cache-control": IMMUTABLE_CACHE,
        ...BASE_APP_HEADERS,
        "content-security-policy": csp,
      },
    });
  }

  // Active redirect: `/a/<id>` or `/a/<id>/<rest...>` -> `302 /a/<id>/<activeVersion>/<rest>?query`.
  if (!isSafeRedirectRest(remainder)) return appText(404, "there is no such file");
  const active = await fetchActiveAppInfo(context.api, id);
  const activeVersion = active?.version ?? active?.head;
  if (activeVersion === undefined || !APP_VERSION_RE.test(activeVersion)) {
    return appText(404, "there is no such app");
  }
  return new Response(null, {
    status: 302,
    headers: {
      location: `/a/${id}/${activeVersion}/${remainder}${url.search}`,
      "cache-control": "no-store",
      ...BASE_APP_HEADERS,
    },
  });
}

// -----------------------------------------------------------------------------
// App Binary / File Storage (`/api/apps/<id>/files[/:name]`)

interface StoredAppFile {
  readonly name: string;
  readonly size: number;
  readonly contentType: string;
  readonly updatedAt: number;
  readonly url: string;
}

function appFileUrl(id: string, name: string): string {
  return `/api/apps/${encodeURIComponent(id)}/files/${encodeURIComponent(name)}`;
}

function contentDispositionHeader(name: string, contentType: string): string {
  const mode = INLINE_SAFE_TYPES.has(contentType) ? "inline" : "attachment";
  const asciiFallback = name.replace(/["\\\r\n]/g, "_").replace(/[^\x20-\x7e]/g, "_");
  const utf8Encoded = encodeURIComponent(name);
  return `${mode}; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}

async function readBoundedRawBody(request: Request, maxBytes: number): Promise<Uint8Array | undefined> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) return undefined;
  }
  if (request.body === null) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/** Handle `/api/apps/<id>/files` and `/api/apps/<id>/files/<name>`. Returns `undefined` when URL is not a files route. */
export async function appFilesResponse(context: AppGatewayContext, request: Request, url: URL): Promise<Response | undefined> {
  const pathname = url.pathname;
  if (!pathname.startsWith(APP_FILES_PREFIX)) return undefined;

  const rest = pathname.slice(APP_FILES_PREFIX.length);
  const slashIndex = rest.indexOf("/");
  if (slashIndex < 0) return undefined;

  const id = rest.slice(0, slashIndex);
  const tail = rest.slice(slashIndex + 1);
  if (tail !== "files" && !tail.startsWith("files/")) return undefined;

  if (!isValidAppId(id)) return appText(400, "invalid app id");

  const filesDir = join(context.home, "apps", id, "files");

  // Collection route: `/api/apps/<id>/files`
  if (tail === "files") {
    if (request.method === "GET") {
      let names: string[];
      try {
        names = await readdir(filesDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return appJson(200, { files: [] });
        throw error;
      }
      let rootReal: string;
      try {
        rootReal = await realpath(filesDir);
      } catch {
        return appJson(200, { files: [] });
      }
      const files: StoredAppFile[] = [];
      for (const name of names.sort((a, b) => a.localeCompare(b))) {
        if (!isSafeAppFilename(name)) continue;
        try {
          const entryPath = join(rootReal, name);
          const linkStat = await lstat(entryPath);
          if (!linkStat.isFile()) continue;
          const realEntry = await realpath(entryPath);
          if (!isWithinRoot(rootReal, realEntry)) continue;
          files.push({
            name,
            size: linkStat.size,
            contentType: typeOf(name),
            updatedAt: Math.trunc(linkStat.mtimeMs),
            url: appFileUrl(id, name),
          });
        } catch {
          // Skip files that disappeared concurrently.
        }
      }
      return appJson(200, { files });
    }

    if (request.method === "POST") {
      const contentType = request.headers.get("content-type") ?? "";
      let filename: string | null | undefined;
      let bytes: Uint8Array;

      if (contentType.toLowerCase().startsWith("multipart/form-data")) {
        const declared = Number(request.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > MAX_APP_FILE_BYTES + 1024 * 1024) {
          return appText(413, "file exceeds maximum size limit");
        }
        let form: FormData;
        try {
          form = await request.formData();
        } catch {
          return appText(400, "invalid multipart form data");
        }
        const entry = form.get("file");
        if (entry === null || typeof entry === "string") {
          return appText(400, 'multipart upload requires a "file" field');
        }
        const blob = entry as Blob;
        if (blob.size > MAX_APP_FILE_BYTES) return appText(413, "file exceeds maximum size limit");
        const formName = form.get("name");
        filename =
          url.searchParams.get("name") ??
          request.headers.get("x-filename") ??
          (typeof formName === "string" && formName.trim() !== "" ? formName : undefined) ??
          ("name" in blob && typeof (blob as File).name === "string" ? (blob as File).name : undefined);
        if (!isSafeAppFilename(filename)) return appText(400, "invalid filename");
        const buffer = await blob.arrayBuffer();
        if (buffer.byteLength > MAX_APP_FILE_BYTES) return appText(413, "file exceeds maximum size limit");
        bytes = new Uint8Array(buffer);
      } else {
        filename = url.searchParams.get("name") ?? request.headers.get("x-filename");
        if (!isSafeAppFilename(filename)) return appText(400, "invalid filename");
        const raw = await readBoundedRawBody(request, MAX_APP_FILE_BYTES);
        if (raw === undefined) return appText(413, "file exceeds maximum size limit");
        bytes = raw;
      }

      await mkdir(filesDir, { recursive: true });
      const targetPath = join(filesDir, filename);
      const tempPath = join(filesDir, `.upload-${randomBytes(8).toString("hex")}.tmp`);
      try {
        await writeFile(tempPath, bytes);
        await rename(tempPath, targetPath);
      } catch (error) {
        await unlink(tempPath).catch(() => undefined);
        throw error;
      }
      const info = await stat(targetPath);
      const meta: StoredAppFile = {
        name: filename,
        size: info.size,
        contentType: typeOf(filename),
        updatedAt: Math.trunc(info.mtimeMs),
        url: appFileUrl(id, filename),
      };
      return appJson(200, meta);
    }

    return new Response("the method is not allowed here", {
      status: 405,
      headers: { allow: "GET, POST", "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...BASE_APP_HEADERS },
    });
  }

  // Item route: `/api/apps/<id>/files/<name>`
  const rawName = tail.slice("files/".length);
  if (rawName === "" || rawName.includes("/")) return appText(400, "invalid filename");
  let decodedName: string;
  try {
    decodedName = decodeURIComponent(rawName);
  } catch {
    return appText(400, "invalid filename");
  }
  if (!isSafeAppFilename(decodedName)) return appText(400, "invalid filename");

  if (request.method === "GET") {
    const resolved = await containedFile(filesDir, decodedName);
    if (resolved === undefined) return appText(404, "there is no such file");
    const contentType = typeOf(decodedName);
    const headers: Record<string, string> = {
      "content-type": contentType,
      "content-disposition": contentDispositionHeader(decodedName, contentType),
      "cache-control": "no-cache",
      ...BASE_APP_HEADERS,
    };
    if (ACTIVE_CONTENT_TYPES.has(contentType)) {
      headers["content-security-policy"] = "sandbox";
    }
    return new Response(Bun.file(resolved.path), { headers });
  }

  if (request.method === "DELETE") {
    let rootReal: string;
    try {
      rootReal = await realpath(filesDir);
    } catch {
      return appJson(200, { deleted: false });
    }
    const targetPath = join(rootReal, decodedName);
    if (!isWithinRoot(rootReal, targetPath)) return appText(400, "invalid filename");
    try {
      const info = await lstat(targetPath);
      if (!info.isFile()) return appText(404, "there is no such file");
      await unlink(targetPath);
      return appJson(200, { deleted: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return appJson(200, { deleted: false });
      throw error;
    }
  }

  return new Response("the method is not allowed here", {
    status: 405,
    headers: { allow: "GET, DELETE", "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...BASE_APP_HEADERS },
  });
}
