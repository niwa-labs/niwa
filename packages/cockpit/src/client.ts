import {
  canonical,
  type NiwaClient,
  type ThemeInfo,
  type ChangeNotice,
  type PageResult,
  type ViewerSummary,
  type Target,
  type DiscussDraftInput,
} from "@niwa-labs/ui";
import type { NiwaClientCallOptions, SurfaceCatalogOutput } from "@niwa-labs/surface/contract";
import { readPreference, savePreference } from "./preferences.ts";

type Listener = (n: ChangeNotice) => void;
export type TransportOptions = { fetch?: typeof fetch; base?: string; events?: (url: string) => EventSource };

export function normalizeBasePath(raw?: string | null): string {
  if (!raw) return "";
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, "");
  return trimmed === "" ? "" : `/${trimmed}`;
}

export function readBasePath(doc: Document | null | undefined = typeof document !== "undefined" ? document : undefined): string {
  const content = doc?.querySelector('meta[name="niwa-base"]')?.getAttribute("content");
  return normalizeBasePath(content);
}

export function createWebClient(options: TransportOptions = {}) {
  const rawBase = options.base?.trim() ?? "";
  const base = /^https?:\/\//i.test(rawBase) ? rawBase.replace(/\/+$/, "") : normalizeBasePath(rawBase);
  const request = options.fetch ?? fetch;
  let rebind = () => {};
  const listeners = new Map<string, Set<Listener>>();
  const themes = new Set<(t: ThemeInfo) => void>();
  const dialogs = new Set<(d: DiscussDraftInput) => void>();
  const routes = new Set<(t: Target) => void>();
  const revoked = new Set<() => void>();
  const streams = new Set<EventSource>();
  let closed = false;
  type Status = "connecting" | "live" | "reconnecting" | "offline";
  let status: Status = options.events || typeof EventSource !== "undefined" ? "connecting" : "offline";
  const observers = new Set<() => void>();
  const connection = {
    snapshot: () => status,
    subscribe(fn: () => void) {
      observers.add(fn);
      return () => {
        observers.delete(fn);
      };
    },
  };
  function update(next: Status) {
    if (status === next || (closed && next !== "offline")) return;
    status = next;
    observers.forEach((fn) => fn());
  }
  let theme: ThemeInfo = {
    mode: readPreference("theme") === "light" ? "light" : "dark",
    resolved: readPreference("theme") === "light" ? "light" : "dark",
  };
  let staleTimer: ReturnType<typeof setTimeout> | undefined;
  function stop() {
    clearTimeout(staleTimer);
    closed = true;
    update("offline");
    for (const stream of streams) stream.close();
    streams.clear();
  }
  function revoke() {
    if (closed) return;
    stop();
    const notice = { topic: "*", at: Date.now(), revoked: true };
    for (const list of listeners.values()) for (const fn of list) fn(notice);
    for (const fn of revoked) fn();
  }
  const denied = () => Object.assign(Error("Доступ отозван. Войдите заново."), { code: "denied" });
  async function get<T>(path: string, init?: RequestInit): Promise<T> {
    if (closed) throw denied();
    const response = await request(base + path, { cache: "no-store", signal: AbortSignal.timeout(20000), ...init });
    if (response.status === 401) revoke();
    if (closed) throw denied();
    if (!response.ok) {
      const raw = await response.text();
      let message = raw;
      try {
        const body = JSON.parse(raw);
        message = body.message ?? body.error?.message ?? body.error ?? raw;
      } catch {}
      const code =
        ({ 400: "invalid", 403: "denied", 404: "not_found", 409: "conflict" } as Record<number, string>)[
          response.status
        ] ?? "unavailable";
      throw Object.assign(Error(message || response.statusText), { code, status: response.status });
    }
    const data = await response.json();
    if (closed) throw denied();
    return data as T;
  }
  async function call<O = unknown, I = Record<string, unknown>>(
    action: string,
    input?: I,
    opts?: NiwaClientCallOptions,
  ): Promise<O> {
    const body =
      opts?.operationId && ["session.start", "session.send"].includes(action)
        ? { ...input, operation: opts.operationId }
        : (input ?? {});
    return get<O>("/api/call", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(opts?.operationId && { "Idempotency-Key": opts.operationId }),
      },
      body: JSON.stringify({ action, input: body }),
      ...(opts?.signal && { signal: opts.signal }),
    });
  }
  function on(topic: string, fn: Listener) {
    if (!listeners.has(topic) && listeners.size >= 32) throw Error("Лимит подписок · 32");
    const list = listeners.get(topic) ?? new Set<Listener>();
    listeners.set(topic, list);
    list.add(fn);
    rebind();
    return () => {
      list.delete(fn);
      if (!list.size) {
        listeners.delete(topic);
        rebind();
      }
    };
  }
  function emit(n: ChangeNotice) {
    if (n.revoked) return revoke();
    // The scoped stream deliberately omits source IDs. Refresh the mounted
    // queries once per burst, including plugin listeners such as workflow.*.
    if (n.topic === "surface.stale" && !n.keys?.length) {
      if (!staleTimer) staleTimer = setTimeout(() => {
        staleTimer = undefined;
        if (!closed) emit({ topic: "*", reset: true, at: Date.now() });
      }, 100);
      return;
    }
    for (const [key, list] of listeners)
      if (
        n.reset ||
        key === "surface" ||
        key === n.topic ||
        n.keys?.includes(key) ||
        (!n.keys?.length && n.topic.startsWith("surface.live:"))
      )
        for (const fn of list) fn(n);
  }
  const events =
    options.events ?? (typeof EventSource !== "undefined" ? (url: string) => new EventSource(url) : undefined);
  function stream(path: string) {
    const source = events!(base + path);
    streams.add(source);
    return source;
  }
  async function listen() {
    if (!events || closed) return;
    await new Promise<void>((resolve) => {
      let active: EventSource | undefined, pending: EventSource | undefined;
      let topics = "",
        scheduled = false;
      const timer = setTimeout(() => resolve(), 1500);
      function reset() {
        clearTimeout(timer);
        resolve();
        if (!closed) emit({ topic: "*", reset: true, at: Date.now() });
      }
      function discard(source?: EventSource) {
        source?.close();
        if (source) streams.delete(source);
      }
      function subscribe(query: string) {
        discard(pending);
        const source = stream("/api/live" + (query ? "?topics=" + encodeURIComponent(query) : ""));
        pending = source;
        source.addEventListener("ready", () => {
          if (closed || (pending !== source && active !== source)) return;
          update("live");
          if (pending === source) {
            discard(active);
            active = source;
            pending = undefined;
          }
          reset();
        });
        source.addEventListener("revoked", () => {
          revoke();
          resolve();
        });
        source.addEventListener("reset", reset);
        source.addEventListener("live", (event) => {
          try {
            emit(JSON.parse((event as MessageEvent).data));
          } catch {
            reset();
          }
        });
        source.onerror = () => {
          if (closed) return;
          if (source === active) {
            update("reconnecting");
            return; // EventSource retries and sends a fresh ready frame.
          }
          if (source !== pending) return;
          if (active) return; // Keep the previous subscription until its replacement is ready.
          update("reconnecting");
          discard(source);
          pending = undefined;
          rebind = () => {};
          const journal = stream("/api/events?after=" + last);
          let delay: ReturnType<typeof setTimeout> | undefined;
          journal.onmessage = () => {
            if (!delay)
              delay = setTimeout(() => {
                delay = undefined;
                if (!closed) reset();
              }, 100);
          };
          journal.onopen = () => {
            update("live");
            reset();
          };
          journal.onerror = () => update("reconnecting");
          reset();
        };
      }
      rebind = () => {
        if (scheduled || closed) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          const next = [...listeners.keys()]
            .filter((k) => k !== "surface" && /^[^,\s]{1,128}$/.test(k))
            .sort()
            .join(",");
          if (!closed && next !== topics) {
            topics = next;
            subscribe(next);
          }
        });
      };
      subscribe("");
    });
  }
  let last = 0;
  async function history(after?: number) {
    if (after === undefined) {
      const info = await get<{ seq: number }>("/api/info");
      after = Math.max(0, info.seq - 500);
    }
    const rows: JournalRecord[] = [];
    for (;;) {
      const page: JournalRecord[] | { records: JournalRecord[]; next?: number } =
        await get("/api/history?after=" + after);
      const records: JournalRecord[] = Array.isArray(page) ? page : page.records;
      if (!Array.isArray(records)) throw new Error("Сервер вернул некорректную страницу журнала");
      rows.push(...records);
      const next: number | undefined = (Array.isArray(page) ? undefined : page.next) ?? records.at(-1)?.seq;
      if (!next || next <= (after ?? 0) || records.length < 128 || rows.length >= 500) break;
      after = next;
    }
    last = rows.at(-1)?.seq ?? last;
    return rows;
  }
  const unsupported = async (): Promise<never> => {
    throw Object.assign(Error("Доступно только в приложении"), { code: "unsupported" });
  };
  const client: NiwaClient = {
    call,
    on,
    async viewer() {
      const v = await get<ViewerSummary & { owner: boolean; id: string; actions: string[] }>("/api/viewer");
      if (!v.principal?.id && !v.id) throw Error("the server did not say who is looking");
      return {
        ...v,
        principal: v.principal ?? { kind: v.owner ? "owner" : "client", id: v.id },
        isOwner: v.isOwner ?? v.owner,
        audience: v.audience ?? (v.owner ? "owner" : "delegate"),
        capabilities: v.capabilities ?? [],
        allowedActions: v.allowedActions ?? v.actions,
      };
    },
    async read<T>(key: string | Record<string, unknown>, opts = {}) {
      const { action, input, ...rest } = typeof key === "string" ? { action: key, input: {} } : key;
      if (typeof action !== "string") throw Error("Укажите действие чтения");
      const value = await call<PageResult<T> & { entries?: T[]; sessions?: T[]; records?: T[]; next?: string }>(
        action,
        { ...(typeof input === "object" ? input : rest), ...opts },
      );
      return {
        ...value,
        items: value.items ?? value.entries ?? value.sessions ?? value.records ?? [],
        nextCursor: value.nextCursor ?? value.next,
      };
    },
    ui: {
      theme: () => theme,
      onTheme: (fn) => {
        themes.add(fn);
        return () => themes.delete(fn);
      },
      navigate: (to) => routes.forEach((fn) => fn(canonical(to))),
      discuss: (d) => dialogs.forEach((fn) => fn(d)),
    },
    state: { get: unsupported, set: unsupported, list: unsupported, delete: unsupported, on },
    files: { read: unsupported, upload: unsupported, list: unsupported, delete: unsupported },
    workflows: {
      async start(name, input) {
        const { run } = await call<{ run: string }>("workflow.start", { id: name, input });
        return { runId: run };
      },
      inspect: (run) => call("workflow.inspect", { run }),
    },
    sessions: {
      async start(input) {
        const { session } = await call<{ session: string }>("session.start", input);
        return { sessionId: session };
      },
      send: (session, message, opts) => call("session.send", { ...opts, session, message }),
      read: (session, range) => client.read({ action: "session.read", session, mode: "full", ...range }),
      stream(id, fn) {
        if (!events || closed) return () => {};
        const source = stream("/api/sessions/" + encodeURIComponent(id) + "/stream");
        source.onmessage = (e) => fn(JSON.parse(e.data));
        return () => {
          source.close();
          streams.delete(source);
        };
      },
    },
    requests: {
      open: (opts) => client.read({ action: "request.list", status: "open" }, opts),
      async review(id) {
        await client.ui.navigate({ type: "entity", ref: { kind: "request", id } });
      },
    },
    report: unsupported,
  };
  return {
    base,
    get closed() {
      return closed;
    },
    client,
    connection,
    get,
    listen,
    stop,
    history,
    dialogs,
    routes,
    revoked,
    catalogue: () => get<SurfaceCatalogOutput>("/api/catalogue"),
    changeTheme(resolved: ThemeInfo["resolved"]) {
      theme = { mode: resolved, resolved };
      savePreference("theme", resolved);
      themes.forEach((fn) => fn(theme));
    },
  };
}
export type WebClient = ReturnType<typeof createWebClient>;
export type JournalRecord = import("@niwa-labs/core").StoredRecord;
