import { PageLink, PluginBoundary, useNavigate, useRegistry, type NavItem, type NavShortcut } from "@niwa-labs/cockpit-sdk";
import { useRouterState } from "@tanstack/react-router";
import {
  Activity, BookOpen, Boxes, Brain, CheckSquare, ChevronRight, CircleCheck, Clock3, FileCheck2, GitPullRequest,
  Inbox, House, ListChecks, Menu, MessagesSquare, Moon, PanelLeft, Pin, Play, Search, Sparkles, Sun,
  Terminal, Workflow, X, type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { applyTheme, savePreference } from "./preferences.ts";
import { useStatus } from "./status.tsx";

const groups = {
  workspace: "Обзор",
  execution: "Выполнение",
  coordination: "Координация",
  project: "Проекты",
  extensions: "Расширения",
  system: "Система",
};
type Group = keyof typeof groups;
type Link = NavShortcut & { plugin: string; icon?: NavItem["icon"]; pinned?: boolean };
const icons: Record<string, LucideIcon> = {
  "/": House, "/journal": BookOpen, "/rin": Sparkles, "/runs": Play,
  "/workflows": Workflow, "/sessions": Terminal, "/timers": Clock3, "/requests": Inbox,
  "/messages": MessagesSquare, "/tasks": CheckSquare, "/commitments": CircleCheck,
  "/watch": Activity, "/plans": ListChecks, "/forge": GitPullRequest, "/memory": Brain, "/evidence": FileCheck2,
};

function Glyph({ item }: { item: Link }) {
  const Icon = item.pinned ? Pin : icons[item.path] ?? Boxes;
  if (!item.icon) return <Icon aria-hidden />;
  return (
    <PluginBoundary plugin={item.plugin} place="nav.icon" fallback={() => <Boxes aria-hidden />}>
      <item.icon className="size-4" />
    </PluginBoundary>
  );
}

type Shortcuts = Record<string, readonly NavShortcut[]>;
function Provider({ item, publish }: {
  item: NavItem;
  publish: (path: string, links: readonly NavShortcut[]) => void;
}) {
  const onChange = useCallback((links: readonly NavShortcut[]) => publish(item.path, links), [publish, item.path]);
  const Source = item.shortcuts;
  return Source && <PluginBoundary plugin={item.plugin} place="nav.shortcuts"><Source onChange={onChange} /></PluginBoundary>;
}

function sections(items: readonly NavItem[], shortcuts: Shortcuts) {
  const grouped: Record<Group, Link[]> = {
    workspace: [{ path: "/", label: "Пульт", plugin: "cockpit" }],
    execution: [], coordination: [], project: [], extensions: [], system: [],
  };
  for (const item of items) {
    const group = item.group && Object.hasOwn(grouped, item.group) ? item.group : "extensions";
    grouped[group].push(item);
    const children = shortcuts[item.path];
    if (!Array.isArray(children)) continue;
    const seen = new Set<string>();
    for (const link of children) {
      if (typeof link?.path !== "string" || typeof link.label !== "string" || !link.label.trim()) continue;
      if (!link.path.startsWith(item.path + "/") || seen.has(link.path)) continue;
      seen.add(link.path);
      grouped[group].push({ path: link.path, label: link.label, pinned: true, plugin: item.plugin });
    }
  }
  grouped.system.push({ path: "/journal", label: "Журнал", plugin: "cockpit" });
  return (Object.keys(groups) as Group[]).filter(key => grouped[key].length).map(key => ({
    key, label: groups[key], links: grouped[key],
  }));
}

function Switcher({ links, close }: { links: Link[]; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const results = links.filter(item => (item.label + " " + item.path).toLowerCase().includes(query.trim().toLowerCase()));
  const selected = Math.min(index, results.length - 1);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    input.current?.focus();
    return () => el.close();
  }, []);
  useEffect(() => {
    dialog.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [selected, query]);
  function go(link: Link) {
    close();
    navigate(link.path);
  }
  return (
    <dialog className="desk-switcher" ref={dialog} aria-label="Быстрый переход" onCancel={close}
      onClick={event => { if (event.target === dialog.current) close(); }}>
      <div>
        <header>
          <Search aria-hidden />
          <input ref={input} role="combobox" aria-controls="desk-results" aria-expanded="true" aria-autocomplete="list"
            aria-activedescendant={selected >= 0 ? "result-" + selected : undefined}
            aria-label="Найти раздел" placeholder="Название раздела или адрес" value={query}
            onChange={event => { setQuery(event.target.value); setIndex(0); }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || !results.length) return;
              if (event.key === "Enter") go(results[selected]!);
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
              event.preventDefault();
              setIndex((selected + (event.key === "ArrowDown" ? 1 : -1) + results.length) % results.length);
            }} />
          <button aria-label="Закрыть поиск" onClick={close}><X /></button>
        </header>
        <div role="listbox" id="desk-results" aria-label="Разделы">
          {results.map((item, i) => <button key={item.path} id={"result-" + i} tabIndex={-1}
            role="option" aria-selected={selected === i} onClick={() => go(item)}>
            <Glyph item={item} />{item.label}<small>{item.path}</small>
          </button>)}
        </div>
        {!results.length && <p role="status">Раздел не найден. Попробуйте другое название.</p>}
      </div>
    </dialog>
  );
}

function ThemeButton() {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  const label = dark ? "Включить светлую тему" : "Включить тёмную тему";
  return <button title={label} aria-label={label} onClick={() => {
    applyTheme(!dark);
    savePreference("theme", dark ? "light" : "dark");
    setDark(!dark);
  }}>{dark ? <Sun /> : <Moon />}</button>;
}

function Connection() {
  const status = useStatus();
  return <span className="desk-connection" data-state={status.state}>{status.label}</span>;
}

export function Navigation({ compact, toggle }: { compact: boolean; toggle: () => void }) {
  const { nav } = useRegistry();
  const pathname = useRouterState({ select: state => state.location.pathname });
  const drawer = useRef<HTMLDialogElement>(null);
  const menu = useRef<HTMLElement>(null);
  const revealCurrent = useCallback(() => {
    menu.current?.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: "nearest" });
  }, []);
  const [mobile, setMobile] = useState(() => window.matchMedia("(max-width: 900px)").matches);
  const [search, setSearch] = useState(false);
  const [shortcuts, setShortcuts] = useState<Shortcuts>({});
  const publish = useCallback((path: string, links: readonly NavShortcut[]) => {
    setShortcuts(old => ({ ...old, [path]: links }));
  }, []);
  const list = sections(nav, shortcuts);
  const links = list.flatMap(section => section.links);
  const current = links.filter(item => pathname === item.path || pathname.startsWith(item.path + "/"))
    .sort((a, b) => b.path.length - a.path.length)[0];
  const context = list.find(group => current && group.links.includes(current));
  useEffect(() => {
    if (!mobile) revealCurrent();
  }, [mobile, compact, current?.path, links.length, revealCurrent]);
  useEffect(() => {
    const media = window.matchMedia("(max-width: 900px)");
    const resize = () => setMobile(media.matches);
    const keydown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.code === "KeyK" && !event.altKey) {
        if (document.querySelector("dialog[open]:not(.desk-drawer):not(.desk-switcher)")) return;
        event.preventDefault();
        drawer.current?.close();
        setSearch(open => !open);
      }
    };
    media.addEventListener("change", resize);
    window.addEventListener("keydown", keydown);
    return () => {
      media.removeEventListener("change", resize);
      window.removeEventListener("keydown", keydown);
    };
  }, []);
  useEffect(() => {
    drawer.current?.close();
    setSearch(false);
  }, [pathname]);
  const sidebar = <div className="desk-sidebar" onClick={event => {
    if ((event.target as Element).closest("a")) drawer.current?.close();
  }}>
    <div className="desk-masthead">
      <PageLink to="/" className="desk-brand"><span aria-hidden>✳</span>niwa</PageLink>
      {mobile && <button aria-label="Закрыть навигацию" onClick={() => drawer.current?.close()}><X /></button>}
    </div>
    <nav ref={menu} aria-label="Разделы">
      {list.map(group => <section key={group.key} aria-label={group.label}>
        {group.key !== "workspace" && <h2>{group.label}</h2>}
        {group.links.map(item => <div key={item.path} title={item.label}>
          <PageLink to={item.path} aria-current={current === item ? "page" : undefined} className={item.pinned ? "desk-pin" : undefined}>
            <Glyph item={item} /><span>{item.label}</span>
          </PageLink>
        </div>)}
      </section>)}
    </nav>
  </div>;
  const label = mobile ? "Открыть навигацию" : compact ? "Развернуть навигацию" : "Свернуть навигацию";
  return <>
    {nav.filter(item => item.shortcuts).map(item => <Provider key={item.path} item={item} publish={publish} />)}
    {mobile ? <dialog className="desk-drawer" ref={drawer} aria-label="Навигация"
      onClick={event => { if (event.target === drawer.current) drawer.current.close(); }}>{sidebar}</dialog> : sidebar}
    <header className="desk-bar">
      <button title={label} aria-label={label} onClick={() => {
        if (!mobile) return toggle();
        drawer.current?.showModal();
        revealCurrent();
      }}>
        {mobile ? <Menu /> : <PanelLeft />}
      </button>
      <div className="desk-context"><span>{context?.label ?? "Niwa"}<ChevronRight /></span>{current?.label ?? "Обзор"}</div>
      <button className="desk-find" aria-label="Быстрый переход" aria-keyshortcuts="Meta+k Control+k" onClick={() => setSearch(true)}>
        <Search /><span>Найти раздел</span><kbd>{navigator.platform.includes("Mac") ? "⌘ K" : "Ctrl K"}</kbd>
      </button>
      <Connection />
      <ThemeButton />
    </header>
    {search && <Switcher links={links} close={() => setSearch(false)} />}
  </>;
}
