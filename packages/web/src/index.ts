import { niwaSvg, niwaIconLink } from "@niwa-labs/surface/encoders";
/**
 * index.ts — the web surface: a thin client of the core.
 *
 * Serves:
 * - Local loopback login (`GET /login?secret=`) setting an HttpOnly `SameSite=Strict` cookie.
 * - Cockpit shell assets (`/assets/...`), SPA routes (`/`), and prebuilt/cached trusted `UI_MODULE` bundles (`/modules/...`).
 * - Surface HTTP/SSE endpoints (`/api/catalogue`, `/api/surface/{read,resolve,catalog,explain}`, `/api/live`, `/api/call`).
 * - Standalone Sandboxed App Host Page (`/a/<id>/` & `/a/<id>/<digest>/`) + server-bound App Broker (`/api/app-broker/*`)
 *   + per-app binary files (`/api/apps/<id>/files`).
 * - Local web discovery via `<home>/run/web.json` (mode `0600`, origin + path ONLY — never secrets) and `web.endpoint` action.
 */

import { randomBytes } from "node:crypto";

import { z } from "zod";

import { actionName, CallError, RecordQuerySchema, recordId, seq } from "@niwa-labs/core";
import { readOwnerToken, connect, RECORDS_READ_ACTION } from "@niwa-labs/client";
import type { ActionName, Description, FaultCode, RecordQuery, SpeaksFor } from "@niwa-labs/core";
import type { NiwaApi } from "@niwa-labs/client";
import {
  SURFACE_EXPLAIN_ACTION,
  SURFACE_READ_ACTION,
  SURFACE_RESOLVE_ACTION,
  SurfaceExplainInputSchema,
  SurfaceReadInputSchema,
  SurfaceResolveInputSchema,
} from "@niwa-labs/surface/contract";

import { ASSETS_PREFIX, assetFile, catalogueOf, MODULES_PREFIX, ModuleBuilds, normalizeBasePath, pageOf, typeOf } from "./app.ts";
import type { ServedCatalogue, ServedModule, WebApp } from "./app.ts";
import {
  AppBroker,
  createParentPortChannel,
  CrashLoopGuard,
  defaultAppPolicy,
  isActionAllowedByPolicy,
  isHardBlockedAppAction,
  pluginMatchesAction,
  type AppBrokerLimits,
  type AppEffectivePolicy,
  type AppViewSession,
  type AppWorkflowBinding,
  type BrokerRpcResult,
  type ParentPortChannel,
} from "./app-broker.ts";
import {
  APP_PORT_PROTOCOL_VERSION,
  createSandboxedNiwaClient,
  NiwaClientError,
  sanitizeReportText,
  type SandboxedClientEnv,
  type SandboxedNiwaClientHandle,
} from "./app-bootstrap.ts";
import {
  APP_BROKER_PREFIX,
  APP_HOST_CLIENT_PATH,
  APPS_PREFIX,
  AppHostAssets,
  appBrokerResponse,
  appFilesResponse,
  appHostClientResponse,
  assembleSandboxedAppDocument,
  buildSandboxedAppCsp,
  isSafeAppFilename,
  isValidAppId,
  MAX_APP_FILE_BYTES,
  userAppResponse,
  validateAndHashSandboxedHtml,
} from "./apps.ts";
import {
  createWebEndpointAction,
  readWebEndpoint,
  removeWebEndpoint,
  resolveTargetWebPath,
  WEB_ENDPOINT_REL_PATH,
  webEndpoint,
  webEndpointFilePath,
  WebEndpointInputSchema,
  WebEndpointOutputSchema,
  WebEndpointRecordSchema,
  writeWebEndpoint,
  type WebEndpointInput,
  type WebEndpointOutput,
  type WebEndpointRecord,
} from "./endpoint.ts";
import { followFeed, readFeed } from "./feed.ts";
import { isDenied } from "./denial.ts";
import { liveStreamResponse, MAX_LIVE_TOPICS } from "./live.ts";
import { LOGIN_PATH, WebLogin } from "./login.ts";
import { sessionStreamResponse } from "./session-stream.ts";
import { runSource, workflowSource } from "./source.ts";
import { chainOf } from "./trace.ts";
import type { Chain } from "./trace.ts";
import { viewerOf } from "./viewer.ts";

export { feedOf } from "./feed.ts";
export { normalizeBasePath } from "./app.ts";
export type { ServedCatalogue, ServedModule, WebApp } from "./app.ts";
export type { Chain, ChainRecord } from "./trace.ts";
export {
  AppBroker,
  createParentPortChannel,
  CrashLoopGuard,
  defaultAppPolicy,
  isActionAllowedByPolicy,
  isHardBlockedAppAction,
  pluginMatchesAction,
  type AppBrokerLimits,
  type AppEffectivePolicy,
  type AppViewSession,
  type AppWorkflowBinding,
  type BrokerRpcResult,
  type ParentPortChannel,
};
export {
  APP_PORT_PROTOCOL_VERSION,
  createSandboxedNiwaClient,
  NiwaClientError,
  sanitizeReportText,
  type SandboxedClientEnv,
  type SandboxedNiwaClientHandle,
};
export {
  assembleSandboxedAppDocument,
  buildSandboxedAppCsp,
  isSafeAppFilename,
  isValidAppId,
  MAX_APP_FILE_BYTES,
  validateAndHashSandboxedHtml,
};
export {
  createWebEndpointAction,
  readWebEndpoint,
  removeWebEndpoint,
  resolveTargetWebPath,
  WEB_ENDPOINT_REL_PATH,
  webEndpoint,
  webEndpointFilePath,
  WebEndpointInputSchema,
  WebEndpointOutputSchema,
  WebEndpointRecordSchema,
  writeWebEndpoint,
  type WebEndpointInput,
  type WebEndpointOutput,
  type WebEndpointRecord,
};
export { MAX_LIVE_TOPICS };

/**
 * The name the web surface gives itself.
 */
export const WEB_CLIENT_ID = "web";

/** The action that answers an open request, when the requests module has declared it. */
const ANSWER_ACTION = "request.answer";

/** What the web surface needs. */
export interface WebOptions {
  /** The home of the running host: where the journal is. */
  readonly home: string;
  /** The port to listen on; 0 asks the system for a free one. */
  readonly port?: number;
  /** Speak for the owner when configured with `"owner"`. */
  readonly speaksFor?: SpeaksFor;
  /** Actions with custom input/output checks supplied by the umbrella composition. */
  readonly ownerActions?: readonly OwnerAction[];
  /** Fallback pages served when no Cockpit app is attached. */
  readonly pages: WebPages;
  /** The built Cockpit app and its shared modules. */
  readonly app?: WebApp;
  /** Optional custom AppBroker rate/size/concurrency limits (primarily for tests). */
  readonly appBrokerLimits?: AppBrokerLimits;
  /** Optional app IDs that render with compact host chrome and default dark theme. */
  readonly compactAppIds?: readonly string[];
}

/** Fallback pages of the web surface when no Cockpit app is attached. */
export interface WebPages {
  feed(): string;
  trace(recordId: string, chain: Chain): string;
}

export interface OwnerActionRef {
  readonly name: ActionName;
  readonly input: z.ZodType;
  readonly output: z.ZodType;
}

export interface OwnerAction {
  readonly ref: OwnerActionRef;
  readonly refuse?: (input: Record<string, unknown>) => string | undefined;
  readonly shape?: (answer: unknown) => Promise<unknown>;
}

interface Calls {
  readonly hooks: ReadonlyMap<string, OwnerAction>;
  readonly body: z.ZodType<{ action: string; input?: unknown }>;
}

/** Authenticated viewer identity supplied by an external host (e.g. reverse proxy or multi-user gateway). */
export interface WebAuthViewer {
  readonly id: string;
  readonly kind: string;
  readonly owner: boolean;
  /** Change when app-visible policy changes without a new client grant or action list. */
  readonly accessRevision?: string;
  readonly actions?: readonly string[];
}

/** Result of external per-request authentication in `createWebHandler`. */
export type WebAuthOutcome =
  | {
      readonly ok: true;
      readonly viewer: WebAuthViewer;
      /** Required for non-owners. The default API may have owner privileges. */
      readonly api?: NiwaApi;
      readonly clientId?: string;
      readonly speaksForOwner?: boolean;
    }
  | {
      readonly ok: false;
      readonly response: Response;
    };

/** Configuration for an embeddable, externally authenticated Niwa Web request handler. */
export interface WebHandlerOptions {
  /** The home of the running host: where apps and files live. */
  readonly home: string;
  /** Default Niwa API client (caller owns its lifecycle unless `closeApi: true`). */
  readonly api: NiwaApi;
  /** Close `api` when `handler.close()` is called (defaults to `false`). */
  readonly closeApi?: boolean;
  /** Optional URL mount prefix (e.g. `"/niwa"`). Defaults to `""` (root). */
  readonly basePath?: string;
  /** Optional public origin (e.g. `"https://example.com"`) accepted in CSRF `Origin` checks behind a reverse proxy. */
  readonly publicOrigin?: string;
  /** Speak for the owner when configured with `"owner"`. */
  readonly speaksFor?: SpeaksFor;
  /** Actions with custom input/output checks supplied by the umbrella composition. */
  readonly ownerActions?: readonly OwnerAction[];
  /** Fallback pages served when no Cockpit app is attached. */
  readonly pages?: WebPages;
  /** The built Cockpit app and its shared modules. */
  readonly app?: WebApp;
  /** Optional custom AppBroker rate/size/concurrency limits. */
  readonly appBrokerLimits?: AppBrokerLimits;
  /** Optional app IDs that render with compact host chrome and default dark theme. */
  readonly compactAppIds?: readonly string[];
  /** External per-request authentication and authorization callback. */
  readonly authenticate: (request: Request, innerPath: string, url: URL) => Promise<WebAuthOutcome> | WebAuthOutcome;
}

/** An embeddable HTTP/SSE request handler for the Niwa Web surface. */
export interface WebHandler {
  readonly basePath: string;
  fetch(request: Request, server?: { timeout(req: Request, seconds: number): void }): Promise<Response>;
  close(): Promise<void>;
}

interface SharedContext {
  readonly home: string;
  readonly streams: Set<() => void>;
  readonly calls: Calls;
  readonly pages: WebPages;
  readonly app: WebApp | undefined;
  readonly builds: ModuleBuilds;
  readonly apps: AppHostAssets;
  readonly broker: AppBroker;
  readonly basePath: string;
  readonly compactAppIds: ReadonlySet<string>;
}

interface RequestContext {
  readonly api: NiwaApi;
  readonly clientId: string;
  readonly speaksForOwner: boolean;
  readonly innerPath: string;
  readonly innerUrl: URL;
  readonly viewer?: WebAuthViewer;
  readonly scopedApi?: boolean;
  readonly login?: WebLogin;
}

function escapeFallbackHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function defaultFallbackPage(title: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${escapeFallbackHtml(title)}</title></head>
<body><h1>${escapeFallbackHtml(title)}</h1><p>The cockpit app is not attached; the API is served under /api.</p></body>
</html>
`;
}

const DEFAULT_PAGES: WebPages = {
  feed: () => defaultFallbackPage("Niwa"),
  trace: (id) => defaultFallbackPage(`Niwa: ${id}`),
};

function normalizeOrigin(raw?: string): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  try {
    return new URL(raw).origin;
  } catch {
    return raw.trim().replace(/\/+$/, "");
  }
}

/**
 * Create an embeddable, multi-user-safe HTTP/SSE handler for the full Niwa Web surface.
 * Supports mounting under a URL `basePath` (e.g. `"/niwa"`), reverse-proxy `publicOrigin` CSRF
 * matching, and external per-request authentication + scoped `NiwaApi` / viewer isolation.
 */
export function createWebHandler(options: WebHandlerOptions): WebHandler {
  const basePath = normalizeBasePath(options.basePath);
  const allowedOrigin = normalizeOrigin(options.publicOrigin);
  const shared: SharedContext = {
    home: options.home,
    streams: new Set<() => void>(),
    calls: callsOf(options.ownerActions ?? []),
    pages: options.pages ?? DEFAULT_PAGES,
    app: options.app,
    builds: new ModuleBuilds(),
    apps: new AppHostAssets(),
    broker: new AppBroker(options.appBrokerLimits),
    basePath,
    compactAppIds: new Set(options.compactAppIds ?? []),
  };

  let closing: Promise<void> | undefined;
  return {
    basePath,
    async fetch(request: Request, server?: { timeout(req: Request, seconds: number): void }): Promise<Response> {
      try {
        const url = new URL(request.url);
        let innerPath = url.pathname;
        if (basePath !== "") {
          if (url.pathname === basePath) {
            return new Response(null, {
              status: 302,
              headers: { location: `${basePath}/${url.search}`, ...SECURITY_HEADERS },
            });
          }
          if (!url.pathname.startsWith(`${basePath}/`)) {
            return text(404, "there is no such page");
          }
          innerPath = url.pathname.slice(basePath.length);
        }
        const innerUrl = new URL(url.href);
        innerUrl.pathname = innerPath;

        const auth = await options.authenticate(request, innerPath, innerUrl);
        if (!auth.ok) return auth.response;
        if (!auth.viewer.owner && auth.api === undefined) {
          return text(403, "a scoped API is required for this viewer");
        }

        const origin = request.headers.get("origin");
        if (origin !== null && origin !== url.origin && (allowedOrigin === undefined || origin !== allowedOrigin)) {
          return text(403, "a request from another origin is refused");
        }

        const activeApi = auth.api ?? options.api;
        const activeClientId = auth.clientId ?? auth.viewer.id;
        const activeSpeaksForOwner = auth.speaksForOwner ?? (auth.viewer.owner && options.speaksFor === "owner");

        const response = await dispatchRoute(
          shared,
          {
            api: activeApi,
            clientId: activeClientId,
            speaksForOwner: activeSpeaksForOwner,
            innerPath,
            innerUrl,
            viewer: auth.viewer,
            scopedApi: auth.api !== undefined,
          },
          request,
        );
        if (response.headers.get("content-type") === SSE_TYPE) server?.timeout(request, 0);
        return response;
      } catch (error) {
        return isDenied(error) ? text(403, errorText(error)) : text(500, `the web surface failed: ${errorText(error)}`);
      }
    },
    close(): Promise<void> {
      closing ??= (async () => {
        shared.broker.destroyAll("web handler shutting down");
        for (const end of [...shared.streams]) end();
        if (options.closeApi === true) {
          await options.api.close();
        }
      })();
      return closing;
    },
  };
}

/** A running web surface. */
export interface WebServer {
  readonly port: number;
  readonly url: string;
  /** The link that logs a browser in: works once, never persisted to `<home>/run/web.json`. */
  readonly loginUrl: string;
  /** End every open stream, remove `<home>/run/web.json`, stop listening, and close the core client. */
  close(): Promise<void>;
}

/** Run the web surface of one home. The host must already be running. */
export async function serveWeb(options: WebOptions): Promise<WebServer> {
  const token = options.speaksFor === undefined ? undefined : readOwnerToken(options.home);
  if (options.speaksFor !== undefined && token === undefined) {
    throw new Error(`the host of ${options.home} has not made the owner's token, so the web surface cannot speak for the owner`);
  }
  const tokenSource = options.speaksFor === undefined ? undefined : () => readOwnerToken(options.home);
  const api = await connect({ home: options.home, id: WEB_CLIENT_ID, ...(tokenSource === undefined ? {} : { token: tokenSource }) });
  const login = new WebLogin();
  const hostname = instanceHostname();
  const speaksForOwner = options.speaksFor === "owner";
  const shared: SharedContext = {
    home: options.home,
    streams: new Set<() => void>(),
    calls: callsOf(options.ownerActions ?? []),
    pages: options.pages,
    app: options.app,
    builds: new ModuleBuilds(),
    apps: new AppHostAssets(),
    broker: new AppBroker(options.appBrokerLimits),
    basePath: "",
    compactAppIds: new Set(options.compactAppIds ?? []),
  };
  const { streams } = shared;
  const handle = async (request: Request, listener: Bun.Server<undefined>): Promise<Response> => {
    try {
      const url = new URL(request.url);
      if (url.hostname !== hostname) return text(403, "this host name is not served");
      if (url.pathname !== LOGIN_PATH && !login.allows(request.headers.get("cookie"))) {
        return text(401, "log in with the link the server printed when it started");
      }
      const origin = request.headers.get("origin");
      if (origin !== null && origin !== url.origin) return text(403, "a request from another origin is refused");

      const response = await dispatchRoute(
        shared,
        {
          api,
          clientId: WEB_CLIENT_ID,
          speaksForOwner,
          innerPath: url.pathname,
          innerUrl: url,
          login,
        },
        request,
      );
      if (response.headers.get("content-type") === SSE_TYPE) listener.timeout(request, 0);
      return response;
    } catch (error) {
      return isDenied(error) ? text(403, errorText(error)) : text(500, `the web surface failed: ${errorText(error)}`);
    }
  };
  let server: Bun.Server<undefined>;
  try {
    server = Bun.serve({ hostname: "127.0.0.1", port: options.port ?? 0, idleTimeout: 60, fetch: handle });
  } catch (error) {
    await api.close();
    throw error;
  }
  const port = server.port ?? 0;
  let other: Bun.Server<undefined> | undefined;
  try {
    other = Bun.serve({ hostname: "::1", port, idleTimeout: 60, fetch: handle });
  } catch {
    // No IPv6 loopback here, or the port is taken on it.
  }

  const origin = `http://${hostname}:${port}`;
  const pid = process.pid;
  try {
    await writeWebEndpoint(options.home, {
      origin,
      path: "/",
      pid,
      startedAt: Date.now(),
    });
  } catch (error) {
    await Promise.all([server.stop(true), other?.stop(true)]);
    await api.close();
    throw error;
  }

  let closing: Promise<void> | undefined;
  return {
    port,
    url: origin,
    loginUrl: `${origin}${LOGIN_PATH}?secret=${login.secret}`,
    close(): Promise<void> {
      closing ??= (async () => {
        shared.broker.destroyAll("web server shutting down");
        for (const end of [...streams]) end();
        try {
          await removeWebEndpoint(options.home, origin, pid);
        } finally {
          try {
            await Promise.all([server.stop(true), other?.stop(true)]);
          } finally {
            await api.close();
          }
        }
      })();
      return closing;
    },
  };
}

function instanceHostname(): string {
  return `niwa-${randomBytes(8).toString("hex")}.localhost`;
}

/** The method each exact path takes. */
const METHODS: Readonly<Record<string, string | readonly string[]>> = {
  [LOGIN_PATH]: "GET",
  "/": "GET",
  "/favicon.ico": "GET",
  "/events": "GET",
  "/api/info": "GET",
  "/api/viewer": "GET",
  "/api/catalogue": "GET",
  "/api/surface/catalog": "GET",
  "/api/surface/read": ["GET", "POST"],
  "/api/surface/resolve": "GET",
  "/api/surface/explain": "GET",
  "/api/live": "GET",
  "/api/source": "GET",
  "/api/history": "GET",
  "/api/events": "GET",
  "/api/call": "POST",
  "/feed": "GET",
  "/resolve": "POST",
  "/answer": "POST",
};

function methodAllowed(rule: string | readonly string[], method: string): boolean {
  return typeof rule === "string" ? rule === method : rule.includes(method);
}

function allowHeader(rule: string | readonly string[]): string {
  return typeof rule === "string" ? rule : rule.join(", ");
}

/** Dispatch one authenticated request using inner (basePath-stripped) routing. */
async function dispatchRoute(shared: SharedContext, resolved: RequestContext, request: Request): Promise<Response> {
  const { streams, calls, pages, app, basePath } = shared;
  const { api, clientId, speaksForOwner, innerPath: path, innerUrl: url, viewer, login } = resolved;

  const gatewayCtx = {
    home: shared.home,
    api,
    app,
    apps: shared.apps,
    broker: shared.broker,
    streams,
    clientId,
    sseType: SSE_TYPE,
    basePath,
    compactAppIds: shared.compactAppIds,
    ...(viewer === undefined ? {} : { viewer, scopedApi: resolved.scopedApi }),
  };

  if (path === APP_HOST_CLIENT_PATH) {
    return appHostClientResponse(gatewayCtx, request);
  }
  if (path === "/a" || path.startsWith(APPS_PREFIX)) {
    return userAppResponse(gatewayCtx, request, url);
  }
  if (path.startsWith(APP_BROKER_PREFIX)) {
    const brokerRes = await appBrokerResponse(gatewayCtx, request, url);
    if (brokerRes !== undefined) return brokerRes;
  }
  const filesResponse = await appFilesResponse(gatewayCtx, request, url);
  if (filesResponse !== undefined) return filesResponse;
  const sessionResponse = await sessionStreamResponse(
    { api, streams, sseType: SSE_TYPE, securityHeaders: SECURITY_HEADERS },
    request,
    url,
  );
  if (sessionResponse !== undefined) return sessionResponse;

  const tracePrefix = ["/trace/", "/trace-data/"].find((prefix) => path.startsWith(prefix));
  const allowed =
    tracePrefix !== undefined
      ? "GET"
      : path === LOGIN_PATH && login === undefined
        ? undefined
        : METHODS[path];
  if (allowed === undefined) {
    if (app === undefined || path.startsWith("/api/")) return text(404, "there is no such page");
    if (request.method !== "GET") return methodNotAllowed("GET");
    return appResponse(shared, api, app, path, request);
  }
  if (!methodAllowed(allowed, request.method)) return methodNotAllowed(allowHeader(allowed));

  if (tracePrefix !== undefined) return trace(api, pages, path.slice(tracePrefix.length), tracePrefix === "/trace/");
  switch (path) {
    case LOGIN_PATH: {
      const cookie = login!.exchange(url.searchParams.get("secret"));
      if (cookie === undefined) return text(401, "this login link is not valid, or it was used already");
      return new Response(null, { status: 302, headers: { location: "/", "set-cookie": cookie, ...SECURITY_HEADERS } });
    }
    case "/":
      return app === undefined ? html(pages.feed()) : appPage(app, basePath);
    case "/favicon.ico":
      return new Response(niwaSvg(), { headers: { ...SECURITY_HEADERS, "content-type": "image/svg+xml" } });
    case "/api/viewer": {
      if (viewer !== undefined) {
        if (viewer.actions !== undefined) {
          return json(200, {
            id: viewer.id,
            owner: viewer.owner,
            actions: [...viewer.actions],
            principal: { id: viewer.id, kind: viewer.kind },
          });
        }
        const resolvedViewer = await viewerOf(api, clientId);
        return json(200, {
          id: viewer.id,
          owner: viewer.owner,
          actions: resolvedViewer.actions,
          principal: { id: viewer.id, kind: viewer.kind },
        });
      }
      return json(200, await viewerOf(api, clientId));
    }
    case "/api/catalogue":
    case "/api/surface/catalog":
      return json(200, app === undefined ? await catalogueOf(api, basePath) : await shared.builds.catalogue(api, app, basePath));
    case "/api/surface/read":
      return surfaceReadRoute(api, request, url);
    case "/api/surface/resolve":
      return surfaceResolveRoute(api, url);
    case "/api/surface/explain":
      return surfaceExplainRoute(api, url);
    case "/api/live":
      return liveStreamResponse(
        { api, clientId, streams, sseType: SSE_TYPE, securityHeaders: SECURITY_HEADERS },
        request,
        url,
      );
    case "/api/info":
      return cockpitInfo(api, url.searchParams.get("action"), clientId, viewer?.actions);
    case "/api/source": {
      if (!speaksForOwner) return text(403, "The source is available to the owner only");
      const workflowId = url.searchParams.get("workflow")?.trim();
      if (workflowId) {
        const version = url.searchParams.get("version")?.trim() || undefined;
        if (version !== undefined && !/^[a-f0-9]{64}$/.test(version)) return text(400, "invalid workflow version");
        const source = await workflowSource(api, workflowId, version);
        return source === undefined ? text(404, "The file for this version is unavailable") : text(200, source);
      }
      const at = position(url.searchParams.get("seq") ?? "");
      if (at === undefined || at < 1) return text(400, "invalid position");
      const source = await runSource(api, at);
      return source === undefined ? text(404, "The file for this version is unavailable") : text(200, source);
    }
    case "/api/call":
      return post(request, calls.body, async ({ action, input }) => {
        if (action.startsWith("app.") && viewer && !viewer.owner && viewer.actions &&
            !viewer.actions.includes(action)) {
          return text(403, "app access denied");
        }
        try {
          const hooked = calls.hooks.get(action);
          if (hooked !== undefined) {
            const ref = hooked.ref;
            const schema = ref.input;
            if (!(schema instanceof z.ZodObject)) return text(502, "invalid cockpit action schema");
            const parsed = schema.strict().safeParse(input);
            if (!parsed.success) return text(400, "invalid cockpit action input");
            const refusal = hooked.refuse?.(parsed.data);
            if (refusal !== undefined) return text(400, refusal);
            const called = await api.call(ref.name, parsed.data);
            if (hooked.shape === undefined) return json(200, called);
            const result = ref.output.safeParse(await hooked.shape(called));
            return result.success ? json(200, result.data) : text(502, "invalid cockpit action response");
          }
          return json(200, await api.call(actionName(action), input));
        } catch (error) {
          return refused(error, errorText(error));
        }
      });
    case "/api/history":
    case "/api/events": {
      const lastEventId = path === "/api/events" ? request.headers.get("last-event-id") : null;
      const after = position(lastEventId ?? url.searchParams.get("after") ?? "0");
      if (after === undefined) return text(400, "invalid journal cursor");
      const query = recordQuery(url.searchParams.get("query"));
      if (query === undefined) return text(400, "invalid record query");
      if (path === "/api/history") return json(200, await api.records.read({ ...query, from: after, limit: 128 }));
      return journalEvents(api, { ...query, from: after }, streams);
    }
    case "/events":
      return events(api, streams);
    case "/feed":
      return json(200, await readFeed(api));
    case "/resolve":
      return json(410, { error: "invocation pause resolution has been removed" });
    default:
      return post(request, AnswerBody, async (body) => {
        try {
          const raw = await api.call(actionName(ANSWER_ACTION), {
            id: body.request,
            answer: body.answer,
          });
          const verdict = AnswerVerdict.safeParse(raw);
          if (!verdict.success) {
            return text(502, "the answer of the host is not a verdict of the answer");
          }
          return json(200, {
            accepted: verdict.data.accepted,
            ...(verdict.data.reason === undefined ? {} : { reason: verdict.data.reason }),
          });
        } catch (error) {
          return refused(error, `the request was not answered: ${errorText(error)}`);
        }
      });
  }
}

async function surfaceReadRoute(api: NiwaApi, request: Request, url: URL): Promise<Response> {
  if (request.method === "POST") {
    return post(request, SurfaceReadInputSchema, async (body) => {
      try {
        return json(200, await api.call(SURFACE_READ_ACTION, body));
      } catch (error) {
        return refused(error, errorText(error));
      }
    });
  }
  const input: Record<string, unknown> = {};
  const view = url.searchParams.get("view");
  const placement = url.searchParams.get("placement");
  const audience = url.searchParams.get("audience");
  const maxItems = url.searchParams.get("maxItems");
  const rawScope = url.searchParams.get("scope");
  const rawStamp = url.searchParams.get("ifStamp");
  if (view) input.view = view;
  if (placement) input.placement = placement;
  if (audience) input.audience = audience;
  if (maxItems) input.maxItems = Number(maxItems);
  try {
    if (rawScope) input.scope = JSON.parse(rawScope);
    if (rawStamp) input.ifStamp = JSON.parse(rawStamp);
  } catch {
    return text(400, "invalid JSON in query parameters");
  }
  const parsed = SurfaceReadInputSchema.safeParse(input);
  if (!parsed.success) return text(400, "invalid surface.read query");
  try {
    return json(200, await api.call(SURFACE_READ_ACTION, parsed.data));
  } catch (error) {
    return refused(error, errorText(error));
  }
}

async function surfaceResolveRoute(api: NiwaApi, url: URL): Promise<Response> {
  const target = url.searchParams.get("target");
  if (!target) return text(400, "target query parameter is required");
  const layout = url.searchParams.get("layout") ?? undefined;
  const rawScope = url.searchParams.get("scope");
  let scope: unknown;
  if (rawScope) {
    try {
      scope = JSON.parse(rawScope);
    } catch {
      return text(400, "invalid scope JSON");
    }
  }
  const parsed = SurfaceResolveInputSchema.safeParse({ target, ...(layout ? { layout } : {}), ...(scope ? { scope } : {}) });
  if (!parsed.success) return text(400, "invalid surface.resolve query");
  try {
    return json(200, await api.call(SURFACE_RESOLVE_ACTION, parsed.data));
  } catch (error) {
    return refused(error, errorText(error));
  }
}

async function surfaceExplainRoute(api: NiwaApi, url: URL): Promise<Response> {
  const input: Record<string, unknown> = {};
  const view = url.searchParams.get("view");
  const placement = url.searchParams.get("placement");
  const audience = url.searchParams.get("audience");
  const rawScope = url.searchParams.get("scope");
  if (view) input.view = view;
  if (placement) input.placement = placement;
  if (audience) input.audience = audience;
  if (rawScope) {
    try {
      input.scope = JSON.parse(rawScope);
    } catch {
      return text(400, "invalid scope JSON");
    }
  }
  const parsed = SurfaceExplainInputSchema.safeParse(input);
  if (!parsed.success) return text(400, "invalid surface.explain query");
  try {
    return json(200, await api.call(SURFACE_EXPLAIN_ACTION, parsed.data));
  } catch (error) {
    return refused(error, errorText(error));
  }
}

function recordQuery(raw: string | null): Omit<RecordQuery, "from"> | undefined {
  if (raw === null) return {};
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const parsed = RecordQuerySchema.omit({ from: true }).safeParse(value);
  return parsed.success ? (parsed.data as Omit<RecordQuery, "from">) : undefined;
}

function position(value: string): ReturnType<typeof seq> | undefined {
  const number = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(number) ? seq(number) : undefined;
}

async function trace(api: NiwaApi, pages: WebPages, encoded: string, page: boolean): Promise<Response> {
  let id: string;
  try {
    id = decodeURIComponent(encoded);
    recordId(id);
  } catch {
    return text(400, "that is not a record id");
  }
  const chain = await chainOf(api, recordId(id));
  if (chain.root === null) return text(404, "there is no such record");
  return page ? html(pages.trace(id, chain)) : json(200, chain);
}

async function events(api: NiwaApi, streams: Set<() => void>): Promise<Response> {
  const encoder = new TextEncoder();
  let end = (_close = true): void => undefined;
  let ended = false;
  let send = (_entries: unknown): void => undefined;
  const follower = await followFeed(
    api,
    (entries) => {
      send(entries);
    },
    () => end(),
  );
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      send = (entries) => {
        if (!ended) controller.enqueue(encoder.encode(`data: ${JSON.stringify(entries)}\n\n`));
      };
      end = (close = true) => {
        if (ended) return;
        ended = true;
        streams.delete(end);
        follower.stop();
        if (close) controller.close();
      };
      streams.add(end);
      send(follower.entries);
    },
    cancel() {
      end(false);
    },
  });
  return new Response(body, { headers: { "content-type": SSE_TYPE, ...SECURITY_HEADERS } });
}

function callsOf(hooks: readonly OwnerAction[]): Calls {
  return {
    hooks: new Map(hooks.map((entry) => [String(entry.ref.name), entry] as const)),
    body: z.object({
      action: z.string().min(1).refine(isActionName, "that is not an action name"),
      input: z.unknown(),
    }),
  };
}

function isActionName(name: string): boolean {
  try {
    actionName(name);
    return true;
  } catch {
    return false;
  }
}

async function cockpitInfo(
  api: NiwaApi,
  action: string | null,
  clientId: string = WEB_CLIENT_ID,
  viewerActions?: readonly string[],
): Promise<Response> {
  const description = await api.describe();
  const actions = viewerActions !== undefined ? [...viewerActions] : (await viewerOf(api, clientId)).actions;
  if (action !== null) {
    if (!actions.includes(action)) return text(403, "this action is not available");
    const definition = description.actions.find((item) => String(item.name) === action);
    if (!definition) return text(404, "unknown action");
    return json(200, {
      actions: [action],
      action: {
        name: action,
        input: definition.input,
        description: definition.description,
        destructive: definition.destructive || definition.effect === "irreversible",
      },
    });
  }
  const recordFields = Object.fromEntries(
    description.types.map(({ name, schema }) => [name, schemaFields(schema.properties)]),
  );
  const sessionStart = description.actions.find(({ name }) => name === "session.start")?.input;
  return json(200, { actions, seq: await journalEnd(api), recordFields, harnesses: agentHarnesses(description), sessionStart });
}

async function journalEnd(api: NiwaApi): Promise<number> {
  try {
    const read = await api.call(RECORDS_READ_ACTION, { tail: 1 });
    const next = (read as { next?: unknown }).next;
    return typeof next === "number" ? next : 0;
  } catch (error) {
    if (isDenied(error)) return 0;
    throw error;
  }
}

const AGENT_ACTION_PREFIX = "session.start.";

function agentHarnesses(description: Description): string[] {
  return description.actions
    .map(({ name }) => String(name))
    .filter((name) => name.startsWith(AGENT_ACTION_PREFIX))
    .map((name) => name.slice(AGENT_ACTION_PREFIX.length))
    .sort();
}

function schemaFields(properties: unknown): string[] {
  return properties !== null && typeof properties === "object" && !Array.isArray(properties)
    ? Object.keys(properties)
    : [];
}

const SSE_TYPE = "text/event-stream; charset=utf-8";

async function journalEvents(api: NiwaApi, query: RecordQuery, streams: Set<() => void>): Promise<Response> {
  const feed = api.records.since(query);
  const iterator = feed[Symbol.asyncIterator]();
  try {
    await feed.ready;
  } catch (error) {
    void iterator.return?.().catch(() => undefined);
    throw error;
  }
  const encoder = new TextEncoder();
  let end = (_close = true): void => undefined;
  let closed = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      end = (close = true) => {
        if (closed) return;
        closed = true;
        streams.delete(end);
        void iterator.return?.().catch(() => undefined);
        if (close) controller.close();
      };
      streams.add(end);
      controller.enqueue(encoder.encode(": connected\n\n"));
    },
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (closed) return;
        if (next.done) return end();
        const r = next.value;
        controller.enqueue(encoder.encode(`id: ${r.seq}\ndata: ${JSON.stringify(r)}\n\n`));
      } catch {
        end();
      }
    },
    cancel() {
      end(false);
    },
  });
  return new Response(body, { headers: { "content-type": SSE_TYPE, ...SECURITY_HEADERS } });
}

const AnswerBody = z.object({
  request: z.string().min(1),
  answer: z.unknown().refine((value) => value !== undefined, "an answer is needed"),
});

const AnswerVerdict = z.object({
  accepted: z.boolean(),
  reason: z.enum(["cancelled", "expired"]).optional(),
});

const MAX_BODY_BYTES = 64 * 1024;

async function post<T>(
  request: Request,
  schema: z.ZodType<T>,
  handle: (body: T) => Promise<Response>,
): Promise<Response> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") {
    return text(415, "the body must be application/json");
  }
  const raw = await readBody(request);
  if (raw === undefined) return text(413, "the body is too large");
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return text(400, "the body is not JSON");
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    return text(400, parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "));
  }
  return handle(parsed.data);
}

async function readBody(request: Request): Promise<string | undefined> {
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) return undefined;
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let out = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return out + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => undefined);
        return undefined;
      }
      out += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

const BASE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
} as const;

function appPolicy(inlineScript?: string): string {
  const scripts =
    inlineScript === undefined
      ? "'self' 'wasm-unsafe-eval'"
      : `'self' ${inlineScript} 'wasm-unsafe-eval'`;
  return `default-src 'none'; script-src ${scripts}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}

const SECURITY_HEADERS = { ...BASE_HEADERS, "content-security-policy": appPolicy() } as const;

const PAGE_HEADERS = {
  ...BASE_HEADERS,
  "content-security-policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'",
} as const;

function html(body: string): Response {
  body = body.replace(/<head\b[^>]*>/i, (tag) => tag + niwaIconLink())
    .replace(/<h1\b[^>]*>/i, (tag) => tag + niwaSvg("mark", true) + " ");
  return new Response(body, {
    headers: { "content-type": "text/html; charset=utf-8", ...PAGE_HEADERS },
  });
}

function methodNotAllowed(allowed: string): Response {
  return new Response("the method is not allowed here", {
    status: 405,
    headers: { allow: allowed, "content-type": "text/plain; charset=utf-8", ...SECURITY_HEADERS },
  });
}

async function appPage(app: WebApp, basePath = ""): Promise<Response> {
  const page = await pageOf(app, basePath);
  return new Response(page.html, {
    headers: { "content-type": "text/html; charset=utf-8", ...BASE_HEADERS, "content-security-policy": appPolicy(page.hash) },
  });
}

const IMMUTABLE = "public, max-age=31536000, immutable";

const MODULE_PATH = /^\/modules\/([^/]+)\/([0-9a-f]{64})\/(index\.js|style-(\d+)-([0-9a-f]{12})\.css)$/;

async function appResponse(
  shared: SharedContext,
  api: NiwaApi,
  app: WebApp,
  path: string,
  request: Request,
): Promise<Response> {
  const { basePath } = shared;
  if (path.startsWith(ASSETS_PREFIX)) {
    const file = await assetFile(app, path);
    if (file === undefined) return text(404, "there is no such file");
    const contentType = typeOf(file);
    if (basePath !== "" && contentType === "text/css; charset=utf-8") {
      const rawCss = await Bun.file(file).text();
      const css = rawCss.replace(
        /url\(\s*(["']?)\/assets\//gi,
        (_match, quote: string) => `url(${quote}${basePath}/assets/`,
      );
      return new Response(css, {
        headers: { "content-type": contentType, ...SECURITY_HEADERS, "cache-control": IMMUTABLE },
      });
    }
    return new Response(Bun.file(file), {
      headers: { "content-type": contentType, ...SECURITY_HEADERS, "cache-control": IMMUTABLE },
    });
  }
  if (path.startsWith(MODULES_PREFIX)) {
    const found = MODULE_PATH.exec(path);
    if (found === null) return text(404, "there is no such module");
    const [, rawId = "", hash = "", file = "", index, sheet] = found;
    let id: string;
    try {
      id = decodeURIComponent(rawId);
    } catch {
      return text(404, "there is no such module");
    }
    const answer = await shared.builds.file(
      api,
      app,
      id,
      hash,
      file === "index.js" ? {} : { sheet: { index: Number(index), hash: sheet ?? "" } },
    );
    if (answer === undefined) return text(404, "the host lists no such module file");
    if ("problem" in answer) return text(500, `the module could not be built: ${answer.problem}`);
    const headers = { ...SECURITY_HEADERS, "cache-control": IMMUTABLE };
    return "code" in answer
      ? new Response(answer.code, { headers: { "content-type": typeOf("module.js"), ...headers } })
      : new Response(answer.css, { headers: { "content-type": typeOf("style.css"), ...headers } });
  }
  if (/\.[A-Za-z0-9]+$/.test(path) && !wantsPage(request)) return text(404, "there is no such file");
  return appPage(app, basePath);
}

function wantsPage(request: Request): boolean {
  return (request.headers.get("accept") ?? "").includes("text/html");
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...SECURITY_HEADERS },
  });
}

function text(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", ...SECURITY_HEADERS },
  });
}

function faultStatus(code: FaultCode): number {
  switch (code) {
    case "FORBIDDEN":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "INVALID":
    case "SCOPE":
      return 400;
    case "UNAVAILABLE":
      return 503;
    case "LIMIT":
      return 429;
    default:
      return 409;
  }
}

function refused(error: unknown, message: string): Response {
  if (error instanceof CallError) {
    return json(faultStatus(error.code), { error: error.message, details: error.details });
  }
  return text(isDenied(error) ? 403 : 409, message);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
