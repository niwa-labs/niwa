/**
 * app-bootstrap.ts — in-sandbox `window.niwa` client injected BEFORE author code inside
 * `<iframe sandbox="allow-scripts">` (opaque `null` origin, zero cookies, zero network).
 *
 * Pure browser TypeScript (zero Node/Bun runtime imports) so it compiles to a compact
 * self-contained IIFE embedded in the sandboxed document under its SHA-256 CSP hash,
 * and can also be unit-tested directly over real `MessageChannel` ports.
 *
 * Implements the unified `NiwaClient` contract from `@niwa-labs/surface/contract`:
 *   viewer, call, read, on, state (CAS ifVersion), files (Uint8Array over MessagePort),
 *   workflows.{start,inspect}, sessions.{start,send,read,stream}, requests.{open,review},
 *   ui.{theme,onTheme,navigate,discuss}, report.
 */

import type {
  AppFileEntry,
  ChangeNotice,
  ClientErrorCode,
  DiscussDraftInput,
  Dispose,
  JsonObject,
  NiwaClient,
  NiwaClientCallOptions,
  PageOptions,
  PageResult,
  RunId,
  SafeReport,
  SessionId,
  StateEntry,
  StateSetOptions,
  StateSetResult,
  Target,
  ThemeInfo,
  ViewerSummary,
} from "@niwa-labs/surface/contract";

export const APP_PORT_PROTOCOL_VERSION = 1;

export const MAX_REPORT_MESSAGE_CHARS = 1_000;
export const MAX_REPORT_STACK_CHARS = 4_000;
export const REPORT_DEDUP_WINDOW_MS = 10_000;
export const REPORT_RATE_WINDOW_MS = 60_000;
export const REPORT_MAX_PER_WINDOW = 10;

export interface PortRpcRequest {
  readonly v: 1;
  readonly kind: "req";
  readonly id: string;
  readonly op: string;
  readonly args?: unknown;
}

export interface PortRpcSuccess {
  readonly v: 1;
  readonly kind: "res";
  readonly id: string;
  readonly ok: true;
  readonly value: unknown;
}

export interface PortRpcFailure {
  readonly v: 1;
  readonly kind: "res";
  readonly id: string;
  readonly ok: false;
  readonly error: {
    readonly code: ClientErrorCode;
    readonly message: string;
    readonly details?: JsonObject;
  };
}

export interface PortEventFrame {
  readonly v: 1;
  readonly kind: "event";
  readonly subId: string;
  readonly event: unknown;
}

export interface PortThemeFrame {
  readonly v: 1;
  readonly kind: "theme";
  readonly theme: ThemeInfo;
}

export interface PortRevokedFrame {
  readonly v: 1;
  readonly kind: "revoked";
  readonly reason?: string;
}

export interface PortDirtyFrame {
  readonly v: 1;
  readonly kind: "dirty";
  readonly dirty: boolean;
}

export interface PortDraftSaveRequest {
  readonly v: 1;
  readonly kind: "save-draft";
  readonly id: string;
}

export interface PortDraftSaveReply {
  readonly v: 1;
  readonly kind: "save-draft-reply";
  readonly id: string;
  readonly draft?: string;
}

export type ParentToSandboxFrame =
  | PortRpcSuccess
  | PortRpcFailure
  | PortEventFrame
  | PortThemeFrame
  | PortRevokedFrame
  | PortDraftSaveRequest;

export type SandboxToParentFrame = PortRpcRequest | PortDirtyFrame | PortDraftSaveReply;

/** Typed error thrown by `window.niwa` methods (`denied`, `conflict`, `unavailable`, `unsupported`, `invalid`, `not_found`). */
export class NiwaClientError extends Error {
  override readonly name = "NiwaClientError";
  readonly code: ClientErrorCode;
  readonly details?: JsonObject;

  constructor(code: ClientErrorCode, message: string, details?: JsonObject) {
    super(message);
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/** Strip URLs with query strings, bearer tokens, cookies, and HTML fragments from error reports. */
export function sanitizeReportText(raw: string, maxChars: number): string {
  const cleaned = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/niwa_tok_[A-Za-z0-9._~+/=-]+/gi, "[redacted-token]")
    .replace(/niwa_web=[A-Za-z0-9._~+/=-]+/gi, "niwa_web=[redacted]")
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted-jwt]")
    .replace(/([?&](?:secret|token|auth|key|cookie|password)=)[^&\s)'"]+/gi, "$1[redacted]")
    .replace(/<[^>]{1,200}>/g, "");
  return cleaned.length <= maxChars ? cleaned : cleaned.slice(0, maxChars);
}

function safeReason(value: unknown): string {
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

async function toUint8Array(data: Uint8Array | ArrayBuffer | Blob | string): Promise<Uint8Array> {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return new Uint8Array(await data.arrayBuffer());
  }
  throw new NiwaClientError("invalid", "unsupported file data type");
}

/** Minimal structural MessagePort contract compatible with both browser and Bun/Node MessagePort. */
export interface MessagePortLike {
  postMessage(message: unknown, transfer?: unknown[]): void;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  start?(): void;
  close(): void;
}

export interface SandboxedClientEnv {
  readonly port?: MessagePortLike;
  readonly initialTheme?: ThemeInfo;
  readonly now?: () => number;
  readonly requestTimeoutMs?: number;
  readonly onDraftSave?: () => string | undefined;
}

export interface SandboxedNiwaClientHandle {
  readonly niwa: NiwaClient & {
    readonly setDirty: (dirty: boolean) => void;
    readonly onDraftSave: (fn: () => string | undefined) => Dispose;
  };
  attachPort(port: MessagePortLike): void;
  destroy(reason?: string): void;
  reportRuntimeError(code: string, err: unknown, explicitMessage?: string, explicitStack?: string, source?: string, line?: number, column?: number): void;
}

interface BrowserDocumentElement {
  setAttribute(name: string, value: string): void;
  readonly classList: {
    toggle(token: string, force?: boolean): boolean;
  };
}

interface BrowserDocumentLike {
  readonly documentElement?: BrowserDocumentElement;
  querySelector(selector: string): { getAttribute(name: string): string | null } | null;
  addEventListener(type: string, listener: (event: unknown) => void, capture?: boolean): void;
}

interface BrowserWindowLike {
  readonly parent?: { postMessage(message: unknown, targetOrigin: string, transfer?: unknown[]): void } | null;
  addEventListener(type: string, listener: (event: unknown) => void, opts?: { once?: boolean }): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
  niwa?: unknown;
  NiwaClientError?: unknown;
}

function browserGlobals(): { readonly window?: BrowserWindowLike; readonly document?: BrowserDocumentLike } {
  return globalThis as unknown as { readonly window?: BrowserWindowLike; readonly document?: BrowserDocumentLike };
}

/**
 * Create a sandboxed `NiwaClient` backed by a `MessagePort` to the trusted parent.
 * Calls made before `attachPort()` completes are safely queued and flushed once bound.
 */
export function createSandboxedNiwaClient(env: SandboxedClientEnv = {}): SandboxedNiwaClientHandle {
  const now = env.now ?? (() => Date.now());
  const requestTimeoutMs = env.requestTimeoutMs ?? 30_000;

  let activePort: MessagePortLike | null = null;
  let revoked = false;
  let revokedReason = "app channel closed";
  let reqCounter = 0;
  let subCounter = 0;
  let dirtyState = false;
  let draftSaver: (() => string | undefined) | undefined = env.onDraftSave;

  let currentTheme: ThemeInfo = env.initialTheme ?? { mode: "system", resolved: "light" };
  const themeListeners = new Set<(theme: ThemeInfo) => void>();
  const eventListeners = new Map<string, (event: unknown) => void>();

  interface PendingReq {
    readonly resolve: (value: unknown) => void;
    readonly reject: (error: Error) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }
  const pending = new Map<string, PendingReq>();
  const outgoingQueue: Array<{ frame: SandboxToParentFrame; transfer?: unknown[] }> = [];

  function sendFrame(frame: SandboxToParentFrame, transfer?: unknown[]): void {
    if (revoked) return;
    if (activePort === null) {
      outgoingQueue.push(transfer === undefined ? { frame } : { frame, transfer });
      return;
    }
    try {
      if (transfer !== undefined && transfer.length > 0) {
        activePort.postMessage(frame, transfer);
      } else {
        activePort.postMessage(frame);
      }
    } catch (error) {
      destroy(error instanceof Error ? error.message : "message port disconnected");
    }
  }

  function rpc<T = unknown>(op: string, args?: unknown, transfer?: unknown[], signal?: AbortSignal): Promise<T> {
    if (revoked) {
      return Promise.reject(new NiwaClientError("denied", revokedReason));
    }
    if (signal?.aborted === true) {
      return Promise.reject(new NiwaClientError("unavailable", "request aborted"));
    }
    const id = `r${String(++reqCounter)}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new NiwaClientError("unavailable", `request "${op}" timed out`));
      }, requestTimeoutMs);

      const onAbort = (): void => {
        const entry = pending.get(id);
        if (entry === undefined) return;
        pending.delete(id);
        clearTimeout(entry.timer);
        reject(new NiwaClientError("unavailable", "request aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      pending.set(id, {
        resolve: (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value as T);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
        timer,
      });

      sendFrame({ v: APP_PORT_PROTOCOL_VERSION, kind: "req", id, op, ...(args === undefined ? {} : { args }) }, transfer);
    });
  }

  function handlePortMessage(event: { readonly data: unknown }): void {
    const msg = event.data as ParentToSandboxFrame | null;
    if (msg === null || typeof msg !== "object" || msg.v !== APP_PORT_PROTOCOL_VERSION) return;

    switch (msg.kind) {
      case "res": {
        const entry = pending.get(msg.id);
        if (entry === undefined) return;
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) {
          entry.resolve(msg.value);
        } else {
          entry.reject(new NiwaClientError(msg.error.code, msg.error.message, msg.error.details));
        }
        break;
      }
      case "event": {
        const listener = eventListeners.get(msg.subId);
        if (listener !== undefined) {
          try {
            listener(msg.event);
          } catch (err) {
            reportRuntimeError("listener_error", err);
          }
        }
        break;
      }
      case "theme": {
        if (msg.theme && (msg.theme.resolved === "light" || msg.theme.resolved === "dark")) {
          currentTheme = msg.theme;
          applyThemeClasses(msg.theme.resolved);
          for (const listener of [...themeListeners]) {
            try {
              listener(currentTheme);
            } catch (err) {
              reportRuntimeError("theme_listener_error", err);
            }
          }
        }
        break;
      }
      case "revoked": {
        destroy(msg.reason ?? "app session revoked");
        break;
      }
      case "save-draft": {
        let draft: string | undefined;
        try {
          draft = draftSaver?.();
        } catch {
          draft = undefined;
        }
        sendFrame({ v: APP_PORT_PROTOCOL_VERSION, kind: "save-draft-reply", id: msg.id, ...(draft === undefined ? {} : { draft }) });
        break;
      }
    }
  }

  function applyThemeClasses(resolved: "light" | "dark"): void {
    const docEl = browserGlobals().document?.documentElement;
    if (!docEl) return;
    docEl.setAttribute("data-theme", resolved);
    docEl.classList.toggle("dark", resolved === "dark");
    docEl.classList.toggle("light", resolved === "light");
  }

  function attachPort(port: MessagePortLike): void {
    if (revoked || activePort !== null) return;
    activePort = port;
    port.onmessage = handlePortMessage;
    port.start?.();
    const queued = outgoingQueue.splice(0);
    for (const item of queued) {
      sendFrame(item.frame, item.transfer);
    }
  }

  function destroy(reason = "app channel closed"): void {
    if (revoked) return;
    revoked = true;
    revokedReason = reason;
    outgoingQueue.length = 0;
    for (const [id, entry] of pending) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new NiwaClientError("denied", reason));
    }
    eventListeners.clear();
    themeListeners.clear();
    if (activePort !== null) {
      try {
        activePort.onmessage = null;
        activePort.close();
      } catch {
        // Ignore close errors.
      }
      activePort = null;
    }
  }

  // Deduplicated, sanitized, rate-limited error reporting.
  const recentReports = new Map<string, number>();
  const reportWindow: number[] = [];

  async function report(err: SafeReport): Promise<void> {
    if (revoked) return;
    const code = sanitizeReportText(String(err.code || "error"), 64) || "error";
    const message = sanitizeReportText(String(err.message || "Unknown error"), MAX_REPORT_MESSAGE_CHARS) || "Unknown error";
    const stack = err.stack !== undefined ? sanitizeReportText(String(err.stack), MAX_REPORT_STACK_CHARS) : undefined;
    const source = err.source !== undefined ? sanitizeReportText(String(err.source), 256) : undefined;

    const ts = now();
    const dedupKey = `${code}:${message}`;
    const last = recentReports.get(dedupKey);
    if (last !== undefined && ts - last < REPORT_DEDUP_WINDOW_MS) return;

    while (reportWindow.length > 0 && ts - reportWindow[0]! >= REPORT_RATE_WINDOW_MS) {
      reportWindow.shift();
    }
    if (reportWindow.length >= REPORT_MAX_PER_WINDOW) return;

    recentReports.set(dedupKey, ts);
    reportWindow.push(ts);
    if (recentReports.size > 128) {
      for (const [k, seenAt] of recentReports) {
        if (ts - seenAt >= REPORT_DEDUP_WINDOW_MS) recentReports.delete(k);
      }
    }

    await rpc<void>("report", {
      code,
      message,
      ...(stack === undefined ? {} : { stack }),
      ...(source === undefined ? {} : { source }),
      ...(typeof err.line === "number" && Number.isInteger(err.line) && err.line >= 0 ? { line: err.line } : {}),
      ...(typeof err.column === "number" && Number.isInteger(err.column) && err.column >= 0 ? { column: err.column } : {}),
    });
  }

  function reportRuntimeError(
    code: string,
    err: unknown,
    explicitMessage?: string,
    explicitStack?: string,
    source?: string,
    line?: number,
    column?: number,
  ): void {
    const message = explicitMessage ?? safeReason(err);
    const stack = explicitStack ?? (err instanceof Error && typeof err.stack === "string" ? err.stack : undefined);
    void report({
      code,
      message,
      ...(stack === undefined ? {} : { stack }),
      ...(source === undefined ? {} : { source }),
      ...(line === undefined ? {} : { line }),
      ...(column === undefined ? {} : { column }),
    }).catch(() => undefined);
  }

  function subscribe(topic: string, listener: (event: unknown) => void): Dispose {
    if (revoked) return () => {};
    const subId = `s${String(++subCounter)}`;
    eventListeners.set(subId, listener);
    void rpc("sub.open", { subId, topic }).catch((err) => {
      eventListeners.delete(subId);
      if (!(err instanceof NiwaClientError && err.code === "denied")) {
        reportRuntimeError("subscribe_error", err);
      }
    });
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      eventListeners.delete(subId);
      if (!revoked) {
        void rpc("sub.close", { subId }).catch(() => undefined);
      }
    };
  }

  const niwa: SandboxedNiwaClientHandle["niwa"] = Object.freeze({
    viewer(): Promise<ViewerSummary> {
      return rpc<ViewerSummary>("viewer");
    },

    call<O = unknown, I = Record<string, unknown>>(
      action: string,
      input?: I,
      opts?: NiwaClientCallOptions,
    ): Promise<O> {
      return rpc<O>(
        "call",
        {
          action,
          input: input === undefined ? {} : input,
          ...(opts?.operationId === undefined ? {} : { operationId: opts.operationId }),
          ...(opts?.reason === undefined ? {} : { reason: opts.reason }),
        },
        undefined,
        opts?.signal,
      );
    },

    read<T = unknown>(key: string | Record<string, unknown>, options?: PageOptions): Promise<PageResult<T>> {
      return rpc<PageResult<T>>("read", { key, ...(options === undefined ? {} : { options }) });
    },

    on(topic: string, listener: (event: ChangeNotice) => void): Dispose {
      return subscribe(topic, (event) => listener(event as ChangeNotice));
    },

    state: Object.freeze({
      get<T = unknown>(key: string): Promise<StateEntry<T> | null> {
        return rpc<StateEntry<T> | null>("state.get", { key });
      },

      set<T = unknown>(key: string, value: T, opts?: StateSetOptions): Promise<StateSetResult> {
        return rpc<StateSetResult>("state.set", {
          key,
          value,
          ...(opts !== undefined && "ifVersion" in opts ? { ifVersion: opts.ifVersion } : {}),
        });
      },

      delete(key: string, opts?: StateSetOptions): Promise<{ readonly deleted: boolean }> {
        return rpc<{ readonly deleted: boolean }>("state.delete", {
          key,
          ...(opts !== undefined && "ifVersion" in opts ? { ifVersion: opts.ifVersion } : {}),
        });
      },

      list(prefix?: string, opts?: PageOptions): Promise<PageResult<StateEntry>> {
        return rpc<PageResult<StateEntry>>("state.list", {
          ...(prefix === undefined ? {} : { prefix }),
          ...(opts === undefined ? {} : { options: opts }),
        });
      },

      on(keyOrPrefix: string, listener: (event: ChangeNotice) => void): Dispose {
        return subscribe(`state:${keyOrPrefix}`, (event) => listener(event as ChangeNotice));
      },
    }),

    files: Object.freeze({
      list(opts?: PageOptions): Promise<PageResult<AppFileEntry>> {
        return rpc<PageResult<AppFileEntry>>("files.list", opts === undefined ? {} : { options: opts });
      },

      async upload(
        name: string,
        data: Uint8Array | ArrayBuffer | Blob | string,
        opts?: { readonly contentType?: string },
      ): Promise<AppFileEntry> {
        const bytes = await toUint8Array(data);
        const copy = bytes.slice();
        return rpc<AppFileEntry>(
          "files.upload",
          {
            name,
            bytes: copy,
            ...(opts?.contentType === undefined ? {} : { contentType: opts.contentType }),
          },
          [copy.buffer],
        );
      },

      async read(name: string): Promise<{ readonly data: Uint8Array; readonly contentType?: string; readonly size: number }> {
        const res = await rpc<{ readonly data: Uint8Array | ArrayBuffer; readonly contentType?: string; readonly size: number }>(
          "files.read",
          { name },
        );
        const bytes = res.data instanceof Uint8Array ? res.data : new Uint8Array(res.data);
        return {
          data: bytes,
          ...(res.contentType === undefined ? {} : { contentType: res.contentType }),
          size: res.size,
        };
      },

      delete(name: string): Promise<{ readonly deleted: boolean }> {
        return rpc<{ readonly deleted: boolean }>("files.delete", { name });
      },
    }),

    workflows: Object.freeze({
      start(name: string, input?: Record<string, unknown>): Promise<{ readonly runId: RunId }> {
        return rpc<{ readonly runId: RunId }>("workflows.start", {
          name,
          ...(input === undefined ? {} : { input }),
        });
      },

      inspect(runId: RunId): Promise<unknown> {
        return rpc("workflows.inspect", { runId });
      },
    }),

    sessions: Object.freeze({
      start(input: Record<string, unknown>): Promise<{ readonly sessionId: SessionId }> {
        return rpc<{ readonly sessionId: SessionId }>("sessions.start", { input });
      },

      send(sessionId: SessionId, message: string, opts?: Record<string, unknown>): Promise<unknown> {
        return rpc("sessions.send", { sessionId, message, ...(opts === undefined ? {} : { opts }) });
      },

      read(
        sessionId: SessionId,
        range?: { readonly from?: number; readonly limit?: number; readonly cursor?: string },
      ): Promise<PageResult> {
        return rpc<PageResult>("sessions.read", { sessionId, ...(range === undefined ? {} : { range }) });
      },

      stream(sessionId: SessionId, listener: (event: unknown) => void): Dispose {
        return subscribe(`session:${sessionId}`, listener);
      },
    }),

    requests: Object.freeze({
      open(opts?: PageOptions): Promise<PageResult> {
        return rpc<PageResult>("requests.open", opts === undefined ? {} : { options: opts });
      },

      review(requestId: string): Promise<void> {
        return rpc<void>("requests.review", { requestId });
      },
    }),

    ui: Object.freeze({
      theme(): ThemeInfo {
        return currentTheme;
      },

      onTheme(listener: (theme: ThemeInfo) => void): Dispose {
        themeListeners.add(listener);
        return () => {
          themeListeners.delete(listener);
        };
      },

      navigate(to: Target | string): Promise<void> {
        return rpc<void>("ui.navigate", { to });
      },

      discuss(draft: DiscussDraftInput): Promise<void> {
        return rpc<void>("ui.discuss", { draft });
      },
    }),

    report,

    setDirty(dirty: boolean): void {
      const next = Boolean(dirty);
      if (next === dirtyState) return;
      dirtyState = next;
      sendFrame({ v: APP_PORT_PROTOCOL_VERSION, kind: "dirty", dirty: next });
    },

    onDraftSave(fn: () => string | undefined): Dispose {
      draftSaver = fn;
      return () => {
        if (draftSaver === fn) draftSaver = undefined;
      };
    },
  });

  if (env.port !== undefined) {
    attachPort(env.port);
  }

  return { niwa, attachPort, destroy, reportRuntimeError };
}

/**
 * Browser-side entrypoint invoked immediately inside `<iframe sandbox="allow-scripts">`
 * before any author script runs.
 */
export function installSandboxedBootstrap(): void {
  const { window: win, document: doc } = browserGlobals();
  if (!win || !doc) return;
  const metaEl = doc.querySelector('meta[name="niwa-bootstrap"]');
  const rawMeta = metaEl?.getAttribute("content") ?? "";
  let nonce = "";
  let initialTheme: ThemeInfo = { mode: "system", resolved: "light" };
  if (rawMeta !== "") {
    try {
      const parsed = JSON.parse(rawMeta) as { nonce?: unknown; theme?: unknown };
      if (typeof parsed.nonce === "string") nonce = parsed.nonce;
      if (parsed.theme === "dark" || parsed.theme === "light") {
        initialTheme = { mode: parsed.theme, resolved: parsed.theme };
      }
    } catch {
      // Malformed bootstrap meta; handshake will not bind without nonce.
    }
  }

  if (doc.documentElement) {
    doc.documentElement.setAttribute("data-theme", initialTheme.resolved);
    doc.documentElement.classList.toggle("dark", initialTheme.resolved === "dark");
    doc.documentElement.classList.toggle("light", initialTheme.resolved === "light");
  }

  const handle = createSandboxedNiwaClient({ initialTheme });

  Object.defineProperty(win, "niwa", { value: handle.niwa, writable: false, configurable: false });
  Object.defineProperty(win, "NiwaClientError", { value: NiwaClientError, writable: false, configurable: false });

  // Track unsaved text inputs automatically so the parent's unsaved-draft guard protects user input on version reloads.
  doc.addEventListener(
    "input",
    (event) => {
      const target = (event as { target?: { tagName?: string } | null } | null)?.target;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) {
        handle.niwa.setDirty(true);
      }
    },
    true,
  );

  // Capture uncaught runtime errors and promise rejections before author code executes.
  win.addEventListener("error", (event) => {
    const errEvent = event as { message?: unknown; filename?: unknown; lineno?: unknown; colno?: unknown; error?: unknown };
    const msg = typeof errEvent.message === "string" && errEvent.message !== "" ? errEvent.message : undefined;
    const source = typeof errEvent.filename === "string" && errEvent.filename !== "" ? errEvent.filename : undefined;
    const line = typeof errEvent.lineno === "number" && errEvent.lineno >= 0 ? errEvent.lineno : undefined;
    const col = typeof errEvent.colno === "number" && errEvent.colno >= 0 ? errEvent.colno : undefined;
    const stack = errEvent.error instanceof Error && typeof errEvent.error.stack === "string" ? errEvent.error.stack : undefined;
    handle.reportRuntimeError("error", errEvent.error ?? msg ?? "Script error", msg, stack, source, line, col);
  });

  win.addEventListener("unhandledrejection", (event) => {
    const rejEvent = event as { reason?: unknown };
    handle.reportRuntimeError("unhandledrejection", rejEvent.reason);
  });

  // One-time MessagePort handshake with trusted parent.
  let bound = false;
  const onMessage = (event: unknown): void => {
    if (bound) return;
    const msgEvent = event as { source?: unknown; data?: unknown; ports?: readonly MessagePortLike[] };
    if (msgEvent.source !== win.parent) return;
    const data = msgEvent.data as { type?: unknown; v?: unknown; nonce?: unknown } | null;
    if (
      data === null ||
      typeof data !== "object" ||
      data.type !== "niwa:port" ||
      data.v !== APP_PORT_PROTOCOL_VERSION ||
      typeof data.nonce !== "string" ||
      nonce === "" ||
      data.nonce !== nonce
    ) {
      return;
    }
    const port = msgEvent.ports?.[0];
    if (port === undefined) return;
    bound = true;
    win.removeEventListener("message", onMessage);
    handle.attachPort(port);
  };
  win.addEventListener("message", onMessage);

  win.addEventListener(
    "pagehide",
    () => {
      handle.destroy("page navigated away");
    },
    { once: true },
  );

  if (win.parent && win.parent !== (win as unknown) && nonce !== "") {
    win.parent.postMessage({ type: "niwa:app-init", v: APP_PORT_PROTOCOL_VERSION, nonce }, "*");
  }
}
