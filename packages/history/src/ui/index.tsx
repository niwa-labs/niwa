/** Trusted browser UI module for `@niwa-labs/history` (`history.search`). */

import {
  defineScreen,
  target,
  useLive,
  useNavigation,
  useNiwa,
  type ScreenComponentProps,
  type UiModuleBundle,
} from "@niwa-labs/ui";
import { Alert, Badge, Button, Card, DataValue, EmptyState, Input, PageSection } from "@niwa-labs/ui-kit";
import { useCallback, useEffect, useState } from "react";

import type { SearchMatch, SessionListing } from "../records.ts";

interface HistorySearchParams extends Record<string, unknown> {
  readonly query?: string;
  readonly harness?: string;
  readonly cwd?: string;
  readonly cursor?: string;
}

function sessionRefOf(session: { readonly harness: string; readonly native: string }): string {
  return `${session.harness} ${session.native}`;
}

function HistorySearchView({ params }: ScreenComponentProps<HistorySearchParams>) {
  const client = useNiwa();
  const nav = useNavigation();

  const [queryInput, setQueryInput] = useState(params.query ?? "");
  const [activeQuery, setActiveQuery] = useState((params.query ?? "").trim());
  const [harnessFilter, setHarnessFilter] = useState(params.harness ?? "");
  const [cwdFilter, setCwdFilter] = useState(params.cwd ?? "");

  const [cursorStack, setCursorStack] = useState<string[]>(params.cursor ? [params.cursor] : []);
  const cursor = cursorStack.at(-1);

  const [matches, setMatches] = useState<SearchMatch[] | null>(null);
  const [sessions, setSessions] = useState<SessionListing[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [pendingIndex, setPendingIndex] = useState<number | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const trimmedHarness = harnessFilter.trim();
    const trimmedCwd = cwdFilter.trim();
    try {
      if (activeQuery.length > 0) {
        const res = await client.call<{
          matches: SearchMatch[];
          nextCursor?: string;
          pendingIndex?: number;
        }>("history.search", {
          query: activeQuery,
          ...(trimmedHarness ? { harness: trimmedHarness } : {}),
          ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
          ...(cursor ? { cursor } : {}),
          limit: 20,
        });
        setMatches(res.matches);
        setSessions(null);
        setNextCursor(res.nextCursor);
        setPendingIndex(res.pendingIndex);
      } else {
        const res = await client.call<{
          sessions: SessionListing[];
          nextCursor?: string;
        }>("history.list", {
          ...(trimmedHarness ? { harness: trimmedHarness } : {}),
          ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
          ...(cursor ? { cursor } : {}),
          limit: 20,
        });
        setSessions(res.sessions);
        setMatches(null);
        setNextCursor(res.nextCursor);
        setPendingIndex(undefined);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось выполнить запрос к истории.");
    } finally {
      setLoading(false);
    }
  }, [client, activeQuery, harnessFilter, cwdFilter, cursor]);

  useEffect(() => {
    void load();
  }, [load]);

  useLive("history.*", {
    onEvent: () => void load(),
  });

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    setCursorStack([]);
    setActiveQuery(queryInput.trim());
  };

  const handleClear = () => {
    setQueryInput("");
    setActiveQuery("");
    setHarnessFilter("");
    setCwdFilter("");
    setCursorStack([]);
  };

  return (
    <div className="flex min-w-0 flex-col gap-4" data-slot="history-search">
      <Card className="p-3">
        <form className="flex flex-col gap-2" onSubmit={handleSubmit}>
          <div className="flex flex-wrap gap-2">
            <Input
              aria-label="Поисковый запрос"
              className="flex-1"
              placeholder="Поиск по транскриптам (слова через пробел)…"
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
            />
            <Button type="submit" size="sm" disabled={loading}>
              Найти
            </Button>
            {(queryInput || harnessFilter || cwdFilter) && (
              <Button type="button" size="sm" variant="outline" onClick={handleClear}>
                Сбросить
              </Button>
            )}
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Input
              aria-label="Фильтр по харнессу"
              placeholder="Харнесс (например, claude, codex)"
              value={harnessFilter}
              onChange={(e) => {
                setHarnessFilter(e.target.value);
                setCursorStack([]);
              }}
            />
            <Input
              aria-label="Фильтр по рабочему каталогу"
              placeholder="Каталог (cwd)"
              value={cwdFilter}
              onChange={(e) => {
                setCwdFilter(e.target.value);
                setCursorStack([]);
              }}
            />
          </div>
        </form>
      </Card>

      {error && <Alert>{error}</Alert>}

      {pendingIndex !== undefined && pendingIndex > 0 && (
        <p role="status" className="text-xs text-muted-foreground">
          Доиндексируется ещё {pendingIndex} сессий в фоне…
        </p>
      )}

      {activeQuery.length > 0 ? (
        <PageSection title={`Результаты поиска · «${activeQuery}»`}>
          {loading && matches === null ? (
            <p role="status" className="text-sm text-muted-foreground">
              Ищу в транскриптах…
            </p>
          ) : !matches || matches.length === 0 ? (
            <EmptyState title="Совпадений не найдено">
              <p className="text-sm text-muted-foreground">Попробуйте изменить запрос или ослабить фильтры.</p>
            </EmptyState>
          ) : (
            <ul className="divide-y" data-slot="history-matches">
              {matches.map((match, idx) => {
                const ref = match.session ? sessionRefOf(match.session) : undefined;
                return (
                  <li key={`${ref ?? "local"}-${match.locator}-${String(idx)}`} className="flex min-w-0 flex-col gap-1.5 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="secondary">{match.kind}</Badge>
                        {match.session && (
                          <Badge variant="outline">{match.session.harness}</Badge>
                        )}
                        {ref !== undefined && (
                          <button
                            type="button"
                            className="font-mono text-sm font-semibold text-primary hover:underline"
                            onClick={() => nav.navigate(target.entity("session", ref))}
                          >
                            {match.title ?? ref}
                          </button>
                        )}
                      </div>
                      {match.at !== undefined && (
                        <span className="text-xs text-muted-foreground">
                          <DataValue field="at" value={match.at} />
                        </span>
                      )}
                    </div>
                    <p className="whitespace-pre-wrap text-sm wrap-anywhere">{match.snippet}</p>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground font-mono wrap-anywhere">
                      {match.cwd && <span>{match.cwd}</span>}
                      <span>#{match.index}</span>
                      {match.truncated && <Badge variant="outline">фрагмент</Badge>}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </PageSection>
      ) : (
        <PageSection title="Недавние сессии">
          {loading && sessions === null ? (
            <p role="status" className="text-sm text-muted-foreground">
              Загружаю историю сессий…
            </p>
          ) : !sessions || sessions.length === 0 ? (
            <EmptyState title="Локальных сессий не найдено">
              <p className="text-sm text-muted-foreground">Проверьте фильтры харнесса и каталога.</p>
            </EmptyState>
          ) : (
            <ul className="divide-y" data-slot="history-sessions">
              {sessions.map((item) => {
                const ref = sessionRefOf(item.session);
                return (
                  <li key={ref} className="flex min-w-0 flex-col gap-1 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="outline">{item.session.harness}</Badge>
                        <button
                          type="button"
                          className="text-left text-sm font-semibold text-primary hover:underline wrap-anywhere"
                          onClick={() => nav.navigate(target.entity("session", ref))}
                        >
                          {item.title ?? item.session.native}
                        </button>
                      </div>
                      {item.updatedAt !== undefined && (
                        <span className="text-xs text-muted-foreground">
                          <DataValue field="at" value={item.updatedAt} />
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground font-mono wrap-anywhere">
                      <span>{item.session.native}</span>
                      {item.cwd && <span>· {item.cwd}</span>}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </PageSection>
      )}

      {(cursorStack.length > 0 || nextCursor !== undefined) && (
        <div className="flex items-center gap-2">
          {cursorStack.length > 0 && (
            <Button variant="outline" size="sm" onClick={() => setCursorStack((stack) => stack.slice(0, -1))}>
              Назад
            </Button>
          )}
          {nextCursor !== undefined && (
            <Button variant="outline" size="sm" onClick={() => setCursorStack((stack) => [...stack, nextCursor])}>
              Дальше
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

export const HistorySearchScreen = defineScreen<HistorySearchParams>({
  id: "history.search",
  title: "Поиск по истории",
  layouts: ["full", "pane"],
  component: HistorySearchView,
});

const bundle: UiModuleBundle = {
  id: "history",
  screens: {
    "history.search": HistorySearchScreen,
  },
};

export default bundle;
