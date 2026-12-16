/**
 * app.ts — the Cockpit shell and trusted `UI_MODULE` bundles served by `@niwa-labs/web`.
 *
 * Serves:
 * - Built Cockpit static assets under `/assets/...` (confined strictly inside `app.root`).
 * - Cockpit SPA shell HTML with import map + SHA-256 CSP hash.
 * - Trusted `UI_MODULE` bundles discovered via `surface.catalog` (prebuilt JS served & cached
 *   directly; dev `.ts`/`.tsx` entries compiled once and cached under their content hash).
 */

import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, sep } from "node:path";

import { CallError } from "@niwa-labs/core";
import type { NiwaApi } from "@niwa-labs/client";
import {
  SURFACE_CATALOG_ACTION,
  SurfaceCatalogOutputSchema,
  type SurfaceCatalogOutput,
} from "@niwa-labs/surface/contract";

import { isDenied } from "./denial.ts";

/** The cockpit app: where it was built, and what trusted UI modules import from it. */
export interface WebApp {
  /** The folder of the built app: its `index.html` and the files that page names. */
  readonly root: string;
  /** Optional, versioned stylesheet shared with embedded and standalone apps. */
  readonly fontStylesheet?: string;
  /**
   * The shared modules, by the name a UI module imports them by, each with the address the app serves it at.
   * They go into the import map of the Cockpit page, and dev UI modules leave these names external.
   */
  readonly imports: Readonly<Record<string, string>>;
}

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".zip": "application/zip",
};

/** The content type of a file by its extension; plain bytes when unknown. */
export function typeOf(path: string): string {
  return TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

/** Where the files of the Cockpit app are served. */
export const ASSETS_PREFIX = "/assets/";

/** Where trusted `UI_MODULE` bundles are served: `/modules/<id>/<hash>/index.js`. */
export const MODULES_PREFIX = "/modules/";

/** Normalize a URL mount prefix to `""` (root) or `"/prefix"` (leading slash, no trailing slash). */
export function normalizeBasePath(raw?: string): string {
  if (raw === undefined) return "";
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, "");
  return trimmed === "" ? "" : `/${trimmed}`;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * The file of the Cockpit app a path names, or undefined when outside `app.root` or missing.
 */
export async function assetFile(app: WebApp, path: string): Promise<string | undefined> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0")) return undefined;
  try {
    const root = await realpath(app.root);
    const file = await realpath(join(root, decoded));
    const within = relative(root, file);
    if (within === "" || isAbsolute(within) || within.split(sep)[0] === "..") return undefined;
    return (await stat(file)).isFile() ? file : undefined;
  } catch {
    return undefined;
  }
}

/** The import map of the Cockpit page: the shared modules by name. */
export function importMapOf(app: WebApp, basePath = ""): string {
  const base = normalizeBasePath(basePath);
  if (base === "") return JSON.stringify({ imports: app.imports });
  const imports: Record<string, string> = {};
  for (const [name, target] of Object.entries(app.imports)) {
    imports[name] = target.startsWith("/") ? `${base}${target}` : target;
  }
  return JSON.stringify({ imports });
}

/** The SHA-256 hash a Content-Security-Policy names an inline script by. */
export function scriptHash(content: string): string {
  return `'sha256-${createHash("sha256").update(content).digest("base64")}'`;
}

/**
 * The Cockpit shell HTML with the base meta and import map injected first, plus the SHA-256 hash of the map script.
 */
export async function pageOf(app: WebApp, basePath = ""): Promise<{ html: string; hash: string }> {
  const base = normalizeBasePath(basePath);
  const rawTemplate = await readFile(join(app.root, "index.html"), "utf8");
  const template =
    base === ""
      ? rawTemplate
      : rawTemplate.replace(
          /(\b(?:src|href)\s*=\s*)(["'])\/assets\//gi,
          (_match, attr: string, quote: string) => `${attr}${quote}${base}/assets/`,
        );
  const map = importMapOf(app, base);
  const meta = `<meta name="niwa-base" content="${escapeHtmlAttr(base)}">`;
  const tag = `${meta}<script type="importmap">${map}</script>`;
  const html = /<head[^>]*>/i.test(template) ? template.replace(/<head[^>]*>/i, (head) => `${head}${tag}`) : `${tag}${template}`;
  return { html, hash: scriptHash(map) };
}

type WireCatalogModule = SurfaceCatalogOutput["modules"][number];

/** One trusted `UI_MODULE` as served to the Cockpit browser shell. */
export interface ServedModule {
  readonly id: string;
  readonly plugin: string;
  readonly package: string;
  readonly version: string;
  readonly entry: string;
  readonly hash: string;
  readonly digest: string;
  readonly styles?: readonly string[];
  readonly screens: WireCatalogModule["screens"];
  readonly related?: WireCatalogModule["related"];
  readonly records?: WireCatalogModule["records"];
}

/** Full `/api/catalogue` payload returned to Cockpit. */
export interface ServedCatalogue {
  readonly nav: readonly string[];
  readonly favorites: readonly string[];
  readonly views: readonly string[];
  readonly placements: readonly string[];
  readonly epoch: string;
  readonly modules: readonly ServedModule[];
}

const EMPTY_CATALOG: SurfaceCatalogOutput = {
  nav: [],
  favorites: [],
  modules: [],
  views: [],
  placements: [],
  epoch: "",
};

/** The address of a module's code. */
export function moduleAddress(id: string, hash: string, basePath = ""): string {
  const base = normalizeBasePath(basePath);
  return `${base}${MODULES_PREFIX}${encodeURIComponent(id)}/${hash}/index.js`;
}

/** The address of a stylesheet of a module. */
export function styleAddress(id: string, moduleHash: string, index: number, sheetHash: string, basePath = ""): string {
  const base = normalizeBasePath(basePath);
  return `${base}${MODULES_PREFIX}${encodeURIComponent(id)}/${moduleHash}/style-${String(index)}-${sheetHash.slice(0, 12)}.css`;
}

function normalizeHashHex(digest: string): string {
  const stripped = digest.startsWith("sha256:") ? digest.slice("sha256:".length) : digest;
  if (/^[0-9a-f]{64}$/i.test(stripped)) return stripped.toLowerCase();
  return createHash("sha256").update(digest).digest("hex");
}

function isMissingSurfaceError(error: unknown): boolean {
  if (error instanceof CallError && (error.code === "NOT_FOUND" || /unknown action/i.test(error.message))) {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return /unknown action|not found/i.test(msg);
}

async function fetchSurfaceCatalog(api: NiwaApi): Promise<SurfaceCatalogOutput> {
  try {
    const raw = await api.call(SURFACE_CATALOG_ACTION, {});
    return SurfaceCatalogOutputSchema.parse(raw);
  } catch (error) {
    if (isDenied(error)) throw error;
    if (isMissingSurfaceError(error)) return EMPTY_CATALOG;
    throw error;
  }
}

/**
 * Catalogue metadata when no Cockpit WebApp is attached (no modules are bundled or served).
 */
export async function catalogueOf(api: NiwaApi, basePath = ""): Promise<ServedCatalogue> {
  const base = normalizeBasePath(basePath);
  const catalog = await fetchSurfaceCatalog(api);
  return {
    nav: catalog.nav,
    favorites: catalog.favorites,
    views: catalog.views,
    placements: catalog.placements,
    epoch: catalog.epoch,
    modules: catalog.modules.map((mod) => {
      const hash = normalizeHashHex(mod.digest);
      const styles = mod.styles ?? [];
      return {
        id: mod.id,
        plugin: mod.plugin,
        package: mod.plugin,
        version: mod.digest,
        entry: moduleAddress(mod.id, hash, base),
        hash,
        digest: mod.digest,
        ...(styles.length === 0
          ? {}
          : {
              styles: styles.map((sheet, index) =>
                styleAddress(mod.id, hash, index, createHash("sha256").update(sheet).digest("hex"), base),
              ),
            }),
        screens: mod.screens,
        ...(mod.related === undefined ? {} : { related: mod.related }),
        ...(mod.records === undefined ? {} : { records: mod.records }),
      };
    }),
  };
}

interface HeldModule {
  readonly served: ServedModule;
  readonly built?: { readonly code: string; readonly hash: string; readonly sheets: readonly Sheet[] };
  readonly problem?: string;
}

interface Sheet {
  readonly text: string;
  readonly hash: string;
}

/** A file of a trusted `UI_MODULE` requested by the browser. */
export type ModuleFile =
  | { readonly sheet?: undefined }
  | { readonly sheet: { readonly index: number; readonly hash: string } };

/** Response for a `UI_MODULE` file request. */
export type ModuleAnswer = { readonly code: string } | { readonly css: string } | { readonly problem: string };

/**
 * Serves prebuilt/cached trusted `UI_MODULE` bundles from `surface.catalog`.
 *
 * - Prebuilt `.js`/`.mjs` entries are read and cached directly without bundling.
 * - Dev `.ts`/`.tsx` entries are compiled once per `(id, digest, sharedImports)` and cached in memory.
 */
export class ModuleBuilds {
  readonly #builds = new Map<string, Promise<Built>>();
  readonly #sheets = new Map<string, Promise<Sheet>>();

  async catalogue(api: NiwaApi, app: WebApp, basePath = ""): Promise<ServedCatalogue> {
    const base = normalizeBasePath(basePath);
    const { catalog, held } = await this.#hold(api, app, base);
    return {
      nav: catalog.nav,
      favorites: catalog.favorites,
      views: catalog.views,
      placements: catalog.placements,
      epoch: catalog.epoch,
      modules: held.map((item) => item.served),
    };
  }

  async file(api: NiwaApi, app: WebApp, id: string, hash: string, file: ModuleFile): Promise<ModuleAnswer | undefined> {
    const { held } = await this.#hold(api, app, "");
    const match = held.find((mod) => mod.served.id === id && mod.served.hash === hash);
    if (match === undefined) return undefined;
    if (match.built === undefined) return { problem: match.problem ?? "the module could not be loaded" };
    if (file.sheet === undefined) return { code: match.built.code };
    const sheet = match.built.sheets[file.sheet.index];
    return sheet === undefined || !sheet.hash.startsWith(file.sheet.hash) ? undefined : { css: sheet.text };
  }

  async #hold(api: NiwaApi, app: WebApp, basePath: string): Promise<{ catalog: SurfaceCatalogOutput; held: HeldModule[] }> {
    const catalog = await fetchSurfaceCatalog(api);
    const shared = Object.keys(app.imports).sort();
    const sharedKey = createHash("sha256").update(shared.join("\0")).digest("hex").slice(0, 12);
    const held = await Promise.all(catalog.modules.map((mod) => this.#holdOne(mod, shared, sharedKey, basePath)));

    const activeBuilds = new Set(catalog.modules.map((mod) => `${mod.id}/${mod.digest}/${sharedKey}`));
    const activeSheets = new Set(
      catalog.modules.flatMap((mod) => (mod.styles ?? []).map((sheet) => `${sheet}/${mod.digest}`)),
    );
    for (const key of [...this.#builds.keys()]) if (!activeBuilds.has(key)) this.#builds.delete(key);
    for (const key of [...this.#sheets.keys()]) if (!activeSheets.has(key)) this.#sheets.delete(key);
    return { catalog, held };
  }

  async #holdOne(mod: WireCatalogModule, shared: readonly string[], sharedKey: string, basePath: string): Promise<HeldModule> {
    const key = `${mod.id}/${mod.digest}/${sharedKey}`;
    let build = this.#builds.get(key);
    if (build === undefined) {
      build = loadOrBuildModule(mod.entry, shared);
      this.#builds.set(key, build);
      void build.then((result) => {
        if ("problem" in result && this.#builds.get(key) === build) this.#builds.delete(key);
      });
    }
    const built = await build;
    const fallbackHash = normalizeHashHex(mod.digest);
    const unbuilt = (problem: string): HeldModule => ({
      served: {
        id: mod.id,
        plugin: mod.plugin,
        package: mod.plugin,
        version: mod.digest,
        entry: moduleAddress(mod.id, fallbackHash, basePath),
        hash: fallbackHash,
        digest: mod.digest,
        screens: mod.screens,
        ...(mod.related === undefined ? {} : { related: mod.related }),
        ...(mod.records === undefined ? {} : { records: mod.records }),
      },
      problem,
    });
    if ("problem" in built) return unbuilt(built.problem);

    let sheets: Sheet[];
    try {
      sheets = await Promise.all((mod.styles ?? []).map((file) => this.#sheet(file, mod.digest)));
    } catch (error) {
      return unbuilt(`a stylesheet could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }

    return {
      served: {
        id: mod.id,
        plugin: mod.plugin,
        package: mod.plugin,
        version: mod.digest,
        entry: moduleAddress(mod.id, built.hash, basePath),
        hash: built.hash,
        digest: mod.digest,
        ...(sheets.length === 0
          ? {}
          : { styles: sheets.map((sheet, index) => styleAddress(mod.id, built.hash, index, sheet.hash, basePath)) }),
        screens: mod.screens,
        ...(mod.related === undefined ? {} : { related: mod.related }),
        ...(mod.records === undefined ? {} : { records: mod.records }),
      },
      built: { code: built.code, hash: built.hash, sheets },
    };
  }

  #sheet(file: string, digest: string): Promise<Sheet> {
    const key = `${file}/${digest}`;
    let sheet = this.#sheets.get(key);
    if (sheet === undefined) {
      sheet = readFile(file, "utf8").then((text) => ({
        text,
        hash: createHash("sha256").update(text).digest("hex"),
      }));
      this.#sheets.set(key, sheet);
      sheet.catch(() => {
        if (this.#sheets.get(key) === sheet) this.#sheets.delete(key);
      });
    }
    return sheet;
  }
}

type Built = { code: string; hash: string } | { problem: string };

function sharedFamilyOf(specifier: string): string {
  const parts = specifier.split("/");
  if (parts[0] === "@niwa-labs" && parts[1] === "niwa" && parts.length >= 3) {
    return `@niwa-labs/niwa/${parts[2]}`;
  }
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? specifier);
}

function sharedImports(shared: readonly string[]): Bun.BunPlugin {
  const names = new Set(shared);
  const families = new Set(shared.map(sharedFamilyOf));
  return {
    name: "niwa-shared-imports",
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (names.has(args.path)) return { path: args.path, external: true };
        const family = sharedFamilyOf(args.path);
        if (families.has(family)) {
          throw new Error(
            `${args.path} is not shared by the cockpit: a module imports ${shared.filter((name) => sharedFamilyOf(name) === family).join(", ")} of that package`,
          );
        }
        return undefined;
      });
    },
  };
}

const PREBUILT_JS_EXTS = new Set([".js", ".mjs"]);

/**
 * Load a prebuilt JS module directly when `entry` is already a compiled `.js`/`.mjs` asset,
 * or compile a dev `.ts`/`.tsx` entry once with Cockpit's shared externals.
 */
async function loadOrBuildModule(entry: string, shared: readonly string[]): Promise<Built> {
  const ext = extname(entry).toLowerCase();
  if (PREBUILT_JS_EXTS.has(ext)) {
    try {
      const code = await readFile(entry, "utf8");
      return { code, hash: createHash("sha256").update(code).digest("hex") };
    } catch (error) {
      return { problem: error instanceof Error ? error.message : String(error) };
    }
  }

  try {
    const result = await Bun.build({
      throw: false,
      entrypoints: [entry],
      target: "browser",
      format: "esm",
      plugins: [sharedImports(shared)],
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
      jsx: { runtime: "automatic", importSource: "react", development: false },
    });
    if (!result.success) return { problem: result.logs.map((log) => log.message).join("\n") };
    const output = result.outputs.find((file) => file.kind === "entry-point") ?? result.outputs[0];
    if (output === undefined) return { problem: "the build made no file" };
    const code = await output.text();
    return { code, hash: createHash("sha256").update(code).digest("hex") };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) };
  }
}
