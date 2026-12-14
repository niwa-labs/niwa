import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  formatTarget,
  parseTarget,
  type ChangeNotice,
  type NiwaClient,
  type NiwaClientCallOptions,
  type PageResult,
  type Target,
  type ThemeInfo,
  type Stamp,
  type SurfaceReadInput,
  type SurfaceReadOutput,
  type GlanceDoc,
} from "@niwa-labs/surface/contract";
import type {
  DefinedScreen,
  DefineScreenOptions,
  NavigationController,
  NiwaProviderProps,
  UseActionResult,
  UseLiveOptions,
  UseLiveResult,
  UseReadOptions,
  UseReadResult,
} from "./types.ts";

export function defineScreen<P extends Record<string, unknown> = Record<string, unknown>>(
  options: DefineScreenOptions<P>,
): DefinedScreen<P> {
  return { ...options, kind: "niwa.screen", layouts: options.layouts ?? ["full", "pane"] };
}
export function stableKey(key: unknown): string {
  return JSON.stringify(key, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, value[k]]),
        )
      : value,
  );
}
type Listener = (notice: ChangeNotice) => void;
export class TopicHub {
  private topics = new Map<string, { off: () => void; list: Set<Listener> }>();
  private resets = new Set<Listener>();
  constructor(private client: NiwaClient) {}
  listen(topic: string, fn: Listener) {
    let entry = this.topics.get(topic);
    if (!entry) {
      if (this.topics.size >= 32) return;
      const list = new Set([fn]);
      const off = this.client.on(topic, (n) => {
        if (n.revoked) this.refresh(n);
        else for (const cb of list) cb(n);
      });
      entry = { off, list };
      this.topics.set(topic, entry);
    }
    entry.list.add(fn);
    return () => {
      entry.list.delete(fn);
      if (!entry.list.size) {
        entry.off();
        this.topics.delete(topic);
      }
    };
  }
  reconcile(fn: Listener) {
    this.resets.add(fn);
    return () => {
      this.resets.delete(fn);
    };
  }
  refresh(n: ChangeNotice = { topic: "*", reset: true, at: Date.now() }) {
    for (const cb of this.resets) cb(n);
    for (const { list } of this.topics.values()) for (const cb of list) cb(n);
  }
}
const fallback: ThemeInfo = { mode: "system", resolved: "dark" };
export const UiContext = createContext<{
  client: NiwaClient;
  theme: ThemeInfo;
  hub: TopicHub;
  nav: NavigationController;
} | null>(null);
export function canonical(to: Target | string) {
  return parseTarget(typeof to === "string" ? to : formatTarget(to));
}
export function NiwaProvider({ client, initialTheme, children, navigation }: NiwaProviderProps) {
  const [theme, setTheme] = useState(initialTheme ?? client.ui.theme?.() ?? fallback);
  const [current, select] = useState<Target | null>(null);
  const hub = useMemo(() => new TopicHub(client), [client]);
  useEffect(() => client.ui.onTheme(setTheme), [client]);
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme.resolved;
    root.classList.toggle("dark", theme.resolved === "dark");
  }, [theme]);
  useEffect(() => {
    const sync = () => {
      if (!document.hidden) hub.refresh();
    };
    const id = setInterval(sync, 15000);
    window.addEventListener("focus", sync);
    window.addEventListener("online", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      clearInterval(id);
      window.removeEventListener("focus", sync);
      window.removeEventListener("online", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [hub]);
  const stack = useRef<{ target: Target | null; y: number; focus: Element | null }[]>([]);
  const nav = navigation ?? {
    current,
    href: (to: Target | string) => "/?target=" + encodeURIComponent(formatTarget(canonical(to))),
    navigate(to: Target | string) {
      const next = canonical(to);
      stack.current.push({ target: current, y: window.scrollY, focus: document.activeElement });
      select(next);
      void client.ui.navigate(next);
    },
    back() {
      const prev = stack.current.pop();
      if (!prev) return;
      select(prev.target);
      if (prev.target) void client.ui.navigate(prev.target);
      else history.back();
      requestAnimationFrame(() => {
        window.scrollTo(0, prev.y);
        if (prev.focus instanceof HTMLElement) prev.focus.focus({ preventScroll: true });
      });
    },
  };
  return <UiContext.Provider value={{ client, theme, hub, nav }}>{children}</UiContext.Provider>;
}
function useContextValue() {
  const ctx = useContext(UiContext);
  if (!ctx) throw Error("NiwaProvider required");
  return ctx;
}
export function useNiwa() {
  return useContextValue().client;
}
export function useTheme() {
  return useContext(UiContext)?.theme ?? fallback;
}
export function useNavigation() {
  return useContextValue().nav;
}
export function useLive(topic: string, opts: UseLiveOptions = {}): UseLiveResult {
  const { hub } = useContextValue();
  const [state, set] = useState<UseLiveResult>({ connected: false, stale: false, lastNotice: null });
  const callback = useRef(opts.onEvent);
  callback.current = opts.onEvent;
  useEffect(() => {
    const off =
      opts.enabled === false
        ? undefined
        : hub.listen(topic, (n) => {
            set({ connected: !n.revoked, stale: true, lastNotice: n.revoked ? null : n });
            callback.current?.(n);
          });
    set({ connected: !!off, stale: false, lastNotice: null });
    return off;
  }, [topic, opts.enabled, hub]);
  return state;
}
type Snapshot<T> = { value: T; stamp?: Stamp };
type State<T> = { snapshot?: Snapshot<T>; loading: boolean; error: Error | null; stale: boolean };
const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));
/** One request and one dirty bit per mounted query. Never reuse a snapshot across keys. */
export function useSnapshot<T>(
  key: unknown,
  read: (previous?: Snapshot<T>) => Promise<Snapshot<T>>,
  topic?: string,
  enabled = true,
) {
  const { hub } = useContextValue();
  const id = stableKey(key);
  const identity = useMemo(() => ({ id }), [id, hub, enabled, topic]);
  const [result, set] = useState<State<T> & { identity: typeof identity }>();
  const loader = useRef(read);
  loader.current = read;
  const run = useRef(async () => {});
  const refetch = useCallback(() => run.current(), []);
  useEffect(() => {
    if (!enabled) return;
    let active = true,
      busy = false,
      dirty = false,
      previous: Snapshot<T> | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined, retry: ReturnType<typeof setTimeout> | undefined;
    const clear = () => {
      previous = undefined;
      clearTimeout(expiry);
      clearTimeout(retry);
      set({ identity, loading: false, error: null, stale: true });
    };
    async function refresh() {
      if (!active) return;
      if (busy) {
        dirty = true;
        return;
      }
      busy = true;
      clearTimeout(retry);
      do {
        dirty = false;
        set((state) => ({
          identity,
          snapshot: previous,
          loading: true,
          error: null,
          stale: state?.identity === identity && state.stale,
        }));
        try {
          const next = await loader.current(previous);
          if (!active || dirty) continue;
          const until = next.stamp?.validUntil;
          if (until !== undefined && until <= Date.now()) {
            clear();
            throw Error("Срок доступа истёк");
          }
          previous = next;
          clearTimeout(expiry);
          if (until !== undefined)
            expiry = setTimeout(() => {
              clear();
              void refresh();
            }, until - Date.now());
          set({ identity, snapshot: next, loading: false, error: null, stale: false });
        } catch (e) {
          if (!active || dirty) continue;
          if ((e as { code?: string })?.code === "denied") clear();
          set({ identity, snapshot: previous, loading: false, error: asError(e), stale: true });
          const delay = (e as { retryAfterMs?: number })?.retryAfterMs;
          if (delay !== undefined) retry = setTimeout(refresh, Math.max(500, delay));
        }
      } while (active && dirty);
      busy = false;
    }
    run.current = refresh;
    const notice = (n: ChangeNotice) => {
      if (n.revoked) {
        active = false;
        clear();
      } else void refresh();
    };
    const off = topic ? hub.listen(topic, notice) : undefined;
    const reset = off ? undefined : hub.reconcile(notice);
    void refresh();
    return () => {
      active = false;
      clearTimeout(expiry);
      clearTimeout(retry);
      reset?.();
      off?.();
      run.current = async () => {};
    };
  }, [identity]);
  const s = result?.identity === identity ? result : undefined;
  return {
    data:
      s?.snapshot?.stamp?.validUntil !== undefined && s.snapshot.stamp.validUntil <= Date.now()
        ? null
        : (s?.snapshot?.value ?? null),
    loading: s?.loading ?? enabled,
    error: s?.error ?? null,
    stale: s?.stale ?? false,
    refetch,
  };
}
export function useRead<T = unknown>(
  key: string | Record<string, unknown>,
  opts: UseReadOptions = {},
): UseReadResult<T> {
  const client = useNiwa();
  const { cursor, limit } = opts;
  return useSnapshot<PageResult<T>>(
    [key, cursor, limit],
    async () => {
      const value = await client.read<T>(key, {
        ...(cursor !== undefined && { cursor }),
        ...(limit !== undefined && { limit }),
      });
      return { value, stamp: value.stamp };
    },
    opts.liveTopic ?? "surface",
    opts.enabled,
  );
}
export function useGlance(input: SurfaceReadInput, enabled = true) {
  const client = useNiwa();
  return useSnapshot<GlanceDoc>(
    input,
    async (prev) => {
      const res = await client.call<SurfaceReadOutput>("surface.read", {
        ...input,
        ...(prev?.stamp && { ifStamp: prev.stamp }),
      });
      if (res.state === "unavailable")
        throw Object.assign(Error(res.reason ?? "Данные недоступны"), { retryAfterMs: res.retryAfterMs });
      const value = res.state === "ok" ? res.value : prev?.value;
      if (!value) throw Error("Нет исходного снимка");
      if (
        res.state === "unchanged" &&
        (prev?.stamp?.epoch !== res.stamp.epoch || prev?.stamp?.policy !== res.stamp.policy)
      )
        throw Object.assign(Error("Права изменились"), { code: "denied", retryAfterMs: 500 });
      return { value, stamp: res.stamp };
    },
    "surface",
    enabled,
  );
}
export function useAction<I = Record<string, unknown>, O = unknown>(action: string): UseActionResult<I, O> {
  const { client, hub } = useContextValue();
  type Status = Omit<UseActionResult<I, O>, "call" | "reset">;
  const clean: Status = { pending: false, error: null, data: null, unknownOutcome: false };
  const [state, set] = useState(clean);
  const flight = useRef<{ key: string; promise: Promise<O> } | null>(null);
  const blocked = useRef(false);
  const generation = useRef(0);
  useEffect(() => {
    const off = hub.reconcile((n) => {
      if (n.revoked) {
        generation.current++;
        blocked.current = true;
        set(clean);
      }
    });
    return () => {
      generation.current++;
      off();
    };
  }, [hub]);
  const call = useCallback(
    (input?: I, opts?: NiwaClientCallOptions) => {
      const key = stableKey([action, input, opts?.operationId]);
      if (flight.current)
        return flight.current.key === key
          ? flight.current.promise
          : Promise.reject(Error("Операция уже выполняется"));
      if (blocked.current) return Promise.reject(Error("Сначала сверьте исход операции"));
      const operationId = opts?.operationId ?? crypto.randomUUID();
      const epoch = generation.current;
      set({ ...clean, pending: true, operationId });
      const promise = Promise.resolve()
        .then(() => {
          if (epoch !== generation.current) throw Error("Доступ отозван");
          return client.call<O, I>(action, input, { ...opts, operationId });
        })
        .then((data) => {
          if (epoch !== generation.current) throw Error("Доступ отозван");
          set({ ...clean, data, operationId });
          return data;
        })
        .catch((e) => {
          const error = asError(e);
          const code = e?.code as Status["code"];
          const unknownOutcome = !["denied", "invalid", "not_found", "conflict", "unsupported"].includes(
            code ?? "",
          );
          if (epoch === generation.current) {
            blocked.current = unknownOutcome;
            set({ ...clean, error, operationId, unknownOutcome, code: unknownOutcome ? "unknown_outcome" : code });
          }
          throw error;
        })
        .finally(() => {
          flight.current = null;
        });
      flight.current = { key, promise };
      return promise;
    },
    [action, client],
  );
  return {
    ...state,
    call,
    reset() {
      if (!flight.current) {
        blocked.current = false;
        set(clean);
      }
    },
  };
}
