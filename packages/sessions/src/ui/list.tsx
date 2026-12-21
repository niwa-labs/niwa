/** Sessions list screen (`sessions.list`) on `@niwa-labs/ui` + `@niwa-labs/ui-kit`. */

import {
  defineScreen,
  target,
  useLive,
  useNavigation,
  useNiwa,
  type ScreenComponentProps,
} from "@niwa-labs/ui";
import { Badge, Button, FileRef, PageHeading, StateRing, formatAgo } from "@niwa-labs/ui-kit";
import { useCallback, useEffect, useState } from "react";

import type { SessionEntry, SessionState } from "../contracts.ts";
import { GoalSummaryBadge } from "./goal-panel.tsx";
import {
  SESSION_STATE_LABEL,
  SESSION_STATE_RING,
  formatSessionUsage,
} from "./transcript.ts";

interface SessionListResponse {
  readonly sessions: readonly SessionEntry[];
  readonly total: number;
  readonly nextCursor?: string;
  readonly hasMore?: boolean;
  readonly unreadable?: readonly { readonly harness: string; readonly reason: string }[];
}

export interface SessionsListParams extends Record<string, unknown> {
  readonly source?: "managed" | "all";
  readonly state?: SessionState;
  readonly harness?: string;
  readonly cursor?: string;
}

function SessionRow({ entry }: { entry: SessionEntry }) {
  const nav = useNavigation();
  const session = entry.id ?? entry.ref;
  const title = entry.title?.trim() || entry.model || entry.ref;
  const brokenMcp =
    entry.mcpServers?.filter((m) => m.status === "failed" || m.status === "needs-auth") ?? [];
  const goal = entry.goal;

  return (
    <li data-slot="session-row" data-state={entry.state} className="flex min-w-0 flex-col gap-1 py-2.5">
      <div className="flex min-w-0 items-center gap-2">
        <StateRing state={SESSION_STATE_RING[entry.state]} label={SESSION_STATE_LABEL[entry.state]} aria-hidden="true" />
        <button
          type="button"
          className="min-w-0 text-left wrap-anywhere text-sm font-semibold hover:underline focus-visible:underline"
          onClick={() => nav.navigate(target.entity("session", session))}
        >
          {title}
          {title !== session && <span className="sr-only"> · {session}</span>}
        </button>
      </div>
      <div data-slot="session-meta" className="flex min-w-0 flex-wrap items-center gap-2 pl-4 text-xs text-muted-foreground">
        <span>{SESSION_STATE_LABEL[entry.state]}</span>
        {entry.id && (
          <button
            type="button"
            className="font-mono text-primary hover:underline"
            onClick={() => nav.navigate(target.entity("session", entry.id!))}
          >
            {entry.id}
          </button>
        )}
        {entry.run && (
          <button
            type="button"
            className="font-mono text-primary hover:underline"
            onClick={() => nav.navigate(target.entity("run", entry.run!))}
          >
            {entry.run}
          </button>
        )}
        {entry.model && entry.model !== title && <span className="min-w-0 wrap-anywhere">{entry.model}</span>}
        {entry.effort && <span data-slot="session-effort">Усилие: {entry.effort}</span>}
        <GoalSummaryBadge goal={goal} />
        {brokenMcp.length > 0 && (
          <Badge
            variant="destructive"
            data-slot="session-mcp-alert"
            title={brokenMcp.map((m) => `${m.server}: ${m.error ?? m.reason ?? m.status}`).join("\n")}
          >
            MCP: {brokenMcp.length} с ошибкой
          </Badge>
        )}
        {entry.usage && (() => {
          const formatted = formatSessionUsage(entry.usage);
          return (
            <span data-slot="session-usage" className="tabular-nums" title={formatted.title}>
              {formatted.label}
            </span>
          );
        })()}
        {entry.lastActivityAt !== undefined && (
          <time className="tabular-nums" dateTime={new Date(entry.lastActivityAt).toISOString()}>
            {formatAgo(entry.lastActivityAt, undefined, "ru")}
          </time>
        )}
      </div>
      {entry.cwd && (
        <div className="min-w-0 pl-4 text-xs">
          <FileRef path={entry.cwd} />
        </div>
      )}
    </li>
  );
}

function SessionsListView({ params, layout }: ScreenComponentProps<SessionsListParams>) {
  const client = useNiwa();
  const nav = useNavigation();
  const [source, setSource] = useState<"managed" | "all">(params.source ?? "managed");
  const [stateFilter, setStateFilter] = useState<"" | SessionState>(params.state ?? "");
  const [cursors, setCursors] = useState<string[]>(params.cursor ? [params.cursor] : []);
  const cursor = cursors.at(-1);

  const [data, setData] = useState<SessionListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await client.call<SessionListResponse>("session.list", {
        managedOnly: source === "managed",
        limit: layout === "pane" ? 40 : 100,
        ...(stateFilter ? { state: stateFilter } : {}),
        ...(params.harness ? { harness: params.harness } : {}),
        ...(cursor ? { cursor } : {}),
      });
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось прочитать сессии.");
    } finally {
      setLoading(false);
    }
  }, [client, source, stateFilter, params.harness, cursor, layout]);

  useEffect(() => {
    setLoading(true);
    void load();
  }, [load]);

  useLive("session.*", {
    onEvent: () => void load(),
  });

  const switchSource = (next: "managed" | "all") => {
    setSource(next);
    setCursors([]);
  };

  return (
    <div data-slot="sessions-list-screen" className="flex min-w-0 flex-col gap-4">
      <PageHeading title="Сессии">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => nav.navigate(target.screen("sessions.pools"))}
          >
            Подписки и повторы
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => nav.navigate(target.screen("sessions.new"))}
          >
            Запустить сессию
          </Button>
        </div>
      </PageHeading>

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Фильтры списка сессий">
        <Button
          type="button"
          size="xs"
          variant={source === "managed" ? "default" : "outline"}
          aria-pressed={source === "managed"}
          onClick={() => switchSource("managed")}
        >
          Сессии Niwa
        </Button>
        <Button
          type="button"
          size="xs"
          variant={source === "all" ? "default" : "outline"}
          aria-pressed={source === "all"}
          onClick={() => switchSource("all")}
        >
          Вся история с диска
        </Button>
        <select
          aria-label="Фильтр по состоянию сессии"
          value={stateFilter}
          onChange={(event) => {
            setStateFilter(event.target.value as "" | SessionState);
            setCursors([]);
          }}
          className="rounded-md border border-input bg-card px-2 py-1 text-xs text-foreground"
        >
          <option value="">Все состояния</option>
          <option value="running">Идёт ход</option>
          <option value="idle">Между ходами</option>
          <option value="ended">Завершена</option>
          <option value="unknown">Неизвестно</option>
        </select>
      </div>

      {data?.unreadable?.map((h) => (
        <p role="status" key={h.harness} className="text-xs text-muted-foreground">
          {h.harness} · {h.reason}
        </p>
      ))}

      {loading && data === null ? (
        <p role="status" className="text-sm text-muted-foreground">
          {source === "managed" ? "Загружаю сессии…" : "Читаю историю с диска…"}
        </p>
      ) : error !== null ? (
        <p role="alert" className="text-sm text-destructive">
          Не удалось прочитать сессии: {error}
        </p>
      ) : !data || data.sessions.length === 0 ? (
        <div data-slot="empty-sessions" className="flex flex-col items-start gap-2 rounded-lg border bg-card p-6">
          <h3 className="text-base font-semibold">Сессий пока нет</h3>
          <p className="text-sm text-muted-foreground">
            {source === "managed"
              ? "Здесь появятся диалоги с агентами, запущенные в Niwa."
              : "На диске пока нет доступной истории диалогов."}
          </p>
          <Button type="button" size="sm" onClick={() => nav.navigate(target.screen("sessions.new"))}>
            Запустить первую сессию
          </Button>
        </div>
      ) : (
        <>
          <ul
            data-slot="sessions"
            aria-label={source === "managed" ? "Сессии Niwa" : "Вся история с диска"}
            className="m-0 list-none divide-y rounded-lg border bg-card px-3 text-card-foreground"
          >
            {data.sessions.map((entry) => (
              <SessionRow key={entry.ref} entry={entry} />
            ))}
          </ul>
          {data.total > data.sessions.length && (
            <p className="text-xs text-muted-foreground">
              Показано {data.sessions.length} из {data.total} сессий.
            </p>
          )}
        </>
      )}

      {(cursor || data?.nextCursor) && (
        <nav className="flex items-center gap-2" aria-label="Страницы списка сессий">
          {cursor && (
            <Button type="button" size="xs" variant="outline" onClick={() => setCursors((c) => c.slice(0, -1))}>
              ← Предыдущие сессии
            </Button>
          )}
          {data?.nextCursor && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => setCursors((c) => [...c, data.nextCursor!])}
            >
              Следующие сессии →
            </Button>
          )}
        </nav>
      )}
    </div>
  );
}

export const SessionsListScreen = defineScreen<SessionsListParams>({
  id: "sessions.list",
  title: "Сессии",
  layouts: ["full", "pane"],
  component: SessionsListView,
});
