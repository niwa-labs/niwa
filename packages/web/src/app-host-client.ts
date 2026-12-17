/**
 * app-host-client.ts — trusted parent wrapper runtime served at `/assets/niwa-app-host.js`
 * for the standalone Sandboxed App Host Page (`/a/<id>/` & `/a/<id>/<digest>/`).
 *
 * Pure browser TypeScript (zero Node/Bun imports) written without requiring `"dom"` lib
 * in root server `tsconfig.json`. Compiled once via `Bun.build`.
 */

import type { ThemeInfo } from "@niwa-labs/surface/contract";

interface HostConfig {
  readonly appId: string;
  readonly digest: string;
  readonly generation: number;
  readonly readOnly: boolean;
  readonly previousVersion?: string;
  readonly viewSessionId: string;
  readonly nonce: string;
  readonly subpath: string;
  readonly embedded: boolean;
  readonly canFiles: boolean;
  readonly canSessions: boolean;
  readonly compactChrome?: boolean;
  readonly basePath?: string;
}

interface DomElementLike {
  textContent: string | null;
  hidden: boolean;
  disabled?: boolean;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  readonly classList?: { contains(token: string): boolean };
  remove(): void;
  readonly contentWindow?: { postMessage(message: unknown, targetOrigin: string, transfer?: unknown[]): void } | null;
}

interface EventSourceLike {
  onopen: (() => void) | null;
  onerror: (() => void) | null;
  addEventListener(type: string, listener: (event: { readonly data: string }) => void): void;
  close(): void;
}

interface PortLike {
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  postMessage(message: unknown, transfer?: unknown[]): void;
  start?(): void;
  close(): void;
}

interface BrowserEnv {
  readonly window?: {
    readonly localStorage?: { getItem(key: string): string | null };
    readonly parent?: { readonly document?: {readonly documentElement: DomElementLike}; postMessage(message: unknown, targetOrigin: string): void } | null;
    readonly location: { readonly origin: string; readonly search: string; readonly hash: string; replace(url: string): void; assign(url: string): void };
    addEventListener(type: string, listener: (event: unknown) => void, opts?: { once?: boolean }): void;
    matchMedia?(query: string): { readonly matches: boolean; addEventListener?(type: string, fn: () => void): void };
  };
  readonly document?: {
    readonly readyState: string;
    title: string;
    readonly documentElement: DomElementLike;
    getElementById(id: string): DomElementLike | null;
    addEventListener(type: string, listener: () => void, opts?: { once?: boolean }): void;
  };
  readonly MutationObserver?: new (fn:()=>void)=>{observe(root:DomElementLike,options:{attributes:boolean;attributeFilter:string[]}):void;disconnect():void};
  readonly sessionStorage?: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  };
  readonly navigator?: {
    sendBeacon?(url: string, data: Blob): boolean;
    readonly clipboard?: { writeText(text: string): Promise<void> };
  };
  readonly EventSource?: new (url: string) => EventSourceLike;
  readonly MessageChannel?: new () => { readonly port1: PortLike; readonly port2: PortLike };
}

const PROTOCOL_VERSION = 1;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const CRASH_STARTUP_WINDOW_MS = 5_000;
const CRASH_HISTORY_WINDOW_MS = 30_000;
const CRASH_LOOP_LIMIT = 3;

function env(): BrowserEnv {
  return globalThis as unknown as BrowserEnv;
}

// Cockpit owns this preference. An embedded wrapper can inherit a live
// theme even when the browser blocks storage. Never write the preference.
export function appTheme(parent: Pick<DomElementLike, "getAttribute" | "classList"> | undefined, preference: string | null, personal: boolean, dark: boolean): ThemeInfo {
  const attr = parent?.getAttribute("data-theme");
  if (attr === "light" || attr === "dark") return { mode: attr, resolved: attr };
  if (parent?.classList?.contains("dark")) return { mode: "dark", resolved: "dark" };
  if (parent?.classList?.contains("light")) return { mode: "light", resolved: "light" };
  if (preference === "light" || preference === "dark") return { mode: preference, resolved: preference };
  if (personal && preference !== "system") return { mode: "dark", resolved: "dark" };
  return { mode: "system", resolved: dark ? "dark" : "light" };
}

function isSafeFilename(name: unknown): name is string {
  if (typeof name !== "string" || name.length === 0 || name.length > 255) return false;
  if (name === "." || name === ".." || name.startsWith(".")) return false;
  return !/[/\\\x00-\x1f\x7f]/.test(name);
}

function loadCrashHistory(appId: string, now: number): number[] {
  try {
    const raw = env().sessionStorage?.getItem(`niwa:app-crashes:${appId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((ts): ts is number => typeof ts === "number" && now - ts <= CRASH_HISTORY_WINDOW_MS);
  } catch {
    return [];
  }
}

function saveCrashHistory(appId: string, stamps: number[]): void {
  try {
    env().sessionStorage?.setItem(`niwa:app-crashes:${appId}`, JSON.stringify(stamps));
  } catch {
    // Ignore storage unavailability.
  }
}

function clearCrashHistory(appId: string): void {
  try {
    env().sessionStorage?.removeItem(`niwa:app-crashes:${appId}`);
  } catch {
    // Ignore storage unavailability.
  }
}

function boot(): void {
  const { window: rawWin, document: doc, navigator: nav, EventSource: ES, MessageChannel: MC } = env();
  if (!rawWin || !doc || !MC) return;
  const win = rawWin;

  const cfgEl = doc.getElementById("niwa-host-config");
  const rawIframe = doc.getElementById("niwa-app-sandbox");
  if (!cfgEl || !rawIframe) return;
  const iframe = rawIframe;

  let config: HostConfig;
  try {
    config = JSON.parse(cfgEl.textContent ?? "") as HostConfig;
  } catch {
    return;
  }

  const base = (config.basePath ?? "").replace(/\/+$/, "");

  const draftBanner = doc.getElementById("niwa-draft-banner");
  const crashBanner = doc.getElementById("niwa-crash-banner");
  const discussPanel = doc.getElementById("niwa-discuss-panel");
  const discussText = doc.getElementById("niwa-discuss-text");
  const draftSaveBtn = doc.getElementById("niwa-draft-save-btn");
  const draftDiscardBtn = doc.getElementById("niwa-draft-discard-btn");
  const rollbackBtn = doc.getElementById("niwa-rollback-btn");
  const retryBtn = doc.getElementById("niwa-retry-btn");
  const reloadBtn = doc.getElementById("niwa-reload-btn");
  const discussCloseBtn = doc.getElementById("niwa-discuss-close-btn");
  const discussCopyBtn = doc.getElementById("niwa-discuss-copy-btn");

  const mountedAt = Date.now();
  let port1: PortLike | null = null;
  let bound = false;
  let parentRoot: DomElementLike | undefined;
  try {
    if (config.embedded && win.parent && win.parent !== (win as unknown)) parentRoot = win.parent.document?.documentElement;
  } catch { /* Cross-origin parents cannot lend a theme. */ }
  const personal = Boolean(config.compactChrome) || /^(?:initiative-(?:attention|assigned|results|apps|rin)|development)$/.test(config.appId);
  const media = win.matchMedia?.("(prefers-color-scheme: dark)");
  function detectTheme(): ThemeInfo {
    let saved: string | null = null;
    try { saved = env().window?.localStorage?.getItem("niwa.cockpit.theme") ?? null; } catch { /* Storage is optional. */ }
    const theme = appTheme(parentRoot, saved, personal, media?.matches ?? false);
    env().document?.documentElement.setAttribute("data-theme", theme.resolved);
    return theme;
  }
  const Observer = env().MutationObserver;
  const themeObserver = parentRoot && Observer ? new Observer(syncTheme) : undefined;
  if (parentRoot) themeObserver?.observe(parentRoot, { attributes:true, attributeFilter:["data-theme","class"] });
  detectTheme();
  let destroyed = false;
  let dirty = false;
  let crashLoopTripped = false;
  let pendingReloadDigest: string | null = null;
  let currentInternalPath = config.subpath;
  let eventSource: EventSourceLike | null = null;
  let accessTimer: ReturnType<typeof setTimeout> | undefined;
  let checkingAccess = false;
  const sessionStreams = new Map<string, EventSourceLike>();
  const topicSubscriptions = new Map<string, string>();
  const draftResolvers = new Map<string, (draft: string | undefined) => void>();

  function postPort(frame: Record<string, unknown>, transfer?: unknown[]): void {
    if (destroyed || port1 === null) return;
    try {
      if (transfer && transfer.length > 0) port1.postMessage(frame, transfer);
      else port1.postMessage(frame);
    } catch {
      teardown("message port closed");
    }
  }

  function closeSessionServerSide(): void {
    const payload = JSON.stringify({ session: config.viewSessionId });
    try {
      if (typeof nav?.sendBeacon === "function") {
        nav.sendBeacon(`${base}/api/app-broker/close`, new Blob([payload], { type: "application/json" }));
        return;
      }
    } catch {
      // Fall back to fetch below.
    }
    void fetch(`${base}/api/app-broker/close`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: payload,
    }).catch(() => undefined);
  }

  function teardown(reason = "closed"): void {
    if (destroyed) return;
    destroyed = true;
    clearTimeout(accessTimer);
    themeObserver?.disconnect();
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    for (const es of sessionStreams.values()) es.close();
    sessionStreams.clear();
    topicSubscriptions.clear();
    for (const resolve of draftResolvers.values()) resolve(undefined);
    draftResolvers.clear();
    if (port1 !== null) {
      try {
        port1.postMessage({ v: PROTOCOL_VERSION, kind: "revoked", reason });
        port1.onmessage = null;
        port1.close();
      } catch {
        // Ignore close errors.
      }
      port1 = null;
    }
    closeSessionServerSide();
  }

  function revokeView(): void {
    teardown("app access changed");
    iframe.remove();
    cfgEl?.remove();
    doc!.title = "Niwa Apps";
    for (const id of ["niwa-app-host-bar", "niwa-discuss-panel", "niwa-draft-banner", "niwa-crash-banner"]) {
      doc!.getElementById(id)?.remove();
    }
    const banner = doc!.getElementById("niwa-revoked-banner");
    if (banner) banner.hidden = false;
    if (config.embedded && win.parent && win.parent !== (win as unknown)) {
      win.parent.postMessage({ type: "niwa:app-revoked" }, win.location.origin);
    }
  }

  async function verifyAccess(): Promise<void> {
    if (destroyed || checkingAccess) return;
    checkingAccess = true;
    clearTimeout(accessTimer);
    try {
      const session = encodeURIComponent(config.viewSessionId);
      const response = await fetch(`${base}/api/app-broker/verify?session=${session}`, {
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
      });
      if (response.status !== 204) revokeView();
    } catch {
      revokeView();
    } finally {
      checkingAccess = false;
      if (!destroyed) accessTimer = setTimeout(verifyAccess, 3_000);
    }
  }

  function tripCrashLoop(): void {
    if (crashLoopTripped) return;
    crashLoopTripped = true;
    teardown("crash-loop protection triggered");
    iframe.setAttribute("srcdoc", "<!doctype html><html><body></body></html>");
    if (crashBanner) crashBanner.hidden = false;
  }

  function recordStartupCrash(): void {
    if (Date.now() - mountedAt > CRASH_STARTUP_WINDOW_MS) return;
    const now = Date.now();
    const stamps = loadCrashHistory(config.appId, now);
    stamps.push(now);
    saveCrashHistory(config.appId, stamps);
    if (stamps.length >= CRASH_LOOP_LIMIT) {
      tripCrashLoop();
    }
  }

  function reloadToActive(): void {
    if (crashLoopTripped) return;
    teardown("reloading to updated app release");
    const cleanSub = currentInternalPath.replace(/^\/+/, "");
    const params = new URLSearchParams(win.location.search);
    const qs = params.toString();
    const nextUrl = `${base}/a/${encodeURIComponent(config.appId)}/${cleanSub}${qs ? `?${qs}` : ""}${win.location.hash}`;
    win.location.replace(nextUrl);
  }

  function requestDraftSave(): Promise<string | undefined> {
    if (destroyed || port1 === null) return Promise.resolve(undefined);
    const id = `d_${Math.random().toString(36).slice(2, 10)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        draftResolvers.delete(id);
        resolve(undefined);
      }, 1_500);
      draftResolvers.set(id, (draft) => {
        clearTimeout(timer);
        resolve(draft);
      });
      postPort({ v: PROTOCOL_VERSION, kind: "save-draft", id });
    });
  }

  async function callBrokerRpc(
    op: string,
    args: unknown,
  ): Promise<{ ok: true; value: unknown } | { ok: false; error: { code: string; message: string; details?: unknown } }> {
    const response = await fetch(`${base}/api/app-broker/rpc`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session: config.viewSessionId, op, args }),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      return {
        ok: false,
        error: {
          code: response.status === 401 || response.status === 403 ? "denied" : response.status === 409 ? "conflict" : "unavailable",
          message: text || `HTTP ${String(response.status)}`,
        },
      };
    }
    return (await response.json()) as { ok: true; value: unknown } | { ok: false; error: { code: string; message: string; details?: unknown } };
  }

  async function handleFileOp(
    op: string,
    args: Record<string, unknown>,
  ): Promise<{ ok: true; value: unknown } | { ok: false; error: { code: string; message: string } }> {
    if (!config.canFiles) return { ok: false, error: { code: "denied", message: "app does not have file permission" } };
    const filesBase = `${base}/api/apps/${encodeURIComponent(config.appId)}/files`;
    if (op === "files.list") {
      const res = await fetch(filesBase, { credentials: "same-origin" });
      if (!res.ok) return { ok: false, error: { code: "unavailable", message: await res.text() } };
      const body = (await res.json()) as { files?: unknown[] };
      return { ok: true, value: { items: Array.isArray(body.files) ? body.files : [] } };
    }
    const name = args.name;
    if (!isSafeFilename(name)) return { ok: false, error: { code: "invalid", message: "invalid filename" } };

    if (op === "files.read") {
      const res = await fetch(`${filesBase}/${encodeURIComponent(name)}`, { credentials: "same-origin" });
      if (res.status === 404) return { ok: false, error: { code: "not_found", message: "file not found" } };
      if (!res.ok) return { ok: false, error: { code: "unavailable", message: await res.text() } };
      const buf = new Uint8Array(await res.arrayBuffer());
      return {
        ok: true,
        value: {
          data: buf,
          contentType: res.headers.get("content-type") ?? "application/octet-stream",
          size: buf.byteLength,
        },
      };
    }

    if (config.readOnly || pendingReloadDigest !== null) {
      return { ok: false, error: { code: "denied", message: "file mutations are blocked in read-only or stale view" } };
    }

    if (op === "files.upload") {
      const raw = args.bytes;
      const bytes = raw instanceof Uint8Array ? raw : raw instanceof ArrayBuffer ? new Uint8Array(raw) : null;
      if (bytes === null) return { ok: false, error: { code: "invalid", message: "files.upload requires binary bytes" } };
      if (bytes.byteLength > MAX_FILE_BYTES) {
        return { ok: false, error: { code: "invalid", message: "file exceeds 25 MiB limit" } };
      }
      const res = await fetch(`${filesBase}?name=${encodeURIComponent(name)}`, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "x-filename": name,
          ...(typeof args.contentType === "string" ? { "content-type": args.contentType } : {}),
        },
        body: new Blob([bytes.slice().buffer]),
      });
      if (!res.ok) return { ok: false, error: { code: res.status === 413 ? "invalid" : "unavailable", message: await res.text() } };
      return { ok: true, value: await res.json() };
    }

    if (op === "files.delete") {
      const res = await fetch(`${filesBase}/${encodeURIComponent(name)}`, {
        method: "DELETE",
        credentials: "same-origin",
      });
      if (!res.ok) return { ok: false, error: { code: "unavailable", message: await res.text() } };
      return { ok: true, value: await res.json() };
    }

    return { ok: false, error: { code: "unsupported", message: `unsupported file op "${op}"` } };
  }

  function openSessionStream(subId: string, sessionId: string): void {
    if (!config.canSessions || !ES) return;
    const es = new ES(`${base}/api/sessions/${encodeURIComponent(sessionId)}/stream`);
    sessionStreams.set(subId, es);
    es.addEventListener("record", (ev) => {
      try {
        postPort({ v: PROTOCOL_VERSION, kind: "event", subId, event: { kind: "record", record: JSON.parse(ev.data) } });
      } catch {
        // Ignore malformed event.
      }
    });
    es.addEventListener("frame", (ev) => {
      try {
        postPort({ v: PROTOCOL_VERSION, kind: "event", subId, event: { kind: "frame", ...(JSON.parse(ev.data) as object) } });
      } catch {
        // Ignore malformed frame.
      }
    });
    es.onerror = () => {
      postPort({ v: PROTOCOL_VERSION, kind: "event", subId, event: { kind: "gap", at: Date.now() } });
    };
  }

  async function handlePortRequest(id: string, op: string, rawArgs: unknown): Promise<void> {
    const args = rawArgs !== null && typeof rawArgs === "object" ? (rawArgs as Record<string, unknown>) : {};

    if (op.startsWith("files.")) {
      const result = await handleFileOp(op, args);
      if (result.ok && op === "files.read" && result.value && typeof result.value === "object" && "data" in result.value) {
        const bytes = (result.value as { data: Uint8Array }).data;
        postPort({ v: PROTOCOL_VERSION, kind: "res", id, ok: true, value: result.value }, [bytes.buffer]);
      } else if (result.ok) {
        postPort({ v: PROTOCOL_VERSION, kind: "res", id, ok: true, value: result.value });
      } else {
        postPort({ v: PROTOCOL_VERSION, kind: "res", id, ok: false, error: result.error });
      }
      return;
    }

    if (op === "sub.open") {
      const subId = typeof args.subId === "string" ? args.subId : "";
      const topic = typeof args.topic === "string" ? args.topic : "";
      if (subId === "" || topic === "") {
        postPort({ v: PROTOCOL_VERSION, kind: "res", id, ok: false, error: { code: "invalid", message: "sub.open requires subId and topic" } });
        return;
      }
      if (topic.startsWith("state:")) {
        topicSubscriptions.set(subId, topic);
        postPort({ v: PROTOCOL_VERSION, kind: "res", id, ok: true, value: { subscribed: true } });
        return;
      }
      if (topic.startsWith("session:")) {
        if (!config.canSessions) {
          postPort({ v: PROTOCOL_VERSION, kind: "res", id, ok: false, error: { code: "denied", message: "app lacks sessions permission" } });
          return;
        }
        topicSubscriptions.set(subId, topic);
        openSessionStream(subId, topic.slice("session:".length));
        postPort({ v: PROTOCOL_VERSION, kind: "res", id, ok: true, value: { subscribed: true } });
        return;
      }
      postPort({ v: PROTOCOL_VERSION, kind: "res", id, ok: false, error: { code: "denied", message: `topic "${topic}" is not permitted` } });
      return;
    }

    if (op === "sub.close") {
      const subId = typeof args.subId === "string" ? args.subId : "";
      topicSubscriptions.delete(subId);
      const es = sessionStreams.get(subId);
      if (es) {
        es.close();
        sessionStreams.delete(subId);
      }
      postPort({ v: PROTOCOL_VERSION, kind: "res", id, ok: true, value: { closed: true } });
      return;
    }

    if (op === "report") {
      recordStartupCrash();
    }

    const res = await callBrokerRpc(op, args);
    if (!res.ok) {
      postPort({ v: PROTOCOL_VERSION, kind: "res", id, ok: false, error: res.error });
      return;
    }

    if (op === "requests.review" && res.value && typeof res.value === "object") {
      const target = (res.value as { target?: string }).target;
      if (target) {
        if (config.embedded && win.parent && win.parent !== (win as unknown)) {
          win.parent.postMessage({ type: "niwa:app-navigate", target }, win.location.origin);
        } else {
          win.location.assign(`${base}/?target=${encodeURIComponent(target)}`);
        }
      }
      postPort({ v: PROTOCOL_VERSION, kind: "res", id, ok: true, value: undefined });
      return;
    }

    if (op === "ui.navigate" && res.value && typeof res.value === "object") {
      const navResult = res.value as { kind?: string; target?: string; path?: string };
      if (navResult.kind === "internalPath" && typeof navResult.path === "string") {
        currentInternalPath = navResult.path;
        if (config.embedded && win.parent && win.parent !== (win as unknown)) {
          win.parent.postMessage({ type: "niwa:app-path", appId: config.appId, path: navResult.path }, win.location.origin);
        }
      } else if (navResult.kind === "navigate" && typeof navResult.target === "string") {
        if (config.embedded && win.parent && win.parent !== (win as unknown)) {
          win.parent.postMessage({ type: "niwa:app-navigate", target: navResult.target }, win.location.origin);
        } else {
          win.location.assign(`${base}/?target=${encodeURIComponent(navResult.target)}`);
        }
      }
      postPort({ v: PROTOCOL_VERSION, kind: "res", id, ok: true, value: undefined });
      return;
    }

    if (op === "ui.discuss" && res.value && typeof res.value === "object") {
      const draft = (res.value as { draft?: unknown }).draft;
      if (config.embedded && win.parent && win.parent !== (win as unknown)) {
        win.parent.postMessage({ type: "niwa:app-discuss", appId: config.appId, draft }, win.location.origin);
      } else if (discussPanel && discussText) {
        discussText.textContent = JSON.stringify(draft, null, 2);
        discussPanel.hidden = false;
      }
      postPort({ v: PROTOCOL_VERSION, kind: "res", id, ok: true, value: undefined });
      return;
    }

    postPort({ v: PROTOCOL_VERSION, kind: "res", id, ok: true, value: res.value });
  }

  // Strict one-time MessagePort handshake checking EXACT contentWindow + one-time nonce.
  win.addEventListener("message", (rawEvent) => {
    if (destroyed || bound) return;
    const event = rawEvent as { source?: unknown; data?: unknown };
    if (event.source !== iframe.contentWindow) return;
    const data = event.data as { type?: unknown; v?: unknown; nonce?: unknown } | null;
    if (
      data === null ||
      typeof data !== "object" ||
      data.type !== "niwa:app-init" ||
      data.v !== PROTOCOL_VERSION ||
      data.nonce !== config.nonce
    ) {
      return;
    }
    bound = true;
    const channel = new MC();
    port1 = channel.port1;
    port1.onmessage = (portEvent) => {
      if (destroyed) return;
      const msg = portEvent.data as {
        v?: unknown;
        kind?: unknown;
        id?: unknown;
        op?: unknown;
        args?: unknown;
        dirty?: unknown;
        draft?: unknown;
      } | null;
      if (msg === null || typeof msg !== "object" || msg.v !== PROTOCOL_VERSION) return;
      if (msg.kind === "dirty") {
        dirty = Boolean(msg.dirty);
        return;
      }
      if (msg.kind === "save-draft-reply" && typeof msg.id === "string") {
        const resolve = draftResolvers.get(msg.id);
        if (resolve) {
          draftResolvers.delete(msg.id);
          resolve(typeof msg.draft === "string" ? msg.draft : undefined);
        }
        return;
      }
      if (msg.kind === "req" && typeof msg.id === "string" && typeof msg.op === "string") {
        void handlePortRequest(msg.id, msg.op, msg.args);
      }
    };
    port1.start?.();
    iframe.contentWindow!.postMessage({ type: "niwa:port", v: PROTOCOL_VERSION, nonce: config.nonce }, "*", [channel.port2]);
    postPort({ v: PROTOCOL_VERSION, kind: "theme", theme: detectTheme() });
  });

  // The child posts its one-time hello as soon as the bootstrap runs.
  const frameUrl = iframe.getAttribute("data-frame-url");
  if (frameUrl) iframe.setAttribute("src", frameUrl);

  let sseOpenedOnce = false;
  function connectBrokerEvents(): void {
    if (destroyed || !ES) return;
    eventSource = new ES(`${base}/api/app-broker/events?session=${encodeURIComponent(config.viewSessionId)}`);
    eventSource.onopen = () => {
      if (sseOpenedOnce && !config.readOnly && !crashLoopTripped) {
        void callBrokerRpc("_checkHead", {}).then((res) => {
          if (res.ok && res.value && typeof res.value === "object" && (res.value as { stale?: boolean }).stale === true) {
            onNewVersionAvailable(String((res.value as { digest?: string }).digest ?? ""));
          }
        });
      }
      sseOpenedOnce = true;
    };
    eventSource.addEventListener("state", (ev) => {
      try {
        const notice = JSON.parse(ev.data) as { key?: string; topic?: string };
        const key = notice.key ?? "";
        for (const [subId, topic] of topicSubscriptions) {
          if (!topic.startsWith("state:")) continue;
          const filter = topic.slice("state:".length);
          if (filter === "" || filter === "*" || key === filter || key.startsWith(filter)) {
            postPort({ v: PROTOCOL_VERSION, kind: "event", subId, event: notice });
          }
        }
      } catch {
        // Ignore malformed state event.
      }
    });
    eventSource.addEventListener("version", (ev) => {
      if (config.readOnly || crashLoopTripped) return;
      try {
        const data = JSON.parse(ev.data) as { digest?: string };
        if (data.digest && data.digest !== config.digest) {
          onNewVersionAvailable(data.digest);
        }
      } catch {
        // Ignore malformed version event.
      }
    });
    eventSource.addEventListener("revoked", revokeView);
  }

  function onNewVersionAvailable(nextDigest: string): void {
    if (config.readOnly || crashLoopTripped) return;
    pendingReloadDigest = nextDigest;
    if (!dirty) {
      reloadToActive();
      return;
    }
    if (draftBanner) draftBanner.hidden = false;
  }

  connectBrokerEvents();
  void verifyAccess();
  win.addEventListener("focus", () => void verifyAccess());
  win.addEventListener("pageshow", (event) => {
    if ((event as { persisted?: boolean }).persisted) revokeView();
  });
  doc.addEventListener("visibilitychange", () => void verifyAccess());

  function syncTheme() {
    if (!destroyed) postPort({ v: PROTOCOL_VERSION, kind: "theme", theme: detectTheme() });
  }
  media?.addEventListener?.("change", syncTheme);
  win.addEventListener("storage", syncTheme);

  reloadBtn?.addEventListener("click", () => {
    clearCrashHistory(config.appId);
    reloadToActive();
  });

  draftSaveBtn?.addEventListener("click", () => {
    void requestDraftSave().then((draft) => {
      if (draft !== undefined) {
        try {
          env().sessionStorage?.setItem(`niwa:draft:${config.appId}`, draft);
        } catch {
          // Ignore storage error.
        }
      }
      dirty = false;
      reloadToActive();
    });
  });

  draftDiscardBtn?.addEventListener("click", () => {
    dirty = false;
    reloadToActive();
  });

  retryBtn?.addEventListener("click", () => {
    clearCrashHistory(config.appId);
    crashLoopTripped = false;
    reloadToActive();
  });

  rollbackBtn?.addEventListener("click", () => {
    if (!config.previousVersion) return;
    rollbackBtn.disabled = true;
    void fetch(`${base}/api/call`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "app.activate",
        input: { id: config.appId, version: config.previousVersion },
      }),
    })
      .then((res) => {
        if (res.ok) {
          clearCrashHistory(config.appId);
          crashLoopTripped = false;
          reloadToActive();
        } else {
          rollbackBtn.disabled = false;
        }
      })
      .catch(() => {
        rollbackBtn.disabled = false;
      });
  });

  discussCloseBtn?.addEventListener("click", () => {
    if (discussPanel) discussPanel.hidden = true;
  });

  discussCopyBtn?.addEventListener("click", () => {
    if (discussText?.textContent) {
      void nav?.clipboard?.writeText(discussText.textContent).catch(() => undefined);
    }
  });

  win.addEventListener("pagehide", () => teardown("page navigated away"), { once: true });
  win.addEventListener("beforeunload", () => teardown("page unloaded"), { once: true });
}

const doc = env().document;
if (doc) {
  if (doc.readyState === "loading") {
    doc.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
}
