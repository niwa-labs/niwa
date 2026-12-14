/** Trusted browser UI module for `@niwa-labs/agent` (`agents.roster` and `agents.agent`). */

import {
  defineScreen,
  target,
  useAction,
  useLive,
  useNavigation,
  useNiwa,
  type ScreenComponentProps,
  type UiModuleBundle,
} from "@niwa-labs/ui";
import { Alert, Badge, Button, Card, CopyValue, EmptyState, PageSection, Textarea } from "@niwa-labs/ui-kit";
import { useCallback, useEffect, useState } from "react";

import type { AgentDefinition, AgentDefinitionSummary, AgentStatus } from "../records.ts";

interface AgentListItem {
  readonly name: string;
  readonly address: { readonly kind: "agent"; readonly id: string };
  readonly source: "config" | "runtime";
  readonly status: AgentStatus;
  readonly session?: string;
}

interface AgentDetailData extends AgentListItem {
  readonly definition: AgentDefinition | AgentDefinitionSummary;
  readonly queued?: number;
  readonly attached?: ReadonlyArray<{ readonly session: string; readonly cwd: string }>;
  readonly attachedCount?: number;
}

interface AgentMessageSummary {
  readonly id: string;
  readonly description: string;
  readonly from: { readonly kind: string; readonly id?: string; readonly harness?: string };
  readonly to: { readonly kind: string; readonly id?: string; readonly harness?: string };
  readonly kind: string;
}

const STATUS_LABELS: Readonly<Record<AgentStatus, string>> = {
  working: "Работает",
  asleep: "Спит",
  new: "Новый",
};

const STATUS_VARIANT: Readonly<Record<AgentStatus, "default" | "secondary" | "outline">> = {
  working: "default",
  asleep: "secondary",
  new: "outline",
};

function formatAddress(addr: { readonly kind: string; readonly id?: string; readonly harness?: string }): string {
  if (addr.kind === "owner") return "Владелец";
  if (addr.kind === "session" && addr.harness && addr.id) return `${addr.harness} · ${addr.id}`;
  return addr.id ? `${addr.kind}:${addr.id}` : addr.kind;
}

interface AgentsRosterParams extends Record<string, unknown> {
  readonly status?: AgentStatus;
  readonly cursor?: string;
}

function AgentsRosterView({ params }: ScreenComponentProps<AgentsRosterParams>) {
  const client = useNiwa();
  const nav = useNavigation();

  const [statusFilter, setStatusFilter] = useState<"" | AgentStatus>(params.status ?? "");
  const [cursorStack, setCursorStack] = useState<string[]>(params.cursor ? [params.cursor] : []);
  const cursor = cursorStack.at(-1);

  const [items, setItems] = useState<AgentListItem[] | null>(null);
  const [total, setTotal] = useState<number>(0);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await client.call<{ items: AgentListItem[]; total: number; nextCursor?: string }>("agent.list", {
        ...(statusFilter ? { status: statusFilter } : {}),
        ...(cursor ? { cursor } : {}),
        limit: 20,
      });
      setItems(res.items);
      setTotal(res.total);
      setNextCursor(res.nextCursor);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось загрузить список агентов.");
    }
  }, [client, statusFilter, cursor]);

  useEffect(() => {
    void load();
  }, [load]);

  useLive("agent.*", {
    onEvent: () => void load(),
  });

  return (
    <div className="flex min-w-0 flex-col gap-4" data-slot="agents-roster">
      <PageSection
        title={`Агенты${items !== null ? ` (${String(total)})` : ""}`}
        actions={
          <label className="flex items-center gap-2 text-sm">
            Статус
            <select
              aria-label="Фильтр по статусу агентов"
              className="rounded-md border bg-background px-2 py-1 text-sm"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value as "" | AgentStatus);
                setCursorStack([]);
              }}
            >
              <option value="">Все</option>
              <option value="working">Работает</option>
              <option value="asleep">Спит</option>
              <option value="new">Новый</option>
            </select>
          </label>
        }
      >
        {error ? (
          <Alert>{error}</Alert>
        ) : items === null ? (
          <p role="status" className="text-sm text-muted-foreground">
            Загружаю агентов…
          </p>
        ) : items.length === 0 ? (
          <EmptyState title="Агенты не найдены">
            <p className="text-sm text-muted-foreground">
              {statusFilter ? "С выбранным статусом агентов нет." : "В конфигурации хоста нет агентов."}
            </p>
          </EmptyState>
        ) : (
          <ul className="divide-y" data-slot="agents-list">
            {items.map((item) => (
              <li key={item.name} className="flex min-w-0 flex-col gap-1.5 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className="text-left text-base font-semibold hover:underline"
                      onClick={() => nav.navigate(target.entity("agent", item.name))}
                    >
                      {item.name}
                    </button>
                    <Badge variant={STATUS_VARIANT[item.status]}>{STATUS_LABELS[item.status]}</Badge>
                    <Badge variant="outline">{item.source}</Badge>
                  </div>
                  <span className="font-mono text-xs text-muted-foreground">agent:{item.name}</span>
                </div>
                {item.session && (
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span>Основная сессия:</span>
                    <button
                      type="button"
                      className="font-mono text-primary hover:underline"
                      onClick={() => nav.navigate(target.entity("session", item.session!))}
                    >
                      {item.session}
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {(cursorStack.length > 0 || nextCursor !== undefined) && (
          <div className="flex items-center gap-2 pt-2">
            {cursorStack.length > 0 && (
              <Button variant="outline" size="sm" onClick={() => setCursorStack((s) => s.slice(0, -1))}>
                Назад
              </Button>
            )}
            {nextCursor !== undefined && (
              <Button variant="outline" size="sm" onClick={() => setCursorStack((s) => [...s, nextCursor])}>
                Дальше
              </Button>
            )}
          </div>
        )}
      </PageSection>
    </div>
  );
}

interface AgentScreenParams extends Record<string, unknown> {
  readonly id: string;
}

function AgentDetailView({ params, layout }: ScreenComponentProps<AgentScreenParams>) {
  const client = useNiwa();
  const nav = useNavigation();

  const [agent, setAgent] = useState<AgentDetailData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [briefing, setBriefing] = useState<string | null>(null);
  const [briefingLoading, setBriefingLoading] = useState(false);

  const [inbox, setInbox] = useState<AgentMessageSummary[] | null>(null);
  const [outbox, setOutbox] = useState<AgentMessageSummary[] | null>(null);

  const [tellText, setTellText] = useState("");
  const [tellNotice, setTellNotice] = useState<string | null>(null);

  const tellAction = useAction<{ agent: string; text: string }, { message: string }>("agent.tell");
  const detachAction = useAction<{ session: string }, { agent?: string }>("agent.detach");

  const loadAgent = useCallback(async () => {
    setError(null);
    try {
      const detail = await client.call<AgentDetailData>("agent.get", {
        agent: params.id,
        includeDefinition: true,
      });
      setAgent(detail);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось загрузить агента.");
    } finally {
      setLoading(false);
    }
  }, [client, params.id]);

  const loadBriefing = useCallback(async () => {
    if (layout === "card") return;
    setBriefingLoading(true);
    try {
      const res = await client.call<{ text: string }>("agent.briefing", { agent: params.id });
      setBriefing(res.text);
    } catch {
      setBriefing(null);
    } finally {
      setBriefingLoading(false);
    }
  }, [client, params.id, layout]);

  const loadMessages = useCallback(async () => {
    if (layout === "card") return;
    try {
      const [inRes, outRes] = await Promise.all([
        client.call<{ items: AgentMessageSummary[] }>("message.list", {
          to: { kind: "agent", id: params.id },
          limit: 15,
        }),
        client.call<{ items: AgentMessageSummary[] }>("message.list", {
          from: { kind: "agent", id: params.id },
          limit: 15,
        }),
      ]);
      setInbox(inRes.items);
      setOutbox(outRes.items);
    } catch {
      setInbox(null);
      setOutbox(null);
    }
  }, [client, params.id, layout]);

  const refreshAll = useCallback(() => {
    void loadAgent();
    void loadBriefing();
    void loadMessages();
  }, [loadAgent, loadBriefing, loadMessages]);

  useEffect(() => {
    setLoading(true);
    refreshAll();
  }, [refreshAll]);

  useLive("agent.*", {
    onEvent: () => refreshAll(),
  });

  const handleTell = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!tellText.trim()) return;
    setTellNotice(null);
    try {
      const sent = await tellAction.call({ agent: params.id, text: tellText.trim() });
      setTellText("");
      setTellNotice(`Отправлено в очередь (${sent.message}).`);
      refreshAll();
    } catch {
      // Error surfaced via `tellAction.error`.
    }
  };

  const handleDetach = async (session: string) => {
    try {
      await detachAction.call({ session });
      refreshAll();
    } catch {
      // Error surfaced via `detachAction.error`.
    }
  };

  if (loading && agent === null) {
    return (
      <p role="status" className="p-4 text-sm text-muted-foreground">
        Загружаю агента…
      </p>
    );
  }
  if (error !== null || agent === null) {
    return (
      <div className="flex flex-col gap-2 p-4">
        <Alert>{error ?? "Агент не найден."}</Alert>
        <Button size="sm" variant="outline" onClick={() => nav.navigate(target.screen("agents.roster"))}>
          Все агенты
        </Button>
      </div>
    );
  }

  const attached = agent.attached ?? [];
  const attachedCount = agent.attachedCount ?? attached.length;

  if (layout === "card") {
    return (
      <article className="flex min-w-0 flex-col gap-2" data-slot="agent-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <strong className="text-base">{agent.name}</strong>
            <Badge variant={STATUS_VARIANT[agent.status]}>{STATUS_LABELS[agent.status]}</Badge>
          </div>
          <Button size="xs" variant="outline" onClick={() => nav.navigate(target.entity("agent", agent.name))}>
            Открыть
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
          {agent.queued !== undefined && agent.queued > 0 && <span>В очереди: {agent.queued}</span>}
          <span>Привязок: {attachedCount}</span>
          {agent.session && <span className="font-mono">{agent.session}</span>}
        </div>
      </article>
    );
  }

  return (
    <article className="flex min-w-0 flex-col gap-4" data-slot="agent-detail">
      <header className="flex min-w-0 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={STATUS_VARIANT[agent.status]}>{STATUS_LABELS[agent.status]}</Badge>
          <Badge variant="outline">{agent.source}</Badge>
          {agent.queued !== undefined && agent.queued > 0 && (
            <Badge variant="destructive">В очереди · {agent.queued}</Badge>
          )}
          <CopyValue value={`agent:${agent.name}`} name="Скопировать адрес агента" />
        </div>
        <h2 className="text-xl font-semibold wrap-anywhere">{agent.name}</h2>
        <dl className="nw-fields">
          {agent.definition.harness && (
            <div>
              <dt>Харнесс</dt>
              <dd className="font-mono">{agent.definition.harness}</dd>
            </div>
          )}
          {agent.definition.role && (
            <div>
              <dt>Роль</dt>
              <dd className="font-mono">{agent.definition.role}</dd>
            </div>
          )}
          {agent.definition.model && (
            <div>
              <dt>Модель</dt>
              <dd className="font-mono">{agent.definition.model}</dd>
            </div>
          )}
          {agent.definition.project?.cwd && (
            <div>
              <dt>Проект</dt>
              <dd className="font-mono wrap-anywhere">{agent.definition.project.cwd}</dd>
            </div>
          )}
          {agent.session && (
            <div>
              <dt>Основная сессия</dt>
              <dd>
                <button
                  type="button"
                  className="font-mono text-primary hover:underline"
                  onClick={() => nav.navigate(target.entity("session", agent.session!))}
                >
                  {agent.session}
                </button>
              </dd>
            </div>
          )}
        </dl>
      </header>

      <PageSection title="Написать агенту">
        <Card className="p-3">
          <form className="flex flex-col gap-2" onSubmit={(e) => void handleTell(e)}>
            <Textarea
              rows={3}
              aria-label="Сообщение агенту"
              placeholder={`Написать ${agent.name}…`}
              value={tellText}
              onChange={(e) => setTellText(e.target.value)}
            />
            {tellAction.error && <Alert>{tellAction.error.message}</Alert>}
            {tellNotice && (
              <p role="status" className="text-xs text-muted-foreground">
                {tellNotice}
              </p>
            )}
            <div>
              <Button type="submit" size="sm" disabled={tellAction.pending || !tellText.trim()}>
                Отправить (agent.tell)
              </Button>
            </div>
          </form>
        </Card>
      </PageSection>

      <PageSection
        title="Брифинг"
        actions={
          <Button size="xs" variant="outline" disabled={briefingLoading} onClick={() => void loadBriefing()}>
            Обновить
          </Button>
        }
      >
        {briefingLoading && briefing === null ? (
          <p role="status" className="text-sm text-muted-foreground">
            Собираю брифинг…
          </p>
        ) : briefing ? (
          <pre className="whitespace-pre-wrap rounded-md border bg-card p-3 text-sm wrap-anywhere">{briefing}</pre>
        ) : (
          <p className="text-sm text-muted-foreground">Брифинг недоступен.</p>
        )}
      </PageSection>

      <PageSection title={`Активные привязки (${String(attachedCount)})`}>
        {detachAction.error && <Alert>{detachAction.error.message}</Alert>}
        {attached.length === 0 ? (
          <p className="text-sm text-muted-foreground">Привязанных нативных сессий нет.</p>
        ) : (
          <ul className="divide-y" data-slot="agent-attachments">
            {attached.map((att) => (
              <li key={att.session} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div className="flex min-w-0 flex-col">
                  <button
                    type="button"
                    className="text-left font-mono text-sm text-primary hover:underline"
                    onClick={() => nav.navigate(target.entity("session", att.session))}
                  >
                    {att.session}
                  </button>
                  <span className="font-mono text-xs text-muted-foreground wrap-anywhere">{att.cwd}</span>
                </div>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={detachAction.pending}
                  onClick={() => void handleDetach(att.session)}
                >
                  Отвязать
                </Button>
              </li>
            ))}
          </ul>
        )}
      </PageSection>

      {(inbox !== null || outbox !== null) && (
        <PageSection title="Входящие и исходящие">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div>
              <h4 className="mb-2 text-sm font-semibold">Входящие</h4>
              {!inbox || inbox.length === 0 ? (
                <p className="text-sm text-muted-foreground">Входящих сообщений нет.</p>
              ) : (
                <ul className="divide-y">
                  {inbox.map((msg) => (
                    <li key={msg.id} className="flex flex-col gap-0.5 py-2 text-sm">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="secondary">{msg.kind}</Badge>
                        <span className="text-xs text-muted-foreground">от {formatAddress(msg.from)}</span>
                      </div>
                      <p className="wrap-anywhere">{msg.description}</p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div>
              <h4 className="mb-2 text-sm font-semibold">Исходящие</h4>
              {!outbox || outbox.length === 0 ? (
                <p className="text-sm text-muted-foreground">Исходящих сообщений нет.</p>
              ) : (
                <ul className="divide-y">
                  {outbox.map((msg) => (
                    <li key={msg.id} className="flex flex-col gap-0.5 py-2 text-sm">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline">{msg.kind}</Badge>
                        <span className="text-xs text-muted-foreground">кому {formatAddress(msg.to)}</span>
                      </div>
                      <p className="wrap-anywhere">{msg.description}</p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </PageSection>
      )}
    </article>
  );
}

export const AgentsRosterScreen = defineScreen<AgentsRosterParams>({
  id: "agents.roster",
  title: "Агенты",
  layouts: ["full", "pane"],
  component: AgentsRosterView,
});

export const AgentDetailScreen = defineScreen<AgentScreenParams>({
  id: "agents.agent",
  title: "Агент",
  layouts: ["full", "pane", "card"],
  component: AgentDetailView,
});

const bundle: UiModuleBundle = {
  id: "agent",
  screens: {
    "agents.roster": AgentsRosterScreen,
    "agents.agent": AgentDetailScreen,
  },
};

export default bundle;
