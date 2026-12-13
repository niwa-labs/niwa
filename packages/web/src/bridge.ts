/**
 * bridge.ts — the client bridge injected into Niwa Apps at `/a/_/niwa.js`.
 *
 * Pure browser TypeScript (zero Node/Bun or `@niwa-labs/*` runtime dependencies) so it compiles
 * directly to a small IIFE bundle via `Bun.build` and can also be unit-tested deterministically
 * via `createNiwaBridge(env)`.
 */

export interface NiwaAppMeta {
  readonly id: string;
  readonly version: string;
  readonly title: string;
  readonly author?: string;
  readonly workflows: Readonly<Record<string, string>>;
}

export interface BridgeRecord {
  readonly id: string;
  readonly seq: number;
  readonly stream: string;
  readonly type: string;
  readonly schema: number;
  readonly root: string;
  readonly cause: string | null;
  readonly at: number;
  readonly actor: { readonly kind: "host" | "client" | "handler"; readonly [key: string]: unknown };
  readonly data: unknown;
}

export interface BridgeRecordQuery {
  readonly types?: readonly string[];
  readonly filter?: Readonly<Record<string, unknown>>;
  readonly stream?: string;
  readonly from?: number;
  readonly where?: (record: BridgeRecord) => boolean;
}

export interface BridgeStateChange {
  readonly key: string;
  readonly value?: unknown;
  readonly version?: number;
  readonly deleted?: boolean;
}

export interface BridgeFileInfo {
  readonly name: string;
  readonly size: number;
  readonly contentType: string;
  readonly updatedAt: number;
  readonly url: string;
}

export interface BridgeViewer {
  readonly id: string;
  readonly owner: boolean;
  readonly actions: ReadonlySet<string>;
  can(action: string | { readonly name: string }): boolean;
}

export type BridgeTheme = "light" | "dark";

export type BridgeSessionStreamEvent =
  | { readonly kind: "record"; readonly record: BridgeRecord }
  | { readonly kind: "frame"; readonly channel: string; readonly data: unknown };

export interface NiwaBridge {
  readonly app: NiwaAppMeta;
  readonly CallError: typeof NiwaCallError;
  call<T = unknown>(action: string, input?: unknown): Promise<T>;
  readonly records: {
    read(query?: BridgeRecordQuery): Promise<BridgeRecord[]>;
    on(query: BridgeRecordQuery | ((record: BridgeRecord) => void), fn?: (record: BridgeRecord) => void): () => void;
  };
  readonly state: {
    get<T = unknown>(key: string): Promise<T | undefined>;
    set(key: string, value: unknown, opts?: { readonly expectedVersion?: number }): Promise<{ version: number }>;
    delete(key: string, opts?: { readonly expectedVersion?: number }): Promise<void>;
    list(prefix?: string): Promise<Array<{ key: string; value: unknown; version: number }>>;
    on(fn: (change: BridgeStateChange) => void): () => void;
  };
  readonly files: {
    list(): Promise<BridgeFileInfo[]>;
    upload(fileOrBlob: Blob | ArrayBuffer | Uint8Array | string, name?: string): Promise<BridgeFileInfo>;
    url(name: string): string;
    delete(name: string): Promise<{ deleted: boolean }>;
  };
  run<T = unknown>(name: string, input?: unknown): Promise<T>;
  start(name: string, input?: unknown): Promise<{ run: string }>;
  readonly sessions: {
    start(opts: Record<string, unknown>): Promise<{ session: string; ref?: string; [key: string]: unknown }>;
    send(session: string, text: string, opts?: Record<string, unknown>): Promise<unknown>;
    read(session: string, opts?: Record<string, unknown>): Promise<unknown>;
    on(
      session: string,
      fn: (event: BridgeRecord | BridgeSessionStreamEvent) => void,
      opts?: { readonly live?: boolean },
    ): () => void;
    stream(session: string, fn: (event: BridgeSessionStreamEvent) => void): () => void;
  };
  readonly requests: {
    open(opts?: Record<string, unknown>): Promise<unknown[]>;
    answer(id: string, answer: unknown): Promise<unknown>;
  };
  viewer(): Promise<BridgeViewer>;
  readonly ui: {
    readonly theme: BridgeTheme;
    onTheme(fn: (theme: BridgeTheme) => void): () => void;
    navigate(path: string): void;
    openApp(id: string, path?: string): void;
    openSession(id: string): void;
    openRun(id: string): void;
  };
}

/** Error raised by `niwa.call` and bridge helpers when the host or web gateway refuses a request. */
export class NiwaCallError extends Error {
  override readonly name = "NiwaCallError";
  readonly details?: unknown;
  readonly code?: string;

  constructor(
    readonly status: number,
    message: string,
    readonly action?: string,
    details?: unknown,
  ) {
    super(message);
    if (details !== undefined) {
      this.details = details;
      if (typeof details === "object" && details !== null && "code" in details && typeof (details as { code?: unknown }).code === "string") {
        this.code = (details as { code: string }).code;
      }
    }
  }
}

export interface ServerEvent {
  readonly id: string | undefined;
  readonly event: string;
  readonly data: string;
}

const VERSION_RE = /^[0-9a-f]{64}$/;
const DEFAULT_WAIT_TIMEOUT_MS = 20_000;
const ERROR_DEDUP_WINDOW_MS = 10_000;
const ERROR_RATE_WINDOW_MS = 60_000;
const ERROR_MAX_PER_WINDOW = 10;
const MAX_ERROR_MESSAGE_CHARS = 1_000;
const MAX_ERROR_STACK_CHARS = 4_000;

function defaultRetryDelay(attempt: number): number {
  return Math.min(10_000, 250 * 2 ** Math.min(attempt, 6));
}

/** Deterministic JSON representation used for `filter` equality matching (same semantics as `@niwa-labs/core`). */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const val = record[key];
    if (val !== undefined) entries.push(`${JSON.stringify(key)}:${stableJson(val)}`);
  }
  return `{${entries.join(",")}}`;
}

function valueAtPath(fields: Record<string, unknown>, name: string): unknown {
  if (name in fields) return fields[name];
  let value: unknown = fields;
  for (const part of name.split(".")) {
    if (value === null || typeof value !== "object") return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

function holdsFilter(data: unknown, filter: Readonly<Record<string, unknown>> | undefined): boolean {
  if (filter === undefined) return true;
  if (data === null || typeof data !== "object") return Object.keys(filter).length === 0;
  const fields = data as Record<string, unknown>;
  return Object.entries(filter).every(([name, expected]) => stableJson(valueAtPath(fields, name)) === stableJson(expected));
}

function typeMatches(pattern: string, type: string): boolean {
  if (pattern.endsWith(".*")) return type.startsWith(pattern.slice(0, -1));
  return pattern === type;
}

/** Match a journal record against a `BridgeRecordQuery` on the client side. */
export function matchRecordQuery(query: BridgeRecordQuery | undefined, record: BridgeRecord): boolean {
  if (query === undefined) return true;
  if (query.stream !== undefined && record.stream !== query.stream) return false;
  if (query.types !== undefined && query.types.length > 0 && !query.types.some((pattern) => typeMatches(pattern, record.type))) {
    return false;
  }
  if (!holdsFilter(record.data, query.filter)) return false;
  return query.where === undefined || query.where(record);
}

/** Validate wire shape of a stored journal record. */
export function isBridgeRecord(value: unknown): value is BridgeRecord {
  if (value === null || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  const actor = r.actor as { kind?: unknown } | null;
  return (
    typeof r.id === "string" &&
    typeof r.seq === "number" &&
    Number.isSafeInteger(r.seq) &&
    typeof r.stream === "string" &&
    typeof r.type === "string" &&
    typeof r.schema === "number" &&
    typeof r.root === "string" &&
    (r.cause === null || typeof r.cause === "string") &&
    typeof r.at === "number" &&
    actor !== null &&
    typeof actor === "object" &&
    (actor.kind === "host" || actor.kind === "client" || actor.kind === "handler")
  );
}

/** Parse a stream of decoded text chunks into SSE events. */
export async function* parseServerEvents(chunks: AsyncIterable<string>): AsyncGenerator<ServerEvent, void, undefined> {
  let buffer = "";
  let id: string | undefined;
  let event = "message";
  let data: string[] = [];

  function* lines(): Generator<ServerEvent, void, undefined> {
    for (;;) {
      const end = buffer.search(/\r\n|\r|\n/);
      if (end < 0) return;
      if (buffer[end] === "\r" && end === buffer.length - 1) return;
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + (buffer.startsWith("\r\n", end) ? 2 : 1));

      if (line === "") {
        if (data.length > 0) yield { id, event, data: data.join("\n") };
        id = undefined;
        event = "message";
        data = [];
        continue;
      }
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "data") data.push(value);
      else if (field === "id") id = value;
      else if (field === "event") event = value;
    }
  }

  for await (const chunk of chunks) {
    buffer += chunk;
    yield* lines();
  }
  if (buffer.endsWith("\r")) {
    buffer += "\n";
    yield* lines();
  }
}

/** Decode a `ReadableStream<Uint8Array>` chunk by chunk, cancelling cleanly on early exit. */
export async function* readTextChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<string, void, undefined> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      yield decoder.decode(value, { stream: true });
    }
    finished = true;
    const tail = decoder.decode();
    if (tail !== "") yield tail;
  } finally {
    if (!finished) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Compute the subpath inside `/a/<id>/<oldVersion>/<subpath>` to preserve when reloading to a new version. */
export function safeSubpathForReload(pathname: string, appId: string, currentVersion: string): string {
  const prefix = `/a/${appId}/${currentVersion}/`;
  if (pathname.startsWith(prefix)) return pathname.slice(prefix.length);
  const encodedPrefix = `/a/${encodeURIComponent(appId)}/${currentVersion}/`;
  if (pathname.startsWith(encodedPrefix)) return pathname.slice(encodedPrefix.length);
  return "";
}

function isPersistentClientError(error: unknown): boolean {
  return error instanceof NiwaCallError && error.status >= 400 && error.status < 500 && ![408, 425, 429].includes(error.status);
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) return resolve();
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
  });
}

function recordsPath(route: string, after: number, query?: BridgeRecordQuery): string {
  const wire: Record<string, unknown> = {};
  if (query?.types !== undefined) wire.types = query.types;
  if (query?.filter !== undefined) wire.filter = query.filter;
  if (query?.stream !== undefined) wire.stream = query.stream;
  const params = new URLSearchParams({ after: String(after) });
  if (Object.keys(wire).length > 0) params.set("query", JSON.stringify(wire));
  return `${route}?${params.toString()}`;
}

function truncateText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : text.slice(0, maxChars);
}

function safeFormatReason(value: unknown): string {
  if (value instanceof Error) return value.message || value.name || "Error";
  if (typeof value === "string") return value;
  try {
    const encoded = JSON.stringify(value);
    if (encoded !== undefined) return encoded;
  } catch {
    // Fallback below.
  }
  return String(value);
}

export interface BridgeLocationLike {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
  readonly origin: string;
  assign(url: string): void;
  replace(url: string): void;
}

export interface BridgeHistoryLike {
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
}

export interface BridgeDocumentElementLike {
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  readonly classList: {
    contains(token: string): boolean;
    toggle(token: string, force?: boolean): boolean;
  };
}

export interface BridgeWindowLike {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
  dispatchEvent?(event: Event): boolean;
  matchMedia?(query: string): {
    readonly matches: boolean;
    addEventListener?(type: string, listener: (event: { matches: boolean }) => void): void;
    removeEventListener?(type: string, listener: (event: { matches: boolean }) => void): void;
  };
  readonly parent?: {
    postMessage(message: unknown, targetOrigin: string): void;
    readonly document?: { readonly documentElement?: BridgeDocumentElementLike };
  } | null;
}

export type BridgeFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface BridgeEnv {
  readonly app?: Partial<NiwaAppMeta>;
  readonly base?: string;
  readonly fetch?: BridgeFetch;
  readonly location?: BridgeLocationLike;
  readonly history?: BridgeHistoryLike;
  readonly documentElement?: BridgeDocumentElementLike;
  readonly window?: BridgeWindowLike;
  readonly waitTimeoutMs?: number;
  readonly retryDelay?: (attempt: number) => number;
  readonly now?: () => number;
  readonly autoReload?: boolean;
  readonly reportErrors?: boolean;
}

function resolveAppMeta(given: Partial<NiwaAppMeta> | undefined, pathname: string): NiwaAppMeta {
  const match = /^\/a\/([^/]+)\/([0-9a-f]{64})(?:\/|$)/.exec(pathname);
  const id = given?.id ?? (match?.[1] ? decodeURIComponent(match[1]) : "");
  const version = given?.version ?? match?.[2] ?? "";
  const title = given?.title ?? id;
  const workflows = Object.freeze({ ...(given?.workflows ?? {}) });
  return Object.freeze({
    id,
    version,
    title,
    ...(given?.author !== undefined ? { author: given.author } : {}),
    workflows,
  });
}

function detectInitialTheme(win: BridgeWindowLike | undefined, docEl: BridgeDocumentElementLike | undefined): BridgeTheme {
  // Prefer parent Cockpit theme when embedded on the same origin.
  try {
    if (win?.parent && win.parent !== (win as unknown)) {
      const parentEl = win.parent.document?.documentElement;
      if (parentEl) {
        const attr = parentEl.getAttribute("data-theme");
        if (attr === "light" || attr === "dark") return attr;
        if (parentEl.classList.contains("dark")) return "dark";
        if (parentEl.classList.contains("light")) return "light";
      }
    }
  } catch {
    // Cross-origin parent or restricted document access.
  }
  if (docEl) {
    const attr = docEl.getAttribute("data-theme");
    if (attr === "light" || attr === "dark") return attr;
    if (docEl.classList.contains("dark")) return "dark";
    if (docEl.classList.contains("light")) return "light";
  }
  if (win?.matchMedia?.("(prefers-color-scheme: dark)").matches) return "dark";
  return "light";
}

function applyThemeToDocument(docEl: BridgeDocumentElementLike | undefined, theme: BridgeTheme): void {
  if (!docEl) return;
  docEl.setAttribute("data-theme", theme);
  docEl.classList.toggle("dark", theme === "dark");
  docEl.classList.toggle("light", theme === "light");
}

function normalizePath(path: string): string {
  if (path === "") return "/";
  return path.startsWith("/") ? path : `/${path}`;
}

interface RecordListener {
  readonly query: BridgeRecordQuery;
  readonly fn: (record: BridgeRecord) => void;
  readonly seen?: Set<number>;
}

/** Create a self-contained Niwa App bridge instance with injectable environment hooks. */
export function createNiwaBridge(env: BridgeEnv = {}): { readonly niwa: NiwaBridge; destroy(): void } {
  const base = (env.base ?? "").replace(/\/+$/, "");
  const doFetch: BridgeFetch = env.fetch ?? ((input, init) => fetch(input, init));
  const loc = env.location;
  const hist = env.history;
  const docEl = env.documentElement;
  const win = env.window;
  const retryDelay = env.retryDelay ?? defaultRetryDelay;
  const waitTimeoutMs = env.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const now = env.now ?? (() => Date.now());
  const autoReload = env.autoReload ?? true;
  const reportErrors = env.reportErrors ?? true;

  const app = resolveAppMeta(env.app, loc?.pathname ?? "");
  const cleanups: Array<() => void> = [];
  let destroyed = false;

  async function request(path: string, init: RequestInit = {}, action?: string): Promise<Response> {
    const response = await doFetch(`${base}${path}`, { credentials: "same-origin", ...init });
    if (!response.ok) {
      const body = (await response.text().catch(() => "")).trim();
      const contentType = response.headers.get("content-type") ?? "";
      if (body !== "" && contentType.includes("application/json")) {
        try {
          const parsed = JSON.parse(body) as { error?: unknown; details?: unknown };
          if (typeof parsed === "object" && parsed !== null && ("details" in parsed || typeof parsed.error === "string")) {
            const msg = typeof parsed.error === "string" && parsed.error.trim() !== "" ? parsed.error : `HTTP ${response.status}`;
            throw new NiwaCallError(response.status, msg, action, parsed.details);
          }
        } catch (error) {
          if (error instanceof NiwaCallError) throw error;
        }
      }
      throw new NiwaCallError(response.status, body === "" ? `HTTP ${response.status}` : body, action);
    }
    return response;
  }

  async function call<T = unknown>(action: string, input?: unknown): Promise<T> {
    const response = await request(
      "/api/call",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, input: input === undefined ? {} : input }),
      },
      action,
    );
    return (await response.json()) as T;
  }

  async function readRecords(query?: BridgeRecordQuery): Promise<BridgeRecord[]> {
    const from = query?.from ?? 0;
    if (!Number.isSafeInteger(from) || from < 0) {
      throw new TypeError(`record query "from" must be a non-negative safe integer, got ${String(from)}`);
    }
    const response = await request(recordsPath("/api/history", from, query));
    const body: unknown = await response.json();
    if (!Array.isArray(body)) throw new NiwaCallError(502, "the history is not a list of records");
    const records: BridgeRecord[] = [];
    for (const item of body) {
      if (!isBridgeRecord(item)) throw new NiwaCallError(502, "the history contains an invalid record");
      if (query?.where === undefined || query.where(item)) records.push(item);
    }
    return records;
  }

  // ---------------------------------------------------------------------------
  // Single multiplexed SSE connection (`/api/events`)

  const listeners = new Set<RecordListener>();
  let sseController: AbortController | undefined;
  let sseRunning = false;
  let sseCursor: number | undefined;
  let sseLastEventId: string | undefined;

  function dispatchRecord(record: BridgeRecord): void {
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue;
      if (listener.seen !== undefined) {
        if (listener.seen.has(record.seq)) continue;
        listener.seen.add(record.seq);
      }
      if (!matchRecordQuery(listener.query, record)) continue;
      try {
        listener.fn(record);
      } catch (err) {
        reportRuntimeError("error", err);
      }
    }
  }

  function stopSse(): void {
    if (sseController !== undefined) {
      sseController.abort();
      sseController = undefined;
    }
    sseRunning = false;
  }

  async function runSseLoop(controller: AbortController): Promise<void> {
    const { signal } = controller;
    let attempt = 0;

    while (!signal.aborted && !destroyed && listeners.size > 0) {
      try {
        if (sseCursor === undefined) {
          try {
            const infoRes = await request("/api/info", { signal });
            const info = (await infoRes.json()) as { seq?: unknown };
            sseCursor = typeof info.seq === "number" && Number.isSafeInteger(info.seq) && info.seq >= 0 ? info.seq : 0;
          } catch (infoErr) {
            if (signal.aborted || destroyed) return;
            if (isPersistentClientError(infoErr)) return;
            sseCursor = 0;
          }
        }
        if (signal.aborted || destroyed || listeners.size === 0) return;

        const headers: Record<string, string> = { accept: "text/event-stream" };
        if (sseLastEventId !== undefined) headers["last-event-id"] = sseLastEventId;

        const response = await request(recordsPath("/api/events", sseCursor), { headers, signal });
        if (response.body === null) throw new NiwaCallError(502, "the event stream has no body");

        for await (const event of parseServerEvents(readTextChunks(response.body))) {
          if (signal.aborted || destroyed || listeners.size === 0) return;
          let parsed: unknown;
          try {
            parsed = JSON.parse(event.data);
          } catch {
            continue;
          }
          if (!isBridgeRecord(parsed)) continue;
          if (parsed.seq <= sseCursor) continue;
          sseCursor = parsed.seq;
          sseLastEventId = String(parsed.seq);
          attempt = 0;
          dispatchRecord(parsed);
        }
      } catch (error) {
        if (signal.aborted || destroyed) return;
        if (isPersistentClientError(error)) return;
      }

      if (signal.aborted || destroyed || listeners.size === 0) return;
      await sleep(retryDelay(attempt), signal);
      attempt += 1;
    }
  }

  function ensureSseStarted(): void {
    if (destroyed || sseRunning || listeners.size === 0) return;
    const controller = new AbortController();
    sseController = controller;
    sseRunning = true;
    void runSseLoop(controller).finally(() => {
      if (sseController === controller) {
        sseController = undefined;
        sseRunning = false;
      }
      if (!destroyed && listeners.size > 0 && !controller.signal.aborted) {
        // Loop stopped due to persistent error or unexpected exit; do not spin.
      }
    });
  }

  function onRecord(
    queryOrFn: BridgeRecordQuery | ((record: BridgeRecord) => void),
    maybeFn?: (record: BridgeRecord) => void,
  ): () => void {
    const query: BridgeRecordQuery = typeof queryOrFn === "function" ? {} : queryOrFn ?? {};
    const fn = typeof queryOrFn === "function" ? queryOrFn : maybeFn;
    if (typeof fn !== "function") throw new TypeError("records.on requires a callback function");

    const hasExplicitFrom = query.from !== undefined;
    const listener: RecordListener = {
      query,
      fn,
      ...(hasExplicitFrom ? { seen: new Set<number>() } : {}),
    };
    listeners.add(listener);
    ensureSseStarted();

    if (hasExplicitFrom) {
      void (async () => {
        try {
          const history = await readRecords(query);
          for (const record of history) {
            if (!listeners.has(listener) || destroyed) return;
            if (listener.seen?.has(record.seq)) continue;
            listener.seen?.add(record.seq);
            try {
              fn(record);
            } catch (err) {
              reportRuntimeError("error", err);
            }
          }
        } catch {
          // Live stream still delivers subsequent records.
        }
      })();
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      listeners.delete(listener);
      if (listeners.size === 0) stopSse();
    };
  }

  // ---------------------------------------------------------------------------
  // Automatic error reporting (`app.report`)

  const recentErrors = new Map<string, number>();
  const reportTimestamps: number[] = [];

  function reportRuntimeError(kind: "error" | "unhandledrejection", err: unknown, explicitMessage?: string, explicitStack?: string): void {
    if (!reportErrors || destroyed || app.id === "" || app.version === "") return;
    const rawMessage = explicitMessage ?? safeFormatReason(err);
    const message = truncateText(rawMessage || "Unknown error", MAX_ERROR_MESSAGE_CHARS);
    const rawStack = explicitStack ?? (err instanceof Error && typeof err.stack === "string" ? err.stack : undefined);
    const stack = rawStack ? truncateText(rawStack, MAX_ERROR_STACK_CHARS) : undefined;

    const current = now();
    const dedupKey = `${kind}:${message}`;
    const lastSeen = recentErrors.get(dedupKey);
    if (lastSeen !== undefined && current - lastSeen < ERROR_DEDUP_WINDOW_MS) return;

    while (reportTimestamps.length > 0 && current - reportTimestamps[0]! >= ERROR_RATE_WINDOW_MS) {
      reportTimestamps.shift();
    }
    if (reportTimestamps.length >= ERROR_MAX_PER_WINDOW) return;

    recentErrors.set(dedupKey, current);
    reportTimestamps.push(current);
    // Prune stale dedup entries periodically.
    if (recentErrors.size > 100) {
      for (const [k, ts] of recentErrors) {
        if (current - ts >= ERROR_DEDUP_WINDOW_MS) recentErrors.delete(k);
      }
    }

    void call("app.report", {
      id: app.id,
      version: app.version,
      kind,
      message,
      ...(stack !== undefined ? { stack } : {}),
    }).catch(() => undefined);
  }

  if (win && reportErrors) {
    const onError = (event: unknown): void => {
      const e = event as { message?: unknown; error?: unknown; filename?: unknown; lineno?: unknown; colno?: unknown };
      const msg = typeof e.message === "string" && e.message !== "" ? e.message : undefined;
      const fallbackLoc =
        typeof e.filename === "string" && e.filename !== ""
          ? `${e.filename}:${String(e.lineno ?? 0)}:${String(e.colno ?? 0)}`
          : undefined;
      const stack = e.error instanceof Error && typeof e.error.stack === "string" ? e.error.stack : fallbackLoc;
      reportRuntimeError("error", e.error ?? msg ?? "Script error", msg, stack);
    };
    const onRejection = (event: unknown): void => {
      const e = event as { reason?: unknown };
      reportRuntimeError("unhandledrejection", e.reason);
    };
    win.addEventListener("error", onError);
    win.addEventListener("unhandledrejection", onRejection);
    cleanups.push(() => {
      win.removeEventListener("error", onError);
      win.removeEventListener("unhandledrejection", onRejection);
    });
  }

  // ---------------------------------------------------------------------------
  // State (`kv.*` under `app:<id>`)

  const stateNamespace = `app:${app.id}`;

  const state: NiwaBridge["state"] = {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      const result = await call<{ entry: { value?: unknown } | null }>("kv.get", {
        namespace: stateNamespace,
        key,
        detail: "full",
      });
      if (result.entry === null || result.entry === undefined) return undefined;
      return result.entry.value as T;
    },

    async set(key: string, value: unknown, opts?: { readonly expectedVersion?: number }): Promise<{ version: number }> {
      const result = await call<{ version: number }>("kv.set", {
        namespace: stateNamespace,
        key,
        value,
        ...(opts?.expectedVersion !== undefined ? { expectedVersion: opts.expectedVersion } : {}),
      });
      return { version: result.version };
    },

    async delete(key: string, opts?: { readonly expectedVersion?: number }): Promise<void> {
      await call("kv.delete", {
        namespace: stateNamespace,
        key,
        ...(opts?.expectedVersion !== undefined ? { expectedVersion: opts.expectedVersion } : {}),
      });
    },

    async list(prefix?: string): Promise<Array<{ key: string; value: unknown; version: number }>> {
      const out: Array<{ key: string; value: unknown; version: number }> = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await call<{
          entries: Array<{ key: string; value?: unknown; version: number }>;
          hasMore?: boolean;
          nextCursor?: string;
        }>("kv.list", {
          namespace: stateNamespace,
          ...(prefix !== undefined ? { prefix } : {}),
          includeValues: true,
          limit: 1000,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        for (const entry of page.entries ?? []) {
          out.push({ key: entry.key, value: entry.value, version: entry.version });
        }
        if (!page.hasMore || !page.nextCursor) break;
        cursor = page.nextCursor;
      }
      return out;
    },

    on(fn: (change: BridgeStateChange) => void): () => void {
      let active = true;
      const off = onRecord({ types: ["kv.changed"], filter: { namespace: stateNamespace } }, (record) => {
        const data = record.data as { key?: unknown; version?: unknown; deleted?: unknown } | null;
        const key = typeof data?.key === "string" ? data.key : undefined;
        if (key === undefined) return;
        const version = typeof data?.version === "number" ? data.version : undefined;
        if (data?.deleted === true) {
          fn({ key, deleted: true, ...(version !== undefined ? { version } : {}) });
          return;
        }
        void call<{ entry: { value?: unknown; version: number } | null }>("kv.get", {
          namespace: stateNamespace,
          key,
          detail: "full",
        })
          .then((res) => {
            if (!active || destroyed) return;
            if (res.entry === null || res.entry === undefined) {
              fn({ key, deleted: true, ...(version !== undefined ? { version } : {}) });
            } else {
              fn({ key, value: res.entry.value, version: res.entry.version });
            }
          })
          .catch(() => undefined);
      });
      return () => {
        active = false;
        off();
      };
    },
  };

  // ---------------------------------------------------------------------------
  // Files (`/api/apps/<id>/files`)

  const filesBasePath = `/api/apps/${encodeURIComponent(app.id)}/files`;

  const files: NiwaBridge["files"] = {
    async list(): Promise<BridgeFileInfo[]> {
      const response = await request(filesBasePath, { method: "GET" }, "files.list");
      const data = (await response.json()) as { files?: BridgeFileInfo[] };
      return Array.isArray(data.files) ? data.files : [];
    },

    async upload(fileOrBlob: Blob | ArrayBuffer | Uint8Array | string, name?: string): Promise<BridgeFileInfo> {
      const inferredName =
        name ?? (typeof File !== "undefined" && fileOrBlob instanceof File ? fileOrBlob.name : undefined);
      if (!inferredName || inferredName.trim() === "") {
        throw new NiwaCallError(400, "a filename is required to upload a file", "files.upload");
      }
      const query = `?name=${encodeURIComponent(inferredName)}`;
      if (typeof FormData !== "undefined" && typeof Blob !== "undefined" && fileOrBlob instanceof Blob) {
        const form = new FormData();
        form.append("file", fileOrBlob, inferredName);
        const response = await request(`${filesBasePath}${query}`, { method: "POST", body: form }, "files.upload");
        return (await response.json()) as BridgeFileInfo;
      }
      const body = fileOrBlob instanceof Uint8Array ? new Blob([fileOrBlob.slice().buffer]) : fileOrBlob;
      const response = await request(
        `${filesBasePath}${query}`,
        {
          method: "POST",
          headers: { "x-filename": inferredName },
          body,
        },
        "files.upload",
      );
      return (await response.json()) as BridgeFileInfo;
    },

    url(name: string): string {
      return `${filesBasePath}/${encodeURIComponent(name)}`;
    },

    async delete(name: string): Promise<{ deleted: boolean }> {
      const response = await request(
        `${filesBasePath}/${encodeURIComponent(name)}`,
        { method: "DELETE" },
        "files.delete",
      );
      return (await response.json()) as { deleted: boolean };
    },
  };

  // ---------------------------------------------------------------------------
  // Workflows (`start` & `run`)

  function resolveWorkflowId(name: string): string {
    const mapped = app.workflows[name];
    if (typeof mapped === "string" && mapped.length > 0) return mapped;
    if (name.startsWith("wf-")) return name;
    throw new NiwaCallError(404, `unknown app workflow "${name}"`, "workflow.start");
  }

  async function start(name: string, input?: unknown): Promise<{ run: string }> {
    const wfId = resolveWorkflowId(name);
    const result = await call<{ run: string }>("workflow.start", {
      id: wfId,
      ...(input !== undefined ? { args: input } : {}),
    });
    return { run: result.run };
  }

  async function run<T = unknown>(name: string, input?: unknown): Promise<T> {
    const started = await start(name, input);
    let currentRun = started.run;
    for (;;) {
      const status = await call<{
        run: string;
        state: "running" | "paused" | "finished";
        reason?: string;
        outcome?:
          | { status: "done"; result?: unknown }
          | { status: "failed"; error?: { message?: string } }
          | { status: "cancelled" }
          | { status: "superseded"; by?: string };
      }>("workflow.wait", {
        run: currentRun,
        timeoutMs: waitTimeoutMs,
        includeResult: true,
      });

      if (status.state === "running") continue;
      if (status.state === "paused") {
        throw new NiwaCallError(
          409,
          status.reason ? `workflow run paused: ${status.reason}` : "workflow run paused",
          "workflow.wait",
        );
      }
      const outcome = status.outcome;
      if (outcome?.status === "done") return outcome.result as T;
      if (outcome?.status === "superseded" && typeof outcome.by === "string" && outcome.by.length > 0) {
        currentRun = outcome.by;
        continue;
      }
      if (outcome?.status === "cancelled") {
        throw new NiwaCallError(409, "workflow run was cancelled", "workflow.wait");
      }
      throw new NiwaCallError(
        409,
        outcome?.status === "failed" && outcome.error?.message ? outcome.error.message : "workflow run failed",
        "workflow.wait",
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Sessions (`session.*` + live `/api/sessions/<id>/stream`)

  const sessionRefs = new Map<string, string>();
  const activeSessionStreams = new Set<AbortController>();

  function streamSession(session: string, fn: (event: BridgeSessionStreamEvent) => void): () => void {
    const controller = new AbortController();
    activeSessionStreams.add(controller);
    const { signal } = controller;
    let lastEventId: string | undefined;
    let attempt = 0;

    void (async () => {
      while (!signal.aborted && !destroyed) {
        try {
          const headers: Record<string, string> = { accept: "text/event-stream" };
          if (lastEventId !== undefined) headers["last-event-id"] = lastEventId;
          const url = `/api/sessions/${encodeURIComponent(session)}/stream${lastEventId ? `?after=${encodeURIComponent(lastEventId)}` : ""}`;
          const response = await request(url, { headers, signal }, "session.stream");
          if (response.body === null) throw new NiwaCallError(502, "session stream has no body", "session.stream");

          for await (const sse of parseServerEvents(readTextChunks(response.body))) {
            if (signal.aborted || destroyed) return;
            let parsed: unknown;
            try {
              parsed = JSON.parse(sse.data);
            } catch {
              continue;
            }
            attempt = 0;
            if (sse.event === "frame") {
              const frame = parsed as { channel?: unknown; data?: unknown };
              try {
                fn({
                  kind: "frame",
                  channel: typeof frame.channel === "string" ? frame.channel : `session:${session}`,
                  data: frame.data,
                });
              } catch (err) {
                reportRuntimeError("error", err);
              }
            } else if (isBridgeRecord(parsed)) {
              lastEventId = String(parsed.seq);
              try {
                fn({ kind: "record", record: parsed });
              } catch (err) {
                reportRuntimeError("error", err);
              }
            }
          }
        } catch (error) {
          if (signal.aborted || destroyed) return;
          if (isPersistentClientError(error)) return;
        }
        if (signal.aborted || destroyed) return;
        await sleep(retryDelay(attempt), signal);
        attempt += 1;
      }
    })().finally(() => {
      activeSessionStreams.delete(controller);
    });

    return () => {
      controller.abort();
      activeSessionStreams.delete(controller);
    };
  }

  const sessions: NiwaBridge["sessions"] = {
    async start(opts: Record<string, unknown>) {
      const result = await call<{ session: string; ref?: string; [key: string]: unknown }>("session.start", opts);
      if (typeof result.session === "string" && typeof result.ref === "string") {
        sessionRefs.set(result.session, result.ref);
      }
      return result;
    },

    send(session: string, text: string, opts?: Record<string, unknown>) {
      return call("session.send", { ...(opts ?? {}), session, message: text });
    },

    read(session: string, opts?: Record<string, unknown>) {
      return call("session.read", { ...(opts ?? {}), session });
    },

    on(
      session: string,
      fn: (event: BridgeRecord | BridgeSessionStreamEvent) => void,
      opts?: { readonly live?: boolean },
    ): () => void {
      const aliases = new Set<string>([session]);
      const cachedRef = sessionRefs.get(session);
      if (cachedRef !== undefined) aliases.add(cachedRef);

      let active = true;
      if (cachedRef === undefined && session.startsWith("s-")) {
        void call<{ id?: unknown; ref?: unknown }>("session.get", { id: session })
          .then((info) => {
            if (!active || destroyed) return;
            if (typeof info.ref === "string" && info.ref.length > 0) {
              sessionRefs.set(session, info.ref);
              aliases.add(info.ref);
            }
          })
          .catch(() => undefined);
      }

      const offRecords = onRecord({ types: ["session.*"] }, (record) => {
        const data = record.data as { id?: unknown; session?: unknown } | null;
        const dataId = typeof data?.id === "string" ? data.id : undefined;
        const dataSession = typeof data?.session === "string" ? data.session : undefined;
        if (record.type === "session.started" && dataId !== undefined && aliases.has(dataId) && dataSession !== undefined) {
          sessionRefs.set(dataId, dataSession);
          aliases.add(dataSession);
        }
        if ((dataId !== undefined && aliases.has(dataId)) || (dataSession !== undefined && aliases.has(dataSession))) {
          fn(record);
        }
      });

      const offLive =
        opts?.live === true
          ? streamSession(session, (event) => {
              if (event.kind === "frame") fn(event);
            })
          : undefined;

      return () => {
        active = false;
        offRecords();
        offLive?.();
      };
    },

    stream: streamSession,
  };

  // ---------------------------------------------------------------------------
  // Requests & Viewer

  const requests: NiwaBridge["requests"] = {
    async open(opts?: Record<string, unknown>): Promise<unknown[]> {
      const res = await call<{ requests?: unknown[] }>("request.open", opts ?? {});
      return Array.isArray(res?.requests) ? res.requests : [];
    },
    answer(id: string, answer: unknown): Promise<unknown> {
      return call("request.answer", { id, answer });
    },
  };

  async function viewer(): Promise<BridgeViewer> {
    const response = await request("/api/viewer", { method: "GET" }, "viewer");
    const body = (await response.json()) as { id?: unknown; owner?: unknown; actions?: unknown };
    if (typeof body.id !== "string" || typeof body.owner !== "boolean" || !Array.isArray(body.actions)) {
      throw new NiwaCallError(502, "the server did not return a valid viewer", "viewer");
    }
    const actionSet: ReadonlySet<string> = new Set(body.actions.filter((item): item is string => typeof item === "string"));
    return {
      id: body.id,
      owner: body.owner,
      actions: actionSet,
      can(action: string | { readonly name: string }): boolean {
        return actionSet.has(typeof action === "string" ? action : action.name);
      },
    };
  }

  // ---------------------------------------------------------------------------
  // UI (`theme`, `onTheme`, `navigate`, `openApp`, `openSession`, `openRun`)

  let currentTheme: BridgeTheme = detectInitialTheme(win, docEl);
  let explicitTheme = false;
  const themeListeners = new Set<(theme: BridgeTheme) => void>();

  applyThemeToDocument(docEl, currentTheme);

  function setTheme(next: BridgeTheme, explicit: boolean): void {
    if (explicit) explicitTheme = true;
    if (next === currentTheme) {
      applyThemeToDocument(docEl, next);
      return;
    }
    currentTheme = next;
    applyThemeToDocument(docEl, next);
    for (const listener of [...themeListeners]) {
      try {
        listener(next);
      } catch (err) {
        reportRuntimeError("error", err);
      }
    }
  }

  const isEmbedded = (): boolean => Boolean(win?.parent && win.parent !== (win as unknown));
  const postToParent = (message: Record<string, unknown>): void => {
    if (!isEmbedded()) return;
    try {
      win!.parent!.postMessage(message, loc?.origin ?? "*");
    } catch {
      // Ignore postMessage failures when parent is detached or cross-origin.
    }
  };

  if (win) {
    const onMessage = (event: unknown): void => {
      const msg = event as { origin?: unknown; data?: unknown };
      if (loc?.origin && msg.origin !== undefined && msg.origin !== loc.origin) return;
      const payload = msg.data as { type?: unknown; theme?: unknown; path?: unknown } | null;
      if (payload === null || typeof payload !== "object") return;
      if ((payload.type === "niwa:theme" || payload.type === "niwa.theme") && (payload.theme === "light" || payload.theme === "dark")) {
        setTheme(payload.theme, true);
      } else if ((payload.type === "niwa:path" || payload.type === "niwa.path") && typeof payload.path === "string") {
        if (typeof CustomEvent !== "undefined" && win.dispatchEvent) {
          win.dispatchEvent(new CustomEvent("niwa:path", { detail: { path: payload.path } }));
        }
      }
    };
    win.addEventListener("message", onMessage);
    cleanups.push(() => win.removeEventListener("message", onMessage));

    const media = win.matchMedia?.("(prefers-color-scheme: dark)");
    if (media?.addEventListener && media.removeEventListener) {
      const onMediaChange = (event: { matches: boolean }): void => {
        if (!explicitTheme) setTheme(event.matches ? "dark" : "light", false);
      };
      media.addEventListener("change", onMediaChange);
      cleanups.push(() => media.removeEventListener?.("change", onMediaChange));
    }

    if (isEmbedded() && app.id !== "") {
      postToParent({ type: "niwa:ready", app: { id: app.id, version: app.version } });
    }
  }

  const ui: NiwaBridge["ui"] = {
    get theme(): BridgeTheme {
      return currentTheme;
    },

    onTheme(fn: (theme: BridgeTheme) => void): () => void {
      themeListeners.add(fn);
      return () => {
        themeListeners.delete(fn);
      };
    },

    navigate(path: string): void {
      const normalized = normalizePath(path);
      if (isEmbedded()) {
        postToParent({ type: "niwa:path", appId: app.id, path: normalized });
        return;
      }
      if (loc && hist) {
        const params = new URLSearchParams(loc.search);
        if (normalized === "/") params.delete("path");
        else params.set("path", normalized);
        const query = params.toString();
        const nextUrl = `${loc.pathname}${query ? `?${query}` : ""}${loc.hash}`;
        hist.replaceState(null, "", nextUrl);
      }
    },

    openApp(id: string, path?: string): void {
      const cleanPath = path ? normalizePath(path) : undefined;
      const cockpitHref = `/apps/${encodeURIComponent(id)}${cleanPath && cleanPath !== "/" ? `?path=${encodeURIComponent(cleanPath)}` : ""}`;
      if (isEmbedded()) {
        postToParent({ type: "niwa:open", target: "app", id, ...(cleanPath ? { path: cleanPath } : {}), href: cockpitHref });
        return;
      }
      const standaloneHref = `/a/${encodeURIComponent(id)}/${cleanPath ? cleanPath.replace(/^\/+/, "") : ""}`;
      loc?.assign(standaloneHref);
    },

    openSession(id: string): void {
      const href = `/sessions/${encodeURIComponent(id)}`;
      if (isEmbedded()) {
        postToParent({ type: "niwa:open", target: "session", id, href });
        return;
      }
      loc?.assign(href);
    },

    openRun(id: string): void {
      const href = `/runs/${encodeURIComponent(id)}`;
      if (isEmbedded()) {
        postToParent({ type: "niwa:open", target: "run", id, href });
        return;
      }
      loc?.assign(href);
    },
  };

  // ---------------------------------------------------------------------------
  // Automatic reload on `app.published` / `app.activated`

  let reloading = false;
  if (autoReload && app.id !== "" && app.version !== "") {
    const offReload = onRecord({ types: ["app.published", "app.activated"] }, (record) => {
      if (reloading) return;
      const data = record.data as { id?: unknown; app?: unknown; version?: unknown } | null;
      const targetId = typeof data?.id === "string" ? data.id : typeof data?.app === "string" ? data.app : undefined;
      const nextVersion = typeof data?.version === "string" ? data.version : undefined;
      if (targetId !== app.id || nextVersion === undefined || !VERSION_RE.test(nextVersion) || nextVersion === app.version) {
        return;
      }
      reloading = true;
      const subpath = safeSubpathForReload(loc?.pathname ?? "", app.id, app.version);
      const nextUrl = `/a/${encodeURIComponent(app.id)}/${nextVersion}/${subpath}${loc?.search ?? ""}${loc?.hash ?? ""}`;
      postToParent({ type: "niwa:version", appId: app.id, version: nextVersion });
      loc?.replace(nextUrl);
    });
    cleanups.push(offReload);
  }

  const niwa: NiwaBridge = Object.freeze({
    app,
    CallError: NiwaCallError,
    call,
    records: Object.freeze({ read: readRecords, on: onRecord }),
    state: Object.freeze(state),
    files: Object.freeze(files),
    run,
    start,
    sessions: Object.freeze(sessions),
    requests: Object.freeze(requests),
    viewer,
    ui: Object.freeze(ui),
  });

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    for (const cleanup of cleanups.splice(0)) cleanup();
    listeners.clear();
    stopSse();
    for (const controller of [...activeSessionStreams]) controller.abort();
    activeSessionStreams.clear();
    themeListeners.clear();
  }

  return { niwa, destroy };
}

/** Attach `window.niwa` in a browser document, reading `window.__NIWA_APP__` bootstrap metadata. */
export function installNiwaBridge(): NiwaBridge {
  const g = globalThis as unknown as {
    window?: Window & { __NIWA_APP__?: Partial<NiwaAppMeta>; niwa?: NiwaBridge; NiwaCallError?: typeof NiwaCallError };
    document?: Document;
  };
  const win = g.window;
  const doc = g.document;
  const { niwa, destroy } = createNiwaBridge({
    app: win?.__NIWA_APP__,
    location: win?.location,
    history: win?.history,
    documentElement: doc?.documentElement,
    window: win as unknown as BridgeWindowLike | undefined,
  });
  if (win) {
    win.niwa = niwa;
    win.NiwaCallError = NiwaCallError;
    win.addEventListener("pagehide", destroy, { once: true });
    win.addEventListener("beforeunload", destroy, { once: true });
  }
  return niwa;
}
