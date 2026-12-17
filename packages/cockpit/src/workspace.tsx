import { NiwaSpinner } from "@niwa-labs/ui";
import { normalizeBasePath } from "./client.ts";
import { ActivityDetails, type activityIndex } from "./progress.tsx";
import { useEffect, useRef, useState } from "react";
import {
  EmptyState,
  MeasureChip,
  NewItemsBuffer,
  StatusPill,
  formatTarget,
  target,
  useGlance,
  useNavigation,
  useNiwa,
  useSnapshot,
  type Item,
  type ScopeHint,
  type Target,
  type Ref,
} from "@niwa-labs/ui";

export function useQueryAction<T>(action: string, input: Record<string, unknown>, enabled = true) {
  const client = useNiwa();
  return useSnapshot(
    [action, input],
    async () => ({ value: await client.call<T>(action, input) }),
    "surface",
    enabled,
  );
}
export function decisions(items: readonly Item[]) {
  const groups = new Map<string, Item>();
  for (const item of items) {
    const key = item.decisionKey ? "decision:" + item.decisionKey : "item:" + item.id;
    const prior = groups.get(key);
    const refs: Ref[] = [...(prior?.related ?? []), ...(item.related ?? [])];
    if (prior && formatTarget(prior.open) !== formatTarget(item.open)) refs.push(item.subject);
    if (item.run) refs.push({ kind: "run", id: item.run });
    if (item.session) refs.push({ kind: "session", id: item.session });
    groups.set(key, {
      ...(prior ?? item),
      related: [...new Map(refs.map((ref) => [formatTarget({ type: "entity", ref }), ref])).values()],
    });
  }
  return [...groups.values()];
}
export function Inbox({ items }: { items: Item[] }) {
  const nav = useNavigation();
  if (!items.length)
    return (
      <EmptyState
        title="Всё разобрано"
        action={<button onClick={() => nav.navigate(target.view("home"))}>Продолжить работу →</button>}
      />
    );
  return (
    <NewItemsBuffer identify={(i) => i.decisionKey ?? i.id} items={items}>
      {(rows) =>
        rows.map((i) => (
          <article className="decision" key={i.decisionKey ?? i.id}>
            <button
              className="nw-row"
              id={"item-" + i.id}
              aria-pressed={!!nav.current && formatTarget(nav.current) === formatTarget(i.open)}
              onClick={() => nav.navigate(i.open)}
            >
              <StatusPill severity={i.severity} />
              <span>
                <strong>{i.title}</strong>
                <small>
                  {i.subtitle ?? i.session ?? i.origin} · {i.short}
                </small>
                {(i.run || i.session) && <small>Ожидает продолжения · {i.run ?? i.session}</small>}
              </span>
              <span className="nw-facts">
                {i.measures.map((m, k) => (
                  <MeasureChip key={k} measure={m} />
                ))}
              </span>
            </button>
            {i.related?.length ? (
              <div className="sources">
                Источник{" "}
                {i.related.map((ref) => {
                  const to: Target = { type: "entity", ref };
                  return (
                    <button key={formatTarget(to)} onClick={() => nav.navigate(to)}>
                      {formatTarget(to).slice(14)} ↗
                    </button>
                  );
                })}
              </div>
            ) : null}
          </article>
        ))
      }
    </NewItemsBuffer>
  );
}
type WithProgress = { progress?: Item["progress"] };
type Row = WithProgress & {
  kind: "session" | "run" | "mission";
  title: string;
  id: string;
  state: string;
  to: Target;
};
type Session = WithProgress & { id?: string; ref: string; title?: string; state?: string };
type Run = WithProgress & { run: string; name: string; state: string };
export function useWork(scope: ScopeHint, enabled: boolean) {
  const client = useNiwa();
  const directory = useQueryAction<{ local: string }>("git.root.get", { id: scope.root }, enabled && !!scope.root);
  const path = directory.data?.local ?? scope.cwd;
  const canRead = enabled && (!scope.root || !!directory.data) && !scope.session && !scope.run;
  const missions = useGlance({ view: "missions", scope, maxItems: 256 }, enabled);
  const scoped = useGlance({ view: "home", scope }, enabled && !!(scope.session || scope.run));
  const [size, resize] = useState({ key: path, limit: 40 });
  const limit = size.key === path ? size.limit : 40;
  function usePages<T>(action: string, input: Record<string, unknown>) {
    return useSnapshot(
      [action, input, limit],
      async () => {
        let cursor: string | undefined;
        const rows: T[] = [];
        const seen = new Set<string>();
        do {
          const page = await client.read<T>(
            { action, input },
            { limit: Math.min(100, limit - rows.length), cursor },
          );
          rows.push(...page.items);
          cursor = page.nextCursor;
          if (cursor && seen.has(cursor)) throw Error("Повтор курсора");
          if (cursor) seen.add(cursor);
        } while (cursor && rows.length < limit);
        return { value: { rows, more: !!cursor } };
      },
      action,
      canRead,
    );
  }
  const sessions = usePages<Session>("session.list", { cwd: path, managedOnly: true });
  const runs = usePages<Run>("workflow.runs", { directory: path });
  const rows: Row[] = [];
  for (const s of sessions.data?.rows ?? []) {
    const id = s.id ?? s.ref;
    rows.push({
      kind: "session",
      progress: s.progress,
      title: s.title ?? s.ref,
      id,
      state: s.state ?? "—",
      to: target.entity("session", id),
    });
  }
  for (const r of runs.data?.rows ?? [])
    rows.push({
      kind: "run",
      progress: r.progress,
      title: r.name,
      id: r.run,
      state: r.state,
      to: target.entity("run", r.run),
    });
  for (const doc of [missions.data, scoped.data])
    for (const section of doc?.sections ?? [])
      for (const i of section.items) {
        const { kind } = i.subject;
        if (
          (kind === "mission" || (doc === scoped.data && (kind === "session" || kind === "run"))) &&
          "id" in i.subject &&
          i.subject.id
        )
          rows.push({
            kind,
            progress: i.progress,
            id: i.subject.id,
            title: i.title,
            state: i.measures.find((m) => m.kind === "phase")?.name ?? i.short,
            to: i.open,
          });
      }
  const queries = [sessions, runs, missions, scoped, directory];
  return {
    // Each source contributes an initial snapshot. Buffer only subsequent
    // additions, never a slower initial page or an explicitly requested page.
    pages: [limit, !!sessions.data, !!runs.data, !!missions.data, !!scoped.data] as const,
    more: sessions.data?.more || runs.data?.more,
    load: () => resize({ key: path, limit: limit + 40 }),
    rows: [...new Map(rows.map((r) => [formatTarget(r.to), r])).values()],
    loading: queries.some((q) => q.loading),
    errors: queries.flatMap((q) => (q.error ? [q.error.message] : [])),
  };
}
const kinds = { session: "Сессия", run: "Запуск", mission: "Миссия" };
export function Work({
  work,
  activities,
}: {
  work: ReturnType<typeof useWork>;
  activities: ReturnType<typeof activityIndex>;
}) {
  const nav = useNavigation();
  const [kind, pick] = useState(""),
    [state, filter] = useState(""),
    [query, search] = useState("");
  const rows = work.rows.filter(
    (r) =>
      (!kind || r.kind === kind) &&
      (!state || r.state === state) &&
      (r.title + " " + r.id).toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <>
      <div className="tools">
        <input
          type="search"
          placeholder="Название или ID"
          aria-label="Поиск работы"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <select aria-label="Вид" value={kind} onChange={(e) => pick(e.target.value)}>
          <option value="">Все виды</option>
          {Object.entries(kinds).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <select aria-label="Состояние" value={state} onChange={(e) => filter(e.target.value)}>
          <option value="">Все состояния</option>
          {[...new Set(work.rows.map((r) => r.state))].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      </div>
      {work.errors.map((e, i) => (
        <p role="alert" key={i}>
          {e}
        </p>
      ))}
      {!rows.length ? (
        <EmptyState
          title={work.loading ? "Загружаем…" : "Нет совпадений"}
          action={
            <button
              onClick={() => {
                pick("");
                filter("");
                search("");
              }}
            >
              Сбросить фильтры
            </button>
          }
        />
      ) : (
        <NewItemsBuffer
          key={JSON.stringify([kind, state, query, work.pages])}
          items={rows}
          identify={(r) => formatTarget(r.to)}
        >
          {(list) =>
            list.map((r) => {
              const address = formatTarget(r.to);
              const activity = activities.get(formatTarget(target.entity(r.kind, r.id))) ?? activities.get(address);
              return (
                <article key={address}>
                  <button
                    className="nw-row"
                    id={"work-" + r.kind + r.id}
                    aria-pressed={!!nav.current && formatTarget(nav.current) === formatTarget(r.to)}
                    onClick={() => nav.navigate(r.to)}
                  >
                    <em>{kinds[r.kind]}</em>
                    <span>
                      <strong>{r.title}</strong>
                      <small>{r.id}</small>
                    </span>
                    <code>{r.state}</code>
                  </button>
                  <ActivityDetails progress={activity?.progress ?? r.progress} stale={activity?.stale} />
                </article>
              );
            })
          }
        </NewItemsBuffer>
      )}
      {work.more && <button onClick={work.load}>Загрузить ещё сессии и запуски →</button>}
    </>
  );
}
type App = {
  id: string;
  title: string;
  description?: string;
  version?: string;
  head?: string;
  pinned: boolean;
  reportsCount?: number;
  pendingApprovalCount?: number;
};
type AppPage = { apps: App[]; total: number; nextCursor?: string; hasMore?: boolean };
export function appPath(id: string, digest?: string, base = "") {
  if (
    !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(id) ||
    id.includes("..") ||
    /[.-]$/.test(id) ||
    (digest !== undefined && !/^[0-9a-f]{64}$/.test(digest))
  )
    throw Error("Неверный адрес приложения");
  const prefix = normalizeBasePath(base);
  return prefix + "/a/" + id + "/" + (digest ? digest + "/" : "");
}
// Only the authenticated web wrapper runs here. It isolates app code in an opaque child.
export function Gallery({ base = "" }: { base?: string }) {
  const [history, setHistory] = useState<string[]>([]);
  const result = useQueryAction<AppPage>("app.list", { limit: 24, cursor: history.at(-1) });
  const [selected, select] = useState("");
  const [revoked, setRevoked] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    function onMessage(event: MessageEvent) {
      if (event.origin !== window.location.origin || event.source !== frame.current?.contentWindow ||
          event.data?.type !== "niwa:app-revoked") return;
      setRevoked(true);
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);
  if (revoked)
    return <p role="status">Доступ к приложениям изменился. <button onClick={() => window.location.reload()}>Обновить</button></p>;
  const apps = new Map((result.error ? [] : result.data?.apps ?? []).map((a) => [a.id, a]));
  const next = result.data?.nextCursor;
  return (
    <>
      {result.loading && !apps.size && <p role="status"><NiwaSpinner aria-hidden /> Загружаем приложения…</p>}
      {result.error && (
        <p role="alert">
          {result.error.message} <button onClick={result.refetch}>Повторить</button>
        </p>
      )}
      {!apps.size && !result.loading && !result.error && (
        <EmptyState title="Нет приложений">Откройте каталог через поиск или опубликуйте приложение.</EmptyState>
      )}
      <div className="gallery">
        {[...apps.values()].map((a) => (
          <article key={a.id}>
            <h3>
              {a.pinned ? "★ " : ""}
              {a.title}
            </h3>
            {a.description && <p>{a.description}</p>}
            <small>
              {a.pinned ? "Закреплено" : "Не закреплено"} ·{" "}
              <span className="reports" data-alert={!!a.reportsCount}>
                Отчёты {a.reportsCount ?? "—"}
              </span>
              {!!a.pendingApprovalCount && " · Ждут решения " + a.pendingApprovalCount}
            </small>
            <code title={a.version ?? a.head}>{a.version ?? a.head ?? "Версия неизвестна"}</code>
            <button onClick={() => select(a.id)}>Просмотр</button>{" "}
            <a href={appPath(a.id, undefined, base)} target="_blank" rel="noopener noreferrer">
              Открыть ↗
            </a>
          </article>
        ))}
      </div>
      {(!!history.length || next) && (
        <div className="tools">
          <button
            disabled={!history.length}
            onClick={() => {
              select("");
              setHistory(history.slice(0, -1));
            }}
          >
            ← Назад
          </button>
          <span>
            Страница {history.length + 1} · всего {result.data?.total ?? "—"}
          </span>
          <button
            disabled={!next || history.includes(next)}
            onClick={() => {
              if (next) {
                select("");
                setHistory([...history, next]);
              }
            }}
          >
            Далее →
          </button>
        </div>
      )}
      {selected && apps.has(selected) && (
        <>
          <button onClick={() => select("")}>Закрыть просмотр</button>
          <iframe
            ref={frame}
            title={selected}
            sandbox="allow-scripts allow-same-origin"
            referrerPolicy="no-referrer"
            src={appPath(selected, undefined, base) + "?embed=1"}
          />
        </>
      )}
    </>
  );
}
