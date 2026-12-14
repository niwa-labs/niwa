export function parseSearch(search: string): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(search));
}

export function stringifySearch(search: Record<string, unknown>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(search))
    if (value !== undefined && value !== null) query.set(key, String(value));
  const text = query.toString();
  return text === "" ? "" : `?${text}`;
}

import {
  canonical,
  target,
  formatTarget,
  safeParseTarget,
  type Target,
  type NavigationController,
} from "@niwa-labs/ui";
import { useEffect, useState } from "react";
import { normalizeBasePath, type WebClient } from "./client.ts";
export const pages = ["home", "inbox", "work", "apps"] as const;
export type Page = (typeof pages)[number];
export function route(url: URL, base = "") {
  const prefix = normalizeBasePath(base);
  const query = parseSearch(url.search);
  let pathname = url.pathname;
  if (prefix !== "") {
    if (pathname === prefix) pathname = "/";
    else if (pathname.startsWith(prefix + "/")) pathname = pathname.slice(prefix.length);
  }
  const raw = query.tab ?? pathname.slice(1);
  const page = pages.find((p) => p === raw) ?? "home";
  const parsed = safeParseTarget(query.target ?? "");
  const selected = parsed.ok
    ? parsed.value
    : query.view && /^[a-z][a-z0-9._-]{0,63}$/.test(query.view)
      ? target.view(query.view)
      : raw === "journal"
        ? target.screen("host.journal")
        : null;
  const { root, session, run, cwd } = query;
  return {
    page,
    selected,
    pane: query.mode === "pane",
    scope: { root, session, run, cwd, ...(query.global === "true" && { global: true }) },
  };
}
export function useRoute(web: WebClient) {
  const base = normalizeBasePath(web.base);
  const rootPath = `${base}/`;
  const [state, set] = useState(() => route(new URL(location.href), base));
  const [pinned, pin] = useState(false);

  const { page, scope, pane, selected } = state;
  function path(tab: Page, to: Target | null, root = scope.root) {
    return (
      rootPath +
      stringifySearch({ tab, mode: pane ? "pane" : undefined, ...scope, root, target: to && formatTarget(to) })
    );
  }
  function push(url: string) {
    const focus = document.activeElement instanceof HTMLElement ? document.activeElement.id : "";
    history.replaceState(
      { ...history.state, focus, y: scrollY, drawer: document.querySelector(".desk>aside")?.scrollTop },
      "",
    );
    history.pushState({ niwa: true }, "", url);
    set(route(new URL(location.href), base));
    if (pane || !new URL(location.href).searchParams.has("target")) window.scrollTo(0, 0);
  }
  useEffect(() => {
    const pop = () => {
      set(route(new URL(location.href), base));
      requestAnimationFrame(() => {
        window.scrollTo(0, history.state?.y ?? 0);
        const drawer = document.querySelector(".desk>aside");
        if (drawer) drawer.scrollTop = history.state?.drawer ?? 0;
        document.getElementById(history.state?.focus)?.focus({ preventScroll: true });
      });
    };
    window.addEventListener("popstate", pop);
    const follow = (t: Target) => {
      if (!pane || !pinned) push(path(page, t));
    };
    web.routes.add(follow);
    return () => {
      window.removeEventListener("popstate", pop);
      web.routes.delete(follow);
    };
  });
  const nav: NavigationController = {
    current: selected,
    href: (to) => path(page, canonical(to)),
    navigate: (to) => push(path(page, canonical(to))),
    back() {
      if (history.state?.niwa) history.back();
      else {
        history.replaceState(null, "", path(page, null));
        set(route(new URL(location.href), base));
      }
    },
  };
  return {
    ...state,
    pinned,
    pin,
    nav,
    tab: (tab: Page) => push(path(tab, null)),
    project: (root: string) =>
      push(rootPath + stringifySearch({ tab: page, root: root || undefined, mode: pane ? "pane" : undefined })),
  };
}
