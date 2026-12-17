import { niwaSvg, niwaIconLink } from "@niwa-labs/surface/encoders";
/**
 * apps.ts — Standalone Sandboxed Niwa App Host Page, server-side broker HTTP/SSE endpoints,
 * strict CSP/HTML sandbox assembler, and per-app binary file storage (`/api/apps/<id>/files`).
 *
 * Security invariants:
 * - Zero legacy `/a/_/niwa.js` direct cookie-bearing HTTP bridge.
 * - Zero on-the-fly `.ts`/`.tsx` compilation on view (compiled at `app.publish` time).
 * - Zero Cockpit importmap injection into untrusted app documents.
 * - Zero cookie-bearing `/a/<id>/` author execution: author HTML runs strictly inside
 *   `<iframe sandbox="allow-scripts">` (opaque `null` origin, no `allow-same-origin`, no owner cookie).
 * - Trusted CSP is injected BEFORE author code with SHA-256 script hashes and empty network/frame/form/base.
 * - `MessagePort` connects to the trusted parent, which authenticates against server-bound `AppViewSession`.
 */

import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import { accessMine, actionName, recordTypeName, seq } from "@niwa-labs/core";
import type { NiwaApi } from "@niwa-labs/client";
import { RECORDS_READ_ACTION } from "@niwa-labs/client";

import { normalizeBasePath, typeOf } from "./app.ts";
import type { WebApp } from "./app.ts";
import {
  AppBroker,
  defaultAppPolicy,
  type AppEffectivePolicy,
  type AppWorkflowBinding,
} from "./app-broker.ts";
import { NIWA_THEME_CSS, workSurfaceTheme } from "./apps-theme.ts";
import { isDenied } from "./denial.ts";
import { viewerOf } from "./viewer.ts";

/** URL prefix for the standalone Sandboxed App Host Page (`/a/<id>/` & `/a/<id>/<digest>/`). */
export const APPS_PREFIX = "/a/";

/** URL prefix for per-app binary file storage (`/api/apps/<id>/files`). */
export const APP_FILES_PREFIX = "/api/apps/";

/** URL prefix for trusted parent -> server App Broker endpoints (`/api/app-broker/...`). */
export const APP_BROKER_PREFIX = "/api/app-broker/";

/** Trusted parent runtime script URL served on the trusted origin. */
export const APP_HOST_CLIENT_PATH = "/assets/niwa-app-host.js";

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

/** Content-addressed version digest (64-char lowercase hex sha256). */
export const APP_VERSION_RE = /^[0-9a-f]{64}$/;

/** Maximum uploaded file size for `/api/apps/<id>/files` (25 MiB). */
export const MAX_APP_FILE_BYTES = 25 * 1024 * 1024;

/** Maximum RPC POST body size for `/api/app-broker/rpc` (1 MiB). */
const MAX_BROKER_POST_BYTES = 1024 * 1024;

const BOOTSTRAP_ENTRY_PATH = fileURLToPath(new URL("./app-bootstrap-entry.ts", import.meta.url));
const HOST_CLIENT_ENTRY_PATH = fileURLToPath(new URL("./app-host-client.ts", import.meta.url));

const WorkflowBindingSchema = z.union([
  z.string().min(1),
  z.object({
    workflowId: z.string().min(1),
    workflowVersion: z.string().min(1).optional(),
    relPath: z.string().optional(),
  }),
]);

const AppManifestSchema = z.object({
  id: z.string().optional(),
  version: z.string().optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  entry: z.string().min(1).optional(),
  builtEntry: z.string().min(1).optional(),
  scriptHashes: z.array(z.string()).optional(),
  author: z.string().optional(),
  workflows: z.record(z.string(), z.string()).optional(),
  workflowBindings: z.record(z.string(), WorkflowBindingSchema).optional(),
  external: z.array(z.string()).optional(),
  files: z.record(z.string(), z.string()).optional(),
});

type AppManifest = z.output<typeof AppManifestSchema>;

const ActivePolicySchema = z.object({
  fullAccessPlugins: z.array(z.string()).optional(),
  approvedActions: z.array(z.string()).optional(),
  capabilities: z
    .object({
      state: z.boolean().optional(),
      files: z.boolean().optional(),
      workflows: z.boolean().optional(),
      sessions: z.boolean().optional(),
      requests: z.boolean().optional(),
    })
    .optional(),
  workflowBindings: z.record(z.string(), WorkflowBindingSchema).optional(),
  approvalStatus: z.enum(["approved", "pendingApproval", "rejected"]).optional(),
  external: z.array(z.string()).optional(),
});

const ActiveAppInfoSchema = z.object({
  id: z.string().optional(),
  version: z.string().optional(),
  head: z.string().optional(),
  generation: z.number().int().nonnegative().optional(),
  title: z.string().optional(),
  icon: z.string().optional(),
  author: z.string().nullable().optional(),
  removed: z.boolean().optional(),
  workflows: z.record(z.string(), z.string()).optional(),
  workflowBindings: z.record(z.string(), WorkflowBindingSchema).optional(),
  versions: z
    .array(
      z.object({
        version: z.string(),
        active: z.boolean().optional(),
        approvalStatus: z.enum(["approved", "pendingApproval", "rejected"]).optional(),
      }),
    )
    .optional(),
  policy: ActivePolicySchema.optional(),
});

export interface AppGatewayViewer {
  readonly accessRevision?: string;
  readonly actions?: readonly string[];
  readonly id: string;
  readonly kind: string;
  readonly owner: boolean;
}

export interface AppGatewayContext {
  readonly home: string;
  readonly api: NiwaApi;
  readonly app: WebApp | undefined;
  readonly apps: AppHostAssets;
  readonly broker: AppBroker;
  readonly streams: Set<() => void>;
  readonly clientId: string;
  readonly sseType: string;
  readonly basePath?: string;
  readonly compactAppIds?: ReadonlySet<string>;
  readonly viewer?: AppGatewayViewer;
  readonly scopedApi?: boolean;
}

type CompiledBundle = { readonly code: string; readonly hash: string; readonly cspHash: string } | { readonly problem: string };

const HTML_EXTENSIONS = new Set([".html", ".htm"]);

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

const BASE_HOST_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

const TRUSTED_HOST_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join("; ");

/** Validate an uploaded/stored filename: single clean path segment with no traversal, separators, or leading dot. */
export function isSafeAppFilename(name: string | null | undefined): name is string {
  if (typeof name !== "string") return false;
  if (name.length === 0 || name.length > 255) return false;
  if (name === "." || name === ".." || name.startsWith(".")) return false;
  if (/[/\\\x00-\x1f\x7f]/.test(name)) return false;
  return basename(name) === name;
}

/** Compute SHA-256 CSP hash token (`'sha256-...'`) for a script body. */
export function cspSha256(content: string): string {
  return `'sha256-${createHash("sha256").update(content, "utf8").digest("base64")}'`;
}

/** Serialize JSON safely for embedding inside `<script type="application/json">`. */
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

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && !isAbsolute(rel) && rel.split(sep)[0] !== "..";
}

/** Resolve a requested relative path strictly inside `rootDir`. */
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

async function compileBrowserIife(entryPath: string, label: string): Promise<CompiledBundle> {
  const result = await Bun.build({
    throw: false,
    entrypoints: [entryPath],
    target: "browser",
    format: "iife",
    minify: true,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  });
  if (!result.success) {
    return { problem: result.logs.map((log) => log.message).join("\n") || `failed to build ${label}` };
  }
  const output = result.outputs.find((file) => file.kind === "entry-point") ?? result.outputs[0];
  if (output === undefined) return { problem: `${label} build produced no output` };
  const code = await output.text();
  const hash = createHash("sha256").update(code, "utf8").digest("hex");
  return { code, hash, cspHash: cspSha256(code) };
}

/** Caches the precompiled trusted `app-bootstrap.ts` IIFE and parent `app-host-client.ts` script. */
export class AppHostAssets {
  #bootstrap: Promise<CompiledBundle> | undefined;
  #hostClient: Promise<CompiledBundle> | undefined;

  async bootstrap(): Promise<CompiledBundle> {
    if (this.#bootstrap === undefined) {
      const pending = compileBrowserIife(BOOTSTRAP_ENTRY_PATH, "app-bootstrap");
      this.#bootstrap = pending;
      void pending.then((outcome) => {
        if ("problem" in outcome && this.#bootstrap === pending) this.#bootstrap = undefined;
      });
    }
    return this.#bootstrap;
  }

  async hostClient(): Promise<CompiledBundle> {
    if (this.#hostClient === undefined) {
      const pending = compileBrowserIife(HOST_CLIENT_ENTRY_PATH, "app-host-client");
      this.#hostClient = pending;
      void pending.then((outcome) => {
        if ("problem" in outcome && this.#hostClient === pending) this.#hostClient = undefined;
      });
    }
    return this.#hostClient;
  }
}

// -----------------------------------------------------------------------------
// Strict Sandbox CSP & HTML Assembly

const SCRIPT_TAG_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
const INLINE_HANDLER_ATTR_RE = /\s+on[a-z]+\s*=/i;
const JS_URL_ATTR_RE = /\s+(?:href|src|action|formaction|xlink:href)\s*=\s*(?:"\s*javascript:|'\s*javascript:|javascript:)/i;
const EXTERNAL_SCRIPT_SRC_RE = /\bsrc\s*=/i;
const FORBIDDEN_SANDBOX_TAGS_RE = /<(?:base|iframe|object|embed)\b/i;

export interface SandboxHtmlValidation {
  readonly ok: boolean;
  readonly problems: readonly string[];
  readonly scriptHashes: readonly string[];
}

/**
 * Validate author HTML for strict sandbox CSP compatibility and collect exact SHA-256 hashes
 * of every inline `<script>` element.
 */
export function validateAndHashSandboxedHtml(html: string): SandboxHtmlValidation {
  const problems: string[] = [];
  const scriptHashes: string[] = [];

  // 1. Inspect every <script> tag and compute SHA-256 hash of inline script bodies.
  const withoutScriptsAndStyles = html
    .replace(SCRIPT_TAG_RE, (_full, rawAttrs: string, body: string) => {
      if (EXTERNAL_SCRIPT_SRC_RE.test(rawAttrs)) {
        problems.push("external <script src=...> is forbidden inside sandboxed apps; bundle local scripts at publish time");
        return "";
      }
      if (/\btype\s*=\s*["']application\/(?:json|ld\+json)["']/i.test(rawAttrs)) {
        return "";
      }
      scriptHashes.push(cspSha256(body));
      return "";
    })
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");

  // 2. Scan HTML tags (outside <script>/<style> bodies) for inline event handlers, javascript: URLs, or forbidden tags.
  const tagMatches = withoutScriptsAndStyles.match(/<[a-z][^>]*>/gi) ?? [];
  for (const tag of tagMatches) {
    if (INLINE_HANDLER_ATTR_RE.test(tag)) {
      problems.push("inline HTML event handler attributes (on*=) are forbidden under strict sandbox CSP; bind listeners in JS");
      break;
    }
    if (JS_URL_ATTR_RE.test(tag)) {
      problems.push("javascript: URLs are forbidden inside sandboxed apps");
      break;
    }
    if (FORBIDDEN_SANDBOX_TAGS_RE.test(tag)) {
      problems.push("nested <iframe>, <object>, <embed>, and <base> tags are forbidden inside sandboxed apps");
      break;
    }
  }

  return { ok: problems.length === 0, problems, scriptHashes };
}

/**
 * Build the strict Content-Security-Policy placed in `<meta http-equiv="Content-Security-Policy">`
 * BEFORE any author code inside `<iframe sandbox="allow-scripts">`.
 *
 * Empty network (`connect-src 'none'`), empty frames/objects/forms/base by default,
 * hashed scripts only (NO `'unsafe-inline'`, NO `'unsafe-eval'`).
 */
export function buildSandboxedAppCsp(scriptHashes: readonly string[]): string {
  const uniqueHashes = [...new Set(scriptHashes)];
  const scriptSrc = uniqueHashes.length > 0 ? uniqueHashes.join(" ") : "'none'";
  return [
    "default-src 'none'",
    `script-src ${scriptSrc}`,
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "font-src data:",
    "media-src data: blob:",
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
}

/**
 * Strip legacy `/a/_/niwa.css` and `/a/_/niwa.js` tags (for clean migration of existing example HTML)
 * while injecting trusted CSP + bootstrap meta + theme CSS + `window.niwa` bootstrap BEFORE author code.
 */
export function assembleSandboxedAppDocument(args: {
  readonly authorHtml: string;
  readonly bootstrapCode: string;
  readonly bootstrapHash: string;
  readonly nonce: string;
  readonly theme?: "light" | "dark";
  readonly appId?: string;
}): { readonly ok: true; readonly html: string; readonly csp: string } | { readonly ok: false; readonly problems: readonly string[] } {
  // Strip any legacy `<link href="/a/_/niwa.css">` (theme CSS is inlined by trusted host).
  const cleanedHtml = args.authorHtml
    .replace(/<link\b[^>]*href\s*=\s*["']\/a\/_\/niwa\.css["'][^>]*\/?>/gi, "")
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']content-security-policy["'][^>]*\/?>/gi, "");

  const checked = validateAndHashSandboxedHtml(cleanedHtml);
  if (!checked.ok) {
    return { ok: false, problems: checked.problems };
  }

  const csp = buildSandboxedAppCsp([args.bootstrapHash, ...checked.scriptHashes]);
  const bootstrapMeta = escapeHtml(JSON.stringify({ nonce: args.nonce, theme: args.theme ?? "light" }));
  const trustedPrefix = [
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}">`,
    niwaIconLink(),
    `<meta name="niwa-bootstrap" content="${bootstrapMeta}">`,
    `<style>${NIWA_THEME_CSS}${workSurfaceTheme(args.appId ?? "")}</style>`,
    `<script>${args.bootstrapCode}</script>`,
  ].join("");

  let assembled: string;
  if (/<head(?:\s[^>]*)?>/i.test(cleanedHtml)) {
    assembled = cleanedHtml.replace(/<head(?:\s[^>]*)?>/i, (head) => `${head}${trustedPrefix}`);
  } else if (/<!doctype[^>]*>\s*<html(?:\s[^>]*)?>/i.test(cleanedHtml)) {
    assembled = cleanedHtml.replace(/<!doctype[^>]*>\s*<html(?:\s[^>]*)?>/i, (prefix) => `${prefix}<head>${trustedPrefix}</head>`);
  } else if (/<html(?:\s[^>]*)?>/i.test(cleanedHtml)) {
    assembled = cleanedHtml.replace(/<html(?:\s[^>]*)?>/i, (htmlTag) => `${htmlTag}<head>${trustedPrefix}</head>`);
  } else {
    assembled = `<!doctype html><html><head><meta charset="utf-8">${trustedPrefix}</head><body>${cleanedHtml}</body></html>`;
  }

  return { ok: true, html: assembled, csp };
}

// -----------------------------------------------------------------------------
// Manifest & Policy Resolution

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

function normalizeWorkflowBindings(
  rawBindings: Readonly<Record<string, string | { workflowId: string; workflowVersion?: string }>> | undefined,
  fallbackWorkflows: Readonly<Record<string, string>> | undefined,
): Record<string, AppWorkflowBinding> {
  const out: Record<string, AppWorkflowBinding> = {};
  if (rawBindings !== undefined) {
    for (const [name, entry] of Object.entries(rawBindings)) {
      if (typeof entry === "string") {
        out[name] = { workflowId: entry };
      } else {
        out[name] = {
          workflowId: entry.workflowId,
          ...(entry.workflowVersion === undefined ? {} : { workflowVersion: entry.workflowVersion }),
        };
      }
    }
    return out;
  }
  if (fallbackWorkflows !== undefined) {
    for (const [name, wfId] of Object.entries(fallbackWorkflows)) {
      out[name] = { workflowId: wfId };
    }
  }
  return out;
}

function resolveEffectivePolicy(
  active: z.output<typeof ActiveAppInfoSchema> | undefined,
  manifest: AppManifest,
): AppEffectivePolicy {
  const rawPolicy = active?.policy;
  const workflowBindings = normalizeWorkflowBindings(
    rawPolicy?.workflowBindings ?? active?.workflowBindings ?? manifest.workflowBindings,
    active?.workflows ?? manifest.workflows,
  );
  if (rawPolicy === undefined) {
    return defaultAppPolicy(
      Object.fromEntries(Object.entries(workflowBindings).map(([k, v]) => [k, v.workflowId])),
    );
  }
  const fullAccessPlugins = rawPolicy.fullAccessPlugins ?? [];
  const approvedActions = rawPolicy.approvedActions ?? [];
  return {
    fullAccessPlugins,
    approvedActions,
    capabilities: {
      state: true,
      files: rawPolicy.capabilities?.files ?? true,
      workflows: rawPolicy.capabilities?.workflows ?? Object.keys(workflowBindings).length > 0,
      sessions: rawPolicy.capabilities?.sessions ?? fullAccessPlugins.includes("sessions"),
      requests: rawPolicy.capabilities?.requests ?? fullAccessPlugins.includes("requests"),
    },
    workflowBindings,
    approvalStatus: rawPolicy.approvalStatus ?? "approved",
    external: rawPolicy.external ?? [],
  };
}

function permissionsBadgeText(policy: AppEffectivePolicy, readOnly: boolean): string {
  if (readOnly) return "Только чтение (закреплённая версия)";
  if (policy.approvalStatus === "pendingApproval") return "Ожидает одобрения прав";
  const parts: string[] = ["Собственное состояние"];
  if (policy.fullAccessPlugins.length > 0) {
    parts.push(`Полный доступ: ${policy.fullAccessPlugins.join(", ")}`);
  }
  if (policy.approvedActions.length > 0) {
    parts.push(`+${String(policy.approvedActions.length)} разрешений`);
  }
  return parts.join(" · ");
}

function parseActiveAppInfo(raw: unknown): z.output<typeof ActiveAppInfoSchema> | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const candidate =
    "app" in raw && (raw as { app?: unknown }).app !== null && typeof (raw as { app?: unknown }).app === "object"
      ? (raw as { app: unknown }).app
      : raw;
  const parsed = ActiveAppInfoSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

async function fetchActiveAppInfo(api: NiwaApi, id: string, versionDigest?: string): Promise<z.output<typeof ActiveAppInfoSchema> | undefined> {
  try {
    const raw = await api.call(actionName("app.get"), { id, versions: true, versionLimit: 10, ...(versionDigest ? { versionDigest } : {}) });
    return parseActiveAppInfo(raw);
  } catch (error) {
    if (isDenied(error)) throw error;
    return undefined;
  }
}

function hostText(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": TRUSTED_HOST_CSP,
      ...BASE_HOST_HEADERS,
      ...headers,
    },
  });
}

function hostJson(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": TRUSTED_HOST_CSP,
      ...BASE_HOST_HEADERS,
      ...headers,
    },
  });
}

function isSafeSubpath(rest: string): boolean {
  if (rest === "") return true;
  if (/[\r\n\0\\]/.test(rest)) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    return false;
  }
  if (/[\r\n\0\\]/.test(decoded)) return false;
  return !decoded.split("/").some((seg) => seg === "..");
}

// A srcdoc inherits the parent CSP. Keep author hashes out of the parent by
// serving the validated document once, under a separate response-level sandbox.
const FRAME_PATH = "/a/_/frame/";
async function frameViewer(context: AppGatewayContext) {
  const viewer =
    context.viewer !== undefined
      ? { id: context.viewer.id, kind: context.viewer.kind, owner: context.viewer.owner }
      : await viewerOf(context.api, context.clientId).then((resolvedViewer) => ({
          id: resolvedViewer.principal?.id ?? resolvedViewer.id,
          kind: resolvedViewer.principal?.kind ?? (resolvedViewer.owner ? "owner" : "client"),
          owner: resolvedViewer.owner,
        }));
  return viewer;
}

function viewerCanReadApp(context: AppGatewayContext): boolean {
  const viewer = context.viewer;
  return viewer === undefined || viewer.owner ||
    (context.scopedApi === true && (viewer.actions?.includes("app.get") ?? true));
}

function sameViewer(a: AppGatewayViewer, b: AppGatewayViewer) {
  return a.id === b.id && a.kind === b.kind && a.owner === b.owner;
}

/**
 * Include the host's available authorization epoch in the mount. Gateways
 * may also narrow the allowed actions they supply on each request.
 */
async function appAccessVersion(context: AppGatewayContext): Promise<string | undefined> {
  const actions = context.viewer?.actions;
  let grant: { grant?: string; closed?: string; unlimited: boolean } | undefined;
  try {
    grant = await context.api.call(accessMine, { includeRules: false }) as typeof grant;
    if (grant?.closed !== undefined) return undefined;
  } catch (error) {
    // Older or restricted gateways may not expose access.mine. app.get
    // remains mandatory and is checked through the scoped client.
    if (!isDenied(error)) throw error;
  }
  return JSON.stringify([
    grant?.grant,
    grant?.unlimited,
    actions && [...new Set(actions)].sort(),
    context.viewer?.accessRevision,
  ]);
}

type Frame = { session: string; html: string; csp: string };
const frames = new WeakMap<AppBroker, Map<string, Frame>>();
function stageFrame(broker: AppBroker, nonce: string, frame: Frame) {
  const pending = frames.get(broker) ?? new Map<string, Frame>();
  frames.set(broker, pending);
  // Bound memory even for clients that never fetch the child document.
  if (pending.size >= 32) pending.delete(pending.keys().next().value!);
  pending.set(nonce, frame);
  setTimeout(() => pending.delete(nonce), 30_000).unref();
}

function renderTrustedAppHostPage(args: {
  readonly appId: string;
  readonly title: string;
  readonly icon?: string;
  readonly digest: string;
  readonly generation: number;
  readonly readOnly: boolean;
  readonly previousVersion?: string;
  readonly embedded: boolean;
  readonly permissionsBadge: string;
  readonly frameUrl: string;
  readonly hostConfig: Record<string, unknown>;
  readonly compactChrome?: boolean;
  readonly basePath?: string;
  readonly fontStylesheet?: string;
}): string {
  const basePath = normalizeBasePath(args.basePath);
  const appsHref = `${basePath}/apps`;
  const hostClientSrc = `${basePath}${APP_HOST_CLIENT_PATH}`;
  const fontLink =
    args.fontStylesheet !== undefined
      ? `<link rel="stylesheet" href="${escapeHtml(args.fontStylesheet.startsWith("/") ? `${basePath}${args.fontStylesheet}` : args.fontStylesheet)}">\n`
      : "";
  const shortDigest = args.digest.slice(0, 8);
  // Compact chrome is cosmetic. No grant, CSP or trust decision uses the slug.
  const compact = (Boolean(args.compactChrome) || /^(?:initiative-(?:attention|assigned|results|apps|rin)|development)$/.test(args.appId))
    && !args.readOnly && args.permissionsBadge.startsWith("Собственное состояние") && !args.permissionsBadge.includes("Полный доступ");
  const headerHtml = args.embedded
    ? ""
    : compact ? `<header id="niwa-app-host-bar" class="niwa-frame-bar compact" data-slot="app-host-bar">
  <a class="niwa-frame-back" aria-label="Все приложения" href="${escapeHtml(appsHref)}">←</a>
  <strong>${escapeHtml(args.title)}</strong>
  <details><summary>Права</summary><div>
    <span data-slot="permissions-badge">${escapeHtml(args.permissionsBadge)}</span>
    <code>${escapeHtml(args.appId)} · gen ${String(args.generation)} · ${escapeHtml(args.digest)}</code>
  </div></details>
  <button id="niwa-reload-btn" type="button" aria-label="Обновить">↻</button>
</header>`
    : `<header id="niwa-app-host-bar" class="niwa-frame-bar" data-slot="app-host-bar">
  ${niwaSvg("mark", true)}
  <a class="niwa-frame-back" href="${escapeHtml(appsHref)}">← Приложения</a>
  <div class="niwa-frame-title">
    ${args.icon ? `<span class="niwa-frame-icon" aria-hidden="true">${escapeHtml(args.icon)}</span>` : ""}
    <strong>${escapeHtml(args.title)}</strong>
    <span class="niwa-frame-id">${escapeHtml(args.appId)}</span>
  </div>
  <span class="niwa-frame-pill mono" title="${escapeHtml(args.digest)}">gen ${String(args.generation)} · ${escapeHtml(shortDigest)}</span>
  <span class="niwa-frame-pill ${args.readOnly ? "readonly" : ""}" data-slot="permissions-badge">${escapeHtml(args.permissionsBadge)}</span>
  <div class="niwa-frame-actions">
    <button id="niwa-reload-btn" type="button">Обновить</button>
    <a class="niwa-frame-close" href="${escapeHtml(appsHref)}">Закрыть</a>
  </div>
</header>`;

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${niwaIconLink()}
${fontLink}<title>${escapeHtml(args.title)} · Niwa App</title>
<style>
${NIWA_THEME_CSS}
${workSurfaceTheme(args.appId)}
html, body { height: 100%; overflow: hidden; display: flex; flex-direction: column; }
.niwa-frame-bar {
  display: flex; flex-wrap: wrap; align-items: center; gap: 0.6rem;
  padding: 0.45rem 0.9rem; border-bottom: 1px solid var(--border);
  background: var(--card); font-size: 0.82rem; flex-shrink: 0;
}
.niwa-frame-bar.compact { flex-wrap:nowrap; padding:.35rem .7rem; gap:.65rem; }
.compact strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.compact details { margin-left:auto; }
.compact summary { cursor:pointer; font-size:.8rem; }
.compact details div { position:absolute; z-index:2; top:3rem; right:.6rem; width:min(340px,95vw); padding:1rem; border:1px solid var(--border); background:var(--card); border-radius:10px; }
.compact details code { display:block; margin-top:.5rem; overflow-wrap:anywhere; }
.compact button,.compact .niwa-frame-back { border-radius:3px; font-size:1rem; min-width:34px; min-height:32px; text-align:center; }
.niwa-frame-back, .niwa-frame-close {
  color: var(--muted-foreground); font-size: 0.78rem; padding: 0.2rem 0.5rem;
  border: 1px solid var(--border); border-radius: var(--radius-sm); text-decoration: none;
}
.niwa-frame-back:hover, .niwa-frame-close:hover { background: var(--accent); color: var(--accent-foreground); text-decoration: none; }
.niwa-frame-title { display: inline-flex; align-items: center; gap: 0.4rem; min-width: 0; }
.niwa-frame-id { font-family: var(--font-mono); font-size: 0.75rem; color: var(--muted-foreground); }
.niwa-frame-pill {
  display: inline-flex; align-items: center; padding: 0.12rem 0.5rem;
  border-radius: 999px; border: 1px solid var(--border); background: var(--muted);
  color: var(--muted-foreground); font-size: 0.74rem;
}
.niwa-frame-pill.mono { font-family: var(--font-mono); }
.niwa-frame-pill.readonly { border-color: var(--state-waiting); color: var(--state-waiting); }
.niwa-frame-actions { margin-left: auto; display: inline-flex; align-items: center; gap: 0.45rem; }
.niwa-frame-actions button { padding: 0.2rem 0.55rem; font-size: 0.78rem; }
.niwa-banner {
  display: flex; flex-wrap: wrap; align-items: center; gap: 0.6rem;
  padding: 0.55rem 0.9rem; border-bottom: 1px solid var(--border);
  background: var(--accent); color: var(--accent-foreground); font-size: 0.82rem; flex-shrink: 0;
}
.niwa-banner.danger { background: color-mix(in srgb, var(--destructive) 12%, var(--card)); color: var(--destructive); }
.niwa-banner[hidden] { display: none; }
.niwa-discuss {
  padding: 0.7rem 0.9rem; border-bottom: 1px solid var(--border);
  background: var(--card); font-size: 0.82rem; flex-shrink: 0;
}
.niwa-discuss[hidden] { display: none; }
.niwa-sandbox-wrap { flex: 1; min-height: 0; display: flex; }
#niwa-app-sandbox { flex: 1; width: 100%; height: 100%; border: 0; display: block; background: var(--background); }
</style>
</head>
<body>
${headerHtml}
<div id="niwa-revoked-banner" class="niwa-banner" hidden role="status">
  <span>Доступ к приложению изменился. Откройте его заново.</span>
  <a href="${escapeHtml(appsHref)}">Все приложения</a>
</div>
<div id="niwa-draft-banner" class="niwa-banner" hidden role="status">
  <span>Вышла новая версия приложения. Старая версия больше не сохраняет изменения.</span>
  <button id="niwa-draft-save-btn" type="button">Сохранить черновик и обновить</button>
  <button id="niwa-draft-discard-btn" type="button">Отказаться и обновить</button>
</div>
<div id="niwa-crash-banner" class="niwa-banner danger" hidden role="alert">
  <span>Автоперезагрузка остановлена: обнаружен цикл сбоев запуска приложения.</span>
  ${
    args.previousVersion
      ? `<button id="niwa-rollback-btn" type="button">Откатиться на ${escapeHtml(args.previousVersion.slice(0, 8))}</button>`
      : ""
  }
  <button id="niwa-retry-btn" type="button">Попробовать снова</button>
</div>
<div id="niwa-discuss-panel" class="niwa-discuss" hidden>
  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:0.4rem;">
    <strong>Черновик для обсуждения с агентом</strong>
    <div style="display:flex;gap:0.4rem;">
      <button id="niwa-discuss-copy-btn" type="button">Копировать</button>
      <button id="niwa-discuss-close-btn" type="button">Закрыть</button>
    </div>
  </div>
  <pre id="niwa-discuss-text" style="margin:0;max-height:10rem;"></pre>
</div>
<div class="niwa-sandbox-wrap">
  <iframe
    id="niwa-app-sandbox"
    data-slot="niwa-app-sandbox"
    title="${escapeHtml(args.title)}"
    sandbox="allow-scripts"
    data-frame-url="${escapeHtml(args.frameUrl)}"
  ></iframe>
</div>
<script id="niwa-host-config" type="application/json">${safeInlineJson(args.hostConfig)}</script>
<script src="${escapeHtml(hostClientSrc)}"></script>
</body>
</html>`;
}

// -----------------------------------------------------------------------------
// Route Handlers

/** Serve `/assets/niwa-app-host.js` on the trusted origin. */
export async function appHostClientResponse(context: AppGatewayContext, request: Request): Promise<Response> {
  if (request.method !== "GET") {
    return new Response("the method is not allowed here", {
      status: 405,
      headers: { allow: "GET", "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...BASE_HOST_HEADERS },
    });
  }
  const built = await context.apps.hostClient();
  if ("problem" in built) {
    return hostText(500, `failed to build app host client: ${built.problem}`);
  }
  return new Response(built.code, {
    headers: {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "no-cache",
      "content-security-policy": TRUSTED_HOST_CSP,
      ...BASE_HOST_HEADERS,
    },
  });
}

/**
 * Handle `GET /a/...` — Standalone Sandboxed App Host Page.
 *
 * Legacy `/a/_/niwa.js`, cookie-bearing author execution, and on-the-fly `.tsx` compilation
 * are completely removed (return 404).
 */
export async function userAppResponse(context: AppGatewayContext, request: Request, url: URL): Promise<Response> {
  if (request.method !== "GET") {
    return new Response("the method is not allowed here", {
      status: 405,
      headers: { allow: "GET", "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...BASE_HOST_HEADERS },
    });
  }

  const pathname = url.pathname;
  if (!viewerCanReadApp(context)) return hostText(403, "app access denied");
  if (pathname === "/a" || pathname === "/a/") return hostText(404, "there is no such app");
  if (pathname.startsWith(FRAME_PATH)) {
    const destination = request.headers.get("sec-fetch-dest");
    if (destination && destination !== "iframe") return hostText(404, "app frame required");
    const nonce = pathname.slice(FRAME_PATH.length);
    const pending = frames.get(context.broker);
    const frame = pending?.get(nonce);
    const session = frame && context.broker.getSession(frame.session);
    if (!frame || !session || !sameViewer(session.viewer, await frameViewer(context)) ||
        await appAccessVersion(context) !== session.accessVersion || !pending?.delete(nonce)) {
      return hostText(404, "no pending app frame");
    }
    const current = await fetchActiveAppInfo(context.api, session.appId, session.digest);
    if (!current || current.removed || !current.versions?.some(v => v.version === session.digest && v.approvalStatus === "approved")
        || (!session.readOnly && (current.version ?? current.head) !== session.digest)) {
      return hostText(404, "app version no longer available");
    }
    return new Response(frame.html, { headers: {
      ...BASE_HOST_HEADERS,
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": frame.csp + "; sandbox allow-scripts; frame-ancestors 'self'",
    } });
  }
  // Legacy `/a/_/niwa.js` and `/a/_/*` direct bridges are removed!
  if (pathname.startsWith("/a/_/")) return hostText(404, "legacy app bridge has been removed; use sandboxed window.niwa");

  const afterPrefix = pathname.slice(APPS_PREFIX.length);
  const firstSlash = afterPrefix.indexOf("/");
  const id = firstSlash < 0 ? afterPrefix : afterPrefix.slice(0, firstSlash);
  if (!isValidAppId(id)) return hostText(404, "there is no such app");

  const remainder = firstSlash < 0 ? "" : afterPrefix.slice(firstSlash + 1);
  const secondSlash = remainder.indexOf("/");
  const secondSegment = secondSlash < 0 ? remainder : remainder.slice(0, secondSlash);

  const isPinnedDigest = APP_VERSION_RE.test(secondSegment);
  const activeInfo = await fetchActiveAppInfo(context.api, id, isPinnedDigest ? secondSegment : undefined);
  const activeDigest = activeInfo?.version ?? activeInfo?.head;

  let digest: string;
  let subpath: string;
  let readOnly: boolean;

  if (isPinnedDigest) {
    if (!activeInfo || activeInfo.removed || !activeDigest ||
      !activeInfo.versions?.some(v => v.version === secondSegment && v.approvalStatus === "approved")) {
      return hostText(404, "there is no such approved app version");
    }
    digest = secondSegment;
    subpath = secondSlash < 0 ? "" : remainder.slice(secondSlash + 1);
    readOnly = true; // Pinned digest view is ALWAYS read-only!
  } else {
    if (activeInfo?.removed === true || activeDigest === undefined || !APP_VERSION_RE.test(activeDigest)) {
      return hostText(404, "there is no such app");
    }
    digest = activeDigest;
    subpath = remainder;
    readOnly = false;
  }

  if (!isSafeSubpath(subpath)) {
    return hostText(400, "invalid app subpath");
  }
  // Never serve or compile raw source modules (.ts/.tsx/.jsx/.mjs/.cjs/.map) on view.
  if (/\.(?:tsx?|jsx|mjs|cjs|map)$/i.test(subpath)) {
    return hostText(404, "raw app source files are compiled at publish time and are not served directly");
  }

  const manifest = await readVersionManifest(context.home, id, digest);
  if (manifest === undefined) {
    return hostText(404, "there is no such app version");
  }

  const versionDir = join(context.home, "apps", id, digest);
  let versionRoot: string;
  try {
    versionRoot = await realpath(versionDir);
  } catch {
    return hostText(404, "there is no such app version");
  }

  // Load prebuilt HTML document (`_built/document.html` compiled at publish time) or plain HTML entry.
  // NEVER compile `.ts`/`.tsx` on view!
  const candidateRel = manifest.builtEntry ?? manifest.entry ?? "index.html";
  const resolved = await containedFile(versionRoot, candidateRel);
  if (resolved === undefined) {
    return hostText(404, "app entry document not found");
  }
  const ext = extname(resolved.path).toLowerCase();
  if (!HTML_EXTENSIONS.has(ext)) {
    return hostText(500, "app bundle was not prebuilt into HTML at publish time");
  }

  const authorHtml = await readFile(resolved.path, "utf8");
  const bootstrap = await context.apps.bootstrap();
  if ("problem" in bootstrap) {
    return hostText(500, `failed to load app bootstrap: ${bootstrap.problem}`);
  }

  const nonce = randomBytes(18).toString("base64url");
  const assembled = assembleSandboxedAppDocument({
    appId: id,
    authorHtml,
    bootstrapCode: bootstrap.code,
    bootstrapHash: bootstrap.cspHash,
    nonce,
  });
  if (!assembled.ok) {
    return hostText(400, `app document rejected by sandbox security validator: ${assembled.problems.join("; ")}`);
  }

  const basePath = normalizeBasePath(context.basePath);
  const policy = resolveEffectivePolicy(activeInfo, manifest);
  const effectiveReadOnly = readOnly || policy.approvalStatus !== "approved";
  const viewer = await frameViewer(context);
  const accessVersion = await appAccessVersion(context);
  if (accessVersion === undefined) return hostText(403, "app access denied");
  // Unversioned providers may serve static apps. They cannot prove a workflow binding.
  const generation = activeInfo?.generation ?? 0;

  const session = context.broker.createSession({
    appId: id,
    digest,
    generation,
    readOnly: effectiveReadOnly,
    viewer,
    accessVersion,
    policy,
  });

  stageFrame(context.broker, nonce, { session: session.id, html: assembled.html, csp: assembled.csp });

  // Previous approved version for crash-loop rollback button.
  const previousVersion = activeInfo?.versions?.find(
    (ver) => ver.version !== digest && (ver.approvalStatus === undefined || ver.approvalStatus === "approved"),
  )?.version;

  const embedded = url.searchParams.get("embed") === "1";
  const configuredCompact = context.compactAppIds?.has(id) === true;
  const title = activeInfo?.title ?? manifest.title ?? id;
  const pageHtml = renderTrustedAppHostPage({
    appId: id,
    title,
    ...(activeInfo?.icon === undefined ? {} : { icon: activeInfo.icon }),
    digest,
    generation,
    readOnly: effectiveReadOnly,
    ...(previousVersion === undefined ? {} : { previousVersion }),
    embedded,
    permissionsBadge: permissionsBadgeText(policy, effectiveReadOnly),
    frameUrl: basePath + FRAME_PATH + nonce,
    ...(configuredCompact ? { compactChrome: true } : {}),
    basePath,
    ...(context.app?.fontStylesheet === undefined ? {} : { fontStylesheet: context.app.fontStylesheet }),
    hostConfig: {
      appId: id,
      digest,
      generation,
      readOnly: effectiveReadOnly,
      ...(previousVersion === undefined ? {} : { previousVersion }),
      viewSessionId: session.id,
      nonce,
      subpath: subpath === "" ? "/" : `/${subpath}`,
      embedded,
      canFiles: policy.capabilities.files,
      canSessions: policy.capabilities.sessions || policy.fullAccessPlugins.includes("sessions"),
      ...(configuredCompact ? { compactChrome: true } : {}),
      basePath,
    },
  });

  return new Response(pageHtml, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": TRUSTED_HOST_CSP,
      ...BASE_HOST_HEADERS,
    },
  });
}

// -----------------------------------------------------------------------------
// Server-Side App Broker HTTP/SSE Endpoints (`/api/app-broker/*`)

const BrokerRpcBodySchema = z.object({
  session: z.string().min(1),
  op: z.string().min(1),
  args: z.unknown().optional(),
});

const BrokerCloseBodySchema = z.object({
  session: z.string().min(1),
});

async function readBoundedText(request: Request, maxBytes: number): Promise<{ readonly text: string; readonly bytes: number } | undefined> {
  const rawLen = request.headers.get("content-length");
  if (rawLen !== null && Number(rawLen) > maxBytes) return undefined;
  if (request.body === null) return { text: "", bytes: 0 };
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { text: text + decoder.decode(), bytes };
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        void reader.cancel().catch(() => undefined);
        return undefined;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function currentJournalSeq(api: NiwaApi): Promise<ReturnType<typeof seq>> {
  try {
    const read = await api.call(RECORDS_READ_ACTION, { tail: 1 });
    const next = (read as { next?: unknown }).next;
    return typeof next === "number" && Number.isSafeInteger(next) && next >= 0 ? seq(next) : seq(0);
  } catch {
    return seq(0);
  }
}

/** Handle `/api/app-broker/rpc`, `/api/app-broker/events`, and `/api/app-broker/close`. */
export async function appBrokerResponse(
  context: AppGatewayContext,
  request: Request,
  url: URL,
): Promise<Response | undefined> {
  const pathname = url.pathname;
  if (!viewerCanReadApp(context)) return hostText(403, "app access denied");
  if (!pathname.startsWith(APP_BROKER_PREFIX)) return undefined;

  if (pathname === "/api/app-broker/verify") {
    if (request.method !== "GET") return hostText(405, "method not allowed", { allow: "GET" });
    const session = context.broker.getSession(url.searchParams.get("session") ?? "");
    if (session === undefined || !sameViewer(session.viewer, await frameViewer(context))) {
      return hostText(403, "app access denied");
    }
    const current = await fetchActiveAppInfo(context.api, session.appId);
    if (!current || current.removed || await appAccessVersion(context) !== session.accessVersion) {
      context.broker.destroySession(session.id, "app access changed");
      return hostText(403, "app access denied");
    }
    return new Response(null, { status: 204, headers: { "cache-control": "no-store", ...BASE_HOST_HEADERS } });
  }

  if (pathname === "/api/app-broker/rpc") {
    if (request.method !== "POST") {
      return new Response("the method is not allowed here", {
        status: 405,
        headers: { allow: "POST", "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...BASE_HOST_HEADERS },
      });
    }
    const raw = await readBoundedText(request, MAX_BROKER_POST_BYTES);
    if (raw === undefined) return hostJson(413, { ok: false, error: { code: "invalid", message: "RPC payload too large" } });
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw.text);
    } catch {
      return hostJson(400, { ok: false, error: { code: "invalid", message: "invalid JSON body" } });
    }
    const body = BrokerRpcBodySchema.safeParse(parsedJson);
    if (!body.success) {
      return hostJson(400, { ok: false, error: { code: "invalid", message: "invalid broker RPC request" } });
    }
    if (context.viewer !== undefined) {
      const session = context.broker.getSession(body.data.session);
      if (session !== undefined && !sameViewer(session.viewer, context.viewer)) {
        return hostJson(403, { ok: false, error: { code: "denied", message: "viewing session belongs to another viewer" } });
      }
    }
    // External identities must never read personal projections through the
    // gateway's fallback owner client. Re-evaluate the current viewer on each RPC.
    if (context.viewer && body.data.op === "call") {
      const args = body.data.args;
      const name = args && typeof args === "object" && "action" in args && typeof args.action === "string"
        ? args.action.trim() : "";
      if (name.startsWith("initiative.") || name === "rin.now" || name === "app.list") {
        const { owner, actions } = context.viewer;
        if ((!owner && !context.scopedApi) || (!owner && name === "rin.now") || (actions && !actions.includes(name))) {
          return hostJson(403, { ok: false, error: { code: "denied", message: "viewer cannot read this projection" } });
        }
      }
    }
    const outcome = await context.broker.handleRpc(context.api, body.data.session, body.data.op, body.data.args, raw.bytes);
    return hostJson(200, outcome);
  }

  if (pathname === "/api/app-broker/close") {
    if (request.method !== "POST") {
      return new Response("the method is not allowed here", {
        status: 405,
        headers: { allow: "POST", "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...BASE_HOST_HEADERS },
      });
    }
    const raw = await readBoundedText(request, 16 * 1024);
    if (raw === undefined) return hostText(413, "payload too large");
    try {
      const parsed = BrokerCloseBodySchema.safeParse(JSON.parse(raw.text));
      if (parsed.success) {
        if (context.viewer !== undefined) {
          const session = context.broker.getSession(parsed.data.session);
          if (session !== undefined && !sameViewer(session.viewer, context.viewer)) {
            return hostText(403, "viewing session belongs to another viewer");
          }
        }
        context.broker.destroySession(parsed.data.session, "closed by trusted parent");
      }
    } catch {
      // Ignore malformed beacon on unload.
    }
    return hostJson(200, { closed: true });
  }

  if (pathname === "/api/app-broker/events") {
    if (request.method !== "GET") {
      return new Response("the method is not allowed here", {
        status: 405,
        headers: { allow: "GET", "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...BASE_HOST_HEADERS },
      });
    }
    const sessionId = url.searchParams.get("session") ?? "";
    const session = context.broker.getSession(sessionId);
    if (session === undefined) {
      return hostText(403, "viewing session is expired or revoked");
    }
    if (context.viewer !== undefined && !sameViewer(session.viewer, context.viewer)) {
      return hostText(403, "viewing session belongs to another viewer");
    }

    const from = await currentJournalSeq(context.api);
    const feed = context.api.records.since({
      types: [recordTypeName("kv.changed"), recordTypeName("app.published"), recordTypeName("app.activated"), recordTypeName("app.removed")],
      from,
    });
    const iterator = feed[Symbol.asyncIterator]();
    try {
      await feed.ready;
    } catch (error) {
      void iterator.return?.().catch(() => undefined);
      if (isDenied(error)) return hostText(403, "journal observation denied");
      throw error;
    }

    const boundNamespace = `app:${session.appId}`;
    const encoder = new TextEncoder();
    let closed = false;
    let end = (_close = true): void => undefined;

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const write = (chunk: string): void => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            end(false);
          }
        };

        const onRevoke = (reason: string): void => {
          write(`event: revoked\ndata: ${JSON.stringify({ reason, at: Date.now() })}\n\n`);
          end(true);
        };
        session.onRevoke.add(onRevoke);

        end = (close = true) => {
          if (closed) return;
          closed = true;
          session.onRevoke.delete(onRevoke);
          context.streams.delete(end);
          void iterator.return?.().catch(() => undefined);
          if (close) {
            try {
              controller.close();
            } catch {
              // Ignore already-closed stream.
            }
          }
        };

        context.streams.add(end);
        write(": connected\n\n");

        void (async () => {
          try {
            for (;;) {
              const next = await iterator.next();
              if (closed || next.done === true) break;
              const rec = next.value;
              const data = rec.data as Record<string, unknown> | null;
              if (data === null || typeof data !== "object") continue;

              if (rec.type === "kv.changed" && data.namespace === boundNamespace && typeof data.key === "string") {
                const notice = {
                  topic: `state:${data.key}`,
                  key: data.key,
                  rev: typeof data.version === "number" ? String(data.version) : undefined,
                  deleted: data.deleted === true ? true : undefined,
                  at: rec.at,
                  keys: [data.key],
                };
                write(`event: state\nid: ${String(rec.seq)}\ndata: ${JSON.stringify(notice)}\n\n`);
              } else if ((rec.type === "app.published" || rec.type === "app.activated") && data.id === session.appId) {
                const nextDigest = typeof data.version === "string" ? data.version : undefined;
                const nextGen = typeof data.generation === "number" ? data.generation : undefined;
                if (nextDigest !== undefined && nextDigest !== session.digest && !session.readOnly) {
                  context.broker.revokeStaleWritesForApp(session.appId, nextDigest, nextGen);
                  write(
                    `event: version\nid: ${String(rec.seq)}\ndata: ${JSON.stringify({ appId: session.appId, digest: nextDigest, generation: nextGen })}\n\n`,
                  );
                }
              } else if (rec.type === "app.removed" && data.id === session.appId) {
                context.broker.destroySession(session.id, "app was removed");
                return;
              }
            }
          } catch {
            // Stream closed.
          } finally {
            end();
          }
        })();
      },
      cancel() {
        end(false);
      },
    });

    return new Response(body, {
      headers: {
        "content-type": context.sseType,
        "cache-control": "no-store",
        "content-security-policy": TRUSTED_HOST_CSP,
        ...BASE_HOST_HEADERS,
      },
    });
  }

  return hostText(404, "unknown app broker route");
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

function appFileUrl(id: string, name: string, basePath = ""): string {
  const base = normalizeBasePath(basePath);
  return `${base}/api/apps/${encodeURIComponent(id)}/files/${encodeURIComponent(name)}`;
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

/** Handle `/api/apps/<id>/files` and `/api/apps/<id>/files/<name>`. Returns `undefined` when not a files route. */
export async function appFilesResponse(context: AppGatewayContext, request: Request, url: URL): Promise<Response | undefined> {
  const pathname = url.pathname;
  if (!pathname.startsWith(APP_FILES_PREFIX)) return undefined;
  if (!viewerCanReadApp(context)) return hostText(403, "app access denied");

  const rest = pathname.slice(APP_FILES_PREFIX.length);
  const slashIndex = rest.indexOf("/");
  if (slashIndex < 0) return undefined;

  const id = rest.slice(0, slashIndex);
  const tail = rest.slice(slashIndex + 1);
  if (tail !== "files" && !tail.startsWith("files/")) return undefined;

  if (!isValidAppId(id)) return hostText(400, "invalid app id");

  // The files route reads the disk directly. Authorize the exact app with
  // the current viewer on every request, including GET, upload and DELETE.
  const active = await fetchActiveAppInfo(context.api, id);
  if (!active || active.id !== id || active.removed || !active.head ||
      active.policy?.approvalStatus !== "approved" || !active.policy.capabilities?.files) {
    return hostText(403, "app access denied");
  }

  const filesDir = join(context.home, "apps", id, "files");

  if (tail === "files") {
    if (request.method === "GET") {
      let names: string[];
      try {
        names = await readdir(filesDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return hostJson(200, { files: [] });
        throw error;
      }
      let rootReal: string;
      try {
        rootReal = await realpath(filesDir);
      } catch {
        return hostJson(200, { files: [] });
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
            url: appFileUrl(id, name, context.basePath),
          });
        } catch {
          // Skip files that disappeared concurrently.
        }
      }
      return hostJson(200, { files });
    }

    if (request.method === "POST") {
      const contentType = request.headers.get("content-type") ?? "";
      let filename: string | null | undefined;
      let bytes: Uint8Array;

      if (contentType.toLowerCase().startsWith("multipart/form-data")) {
        const declared = Number(request.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > MAX_APP_FILE_BYTES + 1024 * 1024) {
          return hostText(413, "file exceeds maximum size limit");
        }
        let form: Awaited<ReturnType<Request["formData"]>>;
        try {
          form = await request.formData();
        } catch {
          return hostText(400, "invalid multipart form data");
        }
        const entry = form.get("file");
        if (entry === null || typeof entry === "string") {
          return hostText(400, 'multipart upload requires a "file" field');
        }
        const blob = entry as Blob;
        if (blob.size > MAX_APP_FILE_BYTES) return hostText(413, "file exceeds maximum size limit");
        const formName = form.get("name");
        filename =
          url.searchParams.get("name") ??
          request.headers.get("x-filename") ??
          (typeof formName === "string" && formName.trim() !== "" ? formName : undefined) ??
          ("name" in blob && typeof (blob as File).name === "string" ? (blob as File).name : undefined);
        if (!isSafeAppFilename(filename)) return hostText(400, "invalid filename");
        const buffer = await blob.arrayBuffer();
        if (buffer.byteLength > MAX_APP_FILE_BYTES) return hostText(413, "file exceeds maximum size limit");
        bytes = new Uint8Array(buffer);
      } else {
        filename = url.searchParams.get("name") ?? request.headers.get("x-filename");
        if (!isSafeAppFilename(filename)) return hostText(400, "invalid filename");
        const raw = await readBoundedRawBody(request, MAX_APP_FILE_BYTES);
        if (raw === undefined) return hostText(413, "file exceeds maximum size limit");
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
        url: appFileUrl(id, filename, context.basePath),
      };
      return hostJson(200, meta);
    }

    return new Response("the method is not allowed here", {
      status: 405,
      headers: { allow: "GET, POST", "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...BASE_HOST_HEADERS },
    });
  }

  const rawName = tail.slice("files/".length);
  if (rawName === "" || rawName.includes("/")) return hostText(400, "invalid filename");
  let decodedName: string;
  try {
    decodedName = decodeURIComponent(rawName);
  } catch {
    return hostText(400, "invalid filename");
  }
  if (!isSafeAppFilename(decodedName)) return hostText(400, "invalid filename");

  if (request.method === "GET") {
    const resolved = await containedFile(filesDir, decodedName);
    if (resolved === undefined) return hostText(404, "there is no such file");
    const contentType = typeOf(decodedName);
    const headers: Record<string, string> = {
      "content-type": contentType,
      "content-disposition": contentDispositionHeader(decodedName, contentType),
      "cache-control": "no-cache",
      ...BASE_HOST_HEADERS,
    };
    // Active content NEVER executes on the trusted origin!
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
      return hostJson(200, { deleted: false });
    }
    const targetPath = join(rootReal, decodedName);
    if (!isWithinRoot(rootReal, targetPath)) return hostText(400, "invalid filename");
    try {
      const info = await lstat(targetPath);
      if (!info.isFile()) return hostText(404, "there is no such file");
      await unlink(targetPath);
      return hostJson(200, { deleted: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return hostJson(200, { deleted: false });
      throw error;
    }
  }

  return new Response("the method is not allowed here", {
    status: 405,
    headers: { allow: "GET, DELETE", "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...BASE_HOST_HEADERS },
  });
}
