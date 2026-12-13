/**
 * index.ts — the web surface: a thin client of the core.
 *
 * It keeps no list of its own: the feed is computed from the journal through the core's
 * observation API, and the actions are the ones the core describes. The caller is the web
 * connection: one core client, opened with the id "web", so the host sees that caller and
 * no other — and that caller speaks for the owner only when the instance is configured with
 * `speaksFor: "owner"`; then it holds the owner's token, and a request is let in only with the
 * cookie that the login link gives. Without that cookie a
 * request is refused with 401 and reaches nothing.
 * It listens on the loopback only, under a host name of its own (`niwa-<random>.localhost`) so that its cookie is not shared with
 * another instance or another service, and refuses a request that names another host or origin.
 *
 * What a page may call is not a list kept here: a call goes to the host as it is, and the grant of the connection decides
 * it. A call the grant refuses is answered 403.
 *
 * The routes:
 *
 * - `GET /login?secret=` — the one-time link the server prints: it sets the cookie;
 * - `GET /` — the cockpit app, when the surface is given one, else the page of the composition;
 * - `GET /assets/…`, `GET /modules/<id>/<hash>/…` — the app's files, and the client modules of the plugins, built for the
 *   browser from the source the host lists; every other address of the app is the app's page, which routes it;
 * - `GET /api/viewer` — who is looking: the principal and the actions its grant lets it call;
 * - `GET /api/catalogue` — the client modules the host lists, with the addresses they are served at;
 * - `GET /api/info` — the actions the viewer may call, the position of the journal, journal field names, the harnesses
 *   with an agent action and the input schema of `session.start`;
 * - `GET /api/history?after=&query=` — up to 128 records after a journal position that answer the record query in
 *   `query` (JSON: `types`, `filter`, `stream`; every record when absent);
 * - `GET /api/events?after=&query=` — the records that answer the same query over SSE from a position (the journal's
 *   end is `seq` of `/api/info`), resuming from `Last-Event-ID` when present;
 * - `GET /api/source?seq=` — the verified script of a workflow start, for the owner;
 * - `POST /api/call` — call an action with `{action, input}`;
 *
 * The feed and trace routes:
 *
 * - `GET /events` — the feed over SSE, so the page follows the journal;
 * - `GET /feed` — the feed as JSON;
 * - `GET /trace/:id` — the page of one record: what it depends on and what grew from it;
 * - `GET /trace-data/:id` — the chain as JSON;
 * - `POST /resolve` — answer a paused invocation;
 * - `POST /answer` — answer an open request.
 */

import { randomBytes } from "node:crypto";

import { z } from "zod";

import { actionName, CallError, RecordQuerySchema, recordId, seq } from "@niwa-labs/core";
import { readOwnerToken, connect, RECORDS_READ_ACTION } from "@niwa-labs/client";
import type { ActionName, Description, FaultCode, RecordQuery, SpeaksFor } from "@niwa-labs/core";
import type { NiwaApi } from "@niwa-labs/client";

import { ASSETS_PREFIX, assetFile, catalogueOf, MODULES_PREFIX, ModuleBuilds, pageOf, typeOf } from "./app.ts";
import type { WebApp } from "./app.ts";
import { AppGateway, APPS_PREFIX, appFilesResponse, userAppResponse } from "./apps.ts";
import { followFeed, readFeed } from "./feed.ts";
import { isDenied } from "./denial.ts";
import { viewerOf } from "./viewer.ts";
import { LOGIN_PATH, WebLogin } from "./login.ts";
import { sessionStreamResponse } from "./session-stream.ts";
import { runSource, workflowSource } from "./source.ts";
import { chainOf } from "./trace.ts";
import type { Chain } from "./trace.ts";

export { feedOf } from "./feed.ts";
export type { WebApp } from "./app.ts";
export type { Chain, ChainRecord } from "./trace.ts";

/**
 * The name the web surface gives itself. Whether it speaks for the owner is its token's matter:
 * with `speaksFor` the page answers a request addressed to the owner.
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
  /**
   * Speak for the owner: the surface connects with the owner's token. Without it the surface is
   * a plain client, even if the owner's token file is readable.
   */
  readonly speaksFor?: SpeaksFor;
  /**
   * Actions with a check of their own: an input the schema alone does not refuse, an answer that is shaped before it is
   * read. The web surface knows none by name: the composition that serves it (the umbrella) says which pages it carries.
   * Whether a page may call them is the grant's matter, as for every action.
   */
  readonly ownerActions?: readonly OwnerAction[];
  /** The pages the surface serves. The web surface draws none itself: the composition that serves it brings them. */
  readonly pages: WebPages;
  /**
   * The cockpit app: its built files and the modules its client modules share. With it `/` is the app and the addresses of
   * the app are its page; without it the surface serves only the pages above and the API.
   */
  readonly app?: WebApp;
}

/** The two pages of the web surface: the feed at `/` and the trace of one record. */
export interface WebPages {
  feed(): string;
  trace(recordId: string, chain: Chain): string;
}

/** The part of an action reference the page needs: its name and its two schemas. */
export interface OwnerActionRef {
  readonly name: ActionName;
  readonly input: z.ZodType;
  readonly output: z.ZodType;
}

/** An action of the owner's page: the reference, and what the page checks around the call. */
export interface OwnerAction {
  readonly ref: OwnerActionRef;
  /** Refuse an input the schema alone does not: the answer is the reason, undefined when the input stands. */
  readonly refuse?: (input: Record<string, unknown>) => string | undefined;
  /** Shape what the action answered, then check it against the output schema. */
  readonly shape?: (answer: unknown) => Promise<unknown>;
}

/** How a page calls: the checks some actions carry, and the shape of the body. The grant decides the rest. */
interface Calls {
  readonly hooks: ReadonlyMap<string, OwnerAction>;
  readonly body: z.ZodType<{ action: string; input?: unknown }>;
}

/** What a route needs beyond the request: the host, the login, the open streams and what the surface serves. */
interface Context {
  readonly home: string;
  readonly api: NiwaApi;
  readonly login: WebLogin;
  readonly streams: Set<() => void>;
  readonly calls: Calls;
  readonly pages: WebPages;
  readonly app: WebApp | undefined;
  readonly builds: ModuleBuilds;
  readonly apps: AppGateway;
  readonly speaksForOwner: boolean;
  /** The only host name this instance answers to: the one its cookie is kept under. */
  readonly hostname: string;
}

/** A running web surface. */
export interface WebServer {
  readonly port: number;
  readonly url: string;
  /** The link that logs a browser in: it works once, and the server prints it when it starts. */
  readonly loginUrl: string;
  /** End every open stream, stop listening and close the core client. */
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
  const context: Context = {
    home: options.home,
    api,
    login: new WebLogin(),
    streams: new Set<() => void>(),
    calls: callsOf(options.ownerActions ?? []),
    pages: options.pages,
    app: options.app,
    builds: new ModuleBuilds(),
    apps: new AppGateway(),
    speaksForOwner: options.speaksFor === "owner",
    hostname: instanceHostname(),
  };
  const { login, streams } = context;
  const handle = async (request: Request, listener: Bun.Server<undefined>): Promise<Response> => {
    try {
      const response = await route(context, request);
      if (response.headers.get("content-type") === SSE_TYPE) listener.timeout(request, 0);
      return response;
    } catch (error) {
      // A refusal by the grant is a refusal wherever it surfaces; anything else is the surface's own failure.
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
  // A browser may reach the name of this instance by `::1` first: hold that address of the port too, where there is one,
  // so no other process is the one that answers a browser that has this instance's cookie.
  let other: Bun.Server<undefined> | undefined;
  try {
    other = Bun.serve({ hostname: "::1", port, idleTimeout: 60, fetch: handle });
  } catch {
    // No IPv6 loopback here, or the port is taken on it: the browser falls back to the address that is served.
  }
  let closing: Promise<void> | undefined;
  return {
    port,
    url: `http://${context.hostname}:${port}`,
    loginUrl: `http://${context.hostname}:${port}${LOGIN_PATH}?secret=${login.secret}`,
    close(): Promise<void> {
      closing ??= (async () => {
        for (const end of [...streams]) end();
        try {
          await Promise.all([server.stop(true), other?.stop(true)]);
        } finally {
          await api.close();
        }
      })();
      return closing;
    },
  };
}

/**
 * The host name of one instance. A cookie is kept per host name and is not told apart by port, so instances that shared a name
 * would replace one another's session and would hand it to any other service on that name. Each instance gets a name of its
 * own under `.localhost`, which a browser resolves to the loopback, and answers to no other: the cookie it gives has no
 * `Domain`, so it belongs to this name alone. A request that names another host is refused, which is also what keeps a
 * rebound name away from the surface.
 */
function instanceHostname(): string {
  return `niwa-${randomBytes(8).toString("hex")}.localhost`;
}

/** The method each exact path takes. */
const METHODS: Readonly<Record<string, string>> = {
  [LOGIN_PATH]: "GET",
  "/": "GET",
  "/favicon.ico": "GET",
  "/events": "GET",
  "/api/info": "GET",
  "/api/viewer": "GET",
  "/api/catalogue": "GET",
  "/api/source": "GET",
  "/api/history": "GET",
  "/api/events": "GET",
  "/api/call": "POST",
  "/feed": "GET",
  "/resolve": "POST",
  "/answer": "POST",
};

/** The route of one request. */
async function route(context: Context, request: Request): Promise<Response> {
  const { api, login, streams, calls, pages, app, speaksForOwner } = context;
  const url = new URL(request.url);
  const path = url.pathname;
  if (url.hostname !== context.hostname) return text(403, "this host name is not served");
  if (path !== LOGIN_PATH && !login.allows(request.headers.get("cookie"))) {
    return text(401, "log in with the link the server printed when it started");
  }
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== url.origin) return text(403, "a request from another origin is refused");

  if (path === "/a" || path.startsWith(APPS_PREFIX)) {
    return userAppResponse(context, request, url);
  }
  const filesResponse = await appFilesResponse(context, request, url);
  if (filesResponse !== undefined) return filesResponse;
  const sessionResponse = await sessionStreamResponse(
    { api, streams, sseType: SSE_TYPE, securityHeaders: SECURITY_HEADERS },
    request,
    url,
  );
  if (sessionResponse !== undefined) return sessionResponse;

  const tracePrefix = ["/trace/", "/trace-data/"].find((prefix) => path.startsWith(prefix));
  const allowed = tracePrefix === undefined ? METHODS[path] : "GET";
  if (allowed === undefined) {
    if (app === undefined || path.startsWith("/api/")) return text(404, "there is no such page");
    // An address of the app: its files, the client modules, or a page the app routes itself.
    if (request.method !== "GET") return methodNotAllowed("GET");
    return appResponse(context, app, request);
  }
  if (request.method !== allowed) return methodNotAllowed(allowed);

  if (tracePrefix !== undefined) return trace(api, pages, path.slice(tracePrefix.length), tracePrefix === "/trace/");
  switch (path) {
    case LOGIN_PATH: {
      const cookie = login.exchange(url.searchParams.get("secret"));
      if (cookie === undefined) return text(401, "this login link is not valid, or it was used already");
      return new Response(null, { status: 302, headers: { location: "/", "set-cookie": cookie, ...SECURITY_HEADERS } });
    }
    case "/":
      return app === undefined ? html(pages.feed()) : appPage(app);
    case "/favicon.ico":
      return new Response(null, { status: 204, headers: SECURITY_HEADERS });
    case "/api/viewer":
      return json(200, await viewerOf(api, WEB_CLIENT_ID));
    case "/api/catalogue":
      return json(200, app === undefined ? await catalogueOf(api) : { modules: await context.builds.catalogue(api, app) });
    case "/api/info":
      return cockpitInfo(api, url.searchParams.get("action"));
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
            // What the host answered has passed the output schema there: it goes on as it is, not through the schema
            // again. A shaped answer is the page's own, and is checked once.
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
          // The page names the request it answers; the action wants the id of the request and the
          // answer itself. The verdict of the action is what the page is told: an answer to a
          // request that was over does not stand, and it says why.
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

/**
 * The query a page sends with its position: which records it wants, as JSON in `query`. The
 * position is not part of it, it is `after`; undefined for a query that is not one.
 */
function recordQuery(text: string | null): Omit<RecordQuery, "from"> | undefined {
  if (text === null) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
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

/** The page of a record, or its chain as JSON; 400 for an id that is not one, 404 for no record. */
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

/**
 * The feed over SSE: the whole list is sent as it stands, and again whenever it changes; the page keeps no state of
 * its own. The list is read before the stream opens, so a journal the connection may not read is refused as any request
 * is. The subscription ends with the stream, whoever ends it.
 */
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

/** What a page may call: whatever the grant of the connection lets through, with the checks the composition added. */
function callsOf(hooks: readonly OwnerAction[]): Calls {
  return {
    hooks: new Map(hooks.map((entry) => [String(entry.ref.name), entry] as const)),
    body: z.object({
      action: z.string().min(1).refine(isActionName, "that is not an action name"),
      // Any JSON value: what shape an action takes is its schema's matter, and the host holds it to that.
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

/**
 * What the page needs to know of the host: the actions the viewer may call, the position of the journal's end (where a feed
 * that wants the latest records starts), and the facts of the host the pages read. The host may load a subset of the
 * plugins this page supports.
 */
async function cockpitInfo(api: NiwaApi, action: string | null): Promise<Response> {
  const description = await api.describe();
  const { actions } = await viewerOf(api, WEB_CLIENT_ID);
  if (action !== null) {
    if (!actions.includes(action)) return text(403, "this action is not available");
    const definition = description.actions.find(item => String(item.name) === action);
    if (!definition) return text(404, "unknown action");
    return json(200, { actions: [action], action: { name: action, input: definition.input, description: definition.description, destructive: definition.destructive || definition.effect === "irreversible" } });
  }
  const recordFields = Object.fromEntries(
    description.types.map(({ name, schema }) => [name, schemaFields(schema.properties)]),
  );
  const sessionStart = description.actions.find(({ name }) => name === "session.start")?.input;
  return json(200, { actions, seq: await journalEnd(api), recordFields, harnesses: agentHarnesses(description), sessionStart });
}

/** The position of the last record the connection may read: 0 when it may read none. */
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

/** The harnesses the host serves an agent action for: the ids behind `session.start.<harness>`. */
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

/**
 * Each SSE id is a committed journal position. Reconnecting resumes after it. The stream opens once the host has accepted
 * the subscription, with or without a record to send: a connection the grant does not let read the journal is refused here,
 * before the response is made, and is not told of a stream that is over.
 */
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
      } catch { end(); }
    },
    cancel() {
      end(false);
    },
  });
  return new Response(body, { headers: { "content-type": SSE_TYPE, ...SECURITY_HEADERS } });
}

const ResolveBody = z.object({
  invocation: z.string().min(1),
  choice: z.enum(["retry", "skip", "cancel", "recheck"]),
  key: z.string().optional(),
});

const AnswerBody = z.object({
  request: z.string().min(1),
  answer: z.unknown().refine((value) => value !== undefined, "an answer is needed"),
});

/**
 * What the answer action answers with: whether the answer stands, and why it does not.
 *
 * The action is called by name, so its answer comes back untyped: it is checked here, and an
 * answer that does not have this shape is refused rather than passed on.
 */
const AnswerVerdict = z.object({
  accepted: z.boolean(),
  reason: z.enum(["cancelled", "expired"]).optional(),
});

/** The largest body a POST may have. */
const MAX_BODY_BYTES = 64 * 1024;

/** A POST: JSON, small, and shaped as `schema` says. The handler gets the parsed body. */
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
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => undefined);
        return undefined;
      }
      text += decoder.decode(value, { stream: true });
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

/**
 * The policy of the app and of everything else the surface answers: scripts only from this origin (the app's own and the
 * client modules, as modules), inline styles because components set style attributes, requests only to this origin.
 */
function appPolicy(inlineScript?: string): string {
  const scripts = inlineScript === undefined ? "'self'" : `'self' ${inlineScript}`;
  return `default-src 'none'; script-src ${scripts}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}

/** Headers for every response: no storage, no sniffing, no framing, only this origin's requests. */
const SECURITY_HEADERS = { ...BASE_HEADERS, "content-security-policy": appPolicy() } as const;

/** The pages a composition brings carry their own inline script: they are the one thing that may. */
const PAGE_HEADERS = {
  ...BASE_HEADERS,
  "content-security-policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
} as const;

function html(body: string): Response {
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

/** The page of the app, with the import map the client modules share and the policy that lets that one script run. */
async function appPage(app: WebApp): Promise<Response> {
  const page = await pageOf(app);
  return new Response(page.html, {
    headers: { "content-type": "text/html; charset=utf-8", ...BASE_HEADERS, "content-security-policy": appPolicy(page.hash) },
  });
}

/** A file that never changes under its name: the name carries the hash of what it holds. */
const IMMUTABLE = "public, max-age=31536000, immutable";

/** `/modules/<id>/<hash>/index.js` and `/modules/<id>/<hash>/style-<n>-<hash>.css`. */
const MODULE_PATH = /^\/modules\/([^/]+)\/([0-9a-f]{64})\/(index\.js|style-(\d+)-([0-9a-f]{12})\.css)$/;

/** What the app serves at an address that is none of the API's: its files, the client modules, or the app's own page. */
async function appResponse(context: Context, app: WebApp, request: Request): Promise<Response> {
  const { api } = context;
  const path = new URL(request.url).pathname;
  if (path.startsWith(ASSETS_PREFIX)) {
    const file = await assetFile(app, path);
    if (file === undefined) return text(404, "there is no such file");
    return new Response(Bun.file(file), {
      headers: { "content-type": typeOf(file), ...SECURITY_HEADERS, "cache-control": IMMUTABLE },
    });
  }
  if (path.startsWith(MODULES_PREFIX)) {
    const found = MODULE_PATH.exec(path);
    if (found === null) return text(404, "there is no such module");
    const [, id = "", hash = "", file = "", index, sheet] = found;
    const answer = await context.builds.file(api, app, id, hash, file === "index.js" ? {} : { sheet: { index: Number(index), hash: sheet ?? "" } });
    if (answer === undefined) return text(404, "the host lists no such module file");
    if ("problem" in answer) return text(500, `the module could not be built: ${answer.problem}`);
    const headers = { ...SECURITY_HEADERS, "cache-control": IMMUTABLE };
    return "code" in answer
      ? new Response(answer.code, { headers: { "content-type": typeOf("module.js"), ...headers } })
      : new Response(answer.css, { headers: { "content-type": typeOf("style.css"), ...headers } });
  }
  // A browser that opens an address asks for a page, whatever the address ends with: `/reports/v1.2` is a page of the app. Any
  // other request for an address with an extension names a file that is not there.
  if (/\.[A-Za-z0-9]+$/.test(path) && !wantsPage(request)) return text(404, "there is no such file");
  return appPage(app);
}

/** Whether the request is a browser opening an address, which accepts a page; a script or an image does not. */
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

/**
 * The answer to a call the host did not carry out: 403 when the grant of this connection refused it, so a page can tell a
 * missing permission from a state that does not allow the call, which is 409. Structured `CallError` responses travel as JSON
 * with `{ error, details }` so app bridges preserve `Fault` metadata.
 */
function refused(error: unknown, message: string): Response {
  if (error instanceof CallError) {
    return json(faultStatus(error.code), { error: error.message, details: error.details });
  }
  return text(isDenied(error) ? 403 : 409, message);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
