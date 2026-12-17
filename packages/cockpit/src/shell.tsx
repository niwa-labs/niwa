import { NiwaSpinner, NiwaMark } from "@niwa-labs/ui";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Activity,
  ArrowLeft,
  Command,
  Gauge,
  GitPullRequest,
  Inbox as InboxIcon,
  Layers,
  LayoutGrid,
  ListTree,
  Play,
  Search,
  Settings2,
  Sparkles,
  Star,
  Sunrise,
  Users,
  Workflow,
  X,
} from "lucide-react";
import {
  DiscussDraft,
  GlanceView,
  ScreenErrorBoundary,
  draftLinks,
  formatTarget,
  target,
  useGlance,
  useSnapshot,
  useTheme,
  type DiscussDraftInput,
  type Target,
} from "@niwa-labs/ui";
import { DataValue } from "@niwa-labs/ui-kit";
import type { Cockpit } from "./boot.tsx";
import { pages, type useRoute } from "./router.tsx";
import { decisions, Inbox, Gallery, Work, useWork, useQueryAction } from "./workspace.tsx";
import { Launch, type Project } from "./launch.tsx";
import { Screen } from "./screen.tsx";
import { Footer } from "./footer.tsx";
import { HomeActivity, activityIndex } from "./progress.tsx";
import { Journal } from "./journal.tsx";
const names = { home: "Сейчас", inbox: "Входящие", work: "Работа", apps: "Приложения" };
const icons = { home: Sunrise, inbox: InboxIcon, work: Layers, apps: LayoutGrid };
const favoriteLabels: Record<string, string> = {
  "rin.now": "Рин",
  "swarm.missions": "Свормы",
  "pstack.studio": "pstack",
  "sessions.pools": "Подписки",
  "forge.prs": "Pull Requests",
  "continuity.overview": "Непрерывность",
  progress: "Прогресс",
};
function favoriteIcon(id: string) {
  if (id.startsWith("rin.")) return Sparkles;
  if (id.startsWith("swarm.")) return Users;
  if (id.startsWith("pstack.")) return Workflow;
  if (id.startsWith("sessions.pools")) return Gauge;
  if (id.startsWith("forge.")) return GitPullRequest;
  if (id.startsWith("continuity.")) return Activity;
  if (id === "progress") return ListTree;
  return Star;
}
const tools = {
  "host.journal": "Журнал",
  "host.diagnostics": "Диагностика",
  "host.history": "История",
  "host.settings": "Настройки",
};
function Modal({ children, close, label }: { children: ReactNode; close: () => void; label: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog ref={ref} aria-label={label} onCancel={close} className="nw-modal">
      <button aria-label="Закрыть" className="close" onClick={close}>
        <X size={17} />
      </button>
      {children}
    </dialog>
  );
}
function Diagnostics() {
  const status = useQueryAction("niwa.host.status", {});
  return (
    <>
      <h2>Диагностика</h2>
      {status.error ? <p role="alert">{status.error.message}</p> : <DataValue value={status.data} />}
      <GlanceView view="ops" layout="pane" />
    </>
  );
}
const sectionNames: Record<string, string> = {
  continue: "Продолжить работу",
  overnight: "За ночь",
  changes: "Последние изменения",
  decisions: "Требуют решения",
  resume: "Продолжить работу",
  rin: "Обязательства и сигналы",
  apps: "Избранное и приложения",
};
export function Shell({ cockpit: c, route }: { cockpit: Cockpit; route: ReturnType<typeof useRoute> }) {
  const { web, catalog } = c;
  const { nav, scope, page, pane, selected } = route;
  const [dialog, show] = useState<"search" | "launch" | "host" | null>(null);
  const [query, search] = useState("");
  const [draft, compose] = useState<DiscussDraftInput>();
  const theme = useTheme();
  const roots = useSnapshot(
    "git.root.list",
    async () => {
      const projects: Project[] = [];
      let cursor: string | undefined;
      const seen = new Set<string>();
      do {
        const page = await web.client.read<Project>("git.root.list", { limit: 100, cursor });
        projects.push(...page.items);
        cursor = page.nextCursor;
        if (cursor && seen.has(cursor)) throw Error("Повтор курсора проектов");
        if (cursor) seen.add(cursor);
      } while (cursor);
      return { value: projects };
    },
    "git.roots",
  );
  const projects = roots.data ?? [];
  const current = projects.find((p) => p.id === scope.root || p.name === scope.root);
  const home = useGlance({ placement: "cockpit.home", scope }, page === "home" || dialog === "search");
  const progress = useGlance({ view: "progress", scope }, page === "home" || page === "work");
  const activities = activityIndex(progress.data, progress.stale);
  const screens = catalog?.modules.flatMap((m) => m.screens) ?? [];
  const favorite = (id: string) => (catalog?.views.includes(id) ? target.view(id) : target.screen(id));
  const title = (id: string) => favoriteLabels[id] ?? screens.find((s) => s.id === id)?.title ?? id;
  const selectedKey = selected && formatTarget(selected);
  const activeFavorite =
    selectedKey && (catalog?.favorites ?? []).find((id) => formatTarget(favorite(id)) === selectedKey);
  const [expanded, expand] = useState(Boolean(activeFavorite));
  useEffect(() => expand(Boolean(activeFavorite)), [selectedKey, activeFavorite]);
  const wide = !!selected && !pane && expanded;
  const queue = useGlance({ view: "inbox", scope, maxItems: 256 }, page === "inbox" || dialog === "search");
  const work = useWork(scope, page === "work" || dialog === "search");
  const items = decisions(queue.data?.sections.flatMap((s) => (s.status === "unavailable" ? [] : s.items)) ?? []);
  function close() {
    show(null);
    search("");
    compose(undefined);
  }
  useEffect(() => {
    function hotkey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        show("search");
      }
    }
    document.addEventListener("keydown", hotkey);
    web.dialogs.add(compose);
    return () => {
      document.removeEventListener("keydown", hotkey);
      web.dialogs.delete(compose);
    };
  }, [web]);
  const open = (to: Target) => {
    close();
    nav.navigate(to);
  };
  const hits: [string, () => void][] = [
    ...Object.entries(tools).map(([id, label]): [string, () => void] => [label, () => open(target.screen(id))]),
    ["Прогресс", () => open(target.view("progress"))],
    ["Запустить сессию", () => show("launch")],
    ...pages.map((p): [string, () => void] => [
      names[p],
      () => {
        close();
        route.tab(p);
      },
    ]),
    ...(home.data?.sections.flatMap((s) => s.items) ?? []).map((i): [string, () => void] => [
      i.title,
      () => open(i.open),
    ]),
    ...items.map((i): [string, () => void] => [i.title, () => open(i.open)]),
    ...work.rows.map((r): [string, () => void] => [r.title + " · " + r.id, () => open(r.to)]),
    ...screens.map((s): [string, () => void] => [s.title + " · " + s.id, () => open(target.screen(s.id))]),
    ...(catalog?.views ?? [])
      .filter((id) => id !== "progress")
      .map((id): [string, () => void] => [id, () => open(target.view(id))]),
    ...screens.flatMap((s) =>
      s.commands.map((cmd): [string, () => void] => [cmd + " → " + s.title, () => open(target.screen(s.id))]),
    ),
  ];
  const matches = hits.filter(([label]) => label.toLowerCase().includes(query.trim().toLowerCase()));
  const chosen = selected && items.find((i) => formatTarget(i.open) === formatTarget(selected));
  const tool = selected?.type === "screen" ? selected.id : "";
  const board = page === "home" ? home.data : null;
  const previous = useRef(new Map<string, number>());
  const [since, setSince] = useState<number>();
  useEffect(() => {
    if (!board || selected) return;
    const key = JSON.stringify([c.viewer.principal, scope]);
    if (!previous.current.has(key)) {
      let saved = 0;
      try {
        saved = Number(sessionStorage.getItem("niwa.visit." + key));
      } catch {}
      previous.current.set(key, saved);
    }
    setSince(previous.current.get(key));
    try {
      sessionStorage.setItem("niwa.visit." + key, String(board.asOf));
    } catch {}
  }, [board, scope, selected]);
  const active = page === "inbox" ? queue : page === "home" ? home : null;
  return (
    <div className="nw" data-mode={pane ? "pane" : "full"}>
      <header className="top">
        <div className="wordmark">
          <NiwaMark width={32} height={32} />Niwa
        </div>
        <select
          aria-label="Проект"
          value={current?.id ?? scope.root ?? ""}
          onChange={(e) => route.project(e.target.value)}
        >
          <option value="">Все проекты</option>
          {scope.root && !current && <option value={scope.root}>Проект недоступен</option>}
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <button className="search" aria-label="Поиск и команды" onClick={() => show("search")}>
          <Search size={16} />
          <span>Поиск и команды</span>
          <kbd>
            <Command size={12} />K
          </kbd>
        </button>
        <button className="primary" onClick={() => show("launch")}>
          <Play size={14} fill="currentColor" />
          Запустить
        </button>
        <button aria-label="Меню хоста" onClick={() => show("host")}>
          <Settings2 size={18} />
        </button>
      </header>
      {pane && (
        <div className="pin">
          <span>{current?.name ?? scope.session ?? "Нет привязки"}</span>
          <button aria-pressed={route.pinned} onClick={() => route.pin(!route.pinned)}>
            {route.pinned ? "Закреплено" : "Следовать за беседой"}
          </button>
        </div>
      )}
      <div className="desk" data-expanded={wide}>
        <nav aria-label="Основное">
          {pages.map((p) => {
            const Icon = icons[p];
            return (
              <button
                key={p}
                aria-current={!activeFavorite && page === p ? "page" : undefined}
                onClick={() => route.tab(p)}
              >
                <Icon size={18} />
                {names[p]}
              </button>
            );
          })}
          {!!catalog?.favorites.length && (
            <div className="nav-studios" role="group" aria-label="Студии">
              <span className="nav-section">Студии</span>
              {catalog.favorites.map((id) => {
                const Icon = favoriteIcon(id);
                return (
                  <button
                    key={id}
                    aria-current={activeFavorite === id ? "page" : undefined}
                    onClick={() => open(favorite(id))}
                  >
                    <Icon size={16} />
                    <span>{title(id)}</span>
                  </button>
                );
              })}
            </div>
          )}
        </nav>
        <main key={JSON.stringify([scope, page])} hidden={wide || (pane && !!selected)}>
          <div className="intro">
            <div>
              <small>
                {current?.name ?? "Все проекты"} ·{" "}
                {new Date().toLocaleDateString("ru", { day: "numeric", month: "long" })}
              </small>
              <h1>{names[page]}</h1>
            </div>
            {active?.data && (
              <small>
                Проверено в{" "}
                {new Date(active.data.asOf).toLocaleTimeString("ru", { hour: "2-digit", minute: "2-digit" })}
              </small>
            )}
          </div>
          {roots.error && (
            <p role="alert">
              Проекты · {roots.error.message} <button onClick={roots.refetch}>Повторить</button>
            </p>
          )}
          {active?.error && (
            <p role="alert">
              {active.stale && active.data ? "Устарело · " : ""}
              {active.error.message} <button onClick={active.refetch}>Повторить</button>
            </p>
          )}
          {active?.loading && !active.data && <p role="status"><NiwaSpinner aria-hidden /> Обновляем сводку…</p>}
          <ScreenErrorBoundary>
            {page === "home" && (
              <>
                <HomeActivity index={activities} board={board} />
                {board && (
                  <GlanceView
                    doc={{
                      ...board,
                      sections: board.sections.map((s) => ({
                        ...s,
                        items:
                          s.id === "changes" && since
                            ? [...s.items]
                                .sort((a, b) => Number((b.sortAt ?? 0) > since) - Number((a.sortAt ?? 0) > since))
                                .map((i) =>
                                  i.sortAt && i.sortAt > since
                                    ? { ...i, subtitle: "Новое · " + (i.subtitle ?? i.short) }
                                    : i,
                                )
                            : s.items,
                        title:
                          s.id === "changes" && since
                            ? "Изменения · прошлый визит " + new Date(since).toLocaleString()
                            : (sectionNames[s.id] ?? s.title),
                      })),
                    }}
                    layout={pane ? "pane" : "full"}
                    onRetry={home.refetch}
                  />
                )}
              </>
            )}
            {page === "inbox" && queue.data && (
              <>
                {queue.data.sections
                  .filter((s) => s.status !== "fresh")
                  .map((s) => (
                    <p role="alert" key={s.id}>
                      {s.status === "stale" ? "Устарело" : "Недоступно"} · {s.error}
                      <button onClick={queue.refetch}>Повторить</button>
                    </p>
                  ))}
                {queue.data.sections.map(
                  (s) =>
                    s.total !== null &&
                    s.total > s.items.length && (
                      <p key={s.id}>
                        Показано {s.items.length} из {s.total}{" "}
                        {s.more && <button onClick={() => open(s.more!)}>Ещё {s.total - s.items.length} →</button>}
                      </p>
                    ),
                )}
                {(items.length > 0 || queue.data.sections.every((s) => s.status === "fresh")) && (
                  <Inbox items={items} />
                )}
              </>
            )}
            {page === "work" && <Work work={work} activities={activities} />}
            {page === "apps" && (c.viewer.allowedActions?.includes("app.list")
              ? <Gallery base={web.base} />
              : <p>Каталог приложений недоступен для этого подключения.</p>)}
          </ScreenErrorBoundary>
        </main>
        {selected && (
          <aside key={formatTarget(selected)}>
            <div className="back">
              <button onClick={nav.back}>
                <ArrowLeft size={16} />
                Назад
              </button>
              {!pane && (
                <button aria-pressed={wide} onClick={() => expand(!expanded)}>
                  {wide ? "Свернуть" : "Развернуть"}
                </button>
              )}
              <button
                onClick={() =>
                  compose({
                    target: selected,
                    text: "Посмотри, пожалуйста, этот объект.",
                    recipient:
                      selected.type === "entity" && selected.ref.kind === "session" && "id" in selected.ref
                        ? { kind: "session", id: selected.ref.id }
                        : { kind: "harness" },
                  })
                }
              >
                Обсудить
              </button>
            </div>
            <ScreenErrorBoundary>
              {tool === "host.journal" || tool === "journal" ? (
                <Journal
                  web={web}
                  recordId={selected.type === "screen" && typeof selected.params.record === "string"
                    ? selected.params.record : undefined}
                />
              ) : tool === "host.diagnostics" ? (
                <Diagnostics />
              ) : tool === "host.settings" ? (
                <>
                  <h2>Настройки</h2>
                  <button onClick={() => web.changeTheme(theme.resolved === "dark" ? "light" : "dark")}>
                    {theme.resolved === "dark" ? "Светлая" : "Тёмная"} тема
                  </button>
                </>
              ) : tool === "host.history" ? (
                <History />
              ) : (
                <Screen
                  to={selected}
                  catalog={catalog}
                  item={chosen || undefined}
                  scope={scope}
                  layout={pane ? "pane" : "full"}
                  base={web.base}
                />
              )}
            </ScreenErrorBoundary>
          </aside>
        )}
      </div>
      <Footer web={web} scope={scope} />
      {dialog === "launch" && (
        <Modal label="Новая сессия" close={close}>
          <Launch projects={projects} initial={current?.id ?? scope.root} close={close} />
        </Modal>
      )}
      {(dialog === "host" || dialog === "search") && (
        <Modal label="Команды" close={close}>
          {dialog === "search" ? (
            <input
              autoFocus
              type="search"
              placeholder="Объект, экран или команда"
              aria-label="Запрос"
              value={query}
              onChange={(e) => search(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") matches[0]?.[1]();
              }}
            />
          ) : (
            <h2>Хост · {c.viewer.principal.id}</h2>
          )}
          <div className="results">
            {(dialog === "host" ? hits.slice(0, 4) : matches).map(([label, run], i) => (
              <button onClick={run} key={label + i}>
                {label}
              </button>
            ))}
            {!matches.length && "Совпадений нет"}
          </div>
        </Modal>
      )}
      {draft && (
        <Modal label="Обсудить" close={close}>
          <DiscussDraft
            draft={draft}
            onClose={close}
            onSend={
              draft.recipient?.kind === "session" && c.viewer.allowedActions?.includes("session.send")
                ? async (d) => {
                    await web.client.sessions.send(
                      d.recipient!.id!,
                      [d.text, ...draftLinks(d.refs, d.target)].join("\n"),
                      { operation: crypto.randomUUID() },
                    );
                  }
                : undefined
            }
          />
        </Modal>
      )}
    </div>
  );
}
function History() {
  const [query, set] = useState("");
  const result = useQueryAction("session.search", { query }, !!query.trim());
  return (
    <>
      <h2>История</h2>
      <input placeholder="Поиск в сессиях" value={query} onChange={(e) => set(e.target.value)} />
      {result.error?.message}
      {result.data != null && <DataValue value={result.data} />}
    </>
  );
}
